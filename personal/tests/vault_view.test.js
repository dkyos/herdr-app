// The vault's view without its drawing: opening, saving and changes from outside, on a made-up
// vault. bun test ./personal/tests/vault_view.test.js
import { mock, test, expect, beforeEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, unlinkSync, renameSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

const read = path => existsSync(path) ? readFileSync(path, "utf8") : null;
let hooks = {};
class Editor { constructor(o) { this.text = o.value ?? ""; } value() { return this.text; } set_value(v) { this.text = v; } on() {} release() {} focus() {} blur() {} selected_range() { return { start: 0, end: 0 }; } set_selected_range() {} }
mock.module("gpui-kit", () => ({ View: class {}, div() {}, svg() {}, image() {} }));
mock.module("gpui-base", () => ({ v_flex() {}, h_flex() {}, Editor: {}, EditorState: { new: o => new Editor(o) }, TextView: {}, InputState: { new: o => new Editor(o) }, Input: {}, ScrollHandle: { new: () => ({ scroll_to_item() {} }) }, Scrollbar: {}, v_virtual_list() {} }));
mock.module("herdr", () => ({
  exec: async (command, args = [], { cwd } = {}) => {
    const p = Bun.spawn([command, ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, stdout, stderr };
  },
  readTextFile: async path => { const text = read(path); await hooks.read?.(path); return text; },
  writeTextFile: async (path, text, expected) => { await hooks.write?.(path); if (read(path) !== expected) throw new Error("changed"); writeFileSync(path, text); return null; },
  watchFolder() {}, theme: () => ({}), settings: () => ({}), props: () => ({}), shared: () => null, setShared() {}, tr: s => s, checking: () => true,
  home: () => "/nowhere", appHome: () => "/nowhere", pickFiles() {}, language: () => "en", pickFolder() {}, nextCommand() {}, run() {}, commands: () => [], window: () => null,
}));
globalThis.localStorage = { d: {}, getItem(k) { return this.d[k] ?? null; }, setItem(k, v) { this.d[k] = v; } };
const { Vault } = await import("../mods/vault/index.js");
const { default: View } = await import("../mods/vault/main.js");

const sleep = ms => new Promise(r => setTimeout(r, ms));
const cx = { focus_handle: () => ({ focus() {} }), notify() {}, sleep, spawn(f) { f(cx); } };
let root, v;
const at = rel => join(root, rel);
beforeEach(async () => {
  hooks = {};
  root = mkdtempSync(join(tmpdir(), "vault-view-"));
  for (const [rel, text] of Object.entries({ "a.md": "one", "b.md": "two", "d/c.md": "three" })) { mkdirSync(dirname(at(rel)), { recursive: true }); writeFileSync(at(rel), text); }
  v = new View();
  v.init({}, cx);
  v.mode = "edit"; v.startMode = () => "edit";
  v.vault = new Vault(root);
  await v.vault.scan();
  await v.openNote("a.md", cx);
});
const type = text => { v.editor.set_value(text); v.edited(cx); };

test("typing during a save is kept when another note opens", async () => {
  type("one [[b]]");
  hooks.write = () => sleep(60);
  const saving = v.save(cx);
  await sleep(10);
  type("one [[b]] MORE");
  await v.openNote("b.md", cx);
  await saving;
  expect([v.file, read(at("a.md")), read(at("b.md"))]).toEqual(["b.md", "one [[b]] MORE", "two"]);
  expect(v.vault.backlinks("b.md").map(l => l.source)).toEqual(["a.md"]);
});

test("a note that is gone keeps what was typed until one chooses", async () => {
  unlinkSync(at("a.md"));
  type("one more");
  await v.openNote("b.md", cx);
  expect([v.file, v.conflict.disk]).toEqual(["a.md", null]);
  v.keepMine(cx); await sleep(50);
  expect([read(at("a.md")), v.dirty, v.conflict]).toEqual(["one more", false, null]);
  unlinkSync(at("a.md")); type("again"); await v.flush(cx);
  v.takeDisk(cx); await sleep(50);
  expect([v.file, v.dirty, existsSync(at("a.md"))]).toEqual([null, false, false]);
});

test("a note that can't be written isn't left either", async () => {
  hooks.write = () => { throw new Error("read-only"); };
  type("one more");
  await v.openNote("b.md", cx);
  expect([v.file, v.conflict.error, v.noteText()]).toEqual(["a.md", "read-only", "one more"]);
  hooks = {};
  v.keepMine(cx); await sleep(50);
  expect(read(at("a.md"))).toBe("one more");
});

test("a read from before our own save changes nothing", async () => {
  type("one two");
  let once = true;
  hooks.read = async path => { if (once && path === at("a.md")) { once = false; await sleep(80); } };
  const reading = v.fromDisk(cx);
  await sleep(20);
  await v.save(cx);
  await reading;
  expect([v.noteText(), v.disk, v.conflict, v.dirty]).toEqual(["one two", "one two", null, false]);
});

test("changes from outside: taken, offered, and forgotten when undone", async () => {
  writeFileSync(at("a.md"), "outside"); await v.fromDisk(cx);
  expect(v.noteText()).toBe("outside");
  type("mine"); writeFileSync(at("a.md"), "outside 2"); await v.fromDisk(cx);
  expect(v.conflict.disk).toBe("outside 2");
  writeFileSync(at("a.md"), "outside"); await v.fromDisk(cx);
  expect(v.conflict).toBe(null);
  await v.flush(cx);
  expect(read(at("a.md"))).toBe("mine");
});

test("closing with a conflict keeps both texts", async () => {
  type("mine"); writeFileSync(at("a.md"), "theirs"); await v.flush(cx);
  await v.close();
  const kept = readdirSync(root).find(f => f.startsWith("a (unsaved "));
  expect([read(at("a.md")), read(at(kept))]).toEqual(["theirs", "mine"]);
});

test("today's note waits for the vault to be read", async () => {
  v.loaded = false;
  const daily = v.daily(cx);
  await sleep(30);
  v.setOwn({ dailyFolder: "일기" }); v.loaded = true;
  await daily;
  expect(v.file.startsWith("일기/")).toBe(true);
});

test("a title typed over renames the note, and what is typed meanwhile is kept", async () => {
  writeFileSync(at("b.md"), "two [[a]]"); await v.vault.scan();
  v.liveText = "one"; v.mode = "live"; v.page.id = "p"; v.page.file = "a.md";
  v.fromPage({ t: "title", id: "old", title: "nope" }, cx);
  v.fromPage({ t: "title", id: "p", title: "새 이름" }, cx);
  while (!v.moving) await sleep(1);
  v.fromPage({ t: "change", id: "p", rev: 1, text: "one more" }, cx);
  await v.save(cx);
  while (v.changing) await sleep(5);
  expect([v.file, v.tabs, v.page.file, v.conflict, v.dirty]).toEqual(["새 이름.md", ["새 이름.md"], "새 이름.md", null, false]);
  expect([read(at("a.md")), read(at("새 이름.md")), read(at("b.md"))]).toEqual([null, "one more", "two [[새 이름]]"]);
});

test("a title that can't be used changes nothing and is put back", async () => {
  v.liveText = "one"; v.mode = "live";
  const told = []; v.tell = m => { if (m.t === "title") told.push(m.title); };
  v.retitle("a/b", cx);
  expect([v.file, told, Boolean(v.message)]).toEqual(["a.md", ["a"], true]);
  v.retitle("b", cx);
  while (v.changing) await sleep(5);
  expect([v.file, told, v.message, read(at("b.md")), v.moving]).toEqual(["a.md", ["a", "a"], "That name is already there", "two", null]);
  type("one"); v.liveText = "still saved"; v.edited(cx); await v.flush(cx);
  expect(read(at("a.md"))).toBe("still saved");
});

test("each folder has its own order, and the ones in it follow", async () => {
  for (const [rel, time] of Object.entries({ "d/c.md": 300, "d/a.md": 100, "d/b b.md": 200, "d/in/x.md": 100, "d/in/y.md": 200, "e/1.md": 100, "e/2.md": 200 })) {
    mkdirSync(dirname(at(rel)), { recursive: true }); writeFileSync(at(rel), ""); utimesSync(at(rel), time, time);
  }
  await v.vault.scan();
  v.expanded = new Set(["d", "d/in", "e"]);
  const rows = () => v.rows().map(r => r.rel).join(" ");
  const pick = async (rel, label) => {
    v.menu = { rel, sub: "sort" };
    v.menuItems(rel).find(i => i?.label.endsWith(label)).act(cx);
    await sleep(60);
    v.menu = null;
  };
  expect(rows()).toBe("d d/in d/in/x.md d/in/y.md d/a.md d/b b.md d/c.md e e/1.md e/2.md a.md b.md");
  await pick("d", "Changed (new to old)");
  expect(rows()).toBe("d d/in d/in/y.md d/in/x.md d/c.md d/b b.md d/a.md e e/1.md e/2.md a.md b.md");
  await pick("d/in", "Name (A to Z)");
  await pick("", "Name (Z to A)");
  expect(rows()).toBe("e e/2.md e/1.md d d/in d/in/x.md d/in/y.md d/c.md d/b b.md d/a.md b.md a.md");
  // It goes along with a folder that gets a new name, and is there the next time.
  v.moveTo("d", "f", cx);
  while (v.changing) await sleep(5);
  v.sortsOf = null;
  expect([v.sortOf("f"), v.sortOf("f/in"), v.sortOf("e")]).toEqual(["changed", "name", "name-down"]);
  await pick("f", "As the folder around it");
  expect([v.sortOf("f"), v.times]).toEqual(["name-down", null]);
});

test("the sidebar opens and closes notes", async () => {
  await v.command("open:b.md", cx);
  await v.command("open:d/c.md", cx);
  await v.command("open:b.md", cx);
  expect([v.file, v.tabs]).toEqual(["b.md", ["a.md", "b.md", "d/c.md"]]);
  await v.command("close:a.md", cx);
  await v.command("close:b.md", cx);
  expect([v.file, v.tabs]).toEqual(["d/c.md", ["d/c.md"]]);
});
