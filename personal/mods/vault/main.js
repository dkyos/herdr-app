// Vault: an Obsidian vault in a Herdr pane. The vault stays plain Markdown on disk, so Obsidian
// can keep it open at the same time: notes are saved only over the text they were read as, and a
// note changed elsewhere is reloaded (or, with unsaved typing, offered both ways).
//
// Laid out as Obsidian is: a ribbon, a left sidebar (files, search), the open notes as tabs, and
// a right sidebar (backlinks, links, outline). Both sidebars drag wider at their edge. A note is
// read rendered, edited as it is drawn (the app's own editor, src/live.rs, over the note), or
// edited as Markdown. ⌘O finds a note, or makes one of that name.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, TextView, InputState, Input, ScrollHandle, Scrollbar, v_virtual_list } from "gpui-base";
import { exec, readTextFile, writeTextFile, watchFolder, theme, settings, props, shared, setShared, tr, checking, home, appHome, pickFolder, language, pickFiles, nextCommand, run, commands, window } from "herdr";
import { Vault, hidden, isNote, noteName } from "./index.js";
import { cleanName, freeName, makeFolder, duplicate, trash, move, movedTo, bookmarks, toggleBookmark } from "./files.js";
import { headings, lineAt, blocks, inlineMarkdown, properties, section, IMAGE, mdTarget, linksIn } from "./parse.js";

const SAVE_MS = 700;
const STRAY = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uf700-\uf7ff]/;
const TREE_ROW = 26;
const RESULTS = 60;
const REFS = 40;
// The app's own font has one weight for Korean, so bold wouldn't show in a note.
const READ_FONT = "Apple SD Gothic Neo";
const RIBBON = 44;
const BAR = 38;
const SIDE = { left: [180, 640], right: [180, 640] };
const IMAGE_MAX = 8 * 1024 * 1024;
const STATUS = 24;
const EDGE = 5;
// The app has a note editor for mods (this fork).
const liveOk = () => commands().some(c => c.name === "note.open");
const HEADING = [26, 23, 20.5, 18.5, 16.5, 15.5];
// Obsidian's callout types, by color.
const CALLOUTS = [
  ["ansi4", ["note", "info", "todo", "abstract", "summary", "tldr"]],
  ["ansi2", ["tip", "hint", "important", "success", "check", "done"]],
  ["ansi3", ["question", "help", "faq", "warning", "caution", "attention"]],
  ["ansi1", ["failure", "fail", "missing", "danger", "error", "bug"]],
  ["ansi5", ["example"]],
];

