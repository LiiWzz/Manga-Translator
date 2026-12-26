const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const {test} = require("node:test");

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
}
function event() {
  const listeners = [];
  return {
    addListener(listener) { listeners.push(listener); },
    async emit(...args) { await Promise.all(listeners.map(fn => fn(...args))); }
  };
}
class Element {
  constructor(tag = "div") {
    this.tagName = tag;
    this.children = [];
    this.listeners = {};
    this.hidden = false;
    this.disabled = false;
    this.value = "";
    this.ownText = "";
    this.dataset = {};
    this.attributes = {};
    this.style = {setProperty(name, value) { this[name] = value; }};
  }
  set textContent(value) { this.ownText = String(value); this.children = []; }
  get textContent() { return this.ownText + this.children.map(el => el.textContent).join(" "); }
  append(...children) { children.forEach(el => { el.parent = this; this.children.push(el); }); }
  replaceChildren(...children) { this.ownText = ""; this.children = []; this.append(...children); }
  remove() { this.parent.children = this.parent.children.filter(el => el !== this); }
  focus() {}
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  removeAttribute(name) { delete this.attributes[name]; if (name === "src") this.src = ""; }
  getBoundingClientRect() { return {left: 0, top: 0, width: 320, height: 200}; }
  setPointerCapture() {}
  async decode() {}
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
  async click() {
    if (!this.disabled) await Promise.all((this.listeners.click || []).map(fn => fn()));
  }
  async emit(name, event = {}) { await Promise.all((this.listeners[name] || []).map(fn => fn(event))); }
  querySelector(tag) { return descendants(this).find(el => el.tagName === tag) || null; }
}
function descendants(el) { return el.children.flatMap(child => [child, ...descendants(child)]); }
function harness({savedAppearance, modelAccess = false} = {}) {
  const elements = Object.fromEntries(["status", "items", "scan", "grant", "reset", "settings", "clear-cache",
    "empty-state", "reading-count", "source-label", "reader-menu", "show-source", "theme", "font-smaller", "font-larger",
    "model-picker", "model-summary", "model-current", "model-count", "model-select", "model-reload", "model-status", "model-settings",
    "capture", "capture-preview", "capture-surface", "capture-image", "capture-selection", "capture-size", "capture-confirm", "capture-cancel", "capture-all", "continuous",
    "glossary", "glossary-summary", "glossary-story", "glossary-terms", "glossary-save", "glossary-status"].map(id => [id, new Element()]));
  elements["capture-image"].naturalWidth = 1600;
  elements["capture-image"].naturalHeight = 1000;
  const root = new Element("html");
  const state = {
    savedAppearance, stored: {}, now: 0, timers: new Set(),
    credentials: modelAccess ? {mangaCapability: "generated-reader", mangaSettingsCapability: "generated-manager"} : {},
    model: "vision-a", modelVersion: "a".repeat(64), modelCalls: [], windowEvents: {},
    catalog: [{slug: "vision-a", display_name: "Vision A"}, {slug: "vision-b", display_name: "Vision B"}],
    tab: {id: 1, windowId: 1, url: "https://reader.example/chapter/1"},
    images: [{index: 0, url: "https://reader.example/1.png"}],
    calls: [],
    captures: [], cropCalls: [],
    capture: async () => ({ok: true, data: {data_url: "data:image/png;base64,Z2VuZXJhdGVkLXNjcmVlbg=="}}),
    translate: async () => reply(),
    permission: async () => true,
    requestPermission: async () => true,
    inject: async () => {},
    discover: null
  };
  const chrome = {
    tabs: {
      query: async () => [{...state.tab}], get: async () => ({...state.tab}),
      onActivated: event(), onUpdated: event(), onRemoved: event(),
      sendMessage: async (_id, message) => message.type === "MANGA_READER_DISCOVER"
        ? state.discover ? state.discover() : state.images : true
    },
    permissions: {contains: options => state.permission(options), request: options => state.requestPermission(options)},
    scripting: {executeScript: () => state.inject()},
    storage: {onChanged: event(), local: {
      setAccessLevel: async () => {},
      get: async () => ({mangaReaderAppearance: state.savedAppearance, ...state.credentials, ...structuredClone(state.stored)}),
      set: async ({mangaReaderAppearance, ...rest}) => {
        if (mangaReaderAppearance) state.savedAppearance = mangaReaderAppearance;
        Object.assign(state.stored, structuredClone(rest));
      }
    }},
    runtime: {
      sendMessage: message => {
        if (message.type === "MANGA_READER_CAPTURE") { state.captures.push(message); return state.capture(message); }
        if (message.type !== "MANGA_READER_TRANSLATE") return state.mutate ? state.mutate(message) : Promise.resolve({ok: true});
        state.calls.push(message);
        return state.translate(message);
      },
      openOptionsPage() {}
    }
  };
  const fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    state.modelCalls.push({path, options});
    if (state.modelRequest) { const result = await state.modelRequest(path, options); if (result) return result; }
    const response = body => ({ok: true, status: 200, json: async () => body});
    if (path === "/api/v1/provider/status") return response({connected: true, plan_usage_enabled: true, model: state.model});
    if (path === "/api/v1/settings/models") return response({models: state.catalog, model: state.model, version: state.modelVersion});
    if (path === "/api/v1/settings/model") {
      state.model = JSON.parse(options.body).slug;
      state.modelVersion = "b".repeat(64);
      return response({model: state.model, version: state.modelVersion});
    }
    throw new Error("Unexpected model request");
  };
  vm.runInNewContext(["connection-errors.js", "reader-models.js", "reader-capture.js", "reader-glossary.js", "reader-panel.js"]
    .map(file => fs.readFileSync("apps/extension/" + file, "utf8")).join("\n"), {
    chrome, URL, crypto, AbortSignal, structuredClone, fetch,
    Date: {now: () => state.now}, setInterval: fn => { state.timers.add(fn); return fn; }, clearInterval: fn => state.timers.delete(fn), window: {addEventListener(name, handler) { (state.windowEvents[name] ||= event()).addListener(handler); }},
    document: {documentElement: root, getElementById: id => elements[id], createElement: tag => {
      const element = new Element(tag);
      if (tag === "canvas") {
        element.getContext = () => ({drawImage: (...args) => state.cropCalls.push(args.slice(1))});
        element.toDataURL = () => "data:image/png;base64,Z2VuZXJhdGVkLWNyb3A=";
      }
      return element;
    }}
  });
  return {
    state, chrome, elements, root,
    scan: () => elements.scan.click(),
    reset: () => elements.reset.click(),
    async openModels() { elements["model-picker"].open = true; await elements["model-picker"].emit("toggle"); await settle(); },
    async chooseModel(slug) { elements["model-select"].value = slug; await elements["model-select"].emit("change"); await settle(); },
    text: () => elements.items.textContent,
    retry: () => descendants(elements.items).find(el => el.tagName === "button" && el.textContent === "ลองใหม่")?.click()
  };
}
function reply(source = "HELLO", translated = "สวัสดี") {
  return {ok: true, data: {cache_key: "a".repeat(64), regions: [{source_text: source, translated_text: translated}]}};
}
async function settle() { for (let i = 0; i < 8; i++) await new Promise(setImmediate); }

test("failed image keeps its error and retries only on explicit request while success is revalidated", async () => {
  const h = harness();
  h.state.images.push({index: 1, url: "https://reader.example/2.png"});
  h.state.translate = async message => message.url.endsWith("1.png") ? reply() : {ok: false, error: "Image HTTP 503"};
  await h.scan();
  assert.match(h.text(), /Image HTTP 503/);
  assert.match(h.text(), /สวัสดี/);
  await h.scan();
  assert.equal(h.state.calls.length, 3, "scan revalidates success but must not retry failure");
  h.state.translate = async () => reply("BYE", "ลาก่อน");
  await h.retry();
  assert.equal(h.state.calls.length, 4);
  assert.match(h.state.calls[3].url, /2.png$/);
  assert.doesNotMatch(h.text(), /Image HTTP 503/);
  assert.match(h.text(), /ลาก่อน/);
});

test("transport exceptions are visible per image and do not stop other images", async () => {
  const h = harness();
  h.state.images.push({index: 1, url: "https://reader.example/2.png"});
  h.state.translate = async message => {
    if (message.url.endsWith("1.png")) throw new Error("Worker disconnected");
    return reply();
  };
  await h.scan();
  assert.match(h.text(), /Worker disconnected/);
  assert.match(h.text(), /สวัสดี/);
  assert.equal(h.state.calls.length, 2);
});

test("empty images are remembered and have a visible status", async () => {
  const h = harness();
  h.state.translate = async () => ({ok: true, data: {regions: []}});
  await h.scan();
  assert.match(h.text(), /ไม่พบ/);
  await h.scan();
  assert.equal(h.state.calls.length, 2, "empty images are revalidated before persistent reuse");
  assert.equal(h.elements.items.children.length, 1);
});

test("the reader is told how many balloons were left out, also after a cached reuse", async () => {
  const h = harness();
  h.state.translate = async () => { const r = reply(); r.data.skipped = 2; return r; };
  await h.scan();
  assert.match(h.text(), /สวัสดี/);
  assert.match(h.text(), /ข้าม 2 บอลลูน/);
  const w = workerHarness();
  w.inference = async () => ({ok: true, json: async () => ({skipped: 2, profile: w.profile,
    regions: [{source_text: "HELLO", translated_text: "สวัสดี"}]})});
  assert.equal((await w.send()).data.skipped, 2);
  const again = await w.send();
  assert.equal(again.data.cache_hit, true);
  assert.equal(again.data.skipped, 2);
});

test("malformed successful responses become retryable image errors", async () => {
  const h = harness();
  h.state.translate = async () => ({ok: true, data: {}});
  await h.scan();
  assert.match(h.text(), /ลองใหม่/);
});

test("reset discards a late reply and stops the remaining queue", async () => {
  const h = harness(), pending = deferred();
  h.state.images.push({index: 1, url: "https://reader.example/2.png"});
  h.state.translate = () => pending.promise;
  const run = h.scan();
  await settle();
  assert.equal(h.state.calls.length, 1);
  await h.reset();
  pending.resolve(reply());
  await run;
  assert.equal(h.text(), "");
  assert.equal(h.state.calls.length, 1);
  assert.match(h.elements.status.textContent, /เริ่มใหม่/);
  h.state.translate = async () => reply();
  await h.scan();
  assert.equal(h.state.calls.length, 3, "new scan revalidates both visible images");
});

test("an older run cannot unlock the scan button while a new run is pending", async () => {
  const h = harness(), old = deferred(), current = deferred();
  h.state.translate = () => old.promise;
  const first = h.scan();
  await settle();
  await h.reset();
  h.state.translate = () => current.promise;
  const second = h.scan();
  await settle();
  assert.equal(h.state.calls.length, 2);
  old.resolve(reply("OLD", "เก่า"));
  await first;
  assert.equal(h.elements.scan.disabled, true);
  assert.doesNotMatch(h.text(), /เก่า/);
  current.resolve(reply("NEW", "ใหม่"));
  await second;
  assert.equal(h.elements.scan.disabled, false);
  assert.match(h.text(), /ใหม่/);
});

for (const stage of ["permission", "inject", "discover"]) {
  test(`reset during ${stage} prevents any translation request`, async () => {
    const h = harness(), pending = deferred();
    h.state[stage] = () => pending.promise;
    const run = h.scan();
    await settle();
    await h.reset();
    pending.resolve(stage === "discover" ? h.state.images : true);
    await run;
    assert.equal(h.state.calls.length, 0);
    assert.equal(h.text(), "");
    assert.match(h.elements.status.textContent, /เริ่มใหม่/);
  });
}

