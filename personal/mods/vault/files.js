// Changes to the vault's files, made with care: nothing is ever written over, what is
// deleted goes to the Mac's Trash, and the links to a file that moves or gets a new name follow it.
import { exec, readTextFile, writeTextFile } from "herdr";
import { isNote, noteName } from "./index.js";
import { relink } from "./parse.js";

const dirOf = rel => rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
const baseOf = rel => rel.split("/").pop();
const join = (dir, name) => dir ? `${dir}/${name}` : name;
const same = (a, b) => a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase();

async function sh(command, args) {
  const { code, stderr } = await exec(command, args, { timeout: 120000 });
  if (code !== 0) throw new Error(stderr.trim() || `${baseOf(command)}: ${code}`);
}
export const exists = async (vault, rel) => (await exec("/bin/test", ["-e", vault.abs(rel)])).code === 0;

// A name as typed, or null when it can't be used: a path, a hidden file, or what would
// break the links to it (or, for a folder, to what is in it).
export function cleanName(name) {
  const s = name.trim().normalize("NFC");
  return !s || s.startsWith(".") || /[\\/:\x00-\x1f]/.test(s) || /[#^[\]|]/.test(s) ? null : s;
}

// "Name", else "Name 1", "Name 2"…: the first that isn't there yet.
export async function freeName(vault, dir, name, ext = "") {
  for (let n = 0; n < 1000; n++) {
    const rel = join(dir, `${name}${n ? ` ${n}` : ""}${ext}`);
    if (!await exists(vault, rel)) return rel;
  }
  throw new Error(name);
}

export async function makeFolder(vault, rel) {
  await sh("/bin/mkdir", [vault.abs(rel)]);
  await vault.scan();
}

export async function duplicate(vault, rel, dir) {
  const base = baseOf(rel), dot = dir ? -1 : base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot) : "";
  const to = await freeName(vault, dirOf(rel), base.slice(0, base.length - ext.length), ext);
  await sh("/bin/cp", ["-Rpn", vault.abs(rel), vault.abs(to)]);
  await vault.scan();
  return to;
}

export async function trash(vault, rel) {
  await sh("/usr/bin/trash", [vault.abs(rel)]);
  await vault.scan();
}

// Where a file inside what moved is now.
export const movedTo = (rel, from, to) => rel === from ? to : rel?.startsWith(from + "/") ? to + rel.slice(from.length) : rel;

function relative(from, to) {
  const a = from ? from.split("/") : [], b = to.split("/");
  while (a.length && b.length > 1 && a[0] === b[0]) { a.shift(); b.shift(); }
  return [...a.map(() => ".."), ...b].join("/");
}

// Whether a [text](path) link is the real path from its note, as other apps need it to be, rather
// than one that is found by its name.
const isPath = (link, source, to) => Boolean(link.relative) && link.target.replace(/^\.\//, "").replace(/\.md$/i, "") === relative(dirOf(source), to).replace(/\.md$/i, "");

// What a link has to say to reach `to` from `source`: the name alone where that is enough.
function targetFor(vault, link, source, to) {
  const ext = !isNote(to) || /\.md$/i.test(link.target);
  const cut = s => ext ? s : s.replace(/\.md$/i, "");
  if (link.relative) return cut(relative(dirOf(source), to));
  // "/" in front: the one at the top, where one of the same name is nearer.
  return [cut(baseOf(to)), cut(to), `/${cut(to)}`, `/${to}`].find(target => vault.resolve({ target }, source) === to) ?? cut(to);
}

// Renames or moves a file or folder. Answers {notes, failed}: notes whose links were changed, and
// ones that couldn't be.
export async function move(vault, from, to) {
  if (from === to) return { notes: 0, failed: [] };
  if (to.startsWith(from + "/")) throw new Error("into itself");
  if (!same(from, to) && await exists(vault, to)) throw Object.assign(new Error("exists"), { exists: true });
  const links = [];
  for (const [source, list] of vault.out) for (const link of list) {
    const target = link.target ? vault.resolve(link, source) : null;
    if (target) links.push({ link, path: isPath(link, source, target), source: movedTo(source, from, to), to: movedTo(target, from, to) });
  }
  // -n: were something put there just now, it stays, and this one stays where it was.
  await sh("/bin/mv", [...(same(from, to) ? [] : ["-n"]), vault.abs(from), vault.abs(to)]);
  if (!same(from, to) && await exists(vault, from)) throw Object.assign(new Error("exists"), { exists: true });
  await vault.scan();
  const changes = new Map(); // note → Map(link → its new target)
  for (const { link, path, source, to: want } of links) {
    if (!vault.files.has(want) || (vault.resolve(link, source) === want && (!path || isPath(link, source, want)))) continue;
    if (!changes.has(source)) changes.set(source, new Map());
    changes.get(source).set(`${Boolean(link.relative)}:${link.target}`, targetFor(vault, link, source, want));
  }
  const failed = [], changed = [];
  for (const [source, map] of changes) {
    try {
      const abs = vault.abs(source), text = await readTextFile(abs);
      const next = relink(text, link => map.get(`${Boolean(link.relative)}:${link.target}`));
      if (next === text) continue;
      await writeTextFile(abs, next, text);
      changed.push(abs);
    } catch { failed.push(noteName(source)); }
  }
  if (changed.length) await vault.update(changed, abs => readTextFile(abs));
  await moveBookmarks(vault, from, to);
  return { notes: changed.length, failed };
}

// ── Bookmarks ────────────────────────────────────────────────────────────────

// Kept with the notes, so they go along to another Mac.
const BOOKMARKS = ".herdr/bookmarks.json";

async function readBookmarks(vault) {
  const text = await readTextFile(vault.abs(BOOKMARKS)).catch(() => null);
  const data = text === null ? { items: [] } : JSON.parse(text);
  if (!Array.isArray(data.items)) throw new Error("bookmarks.json");
  return { text, data };
}
const writeBookmarks = async (vault, text, data) => {
  if (text === null) await sh("/bin/mkdir", ["-p", vault.abs(".herdr")]);
  await writeTextFile(vault.abs(BOOKMARKS), JSON.stringify(data, null, 2), text);
};
const flat = items => items.flatMap(i => i.type === "group" ? flat(i.items ?? []) : [i]);

// The files and folders bookmarked: [{type, path, title}].
export async function bookmarks(vault) {
  const { data } = await readBookmarks(vault).catch(() => ({ data: { items: [] } }));
  return flat(data.items).filter(i => (i.type === "file" || i.type === "folder") && i.path)
    .map(({ type, path, title }) => ({ type, path: path.normalize("NFC"), title }));
}

export async function toggleBookmark(vault, rel, dir) {
  const { text, data } = await readBookmarks(vault);
  const isIt = i => (i.type === "file" || i.type === "folder") && i.path?.normalize("NFC") === rel && !i.subpath;
  const drop = items => items.filter(i => !isIt(i)).map(i => i.type === "group" ? { ...i, items: drop(i.items ?? []) } : i);
  if (flat(data.items).some(isIt)) data.items = drop(data.items);
  else data.items.push({ type: dir ? "folder" : "file", ctime: Date.now(), path: rel });
  await writeBookmarks(vault, text, data);
}

async function moveBookmarks(vault, from, to) {
  try {
    const { text, data } = await readBookmarks(vault);
    let any = false;
    for (const i of flat(data.items)) {
      const next = i.path && movedTo(i.path.normalize("NFC"), from, to);
      if (next && next !== i.path.normalize("NFC")) { i.path = next; any = true; }
    }
    if (any) await writeBookmarks(vault, text, data);
  } catch {}
}
