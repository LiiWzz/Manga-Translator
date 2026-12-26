/* Per-story names and terms, written by the reader. Only trusted extension pages load this. */
class ReaderGlossary {
  static storageKey = "mangaReaderGlossaryV1";
  static maxTerms = 50;
  static maxLength = 60;
  static maxStories = 100;

  // Chapters of one story share a glossary: drop the part of the URL that names the chapter.
  // shortcut: a guess from common URL shapes, so the editor shows the result to the reader.
  static story(pageUrl) {
    const url = new URL(pageUrl);
    const segments = url.pathname.split("/").filter(Boolean);
    const word = "(?:season|chapters?|chap|ch|episodes?|ep|volumes?|vol)";
    const kept = [];
    for (const [index, segment] of segments.entries()) {
      if (new RegExp("^" + word + "(?:[-_.]?\\d.*)?$", "i").test(segment)) break;
      const chapter = segment.match(new RegExp("^(.+?)[-_.]" + word + "[-_.]?\\d.*$", "i"));
      if (chapter) { if (!/^\d+$/.test(chapter[1])) kept.push(chapter[1]); break; }
      if (index && index === segments.length - 1 && /^(\d+([-._]\d+)*|[0-9a-f-]{32,36})$/i.test(segment)) break;
      kept.push(segment);
    }
    const named = [...url.searchParams].filter(([name, value]) => value &&
      /^(manga|title|series|comic|story|webtoon)(_?(id|no|slug))?$/i.test(name)).map(row => row.join("="));
    // An address that names no story: one glossary per page is safer than mixing stories.
    const generic = part => /^(viewer|view|read|reader|chapters?|episodes?|index|manga|comics?|series|title|gallery|g|[a-z]{2}(-[a-z]{2})?)(\.\w+)?$/i.test(part);
    const unnamed = !named.length && segments.length && kept.every(generic);
    // A number after another number or an id is a page of the same chapter.
    if (unnamed && segments.length > 2 && /^\d{1,3}$/.test(segments.at(-1)) && !generic(segments.at(-2))) segments.pop();
    const parts = unnamed ? [segments.join("/") + url.search] : [...kept, ...named];
    return [url.host, ...parts].join("/").toLowerCase().slice(0, 300);
  }
  // Sorted, so the order in which terms were typed never changes a saved result's identity.
  static clean(value) {
    if (!Array.isArray(value)) return [];
    const terms = new Map();
    for (const row of value) {
      if (!Array.isArray(row) || row.length !== 2 || !row.every(text => typeof text === "string" &&
          text.trim() && text.length <= ReaderGlossary.maxLength && !/[\u0000-\u001f\u007f-\u009f]/.test(text))) continue;
      terms.set(row[0].trim().toLowerCase(), [row[0].trim(), row[1].trim()]);
    }
    return [...terms].sort(([a], [b]) => a < b ? -1 : 1).map(([, row]) => row).slice(0, ReaderGlossary.maxTerms);
  }
  static parse(text) {
    const lines = text.split("\n").map(line => line.trim()).filter(Boolean);
    const rows = lines.map(line => {
      const at = line.indexOf("=");
      const row = [line.slice(0, at).trim(), line.slice(at + 1).trim()];
      if (at < 0 || !ReaderGlossary.clean([row]).length) {
        throw new Error("บรรทัดนี้ใช้ไม่ได้: “" + line.slice(0, 40) + "” เขียนแบบ Kaito = ไคโตะ ข้างละไม่เกิน " + ReaderGlossary.maxLength + " ตัวอักษร");
      }
      return row;
    });
    if (rows.length > ReaderGlossary.maxTerms) throw new Error("ใส่ได้ไม่เกิน " + ReaderGlossary.maxTerms + " คำต่อเรื่อง");
    return ReaderGlossary.clean(rows);
  }
  static async all() {
    const saved = (await chrome.storage.local.get(ReaderGlossary.storageKey))[ReaderGlossary.storageKey];
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  }
  static async terms(pageUrl) {
    const stories = await ReaderGlossary.all(), story = ReaderGlossary.story(pageUrl);
    return Object.hasOwn(stories, story) ? ReaderGlossary.clean(stories[story]) : [];
  }
  static async save(story, terms) {
    const {[story]: _old, ...stories} = await ReaderGlossary.all();
    if (terms.length && Object.keys(stories).length >= ReaderGlossary.maxStories) {
      throw new Error("บันทึกคำศัพท์ได้ไม่เกิน " + ReaderGlossary.maxStories + " เรื่อง กรุณาลบของเรื่องเก่าก่อน");
    }
    await chrome.storage.local.set({[ReaderGlossary.storageKey]: terms.length ? {...stories, [story]: terms} : stories});
  }

  constructor({pageUrl, onOpen = () => {}}) {
    const byId = id => document.getElementById(id);
    this.pageUrl = pageUrl;
    this.details = byId("glossary");
    this.label = byId("glossary-story");
    this.input = byId("glossary-terms");
    this.button = byId("glossary-save");
    this.status = byId("glossary-status");
    this.story = null;
    this.saved = "";
    const pageChanged = () => { if (this.details.open) return this.load(); };
    chrome.tabs.onActivated.addListener(pageChanged);
    chrome.tabs.onUpdated.addListener((_tabId, change) => { if (change.url) return pageChanged(); });
    window.addEventListener("focus", pageChanged); // Another window may have been used.
    this.details.addEventListener("toggle", () => {
      if (!this.details.open) return;
      onOpen();
      if (!this.dirty()) this.story = null; // Read again: another window may have saved.
      return this.load();
    });
    this.details.addEventListener("keydown", event => {
      if (event.key === "Escape") { this.details.open = false; byId("glossary-summary").focus(); }
    });
    this.button.addEventListener("click", () => this.save());
  }
  dirty() { return this.input.value !== this.saved; }
  // Follows the visible page, but unsaved text stays with the story named in the label.
  async load() {
    try {
      const url = await this.pageUrl(), story = ReaderGlossary.story(url);
      if (this.dirty() || story === this.story) return;
      const terms = await ReaderGlossary.terms(url);
      if (this.dirty()) return;
      this.story = story;
      this.label.textContent = "ใช้กับทุกตอนใน " + this.story;
      this.input.value = this.saved = terms.map(row => row.join(" = ")).join("\n");
      this.status.textContent = "";
      this.input.disabled = this.button.disabled = false;
    } catch (error) {
      if (this.dirty()) return;
      this.story = null;
      this.input.disabled = this.button.disabled = true;
      this.status.textContent = error.message;
    }
  }
  async save() {
    if (!this.story) return;
    this.button.disabled = true;
    try {
      const terms = ReaderGlossary.parse(this.input.value);
      const text = this.input.value;
      await ReaderGlossary.save(this.story, terms);
      this.saved = text;
      const story = this.story;
      await this.load(); // Text held for an earlier story is saved now; show the visible one.
      this.status.textContent = "บันทึก " + terms.length + " คำให้ " + story + " แล้ว ใช้ตั้งแต่การแปลครั้งถัดไป ภาพที่เคยแปลจะถูกแปลใหม่เมื่อกดแปลอีกครั้ง";
    } catch (error) { this.status.textContent = error.message; }
    finally { this.button.disabled = !this.story; }
  }
}
if (typeof module !== "undefined") module.exports = {ReaderGlossary};