test("context is preserved within a chapter and isolated when the source changes", async () => {
  const h = harness();
  await h.scan();
  h.state.images = [{index: 1, url: "https://reader.example/2.png"}];
  await h.scan();
  assert.match(h.state.calls[1].context, /HELLO/);
  h.state.tab = {...h.state.tab, id: 2};
  await h.scan();
  assert.equal(h.state.calls[2].context, "");
  h.state.tab.url = "https://reader.example/chapter/2";
  await h.scan();
  assert.equal(h.state.calls[3].context, "");
});

for (const change of ["activation", "navigation", "reload", "removed"]) {
  test(`${change} invalidates pending replies and queued work`, async () => {
    const h = harness(), pending = deferred();
    h.state.images.push({index: 1, url: "https://reader.example/2.png"});
    h.state.translate = () => pending.promise;
    const run = h.scan();
    await settle();
    if (change === "activation") {
      h.state.tab = {...h.state.tab, id: 2};
      await h.chrome.tabs.onActivated.emit({tabId: 2, windowId: 1});
    } else if (change === "removed") {
      await h.chrome.tabs.onRemoved.emit(1);
    } else {
      if (change === "navigation") h.state.tab.url += "#chapter2";
      await h.chrome.tabs.onUpdated.emit(1, change === "reload" ? {status: "loading"} : {url: h.state.tab.url});
    }
    pending.resolve(reply());
    await run;
    assert.equal(h.text(), "");
    assert.equal(h.state.calls.length, 1);
  });
}

test("source changes without a delivered tab event are caught before using a reply", async () => {
  const h = harness(), pending = deferred();
  h.state.translate = () => pending.promise;
  const run = h.scan();
  await settle();
  h.state.tab.url += "/next";
  pending.resolve(reply());
  await run;
  assert.equal(h.text(), "");
});

test("a stale permission grant after reset cannot start scanning", async () => {
  const h = harness(), pending = deferred();
  h.state.permission = async () => false;
  await h.scan();
  h.state.requestPermission = () => pending.promise;
  const grant = h.elements.grant.click();
  await h.reset();
  h.state.permission = async () => true;
  pending.resolve(true);
  await grant;
  await settle();
  assert.equal(h.state.calls.length, 0);
});

test("retry of an earlier image excludes later dialogue from context", async () => {
  const h = harness();
  h.state.images.push({index: 1, url: "https://reader.example/2.png"});
  h.state.translate = async message => message.url.endsWith("1.png")
    ? {ok: false, error: "Retry later"} : reply("FUTURE", "ภายหลัง");
  await h.scan();
  h.state.translate = async () => reply();
  await h.retry();
  assert.equal(h.state.calls[2].context, "");
});

test("edits survive a scan and become context for the next image", async () => {
  const h = harness();
  await h.scan();
  await descendants(h.elements.items).find(el => el.tagName === "button" && el.textContent === "แก้คำแปล").click();
  h.elements.items.querySelector("textarea").value = "คำที่แก้ไข";
  await descendants(h.elements.items).find(el => el.tagName === "button" && el.textContent === "บันทึก").click();
  h.state.images = [{index: 1, url: "https://reader.example/2.png"}];
  await h.scan();
  assert.match(h.text(), /คำที่แก้ไข/);
  assert.match(h.state.calls[1].context, /คำที่แก้ไข/);
});

test("a pending grant for a different page cannot submit a translation", async () => {
  const h = harness(), pending = deferred();
  h.state.permission = async () => false;
  await h.scan();
  h.state.requestPermission = () => pending.promise;
  const grant = h.elements.grant.click();
  h.state.tab.url += "/next";
  h.state.permission = async () => true;
  pending.resolve(true);
  await grant;
  assert.equal(h.state.calls.length, 0);
});

test("an inaccessible source invalidates the session even without a tab event", async () => {
  const h = harness(), pending = deferred();
  h.state.translate = () => pending.promise;
  const run = h.scan();
  await settle();
  h.state.tab.url = "chrome://extensions/";
  pending.resolve(reply());
  await run;
  assert.equal(h.text(), "");
  assert.equal(h.elements.scan.disabled, false);
});

function contentHarness() {
  let listener;
  const state = {scrolled: [], location: {href: "https://reader.example/chapter/1"}};
  const image = name => ({
    currentSrc: "https://reader.example/" + name + ".png", complete: true,
    naturalWidth: 500, naturalHeight: 700,
    getBoundingClientRect: () => ({width: 500, top: 0, bottom: 700}),
    scrollIntoView: () => state.scrolled.push(name)
  });
  state.images = [image("original")];
  vm.runInNewContext(fs.readFileSync("apps/extension/reader-content.js", "utf8"), {
    window: {}, location: state.location, innerHeight: 800,
    document: {get images() { return state.images; }},
    chrome: {runtime: {onMessage: {addListener(fn) { listener = fn; }}}}
  });
  state.send = message => { let result; listener(message, {}, reply => { result = reply; }); return result; };
  state.image = image;
  return state;
}

test("locate uses image identity after lazy-loaded DOM insertion", () => {
  const h = contentHarness();
  h.images.unshift(h.image("inserted"));
  assert.equal(h.send({type: "MANGA_READER_LOCATE", pageUrl: h.location.href, url: "https://reader.example/original.png", index: 0}), true);
  assert.deepEqual(h.scrolled, ["original"]);
});

test("content discovery reports more visible images than one scan submits", () => {
  const h = contentHarness();
  h.images.push(...[2, 3, 4].map(n => h.image("extra" + n)));
  assert.equal(h.send({type: "MANGA_READER_DISCOVER", pageUrl: h.location.href}).length, 4);
});

test("content discovery and locate reject a stale chapter URL", () => {
  const h = contentHarness(), pageUrl = h.location.href;
  h.location.href += "/next";
  assert.equal(h.send({type: "MANGA_READER_DISCOVER", pageUrl}), false);
  assert.equal(h.send({type: "MANGA_READER_LOCATE", pageUrl, url: h.images[0].currentSrc}), false);
  assert.deepEqual(h.scrolled, []);
});

function workerHarness({storage = {}} = {}) {
  let listener;
  const state = {
    tab: {id: 1, windowId: 1, url: "https://reader.example/chapter/1", status: "complete"},
    active: true, fetched: [], beforeBlob: () => {},
    profile: "1".repeat(64), imageBytes: "generated-test-bytes", storage,
    message: {type: "MANGA_READER_TRANSLATE", tabId: 1, pageUrl: "https://reader.example/chapter/1", url: "https://reader.example/1.png", context: "prior dialogue"}
  };
  const context = vm.createContext({
    URL, FormData, Blob, atob, AbortSignal, console, crypto, TextEncoder, Uint8Array,
    importScripts: file => vm.runInContext(fs.readFileSync("apps/extension/" + file, "utf8"), context),
    chrome: {
      sidePanel: {setPanelBehavior: async () => {}},
      runtime: {id: "test-extension", onMessage: {addListener(fn) { listener = fn; }}},
      permissions: {contains: async options => state.permission ? state.permission(options) : true},
      storage: {local: {
        setAccessLevel: async options => { state.accessLevel = options.accessLevel; },
        get: async keys => {
          const all = {mangaCapability: "test-only-local-capability", ...state.storage};
          return structuredClone(Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(key => [key, all[key]])));
        },
        set: async data => {
          if (state.failStorage) throw new Error("Quota exceeded");
          Object.assign(state.storage, structuredClone(data));
        }
      }},
      tabs: {get: async () => ({...state.tab}), query: async () => state.active ? [{...state.tab}] : [],
        captureVisibleTab: async (windowId, options) => {
          state.captureCalls = (state.captureCalls || 0) + 1;
          assert.equal(windowId, state.tab.windowId); assert.equal(options.format, "png");
          if (state.capture) return state.capture();
          return "data:image/png;base64,Z2VuZXJhdGVkLXNjcmVlbg==";
        }}
    },
    fetch: async (url, options) => {
      state.fetched.push(url);
      if (state.offline && url.startsWith("http://127.0.0.1")) throw new TypeError("Failed to fetch");
      if (options?.body) state.form = options.body;
      if (url.startsWith("https:")) assert.equal(options.cache, "no-store");
      if (url.startsWith("https:")) return {
        ok: true, headers: new Headers({"content-type": "image/png"}),
        blob: async () => { await state.beforeBlob(); return new Blob([state.imageBytes], {type: "image/png"}); }
      };
      if (url.endsWith("/profile")) return state.profileResponse || {ok: true, json: async () => ({fingerprint: state.profile, glossary: true})};
      if (state.inference) return state.inference();
      return {ok: true, json: async () => ({regions: [{source_text: "HELLO", translated_text: "สวัสดี"}], profile: state.profile})};
    }
  });
  state.chrome = context.chrome;
  vm.runInContext(fs.readFileSync("apps/extension/background.js", "utf8"), context);
  state.send = (message = state.message, sender = {id: "test-extension", url: "chrome-extension://test-extension/reader-panel.html"}) => new Promise(resolve => listener(message, sender, resolve));
  return state;
}

for (const code of ["reconnect_required", "permission_required", "usage_limit", "unsupported_capability"]) {
  test("global failure " + code + " stops unsent Reader images and offers recovery", async () => {
    const h = harness();
    h.state.images.push({index: 1, url: "https://reader.example/2.png"});
    h.state.translate = async () => ({ok: false, error: "Generated recovery reason", stopQueue: true,
      errorCode: code, action: code === "usage_limit" ? "usage" : "settings"});
    await h.scan();
    assert.equal(h.state.calls.length, 1);
    assert.match(h.text(), /ยังไม่ได้ส่งแปล/);
    assert.match(h.elements.status.textContent, /หยุดคิวไว้/);
    assert.match(h.text(), code === "usage_limit" ? /ตรวจการใช้งานบัญชี/ : /เปิด Settings/);
  });
}

test("worker preserves safe error categories and omits raw provider text", async () => {
  const h = workerHarness();
  h.inference = () => ({ok: false, status: 429, json: async () => ({detail: {
    code: "usage_limit", message: "PRIVATE provider text", stop_queue: true, action: "usage"}})});
  const result = await h.send();
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "usage_limit");
  assert.equal(result.stopQueue, true);
  assert.equal(result.action, "usage");
  assert.doesNotMatch(result.error, /PRIVATE/);
});

test("unknown error response text never reaches Reader", async () => {
  const h = workerHarness();
  h.inference = () => ({ok: false, status: 400, json: async () => ({detail: "PRIVATE generated payload"})});
  const result = await h.send();
  assert.equal(result.errorCode, "invalid_response");
  assert.equal(result.stopQueue, false);
  assert.doesNotMatch(result.error, /PRIVATE/);
});

test("displayed dialogue keeps its source model when the next model changes", async () => {
  const h = harness({modelAccess: true});
  h.state.translate = async () => ({ok: true, data: {regions: [{source_text: "HELLO", translated_text: "สวัสดี"}], model: "vision-a"}});
  await settle(); await h.scan();
  assert.match(h.text(), /โมเดลของคำแปลนี้: vision-a/);
  await h.openModels(); await h.chooseModel("vision-b");
  assert.equal(h.elements["model-current"].textContent, "Vision B");
  assert.match(h.text(), /โมเดลของคำแปลนี้: vision-a/);
  assert.equal(h.state.calls.length, 1);
});

