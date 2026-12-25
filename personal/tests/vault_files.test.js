// The vault's file changes on a made-up vault in a temporary folder: bun test personal/tests/vault_files.test.js
import { mock, test, expect, beforeEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, renameSync, symlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

let bin;
mock.module("herdr", () => ({
  // The Trash is a folder of the test's own here.
  exec: async (command, args = [], { cwd } = {}) => {
    const [c, a] = command === "/usr/bin/trash" ? ["/bin/mv", [...args, bin]] : [command, args];
    const p = Bun.spawn([c, ...a], { cwd, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, stdout, stderr };
  },
  readTextFile: async path => existsSync(path) ? readFileSync(path, "utf8") : null,
  writeTextFile: async (path, text, expected) => {
    const now = existsSync(path) ? readFileSync(path, "utf8") : null;
    if (now !== expected) throw new Error("changed");
    writeFileSync(path, text);
    return null;
  },
}));
const { Vault } = await import("../mods/vault/index.js");
const files = await import("../mods/vault/files.js");
const { relink, linksIn } = await import("../mods/vault/parse.js");

let root, vault;
const put = (rel, text = "") => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };
const read = rel => readFileSync(join(root, rel), "utf8");
async function make(notes, folders = []) {
  for (const [rel, text] of Object.entries(notes)) put(rel, text);
  for (const d of folders) mkdirSync(join(root, d), { recursive: true });
  vault = new Vault(root);
  await vault.scan();
  expect(vault.error).toBe(null);
}
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "vault-files-")); bin = mkdtempSync(join(tmpdir(), "vault-bin-")); });

test("a renamed note's links follow it, and nothing else in the notes changes", async () => {
  await make({
    "가/노트.md": "나 자신 [[노트#제목]] [[#제목]]\n",
    "나/글.md": "---\nup: \"[[노트]]\"\n---\n[[노트]] [[노트#제목|별칭]] ![[노트]] [글](../가/노트.md#제목) `[[노트]]`\r\n| [[노트\\|표]] | [[다른]] |\n```\n[[노트]]\n```\n끝  ",
    "다른.md": "[[가/노트]] [[ 노트 ]] [밖](https://a.b/노트.md) [[노트 둘]]\n",
  });
  const { notes, failed } = await files.move(vault, "가/노트.md", "가/새 이름.md");
  expect([notes, failed]).toEqual([3, []]);
  expect(read("가/새 이름.md")).toBe("나 자신 [[새 이름#제목]] [[#제목]]\n");
  expect(read("나/글.md")).toBe("---\nup: \"[[새 이름]]\"\n---\n[[새 이름]] [[새 이름#제목|별칭]] ![[새 이름]] [글](../가/새%20이름.md#제목) `[[노트]]`\r\n| [[새 이름\\|표]] | [[다른]] |\n```\n[[노트]]\n```\n끝  ");
  expect(read("다른.md")).toBe("[[새 이름]] [[ 새 이름 ]] [밖](https://a.b/노트.md) [[노트 둘]]\n");
  expect(existsSync(join(root, "가/노트.md"))).toBe(false);
  expect(vault.backlinks("가/새 이름.md").length).toBeGreaterThan(0);
});

test("moving a folder changes only the links that would break", async () => {
  await make({
    "a/n.md": "[[m]] [p](p.png) [밖](../밖.md)\n", "a/m.md": "", "a/p.png": "x", "밖.md": "[[n]] [[a/n]] [n](a/n.md)\n",
  }, ["b", "a/빈"]);
  await files.move(vault, "a", "b/a");
  expect(read("b/a/n.md")).toBe("[[m]] [p](p.png) [밖](../../밖.md)\n");
  // "a/n" still finds b/a/n.
  expect(read("밖.md")).toBe("[[n]] [[a/n]] [n](b/a/n.md)\n");
  expect([...vault.dirs].sort()).toEqual(["b", "b/a", "b/a/빈"]);
});

test("two notes of one name: links keep to the one they meant", async () => {
  await make({ "a/n.md": "하나", "b/x.md": "둘", "a/s.md": "[[n]]", "t.md": "[[x]]" });
  await files.move(vault, "b/x.md", "b/n.md");
  expect(read("a/s.md")).toBe("[[n]]");
  expect(vault.resolve({ target: read("t.md").slice(2, -2) }, "t.md")).toBe("b/n.md");
});

test("nothing is written over", async () => {
  await make({ "a.md": "하나", "b.md": "둘", "d/a.md": "셋" });
  await expect(files.move(vault, "a.md", "b.md")).rejects.toThrow("exists");
  await expect(files.move(vault, "a.md", "d/a.md")).rejects.toThrow("exists");
  await expect(files.move(vault, "d", "d/d")).rejects.toThrow("itself");
  await expect(files.makeFolder(vault, "d")).rejects.toThrow();
  expect([read("a.md"), read("b.md"), read("d/a.md")]).toEqual(["하나", "둘", "셋"]);
  await files.move(vault, "a.md", "A.md");
  expect(readdirSync(root).sort()).toEqual(["A.md", "b.md", "d"]);
});

test("copies, new folders and the Trash", async () => {
  await make({ "d/a.md": "하나", "d/e/b.md": "둘" });
  expect(await files.duplicate(vault, "d/a.md", false)).toBe("d/a 1.md");
  expect(await files.duplicate(vault, "d/a.md", false)).toBe("d/a 2.md");
  expect(await files.duplicate(vault, "d", true)).toBe("d 1");
  expect(read("d 1/e/b.md")).toBe("둘");
  await files.makeFolder(vault, "d/빈 폴더");
  expect(vault.dirs.has("d/빈 폴더")).toBe(true);
  await files.trash(vault, "d 1");
  expect(readdirSync(bin)).toEqual(["d 1"]);
  expect([...vault.files].some(f => f.startsWith("d 1/"))).toBe(false);
});

