const API = "http://127.0.0.1:8000/api/v1/translate-rendered";
importScripts("reader-image-source.js");
importScripts("reader-cache.js");
importScripts("connection-errors.js");
importScripts("reader-glossary.js");
const readerCache = new ReaderCache(chrome.storage.local);
// Content scripts use messages only; neither cached dialogue nor pairing data
// needs to be exposed through storage APIs in the page's content-script context.
const storageReady = chrome.storage.local.setAccessLevel({accessLevel: "TRUSTED_CONTEXTS"});
storageReady.catch(() => console.error("Reader local storage could not be restricted"));

async function digest(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map(byte => byte.toString(16).padStart(2, "0")).join("");
}
// Running reader inferences by result key: asking again meanwhile must not pay twice.
const inflight = new Map();
function once(key, start) {
  if (!inflight.has(key)) inflight.set(key, start().finally(() => inflight.delete(key)));
  return inflight.get(key);
}
function readerPage(sender) {
  return sender.id === chrome.runtime.id &&
    sender.url === "chrome-extension://" + chrome.runtime.id + "/reader-panel.html";
}

// Let Chrome own action-icon opening. sidePanel.open() requires a user gesture
// and fails if an await (such as scripting.executeScript) precedes it.
// Reapply on service-worker startup; Chrome persists the behavior across restarts.
chrome.sidePanel.setPanelBehavior({openPanelOnActionClick: true})
  .catch(error => console.error("Manga Reader: cannot enable toolbar side panel", error));