test("Reader marks a legacy result as unknown instead of borrowing the selected model", async () => {
  const h = harness({modelAccess: true}); await settle(); await h.scan();
  assert.match(h.text(), /ไม่ทราบโมเดลที่ใช้/);
  assert.doesNotMatch(h.text(), /โมเดลของคำแปลนี้: vision-a/);
});

test("provider permission failure does not revoke valid model management pairing", async () => {
  const h = harness({modelAccess: true}); await settle();
  h.state.modelRequest = path => path.endsWith("/models") ? {ok: false, status: 403,
    json: async () => ({detail: {code: "permission_required"}})} : undefined;
  await h.elements["model-reload"].click();
  assert.match(h.elements["model-status"].textContent, /ตรวจสิทธิ์/);
  assert.doesNotMatch(h.elements["model-status"].textContent, /จับคู่ใหม่/);
  h.state.modelRequest = null;
  await h.elements["model-reload"].click();
  assert.equal(h.elements["model-select"].disabled, false);
});

test("worker submits a reader request only for the active source page", async () => {
  const h = workerHarness();
  assert.equal((await h.send()).ok, true);
  assert.equal(h.fetched.length, 3);
  assert.match(h.fetched[2], /reader\/translate$/);
  assert.equal(h.accessLevel, "TRUSTED_CONTEXTS");
});

for (const change of ["url", "inactive", "loading", "missing-page-url"]) {
  test(`worker rejects ${change} before fetching the image`, async () => {
    const h = workerHarness();
    if (change === "url") h.tab.url += "/next";
    if (change === "inactive") h.active = false;
    if (change === "loading") h.tab.status = "loading";
    if (change === "missing-page-url") delete h.message.pageUrl;
    assert.equal((await h.send()).ok, false);
    assert.equal(h.fetched.length, 0);
  });
}

test("worker does not submit inference after navigation during image fetch", async () => {
  const h = workerHarness();
  h.beforeBlob = () => { h.tab.url += "/next"; };
  assert.equal((await h.send()).ok, false);
  assert.equal(h.fetched.length, 1, "old context must not reach the API");
});

test("worker reuses persisted translations and corrections after service-worker restart", async () => {
  const first = workerHarness();
  const initial = await first.send();
  assert.equal(initial.data.cache_hit, false);
  assert.equal((await first.send({type: "MANGA_READER_SAVE_EDIT", key: initial.data.cache_key, epoch: initial.data.cache_epoch, index: 0, text: "แก้ถาวร"})).ok, true);
  const reopened = workerHarness({storage: first.storage});
  const reused = await reopened.send();
  assert.equal(reused.data.cache_hit, true);
  assert.equal(reused.data.regions[0].translated_text, "แก้ถาวร");
  assert.equal(reopened.fetched.filter(url => url.endsWith("/translate")).length, 0);
  assert.equal(reopened.fetched.filter(url => url.startsWith("https:")).length, 1, "image is revalidated");
});

for (const change of ["image", "profile", "context", "chapter"]) {
  test(`worker invalidates saved data when ${change} changes`, async () => {
    const h = workerHarness(), original = await h.send();
    if (change === "image") h.imageBytes += "changed";
    if (change === "profile") h.profile = "2".repeat(64);
    if (change === "context") h.message.context = "changed previous dialogue";
    if (change === "chapter") { h.message.pageUrl += "/next"; h.tab.url = h.message.pageUrl; }
    const updated = await h.send();
    assert.equal(updated.ok, true);
    assert.equal(updated.data.cache_hit, false);
    assert.notEqual(updated.data.cache_key, original.data.cache_key);
    assert.equal(h.fetched.filter(url => url.endsWith("/translate")).length, 2);
  });
}

test("worker shows a persistence warning when storage fails without losing translation", async () => {
  const h = workerHarness();
  h.failStorage = true;
  const response = await h.send();
  assert.equal(response.ok, true);
  assert.equal(response.data.cache_key, null);
  assert(response.data.cache_warning);
  assert.equal(response.data.regions[0].translated_text, "สวัสดี");
});

test("content scripts cannot read, edit or clear persistent Reader results", async () => {
  const h = workerHarness(), sender = {id: "test-extension", url: h.tab.url, tab: h.tab};
  for (const message of [h.message, {type: "MANGA_READER_CLEAR_CACHE"},
    {type: "MANGA_READER_SAVE_EDIT", key: "a".repeat(64), index: 0, text: "แก้"}]) {
    assert.equal((await h.send(message, sender)).ok, false);
  }
  assert.equal(h.fetched.length, 0);
});

test("reopening the panel restores a correction without another inference", async () => {
  const worker = workerHarness(), first = harness();
  first.state.translate = message => worker.send(message);
  first.state.mutate = message => worker.send(message);
  await first.scan();
  await descendants(first.elements.items).find(el => el.tagName === "button" && el.textContent === "แก้คำแปล").click();
  first.elements.items.querySelector("textarea").value = "คำแก้ที่อยู่ข้ามครั้ง";
  await descendants(first.elements.items).find(el => el.tagName === "button" && el.textContent === "บันทึก").click();
  const restarted = workerHarness({storage: worker.storage}), second = harness();
  second.state.translate = message => restarted.send(message);
  await second.scan();
  assert.match(second.text(), /คำแก้ที่อยู่ข้ามครั้ง/);
  assert.match(second.text(), /บันทึกไว้/);
  assert.equal(restarted.fetched.filter(url => url.endsWith("/translate")).length, 0);
});

test("a failed durable edit keeps the editor open and does not display it as saved", async () => {
  const h = harness();
  await h.scan();
  await descendants(h.elements.items).find(el => el.tagName === "button" && el.textContent === "แก้คำแปล").click();
  h.elements.items.querySelector("textarea").value = "ยังไม่ได้บันทึก";
  h.state.mutate = async () => ({ok: false, error: "Storage full"});
  await descendants(h.elements.items).find(el => el.tagName === "button" && el.textContent === "บันทึก").click();
  assert(h.elements.items.querySelector("textarea"));
  assert.match(h.text(), /สวัสดี/);
  assert.match(h.elements.status.textContent, /Storage full/);
});

test("clear during inference discards late results and prevents cache resurrection", {timeout: 5000}, async () => {
  const worker = workerHarness(), h = harness(), pending = deferred(), entered = deferred();
  worker.inference = () => { entered.resolve(); return pending.promise; };
  h.state.translate = message => worker.send(message);
  h.state.mutate = message => worker.send(message);
  const run = h.scan();
  // Native image hashing can outlive any fixed count of event-loop turns.
  await entered.promise;
  assert.equal(worker.fetched.filter(url => url.endsWith("/translate")).length, 1);
  await h.elements["clear-cache"].click();
  pending.resolve({ok: true, json: async () => ({profile: worker.profile, regions: reply().data.regions})});
  await run;
  assert.equal(h.text(), "");
  assert.deepEqual(worker.storage.mangaReaderCacheV1.entries, []);
});

test("clearing in another panel invalidates this panel's pending result", async () => {
  const h = harness(), pending = deferred();
  h.state.translate = () => pending.promise;
  const run = h.scan();
  await settle();
  await h.chrome.storage.onChanged.emit({mangaReaderCacheV1: {oldValue: {epoch: "old"}, newValue: {epoch: "new"}}}, "local");
  pending.resolve(reply());
  await run;
  assert.equal(h.text(), "");
});

test("scan preserves an unsaved editor until the reader saves or cancels", async () => {
  const h = harness();
  await h.scan();
  await descendants(h.elements.items).find(el => el.tagName === "button" && el.textContent === "แก้คำแปล").click();
  h.elements.items.querySelector("textarea").value = "ยังแก้ไม่เสร็จ";
  await h.scan();
  assert.equal(h.state.calls.length, 1);
  assert.equal(h.elements.items.querySelector("textarea").value, "ยังแก้ไม่เสร็จ");
  await descendants(h.elements.items).find(el => el.tagName === "button" && el.textContent === "ยกเลิก").click();
  await h.scan();
  assert.equal(h.state.calls.length, 2);
});

test("worker persists empty results without repeated inference", async () => {
  const worker = workerHarness();
  worker.inference = async () => ({ok: true, json: async () => ({profile: worker.profile, regions: []})});
  assert.equal((await worker.send()).data.regions.length, 0);
  assert.equal((await worker.send()).data.cache_hit, true);
  assert.equal(worker.fetched.filter(url => url.endsWith("/translate")).length, 1);
});

test("a revoked pairing cannot reuse cached dialogue through a failed profile check", async () => {
  const worker = workerHarness();
  assert.equal((await worker.send()).ok, true);
  worker.profileResponse = {ok: false, status: 401};
  assert.equal((await worker.send()).ok, false);
  assert.equal(worker.fetched.filter(url => url.endsWith("/translate")).length, 1);
});

test("reading controls change appearance without requesting translation", async () => {
  const h = harness();
  await h.elements["show-source"].click();
  await h.elements.theme.click();
  await h.elements["font-larger"].click();
  assert.equal(h.root.dataset.source, "visible");
  assert.equal(h.root.dataset.theme, "dark");
  assert.equal(h.root.style["--reader-font-size"], "20px");
  assert.equal(h.elements["show-source"].getAttribute("aria-pressed"), "true");
  assert.equal(h.state.calls.length, 0);
  assert.equal(h.state.savedAppearance.fontSize, 20);
});

test("font controls respect bounds and stored appearance is restored", async () => {
  const h = harness({savedAppearance: {theme: "dark", fontSize: 25, showSource: true}});
  await settle();
  assert.equal(h.root.dataset.theme, "dark");
  assert.equal(h.root.dataset.source, "visible");
  assert.equal(h.elements["font-larger"].disabled, true);
  for (let i = 0; i < 15; i++) await h.elements["font-smaller"].click();
  assert.equal(h.root.style["--reader-font-size"], "16px");
  assert.equal(h.elements["font-smaller"].disabled, true);
});

test("invalid saved appearance values cannot break reading layout", async () => {
  const h = harness({savedAppearance: {theme: "unknown", fontSize: 900, showSource: "yes"}});
  await settle();
  assert.equal(h.root.dataset.theme, "light");
  assert.equal(h.root.dataset.source, "hidden");
  assert.equal(h.root.style["--reader-font-size"], "19px");
});

test("empty state and dialogue count follow results and reset", async () => {
  const h = harness();
  assert.equal(h.elements["empty-state"].hidden, false);
  assert.equal(h.elements.items.hidden, true);
  await h.scan();
  assert.equal(h.elements["empty-state"].hidden, true);
  assert.equal(h.elements["reading-count"].textContent, "1 บทสนทนา");
  assert.equal(h.elements["source-label"].textContent, "reader.example");
  assert.equal(h.elements.scan.getAttribute("aria-busy"), "false");
  await h.reset();
  assert.equal(h.elements["empty-state"].hidden, false);
  assert.equal(h.elements.items.hidden, true);
});

test("reset from the menu closes it without deleting saved dialogue", async () => {
  const h = harness();
  h.elements["reader-menu"].open = true;
  let mutations = 0;
  h.state.mutate = async () => { mutations++; return {ok: true}; };
  await h.reset();
  assert.equal(h.elements["reader-menu"].open, false);
  assert.equal(mutations, 0);
});

test("Reader automatically loads account choices without inference or an extra click", async () => {
  const h = harness({modelAccess: true}); await settle();
  assert.equal(h.elements["model-current"].textContent, "Vision A");
  assert.equal(h.state.modelCalls.length, 2);
  assert.equal(h.elements["model-count"].textContent, "2 รุ่น");
  await h.openModels();
  assert.equal(h.state.modelCalls.length, 2, "opening uses the freshly loaded account catalog");
  assert.equal(h.elements["model-current"].textContent, "Vision A");
  assert.equal(h.elements["model-select"].disabled, false);
  assert.equal(h.elements["model-select"].value, "vision-a");
  assert.equal(h.state.calls.length, 0, "model metadata never submits inference");
});

