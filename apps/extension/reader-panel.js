/* Non-destructive Reader with bounded local persistence owned by the worker. */
const status = document.getElementById("status");
const items = document.getElementById("items");
const scanButton = document.getElementById("scan");
const captureButton = document.getElementById("capture");
const grantButton = document.getElementById("grant");
const continuousButton = document.getElementById("continuous");
const clearButton = document.getElementById("clear-cache");
const emptyState = document.getElementById("empty-state");
const readingCount = document.getElementById("reading-count");
const sourceLabel = document.getElementById("source-label");
const menu = document.getElementById("reader-menu");
const sourceToggle = document.getElementById("show-source");
const themeToggle = document.getElementById("theme");
const smallerButton = document.getElementById("font-smaller");
const largerButton = document.getElementById("font-larger");
const imagesByUrl = new Map();
// Reading sessions of tabs the reader switched away from, in this panel's memory only.
const parked = new Map();
const MAX_PARKED = 5;
let generation = 0;
let source = null;
let activeRun = null;
let pendingPermission = null;
let clearing = false;
let appearanceTouched = false;
let modelPicker = null;
let capturePicker = null;
let continuous = null; // Continuous reading: off until asked for, never restored.
const submissions = [];
const CONTINUOUS_IMAGES = 20;
const CONTINUOUS_PER_MINUTE = 10; // The gateway allows 12; leave room for explicit requests.
const appearance = {theme: "light", fontSize: 19, showSource: false};

function applyAppearance() {
  document.documentElement.dataset.theme = appearance.theme;
  document.documentElement.dataset.source = appearance.showSource ? "visible" : "hidden";
  document.documentElement.style.setProperty("--reader-font-size", appearance.fontSize + "px");
  sourceToggle.setAttribute("aria-pressed", String(appearance.showSource));
  themeToggle.setAttribute("aria-pressed", String(appearance.theme === "dark"));
  smallerButton.disabled = appearance.fontSize <= 16;
  largerButton.disabled = appearance.fontSize >= 25;
}
function changeAppearance(change) {
  appearanceTouched = true;
  Object.assign(appearance, change);
  applyAppearance();
  chrome.storage.local.set({mangaReaderAppearance: {...appearance}}).catch(() => {});
}
applyAppearance();
chrome.storage.local.get("mangaReaderAppearance").then(({mangaReaderAppearance: saved}) => {
  if (appearanceTouched || !saved) return;
  if (saved.theme === "dark" || saved.theme === "light") appearance.theme = saved.theme;
  if (Number.isInteger(saved.fontSize) && saved.fontSize >= 16 && saved.fontSize <= 25) appearance.fontSize = saved.fontSize;
  if (typeof saved.showSource === "boolean") appearance.showSource = saved.showSource;
  applyAppearance();
}).catch(() => {});
sourceToggle.addEventListener("click", () => changeAppearance({showSource: !appearance.showSource}));
themeToggle.addEventListener("click", () => changeAppearance({theme: appearance.theme === "light" ? "dark" : "light"}));
smallerButton.addEventListener("click", () => changeAppearance({fontSize: Math.max(16, appearance.fontSize - 1)}));
largerButton.addEventListener("click", () => changeAppearance({fontSize: Math.min(25, appearance.fontSize + 1)}));

function updateReaderUi() {
  const count = [...imagesByUrl.values()].filter(r => r.state === "success").reduce((sum, r) => sum + r.regions.length, 0);
  emptyState.hidden = imagesByUrl.size > 0;
  items.hidden = imagesByUrl.size === 0;
  readingCount.textContent = count ? count + " บทสนทนา" : "พร้อมอ่าน";
  sourceLabel.textContent = source ? new URL(source.url).hostname : "เลือกแท็บมังงะเพื่อเริ่มอ่าน";
}
function setScanDisabled(disabled) {
  scanButton.disabled = disabled || Boolean(modelPicker?.saving) || Boolean(capturePicker?.open);
  captureButton.disabled = scanButton.disabled;
  scanButton.setAttribute("aria-busy", String(Boolean(activeRun)));
  grantButton.disabled = Boolean(modelPicker?.saving);
  clearButton.disabled = clearing || Boolean(modelPicker?.saving);
  items.setAttribute("aria-busy", String(Boolean(activeRun)));
  modelPicker?.setReaderBusy(Boolean(activeRun) || clearing || Boolean(capturePicker?.open));
}

function show(message) { status.textContent = message; }
function element(tag, className, value) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (value != null) el.textContent = value;
  return el;
}