const dirOf = rel => rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
// No Intl here: case-insensitive, with runs of digits compared as numbers ("2" before "10").
const collator = {
  compare(a, b) {
    const x = a.toLowerCase().split(/(\d+)/), y = b.toLowerCase().split(/(\d+)/);
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
      if (x[i] === y[i]) continue;
      if (i % 2) return Number(x[i]) - Number(y[i]) || x[i].length - y[i].length;
      return x[i] < y[i] ? -1 : 1;
    }
    return x.length - y.length;
  },
};
const store = {
  get: (k, d) => { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

// The vaults Obsidian knows on this Mac, the one open or opened last first.
async function obsidianVaults() {
  const text = await readTextFile(`${home()}/Library/Application Support/obsidian/obsidian.json`).catch(() => null);
  try {
    const vaults = Object.values(JSON.parse(text ?? "{}").vaults ?? {});
    vaults.sort((a, b) => (b.open === true) - (a.open === true) || (b.ts ?? 0) - (a.ts ?? 0));
    return vaults.map(v => v.path).filter(Boolean);
  } catch { return []; }
}

// How a folder's files can be ordered, as in Obsidian.
const SORTS = {
  name: "Name (A to Z)", "name-down": "Name (Z to A)",
  changed: "Changed (new to old)", "changed-up": "Changed (old to new)",
  made: "Created (new to old)", "made-up": "Created (old to new)",
};

async function readJson(path) {
  try { return JSON.parse(await readTextFile(path) ?? "null"); } catch { return null; }
}

// Obsidian's daily-note names: the YYYY / MM / DD tokens (and dddd/ddd for the weekday).
function formatDate(format, d) {
  const pad = n => String(n).padStart(2, "0");
  const days = ["일요일", "월요일", "화요일", "수요일", "목요일", "금요일", "토요일"];
  return (format || "YYYY-MM-DD").replace(/YYYY|MM|DD|dddd|ddd|HH|mm/g, t => ({
    YYYY: d.getFullYear(), MM: pad(d.getMonth() + 1), DD: pad(d.getDate()),
    dddd: days[d.getDay()], ddd: days[d.getDay()][0], HH: pad(d.getHours()), mm: pad(d.getMinutes()),
  })[t]);
}

// How well a note matches what was typed: lower is better, null for no match.
function score(rel, q) {
  const name = noteName(rel).toLowerCase(), path = rel.toLowerCase();
  if (name === q) return 0;
  if (name.startsWith(q)) return 1;
  if (name.includes(q)) return 2;
  if (path.includes(q)) return 3;
  let i = 0;
  for (const ch of name) if (ch === q[i]) i++;
  return i === q.length ? 4 : null;
}

export default class VaultView extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.vault = null;
    this.file = null;       // the open note, vault-relative
    this.editor = null;
    this.disk = null;       // the text the open note was read or saved as
    this.dirty = false;
    this.saving = null;     // the write to disk that is under way
    this.indexing = null;   // and the index taking in what was written
    this.conflict = null;   // {disk, error}: changed (disk: null, gone) elsewhere while there was unsaved typing, or not writable
    this.seq = 0;
    this.liveText = null;   // the note's text while it is edited live, else the editor has it
    this.page = { open: false, ready: false, rev: 0, n: 0, key: Math.random().toString(36).slice(2), flushes: new Map(), placed: "", setup: "" };
    this.mode = this.startMode();
    this.side = store.get("side", null);     // null until Obsidian's own layout is read
    this.leftOpen = store.get("leftOpen", true);
    this.leftTab = "files";
    this.rightTab = store.get("rightTab", "backlinks");
    this.widths = store.get("widths", {});
    this.menu = null;       // {rel, x, y, sub}: the files' right-click menu
    this.pressed = null;    // what a right click was on, until the menu opens
    this.ask = null;        // {kind: "name" | "folder" | "sure", …}: what a menu's choice still needs
    this.marks = [];        // Obsidian's bookmarks
    this.answerInput = InputState.new({ placeholder: "" });
    this.answerInput.on("change", (_e, cx) => { if (this.ask) { this.ask.at = 0; this.ask.error = null; } cx.notify(); });
    this.answerInput.on("submit", (_e, cx) => this.answerAsk(cx));
    this.drag = null;       // {side, x, w}: a sidebar's edge being dragged
    this.tabs = [null];     // open notes, vault-relative (null: an empty tab)
    this.tabAt = 0;
    this.switcher = false;
    this.media = new Map(); // embedded files: path → picture in the app's folder, or note text
    this.folded = new Map();
    this.readScroll = ScrollHandle.new();
    this.found = null;      // the text search's results
    this.find = InputState.new({ placeholder: tr("Search the notes' text…") });
    this.find.on("change", (_e, cx) => this.searchText(cx));
    this.expanded = new Set(store.get("expanded", []));
    this.back = [];
    this.forward = [];
    this.refs = [];
    this.query = "";
    this.at = 0;
    this.tree = null;       // {version, rows: [{rel, dir, depth}]}
    this.message = null;
    this.search = InputState.new({ placeholder: tr("Find or create a note…") });
    this.search.on("change", (_e, cx) => { this.query = this.search.value(); this.at = 0; cx.notify(); });
    this.search.on("submit", (_e, cx) => this.pick(cx));
    this.showSettings = false;
    this.loaded = false;    // the vault is read and its last note open
    this.known = [];        // vaults Obsidian knows, for the settings
    this.fields = null;     // the settings' inputs, made when first shown
    if (checking()) return;
    cx.spawn(async (cx) => {
      this.given = props()?.vault;
      const root = this.given || store.get("vault", null) || (await obsidianVaults())[0];
      if (root) this.openVault(root, cx); else cx.notify();
    });
    // What the sidebar asked for before this copy was ready (render() wakes it).
    cx.spawn(async (cx) => {
      for (;;) {
        await new Promise(resolve => { this.wake = resolve; });
        if (this.wanted) { const mode = this.wanted; this.wanted = null; await this.changeMode(mode, cx); }
        if (this.asked) { const args = this.asked; this.asked = null; await this.sync(args, cx); }
        const request = shared("vault.request");
        if (!request) continue;
        setShared("vault.request", null);
        if (Date.now() - request.at < 60000) await this.command(request.command, cx);
        cx.notify();
      }
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = String(await nextCommand());
        if (c.startsWith("page:")) { this.fromPage(JSON.parse(c.slice(5)), cx); continue; }
        // Not waited for here: opening a note waits for the page's answer, which comes this way.
        cx.spawn(async (cx) => { await this.command(c.replace(/^vault[.:]/, ""), cx); cx.notify(); });
      }
    });
  }

  async command(c, cx) {
    if (c === "focus" && this.liveText !== null && !this.showSettings && !this.switcher) this.focusPage();
    else if (c === "focus") (this.file && this.mode === "edit" && !this.showSettings ? this.editor : this.handle)?.focus();
    else if (c === "quick") this.openSwitcher();
    else if (c === "daily") await this.daily(cx);
    else if (c === "toggle") await this.toggleMode(cx);
    else if (c === "settings") this.openSettings(cx);
  }

  async close() {
    this.watching?.cancel();
    if (this.page.open) run("note.close");
    await this.saving;
    if (!this.dirty || !this.file || !this.editor) return;
    const text = this.noteText(), abs = this.vault.abs(this.file);
    if (!this.conflict && await writeTextFile(abs, text, this.disk).then(() => true, () => false)) return;
    // Nobody is left to choose: what was typed goes beside the note.
    const stamp = formatDate("YYYY-MM-DD HHmm", new Date()) + String(new Date().getSeconds()).padStart(2, "0");
    await writeTextFile(abs.replace(/\.md$/i, ` (unsaved ${stamp}).md`), text, null).catch(() => {});
  }

  // ── The vault ──────────────────────────────────────────────────────────────

  openVault(root, cx) {
    this.watching?.cancel();
    const vault = this.vault = new Vault(root);
    if (!this.given) store.set("vault", root);
    this.loaded = false;
    this.settings = this.dailySettings = null;
    this.fields = null;
    this.tree = null;
    cx.spawn(async (cx) => {
      try {
        await vault.scan();
        if (this.vault !== vault) return;
        cx.notify();
        const [app, marks, daily, layout] = await Promise.all([readJson(`${root}/.obsidian/app.json`), bookmarks(vault), readJson(`${root}/.obsidian/daily-notes.json`), readJson(`${root}/.obsidian/workspace.json`)]);
        if (this.vault !== vault) return;
        this.settings = app ?? {};
        this.marks = marks;
        this.dailySettings = daily ?? {};
        this.obsidianLayout(layout ?? {});
        await this.loadTimes();
        if (this.vault !== vault) return;
        const saved = store.get(`tabs:${root}`, null), last = (this.given && props()?.note) || store.get(`last:${root}`, null); // `note`: opened with the tab
        this.tabs = (saved?.list ?? [last]).filter(r => r && vault.files.has(r));
        if (last && vault.files.has(last) && !this.tabs.includes(last)) this.tabs.push(last);
        if (!this.tabs.length) this.tabs = [null];
        this.tabAt = Math.max(0, this.tabs.indexOf(last));
        if (this.tabs[this.tabAt]) await this.openNote(this.tabs[this.tabAt], cx, { push: false });
      } catch (e) {
        vault.error = String(e?.stack ?? e);
        vault.ready = true;
      }
      if (this.vault === vault) {
        this.loaded = true;
        if (this.showSettings) this.makeFields();
      }
      cx.notify();
      if (this.vault === vault) this.watch(vault, cx);
    });
    cx.notify();
  }

  // What isn't set here starts as it is in Obsidian: the sidebars' widths, whether the right one
  // is open, and the files' order.
  obsidianLayout(w) {
    const clamp = (side, px) => Math.max(SIDE[side][0], Math.min(SIDE[side][1], px));
    for (const side of ["left", "right"]) if (!this.widths[side]) this.widths[side] = clamp(side, w[side]?.width ?? 290);
    if (this.side === null) this.side = w.right ? w.right.collapsed !== true : true;
    const explorer = node => node?.state?.type === "file-explorer" ? node.state.state?.sortOrder
      : (node?.children ?? []).map(explorer).find(Boolean);
    this.descending = store.get("descending", explorer(w.left) === "alphabeticalReverse");
  }

  // ── Tabs ───────────────────────────────────────────────────────────────────

  saveTabs() { store.set(`tabs:${this.vault.root}`, { list: this.tabs.filter(Boolean) }); }

  clearNote() {
    this.file = null;
    this.editor?.release();
    this.editor = null;
    this.liveText = null;
    this.dirty = false;
    this.conflict = null;
    this.refs = [];
    this.message = null;
  }

  async showTab(i, cx) {
    if (this.tabs[i]) { await this.openNote(this.tabs[i], cx, { push: false, tab: i }); cx.notify(); return; }
    await this.flush(cx);
    if (this.blocked(cx)) return;
    this.tabAt = i;
    this.showSettings = false;
    this.clearNote();
    cx.notify();
  }

  async newTab(cx) {
    const empty = this.tabs.indexOf(null);
    if (empty < 0) this.tabs.push(null);
    await this.showTab(empty < 0 ? this.tabs.length - 1 : empty, cx);
  }

  async closeTab(i, cx) {
    if (i === this.tabAt) {
      await this.flush(cx);
      if (this.blocked(cx)) return;
      this.clearNote();
    }
    this.tabs.splice(i, 1);
    if (!this.tabs.length) this.tabs = [null];
    if (i < this.tabAt || this.tabAt >= this.tabs.length) this.tabAt = Math.max(0, this.tabAt - 1);
    this.saveTabs();
    if (!this.file) await this.showTab(this.tabAt, cx);
    cx.notify();
  }

  openSwitcher() { this.switcher = true; this.search.focus(); }
  closeSwitcher() { this.switcher = false; this.search.set_value(""); this.query = ""; this.at = 0; if (this.liveText !== null) this.focusPage(); else this.handle.focus(); }

  searchText(cx) {
    // As in Obsidian: path:"folder" keeps the search in there.
    const [, dir = "", rest] = /^(?:path:"([^"]*)"\s*)?(.*)$/.exec(this.find.value().trim());
    const q = rest.trim(), vault = this.vault, seq = this.findSeq = (this.findSeq ?? 0) + 1;
    if (q.length < 2) { this.found = null; cx.notify(); return; }
    cx.spawn(async (cx) => {
      await cx.sleep(250);
      if (seq !== this.findSeq) return;
      const found = await vault.search(q, vault.dirs.has(dir) ? dir : "").catch(() => []);
      if (seq !== this.findSeq || this.vault !== vault) return;
      this.found = found;
      cx.notify();
    });
  }

  // Reads what the note embeds (pictures and other notes) before it is drawn.
  async loadMedia(cx) {
    const vault = this.vault, file = this.file;
    if (!file || !this.editor) return;
    const seen = new Set();
    const load = async (text, from, depth) => {
      for (const b of blocks(text, () => true)) {
        if (b.kind === "callout") { await load(b.body, from, depth); continue; }
        if (b.kind !== "embed") continue;
        const to = vault.resolve(b.link, from);
        if (!to || seen.has(to)) continue;
        seen.add(to);
        if (isNote(to)) {
          const inner = await readTextFile(vault.abs(to)).catch(() => null);
          this.media.set(to, inner);
          if (inner && depth < 2) await load(inner, to, depth + 1);
        } else if (IMAGE.test(to) && !this.media.get(to)) {
          // Pictures load from the app's own folder only: link the file there, named by its path
          // and time so a changed picture is read again.
          const stat = (await exec("/usr/bin/stat", ["-f", "%z %m", vault.abs(to)]).catch(() => ({ stdout: "" }))).stdout.trim().split(" ");
          if (!(Number(stat[0]) > 0 && Number(stat[0]) <= IMAGE_MAX)) continue;
          let hash = 5381;
          for (const ch of `${vault.abs(to)} ${stat[1]}`) hash = (hash * 33 + ch.codePointAt(0)) % 4294967291;
          const path = `data/vault/media/${hash.toString(36)}.${to.split(".").pop().toLowerCase()}`;
          await exec("/bin/mkdir", ["-p", `${appHome()}/data/vault/media`]);
          if ((await exec("/bin/ln", ["-sf", vault.abs(to), `${appHome()}/${path}`])).code === 0) this.media.set(to, path);
        }
      }
    };
    await load(this.noteText(), file, 0).catch(() => {});
    if (this.file === file) cx.notify();
  }

  async switchVault(root, cx) {
    if (!root || root === this.vault?.root) return;
    if (this.vault) {
      await this.flush(cx);
      if (this.blocked(cx)) return;
    }
    this.file = null;
    this.editor?.release();
    this.editor = null;
    this.liveText = null;
    this.dirty = false;
    this.back = [];
    this.forward = [];
    this.refs = [];
    this.tabs = [null];
    this.tabAt = 0;
    this.media.clear();
    this.found = null;
    this.find.set_value("");
    this.given = null;
    this.openVault(root, cx);
  }

  async pickVault(cx) {
    const dir = await pickFolder({ prompt: tr("Open as vault") });
    if (dir) await this.switchVault(dir, cx);
  }

  // Leaving a note changed on both sides would lose what was typed: ask first.
  blocked(cx) {
    if (!this.conflict && !this.dirty) return false;
    this.showSettings = false;
    this.message = this.conflict ? tr("Choose which version to keep first") : tr("Still saving: try again in a moment");
    cx.notify();
    return true;
  }

  // ── Settings ───────────────────────────────────────────────────────────────

  // This vault's own choices, kept by Herdr: Obsidian's files are only read. An empty one
  // follows Obsidian.
  get own() { return store.get(`settings:${this.vault?.root}`, {}); }
  setOwn(change) { store.set(`settings:${this.vault.root}`, { ...this.own, ...change }); }

  dailyConfig() {
    const own = this.own, theirs = this.dailySettings ?? {};
    return {
      folder: own.dailyFolder || theirs.folder || "",
      format: own.dailyFormat || theirs.format || "YYYY-MM-DD",
      template: own.dailyTemplate || theirs.template || "",
    };
  }

  dailyPath() {
    const s = this.dailyConfig(), folder = s.folder.replace(/^\/|\/$/g, "");
    return `${folder ? folder + "/" : ""}${formatDate(s.format, new Date())}.md`;
  }

  // Sync (sync.py). Its state is in shared `vault.sync`: the sidebar runs it on a timer.
  async sync(args, cx) {
    // One at a time; a choice made meanwhile isn't lost.
    if (this.syncing) { if (args[0] !== "status" && args[0] !== "run") (this.syncNext ??= []).push(args); return; }
    this.syncing = args[0];
    cx.notify();
    if (args[0] !== "status") await this.flush(cx);
    try {
      const { stdout, stderr } = await exec("/usr/bin/python3", ["-I", `${appHome()}/mods/vault/sync.py`, ...args], { timeout: 600000 });
      if (!stdout) throw new Error(stderr.trim().slice(-300));
      setShared("vault.sync", JSON.parse(stdout));
    } catch (e) {
      setShared("vault.sync", { ...(shared("vault.sync") ?? {}), state: "error", error: "other", message: String(e?.message ?? e) });
    }
    this.syncing = null;
    cx.notify();
    const next = this.syncNext?.shift();
    if (next) await this.sync(next, cx);
  }

  async previewSync(cx) {
    const vault = this.vault;
    const { stdout } = await exec("/usr/bin/python3", ["-I", `${appHome()}/mods/vault/sync.py`, "preview", "--vault", vault.root, ...(this.place === "github" ? [] : ["--bucket", "-"])], { timeout: 60000 }).catch(() => ({ stdout: "" }));
    if (this.vault !== vault) return;
    try { this.upload = JSON.parse(stdout); } catch { this.upload = null; }
    cx.notify();
  }

  syncText(s) {
    if (this.syncing && this.syncing !== "status") return tr("Syncing…");
    if (!s?.configured) return tr("Sync is off");
    const why = {
      offline: tr("Offline: syncs when the network is back"),
      busy: tr("Notes changed during the sync: tries again soon"),
      auth: s.repo?.startsWith("gcs:") || this.place === "gcs" ? tr("Google refused the key file: it may be switched off or not allowed to use this bucket") : tr("GitHub sign-in needed: run gh auth login in a terminal"),
      locked: tr("macOS asks before Herdr reads its key: press Sync now and allow it"),
      "no-git": tr("The vault's .git folder is gone, which the sync needs: connect it again"),
      "no-key": tr("This Mac has no key for the bucket: connect it again"),
      "bad-recovery": tr("That isn't this vault's recovery key"),
      "bad-key-file": tr("That isn't a service account's key file (JSON)"),
      "bad-bucket": tr("That isn't a bucket's name"),
      "no-bucket": tr("There is no such bucket, or the key file can't see it"),
      damaged: tr("Stopped: what is in the bucket was changed or is missing. Your notes here weren't touched"),
      "old-app": tr("The new Herdr app is needed: install it and open it again"),
      cancelled: tr("Cancelled"),
      "no-gh": tr("The GitHub CLI is needed: brew install gh"),
      "not-private": tr("Stopped: the repository isn't private"),
      "many-deleted": tr("Stopped: {n} files are gone from this Mac", { n: s.count ?? "" }),
      "no-vault": tr("The vault folder isn't there"),
      "other-git": tr("This vault is already a git repository of its own"),
    }[s.error];
    if (s.error) return why ?? tr("Sync failed: {why}", { why: (s.message ?? "").split("\n").pop() });
    if (!s.enabled) return tr("Sync is paused");
    if (s.state === "syncing") return tr("Syncing…");
    if (!s.at) return tr("Not synced yet");
    const minutes = Math.floor((Date.now() / 1000 - s.at) / 60);
    return minutes < 1 ? tr("Synced just now") : minutes < 60 ? tr("Synced {n} min ago", { n: minutes }) : tr("Synced {n} h ago", { n: Math.floor(minutes / 60) });
  }

  openSettings(cx) {
    cx.spawn(async (cx) => {
      await this.sync(["status"], cx);
      if (!shared("vault.sync")?.configured) await this.previewSync(cx);
    });
    this.makeFields();
    this.showSettings = true;
    this.handle.focus();
    cx.spawn(async (cx) => { this.known = await obsidianVaults(); cx.notify(); });
  }

  // Inputs can't be made while rendering: made when the settings open, and again for a new vault.
  makeFields() {
    if (this.fields || !this.vault || !this.loaded) return;
    const own = this.own, theirs = this.dailySettings ?? {};
    const field = (key, placeholder) => {
      const input = InputState.new({ value: own[key] ?? "", placeholder });
      input.on("change", (_e, cx) => { this.setOwn({ [key]: input.value().trim() }); cx.notify(); });
      return input;
    };
    this.fields = {
      dailyFolder: field("dailyFolder", theirs.folder || tr("Top of the vault")),
      dailyFormat: field("dailyFormat", theirs.format || "YYYY-MM-DD"),
      dailyTemplate: field("dailyTemplate", theirs.template || tr("None")),
      repo: InputState.new({ value: "obsidian-vault", placeholder: tr("Repository name") }),
      bucket: InputState.new({ value: "", placeholder: tr("Bucket name") }),
      newFolder: field("newFolder", this.settings?.newFileFolderPath || tr("Top of the vault")),
    };
  }

  watch(vault, cx) {
    cx.spawn(async (cx) => {
      while (this.vault === vault) {
        // Watch first, then catch up: a change in between still wakes the next round.
        const watch = this.watching = watchFolder(vault.root);
        let paths;
        try { paths = await watch; } catch { await cx.sleep(5000); continue; }
        if (this.vault !== vault || !paths.length) continue;
        await cx.sleep(150); // A save is a temporary file and a rename: let it settle.
        const mine = paths.filter(p => { const r = vault.rel(p); return r === "" || (r && !hidden(r)); });
        if (!mine.length) continue;
        const changed = await vault.update(mine, abs => readTextFile(abs).catch(() => ""));
        const rels = mine.map(p => vault.rel(p));
        if (this.vault === vault && this.file && rels.some(r => r === "" || r === this.file)) await this.fromDisk(cx);
        for (const r of rels) this.media.delete(r);
        await this.loadMedia(cx);
        await this.loadTimes();
        if (changed) await this.loadRefs(cx);
        cx.notify();
      }
    });
  }

  rows() {
    const v = this.vault;
    const sorted = `${this.descending} ${JSON.stringify(this.sorts)}`;
    if (this.tree?.version === v.version && this.tree.expanded === this.expandedKey && this.tree.sorted === sorted && this.tree.times === this.times) return this.tree.rows;
    const az = (a, b) => collator.compare(a, b), za = (a, b) => az(b, a);
    // One that isn't read yet was made just now.
    const when = (rel, i) => this.times?.get(rel)?.[i] ?? Infinity;
    const by = (i, newest) => (a, b) => { const x = when(a, i), y = when(b, i); return x === y ? az(a, b) : (x < y) === newest ? 1 : -1; };
    const orders = { name: az, "name-down": za, changed: by(0, true), "changed-up": by(0, false), made: by(1, true), "made-up": by(1, false) };
    const children = new Map(); // dir → {dirs: Set, files: []}
    const node = d => children.get(d) ?? children.set(d, { dirs: new Set(), files: [] }).get(d);
    for (const rel of v.files) {
      node(dirOf(rel)).files.push(rel);
      let d = dirOf(rel);
      while (d) { node(dirOf(d)).dirs.add(d); d = dirOf(d); }
    }
    for (const d of v.dirs) node(dirOf(d)).dirs.add(d);
    const rows = [];
    const walk = (d, depth, above) => {
      const n = children.get(d), sort = this.sorts[d] ?? above;
      if (!n) return;
      for (const sub of [...n.dirs].sort(sort === "name-down" ? za : az)) {
        rows.push({ rel: sub, dir: true, depth });
        if (this.expanded.has(sub)) walk(sub, depth + 1, sort);
      }
      for (const f of n.files.sort(orders[sort] ?? az)) rows.push({ rel: f, dir: false, depth });
    };
    walk("", 0, this.sortOf(""));
    this.tree = { version: v.version, expanded: this.expandedKey, sorted, times: this.times, rows };
    return rows;
  }

  // How a folder's files are ordered: its own choice, else that of the folder around it. "" is the
  // vault's. Folders come first and always go by name, as in Obsidian.
  get sorts() { return this.sortsOf?.root === this.vault.root ? this.sortsOf.map : (this.sortsOf = { root: this.vault.root, map: store.get(`sorts:${this.vault.root}`, {}) }).map; }
  set sorts(map) { this.sortsOf = { root: this.vault.root, map }; store.set(`sorts:${this.vault.root}`, map); }

  sortOf(dir) {
    for (let d = dir; d; d = dirOf(d)) if (this.sorts[d]) return this.sorts[d];
    return this.sorts[""] ?? (this.descending ? "name-down" : "name");
  }

  setSort(dir, sort, cx) {
    const { [dir]: _old, ...others } = this.sorts;
    this.sorts = sort ? { ...others, [dir]: sort } : others;
    cx.spawn(async (cx) => { await this.loadTimes(); cx.notify(); });
  }

  // Read only while some folder goes by them.
  async loadTimes() {
    const vault = this.vault;
    if (!Object.values(this.sorts).some(s => /^(changed|made)/.test(s))) { this.times = null; return; }
    const times = await vault.times().catch(() => null);
    if (times && this.vault === vault) this.times = times;
  }

  get expandedKey() { return [...this.expanded].join("\n"); }

  results() {
    const q = this.query.trim().toLowerCase();
    return q && this.vault ? this.matches(q) : [];
  }

  matches(q) {
    const out = [];
    for (const rel of this.vault.files) {
      if (!isNote(rel)) continue;
      const s = score(rel, q);
      if (s !== null) out.push([s, rel]);
    }
    out.sort((a, b) => a[0] - b[0] || a[1].length - b[1].length || collator.compare(a[1], b[1]));
    return out.slice(0, RESULTS).map(([, rel]) => rel);
  }

  // ── Notes ──────────────────────────────────────────────────────────────────

  async openNote(rel, cx, { push = true, heading = null, line = null, tab = null, newTab = false } = {}) {
    const vault = this.vault;
    if (!isNote(rel)) { await exec("open", [vault.abs(rel)]).catch(() => {}); return; }
    this.showSettings = false;
    if (rel === this.file && !heading && !line) return;
    if (rel !== this.file) {
      await this.flush(cx);
      if (this.blocked(cx)) return;
    }
    const text = await readTextFile(vault.abs(rel)).catch(e => { this.message = String(e?.message ?? e); return undefined; });
    if (text === undefined || this.vault !== vault) { cx.notify(); return; }
    if (text === null) { this.message = tr("{name} is gone", { name: noteName(rel) }); cx.notify(); return; }
    if (rel !== this.file) {
      // Typed while that was read. From here on the page's text is the old note's: it must not
      // be taken for this one's.
      await this.flush(cx);
      if (this.blocked(cx) || this.vault !== vault) return;
      this.liveText = null;
      this.page.file = null;
      this.page.id = null;
    }
    if (push && this.file && this.file !== rel) { this.back.push(this.file); this.forward = []; }
    if (rel !== this.file) {
      // A note already open shows its tab; otherwise it takes this tab's place, as in Obsidian.
      const had = this.tabs.indexOf(rel);
      if (tab !== null) this.tabAt = tab;
      else if (had >= 0) this.tabAt = had;
      else if (newTab && this.file) this.tabs.splice(++this.tabAt, 0, rel);
      this.tabs[this.tabAt] = rel;
      this.saveTabs();
      this.mode = this.startMode();
      this.editor?.release();
      const t = theme();
      this.editor = EditorState.new({
        language: "markdown", value: text, soft_wrap: true, line_numbers: false, folding: false,
        syntax: {
          heading: t.accent, strong: t.foreground, emphasis: t.foreground, code: t.ansi2, quote: t.dim,
          list: t.ansi5, link: t.ansi6, keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4,
        },
      });
      this.editor.on("change", (_e, cx) => this.edited(cx));
      this.file = rel;
      this.disk = text;
      this.dirty = false;
      this.conflict = null;
      this.message = null;
      store.set(`last:${vault.root}`, rel);
      this.reveal(rel);
    }
    const at = heading ? headings(text).find(h => h.text.toLowerCase() === heading.toLowerCase())?.at
      : line ? text.split("\n").slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0) : null;
    if (this.mode === "live") {
      if (this.liveText === null || this.page.file !== rel) { this.liveText = text; this.showLive({ at }); }
      else if (at != null) this.jump(at);
      await this.loadRefs(cx);
      cx.notify();
      return;
    }
    await this.loadMedia(cx);
    if (at != null) this.jump(at); else this.readScroll.scroll_to_item(0);
    await this.loadRefs(cx);
    cx.notify();
  }

  // Shows a note's folders in the tree.
  reveal(rel) {
    let d = dirOf(rel), grew = false;
    while (d) { if (!this.expanded.has(d)) { this.expanded.add(d); grew = true; } d = dirOf(d); }
    if (grew) store.set("expanded", [...this.expanded]);
  }

  jump(at) {
    if (!this.editor) return;
    if (this.liveText !== null) { this.tell({ t: "jump", id: this.page.id, at }); this.focusPage(); return; }
    this.editor.set_selected_range({ start: at, end: at });
    if (this.mode === "edit") { this.editor.focus(); return; }
    // Reading: to the heading there, or the one above it.
    const n = headings(this.noteText()).filter(h => h.at <= at).length - 1;
    const { list, props } = this.reading();
    const i = list.findIndex(b => b.kind === "heading" && b.n === n);
    this.readScroll.scroll_to_item(i < 0 ? 0 : i + 1 + (props.length ? 1 : 0));
  }

  edited(cx) {
    let text = this.noteText();
    // An arrow pressed while Korean is composed can arrive as a character: never text.
    if (this.liveText === null && STRAY.test(text) && !STRAY.test(this.disk ?? "")) {
      const { start } = this.editor.selected_range(), at = start - (text.slice(0, start).match(new RegExp(STRAY, "g"))?.length ?? 0);
      text = text.replace(new RegExp(STRAY, "g"), "");
      this.editor.set_value(text);
      this.editor.set_selected_range({ start: at, end: at });
    }
    // What the plain editor made of an unedited note (line breaks) isn't an edit.
    if (this.liveText === null && this.untouched === text) return;
    const dirty = text !== this.disk;
    if (dirty !== this.dirty) { this.dirty = dirty; cx.notify(); }
    if (!dirty) return;
    const seq = ++this.seq;
    cx.spawn(async (cx) => {
      await cx.sleep(SAVE_MS);
      if (seq === this.seq) await this.save(cx);
    });
  }

  // Everything typed is on disk when this returns, or `blocked` says why not. The last thing it
  // does is ask the page, so nothing is typed between that answer and what the caller does next.
  async flush(cx) {
    for (let i = 0; i < 10; i++) {
      await this.moving;
      await this.saving;
      await this.indexing;
      await this.flushPage(cx);
      if (this.saving) continue;
      if (!this.dirty || this.conflict) return;
      await this.save(cx);
    }
  }

  async save(cx) {
    if (!this.dirty || this.saving || this.moving || this.conflict || !this.file) return;
    const vault = this.vault, file = this.file, text = this.noteText(), seq = this.seq;
    this.saving = this.write(vault, file, text);
    const written = await this.saving;
    this.saving = null;
    cx.notify();
    if (written) {
      const indexing = this.indexing = vault.update([vault.abs(file)], async () => text).catch(() => false);
      if (await indexing) await this.loadRefs(cx);
      if (this.indexing === indexing) this.indexing = null;
    }
    if (this.dirty && seq !== this.seq && !this.conflict) await this.save(cx);
    cx.notify();
  }

  // Never throws: what goes wrong is a conflict to settle, with the typing kept.
  async write(vault, file, text) {
    const abs = vault.abs(file);
    try {
      await writeTextFile(abs, text, this.disk);
    } catch (e) {
      // Written elsewhere since it was read, or gone: keep both and let the person choose.
      const now = await readTextFile(abs).catch(() => this.disk);
      if (this.file !== file || this.vault !== vault) return false;
      if (now !== text) { this.conflict = { disk: now, error: now === this.disk ? String(e?.message ?? e) : null }; return false; }
    }
    if (this.file === file && this.vault === vault) {
      this.disk = text;
      this.dirty = this.noteText() !== text;
    }
    return true;
  }

  // The open note changed on disk.
  async fromDisk(cx) {
    await this.moving;
    if (!this.file) return;
    const file = this.file, abs = this.vault.abs(file);
    let text;
    for (let i = 0; ; i++) {
      await this.saving;
      await this.flushPage(cx);
      const before = this.disk;
      text = await readTextFile(abs).catch(() => undefined);
      if (text === undefined || this.file !== file) return;
      // Saved by us meanwhile: what was read may be from before that.
      if (this.disk === before && !this.saving) break;
      if (i > 20) return;
    }
    if (text === this.disk) {
      // It is again what the typing started from.
      if (this.conflict && this.conflict.disk !== text) { this.conflict = null; this.message = null; this.edited(cx); }
      return;
    }
    if (text === null && !this.dirty) { this.message = tr("{name} was deleted or moved", { name: noteName(file) }); return; }
    if (!this.dirty) {
      this.message = null;
      this.disk = text;
      if (this.liveText !== null) { this.liveText = text; this.tell({ t: "text", id: this.page.id, rev: this.page.rev, text }); return; }
      const sel = this.editor.selected_range();
      this.editor.set_value(text);
      const end = Math.min(sel.end, text.length);
      this.editor.set_selected_range({ start: Math.min(sel.start, end), end });
    } else this.conflict = { disk: text };
  }

  keepMine(cx) {
    this.message = null;
    this.disk = this.conflict.disk;
    this.conflict = null;
    this.dirty = true;
    const dir = dirOf(this.file), abs = this.vault.abs(dir);
    cx.spawn(async (cx) => {
      if (this.disk === null && dir) await exec("/bin/mkdir", ["-p", abs]).catch(() => {});
      await this.save(cx);
    });
  }

  takeDisk(cx) {
    this.message = null;
    this.disk = this.conflict.disk;
    if (this.disk === null) {
      // It is gone from the disk: its tab goes too.
      this.conflict = null;
      this.dirty = false;
      const i = this.tabAt;
      this.clearNote();
      cx.spawn(async (cx) => this.closeTab(i, cx));
      return;
    }
    if (this.liveText !== null) { this.liveText = this.disk; this.tell({ t: "text", id: this.page.id, text: this.disk, force: true }); }
    else this.editor.set_value(this.disk);
    this.conflict = null;
    this.dirty = false;
  }

  // The notes linking here, with the line each link is on.
  async loadRefs(cx) {
    const vault = this.vault, file = this.file;
    if (!vault || !file) { this.refs = []; return; }
    const seen = new Map();
    for (const r of vault.backlinks(file)) {
      if (!seen.has(r.source)) seen.set(r.source, []);
      seen.get(r.source).push(r.line);
    }
    const sources = [...seen.keys()].sort((a, b) => collator.compare(noteName(a), noteName(b))).slice(0, REFS);
    const refs = await Promise.all(sources.map(async source => {
      const text = await readTextFile(vault.abs(source)).catch(() => null) ?? "";
      return { source, lines: [...new Set(seen.get(source))].slice(0, 3).map(n => ({ n, text: lineAt(text, n) })) };
    }));
    if (this.file === file) { this.refs = refs; this.refsMore = Math.max(0, seen.size - REFS); }
    cx.notify();
  }

  // Where a new note goes: Obsidian's "Default location for new notes".
  newPath(name) {
    const clean = name.trim().replace(/\.md$/i, "").replace(/[\\:*?"<>|]/g, "-");
    if (clean.includes("/")) return `${clean}.md`;
    const own = this.own;
    const where = own.newIn || this.settings?.newFileLocation;
    const dir = where === "folder" ? (own.newFolder || this.settings?.newFileFolderPath || "").replace(/^\/|\/$/g, "")
      : where === "current" && this.file ? dirOf(this.file) : "";
    return `${dir ? dir + "/" : ""}${clean}.md`;
  }

  async create(rel, text, cx) {
    const vault = this.vault, abs = vault.abs(rel);
    if (!vault.files.has(rel)) {
      if (dirOf(rel)) await exec("/bin/mkdir", ["-p", vault.abs(dirOf(rel))]).catch(() => {});
      try { await writeTextFile(abs, text, null); } catch (e) {
        if ((await readTextFile(abs).catch(() => null)) === null) { this.message = String(e?.message ?? e); cx.notify(); return; }
      }
      await vault.update([abs], async () => text);
    }
    await this.openNote(rel, cx);
    if (this.file !== rel) return;
    if (this.mode === "live") this.focusPage(); else await this.changeMode(this.editMode(), cx);
  }

  async daily(cx) {
    // Where it goes and what it is called are read with the vault.
    for (let i = 0; this.vault && !this.loaded && i < 300; i++) await cx.sleep(100);
    if (!this.vault || !this.loaded) return;
    const s = this.dailyConfig();
    const name = formatDate(s.format, new Date());
    const rel = this.dailyPath();
    let text = "";
    if (s.template && !this.vault.files.has(rel)) {
      const tpl = await readTextFile(this.vault.abs(s.template.replace(/\.md$/i, "") + ".md")).catch(() => null);
      if (tpl) text = tpl.replace(/\{\{\s*(date|title|time)(?::([^}]+))?\s*\}\}/g, (_m, what, fmt) =>
        what === "title" ? name : formatDate(fmt || (what === "time" ? "HH:mm" : s.format), new Date()));
    }
    await this.create(rel, text, cx);
  }

  // Enter in the search box: the highlighted match, or a new note of that name.
  pick(cx) {
    const hits = this.results();
    const q = this.query.trim();
    if (!q) return;
    const rel = hits[this.at] ?? null;
    this.closeSwitcher();
    cx.spawn(async (cx) => rel ? this.openNote(rel, cx) : this.create(this.newPath(q), "", cx));
  }

  // A link clicked in the reading view.
  follow(url, cx, newTab = false) {
    const vault = this.vault, from = this.file;
    cx.spawn(async (cx) => {
      if (url.startsWith("vault-tag:")) {
        this.leftOpen = true;
        this.leftTab = "search";
        this.find.set_value("#" + decodeURIComponent(url.slice(10)));
        this.searchText(cx);
        cx.notify();
      } else if (url.startsWith("vault:")) {
        const { link, to } = vault.resolveRaw(decodeURIComponent(url.slice(6)), from);
        if (to) await this.openNote(to, cx, { heading: link.heading, newTab });
        else if (link.target) await this.create(this.newPath(link.target), "", cx);
      } else if (/^(https?|mailto|obsidian):/i.test(url)) {
        await exec("open", [url]).catch(() => {});
      } else {
        const dest = mdTarget(url.replace(/^file:\/\//, ""));
        const to = dest && vault.resolve(dest, from);
        if (to) await this.openNote(to, cx, { heading: dest.heading, newTab });
      }
    });
  }

  go(stack, other, cx) {
    const rel = stack.pop();
    if (!rel) return;
    if (this.file) other.push(this.file);
    cx.spawn(async (cx) => this.openNote(rel, cx, { push: false }));
  }

  // The settings' choice; its handler has no context to wait in.
  setMode(mode) { store.set("mode", mode); if (this.file) { this.wanted = mode; this.wake?.(); } else this.mode = mode; }

  startMode() { const mode = store.get("mode", "live"); return mode === "live" && !liveOk() ? "edit" : mode; }
  editMode() { return this.startMode() !== "read" ? this.startMode() : liveOk() ? "live" : "edit"; }

  async toggleMode(cx) { await this.changeMode(this.mode === "read" ? this.editMode() : "read", cx); }

  async changeMode(mode, cx) {
    if (!this.editor || mode === this.mode) return;
    if (this.liveText !== null) {
      await this.flushPage(cx);
      if (!this.editor || this.liveText === null) return;
      this.editor.set_value(this.liveText);
      this.untouched = this.dirty ? null : this.editor.value();
      this.liveText = null;
      this.page.file = null;
    }
    this.mode = mode;
    if (mode === "live") {
      this.liveText = this.dirty ? this.editor.value() : this.disk;
      this.showLive({});
      this.focusPage();
    } else if (mode === "edit") this.editor.focus();
    else { this.editor.blur(); this.handle.focus(); await this.loadMedia(cx); }
    cx.notify();
  }

  // ── Live editing ───────────────────────────────────────────────────────────

  // The note's text, wherever it is being edited.
  noteText() { return this.liveText ?? this.editor.value(); }

  tell(message) { if (this.page.ready) run("note.send", { message }); }

  // Hands the open note to the page (as soon as the page is there).
  showLive({ at = null }) {
    const p = this.page;
    p.file = this.file;
    p.id = `${p.key}-${++p.n}`; // never one that an older copy of this mod gave its page
    p.rev = 0;
    p.at = at;
    if (p.ready) this.sendNote();
  }

  sendNote() {
    const p = this.page, props = properties(this.liveText);
    const wide = this.settings?.readableLineLength === false || props.some(([k, v]) => /^cssclass(es)?$/.test(k) && v.includes("wide-page"));
    p.rev = 0;
    this.tell({ t: "open", id: p.id, title: noteName(this.file), text: this.liveText, wide, at: p.at });
    p.at = null;
  }

  focusPage() { this.page.focus = true; this.handle.focus(); }

  // The page's last typing, before the note is saved, left or read again.
  async flushPage(cx) {
    const p = this.page;
    if (this.liveText === null || !p.ready) return;
    const n = ++p.n;
    await Promise.race([new Promise(resolve => { p.flushes.set(n, resolve); this.tell({ t: "flush", n }); }), cx.sleep(500)]);
    p.flushes.delete(n);
  }

  fromPage(m, cx) {
    const p = this.page;
    if (m.t === "ready") {
      p.ready = true;
      p.setup = "";
      this.setUpPage();
      if (this.liveText !== null) this.sendNote();
      cx.notify();
      return;
    }
    if (m.t === "flushed") { p.flushes.get(m.n)?.(); return; }
    if (m.t === "press") { if (this.menu) { this.menu = null; cx.notify(); } return; }
    if (m.t === "focus") return;
    if (m.t === "key") { this.key({ keystroke: m.key }, cx); return; }
    if (this.liveText === null) return;
    if (m.t === "follow") { this.follow(m.url, cx, m.newTab); return; }
    if (m.t === "complete") { this.tell({ t: "complete", n: m.n, items: this.suggestions(m.q) }); return; }
    if (m.id !== p.id) return;
    if (m.t === "title") this.retitle(m.title, cx);
    else if (m.t === "change" || m.t === "stale") {
      p.rev = m.rev;
      this.liveText = m.text;
      // The disk's text came while this was typed: both are kept until one is chosen.
      if (m.t === "stale" && m.text !== this.disk) { this.conflict = { disk: this.disk }; this.dirty = true; cx.notify(); }
      else this.edited(cx);
    } else if (m.t === "ask") cx.spawn(async (cx) => this.answer(m, cx));
  }

  suggestions(q) {
    const v = this.vault, all = q.trim() ? this.matches(q.trim().toLowerCase()) : [...new Set([...this.back].reverse())];
    return all.filter(rel => rel !== this.file).slice(0, 30).map(rel => {
      const name = noteName(rel);
      return { name, folder: dirOf(rel), link: v.resolve({ target: name, heading: null }, this.file) === rel ? name : rel.replace(/\.md$/i, "") };
    });
  }

  // Which links have a note, and what embeds show.
  async answer(m, cx) {
    const v = this.vault, from = this.file, links = {}, found = {};
    for (const raw of m.links ?? []) links[raw] = Boolean(v.resolveRaw(raw, from).to);
    if (m.links?.length) this.tell({ t: "answers", id: m.id, links });
    for (const key of m.media ?? []) {
      const link = key.startsWith("md:") ? mdTarget(key.slice(3)) : v.resolveRaw(key, from).link;
      const to = link && v.resolve(link, from);
      let answer = { missing: true };
      if (to && isNote(to)) {
        const text = await readTextFile(v.abs(to)).catch(() => null);
        if (text !== null) answer = { text: link.heading ? section(text, link.heading) : text };
      } else if (to && IMAGE.test(to)) {
        const size = Number((await exec("/usr/bin/stat", ["-f", "%z", v.abs(to)]).catch(() => ({ stdout: "" }))).stdout);
        answer = size > 0 && size <= IMAGE_MAX ? { path: v.abs(to) } : {};
      } else if (to) answer = {};
      if (m.id !== this.page.id) return;
      found[key] = answer;
      this.tell({ t: "answers", id: m.id, media: { [key]: answer } });
    }
  }

  setUpPage() {
    const p = this.page, message = { t: "setup", words: {
      properties: tr("Properties"), missing: tr("“{name}” isn't in the vault"), empty: tr("Write something…") } };
    const key = JSON.stringify(message);
    if (key === p.setup) return;
    p.setup = key;
    this.tell(message);
  }

  // Keeps the page over the note's own place, and out of the way of what the app draws there.
  placePage(t, zoom, left) {
    const p = this.page, on = this.liveText !== null && !this.showSettings && !this.switcher && !this.ask && !this.drag;
    if (!p.open && !on) return;
    if (on && this.size && this.body) {
      const x = (RIBBON + (left ? (this.widths.left ?? 290) + EDGE : 0)) * zoom, bottom = STATUS * zoom;
      p.inset = { top: this.size.height - bottom - this.body.height, left: x, right: this.size.width - x - this.body.width, bottom, zoom };
      for (const k of Object.keys(p.inset)) p.inset[k] = Math.max(0, Math.round(p.inset[k] * 100) / 100);
    }
    if (!p.inset) return;
    // A page left from before this mod was reloaded knows nothing of this copy.
    if (!p.open) { p.open = true; run("note.close"); run("note.open", { ...p.inset }); }
    const placed = { ...p.inset, hidden: !on }, key = JSON.stringify(placed);
    if (key !== p.placed) { p.placed = key; run("note.place", placed); }
    if (!p.ready) return;
    this.setUpPage();
    if (p.version !== this.vault.version) { p.version = this.vault.version; if (on) this.tell({ t: "vault", id: p.id }); }
    if (on && p.focus) { p.focus = false; run("note.focus"); this.tell({ t: "focus", id: p.id }); }
  }

  // ── View ───────────────────────────────────────────────────────────────────

  render() {
    const t = theme();
    const font = settings();
    if (shared("vault.request") && this.loaded) this.wake?.();
    const root = v_flex().id("vault").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .on_size_change((size, cx) => { this.size = size; cx.notify(); })
      .on_mouse_down("back", (_e, cx) => this.go(this.back, this.forward, cx))
      .on_mouse_down("forward", (_e, cx) => this.go(this.forward, this.back, cx))
      .on_mouse_down("right", (e, cx) => this.openMenu(e, cx))
      .on_key_down((e, cx) => this.key(e, cx));
    if (!this.vault) return root.child(this.empty(t));
    // A narrow pane gives the note the room: first the right sidebar goes, then the left one.
    const width = this.size ? this.size.width / (font.zoom || 1) : 1200;
    const left = this.leftOpen && width > 560;
    this.placePage(t, font.zoom || 1, left);
    const right = this.side && width > 900 && !this.showSettings && Boolean(this.file);
    return root
      .on_window_mouse_move((e, cx) => this.dragged(e, cx))
      .on_mouse_up("left", (_e, cx) => this.dropEdge(cx))
      .child(h_flex().size_full().min_h(0)
        .child(this.ribbon(t))
        .when(left, el => el.child(this.left(t)).child(this.edge(t, "left")))
        .child(this.showSettings ? this.settingsPage(t) : this.middle(t, font))
        .when(right, el => el.child(this.edge(t, "right")).child(this.right(t))))
      .when(this.switcher, el => el.child(this.switcherBox(t)))
      .when(Boolean(this.menu), el => el.child(this.menuBox(t)))
      .when(Boolean(this.ask), el => el.child(this.askBox(t)));
  }

  // ── Sidebar widths ─────────────────────────────────────────────────────────

  edge(t, side) {
    const on = this.drag?.side === side;
    return div().id(`vault-edge-${side}`).w(EDGE).h_full().flex_none().cursor_col_resize().bg(on ? t.accent : t.background)
      .hover(s => s.bg(t.accent))
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        this.drag = { side, x: e.position.x, w: this.widths[side] ?? 290 };
        cx.notify();
      });
  }

  dragged(e, cx) {
    if (!this.drag) return;
    if (e.pressed_button !== "left") { this.dropEdge(cx); return; }
    const { side, x, w } = this.drag;
    const by = (e.position.x - x) / (settings().zoom || 1) * (side === "left" ? 1 : -1);
    const room = this.size ? this.size.width / (settings().zoom || 1) - RIBBON - 320 : SIDE[side][1];
    this.widths = { ...this.widths, [side]: Math.round(Math.max(SIDE[side][0], Math.min(SIDE[side][1], room, w + by))) };
    cx.notify();
  }

  dropEdge(cx) {
    if (!this.drag) return;
    this.drag = null;
    store.set("widths", this.widths);
    cx.notify();
  }

  key(e, cx) {
    const k = e.keystroke;
    if (k === "cmd-o") this.openSwitcher();
    else if (k === "cmd-e" && this.file) cx.spawn(async (cx) => this.toggleMode(cx));
    else if (k === "cmd-s") cx.spawn(async (cx) => this.flush(cx));
    else if (this.switcher && this.query && (k === "down" || k === "up")) {
      const n = this.results().length;
      this.at = n ? (this.at + (k === "down" ? 1 : n - 1)) % n : 0;
    } else if (this.ask?.kind === "folder" && (k === "down" || k === "up")) {
      const n = this.folderHits().length;
      this.ask.at = n ? (this.ask.at + (k === "down" ? 1 : n - 1)) % n : 0;
    } else if (this.ask?.kind === "sure" && k === "enter") this.answerAsk(cx);
    else if (k === "escape" && this.ask) this.closeAsk();
    else if (k === "escape" && this.menu) this.menu = null;
    else if (k === "escape" && this.switcher) this.closeSwitcher();
    else if (k === "escape" && this.showSettings) this.showSettings = false;
    else return;
    cx.stop_propagation?.();
    cx.notify();
  }

  empty(t) {
    return v_flex().flex_1().items_center().justify_center().gap(12).text_color(t.muted)
      .child(div().text_size(15).font_semibold().text_color(t.foreground).child(tr("No vault yet")))
      .child(div().child(tr("Pick the folder of an Obsidian vault (or any folder of notes).")))
      .child(this.button(t, "vault-pick", tr("Choose a folder…"), (cx) => cx.spawn(async (cx) => this.pickVault(cx)), true));
  }

  settingsPage(t) {
    const v = this.vault, f = this.fields, own = this.own;
    if (!f) return div().flex_1().p(16).text_color(t.dim).child(tr("Reading the vault…"));
    const heading = text => div().mt(22).mb(4).text_size(11.5).font_semibold().text_color(t.dim).child(text);
    const row = (label, about, control) => h_flex().py(9).gap(20).items_center().justify_between().border_b(1).border_color(t.border)
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().text_size(13).child(label))
        .when(Boolean(about), el => el.child(div().text_size(11.5).text_color(t.dim).child(about))))
      .when(Boolean(control), el => el.child(control));
    const choice = (id, now, options, pick) => h_flex().flex_none().p(2).gap(2).rounded(7).bg(t.surface).border_1().border_color(t.border)
      .children(options.map(([value, label]) => div().id(`${id}-${value || "default"}`).h(24).px(9).flex().items_center().rounded(5)
        .cursor_pointer().text_size(12).text_color(value === now ? t.foreground : t.muted)
        .when(value === now, el => el.bg(t.selected)).hover(s => s.text_color(t.foreground))
        .on_click((_e, cx) => { pick(value); cx.notify(); }).child(label)));
    const input = state => Input.new(state).w(220).h(28).px(9).rounded(7).border_1().border_color(t.border).bg(t.surface)
      .text_size(12.5).text_color(t.foreground);
    const others = this.known.filter(p => p !== v.root);
    const obsidian = tr("Same as Obsidian");
    return v_flex().flex_1().min_w(0).h_full().min_h(0)
      .child(h_flex().h(36).flex_none().px(16).items_center().justify_between().border_b(1).border_color(t.border)
        .child(div().font_semibold().child(tr("Vault settings")))
        .child(this.button(t, "vault-settings-done", tr("Done"), (cx) => { this.showSettings = false; cx.notify(); }, true)))
      .child(div().id("vault-settings").flex_1().min_h(0).overflow_y_scrollbar().px(28).pb(28).child(v_flex().w_full().max_w(680)
        .child(heading(tr("Vault")))
        .child(row(v.root.split("/").pop(), v.root,
          this.button(t, "vault-change", tr("Choose a folder…"), (cx) => cx.spawn(async (cx) => this.pickVault(cx)), true)))
        .children(others.map((path, i) => row(path.split("/").pop(), path,
          this.button(t, `vault-known-${i}`, tr("Open this vault"), (cx) => cx.spawn(async (cx) => this.switchVault(path, cx))))))
        .child(heading(tr("Sync between Macs")))
        .children(this.syncRows(t, row, choice, input))
        .child(heading(tr("View")))
        .child(row(tr("Notes open for"), null, choice("mode", this.startMode(), [...(liveOk() ? [["live", tr("Live editing")]] : []), ["edit", tr("Editing")], ["read", tr("Reading")]], m => this.setMode(m))))
        .child(row(tr("Links and outline"), tr("The panel at the right of a note, in a wide enough pane"),
          choice("side", this.side, [[true, tr("Show")], [false, tr("Hide")]], s => { this.side = s; store.set("side", s); })))
        .child(heading(tr("New notes")))
        .child(row(tr("Where new notes go"), null, choice("new", own.newIn ?? "",
          [["", obsidian], ["root", tr("Top of the vault")], ["current", tr("Beside the open note")], ["folder", tr("A folder")]],
          newIn => this.setOwn({ newIn }))))
        .when(own.newIn === "folder", el => el.child(row(tr("Folder for new notes"), null, input(f.newFolder))))
        .child(heading(tr("Daily notes")))
        .child(row(tr("Folder"), tr("Empty: the same as Obsidian"), input(f.dailyFolder)))
        .child(row(tr("Name format"), tr("YYYY, MM, DD and dddd (weekday)"), input(f.dailyFormat)))
        .child(row(tr("Template note"), tr("Its path in the vault"), input(f.dailyTemplate)))
        .child(row(tr("Today's note"), this.dailyPath(),
          this.button(t, "vault-settings-daily", tr("Open"), (cx) => cx.spawn(async (cx) => this.daily(cx)), true)))
        .child(div().mt(14).text_size(11.5).text_color(t.dim).child(tr("Kept in Herdr. Obsidian's own settings aren't changed.")))));
  }

  syncRows(t, row, choice, input) {
    const s = shared("vault.sync"), up = this.upload;
    const act = (id, label, args, solid = false) => this.button(t, id, label, (cx) => cx.spawn(async (cx) => this.sync(args, cx)), solid);
    const file = async (cx) => {
      const [path] = await pickFiles({ prompt: tr("The service account's key file (JSON)") }) ?? [];
      if (path) this.keyFile = path;
      cx.notify();
      return path;
    };
    // Its first set-up, or a vault synced through GitHub that moves to a bucket.
    const bucketRows = () => [
      row(tr("Bucket"), tr("A private Google Cloud Storage bucket. Notes are encrypted on this Mac before they are uploaded."), input(this.fields.bucket)),
      row(tr("Key file"), this.keyFile?.split("/").pop() ?? tr("The service account's key file (JSON)"),
        this.button(t, "sync-key-file", tr("Choose a file…"), (cx) => cx.spawn(async (cx) => file(cx)), true)),
      row(tr("Connect this vault"), this.connectError ?? tr("The first Mac shows a recovery key to keep. Another Mac asks for it."),
        this.syncing === "setup" ? div().flex_none().text_size(12).text_color(t.dim).child(tr("Syncing…"))
          : this.button(t, "sync-connect", tr("Connect and turn on sync"), (cx) => cx.spawn(async (cx) => {
            const again = shared("vault.sync")?.error === "no-git" ? shared("vault.sync").repo : null;
            const bucket = this.fields.bucket.value().trim() || (again?.startsWith("gcs:") ? again.slice(4) : "");
            this.connectError = !bucket ? tr("Type the bucket's name first") : !this.keyFile ? tr("Choose the key file first") : null;
            if (this.connectError) { cx.notify(); return; }
            await this.sync(["setup", "--vault", this.vault.root, "--bucket", bucket, "--key-file", this.keyFile, "--lang", language()], cx);
            if (shared("vault.sync")?.repo === `gcs:${bucket}` && !(again && shared("vault.sync").error)) { this.place = null; this.keyFile = null; this.connected = true; }
            // Kept here: the old place's next sync says "ok" again.
            else this.connectError = this.syncText({ ...shared("vault.sync"), configured: true, repo: `gcs:${bucket}` });
            cx.notify();
          }), true)),
    ];
    const places = now => row(tr("Where notes are kept"), null, choice("sync-place", now, [["gcs", "Google Cloud Storage"], ["github", "GitHub"]], p => { this.place = p; }));
    if (!s?.configured && (this.place ?? "gcs") === "gcs") {
      this.place = "gcs";
      return [places("gcs"), ...(up ? [row(tr("What is uploaded"), tr("{n} files, {mb} MB: every file, encrypted. Left out: files over 200 MB, .venv and other package folders.", { n: up.files, mb: Math.round(up.bytes / 1e6) }), null)] : []), ...bucketRows()];
    }
    if (!s?.configured) {
      const about = up ? tr("{n} files, {mb} MB. Left out: files over 95 MB, .venv and other package folders, .env and key files.", { n: up.files, mb: Math.round(up.bytes / 1e6) })
        : tr("Reading the vault…");
      return [
        places("github"),
        row(tr("Private GitHub repository"), tr("Made when it isn't there. On another Mac, give the same name to join."), input(this.fields.repo)),
        row(tr("Upload this vault"), s?.error ? this.syncText(s) : about,
          this.syncing === "setup" ? div().flex_none().text_size(12).text_color(t.dim).child(tr("Syncing…"))
            : this.button(t, "sync-start", tr("Upload and turn on sync"), (cx) => cx.spawn(async (cx) =>
              this.sync(["setup", "--vault", this.vault.root, "--repo", this.fields.repo.value().trim()], cx)), true)),
      ];
    }
    const other = s.vault && s.vault !== this.vault.root, gcs = s.repo.startsWith("gcs:");
    return [
      row(this.syncText(s), (gcs ? `Google Cloud Storage · ${s.repo.slice(4)}` : s.repo) + (other ? ` · ${s.vault}` : ""), h_flex().flex_none().gap(6)
        .when(s.error === "many-deleted", el => el.child(act("sync-delete", tr("Delete them on every Mac"), ["allow-delete"])))
        .child(act("sync-now", tr("Sync now"), ["run"], true))),
      row(tr("Automatic sync"), tr("While Herdr is open"), choice("sync-on", s.enabled, [[true, tr("On")], [false, tr("Off")]],
        on => this.syncSet(["set", "--enabled", on ? "1" : "0"]))),
      row(tr("How often"), null, choice("sync-minutes", s.minutes, [3, 10, 30].map(n => [n, tr("{n} min", { n })]),
        n => this.syncSet(["set", "--minutes", String(n)]))),
      ...(gcs && !other && (s.error === "no-git" || this.connectError) ? bucketRows() : []),
      ...(gcs ? [
        ...(this.connected ? [row(tr("The key file isn't needed any more"), tr("Its key is in the keychain now. Delete the downloaded JSON file."), null)] : []),
        row(tr("Recovery key"), s.saved === false ? tr("Not kept yet: without it another Mac can't join, and nobody can read the bucket if this Mac is lost") : tr("Another Mac needs it to join"),
          act("sync-recovery", tr("Show…"), ["recovery", "--lang", language()], s.saved === false)),
        row(tr("Key file"), tr("A new one for this Mac, when the old one is switched off"), this.button(t, "sync-rekey", tr("Replace…"), (cx) => cx.spawn(async (cx) => {
          const path = await file(cx);
          this.keyFile = null;
          if (path) await this.sync(["rekey", "--key-file", path, "--lang", language()], cx);
        }))),
      ] : !other && this.place !== "gcs" ? [
        row(tr("Move to Google Cloud Storage"), tr("Encrypted, in your own bucket. The GitHub repository stays as it is."),
          this.button(t, "sync-move", tr("Set up…"), (cx) => { this.place = "gcs"; cx.notify(); })),
      ] : !other ? bucketRows() : []),
      row(tr("Disconnect this Mac"), tr("Notes stay here and in the store; this Mac's keys are forgotten"),
        this.leaving ? h_flex().flex_none().gap(6)
          .child(this.button(t, "sync-leave-no", tr("Cancel"), (cx) => { this.leaving = false; cx.notify(); }))
          .child(this.button(t, "sync-leave-yes", tr("Disconnect"), (cx) => { this.leaving = false; cx.spawn(async (cx) => { await this.sync(["disconnect"], cx); await this.previewSync(cx); }); }, true))
          : this.button(t, "sync-leave", tr("Disconnect…"), (cx) => { this.leaving = true; cx.notify(); })),
      ...((s.held ?? []).length && !other && !gcs ? [v_flex().py(9).gap(3).border_b(1).border_color(t.border)
        .child(div().text_size(13).child(tr("{n} files stay on this Mac: they hold a token or password", { n: s.held.length })))
        .child(div().text_size(11.5).text_color(t.dim).child(tr("Take it out of the note and the note syncs.")))
        .children(s.held.slice(0, 40).map((rel, i) => div().id(`held-${i}`).truncate().text_size(12).text_color(t.muted).cursor_pointer()
          .hover(x => x.text_color(t.foreground)).on_click((_e, cx) => cx.spawn(async (cx) => this.openNote(rel, cx))).child(rel)))] : []),
      // Changed on two Macs at the same place: both are kept until one is chosen.
      ...(other ? [] : s.copies ?? []).map((rel, i) => row(noteName(rel), tr("Changed on two Macs. The one not kept goes to the Trash."), h_flex().flex_none().gap(4)
        .child(this.button(t, `copy-open-${i}`, tr("Open"), (cx) => cx.spawn(async (cx) => this.openNote(rel, cx))))
        .child(act(`copy-original-${i}`, tr("Keep the original"), ["resolve", "--file", rel, "--keep", "original"]))
        .child(act(`copy-copy-${i}`, tr("Use this copy"), ["resolve", "--file", rel, "--keep", "copy"])))),
    ];
  }

  // From a choice, whose handler has no context to wait in.
  syncSet(args) { this.asked = args; this.wake?.(); }

  button(t, id, label, onClick, solid = false) {
    return div().id(id).px(10).h(26).flex().items_center().rounded(6).cursor_pointer().text_size(12)
      .when(solid, el => el.bg(t.solid).text_color(t.solid_foreground))
      .when(!solid, el => el.text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(label);
  }

  icon(t, id, glyph, about, onClick, on = false) {
    return div().id(id).w(26).h(26).flex().flex_none().items_center().justify_center().rounded(6).cursor_pointer()
      .text_size(13).text_color(on ? t.foreground : t.dim).tooltip(about)
      .hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); cx.notify(); })
      .child(glyph);
  }

  tool(t, id, name, about, onClick, on = false) {
    const path = ["search", "sidebar", "settings", "square-pen", "files", "plus", "x", "chevron-right", "chevron-down", "folder"].includes(name)
      ? `mods/workspace-chrome/${name}.svg` : `mods/vault/${name}.svg`;
    return this.icon(t, id, svg(path).size(16).flex_none(), about, onClick, on);
  }

  toggleLeft() { this.leftOpen = !this.leftOpen; store.set("leftOpen", this.leftOpen); }
  toggleRight() { this.side = !this.side; store.set("side", this.side); }

  ribbon(t) {
    return v_flex().w(RIBBON).h_full().flex_none().items_center().py(6).gap(6).bg(t.chrome).border_r(1).border_color(t.border)
      .child(this.tool(t, "ribbon-left", "sidebar", this.leftOpen ? tr("Hide the left sidebar") : tr("Show the left sidebar"), () => this.toggleLeft()))
      .child(this.tool(t, "ribbon-find", "search", tr("Find or create a note (⌘O)"), () => this.openSwitcher()))
      .child(this.tool(t, "ribbon-daily", "calendar", tr("Today's note"), (cx) => cx.spawn(async (cx) => this.daily(cx))))
      .child(this.tool(t, "ribbon-obsidian", "gem", tr("Open in Obsidian"), () => this.openInObsidian()))
      .child(div().flex_1())
      .child(this.tool(t, "ribbon-settings", "settings", tr("Vault settings"),
        (cx) => { if (this.showSettings) this.showSettings = false; else this.openSettings(cx); }, this.showSettings));
  }

  openInObsidian() {
    const url = this.file ? this.obsidianUrl(this.file) : "obsidian://open";
    exec("open", [url]).catch(() => {});
  }

  left(t) {
    const v = this.vault, files = this.leftTab === "files", marks = this.leftTab === "marks";
    const pickTab = tab => () => { this.leftTab = tab; if (tab === "search") this.find.focus(); };
    const tabs = h_flex().h(BAR).flex_none().px(8).gap(4).items_center().border_b(1).border_color(t.border)
      .child(this.tool(t, "left-files", "folder", tr("Files"), pickTab("files"), files))
      .child(this.tool(t, "left-search", "search", tr("Search"), pickTab("search"), this.leftTab === "search"))
      .child(this.tool(t, "left-marks", "bookmark", tr("Bookmarks"), (cx) => {
        pickTab("marks")();
        cx.spawn(async (cx) => { this.marks = await bookmarks(v); cx.notify(); });
      }, marks));
    const body = !v.ready
      ? div().flex_1().p(12).text_size(12).text_color(t.dim).child(`${tr("Reading the vault…")} ${v.stage ?? ""}`)
      : v.error ? div().flex_1().p(12).text_size(12).text_color(t.blocked).child(v.error)
      : files ? this.treeList(t) : marks ? this.markList(t) : this.searchList(t);
    const tools = h_flex().h(34).flex_none().items_center().justify_center().gap(4)
      .child(this.tool(t, "files-new", "square-pen", tr("New note"), () => this.openSwitcher()))
      .child(this.tool(t, "files-sort", "sort", `${tr("Order")}: ${tr(SORTS[this.sortOf("")])}`, () => {
        this.menu = { rel: "", x: RIBBON + 40, y: BAR + 34, sub: "sort", alone: true };
      }))
      .child(this.tool(t, "files-collapse", "collapse", tr("Collapse all"), () => { this.expanded.clear(); store.set("expanded", []); }));
    return v_flex().w(this.widths.left ?? 290).flex_none().h_full().min_h(0).bg(t.chrome)
      .child(tabs)
      .when(files, el => el.child(tools))
      .child(body)
      .child(h_flex().id("vault-name").h(BAR).flex_none().px(12).gap(8).items_center().border_t(1).border_color(t.border)
        .cursor_pointer().hover(s => s.bg(t.hover)).tooltip(tr("Open another vault")).on_click((_e, cx) => { this.openSettings(cx); cx.notify(); })
        .child(svg("mods/vault/switch.svg").size(14).flex_none().text_color(t.dim))
        .child(div().flex_1().min_w(0).truncate().text_size(13).font_medium().child(v.root.split("/").pop()))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(v.ready ? tr("{n} notes", { n: v.notes().length }) : "")));
  }

  searchList(t) {
    const found = this.found;
    return v_flex().flex_1().min_h(0)
      .child(div().flex_none().p(8).child(Input.new(this.find).w_full().h(30).px(9).rounded(6).border_1().border_color(t.border).bg(t.surface)
        .text_size(13).text_color(t.foreground)))
      .when(Boolean(found), el => el.child(div().flex_none().px(12).pb(4).text_size(11.5).text_color(t.dim)
        .child(found.length ? tr("{n} notes", { n: found.length >= 100 ? "100+" : found.length }) : tr("No matches"))))
      .child(v_flex().id("vault-found").flex_1().min_h(0).overflow_y_scrollbar().px(8).pb(8).gap(6).children((found ?? []).map(({ rel, lines }) =>
        v_flex().flex_none()
          .child(div().id(`found-${rel}`).px(6).py(3).rounded(4).truncate().text_size(13).cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx) => cx.spawn(async (cx) => this.openNote(rel, cx))).child(noteName(rel)))
          .children(lines.map(l => div().id(`found-${rel}-${l.n}`).ml(8).mt(2).px(8).py(4).rounded(4).bg(t.surface).cursor_pointer().text_size(12)
            .text_color(t.muted).max_h(54).overflow_hidden().hover(s => s.text_color(t.foreground))
            .on_click((_e, cx) => cx.spawn(async (cx) => this.openNote(rel, cx, { line: l.n }))).child(l.text))))));
  }

  markList(t) {
    const v = this.vault;
    return v_flex().id("vault-marks").flex_1().min_h(0).overflow_y_scrollbar().py(6)
      .when(!this.marks.length, el => el.child(div().p(12).text_size(12).text_color(t.dim).child(tr("No bookmarks. Right-click a file or folder to add one."))))
      .children(this.marks.map(({ type, path, title }, i) => {
        const gone = !v.files.has(path) && !v.dirs.has(path);
        return h_flex().id(`mark-${i}`).h(TREE_ROW).flex_none().mx(8).px(6).gap(6).items_center().rounded(4).cursor_pointer().hover(s => s.bg(t.hover))
          .text_size(13).text_color(gone ? t.dim : t.muted).tooltip(path)
          .on_mouse_down("right", () => { if (!gone) this.pressed = path; })
          .on_click((_e, cx) => {
            if (gone) return;
            if (type === "file") { cx.spawn(async (cx) => this.openNote(path, cx)); return; }
            this.leftTab = "files";
            this.reveal(`${path}/x`);
            cx.notify();
          })
          .child(svg(type === "folder" ? "mods/workspace-chrome/folder.svg" : "mods/vault/bookmark.svg").size(13).flex_none().text_color(t.dim))
          .child(div().flex_1().min_w(0).truncate().child(title || (isNote(path) ? noteName(path) : path.split("/").pop())));
      }));
  }

  // ── The files' right-click menu ────────────────────────────────────────────

  // Obsidian's, for a folder, a file or (rel "") the vault itself. null: a line between.
  menuItems(rel) {
    const v = this.vault, dir = rel === "" || v.dirs.has(rel), note = !dir && isNote(rel);
    const copy = text => (cx) => { cx.write_to_clipboard(text); };
    const open = args => { exec("/usr/bin/open", args).catch(() => {}); };
    if (this.menu.sub === "sort") {
      const own = this.sorts[rel], now = this.sortOf(rel);
      const choice = (sort, label, on) => ({ label: `${on ? "✓" : "\u2003"} ${label}`, act: (cx) => this.setSort(rel, sort, cx) });
      return [
        ...(this.menu.alone ? [] : [{ label: `‹ ${tr("Order")}`, stay: true, act: () => { this.menu = { ...this.menu, sub: false }; } }, null]),
        ...(rel ? [choice(null, tr("As the folder around it"), !own), null] : []),
        ...Object.entries(SORTS).map(([sort, label]) => choice(sort, tr(label), rel ? own === sort : now === sort)),
      ];
    }
    if (this.menu.sub) return [
      { label: `‹ ${tr("Copy path")}`, stay: true, act: () => { this.menu = { ...this.menu, sub: false }; } }, null,
      { label: tr("From the vault"), act: copy(rel) },
      { label: tr("From the Mac's top folder"), act: copy(v.abs(rel)) },
      { label: tr("As an Obsidian link"), act: copy(this.obsidianUrl(rel)) },
    ];
    const into = [
      { label: tr("New note"), act: () => this.askName("note", rel) },
      { label: tr("New folder"), act: () => this.askName("mkdir", rel) },
      { label: tr("New canvas"), act: () => this.askName("canvas", rel) },
      { label: tr("New base"), act: () => this.askName("base", rel) },
    ];
    const marked = this.marks.some(m => m.path === rel);
    const reveal = { label: tr("Show in Finder"), act: () => open(rel ? ["-R", v.abs(rel)] : [v.root]) };
    const sort = { label: tr("Order"), more: true, stay: true, act: () => { this.menu = { ...this.menu, sub: "sort" }; } };
    if (rel === "") return [...into, null, sort, null, reveal];
    return [
      ...(dir ? into : note ? [{ label: tr("Open in a new tab"), act: (cx) => cx.spawn(async (cx) => this.openNote(rel, cx, { newTab: true })) }] : []),
      ...(dir || note ? [null] : []),
      { label: tr("Duplicate"), act: (cx) => this.change(cx, async () => { const to = await duplicate(v, rel, dir); this.reveal(to); }) },
      { label: dir ? tr("Move folder…") : tr("Move file…"), act: () => this.askFolder(rel, dir) },
      ...(dir ? [{ label: tr("Search in folder"), act: (cx) => {
        this.leftTab = "search";
        this.find.set_value(`path:"${rel}" `);
        this.find.focus();
        this.searchText(cx);
      } }, sort] : []),
      { label: marked ? tr("Remove the bookmark") : tr("Bookmark"), act: (cx) => this.change(cx, async () => { await toggleBookmark(v, rel, dir); this.marks = await bookmarks(v); }) },
      null,
      { label: tr("Copy path"), more: true, stay: true, act: () => { this.menu = { ...this.menu, sub: true }; } },
      null,
      ...(dir ? [] : note ? [{ label: tr("Open in Obsidian"), act: () => open([this.obsidianUrl(rel)]) }] : [{ label: tr("Open in its app"), act: () => open([v.abs(rel)]) }]),
      reveal,
      null,
      { label: tr("Rename…"), act: () => this.askName("rename", rel) },
      { label: tr("Delete"), danger: true, act: (cx) => this.askDelete(rel, dir, cx) },
    ];
  }

  obsidianUrl(rel) { return `obsidian://open?path=${encodeURIComponent(this.vault.abs(rel))}`; }

  openMenu(e, cx) {
    const rel = this.pressed;
    this.pressed = null;
    if (rel === null || !this.vault?.ready || this.ask) return;
    const zoom = settings().zoom || 1;
    this.menu = { rel, x: (e.local_position?.x ?? 0) / zoom, y: (e.local_position?.y ?? 0) / zoom, sub: false };
    this.handle.focus();
    cx.notify();
  }

  menuBox(t) {
    const { x, y } = this.menu, items = this.menuItems(this.menu.rel), zoom = settings().zoom || 1;
    const width = 204, height = items.reduce((h, i) => h + (i ? 27 : 9), 12);
    // Kept over the sidebar: a note edited live is drawn above everything here.
    const left = Math.max(4, Math.min(x, RIBBON + (this.widths.left ?? 290) - width - 4));
    const top = Math.max(4, Math.min(y, (this.size?.height ?? 800) / zoom - height - 6));
    const shut = (_e, cx) => { cx.stop_propagation(); this.menu = null; cx.notify(); };
    return div().id("vault-menu-back").absolute().inset_0().on_mouse_down("left", shut).on_mouse_down("right", shut)
      .child(v_flex().id("vault-menu").absolute().left(left).top(top).w(width).p(5).rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_lg()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .children(items.map((item, i) => !item ? div().h(1).flex_none().mx(6).my(4).bg(t.border)
          : h_flex().id(`vault-menu-${this.menu.sub ? "sub-" : ""}${i}`).h(27).flex_none().px(9).items_center().rounded(5).cursor_pointer()
            .text_size(13).text_color(item.danger ? t.blocked : t.foreground).hover(s => s.bg(t.selected))
            .on_click((_e, cx) => {
              cx.stop_propagation();
              if (!item.stay) this.menu = null;
              item.act(cx);
              cx.notify();
            })
            .child(div().flex_1().min_w(0).truncate().child(item.label))
            .when(Boolean(item.more), el => el.child(svg("mods/workspace-chrome/chevron-right.svg").size(12).flex_none().text_color(t.dim))))));
  }

  // Runs one change to the files, with the open note saved first.
  change(cx, work) {
    cx.spawn(async (cx) => {
      if (this.changing) { this.tellTitle(); return; }
      this.changing = true;
      try {
        await this.flush(cx);
        if (!this.blocked(cx)) await work(cx);
      } catch (e) {
        const text = e?.exists ? tr("That name is already there") : String(e?.message ?? e);
        if (this.ask) this.ask.error = text; else this.message = text;
      } finally {
        this.changing = false;
        this.tellTitle();
      }
      cx.notify();
    });
  }

  askName(what, rel) {
    const base = rel.split("/").pop(), dot = base.lastIndexOf("."), dir = what !== "rename" || this.vault.dirs.has(rel);
    const ext = what === "rename" ? (dir || dot <= 0 ? "" : base.slice(dot)) : { note: ".md", canvas: ".canvas", base: ".base" }[what] ?? "";
    const value = what === "rename" ? base.slice(0, base.length - ext.length) : tr("Untitled");
    const title = { note: tr("New note"), mkdir: tr("New folder"), canvas: tr("New canvas"), base: tr("New base"), rename: tr("Rename…") }[what];
    this.startAsk({ kind: "name", what, rel, ext, title, where: what === "rename" ? dirOf(rel) : rel }, value);
  }

  askFolder(rel, dir) { this.startAsk({ kind: "folder", rel, dir, title: tr("Move “{name}” to…", { name: isNote(rel) ? noteName(rel) : rel.split("/").pop() }) }, ""); }

  // As Obsidian is set: straight to the Trash, or asked first. A folder with something in it is
  // always asked about.
  askDelete(rel, dir, cx) {
    const n = dir ? [...this.vault.files].filter(f => f.startsWith(rel + "/")).length : 0;
    this.startAsk({ kind: "sure", rel, dir, n, title: tr("Move “{name}” to the Trash?", { name: isNote(rel) ? noteName(rel) : rel.split("/").pop() }) }, "");
    if (!n && this.settings?.promptDelete === false) this.answerAsk(cx);
  }

  startAsk(ask, value) {
    this.ask = { at: 0, error: null, ...ask };
    if (ask.kind === "sure") { this.handle.focus(); return; }
    this.answerInput.set_value(value);
    this.answerInput.set_selected_range({ start: 0, end: value.length });
    this.answerInput.focus();
  }

  closeAsk() { this.ask = null; if (this.liveText !== null) this.focusPage(); else this.handle.focus(); }

  // The folders something can be moved to: not into itself, nor where it is.
  folderHits() {
    const { rel, dir } = this.ask, q = this.answerInput.value().trim().toLowerCase();
    return ["", ...[...this.vault.dirs].sort(collator.compare)].filter(d => d !== dirOf(rel) && !(dir && (d === rel || d.startsWith(rel + "/"))) && (d || "/").toLowerCase().includes(q)).slice(0, 200);
  }

  answerAsk(cx) {
    const ask = this.ask, v = this.vault;
    if (!ask) return;
    if (ask.kind === "sure") {
      this.change(cx, async (cx) => {
        const inside = f => f === ask.rel || Boolean(f?.startsWith(ask.rel + "/"));
        await trash(v, ask.rel);
        this.ask = null;
        // Its tabs go with it; nothing is left to save there.
        const open = inside(this.file), at = this.tabs[this.tabAt];
        if (open) this.clearNote();
        this.tabs = this.tabs.filter(f => !inside(f));
        if (!this.tabs.length) this.tabs = [null];
        this.tabAt = open ? Math.min(this.tabAt, this.tabs.length - 1) : Math.max(0, this.tabs.indexOf(at));
        this.back = this.back.filter(f => !inside(f));
        this.forward = this.forward.filter(f => !inside(f));
        this.saveTabs();
        if (open) await this.showTab(this.tabAt, cx); else await this.loadRefs(cx);
      });
      return;
    }
    if (ask.kind === "folder") {
      const to = this.folderHits()[ask.at];
      if (to !== undefined) this.moveTo(ask.rel, `${to ? to + "/" : ""}${ask.rel.split("/").pop()}`, cx);
      return;
    }
    const name = cleanName(this.answerInput.value());
    if (!name) { ask.error = tr("A name can't be empty, start with a dot, or have \\ / : # ^ [ ] | in it"); cx.notify(); return; }
    const rel = `${ask.where ? ask.where + "/" : ""}${name}${ask.ext}`;
    if (ask.what === "rename") { this.moveTo(ask.rel, rel, cx); return; }
    this.change(cx, async (cx) => {
      if (await freeName(v, ask.where, name, ask.ext) !== rel) {
        // The name offered may be taken; one that was typed isn't changed behind the person's back.
        if (name !== tr("Untitled")) throw Object.assign(new Error("exists"), { exists: true });
      }
      const free = await freeName(v, ask.where, name, ask.ext);
      if (ask.what === "mkdir") await makeFolder(v, free);
      else if (ask.what !== "note") {
        const text = ask.what === "canvas" ? "{}" : "views:\n  - type: table\n    name: Table\n";
        await writeTextFile(v.abs(free), text, null);
        await v.update([v.abs(free)], async () => text);
      }
      this.ask = null;
      this.reveal(ask.what === "mkdir" ? `${free}/x` : free);
      if (ask.what === "note") await this.create(free, "", cx);
      // Only Obsidian draws these.
      else if (ask.what !== "mkdir") await exec("/usr/bin/open", [this.obsidianUrl(free)]).catch(() => {});
    });
  }

  moveTo(from, to, cx) {
    this.change(cx, async (cx) => {
      // Saving waits: typed meanwhile, it would go to the old name.
      const moving = move(this.vault, from, to), now = f => f && movedTo(f, from, to);
      this.moving = moving.then(() => {}, () => {});
      let done;
      try { done = await moving; } finally { this.moving = null; }
      const { notes, failed } = done;
      this.ask = null;
      // The open note goes on under its new name, with its cursor and what is being typed.
      if (this.file && now(this.file) !== this.file) {
        this.file = now(this.file);
        if (this.page.file) this.page.file = this.file;
        store.set(`last:${this.vault.root}`, this.file);
        this.message = null;
      }
      this.tabs = this.tabs.map(now);
      this.back = this.back.map(now);
      this.forward = this.forward.map(now);
      this.expanded = new Set([...this.expanded].map(now));
      this.sorts = Object.fromEntries(Object.entries(this.sorts).map(([d, sort]) => [now(d) || "", sort]));
      store.set("expanded", [...this.expanded]);
      this.saveTabs();
      this.reveal(to);
      this.marks = await bookmarks(this.vault);
      if (this.file) {
        // Its own links may have been changed with it.
        await this.fromDisk(cx);
        await this.save(cx);
        await this.loadMedia(cx);
        await this.loadRefs(cx);
      }
      if (failed.length) this.message = tr("Links in these notes couldn't be updated: {names}", { names: failed.slice(0, 5).join(", ") });
      else if (notes) this.notice(tr("Updated the links in {n} notes", { n: notes }), cx);
    });
  }

  // The open note's title was typed over: that is its file's name.
  retitle(title, cx) {
    const from = this.file, name = cleanName(title);
    this.message = null;
    if (!name) {
      this.message = tr("A name can't be empty, start with a dot, or have \\ / : # ^ [ ] | in it");
      this.tellTitle();
    } else this.moveTo(from, `${dirOf(from) ? dirOf(from) + "/" : ""}${name}${from.slice(from.lastIndexOf("."))}`, cx);
    cx.notify();
  }

  tellTitle() { if (this.file && this.liveText !== null) this.tell({ t: "title", id: this.page.id, title: noteName(this.file) }); }

  notice(text, cx) {
    this.said = text;
    cx.spawn(async (cx) => { await cx.sleep(5000); if (this.said === text) { this.said = null; cx.notify(); } });
  }

  askBox(t) {
    const ask = this.ask, hits = ask.kind === "folder" ? this.folderHits() : [];
    const row = (label, on, i) => div().id(`ask-dir-${i}`).flex_none().mx(6).px(10).py(5).rounded(6).truncate().cursor_pointer().text_size(13)
      .when(on, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).on_click((_e, cx) => { ask.at = i; this.answerAsk(cx); }).child(label);
    const shut = (_e, cx) => { cx.stop_propagation(); this.closeAsk(); cx.notify(); };
    return div().id("vault-ask-back").absolute().inset_0().bg("#00000066").flex().justify_center().items_start().pt(90)
      .on_mouse_down("left", shut).on_mouse_down("right", (_e, cx) => cx.stop_propagation())
      .child(v_flex().id("vault-ask").w(440).max_h(420).min_h(0).rounded(10).overflow_hidden().bg(t.popover).border_1().border_color(t.border)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(div().flex_none().px(14).pt(12).pb(8).text_size(13.5).font_medium().child(ask.title))
        .when(ask.kind === "sure", el => el.child(div().flex_none().px(14).pb(8).text_size(12.5).text_color(t.muted)
          .child(ask.dir ? tr("The folder and the {n} files in it can be put back from the Mac's Trash.", { n: ask.n }) : tr("It can be put back from the Mac's Trash."))))
        .when(ask.kind !== "sure", el => el.child(div().flex_none().px(14).pb(8)
          .child(Input.new(this.answerInput).w_full().h(32).px(9).rounded(6).border_1().border_color(t.border).bg(t.surface).text_size(14).text_color(t.foreground))))
        .when(Boolean(ask.error), el => el.child(div().flex_none().px(14).pb(8).text_size(12).text_color(t.blocked).child(ask.error)))
        .when(ask.kind === "folder", el => el.child(v_flex().id("ask-dirs").flex_1().min_h(0).overflow_y_scrollbar().pb(6)
          .children(hits.map((d, i) => row(d || tr("Top of the vault"), i === ask.at, i)))
          .when(!hits.length, el => el.child(div().px(16).py(6).text_size(12).text_color(t.dim).child(tr("No matches"))))))
        .when(ask.kind !== "folder", el => el.child(h_flex().flex_none().px(14).pb(12).gap(8).justify_end()
          .child(this.button(t, "ask-cancel", tr("Cancel"), (cx) => { this.closeAsk(); cx.notify(); }))
          .child(this.button(t, "ask-ok", ask.kind === "sure" ? tr("Move to Trash") : ask.what === "rename" ? tr("Rename") : tr("Create"), (cx) => this.answerAsk(cx), true)))));
  }

  // ⌘O: Obsidian's quick switcher.
  switcherBox(t) {
    const hits = this.results();
    return div().id("vault-switcher-back").absolute().inset_0().bg("#00000066").flex().justify_center().items_start().pt(70)
      .on_mouse_down("left", (_e, cx) => { this.closeSwitcher(); cx.notify(); })
      .child(v_flex().id("vault-switcher").w(560).max_h(440).min_h(0).rounded(10).overflow_hidden().bg(t.popover).border_1().border_color(t.border)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(div().flex_none().p(8).border_b(1).border_color(t.border)
          .child(Input.new(this.search).w_full().h(34).px(8).text_size(15).text_color(t.foreground)))
        .when(Boolean(this.query.trim()), el => el.child(this.hitList(t, hits)))
        .child(div().flex_none().px(14).py(8).text_size(11).text_color(t.dim).child(tr("↑↓ to move · ↵ to open or create · esc to close"))));
  }

  hitList(t, hits) {
    const q = this.query.trim();
    const rows = hits.map((rel, i) => v_flex().id(`hit-${rel}`).flex_none().mx(6).px(10).py(6).rounded(6)
      .cursor_pointer().when(i === this.at, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
      .on_click((_e, cx) => { this.closeSwitcher(); cx.spawn(async (cx) => this.openNote(rel, cx)); })
      .child(div().truncate().text_size(13.5).child(noteName(rel)))
      .when(Boolean(dirOf(rel)), el => el.child(div().truncate().text_size(11).text_color(t.dim).child(dirOf(rel)))));
    return v_flex().id("vault-hits").flex_1().min_h(0).overflow_y_scrollbar().py(6)
      .children(rows)
      .when(!hits.some(rel => noteName(rel).toLowerCase() === q.toLowerCase()), el => el.child(
        div().id("hit-new").flex_none().mx(6).px(10).py(8).rounded(6).cursor_pointer().text_size(13).text_color(t.accent)
          .when(!hits.length, el => el.bg(t.selected))
          .hover(s => s.bg(t.hover))
          .on_click((_e, cx) => { this.at = hits.length; this.pick(cx); })
          .child(tr("↵ New note “{name}”", { name: q }))));
  }

  treeList(t) {
    const rows = this.rows();
    const v = this.vault;
    // A virtual list draws nothing without a definite height: the pane's, less the bars above and
    // below it (sizes come in window px).
    const height = Math.max(TREE_ROW, (this.size?.height ?? 600) / (settings().zoom || 1) - BAR - 34 - BAR);
    return v_flex().id("vault-files").relative().h(height).flex_none()
      // After the row's own handler: below the last row it is the vault itself.
      .on_mouse_down("right", (e) => { if (this.pressed === null && (e.local_position?.y ?? 0) / (settings().zoom || 1) > rows.length * TREE_ROW) this.pressed = ""; })
      .child(v_virtual_list("vault-tree", rows.length, TREE_ROW, i => rows[i].rel, (range) => {
      const out = [];
      for (let i = range.start; i < range.end; i++) {
        const r = rows[i], open = r.dir && this.expanded.has(r.rel), note = !r.dir && isNote(r.rel);
        const base = r.rel.split("/").pop(), dot = base.lastIndexOf(".");
        const label = r.dir ? base : note ? noteName(r.rel) : dot > 0 ? base.slice(0, dot) : base;
        const on = r.rel === this.file;
        out.push(h_flex().id(`tree-${r.rel}`).h(TREE_ROW).mx(8).px(4).items_center().rounded(4)
          .when(this.menu?.rel === r.rel, el => el.border_1().border_color(t.accent))
          .cursor_pointer().when(on, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
          .text_size(13).text_color(on ? t.foreground : t.muted)
          // One guide line per folder above.
          .children(Array.from({ length: r.depth }, () => div().w(17).h_full().flex_none().pl(8).child(div().w(1).h_full().bg(t.border))))
          .child(h_flex().w(18).flex_none().justify_center().when(r.dir, el => el
            .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(12).text_color(t.dim))))
          // A title drawn as a rule ("(토) -----") is one long word: an ellipsis would take all of it.
          .child(div().flex_1().min_w(0).when(/[-=_─]{12,}/.test(label), el => el.overflow_hidden().whitespace_nowrap())
            .when(!/[-=_─]{12,}/.test(label), el => el.truncate()).child(label))
          .when(!r.dir && !note && dot > 0, el => el.child(div().flex_none().ml(6).text_size(9.5).text_color(t.dim).child(base.slice(dot + 1).toUpperCase()))));
      }
      return out;
    }).size_full().on_item_click((key, cx) => {
      // Rows in a virtual list can't have handlers of their own: the list names the one clicked.
      const r = rows.find(row => row.rel === key);
      if (!r) return;
      if (r.dir) {
        if (this.expanded.has(r.rel)) this.expanded.delete(r.rel); else this.expanded.add(r.rel);
        store.set("expanded", [...this.expanded]);
        cx.notify();
      } else cx.spawn(async (cx) => this.openNote(r.rel, cx));
    }).on_item_secondary_click((key) => { this.pressed = key; }))
      .child(Scrollbar.vertical("vault-tree").absolute().inset_0())
      .when(!rows.length, el => el.child(div().absolute().top(0).p(12).text_size(12).text_color(t.dim).child(tr("No notes"))));
  }

  // ── The note ───────────────────────────────────────────────────────────────

  tabBar(t) {
    return h_flex().h(BAR).flex_none().pl(6).pr(8).gap(2).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .child(h_flex().flex_1().min_w(0).h_full().gap(2).items_center().children(this.tabs.map((rel, i) => {
        const on = i === this.tabAt;
        return h_flex().id(`note-tab-${i}`).h(28).min_w(0).max_w(220).flex_1().px(10).gap(6).items_center().rounded(6).cursor_pointer()
          .text_size(12.5).text_color(on ? t.foreground : t.dim).when(on, el => el.bg(t.background)).hover(s => s.bg(t.hover))
          .tooltip(rel ? noteName(rel) : tr("New tab"))
          .on_click((_e, cx) => { if (!on || !this.file) cx.spawn(async (cx) => this.showTab(i, cx)); })
          .child(div().flex_1().min_w(0).truncate().child(rel ? noteName(rel) : tr("New tab")))
          .when(this.tabs.length > 1 || Boolean(rel), el => el.child(div().id(`note-tab-x-${i}`).size(18).flex_none().flex().items_center().justify_center()
            .rounded(4).text_color(t.dim).hover(s => s.bg(t.selected).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); cx.spawn(async (cx) => this.closeTab(i, cx)); })
            .child(svg("mods/workspace-chrome/x.svg").size(12))));
      })).child(this.tool(t, "note-tab-new", "plus", tr("New tab"), (cx) => cx.spawn(async (cx) => this.newTab(cx)))))
      .child(this.icon(t, "vault-side", svg("mods/workspace-chrome/panel-right.svg").size(16).flex_none(),
        this.side ? tr("Hide the right sidebar") : tr("Show the right sidebar"), () => this.toggleRight(), this.side));
  }

  // The open note's blocks, parsed again only when it or the vault changed.
  reading() {
    const text = this.noteText(), v = this.vault, c = this.read;
    if (c && c.text === text && c.version === v.version && c.file === this.file) return c;
    return this.read = { text, version: v.version, file: this.file, props: properties(text),
      list: blocks(text, link => Boolean(v.resolve(link, this.file))) };
  }

  markdown(id, text, size = 15) {
    return TextView.markdown(id, text).selectable(true).raw_html(true).text_size(size).line_height(`${Math.round(size * 1.6)}px`)
      .on_link_click((url, cx) => this.follow(url, cx));
  }

  block(t, b, id, from, depth) {
    const v = this.vault;
    if (b.kind === "md") return this.markdown(id, b.text);
    if (b.kind === "heading") {
      // Its own size and weight; what would start a list or a quote is only text here.
      const text = b.text.replace(/^(\d+)([.)])/, "$1\\$2").replace(/^([-+>#])/, "\\$1");
      return div().pt(b.level < 3 ? 14 : 8).font_semibold().child(this.markdown(id, text, HEADING[b.level - 1]));
    }
    if (b.kind === "callout") {
      const color = t[CALLOUTS.find(([, types]) => types.includes(b.type))?.[0] ?? (/^(quote|cite)$/.test(b.type) ? "dim" : "ansi4")] ?? t.accent;
      const shut = b.fold && (this.folded.get(id) ?? b.fold === "-");
      const inner = shut || !b.body.trim() ? [] : blocks(b.body, link => Boolean(v.resolve(link, from)));
      const title = b.title || b.type[0].toUpperCase() + b.type.slice(1);
      return v_flex().w_full().rounded(6).px(14).py(10).gap(6).bg(color + "1c")
        .child(h_flex().id(`${id}-title`).gap(8).items_center().text_color(color).font_semibold()
          .when(Boolean(b.fold), el => el.cursor_pointer().on_click((_e, cx) => { this.folded.set(id, !shut); cx.notify(); }))
          .child(div().min_w(0).child(this.markdown(`${id}-t`, inlineMarkdown(title, () => true))))
          .when(Boolean(b.fold), el => el.child(svg(`mods/workspace-chrome/chevron-${shut ? "right" : "down"}.svg`).size(13).flex_none())))
        .children(inner.map((x, i) => this.block(t, x, `${id}-${i}`, from, depth)));
    }
    // An embed: the picture, the note, or a link to anything else.
    const to = v.resolve(b.link, from), media = to && this.media.get(to);
    if (to && media && IMAGE.test(to)) {
      // ![[picture.png|300]] sets its width.
      const w = Number(/^\d+/.exec(b.link.alias ?? "")?.[0]);
      return h_flex().w_full().child(image(media).max_w_full().when(w > 0, el => el.w(w)));
    }
    const name = b.link.target + (b.link.heading ? ` > ${b.link.heading}` : "");
    const open = (cx) => cx.spawn(async (cx) => to ? this.openNote(to, cx, { heading: b.link.heading }) : null);
    if (to && media && isNote(to) && depth < 2) {
      const text = b.link.heading ? section(media, b.link.heading) : media;
      return v_flex().w_full().pl(16).border_l(2).border_color(t.accent).gap(8)
        .child(div().id(`${id}-open`).text_size(13).font_semibold().text_color(t.muted).cursor_pointer().hover(s => s.text_color(t.foreground))
          .on_click((_e, cx) => open(cx)).child(name))
        .children(blocks(text, link => Boolean(v.resolve(link, to))).map((x, i) => this.block(t, x, `${id}-${i}`, to, depth + 1)));
    }
    return div().id(id).px(12).py(8).rounded(6).border_1().border_color(t.border).text_size(13).text_color(to ? t.muted : t.dim)
      .when(Boolean(to), el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click((_e, cx) => open(cx)))
      .child(to ? name : tr("“{name}” isn't in the vault", { name }));
  }

  readView(t) {
    const { list, props, text } = this.reading();
    // Obsidian's readable line length, unless the note asks for a wide page.
    const wide = this.settings?.readableLineLength === false || props.some(([k, v]) => /^cssclass(es)?$/.test(k) && v.includes("wide-page"));
    const column = child => h_flex().w_full().flex_none().justify_center().child(div().w_full().min_w(0).when(!wide, el => el.max_w(740)).child(child));
    return v_flex().id(`vault-read-${this.file}`).flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.readScroll).font_family(READ_FONT).px(32).pt(24).pb(80).gap(10)
      .child(column(div().pb(8).text_size(28).line_height("38px").font_semibold().child(this.title())))
      .when(props.length > 0, el => el.child(column(this.propertyTable(t, props))))
      .children(list.map((b, i) => column(this.block(t, b, `vault-b-${this.file}-${i}`, this.file, 0))))
      .when(!text.trim(), el => el.child(column(div().text_size(14).text_color(t.dim).child(tr("This note is empty. ⌘E to write.")))));
  }

  // Where the title isn't typed in place, a click asks for the new name.
  title() {
    return div().id("vault-title").cursor_pointer().tooltip(tr("Rename…")).on_click((_e, cx) => { this.askName("rename", this.file); cx.notify(); }).child(noteName(this.file));
  }

  propertyTable(t, props) {
    return v_flex().w_full().pb(10).gap(2)
      .child(div().pb(4).text_size(13).font_semibold().text_color(t.muted).child(tr("Properties")))
      .children(props.map(([k, values]) => h_flex().w_full().py(3).gap(12).items_start().text_size(13)
        .child(div().w(150).flex_none().truncate().text_color(t.dim).child(k))
        .child(values.length > 1 || /^(tags?|aliases|cssclasses)$/.test(k)
          ? h_flex().flex_1().min_w(0).flex_wrap().gap(5).children(values.map(v => div().px(8).rounded_full().bg(t.selected).text_size(12).child(v)))
          : div().flex_1().min_w(0).child(values[0] ?? ""))));
  }

  middle(t, font) {
    const v = this.vault;
    const frame = () => v_flex().flex_1().min_w(0).h_full().min_h(0).bg(t.background).child(this.tabBar(t));
    if (!this.file || !this.editor) {
      return frame().child(v_flex().flex_1().items_center().justify_center().gap(12)
        .child(this.button(t, "vault-find", tr("Find or create a note (⌘O)"), () => this.openSwitcher()))
        .child(this.button(t, "vault-today", tr("Today's note"), (cx) => cx.spawn(async (cx) => this.daily(cx))))
        .when(Boolean(this.message), el => el.child(div().text_size(12).text_color(t.blocked).child(this.message))));
    }
    const editing = this.mode !== "read", dir = dirOf(this.file), text = this.noteText();
    const state = this.conflict ? (this.conflict.error ? tr("Not saved") : tr("Changed elsewhere")) : this.saving ? tr("Saving…") : this.dirty ? tr("Edited") : "";
    const head = h_flex().h(BAR).flex_none().px(8).gap(2).items_center()
      .child(this.tool(t, "vault-back", "arrow-left", tr("Back"), (cx) => this.go(this.back, this.forward, cx), this.back.length > 0))
      .child(this.tool(t, "vault-fwd", "arrow-right", tr("Forward"), (cx) => this.go(this.forward, this.back, cx), this.forward.length > 0))
      .child(h_flex().flex_1().min_w(0).px(8).gap(5).items_center().justify_center().text_size(12.5)
        .when(Boolean(dir), el => el.child(div().flex_none().max_w(260).truncate().text_color(t.dim).child(dir.split("/").join(" / ") + " /")))
        .child(div().min_w(0).truncate().text_color(t.muted).child(noteName(this.file))))
      .child(this.tool(t, "vault-mode", editing ? "book-open" : "square-pen", editing ? tr("Reading view (⌘E)") : tr("Edit (⌘E)"), (cx) => cx.spawn(async (cx) => this.toggleMode(cx))))
      .when(editing && liveOk(), el => el.child(this.tool(t, "vault-source", "code", this.mode === "live" ? tr("Edit as Markdown") : tr("Live editing"), (cx) => {
        const mode = this.mode === "live" ? "edit" : "live";
        cx.spawn(async (cx) => this.changeMode(mode, cx));
      }, this.mode === "edit")))
      .child(this.tool(t, "vault-obsidian", "external", tr("Open in Obsidian"), () => this.openInObsidian()));
    const body = this.mode === "live"
      ? div().id("vault-live").flex_1().min_h(0).w_full().on_size_change((size, cx) => { this.body = size; cx.notify(); })
      : editing
      ? h_flex().flex_1().min_h(0).w_full().justify_center().child(div().w_full().max_w(804).h_full().flex().flex_col().px(24)
        .child(div().flex_none().px(8).pt(20).pb(8).text_size(28).line_height("38px").font_semibold().child(this.title()))
        .child(Editor.new(this.editor).font_family(font.font_family).text_size(font.font_size ?? 13).flex_1().min_h(0)))
      : this.readView(t);
    const words = text.split(/\s+/).filter(Boolean).length;
    const sync = shared("vault.sync"), synced = sync?.configured && sync.vault === v.root;
    return frame()
      .child(head)
      .when(Boolean(this.conflict), el => el.child(h_flex().flex_none().px(12).py(6).gap(8).items_center().bg(t.blocked + "1f").text_size(12)
        .child(div().flex_1().min_w(0).child(this.conflict.error ? tr("This note couldn't be saved: {error}", { error: this.conflict.error })
          : this.conflict.disk === null ? tr("This note was deleted or moved while you were typing.") : tr("This note changed on disk while you were typing.")))
        .child(this.button(t, "vault-mine", tr("Keep mine"), (cx) => this.keepMine(cx)))
        .child(this.button(t, "vault-theirs", this.conflict.disk === null ? tr("Discard my text") : tr("Use the disk version"), (cx) => this.takeDisk(cx)))))
      .when(Boolean(this.message), el => el.child(div().flex_none().px(12).py(4).text_size(12).text_color(t.blocked).child(this.message)))
      .child(body)
      .child(h_flex().h(STATUS).flex_none().px(12).gap(14).items_center().justify_end().border_t(1).border_color(t.border).text_size(11).text_color(t.dim)
        .when(Boolean(this.said), el => el.child(div().text_color(t.accent).child(this.said)))
        .when(Boolean(state), el => el.child(div().text_color(this.conflict ? t.blocked : t.dim).child(state)))
        .when(Boolean(synced), el => el.child(div().id("vault-sync").cursor_pointer().hover(s => s.text_color(t.foreground))
          .text_color(sync.state === "error" || sync.copies?.length ? t.blocked : t.dim).on_click((_e, cx) => { this.openSettings(cx); cx.notify(); })
          .child(sync.copies?.length ? tr("{n} sync conflicts", { n: sync.copies.length }) : this.syncText(sync))))
        .child(tr("{n} backlinks", { n: this.refs.length + (this.refsMore || 0) }))
        .child(tr("{n} words", { n: words }))
        .child(tr("{n} characters", { n: [...text].length })));
  }

  right(t) {
    const v = this.vault, text = this.noteText(), tab = this.rightTab;
    const pickTab = name => () => { this.rightTab = name; store.set("rightTab", name); };
    const row = (id, label, sub, onClick, dim = false) => v_flex().id(id).flex_none().px(8).py(5).rounded(4).cursor_pointer().hover(s => s.bg(t.hover))
      .on_click((_e, cx) => onClick(cx))
      .child(div().truncate().text_size(13).text_color(dim ? t.dim : t.foreground).child(label))
      .when(Boolean(sub), el => el.child(div().text_size(12).text_color(t.dim).max_h(36).overflow_hidden().child(sub)));
    let title, rows, none;
    if (tab === "outline") {
      const outline = headings(text);
      title = tr("Outline");
      none = tr("No headings");
      rows = outline.map((h, i) => div().id(`h-${i}`).flex_none().pl(8 + (h.level - 1) * 14).pr(6).py(4).rounded(4).cursor_pointer()
        .truncate().text_size(13).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { this.jump(h.at); cx.notify(); }).child(h.text.replace(/\*\*|==|`/g, "")));
    } else if (tab === "links") {
      const seen = new Set();
      title = tr("Links");
      none = tr("No links in this note");
      rows = [];
      for (const l of linksIn(text)) {
        const to = v.resolve(l, this.file), k = to ?? `?${l.target}`;
        if (seen.has(k) || to === this.file) continue;
        seen.add(k);
        rows.push(row(`out-${k}`, to ? noteName(to) : l.target, to ? dirOf(to) : tr("Not created yet"),
          (cx) => cx.spawn(async (cx) => to ? this.openNote(to, cx, { heading: l.heading }) : this.create(this.newPath(l.target), "", cx)), !to));
      }
    } else {
      title = tr("Backlinks");
      none = tr("No notes link here");
      rows = this.refs.map(r => row(`ref-${r.source}`, noteName(r.source), r.lines.map(l => l.text).filter(Boolean).join(" · "),
        (cx) => cx.spawn(async (cx) => this.openNote(r.source, cx, { line: r.lines[0]?.n }))));
    }
    return v_flex().w(this.widths.right ?? 290).flex_none().h_full().min_h(0).bg(t.chrome)
      .child(h_flex().h(BAR).flex_none().px(8).gap(4).items_center().border_b(1).border_color(t.border)
        .child(this.tool(t, "right-back", "link-in", tr("Backlinks"), pickTab("backlinks"), tab === "backlinks"))
        .child(this.tool(t, "right-links", "link-out", tr("Links"), pickTab("links"), tab === "links"))
        .child(this.tool(t, "right-outline", "list", tr("Outline"), pickTab("outline"), tab === "outline")))
      .child(h_flex().h(32).flex_none().px(16).items_center().justify_between().text_size(12.5).font_medium().text_color(t.muted)
        .child(title).child(div().text_color(t.dim).child(String(rows.length + (tab === "backlinks" ? this.refsMore || 0 : 0)))))
      .child(v_flex().id("vault-right").flex_1().min_h(0).overflow_y_scrollbar().px(8).pb(12)
        .children(rows)
        .when(!rows.length, el => el.child(div().px(8).text_size(12.5).text_color(t.dim).child(none))));
  }
}