test("switching models preserves dialogue and unsaved edits without inference", async () => {
  const h = harness({modelAccess: true}); await settle(); await h.scan();
  await descendants(h.elements.items).find(el => el.textContent === "แก้คำแปล").click();
  const editor = h.elements.items.querySelector("textarea"); editor.value = "คำแก้ไขที่ยังไม่บันทึก";
  await h.openModels(); await h.chooseModel("vision-b");
  assert.equal(h.elements["model-current"].textContent, "Vision B");
  assert.equal(h.state.model, "vision-b");
  assert.equal(h.state.calls.length, 1);
  assert.equal(h.elements.items.querySelector("textarea"), editor);
  assert.equal(editor.value, "คำแก้ไขที่ยังไม่บันทึก");
  assert.match(h.text(), /สวัสดี/);
  assert.match(h.elements["model-status"].textContent, /บันทึกโมเดลแล้ว/);
  const reopened = harness({modelAccess: true}); reopened.state.model = h.state.model; await settle();
  assert.equal(reopened.elements["model-current"].textContent, "Vision B");
});

test("switching a model affects only the next user-initiated translation", async () => {
  const h = harness({modelAccess: true}); await settle();
  const used = [];
  h.state.translate = async () => { used.push(h.state.model); return reply(); };
  await h.scan(); await h.openModels(); await h.chooseModel("vision-b");
  assert.deepEqual(used, ["vision-a"]);
  await h.scan();
  assert.deepEqual(used, ["vision-a", "vision-b"]);
});

test("model selection is locked for the full translation queue", async () => {
  const h = harness({modelAccess: true}), pending = deferred(); await settle(); await h.openModels();
  h.state.translate = () => pending.promise;
  const run = h.scan(); await settle();
  assert.equal(h.elements["model-select"].disabled, true);
  await h.chooseModel("vision-b");
  assert(!h.state.modelCalls.some(call => call.path.endsWith("/model")));
  assert.match(h.elements["model-status"].textContent, /รอแปล/);
  pending.resolve(reply()); await run;
  assert.equal(h.elements["model-select"].disabled, false);
});

test("a pending model save blocks scan and retries even after Reader reset", async () => {
  const h = harness({modelAccess: true}), pending = deferred(); await settle(); await h.openModels();
  h.state.modelRequest = path => path.endsWith("/model") ? pending.promise : undefined;
  const change = h.chooseModel("vision-b"); await settle();
  assert.equal(h.elements.scan.disabled, true);
  assert.equal(h.elements.grant.disabled, true);
  assert.equal(h.elements["clear-cache"].disabled, true);
  await h.scan(); await h.reset();
  assert.equal(h.elements.scan.disabled, true);
  assert.equal(h.state.calls.length, 0);
  pending.resolve({ok: true, status: 200, json: async () => ({model: "vision-b", version: "b".repeat(64)})});
  await change;
  assert.equal(h.elements.scan.disabled, false);
  assert.equal(h.elements["model-current"].textContent, "Vision B");
});

test("model catalog failure preserves the reading session and offers manual reload", async () => {
  const h = harness({modelAccess: true}); await settle(); await h.scan();
  h.state.modelRequest = path => path.endsWith("/models") ? {ok: false, status: 502} : undefined;
  await h.openModels();
  await h.elements["model-reload"].click();
  assert.match(h.elements["model-status"].textContent, /โหลดรายการไม่สำเร็จ/);
  assert.match(h.text(), /สวัสดี/);
  assert.equal(h.elements["model-select"].disabled, true);
  h.state.modelRequest = null; await h.elements["model-reload"].click();
  assert.equal(h.elements["model-select"].disabled, false);
});

for (const code of [409, 502]) test("model save failure " + code + " never claims a new selected model", async () => {
  const h = harness({modelAccess: true}); await settle(); await h.openModels();
  h.state.modelRequest = path => path.endsWith("/model") ? {ok: false, status: code} : undefined;
  await h.chooseModel("vision-b");
  assert.equal(h.state.model, "vision-a");
  assert.equal(h.elements["model-current"].textContent, "ตรวจโมเดลอีกครั้ง");
  assert.equal(h.elements["model-select"].value, "vision-a");
  assert.equal(h.elements["model-select"].disabled, true);
  assert.doesNotMatch(h.elements["model-status"].textContent, /บันทึกโมเดลแล้ว/);
});

test("legacy pairing shows the model but requires explicit management pairing to change it", async () => {
  const h = harness({modelAccess: true}); delete h.state.credentials.mangaSettingsCapability; await settle();
  await h.openModels();
  assert.equal(h.elements["model-current"].textContent, "vision-a");
  assert.equal(h.elements["model-settings"].hidden, false);
  assert.equal(h.elements["model-select"].disabled, true);
  assert(!h.state.modelCalls.some(call => call.path.includes("/settings/")));
});

test("credential changes discard a late model save and disable old authority", async () => {
  const h = harness({modelAccess: true}), pending = deferred(); await settle(); await h.openModels();
  h.state.modelRequest = path => path.endsWith("/model") ? pending.promise : undefined;
  const change = h.chooseModel("vision-b"); await settle();
  h.state.credentials = {};
  await h.chrome.storage.onChanged.emit({mangaSettingsCapability: {}}, "local");
  pending.resolve({ok: true, status: 200, json: async () => ({model: "vision-b", version: "b".repeat(64)})});
  await change; await settle();
  assert.equal(h.elements["model-current"].textContent, "ยังไม่ได้เลือก");
  assert.equal(h.elements["model-select"].disabled, true);
  assert.equal(h.elements.scan.disabled, false);
  assert.doesNotMatch(h.elements["model-status"].textContent, /บันทึกโมเดลแล้ว/);
});

test("a model changed from elsewhere stops the queue without submitting remaining images", async () => {
  const h = harness();
  h.state.images.push({index: 1, url: "https://reader.example/2.png"}, {index: 2, url: "https://reader.example/3.png"});
  h.state.translate = async message => {
    if (message.url.endsWith("1.png")) return {ok: true, data: {...reply().data, profile: "1".repeat(64)}};
    assert.equal(message.profile, "1".repeat(64));
    return {ok: false, settingsChanged: true, error: "Settings changed"};
  };
  await h.scan();
  assert.equal(h.state.calls.length, 2);
  assert.match(h.text(), /สวัสดี/);
  assert.match(h.text(), /ยังไม่ได้ส่งแปล/);
  assert.match(h.elements.status.textContent, /หยุดคิว/);
  assert.equal(h.elements.scan.disabled, false);
});

test("worker exposes the validated profile and refuses a changed model before inference or cache reuse", async () => {
  const worker = workerHarness();
  const original = await worker.send();
  assert.equal(original.data.profile, worker.profile);
  const reused = await worker.send();
  assert.equal(reused.data.cache_hit, true);
  assert.equal(reused.data.profile, worker.profile);
  worker.message.profile = worker.profile;
  worker.profile = "2".repeat(64);
  const changed = await worker.send();
  assert.equal(changed.ok, false);
  assert.equal(changed.settingsChanged, true);
  assert.equal(worker.fetched.filter(url => url.endsWith("/translate")).length, 1);
});

test("opening the picker during the initial status request still loads its catalog afterwards", async () => {
  const h = harness({modelAccess: true}), pending = deferred();
  h.state.modelRequest = path => path === "/api/v1/provider/status" ? pending.promise : undefined;
  await h.openModels();
  assert.equal(h.elements["model-select"].disabled, true);
  pending.resolve({ok: true, status: 200, json: async () => ({connected: true, plan_usage_enabled: true, model: "vision-a"})});
  await settle();
  assert.equal(h.elements["model-select"].disabled, false);
  assert(h.state.modelCalls.some(call => call.path.endsWith("/models")));
});

test("starting translation during startup does not leave the model list empty after the queue finishes", async () => {
  const h = harness({modelAccess: true}), status = deferred(), translation = deferred();
  h.state.modelRequest = path => path.endsWith("/provider/status") ? status.promise : undefined;
  h.state.translate = () => translation.promise;
  const run = h.scan(); await settle();
  assert.equal(h.state.calls.length, 1);
  status.resolve({ok: true, status: 200, json: async () => ({connected: true, plan_usage_enabled: true, model: "vision-a"})});
  await settle();
  assert(!h.state.modelCalls.some(call => call.path.endsWith("/models")), "catalog waits for the active queue");
  translation.resolve(reply()); await run; await settle();
  assert.equal(h.elements["model-select"].children.length, 2, "startup must resume the deferred catalog load");
  assert.equal(h.elements["model-select"].disabled, false);
  assert.equal(h.elements["model-count"].textContent, "2 รุ่น");
  assert.equal(h.state.calls.length, 1, "loading choices must not trigger translation");
});

for (const revoked of [false, true]) test("pairing " + (revoked ? "revoked" : "replaced") + " during translation resumes model checks with current authority", async () => {
  const h = harness({modelAccess: true}), translation = deferred(); await settle();
  const before = h.state.modelCalls.length;
  h.state.translate = () => translation.promise;
  const run = h.scan(); await settle();
  h.state.credentials = revoked ? {} : {mangaCapability: "generated-new-reader", mangaSettingsCapability: "generated-new-manager"};
  await h.chrome.storage.onChanged.emit({mangaCapability: {}, mangaSettingsCapability: {}}, "local");
  await settle();
  assert.equal(h.elements["model-select"].disabled, true);
  assert.equal(h.state.modelCalls.length, before, "account checks wait for the active queue");
  translation.resolve(reply()); await run; await settle();
  const resumed = h.state.modelCalls.slice(before);
  if (revoked) {
    assert.equal(resumed.length, 0, "revoked pairing must not query the catalog with old authority");
    assert.equal(h.elements["model-select"].disabled, true);
    assert.match(h.elements["model-status"].textContent, /จับคู่ส่วนขยายก่อน/);
  } else {
    assert.deepEqual(resumed.map(call => call.path), ["/api/v1/provider/status", "/api/v1/settings/models"]);
    assert.equal(resumed[1].options.headers.Authorization, "Bearer generated-new-manager");
    assert.equal(h.elements["model-select"].disabled, false);
    assert.equal(h.elements["model-select"].children.length, 2);
  }
});

test("a provider-side settings conflict stops the Reader before its next queued inference", async () => {
  const worker = workerHarness(), h = harness();
  worker.inference = () => ({ok: false, status: 409, text: async () => 'Reader settings changed during translation'});
  h.state.images.push({index: 1, url: "https://reader.example/2.png"}, {index: 2, url: "https://reader.example/3.png"});
  h.chrome.runtime.sendMessage = message => worker.send(message);
  await h.scan();
  assert.equal(worker.fetched.filter(url => url.endsWith("/translate")).length, 1);
  assert.match(h.text(), /ยังไม่ได้ส่งแปล/);
  assert.match(h.elements.status.textContent, /หยุดคิว/);
});