async function activeMangaTab() {
  // A Side Panel click does not grant activeTab; request per-site access separately.
  const [tab] = await chrome.tabs.query({active: true, lastFocusedWindow: true});
  if (!tab?.id) throw new Error("ไม่พบแท็บที่กำลังใช้งาน กรุณาเลือกแท็บมังงะในหน้าต่าง Chrome");
  if (!tab.url) throw new Error("อ่าน URL แท็บไม่ได้: Reload ส่วนขยายและตรวจสิทธิ์ tabs ใน chrome://extensions");
  if (!/^https?:\/\//.test(tab.url)) throw new Error("แท็บปัจจุบันไม่ใช่เว็บ http/https: " + tab.url.slice(0, 70));
  return tab;
}

function sameSource(a, b) { return a?.id === b?.id && a?.url === b?.url; }
function clearPendingPermission() {
  pendingPermission = null;
  grantButton.hidden = true;
}
function reset(message) {
  ++generation;
  activeRun = null;
  source = null;
  imagesByUrl.clear();
  capturePicker?.close();
  clearPendingPermission();
  items.replaceChildren();
  setScanDisabled(clearing);
  updateReaderUi();
  show(message);
}
// Leaving for another tab keeps the session; navigation, reload and closing drop it.
function leave(message, tab = null) {
  if (source && imagesByUrl.size && tab?.id !== source.id) {
    const records = [...imagesByUrl.values()];
    for (const record of records) {
      delete record.dataUrl; // Never keep screenshots for a tab that is not being read.
      if (record.state !== "queued" && record.state !== "loading") continue;
      // Dialogue that was only being rechecked is still what the reader was reading.
      record.state = record.regions.length ? "success" : "error";
      record.error = "หยุดไว้เพราะเปลี่ยนแท็บ กดลองใหม่เพื่อแปลต่อ";
      record.action = record.permissionOrigin = null;
      renderImage(record);
    }
    parked.delete(source.id);
    parked.set(source.id, {source, records, scroll: items.parentElement?.scrollTop});
    if (parked.size > MAX_PARKED) parked.delete(parked.keys().next().value);
  }
  reset(message);
}
async function resume(info) {
  const saved = parked.get(info.tabId);
  if (source || activeRun || saved?.source.windowId !== info.windowId) return;
  const epoch = generation;
  const tab = await chrome.tabs.get(info.tabId).catch(() => null);
  if (source || activeRun || epoch !== generation || parked.get(info.tabId) !== saved || tab?.active === false) return;
  if (!sameSource(saved.source, tab)) { parked.delete(info.tabId); return; }
  reset("กลับมาแท็บเดิมแล้ว อ่านต่อได้เลย");
  openSession(tab);
}
// Starts reading a tab, with the session it had if that was set aside.
function openSession(tab) {
  const saved = parked.get(tab.id);
  parked.delete(tab.id);
  source = tab;
  if (!sameSource(saved?.source, tab)) { updateReaderUi(); return; }
  for (const record of saved.records) {
    imagesByUrl.set(record.url, record);
    items.append(record.card);
  }
  updateRetryButtons();
  updateReaderUi();
  if (saved.scroll) items.parentElement.scrollTop = saved.scroll;
}
function current(run) { return activeRun === run && run.generation === generation; }
async function verifySource(run) {
  if (!current(run)) return false;
  let tab;
  try {
    tab = await activeMangaTab();
  } catch {
    if (current(run)) leave("หน้าต้นทางไม่พร้อมใช้งาน กรุณาเปิดหน้ามังงะแล้วลองอีกครั้ง");
    return false;
  }
  if (!current(run)) return false;
  if (!sameSource(source, tab)) {
    leave("เปลี่ยนแท็บหรือหน้าแล้ว กดแปลภาพที่เห็นเพื่อเริ่มบริบทใหม่", tab);
    return false;
  }
  return true;
}

function renderDialogue(record, r, index) {
  const card = element("section", "item");
  const heading = element("div", "dialogue-heading");
  const label = element("small", "dialogue-number", String(index + 1).padStart(2, "0"));
  label.setAttribute("aria-label", "บทสนทนา " + (index + 1));
  const original = element("p", "source", r.source_text);
  const originalGroup = element("div", "source-group");
  originalGroup.append(element("small", "source-label", "ต้นฉบับอังกฤษ"), original);
  const translated = element("p", "translation", r.translated_text);
  const edit = element("button", "edit-button", "แก้คำแปล");
  edit.addEventListener("click", () => {
    if (activeRun) { show("รอแปลภาพในคิวให้เสร็จก่อนแก้คำแปล"); return; }
    if (card.querySelector("textarea")) return;
    const editor = element("div", "editor");
    const input = document.createElement("textarea");
    input.setAttribute("aria-label", "แก้คำแปลบทสนทนา " + (index + 1));
    input.maxLength = 1000;
    input.value = translated.textContent;
    const save = element("button", "save-button", "บันทึก");
    const cancel = element("button", "cancel-button", "ยกเลิก");
    const actions = element("div", "editor-actions");
    const errorMessage = element("p", "editor-error");
    errorMessage.setAttribute("role", "status");
    errorMessage.hidden = true;
    const close = () => { editor.remove(); translated.hidden = false; edit.disabled = false; edit.focus(); };
    const fail = message => { errorMessage.textContent = message; errorMessage.hidden = false; show(message); };
    cancel.addEventListener("click", close);
    save.addEventListener("click", async () => {
      const epoch = generation, key = record.cacheKey, text = input.value;
      if (!key || !text.trim() || text.length > 1000) {
        fail("ยังบันทึกไม่ได้: ต้องมีคำแปลที่บันทึกไว้ และข้อความไม่เกิน 1000 ตัวอักษร");
        return;
      }
      save.disabled = true;
      cancel.disabled = true;
      errorMessage.hidden = true;
      try {
        const reply = await chrome.runtime.sendMessage({type: "MANGA_READER_SAVE_EDIT", key, index, text, epoch: record.cacheEpoch});
        if (record.cacheKey !== key) return;
        if (!reply?.ok) throw new Error(reply?.error || "บันทึกคำแก้ไขไม่สำเร็จ กรุณาลองอีกครั้ง");
        translated.textContent = text;
        r.translated_text = text;
        close(); // Also when the reader changed tabs meanwhile: the record may come back.
        if (epoch === generation) show("บันทึกคำแก้ไขในเครื่องแล้ว");
      } catch (error) {
        if (epoch === generation) fail(error.message || String(error));
      } finally { save.disabled = false; cancel.disabled = false; }
    });
    actions.append(save, cancel);
    editor.append(input, errorMessage, actions);
    card.append(editor);
    translated.hidden = true;
    edit.disabled = true;
    input.focus();
  });
  heading.append(label, edit);
  card.append(heading, translated, originalGroup);
  record.card.append(card);
}

function renderImage(record) {
  record.card.dataset.state = record.state;
  const heading = element("header", "image-heading");
  heading.append(element("h2", "image-title", (record.kind === "capture" ? "พื้นที่ที่เลือก " : "ภาพ ") + (record.index + 1)));
  if (record.state === "success") heading.append(element("span", "image-count", record.regions.length + " บทสนทนา"));
  if (record.cacheHit && (record.state === "success" || record.state === "empty")) {
    const badge = element("span", "image-badge", "บันทึกไว้");
    badge.setAttribute("title", "ใช้คำแปลที่บันทึกไว้");
    heading.append(badge);
  }
  record.card.replaceChildren(heading);
  if (["success", "empty"].includes(record.state)) {
    record.card.append(element("div", "image-notice", record.model === "mock-demo" ? "[DEMO] ข้อความตัวอย่าง ไม่ใช่คำแปลจากภาพ"
      : record.model ? "โมเดลของคำแปลนี้: " + record.model : "คำแปลเดิม: ไม่ทราบโมเดลที่ใช้"));
  }
  if (record.skipped && record.state === "success") {
    record.card.append(element("div", "image-notice", "ข้าม " + record.skipped + " บอลลูนที่อ่านหรือแปลได้ไม่ครบ กด “เลือกพื้นที่แปลจากหน้าจอ” เพื่อลองเฉพาะจุดนั้น"));
  }
  if (record.notice) record.card.append(element("div", "image-notice", record.notice));
  if (record.state === "success") {
    const locate = element("button", "locate-button", "ไปยังภาพ");
    locate.addEventListener("click", async () => {
      const epoch = generation;
      try {
        const tab = await activeMangaTab();
        if (epoch !== generation || !sameSource(source, tab)) return;
        const found = await chrome.tabs.sendMessage(tab.id, {
          type: "MANGA_READER_LOCATE", url: record.url, pageUrl: tab.url
        });
        if (!found && epoch === generation) show("ไม่พบภาพต้นฉบับในหน้านี้แล้ว");
      } catch {
        if (epoch === generation) show("ไม่พบภาพต้นฉบับ กรุณาเปิดแท็บมังงะเดิมแล้วลองอีกครั้ง");
      }
    });
    if (record.kind !== "capture") heading.append(locate);
    record.regions.forEach((r, index) => renderDialogue(record, r, index));
  } else {
    const messages = {queued: "รอแปล", loading: "กำลังแปล", empty: "ไม่พบบทสนทนาที่อ่านได้", error: "แปลไม่สำเร็จ: " + record.error};
    record.card.append(element("div", "image-status", messages[record.state]));
    if (record.state === "error") {
      const retry = element("button", "retry-button", "ลองใหม่");
      retry.disabled = Boolean(activeRun) || clearing || Boolean(modelPicker?.saving) || Boolean(capturePicker?.open);
      retry.addEventListener("click", () => record.kind === "capture" && !record.dataUrl ? captureScreen() : scan(record));
      record.card.append(retry);
      if (record.permissionOrigin) {
        const grant = element("button", "retry-button", "อนุญาตรูปจาก " + new URL(record.url).hostname);
        grant.disabled = retry.disabled;
        grant.addEventListener("click", () => {
          const epoch = generation;
          grant.disabled = true;
          // Keep the origin-specific Chrome prompt in the user gesture.
          return chrome.permissions.request({origins: [record.permissionOrigin]}).then(async allowed => {
            if (epoch !== generation || imagesByUrl.get(record.url) !== record) return;
            const tab = await activeMangaTab();
            if (epoch !== generation || !sameSource(source, tab)) return;
            if (!allowed) { show("ยังไม่ได้อนุญาตโดเมนรูปภาพนี้"); return; }
            await scan(record);
          }).catch(() => { if (epoch === generation) show("ขอสิทธิ์โดเมนรูปภาพไม่สำเร็จ กรุณาลองใหม่"); })
            .finally(() => { grant.disabled = Boolean(activeRun) || Boolean(modelPicker?.saving) || Boolean(capturePicker?.open); });
        });
        record.card.append(grant);
      }
      if (record.action === "settings") {
        const settings = element("button", "retry-button", "เปิด Settings");
        settings.addEventListener("click", () => chrome.runtime.openOptionsPage());
        record.card.append(settings);
      } else if (record.action === "usage") {
        const usage = element("button", "retry-button", "ตรวจการใช้งานบัญชี");
        usage.addEventListener("click", () => chrome.tabs.create({url: "https://chatgpt.com/settings/usage"}));
        record.card.append(usage);
      }
    }
  }
  updateReaderUi();
}
function updateRetryButtons() {
  for (const record of imagesByUrl.values()) if (record.state === "error") renderImage(record);
}
function previousContext(record) {
  // Do not feed later images back into a retry of an earlier image.
  return [...imagesByUrl.values()].filter(r => r.state === "success" && r.index < record.index)
    .sort((a, b) => a.index - b.index)
    .flatMap(r => r.regions.map(row => row.source_text + " => " + row.translated_text))
    .join(" ").slice(-1500);
}
function showSummary() {
  const records = [...imagesByUrl.values()];
  const count = state => records.filter(r => r.state === state).length;
  const parts = ["แปลแล้ว " + count("success") + " ภาพ"];
  if (count("empty")) parts.push("ไม่พบข้อความ " + count("empty") + " ภาพ");
  if (count("error")) parts.push("ล้มเหลว " + count("error") + " ภาพ");
  show(parts.join(" · "));
}

async function translateRecord(run, record) {
  if (!await verifySource(run) || !current(run)) return;
  if (run.session && run.session !== continuous) { // Paused before this image was sent.
    if (record.state !== "queued") return; // Already read earlier; keep its dialogue.
    imagesByUrl.delete(record.url);
    record.card.remove();
    updateReaderUi();
    return;
  }
  // Count what is sent, not what is shown: a page that navigates meanwhile still spent quota.
  if (run.session) run.session.count++;
  submissions.push(Date.now());
  if (submissions.length > CONTINUOUS_PER_MINUTE) submissions.shift();
  record.state = "loading";
  record.error = "";
  renderImage(record);
  show("กำลังแปลภาพ " + (record.index + 1));
  let reply;
  try {
    reply = await chrome.runtime.sendMessage({
      type: "MANGA_READER_TRANSLATE", url: record.url, tabId: source.id,
      pageUrl: source.url, context: previousContext(record), profile: run.profile || "",
      ...(run.glossary.length ? {glossary: run.glossary} : {}),
      ...(record.dataUrl ? {dataUrl: record.dataUrl} : {})
    });
  } catch (error) {
    reply = {ok: false, error: error.message || String(error)};
  }
  if (!await verifySource(run) || !current(run)) return;
  const regions = reply?.data?.regions;
  if (!reply?.ok || !Array.isArray(regions) || regions.some(r =>
    !r || typeof r.source_text !== "string" || typeof r.translated_text !== "string")) {
    record.state = "error";
    record.error = reply?.error || "ข้อมูลคำแปลไม่ถูกต้อง กรุณาลองใหม่";
    run.settingsChanged = Boolean(reply?.settingsChanged);
    record.action = reply?.action;
    record.permissionOrigin = null;
    if (record.kind !== "capture" && typeof reply?.permissionOrigin === "string") {
      try {
        if (reply.permissionOrigin === new URL(record.url).origin + "/*") record.permissionOrigin = reply.permissionOrigin;
      } catch { /* Invalid source URLs cannot request new origins. */ }
    }
    if (reply?.stopQueue) run.stopReason = record.error;
    if (run.settingsChanged || run.stopReason) stopContinuous();
  } else {
    if (/^[a-f0-9]{64}$/.test(reply.data.profile)) run.profile = reply.data.profile;
    record.regions = regions;
    record.model = typeof reply.data.model === "string" ? reply.data.model : null;
    record.state = regions.length ? "success" : "empty";
    record.skipped = Number.isInteger(reply.data.skipped) && reply.data.skipped > 0 ? reply.data.skipped : 0;
    record.cacheKey = reply.data.cache_key;
    record.cacheEpoch = reply.data.cache_epoch;
    record.cacheHit = reply.data.cache_hit;
    record.notice = reply.data.cache_warning || "";
    delete record.dataUrl; // Successful crops no longer need image bytes for retry.
  }
  renderImage(record);
}

async function discover(tab) {
  await chrome.scripting.executeScript({target: {tabId: tab.id}, files: ["reader-content.js"]});
  return chrome.tabs.sendMessage(tab.id, {type: "MANGA_READER_DISCOVER", pageUrl: tab.url});
}
async function scan(retryRecord = null, capture = null, automatic = null) {
  if (activeRun || clearing || modelPicker?.saving || capturePicker?.open) return;
  if (capture && (capture.generation !== generation || !sameSource(source, capture.tab))) return;
  if (items.querySelector("textarea")) { show("บันทึกหรือยกเลิกคำแก้ไขก่อนแปลภาพถัดไป"); return; }
  // Capture the generation before the first await, including tab/permission setup.
  const run = {generation, session: automatic?.session};
  activeRun = run;
  setScanDisabled(true);
  updateRetryButtons();
  try {
    const tab = await activeMangaTab();
    if (!current(run)) return;
    if (capture && !sameSource(tab, capture.tab)) { leave("หน้าเปลี่ยนแล้ว กรุณาเลือกพื้นที่ใหม่", tab); return; }
    if (!sameSource(source, tab)) {
      leave("เริ่มบริบทสำหรับหน้านี้", tab);
      openSession(tab);
      run.generation = generation;
      activeRun = run;
      setScanDisabled(true);
      if (items.querySelector("textarea")) { show("บันทึกหรือยกเลิกคำแก้ไขก่อนแปลภาพถัดไป"); return; }
      // An old retry must never be applied to another tab or chapter.
      if (retryRecord) return;
    }
    const origin = new URL(tab.url).origin;
    const pattern = origin + "/*";
    const allowed = capture || retryRecord?.kind === "capture" || await chrome.permissions.contains({origins: [pattern]});
    if (!await verifySource(run) || !current(run)) return;
    if (!allowed) {
      pendingPermission = {tabId: tab.id, pageUrl: tab.url, pattern, generation};
      grantButton.textContent = "อนุญาตเว็บไซต์ " + new URL(tab.url).hostname;
      grantButton.hidden = false;
      show("ต้องอนุญาตให้ Reader อ่านรูปจากเว็บไซต์นี้ก่อน (เฉพาะโดเมนนี้)");
      return;
    }
    clearPendingPermission();
    // One glossary for the whole run, even if the reader edits it meanwhile.
    run.glossary = await ReaderGlossary.terms(tab.url);
    if (!current(run)) return;
    let queue;
    if (capture) {
      // Retain at most three failed crops for explicit retries, in memory only.
      const retained = [...imagesByUrl.values()].filter(r => r.dataUrl);
      while (retained.length >= 3) delete retained.shift().dataUrl;
      const record = {url: "capture:" + crypto.randomUUID(), kind: "capture", dataUrl: capture.dataUrl,
        index: Math.max(-1, ...[...imagesByUrl.values()].map(r => r.index)) + 1,
        state: "queued", regions: [], error: "", card: element("section", "image")};
      imagesByUrl.set(record.url, record);
      items.append(record.card);
      renderImage(record);
      queue = [record];
    } else if (retryRecord) {
      if (imagesByUrl.get(retryRecord.url) !== retryRecord || retryRecord.state !== "error") return;
      queue = [retryRecord];
    } else {
      const images = await discover(tab);
      if (!await verifySource(run) || !current(run)) return;
      if (!Array.isArray(images) || !images.length) {
        throw new Error("ไม่พบรูปที่อ่านได้ ลองเลื่อนให้รูปโหลด หรือกดเลือกพื้นที่แปลจากหน้าจอ");
      }
      queue = [];
      // New images first, or a screen with four would never get past the first three.
      const picked = automatic ? images.filter(image => image.url === automatic.url)
        : [...images.filter(image => !imagesByUrl.has(image.url)), ...images.filter(image => imagesByUrl.has(image.url))].slice(0, 3);
      for (const image of images.filter(image => picked.includes(image))) {
        const existing = imagesByUrl.get(image.url);
        if (existing) {
          if (existing.state !== "error" && !queue.includes(existing)) {
            existing.index = image.index;
            queue.push(existing); // Worker revalidates bytes/profile/context before reuse.
          }
          continue;
        }
        const record = {...image, state: "queued", regions: [], error: "", card: element("section", "image")};
        imagesByUrl.set(image.url, record);
        items.append(record.card);
        renderImage(record);
        queue.push(record);
      }
    }
    for (const record of queue) {
      if (!current(run)) break;
      await translateRecord(run, record);
      if (!current(run)) break;
      if (run.settingsChanged || run.stopReason) {
        for (const remaining of queue) if (remaining.state === "queued") {
          remaining.state = "error";
          remaining.error = run.stopReason ? "ยังไม่ได้ส่งแปล: " + run.stopReason : "ยังไม่ได้ส่งแปล เนื่องจากโมเดลหรือการตั้งค่าเปลี่ยนแล้ว";
          remaining.action = record.action;
          renderImage(remaining);
        }
        break;
      }
    }
    if (current(run)) {
      if (run.stopReason) show("หยุดคิวไว้: " + run.stopReason);
      else if (run.settingsChanged) show("โมเดลหรือการตั้งค่าเปลี่ยนแล้ว หยุดคิวไว้ กดลองใหม่ทีละภาพเมื่อพร้อม");
      else showSummary();
    }
  } catch (error) {
    if (current(run)) show(error.message || String(error));
  } finally {
    // An obsolete finally must not unlock controls owned by a newer run.
    if (current(run)) {
      activeRun = null;
      setScanDisabled(false);
      updateRetryButtons();
      if (run.settingsChanged || run.stopReason) modelPicker?.refreshStatus();
    }
  }
}

function stopContinuous(message) {
  if (continuous) clearInterval(continuous.timer);
  continuous = null;
  delete continuousButton.dataset.on;
  continuousButton.textContent = "อ่านต่อเนื่อง";
  if (message) show(message);
}
// Submits one new visible image at a time, so scrolling fast never builds a backlog.
async function continueReading(session) {
  if (session !== continuous || !session.story || session.checking || activeRun || clearing || modelPicker?.saving ||
      capturePicker?.open || items.querySelector("textarea")) return;
  if (submissions.length >= CONTINUOUS_PER_MINUTE && Date.now() - submissions[0] < 60000) return;
  session.checking = true;
  try {
    const tab = await activeMangaTab();
    if (session !== continuous || tab.status === "loading") return;
    if (tab.id !== session.tabId || ReaderGlossary.story(tab.url) !== session.story) {
      stopContinuous("หยุดอ่านต่อเนื่องเพราะเปลี่ยนแท็บหรือเปลี่ยนเรื่อง");
      return;
    }
    if (!await chrome.permissions.contains({origins: [new URL(tab.url).origin + "/*"]})) {
      if (session !== continuous) return;
      stopContinuous();
      await scan(); // Shows the site-permission request; nothing is submitted without it.
      return;
    }
    const images = await discover(tab);
    if (session !== continuous || activeRun || !Array.isArray(images)) return;
    const next = images.find(image => !sameSource(source, tab) || !imagesByUrl.has(image.url));
    if (!next) return;
    const before = session.count;
    await scan(null, null, {session, url: next.url});
    if (session !== continuous || session.count === before) return;
    // A page that changed before its result could be shown counts as a failure.
    const state = imagesByUrl.get(next.url)?.state;
    session.failures = state === "success" || state === "empty" ? 0 : session.failures + 1;
    continuousButton.textContent = "หยุดอ่านต่อเนื่อง (" + session.count + "/" + CONTINUOUS_IMAGES + ")";
    if (session.failures >= 3) stopContinuous("หยุดอ่านต่อเนื่องเพราะแปลไม่สำเร็จ 3 ภาพติดกัน");
    else if (session.count >= CONTINUOUS_IMAGES) stopContinuous("อ่านต่อเนื่องครบ " + CONTINUOUS_IMAGES + " ภาพแล้ว กดอีกครั้งเพื่ออ่านต่อ");
  } catch (error) {
    if (session === continuous) stopContinuous("หยุดอ่านต่อเนื่อง: " + (error.message || String(error)));
  } finally { session.checking = false; }
}
continuousButton.addEventListener("click", async () => {
  if (continuous) { stopContinuous("หยุดอ่านต่อเนื่องแล้ว ภาพที่ส่งไปแล้วจะแปลจนเสร็จ"); return; }
  const session = continuous = {count: 0, failures: 0};
  session.timer = setInterval(() => continueReading(session), 1500);
  continuousButton.dataset.on = "true"; // The label says what a press does; no pressed state besides.
  continuousButton.textContent = "หยุดอ่านต่อเนื่อง (0/" + CONTINUOUS_IMAGES + ")";
  show("อ่านต่อเนื่อง: เลื่อนหน้ามังงะได้เลย ภาพใหม่ที่เห็นจะแปลทีละภาพ");
  try {
    // Bound to the page that was visible at the press, whatever delays the first image.
    const tab = await activeMangaTab();
    session.tabId = tab.id;
    session.story = ReaderGlossary.story(tab.url);
  } catch (error) {
    if (session === continuous) stopContinuous(error.message);
    return;
  }
  return continueReading(session);
});
scanButton.addEventListener("click", () => scan());
async function captureScreen() {
  if (activeRun || clearing || modelPicker?.saving || capturePicker.open) return;
  if (items.querySelector("textarea")) { show("บันทึกหรือยกเลิกคำแก้ไขก่อนเลือกพื้นที่แปล"); return; }
  const run = {generation};
  activeRun = run;
  setScanDisabled(true);
  updateRetryButtons();
  try {
    const tab = await activeMangaTab();
    if (!current(run)) return;
    if (!sameSource(source, tab)) {
      leave("เตรียมเลือกพื้นที่แปล", tab);
      openSession(tab);
      run.generation = generation;
      activeRun = run;
      setScanDisabled(true);
    }
    clearPendingPermission();
    show("กำลังจับภาพหน้าจอเพื่อให้เลือกพื้นที่ ยังไม่ได้ส่งแปล");
    const reply = await chrome.runtime.sendMessage({type: "MANGA_READER_CAPTURE", tabId: tab.id, pageUrl: tab.url});
    if (!await verifySource(run) || !current(run)) return;
    if (!reply?.ok || !reply.data?.data_url) throw new Error(reply?.error || "จับภาพหน้าจอไม่ได้");
    await capturePicker.show(reply.data.data_url, {generation, tab});
    if (current(run)) show("เลือกพื้นที่ในภาพด้านบน แล้วกดส่งพื้นที่ที่เลือกแปล");
  } catch (error) { if (current(run)) show(error.message || String(error)); }
  finally {
    if (current(run)) { activeRun = null; setScanDisabled(false); updateRetryButtons(); }
  }
}
captureButton.addEventListener("click", captureScreen);
// permissions.request must run directly in the click handler for Chrome's user gesture.
grantButton.addEventListener("click", () => {
  const request = pendingPermission;
  if (!request) return;
  return chrome.permissions.request({origins: [request.pattern]}).then(async allowed => {
    if (request !== pendingPermission || request.generation !== generation) return;
    const tab = await activeMangaTab();
    if (request !== pendingPermission || request.generation !== generation) return;
    if (tab.id !== request.tabId || tab.url !== request.pageUrl) {
      leave("เปลี่ยนแท็บหรือหน้าแล้ว กดแปลภาพที่เห็นอีกครั้ง", tab);
      return;
    }
    if (!allowed) {
      show("ยังไม่ได้อนุญาตเว็บไซต์นี้ จึงไม่สามารถอ่านรูปในหน้านี้ได้");
      return;
    }
    clearPendingPermission();
    await scan();
  }).catch(error => {
    if (request === pendingPermission && request.generation === generation) show("ขอสิทธิ์เข้าถึงเว็บไม่สำเร็จ: " + (error.message || error));
  });
});

chrome.tabs.onActivated.addListener(info => {
  if (source && info.windowId === source.windowId && info.tabId !== source.id) {
    leave("เปลี่ยนแท็บแล้ว กดแปลภาพที่เห็นเพื่อเริ่มบริบทใหม่", {id: info.tabId});
  }
  return resume(info);
});
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === "loading" || (change.url && change.url !== parked.get(tabId)?.source.url)) parked.delete(tabId);
  if (source?.id === tabId && (change.status === "loading" || (change.url && change.url !== source.url))) {
    reset("หน้าเปลี่ยนหรือโหลดใหม่แล้ว กดแปลภาพที่เห็นเพื่อเริ่มบริบทใหม่");
  }
});
chrome.tabs.onRemoved.addListener(tabId => {
  parked.delete(tabId);
  if (source?.id === tabId) reset("ปิดแท็บต้นฉบับแล้ว กรุณาเปิดหน้ามังงะ");
});
document.getElementById("reset").addEventListener("click", () => {
  stopContinuous();
  reset("เริ่มใหม่แล้ว");
  // The visible tab's session may be set aside, for example after using another window.
  activeMangaTab().then(tab => parked.delete(tab.id)).catch(() => {});
});
// Coming back from another window sends no tab event.
window.addEventListener("focus", () => activeMangaTab()
  .then(tab => resume({tabId: tab.id, windowId: tab.windowId})).catch(() => {}));