async function readerSource(message, sender) {
  if (sender.id !== chrome.runtime.id || !Number.isInteger(message.tabId) || typeof message.pageUrl !== "string") {
    throw new Error("Invalid reader source");
  }
  const [candidate, active] = await Promise.all([
    chrome.tabs.get(message.tabId), chrome.tabs.query({active:true,currentWindow:true})
  ]);
  if (!active.some(t => t.id === candidate.id)) throw new Error("Source tab is not active");
  if (candidate.url !== message.pageUrl || candidate.status === "loading") {
    throw new Error("Source page changed; scan the current page again");
  }
  return candidate;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "MANGA_READER_SAVE_EDIT" || message.type === "MANGA_READER_CLEAR_CACHE") {
    if (!readerPage(sender)) {
      sendResponse({ok: false, error: "Invalid Reader page"});
      return false;
    }
    const operation = storageReady.then(() => message.type === "MANGA_READER_CLEAR_CACHE" ? readerCache.clear()
      : readerCache.edit(message.key, message.index, message.text, message.epoch));
    operation.then(() => sendResponse({ok: true}), () => sendResponse({ok: false,
      error: "บันทึกหรือลบข้อมูลไม่สำเร็จ พื้นที่อาจเต็มหรือคำแปลหมดอายุ กรุณาลองอีกครั้ง"}));
    return true;
  }
  if (!["MANGA_RENDER_TRANSLATE", "MANGA_READER_TRANSLATE", "MANGA_READER_CAPTURE"].includes(message.type)) return false;
  (async () => {
    await storageReady;
    const {mangaCapability, mangaDebug} = await chrome.storage.local.get(["mangaCapability", "mangaDebug"]);
    if (!mangaCapability) throw new Error("Pair extension in Options first");
    const reader = message.type !== "MANGA_RENDER_TRANSLATE";
    if (reader && !readerPage(sender)) throw new Error("Invalid Reader page");
    if (message.type === "MANGA_READER_CAPTURE") {
      const tab = await readerSource(message, sender);
      if (!/^https?:\/\//.test(tab.url)) throw new Error("จับภาพได้เฉพาะหน้าเว็บ http/https");
      let dataUrl;
      try { dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {format: "png"}); }
      catch { throw new Error("กรุณาคลิกไอคอนส่วนขยายบนแท็บนี้เพื่ออนุญาตจับหน้าจอ แล้วกดเลือกพื้นที่แปลอีกครั้ง"); }
      await readerSource(message, sender);
      if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/png;base64,") || dataUrl.length > 32 * 1024 * 1024) {
        throw new Error("ภาพหน้าจอใหญ่เกินไป กรุณาลดขนาดหน้าต่างแล้วลองใหม่");
      }
      return {data_url: dataUrl};
    }
    let epoch = null, cacheWarning = "";
    if (reader) {
      try { epoch = await readerCache.begin(); }
      catch { cacheWarning = "แปลได้ แต่เปิดข้อมูลที่บันทึกไว้ไม่ได้"; }
    }
    let tab = sender.tab;
    if (reader) tab = await readerSource(message, sender);
    if (!tab?.id || !tab?.url) throw new Error("Invalid translation source");
    if (!reader && message.dataUrl !== undefined) throw new Error("Invalid image source");
    const blob = reader && message.dataUrl !== undefined ? ReaderImageSource.fromDataUrl(message.dataUrl)
      : await ReaderImageSource.fetch(message.url, tab.url);
    let cacheKey, fingerprint;
    const glossary = reader ? ReaderGlossary.clean(message.glossary) : [];
    if (reader) {
      await readerSource(message, sender);
      const response = await fetch("http://127.0.0.1:8000/api/v1/reader/profile", {
        headers: {Authorization: "Bearer " + mangaCapability}, cache: "no-store"
      });
      if (!response.ok) throw await connectionFailure(response);
      const profile = await response.json();
      fingerprint = profile.fingerprint;
      if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error("Update the local API before using Reader cache");
      if (glossary.length && profile.glossary !== true) {
        // An older gateway would ignore the terms, and the wrong result would then be saved.
        throw new Error("ตัวแปลในเครื่องยังไม่รองรับคำศัพท์ประจำเรื่อง กรุณาอัปเดตแล้วเปิดใหม่ หรือลบคำศัพท์ของเรื่องนี้ก่อน");
      }
      if (message.profile && message.profile !== fingerprint) {
        throw Object.assign(new Error("โมเดลหรือการตั้งค่าเปลี่ยนแล้ว กดลองใหม่เพื่อใช้การตั้งค่าปัจจุบัน"), {settingsChanged: true});
      }
      cacheKey = await digest(JSON.stringify([
        "reader-cache-1", message.pageUrl, await digest(await blob.arrayBuffer()),
        fingerprint, String(message.context || "").slice(0, 1500),
        ...(glossary.length ? [glossary] : []) // Results saved without a glossary keep their key.
      ]));
      let saved;
      if (epoch) {
        try { saved = await readerCache.get(cacheKey, epoch); }
        catch { cacheWarning = "อ่านข้อมูลที่บันทึกไว้ไม่ได้ จะลองแปลภาพใหม่"; }
      }
      await readerSource(message, sender);
      if (epoch && await readerCache.begin() !== epoch) throw new Error("Saved Reader data was cleared; scan again");
      if (saved) return {...saved, profile: fingerprint, cache_key: cacheKey, cache_epoch: epoch, cache_hit: true};
    }
    const form = new FormData();
    form.append("file", blob, "panel.webp");
    if (reader) form.append("context", String(message.context || "").slice(0,1500));
    if (reader) form.append("profile", fingerprint);
    if (glossary.length) form.append("glossary", JSON.stringify(glossary));
    // Fetching the image can outlive navigation. Do not submit old chapter context.
    if (reader) await readerSource(message, sender);
    const translate = async () => {
      // An identical request may have been saved since the lookup above.
      const late = reader && epoch && await readerCache.get(cacheKey, epoch).catch(() => null);
      if (late) return {...late, profile: fingerprint, cache_key: cacheKey, cache_epoch: epoch, cache_hit: true};
      let response;
      try {
        response = await fetch(reader ? "http://127.0.0.1:8000/api/v1/reader/translate" : API + (mangaDebug ? "?debug=true" : ""), {method: "POST", body: form, headers: {Authorization: "Bearer " + mangaCapability}});
      } catch {
        throw new Error("OCR API is offline at http://127.0.0.1:8000");
      }
      if (!response.ok) {
        throw await connectionFailure(response);
      }
      const data = await response.json();
      if (!reader) return data;
      if (data.profile !== fingerprint) throw Object.assign(new Error("Reader settings changed; scan again"), {settingsChanged: true});
      let saved = false, stored;
      if (epoch) {
        try {
          saved = await readerCache.put(cacheKey, data, epoch);
          if (saved) stored = await readerCache.get(cacheKey, epoch);
          saved = Boolean(stored);
        }
        catch { cacheWarning = "แปลแล้ว แต่บันทึกถาวรไม่สำเร็จ กรุณาตรวจพื้นที่จัดเก็บ"; }
      }
      return {...(stored || ReaderCache.data(data)), profile: fingerprint, cache_key: saved ? cacheKey : null,
        cache_epoch: saved ? epoch : null,
        cache_hit: false, cache_warning: saved ? "" : cacheWarning || "แปลแล้ว แต่ไม่ได้บันทึกถาวร"};
    };
    if (!reader) return translate();
    // The result is saved before this check: the quota is already spent, and the key names
    // the page and image that were checked. A reader who changed tabs can reuse it on return.
    const result = await once(epoch + cacheKey, translate);
    await readerSource(message, sender);
    return result;
  })().then(data => sendResponse({ok: true, data}), error => sendResponse({ok: false, error: String(error),
    settingsChanged: Boolean(error.settingsChanged), stopQueue: Boolean(error.stopQueue),
    errorCode: error.code, action: error.action, permissionOrigin: error.permissionOrigin}));
  return true;
});