test("all eight account choices load automatically in provider order and remain selectable", async () => {
  const h = harness({modelAccess: true});
  h.state.catalog = Array.from({length: 8}, (_, i) => ({slug: i ? "generated-model-" + i : "vision-a", display_name: "Account choice " + i}));
  await settle();
  assert.equal(h.elements["model-select"].children.length, 8);
  assert.equal(h.elements["model-count"].textContent, "8 รุ่น");
  assert.equal(h.elements["model-count"].hidden, false);
  assert.deepEqual(h.elements["model-select"].children.map(option => option.value), h.state.catalog.map(model => model.slug));
  assert.match(h.elements["model-status"].textContent, /พบ 8 โมเดลจากบัญชีนี้/);
  await h.chooseModel("generated-model-7");
  assert.equal(h.state.model, "generated-model-7");
  assert.equal(h.state.calls.length, 0);
});

test("switching account metadata replaces the choices and count without changing the selected model", async () => {
  const h = harness({modelAccess: true}); await settle();
  h.state.catalog = [{slug: "account-b-choice", display_name: "Account B choice"}];
  h.state.model = "account-b-choice";
  await h.state.windowEvents.focus.emit(); await settle();
  assert.equal(h.elements["model-select"].children.length, 1);
  assert.equal(h.elements["model-select"].value, "account-b-choice");
  assert.equal(h.elements["model-count"].textContent, "1 รุ่น");
  assert(!h.state.modelCalls.some(call => call.path.endsWith("/model")));
});

test("automatic catalog failure leaves dialogue usable and allows an explicit reload", async () => {
  const h = harness({modelAccess: true});
  h.state.modelRequest = path => path.endsWith("/models") ? {ok: false, status: 502} : undefined;
  await settle();
  assert.equal(h.elements["model-count"].hidden, true);
  assert.equal(h.elements["model-select"].disabled, true);
  assert.equal(h.elements.scan.disabled, false);
  assert.match(h.elements["model-status"].textContent, /โหลดรายการไม่สำเร็จ/);
  h.state.modelRequest = null;
  await h.elements["model-reload"].click();
  assert.equal(h.elements["model-select"].children.length, 2);
  assert.equal(h.elements["model-count"].textContent, "2 รุ่น");
});

test("a disconnected account offers connection setup without automatically querying its catalog", async () => {
  const h = harness({modelAccess: true});
  h.state.modelRequest = path => path.endsWith("/provider/status") ? {ok: true, status: 200, json: async () => ({connected: false, plan_usage_enabled: false, model: null})} : undefined;
  await settle();
  assert.equal(h.state.modelCalls.length, 1);
  assert.match(h.elements["model-status"].textContent, /เชื่อมต่อและอนุญาต/);
  assert.equal(h.elements["model-settings"].hidden, false);
  assert.equal(h.elements["model-count"].hidden, true);
});

test("returning focus to an open model picker keeps its native select usable and options intact", async () => {
  const h = harness({modelAccess: true}), pending = deferred(); await settle(); await h.openModels();
  const option = h.elements["model-select"].children[0], callCount = h.state.modelCalls.length;
  h.state.modelRequest = path => path.endsWith("/models") ? pending.promise : undefined;
  const focus = h.state.windowEvents.focus.emit();
  await settle();
  try {
    assert.equal(h.elements["model-select"].disabled, false, "native select focus must not start a disabling reload");
    assert.equal(h.elements["model-select"].children[0], option, "keep native popup options attached");
    assert.equal(h.state.modelCalls.length, callCount);
  } finally {
    pending.resolve({ok: true, status: 200, json: async () => ({models: h.state.catalog, model: h.state.model, version: h.state.modelVersion})});
    await focus;
  }
});

test("opening Reader actions closes the model picker and opening models closes Reader actions", async () => {
  const h = harness({modelAccess: true}); await settle(); await h.openModels();
  h.elements["reader-menu"].open = true;
  await h.elements["reader-menu"].emit("toggle");
  assert.equal(h.elements["model-picker"].open, false, "model controls must not cover the actions menu");
  await h.openModels();
  assert.equal(h.elements["reader-menu"].open, false, "only one Reader header disclosure may be open");
});

test("an unchanged model render keeps native option elements attached", async () => {
  const h = harness({modelAccess: true}); await settle(); await h.openModels();
  const first = h.elements["model-select"].children[0];
  // Reset with no in-flight work refreshes controls but must not rebuild choices.
  await h.reset();
  assert.equal(h.elements["model-select"].children[0], first);
  assert.equal(h.elements["model-select"].disabled, false);
});

test("a new CDN prompts for exactly its origin and translates only after the user grants it", async () => {
  const h = harness();
  const image = "https://new-cdn.example/panel.png";
  h.state.images = [{index: 0, url: image}];
  h.state.translate = async () => ({ok: false, error: "Approve image origin", permissionOrigin: "https://new-cdn.example/*"});
  await h.scan();
  const grant = descendants(h.elements.items).find(el => el.textContent === "อนุญาตรูปจาก new-cdn.example");
  assert(grant);
  assert.equal(h.state.calls.length, 1);
  let pattern;
  h.state.requestPermission = async options => { pattern = options.origins[0]; return false; };
  await grant.click();
  assert.equal(pattern, "https://new-cdn.example/*");
  assert.equal(h.state.calls.length, 1, "denial must not submit another request");
  h.state.requestPermission = async () => true;
  h.state.translate = async () => reply();
  await grant.click();
  assert.equal(h.state.calls.length, 2);
  assert.match(h.text(), /สวัสดี/);
});

test("a stale CDN permission grant after navigation cannot translate the old image", async () => {
  const h = harness(), permission = deferred();
  h.state.translate = async () => ({ok: false, error: "Approve", permissionOrigin: "https://reader.example/*"});
  await h.scan();
  h.state.requestPermission = () => permission.promise;
  const grant = descendants(h.elements.items).find(el => el.textContent === "อนุญาตรูปจาก reader.example").click();
  await h.reset();
  permission.resolve(true); await grant;
  assert.equal(h.state.calls.length, 1);
});

test("a worker reply cannot ask the user to grant a domain unrelated to the image", async () => {
  const h = harness();
  h.state.translate = async () => ({ok: false, error: "Invalid", permissionOrigin: "https://unrelated.example/*"});
  await h.scan();
  assert(!descendants(h.elements.items).some(el => el.textContent.startsWith("อนุญาตรูปจาก")));
});

test("capture shows a local preview and submits only the confirmed crop without site permissions or DOM injection", async () => {
  const h = harness();
  h.state.permission = async () => { throw new Error("capture must not request permanent host access"); };
  h.state.inject = async () => { throw new Error("canvas/iframe capture must not inject into the page"); };
  await h.elements.capture.click();
  assert.equal(h.elements["capture-preview"].hidden, false);
  assert.equal(h.state.calls.length, 0);
  assert.equal(h.state.captures.length, 1);
  assert.equal(h.elements.scan.disabled, true);
  assert.equal(h.elements.scan.getAttribute("aria-busy"), "false", "a local preview is not an active scan");
  const surface = h.elements["capture-surface"];
  await surface.emit("pointerdown", {button: 0, clientX: 32, clientY: 40, pointerId: 1, preventDefault() {}});
  await surface.emit("pointermove", {clientX: 192, clientY: 140});
  await surface.emit("pointerup");
  await h.elements["capture-confirm"].click();
  assert.equal(h.state.calls.length, 1);
  assert.equal(h.state.calls[0].dataUrl, "data:image/png;base64,Z2VuZXJhdGVkLWNyb3A=");
  assert.deepEqual(h.state.cropCalls[0], [160, 200, 800, 500, 0, 0, 800, 500]);
  assert.equal(h.elements["capture-image"].src, "");
  assert.equal(h.elements["capture-preview"].hidden, true);
  assert.match(h.text(), /พื้นที่ที่เลือก/);
  assert.match(h.text(), /สวัสดี/);
  assert(!descendants(h.elements.items).some(el => el.tagName === "button" && el.textContent === "ไปยังภาพ"));
  assert.equal(h.elements.scan.disabled, false);
});

for (const change of ["cancel", "reset", "activation", "navigation"]) test(change + " discards a capture preview without inference", async () => {
  const h = harness();
  await h.elements.capture.click();
  if (change === "cancel") await h.elements["capture-cancel"].click();
  if (change === "reset") await h.reset();
  if (change === "activation") await h.chrome.tabs.onActivated.emit({tabId: 2, windowId: 1});
  if (change === "navigation") await h.chrome.tabs.onUpdated.emit(1, {status: "loading"});
  await h.elements["capture-confirm"].click();
  assert.equal(h.state.calls.length, 0);
  assert.equal(h.elements["capture-preview"].hidden, true);
  assert.equal(h.elements["capture-image"].src, "");
  assert.equal(h.elements.scan.disabled, false);
});

test("navigation during capture or image decoding cannot restore an obsolete preview", async () => {
  for (const stage of ["capture", "decode"]) {
    const h = harness(), pending = deferred();
    if (stage === "capture") h.state.capture = () => pending.promise;
    else h.elements["capture-image"].decode = () => pending.promise;
    const capture = h.elements.capture.click(); await settle();
    await h.reset();
    pending.resolve({ok: true, data: {data_url: "data:image/png;base64,Z2VuZXJhdGVk"}});
    await capture;
    assert.equal(h.elements["capture-preview"].hidden, true);
    assert.equal(h.state.calls.length, 0);
    assert.equal(h.elements.scan.disabled, false);
  }
});

test("a source changed without an event is checked again when a crop is confirmed", async () => {
  const h = harness();
  await h.elements.capture.click();
  h.state.tab.url += "/next";
  await h.elements["capture-confirm"].click();
  assert.equal(h.state.calls.length, 0);
  assert.equal(h.elements["capture-preview"].hidden, true);
});

test("capture permission errors are actionable and do not trigger host access prompts", async () => {
  const h = harness();
  h.state.capture = async () => ({ok: false, error: "คลิกไอคอนส่วนขยายบนแท็บนี้"});
  await h.elements.capture.click();
  assert.match(h.elements.status.textContent, /คลิกไอคอน/);
  assert.equal(h.state.calls.length, 0);
  assert.equal(h.elements.capture.disabled, false);
});

test("keyboard crop controls and full-image selection keep pixel geometry consistent", async () => {
  const h = harness();
  await h.elements.capture.click();
  const surface = h.elements["capture-surface"];
  await surface.emit("keydown", {key: "ArrowLeft", shiftKey: true, preventDefault() {}});
  await surface.emit("keydown", {key: "ArrowRight", preventDefault() {}});
  await h.elements["capture-confirm"].click();
  assert.deepEqual(h.state.cropCalls[0], [16, 0, 1584, 1000, 0, 0, 1584, 1000]);
  await h.elements.capture.click();
  await h.elements["capture-all"].click();
  await h.elements["capture-confirm"].click();
  assert.deepEqual(h.state.cropCalls[1], [0, 0, 1600, 1000, 0, 0, 1600, 1000]);
});

test("failed crops retain bytes for explicit retry and successful crops still allow corrections", async () => {
  const h = harness();
  h.state.translate = async () => ({ok: false, error: "Temporary failure"});
  await h.elements.capture.click(); await h.elements["capture-confirm"].click();
  const crop = h.state.calls[0].dataUrl;
  h.state.translate = async () => reply();
  await h.retry();
  assert.equal(h.state.calls[1].dataUrl, crop);
  await descendants(h.elements.items).find(el => el.tagName === "button" && el.textContent === "แก้คำแปล").click();
  h.elements.items.querySelector("textarea").value = "คำแก้พื้นที่";
  await descendants(h.elements.items).find(el => el.tagName === "button" && el.textContent === "บันทึก").click();
  assert.match(h.text(), /คำแก้พื้นที่/);
});