test("bookmarks keep what else is in their file, and follow a move", async () => {
  await make({ "a.md": "", "f/b.md": "" });
  put(".herdr/bookmarks.json", JSON.stringify({ items: [{ type: "group", title: "g", items: [{ type: "file", ctime: 1, path: "f/b.md", title: "비" }] }, { type: "search", query: "x" }], other: 1 }));
  await files.toggleBookmark(vault, "a.md", false);
  await files.move(vault, "f", "g");
  expect(await files.bookmarks(vault)).toEqual([{ type: "file", path: "g/b.md", title: "비" }, { type: "file", path: "a.md", title: undefined }]);
  await files.toggleBookmark(vault, "g/b.md", false);
  const data = JSON.parse(read(".herdr/bookmarks.json"));
  expect([data.other, data.items.length, data.items[0].items]).toEqual([1, 3, []]);
});

test("folders in the index: known ones stay, new ones bring their files", async () => {
  await make({ "a/n.md": "[[m]]" });
  expect(await vault.update([join(root, "a")], async () => null)).toBe(false);
  expect(vault.files.has("a/n.md")).toBe(true);
  put("새/안/m.md", "글");
  await vault.update([join(root, "새")], async () => null);
  expect(vault.resolve({ target: "m" }, "a/n.md")).toBe("새/안/m.md");
});

test("names that can't be used", () => {
  for (const [name, want] of [[" 이름 ", "이름"], ["a/b", null], [".a", null], ["", null], ["a#b", null], ["v1.2 (3)", "v1.2 (3)"], ["a:b", null]])
    expect(files.cleanName(name)).toBe(want);
});

test("relink with nothing to change gives the same text", () => {
  const text = "[[a]] [b](<c.md>) [[d#e|f]]\r\n\r\n~~~\n[[a]]\n~~~\n";
  expect(relink(text, () => null)).toBe(text);
  expect(relink(text, l => l.target)).toBe(text);
});

test("names with dots, and paths from the top", async () => {
  await make({ "Node.js.md": "", "p/v1.2.md": "", "2026.12.24.md": "", "x.png": "", "x.png.md": "", "a/n.md": "", "n.md": "", "a/s.md": "" });
  for (const [target, want] of [["Node.js", "Node.js.md"], ["v1.2", "p/v1.2.md"], ["p/v1.2", "p/v1.2.md"], ["2026.12.24", "2026.12.24.md"], ["x.png", "x.png"], ["n", "a/n.md"], ["/n", "n.md"], ["없음.js", null]])
    expect(vault.resolve({ target }, "a/s.md")).toBe(want);
});

test("a note moved to the top isn't taken for a nearer one", async () => {
  await make({ "a/n.md": "하나", "b/n.md": "둘", "a/s.md": "[[b/n]]" });
  await files.move(vault, "b/n.md", "n.md");
  expect(vault.resolve({ target: read("a/s.md").slice(2, -2) }, "a/s.md")).toBe("n.md");
});

test("a new letter case is one note, not two", async () => {
  await make({ "note.md": "[[b]]", "b.md": "" });
  renameSync(join(root, "note.md"), join(root, "Note.md"));
  await vault.update([join(root, "note.md"), join(root, "Note.md")], async p => existsSync(p) ? readFileSync(p, "utf8") : null);
  expect(vault.notes().sort()).toEqual(["Note.md", "b.md"]);
  expect(vault.backlinks("b.md").length).toBe(1);
});

test("a vault behind a link, or named in the disk's own spelling", async () => {
  await make({ "노트.md": "" });
  const link = join(mkdtempSync(join(tmpdir(), "vault-link-")), "v");
  symlinkSync(root, link);
  const v = new Vault(link);
  await v.scan();
  expect(v.rel(join(realpathSync(root), "노트.md").normalize("NFD"))).toBe("노트.md");
  expect([v.rel(link), v.rel(link + "x/노트.md")]).toEqual(["", null]);
});

test("code fences end only at their own marks", () => {
  const text = "```\n~~~\n[[a]]\n```\n[[a]]\n````\n```\n[[a]]\n````\n[[a]]\n";
  expect(relink(text, () => "b")).toBe("```\n~~~\n[[a]]\n```\n[[b]]\n````\n```\n[[a]]\n````\n[[b]]\n");
});

test("Markdown links with parentheses, titles and <>", async () => {
  const text = "![](img%20(1).png) [t](b.md \"title\") [u](<b c.md>) [x](https://a.b/(c))";
  expect(linksIn(text).map(l => l.target)).toEqual(["img (1).png", "b.md", "b c.md"]);
  expect(relink(text, l => `d/${l.target}`)).toBe("![](d/img%20%281%29.png) [t](d/b.md \"title\") [u](<d/b%20c.md>) [x](https://a.b/(c))");
  await make({ "n.md": text, "b.md": "", "b c.md": "", "img (1).png": "" });
  expect(["b.md", "b c.md", "img (1).png"].map(f => vault.backlinks(f).length)).toEqual([1, 1, 1]);
});

test("the first bookmark makes the list", async () => {
  await make({ "a.md": "" });
  await files.toggleBookmark(vault, "a.md", false);
  expect((await files.bookmarks(vault)).map(b => b.path)).toEqual(["a.md"]);
});