clearButton.addEventListener("click", async () => {
  if (clearing || modelPicker?.saving) return;
  clearing = true;
  clearButton.disabled = true;
  parked.clear();
  stopContinuous();
  reset("กำลังลบคำแปลและคำแก้ไขที่บันทึกไว้…");
  try {
    const reply = await chrome.runtime.sendMessage({type: "MANGA_READER_CLEAR_CACHE"});
    if (!reply?.ok) throw new Error(reply?.error || "ลบข้อมูลไม่สำเร็จ กรุณาลองอีกครั้ง");
    show("ลบคำแปลและคำแก้ไขที่บันทึกไว้ทั้งหมดแล้ว");
  } catch (error) { show(error.message || String(error)); }
  finally {
    clearing = false;
    clearButton.disabled = false;
    setScanDisabled(Boolean(activeRun));
  }
});
chrome.storage.onChanged.addListener((changes, area) => {
  const change = changes.mangaReaderCacheV1;
  if (area === "local" && change?.oldValue?.epoch && change.oldValue.epoch !== change.newValue?.epoch) {
    parked.clear();
    stopContinuous();
    reset("ข้อมูลที่บันทึกไว้ถูกลบแล้ว กดแปลภาพที่เห็นเพื่อเริ่มใหม่");
  }
});
document.getElementById("settings").addEventListener("click", () => chrome.runtime.openOptionsPage());
for (const id of ["settings", "reset", "clear-cache"]) {
  document.getElementById(id).addEventListener("click", () => { menu.open = false; });
}
menu.addEventListener("keydown", event => {
  if (event.key === "Escape") { menu.open = false; menu.querySelector("summary")?.focus(); }
});
menu.addEventListener("toggle", () => { if (menu.open) { modelPicker?.close(); glossary.details.open = false; } });
updateReaderUi();
const glossary = new ReaderGlossary({pageUrl: async () => (await activeMangaTab()).url,
  onOpen: () => { menu.open = false; modelPicker.close(); }});
modelPicker = new ReaderModelPicker({onOpen: () => { menu.open = false; glossary.details.open = false; }, onBusyChange: () => {
  setScanDisabled(Boolean(activeRun) || clearing);
  updateRetryButtons();
}});
capturePicker = new ReaderCapture({onConfirm: (dataUrl, context) => scan(null, {...context, dataUrl}),
  onChange: () => {
    emptyState.hidden = Boolean(capturePicker?.open) || imagesByUrl.size > 0;
    setScanDisabled(Boolean(activeRun) || clearing);
    updateRetryButtons();
  }, onError: show});