test("model selection and retries are locked while choosing a crop", async () => {
  const h = harness({modelAccess: true}); await settle();
  await h.elements.capture.click();
  assert.equal(h.elements["model-select"].disabled, true);
  await h.chooseModel("vision-b");
  assert.equal(h.state.model, "vision-a");
  await h.elements["capture-cancel"].click();
  assert.equal(h.elements["model-select"].disabled, false);
});

test("worker captures only the active HTTP source for its trusted Reader and never contacts inference", async () => {
  const h = workerHarness(), message = {...h.message, type: "MANGA_READER_CAPTURE"};
  const preview = await h.send(message);
  assert.equal(preview.ok, true);
  assert.match(preview.data.data_url, /^data:image\/png;base64,/);
  assert.equal(h.captureCalls, 1);
  assert.deepEqual(h.fetched, []);
  assert(!JSON.stringify(h.storage).includes("data:image"));
  const badSender = await h.send(message, {id: "test-extension", url: h.tab.url, tab: h.tab});
  assert.equal(badSender.ok, false);
  h.active = false;
  assert.equal((await h.send(message)).ok, false);
  assert.equal(h.captureCalls, 1);
});

test("worker discards screenshots if the source changes during capture", async () => {
  const h = workerHarness();
  h.capture = async () => { h.tab.url += "/next"; return "data:image/png;base64,Z2VuZXJhdGVk"; };
  const result = await h.send({...h.message, type: "MANGA_READER_CAPTURE"});
  assert.equal(result.ok, false);
  assert.deepEqual(h.fetched, []);
});

test("worker translates and caches confirmed crops without image fetching or persisting image bytes", async () => {
  const h = workerHarness();
  h.message.dataUrl = "data:image/png;base64,Z2VuZXJhdGVkLWNyb3A=";
  const result = await h.send();
  assert.equal(result.ok, true);
  assert.equal(h.fetched.filter(url => url.endsWith("/translate")).length, 1);
  assert(!h.fetched.some(url => url.startsWith("https:")));
  const reused = await h.send();
  assert.equal(reused.data.cache_hit, true);
  assert.equal(h.fetched.filter(url => url.endsWith("/translate")).length, 1);
  assert(!JSON.stringify(h.storage).includes("data:image"));
});

test("content scripts and oversized crop messages cannot submit captured image bytes", async () => {
  const h = workerHarness();
  h.message.dataUrl = "data:image/png;base64,Z2VuZXJhdGVk";
  assert.equal((await h.send(h.message, {id: "test-extension", tab: h.tab, url: h.tab.url})).ok, false);
  assert.equal((await h.send({...h.message, type: "MANGA_RENDER_TRANSLATE"}, {id: "test-extension", tab: h.tab})).ok, false);
  h.message.dataUrl = "data:image/png;base64," + "A".repeat(11184900);
  assert.equal((await h.send()).ok, false);
  assert.deepEqual(h.fetched, []);
});

test("worker supports approved new CDNs and reports unapproved origins without inference", async () => {
  const h = workerHarness();
  h.message.url = "https://new-cdn.example/panel.png";
  h.permission = async () => false;
  const denied = await h.send();
  assert.equal(denied.ok, false);
  assert.equal(denied.permissionOrigin, "https://new-cdn.example/*");
  assert.deepEqual(h.fetched, []);
  h.permission = async () => true;
  assert.equal((await h.send()).ok, true);
  assert(h.fetched.includes(h.message.url));
});

test("oversized or undecodable previews release the screenshot and never submit inference", async () => {
  for (const failure of ["dimensions", "decode"]) {
    const h = harness();
    if (failure === "dimensions") h.elements["capture-image"].naturalWidth = 25000;
    else h.elements["capture-image"].decode = async () => { throw new Error("Invalid image"); };
    await h.elements.capture.click();
    assert.equal(h.elements["capture-preview"].hidden, true);
    assert.equal(h.elements["capture-image"].src, "");
    assert.equal(h.elements.capture.disabled, false);
    assert.equal(h.state.calls.length, 0);
    assert.match(h.elements.status.textContent, failure === "dimensions" ? /24 MP/ : /เปิดภาพหน้าจอไม่ได้/);
  }
});

test("tiny crops cannot be confirmed and Escape cancels without sending image bytes", async () => {
  const h = harness();
  await h.elements.capture.click();
  const surface = h.elements["capture-surface"];
  await surface.emit("pointerdown", {button: 0, clientX: 100, clientY: 100, pointerId: 1, preventDefault() {}});
  await surface.emit("pointermove", {clientX: 101, clientY: 101});
  await surface.emit("pointerup");
  assert.equal(h.elements["capture-confirm"].disabled, true);
  await h.elements["capture-confirm"].click();
  assert.equal(h.state.calls.length, 0);
  await surface.emit("keydown", {key: "Escape"});
  assert.equal(h.elements["capture-preview"].hidden, true);
  assert.match(h.elements.status.textContent, /ยกเลิก/);
});

test("only the three latest failed crops retain bytes for retries", async () => {
  const h = harness();
  h.state.translate = async () => ({ok: false, error: "Temporary failure"});
  for (let i = 0; i < 4; i++) { await h.elements.capture.click(); await h.elements["capture-confirm"].click(); }
  assert.equal(h.state.calls.length, 4);
  await h.retry();
  assert.equal(h.state.calls.length, 4, "old crop retry must request a new preview, not send released bytes");
  assert.equal(h.state.captures.length, 5);
  assert.equal(h.elements["capture-preview"].hidden, false);
});

test("capture refuses restricted URLs, missing toolbar permission and oversized screenshots", async () => {
  for (const failure of ["url", "permission", "size"]) {
    const h = workerHarness();
    if (failure === "url") { h.tab.url = "chrome://settings/"; h.message.pageUrl = h.tab.url; }
    if (failure === "permission") h.capture = async () => { throw new Error("activeTab required"); };
    if (failure === "size") h.capture = async () => "data:image/png;base64," + "A".repeat(32 * 1024 * 1024);
    const result = await h.send({...h.message, type: "MANGA_READER_CAPTURE"});
    assert.equal(result.ok, false);
    assert.match(result.error, failure === "url" ? /http\/https/ : failure === "permission" ? /คลิกไอคอน/ : /ใหญ่เกินไป/);
    assert.deepEqual(h.fetched, []);
  }
});

async function activate(h, id, url) {
  h.state.tab = {id, windowId: 1, url};
  await h.chrome.tabs.onActivated.emit({windowId: 1, tabId: id});
  await settle();
}
const CHAPTER = "https://reader.example/chapter/1";

test("returning to a tab restores its dialogue without another request", async () => {
  const h = harness();
  await h.scan();
  await activate(h, 2, "https://reader.example/other");
  assert.equal(h.text(), "", "another tab never shows this tab's dialogue");
  h.state.translate = async () => reply("BYE", "ลาก่อน");
  await h.scan();
  assert.equal(h.state.calls[1].context, "", "the other tab starts its own context");
  await activate(h, 1, CHAPTER);
  assert.match(h.text(), /สวัสดี/);
  assert.doesNotMatch(h.text(), /ลาก่อน/);
  assert.equal(h.state.calls.length, 2);
  h.state.images = [{index: 1, url: "https://reader.example/2.png"}];
  await h.scan();
  assert.match(h.state.calls[2].context, /HELLO => สวัสดี/, "context continues where it stopped");
  await activate(h, 2, "https://reader.example/other");
  assert.match(h.text(), /ลาก่อน/);
});

test("a translation interrupted by a tab change is retryable on return and late replies stay out", async () => {
  const h = harness(), pending = deferred();
  h.state.images.push({index: 1, url: "https://reader.example/2.png"});
  h.state.translate = () => pending.promise;
  const run = h.scan();
  await settle();
  await activate(h, 2, "https://reader.example/other");
  await activate(h, 1, CHAPTER);
  pending.resolve(reply("LATE", "มาช้า"));
  await run;
  assert.doesNotMatch(h.text(), /มาช้า/);
  assert.match(h.text(), /หยุดไว้เพราะเปลี่ยนแท็บ/);
  assert.equal(h.elements.scan.disabled, false);
  assert.equal(h.state.calls.length, 1);
  h.state.translate = async () => reply();
  await h.retry();
  assert.equal(h.state.calls.length, 2);
  assert.match(h.text(), /สวัสดี/);
});

test("reload, navigation, closing and clear-data drop a tab that is in the background", async () => {
  const drops = {
    reload: h => h.chrome.tabs.onUpdated.emit(1, {status: "loading"}),
    navigation: h => h.chrome.tabs.onUpdated.emit(1, {url: "https://reader.example/chapter/2"}),
    close: h => h.chrome.tabs.onRemoved.emit(1),
    clear: h => h.elements["clear-cache"].click(),
    otherPanelClear: h => h.chrome.storage.onChanged.emit({mangaReaderCacheV1: {oldValue: {epoch: "a"}, newValue: {epoch: "b"}}}, "local")
  };
  for (const [name, drop] of Object.entries(drops)) {
    const h = harness();
    await h.scan();
    await activate(h, 2, "https://reader.example/other");
    await drop(h);
    await activate(h, 1, CHAPTER);
    assert.equal(h.text(), "", name);
  }
  const h = harness();
  await h.scan();
  await activate(h, 2, "https://reader.example/other");
  await activate(h, 1, "https://reader.example/chapter/2"); // No update event was delivered.
  assert.equal(h.text(), "");
});

test("an unsaved correction survives a tab change", async () => {
  const h = harness();
  await h.scan();
  await descendants(h.elements.items).find(el => el.textContent === "แก้คำแปล").click();
  h.elements.items.querySelector("textarea").value = "ร่างของฉัน";
  await activate(h, 2, "https://reader.example/other");
  await activate(h, 1, CHAPTER);
  assert.equal(h.elements.items.querySelector("textarea").value, "ร่างของฉัน");
});

test("leaving during a recheck keeps the dialogue that was already shown", async () => {
  const h = harness(), pending = deferred();
  await h.scan();
  h.state.translate = () => pending.promise;
  const run = h.scan();
  await settle();
  await activate(h, 2, "https://reader.example/other");
  await activate(h, 1, CHAPTER);
  assert.match(h.text(), /สวัสดี/);
  assert.doesNotMatch(h.text(), /แปลไม่สำเร็จ|กำลังแปล/);
  pending.resolve(reply());
  await run;
});

test("a session set aside by another window continues on scan and on focus, and reset forgets it", async () => {
  const setAside = async () => {
    const h = harness();
    await h.scan();
    h.state.tab = {id: 9, windowId: 2, url: "https://mail.example/"}; // No tab event is sent.
    await h.scan();
    h.state.tab = {id: 1, windowId: 1, url: CHAPTER};
    h.state.images = [{index: 1, url: "https://reader.example/2.png"}];
    return h;
  };
  const scanned = await setAside();
  await scanned.scan();
  assert.match(scanned.state.calls.at(-1).context, /HELLO => สวัสดี/);
  assert.equal(scanned.elements.items.children.length, 2);
  const cleared = await setAside();
  await cleared.reset();
  await settle();
  await activate(cleared, 2, "https://reader.example/other");
  await activate(cleared, 1, CHAPTER);
  assert.equal(cleared.text(), "", "a session the reader reset must not come back");
  const h = harness(), pending = deferred();
  h.state.translate = () => pending.promise;
  const run = h.scan();
  await settle();
  h.state.tab = {id: 9, windowId: 2, url: "https://mail.example/"};
  pending.resolve(reply());
  await run;
  assert.equal(h.text(), "");
  h.state.tab = {id: 1, windowId: 1, url: CHAPTER};
  await h.state.windowEvents.focus.emit();
  await settle();
  assert.match(h.text(), /หยุดไว้เพราะเปลี่ยนแท็บ/);
});

test("asking again while the first inference is running pays once", async () => {
  const h = workerHarness(), pending = deferred();
  h.inference = () => pending.promise;
  const first = h.send(), second = h.send();
  await settle();
  pending.resolve({ok: true, json: async () => ({regions: [{source_text: "HELLO", translated_text: "สวัสดี"}], profile: h.profile})});
  assert.equal((await first).ok && (await second).ok, true);
  assert.equal(h.fetched.filter(url => url.endsWith("/translate")).length, 1);
  h.inference = async () => { throw new TypeError("offline"); };
  const other = {...h.message, context: "other"};
  assert.equal((await h.send(other)).ok, false);
  h.inference = null;
  assert.equal((await h.send(other)).ok, true, "a failure is not remembered");
});

test("a request that just missed a finishing inference reuses its result", async () => {
  const h = workerHarness(), pending = deferred();
  h.inference = async () => { await pending.promise; return {ok: true, json: async () => ({profile: h.profile,
    regions: [{source_text: "HELLO", translated_text: "สวัสดี"}]})}; };
  const first = h.send();
  await settle();
  // Hold the second request between its cache lookup and its submission.
  const realGet = h.chrome.tabs.get, gate = deferred();
  let checks = 0;
  h.chrome.tabs.get = async () => { if (++checks === 4) await gate.promise; return realGet(); };
  const second = h.send();
  await settle();
  assert.equal(checks, 4);
  pending.resolve();
  await first;
  gate.resolve();
  assert.equal((await second).data.cache_hit, true);
  assert.equal(h.fetched.filter(url => url.endsWith("/translate")).length, 1);
});

test("a request after clear-data does not join the inference from before it", async () => {
  const h = workerHarness(), pending = deferred();
  const answer = () => ({ok: true, json: async () => ({profile: h.profile, regions: [{source_text: "HELLO", translated_text: "สวัสดี"}]})});
  h.inference = () => pending.promise;
  const before = h.send();
  await settle();
  await h.send({type: "MANGA_READER_CLEAR_CACHE"});
  h.inference = async () => answer();
  assert.match((await h.send()).data.cache_key, /^[a-f0-9]{64}$/, "the new result is saved");
  pending.resolve(answer());
  assert.equal((await before).data.cache_key, null);
});

test("scan does not discard a correction that comes back with its session", async () => {
  const h = harness();
  await h.scan();
  await descendants(h.elements.items).find(el => el.textContent === "แก้คำแปล").click();
  h.elements.items.querySelector("textarea").value = "ร่าง";
  await activate(h, 2, "https://reader.example/other");
  h.state.tab = {id: 1, windowId: 1, url: CHAPTER}; // The tab event has not arrived yet.
  await h.scan();
  assert.equal(h.elements.items.querySelector("textarea").value, "ร่าง");
  assert.equal(h.state.calls.length, 1);
  assert.equal(h.elements.scan.disabled, false);
});

test("a session returns only to the visible tab of its own window, without screenshots", async () => {
  const h = harness();
  h.state.translate = async () => ({ok: false, error: "failed"});
  await h.elements.capture.click();
  await h.elements["capture-all"].click();
  await h.elements["capture-confirm"].click();
  await settle();
  assert.equal(h.state.calls.length, 1);
  await activate(h, 2, "https://reader.example/other");
  h.state.tab = {id: 1, windowId: 1, url: CHAPTER, active: false};
  await h.chrome.tabs.onActivated.emit({windowId: 1, tabId: 1});
  assert.equal(h.text(), "", "the reader has already moved on");
  h.state.tab.active = true;
  await h.chrome.tabs.onActivated.emit({windowId: 2, tabId: 1});
  assert.equal(h.text(), "", "another window");
  await h.chrome.tabs.onActivated.emit({windowId: 1, tabId: 1});
  assert.match(h.text(), /failed/);
  await h.retry();
  assert.equal(h.state.calls.length, 1, "the crop was not kept");
  assert.equal(h.state.captures.length, 2);
});

test("only the five latest background tabs are kept", async () => {
  const h = harness();
  for (let id = 1; id <= 7; id++) {
    await activate(h, id, "https://reader.example/chapter/" + id);
    await h.scan();
  }
  await activate(h, 1, CHAPTER);
  assert.equal(h.text(), "");
  await activate(h, 3, "https://reader.example/chapter/3");
  assert.match(h.text(), /สวัสดี/);
});

test("worker keeps a paid result when the reader changes tabs during inference", async () => {
  const h = workerHarness();
  h.inference = async () => {
    h.active = false;
    return {ok: true, json: async () => ({regions: [{source_text: "HELLO", translated_text: "สวัสดี"}], profile: h.profile})};
  };
  assert.equal((await h.send()).ok, false, "nothing is shown for a tab that is not active");
  h.active = true;
  assert.equal((await h.send()).data.cache_hit, true);
});

const {ReaderGlossary} = require("./reader-glossary.js");
test("chapters of one story share a glossary and different stories do not", () => {
  const story = url => ReaderGlossary.story("https://" + url);
  const same = [
    ["a.example/manga/one-piece/chapter-1000", "a.example/manga/one-piece/chapter-1001/2?x=1", "a.example/manga/one-piece"],
    ["a.example/one-piece-chapter-1000.html", "a.example/one-piece-chapter-9/"],
    ["a.example/read/one-piece/1000", "a.example/read/one-piece/1001.5"],
    ["a.example/en/fantasy/tower/season-3-ep-5/viewer?title_no=9&episode_no=5", "a.example/en/fantasy/tower/ep-6/viewer?title_no=9&episode_no=6"],
    ["a.example/reader.php?manga=naruto&ch=3", "a.example/reader.php?ch=4&manga=naruto"],
    ["a.example/reader.php?manga=bleach&ch=3"],
    ["a.example/title/84-one-piece/1000981-ch_1", "a.example/title/84-one-piece/1000982-ch_2"],
    ["a.example/comic/1000981-chapter-1"], ["a.example/comic/2000333-chapter-9"],
    ["a.example/read/chapter/12"], ["a.example/read/chapter/13"], ["a.example/en/chapter/123"], ["a.example/en/chapter/999"],
    ["a.example/manga/12345"], ["a.example/manga/67890"], ["a.example/title/78", "a.example/title/78/chapter/2"],
    ["a.example/viewer/1000486"], ["a.example/viewer/1000487"], ["a.example/reader.php?ch=1"],
    ["a.example/title/77/chapter/1", "a.example/title/77/chapter/2"],
    ["a.example/chapter/0f8fad5b-d9cb-469f-a165-70867728950e", "a.example/chapter/0f8fad5b-d9cb-469f-a165-70867728950e/3"],
    ["a.example/chapter/7c9e6679-7425-40de-944b-e07fc1f90ae7/3"]
  ];
  const keys = same.map(urls => { assert.equal(new Set(urls.map(story)).size, 1, urls[0]); return story(urls[0]); });
  assert.equal(new Set(keys).size, keys.length);
  assert.notEqual(story("a.example/title/77/chapter/1"), story("a.example/title/78/chapter/1"));
  assert.equal(story("a.example/manga/touch-2/chapter-1"), "a.example/manga/touch-2");
});

test("glossary input is bounded, keeps the last duplicate and names the bad line", () => {
  assert.deepEqual(ReaderGlossary.parse("Zed = เซด\n\n kaito=ก \nKaito = ไคโตะ"), [["Kaito", "ไคโตะ"], ["Zed", "เซด"]]);
  for (const bad of ["Kaito", "= ก", "Kaito =", "a".repeat(61) + " = ก"]) assert.throws(() => ReaderGlossary.parse("A = ก\n" + bad), /บรรทัดนี้/);
  assert.throws(() => ReaderGlossary.parse(Array.from({length: 51}, (_, i) => "t" + i + " = ก").join("\n")), /50/);
  assert.equal(ReaderGlossary.clean(Array.from({length: 60}, (_, i) => ["t" + i, "ก"])).length, 50);
  assert.equal(ReaderGlossary.clean("text").length, 0);
  assert.equal(ReaderGlossary.clean([["a", "ข\n"], [1, "ข"], null, ["a"]]).length, 0);
});

async function openGlossary(h) { h.elements.glossary.open = true; await h.elements.glossary.emit("toggle"); }
test("saved terms follow the story to its next chapter and are not sent for another story", async () => {
  const h = harness();
  h.state.tab.url = "https://reader.example/one-piece/chapter-1";
  await openGlossary(h);
  assert.match(h.elements["glossary-story"].textContent, /reader\.example\/one-piece$/);
  h.elements["glossary-terms"].value = "Luffy = ลูฟี่";
  await h.elements["glossary-save"].click();
  assert.match(h.elements["glossary-status"].textContent, /บันทึก 1 คำ/);
  h.state.tab.url = "https://reader.example/one-piece/chapter-2";
  await h.scan();
  assert.deepEqual(structuredClone(h.state.calls[0].glossary), [["Luffy", "ลูฟี่"]]);
  h.state.tab.url = "https://reader.example/naruto/chapter-1";
  await h.scan();
  assert.equal("glossary" in h.state.calls[1], false);
  await openGlossary(h);
  assert.equal(h.elements["glossary-terms"].value, "");
});

test("unsaved terms stay with the story they were written for", async () => {
  const h = harness();
  h.state.tab.url = "https://reader.example/one-piece/chapter-1";
  await openGlossary(h);
  h.elements["glossary-terms"].value = "Luffy";
  await h.elements["glossary-save"].click();
  assert.match(h.elements["glossary-status"].textContent, /บรรทัดนี้ใช้ไม่ได้/);
  assert.equal(h.state.stored.mangaReaderGlossaryV1, undefined);
  h.elements["glossary-terms"].value = "Luffy = ลูฟี่";
  h.state.tab.url = "https://reader.example/naruto/chapter-1";
  await openGlossary(h);
  assert.match(h.elements["glossary-story"].textContent, /one-piece$/);
  await h.elements["glossary-save"].click();
  assert.deepEqual(Object.keys(h.state.stored.mangaReaderGlossaryV1), ["reader.example/one-piece"]);
});

test("an open editor follows the page unless it holds unsaved terms", async () => {
  const h = harness(), go = async url => { h.state.tab.url = url; await h.chrome.tabs.onUpdated.emit(1, {url}); await settle(); };
  h.state.tab.url = "https://reader.example/one-piece/chapter-1";
  await openGlossary(h);
  h.elements["glossary-terms"].value = "Luffy = ลูฟี่";
  await go("https://reader.example/naruto/chapter-1");
  assert.match(h.elements["glossary-story"].textContent, /one-piece$/);
  await h.elements["glossary-save"].click();
  assert.match(h.elements["glossary-status"].textContent, /one-piece แล้ว/, "says where the held terms went");
  assert.match(h.elements["glossary-story"].textContent, /naruto$/);
  assert.equal(h.elements["glossary-terms"].value, "");
  assert.deepEqual(Object.keys(h.state.stored.mangaReaderGlossaryV1), ["reader.example/one-piece"]);
  h.state.tab.url = "https://reader.example/bleach/chapter-1"; // Changed in another window: no event here.
  await h.state.windowEvents.focus.emit();
  assert.match(h.elements["glossary-story"].textContent, /bleach$/);
  await go("chrome://settings");
  assert.equal(h.elements["glossary-save"].disabled, true);
});

test("the number of stories is bounded and existing ones can still change", async () => {
  const h = harness();
  h.state.stored.mangaReaderGlossaryV1 = Object.fromEntries(Array.from({length: 100}, (_, i) => ["s" + i, [["a", "ก"]]]));
  h.state.tab.url = "https://reader.example/one-piece/chapter-1";
  await openGlossary(h);
  h.elements["glossary-terms"].value = "Luffy = ลูฟี่";
  await h.elements["glossary-save"].click();
  assert.match(h.elements["glossary-status"].textContent, /100 เรื่อง/);
  assert.equal(Object.keys(h.state.stored.mangaReaderGlossaryV1).length, 100);
});

test("worker reuses a result only with the same glossary and keeps results saved without one", async () => {
  const h = workerHarness();
  const inferences = () => h.fetched.filter(url => url.endsWith("/translate")).length;
  await h.send();
  const terms = [["Kaito", "ไคโตะ"], ["Aki", "อากิ"]];
  assert.equal((await h.send({...h.message, glossary: terms})).data.cache_hit, false);
  assert.equal(h.form.get("glossary"), '[["Aki","อากิ"],["Kaito","ไคโตะ"]]');
  assert.equal((await h.send({...h.message, glossary: [...terms].reverse()})).data.cache_hit, true);
  assert.equal((await h.send({...h.message, glossary: [["Kaito", "ไคโต"]]})).data.cache_hit, false);
  assert.equal((await h.send()).data.cache_hit, true);
  assert.equal(inferences(), 3);
});

test("worker does not spend quota when an older gateway would ignore the glossary", async () => {
  const h = workerHarness();
  h.profileResponse = {ok: true, json: async () => ({fingerprint: h.profile})};
  const result = await h.send({...h.message, glossary: [["Kaito", "ไคโตะ"]]});
  assert.match(result.error, /อัปเดต/);
  assert.equal(h.fetched.some(url => url.endsWith("/translate")), false);
  assert.equal((await h.send()).ok, true, "reading without a glossary still works");
});

const picture = n => ({index: n, url: "https://reader.example/" + n + ".png"});
async function tick(h) { await Promise.all([...h.state.timers].map(fn => fn())); await settle(); }

test("continuous reading is off by default and submits each new visible image once, in order", async () => {
  const h = harness();
  assert.equal(h.state.timers.size, 0);
  h.state.images = [picture(1), picture(2)];
  await h.elements.continuous.click();
  assert.match(h.elements.continuous.textContent, /หยุด/);
  assert.deepEqual(h.state.calls.map(c => c.url), [picture(1).url], "one image per step");
  await tick(h); await tick(h); await tick(h);
  assert.equal(h.state.calls.length, 2, "known images are not sent again");
  h.state.images = [picture(2), picture(3)];
  await tick(h);
  assert.equal(h.state.calls[2].url, picture(3).url);
  assert.match(h.state.calls[2].context, /HELLO/);
  await h.elements.continuous.click();
  h.state.images = [picture(4)];
  await tick(h);
  assert.equal(h.state.timers.size, 0);
  assert.equal(h.state.calls.length, 3, "nothing is submitted after a pause");
});

test("pausing lets the submitted image finish and scrolling during it builds no backlog", async () => {
  const h = harness(), pending = deferred();
  h.state.images = [picture(1)];
  h.state.translate = () => pending.promise;
  const run = h.elements.continuous.click();
  await settle();
  for (let n = 2; n < 6; n++) { h.state.images = [picture(n)]; await tick(h); }
  assert.equal(h.state.calls.length, 1);
  await h.elements.continuous.click();
  pending.resolve(reply());
  await run;
  assert.match(h.text(), /สวัสดี/);
  assert.equal(h.state.calls.length, 1);
});

test("continuous reading stays below the gateway rate and stops after twenty images", async () => {
  const h = harness();
  h.state.images = [picture(1)];
  await h.elements.continuous.click();
  for (let n = 2; n <= 12; n++) { h.state.images = [picture(n)]; await tick(h); }
  assert.equal(h.state.calls.length, 10);
  h.state.now = 60000;
  for (let n = 11; n <= 40; n++) { h.state.images = [picture(n)]; await tick(h); h.state.now += 6000; }
  assert.equal(h.state.calls.length, 20);
  assert.equal(h.state.timers.size, 0);
  assert.match(h.elements.status.textContent, /ครบ 20 ภาพ/);
});

test("continuous reading follows the story to its next chapter and stops elsewhere", async () => {
  const h = harness();
  h.state.tab.url = "https://reader.example/one-piece/chapter-1";
  await h.elements.continuous.click();
  h.state.tab.url = "https://reader.example/one-piece/chapter-2";
  await tick(h);
  assert.equal(h.state.calls.length, 2);
  assert.equal(h.state.calls[1].context, "", "a new page starts its own context");
  h.state.tab.url = "https://reader.example/naruto/chapter-1";
  await tick(h);
  assert.equal(h.state.calls.length, 2);
  assert.equal(h.state.timers.size, 0);
});

test("continuous reading stops on account errors, repeated failures, missing permission and reset", async () => {
  const account = harness();
  account.state.translate = async () => ({ok: false, error: "quota", stopQueue: true});
  await account.elements.continuous.click();
  assert.equal(account.state.timers.size, 0);
  assert.match(account.elements.status.textContent, /quota/);

  const failing = harness();
  failing.state.translate = async () => ({ok: false, error: "Image HTTP 503"});
  await failing.elements.continuous.click();
  for (let n = 2; n < 9; n++) { failing.state.images = [picture(n)]; await tick(failing); }
  assert.equal(failing.state.calls.length, 3);
  assert.equal(failing.state.timers.size, 0);

  const denied = harness();
  denied.state.permission = async () => false;
  await denied.elements.continuous.click();
  assert.equal(denied.state.timers.size, 0);
  assert.equal(denied.elements.grant.hidden, false);
  assert.equal(denied.state.calls.length, 0);

  const reset = harness();
  await reset.elements.continuous.click();
  await reset.reset();
  assert.equal(reset.state.timers.size, 0);
});

test("continuous reading belongs to the tab where it was pressed, even if it had to wait", async () => {
  for (const wait of ["scan", "loading"]) {
    const h = harness(), pending = deferred();
    h.state.tab.url = "https://reader.example/one-piece/chapter-1";
    let run;
    if (wait === "scan") { h.state.translate = () => pending.promise; run = h.scan(); await settle(); }
    else h.state.tab.status = "loading";
    await h.elements.continuous.click();
    h.state.translate = async () => reply();
    const sent = h.state.calls.length;
    await activate(h, 2, wait === "scan" ? "https://reader.example/one-piece/chapter-2" : "https://reader.example/naruto/chapter-1");
    pending.resolve(reply());
    await run;
    await tick(h); await tick(h);
    assert.equal(h.state.calls.length, sent, wait);
    assert.equal(h.state.timers.size, 0, wait);
  }
});

test("pausing while images are being looked up sends nothing", async () => {
  const h = harness(), pending = deferred();
  let lookups = 0;
  h.state.discover = () => ++lookups === 1 ? h.state.images : pending.promise;
  const run = h.elements.continuous.click();
  await settle();
  await h.elements.continuous.click();
  pending.resolve(h.state.images);
  await run;
  assert.equal(h.state.calls.length, 0);
  assert.equal(h.elements.items.children.length, 0);
});

test("pausing during a recheck keeps dialogue that was already read", async () => {
  const h = harness(), pending = deferred();
  await h.scan();
  h.state.tab = {id: 9, windowId: 2, url: "https://mail.example/"}; // Another window; the session is set aside.
  await h.scan();
  h.state.tab = {id: 1, windowId: 1, url: CHAPTER};
  let lookups = 0;
  h.state.discover = () => ++lookups === 1 ? h.state.images : pending.promise;
  const sent = h.state.calls.length, run = h.elements.continuous.click();
  await settle();
  await h.elements.continuous.click();
  pending.resolve(h.state.images);
  await run;
  assert.equal(h.state.calls.length, sent);
  assert.match(h.text(), /สวัสดี/);
});

test("continuous reading stops when the tab cannot be read or was paused during the permission check", async () => {
  const h = harness();
  await h.elements.continuous.click();
  h.state.tab.url = "chrome://settings";
  await tick(h);
  assert.equal(h.state.timers.size, 0);
  const paused = harness(), permission = deferred();
  paused.state.permission = () => permission.promise;
  const run = paused.elements.continuous.click();
  await settle();
  await paused.elements.continuous.click();
  permission.resolve(false);
  await run;
  assert.equal(paused.elements.scan.disabled, false);
  assert.doesNotMatch(paused.elements.status.textContent, /ต้องอนุญาต/, "a paused session asks for nothing");
});

test("clearing saved data here or in another panel ends continuous reading", async () => {
  for (const clear of [h => h.elements["clear-cache"].click(),
    h => h.chrome.storage.onChanged.emit({mangaReaderCacheV1: {oldValue: {epoch: "a"}, newValue: {epoch: "b"}}}, "local")]) {
    const h = harness();
    await h.elements.continuous.click();
    await clear(h);
    assert.equal(h.state.timers.size, 0);
  }
});

test("continuous reading waits while a page loads or a crop is being chosen", async () => {
  const h = harness();
  await h.elements.continuous.click();
  h.state.images = [picture(5)];
  h.state.tab.status = "loading";
  await tick(h);
  assert.equal(h.state.calls.length, 1);
  h.state.tab.status = "complete";
  await h.elements.capture.click();
  await tick(h);
  assert.equal(h.state.calls.length, 1);
  await h.elements["capture-cancel"].click();
  await tick(h);
  assert.equal(h.state.calls.length, 2);
});

test("continuous reading waits while a correction is being written", async () => {
  const h = harness();
  await h.elements.continuous.click();
  await descendants(h.elements.items).find(el => el.textContent === "แก้คำแปล").click();
  h.state.images = [picture(5)];
  await tick(h);
  assert.equal(h.state.calls.length, 1);
  assert.equal(h.elements.items.querySelector("textarea") !== null, true);
});

test("a fourth visible image is reached by a second scan", async () => {
  const h = harness();
  h.state.images = [1, 2, 3, 4].map(picture);
  await h.scan();
  assert.equal(h.state.calls.length, 3);
  await h.scan();
  assert.ok(h.state.calls.some(call => call.url === picture(4).url));
});

test("a page that keeps changing its address cannot get around the image limit", async () => {
  const h = harness();
  let page = 0;
  h.state.tab.url = "https://reader.example/one-piece/0";
  const navigate = async () => { h.state.tab.url = "https://reader.example/one-piece/" + ++page; return reply(); };
  h.state.translate = navigate;
  await h.elements.continuous.click();
  for (let n = 0; n < 60; n++) { h.state.now += 10000; await tick(h); }
  assert.equal(h.state.calls.length, 3, "results that cannot be shown stop it early");
  let calls = 0;
  h.state.translate = () => ++calls % 3 ? navigate() : Promise.resolve(reply());
  await h.elements.continuous.click();
  for (let n = 0; n < 60; n++) { h.state.now += 10000; h.state.images = [picture(n)]; await tick(h); }
  assert.equal(calls, 20);
  assert.equal(h.state.timers.size, 0);
});

test("a gateway that is not running is named in Thai and stops the queue", async () => {
  const h = workerHarness();
  h.offline = true;
  const result = await h.send();
  assert.match(result.error, /^ติดต่อตัวแปลในเครื่องไม่ได้/);
  assert.equal(result.stopQueue, true);
  h.offline = false;
  h.active = false;
  assert.match((await h.send()).error, /^แท็บมังงะไม่ได้เปิดอยู่/, "no English prefix from the error class");
});
