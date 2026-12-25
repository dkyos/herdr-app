// The vault's index: every file, each note's links (resolved the way Obsidian resolves them) and
// so each note's backlinks. One scan with `find` and `grep`, then kept up to date from the
// watch: a changed note is read again, a removed one dropped.
import { exec, readTextFile } from "herdr";
import * as fs from "fs/promises";
import { linksIn, aliases, splitLink } from "./parse.js";

// Folders the vault keeps for itself, and ones nobody writes notes in.
const SKIP = new Set([".obsidian", ".trash", ".git", "node_modules", ".DS_Store"]);
export const hidden = rel => rel.split("/").some(part => part.startsWith(".") || SKIP.has(part));
export const isNote = rel => /\.md$/i.test(rel);
export const noteName = rel => rel.split("/").pop().replace(/\.md$/i, "");
const dirOf = rel => rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
const key = s => s.normalize("NFC").toLowerCase();

// "a/b/../c.md" → "a/c.md"; null when it leaves the vault.
function normalize(path) {
  const out = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") { if (!out.length) return null; out.pop(); } else out.push(part);
  }
  return out.join("/");
}

export class Vault {
  constructor(root) {
    this.root = root.replace(/\/+$/, "");
    this.roots = [this.root]; // and the folder's real path: the watch reports that one
    this.files = new Set();   // every file, vault-relative
    this.dirs = new Set();    // every folder, empty ones too
    this.out = new Map();     // note → its links [{target, heading, alias, embed, line, relative}]
    this.alias = new Map();   // key(alias) → [note]
    this.byName = new Map();  // key(basename without .md for notes, with extension otherwise) → [file]
    this.inbound = null;      // note → [{source, line}], built when first asked
    this.version = 0;
    this.ready = false;
    this.error = null;
  }

  abs(rel) { return `${this.root}/${rel}`; }
  // A path in the vault, as this index names it; "" for the vault itself, null for one outside.
  rel(abs) {
    const path = abs.normalize("NFC").replace(/\/+$/, "");
    for (const r of this.roots) {
      const root = r.normalize("NFC");
      if (path === root) return "";
      if (path.startsWith(root + "/")) return path.slice(root.length + 1);
    }
    return null;
  }
  notes() { return [...this.files].filter(isNote); }

  async scan() {
    try {
      this.stage = "find";
      const real = (await exec("/bin/realpath", [this.root]).catch(() => ({ stdout: "" }))).stdout.replace(/\n$/, "");
      this.roots = real && real !== this.root ? [this.root, real] : [this.root];
      const find = type => exec("/usr/bin/find", [".", "-mindepth", "1", "(", "-name", ".*", "-o", "-name", "node_modules", ")", "-prune", "-o", "-type", type, "-print0"], { cwd: this.root, timeout: 60000 });
      const names = out => new Set(out.stdout.split("\0").filter(Boolean).map(p => p.replace(/^\.\//, "").normalize("NFC")));
      const [found, folders] = await Promise.all([find("f"), find("d")]);
      if (found.code !== 0 && !found.stdout) throw new Error(found.stderr.trim() || `find failed (${found.code})`);
      this.files = names(found);
      this.dirs = names(folders);
      this.byName = new Map();
      for (const f of this.files) this.name(f, true);
      this.stage = "links";
      await this.scanLinks();
      this.inbound = null;
      this.error = null;
    } catch (e) {
      this.error = `${this.stage}: ${e?.stack ?? e}`;
    }
    this.ready = true;
    this.version++;
  }

  // When each file was changed and made: Map(file → [changed, made]), in seconds.
  async times() {
    const { stdout } = await exec("/usr/bin/find", [".", "-mindepth", "1", "(", "-name", ".*", "-o", "-name", "node_modules", ")", "-prune", "-o", "-type", "f",
      "-exec", "/usr/bin/stat", "-f", "%Fm %FB %N", "{}", "+"], { cwd: this.root, timeout: 60000 });
    const out = new Map();
    for (const line of stdout.split("\n")) {
      const [, changed, made, path] = /^([\d.]+) ([\d.-]+) \.\/(.*)$/.exec(line) ?? [];
      if (path) out.set(path.normalize("NFC"), [Number(changed), Number(made)]);
    }
    return out;
  }

  // Links and aliases of every note in one grep each (inline code and fences aren't skipped
  // here; a note read again on change is parsed fully).
  async scanLinks() {
    // BSD grep's --exclude-dir=.* also drops a "." start, so name the top-level entries instead.
    this.stage = "readdir";
    const top = (await fs.readdir(this.root).catch(() => [])).filter(n => !n.startsWith(".") && !SKIP.has(n));
    if (!top.length) { this.out = new Map(); this.alias = new Map(); return; }
    const grep = (flags, pattern) => exec("/usr/bin/grep", [flags, "--null", "--include=*.md", "--exclude-dir=.*", "--exclude-dir=node_modules", pattern, "--", ...top], { cwd: this.root, timeout: 60000 });
    this.stage = `grep (${top.length})`;
    const [links, front] = await Promise.all([
      grep("-rnoE", "!?\\[\\[[^]]+\\]\\]|!?\\[[^]]*\\]\\((<[^<>]*>|([^() ]|\\([^() ]*\\))+)( +(\"[^\"]*\"|'[^']*'))?\\)"),
      grep("-rlE", "^(aliases|alias):"),
    ]);
    this.out = new Map();
    for (const rec of links.stdout.split("\n")) {
      const nul = rec.indexOf("\0");
      if (nul < 0) continue;
      const file = rec.slice(0, nul).replace(/^\.\//, "").normalize("NFC");
      const rest = rec.slice(nul + 1), colon = rest.indexOf(":");
      const line = Number(rest.slice(0, colon)), match = rest.slice(colon + 1);
      const found = linksIn(match).map(l => ({ ...l, line }));
      if (!found.length) continue;
      if (!this.out.has(file)) this.out.set(file, []);
      this.out.get(file).push(...found);
    }
    this.stage = "aliases";
    this.alias = new Map();
    const withAliases = front.stdout.split("\0").filter(Boolean).map(p => p.replace(/^\.\//, "").normalize("NFC"));
    await Promise.all(withAliases.map(async rel => {
      const text = await readTextFile(this.abs(rel)).catch(() => null);
      if (text) this.setAliases(rel, aliases(text));
    }));
  }

  // Notes with `q` in their text (in one folder, if given): [{rel, lines: [{n, text}]}], three
  // lines a note at most.
  async search(q, dir = "") {
    const top = dir ? [dir] : (await fs.readdir(this.root).catch(() => [])).filter(n => !n.startsWith(".") && !SKIP.has(n));
    if (!top.length) return [];
    const { stdout } = await exec("/usr/bin/grep", ["-rniF", "-m", "3", "--null", "--include=*.md", "--exclude-dir=.*", "--exclude-dir=node_modules", "-e", q, "--", ...top], { cwd: this.root, timeout: 30000 });
    const found = new Map();
    for (const rec of stdout.split("\n")) {
      const nul = rec.indexOf("\0");
      if (nul < 0) continue;
      const rel = rec.slice(0, nul).normalize("NFC"), rest = rec.slice(nul + 1), colon = rest.indexOf(":");
      if (!found.has(rel)) { if (found.size >= 100) break; found.set(rel, []); }
      const text = rest.slice(colon + 1).trim(), at = text.toLowerCase().indexOf(q.toLowerCase());
      found.get(rel).push({ n: Number(rest.slice(0, colon)), text: (at > 40 ? "…" + text.slice(at - 30) : text).slice(0, 160) });
    }
    return [...found].map(([rel, lines]) => ({ rel, lines }));
  }

  name(rel, add) {
    const k = key(isNote(rel) ? noteName(rel) : rel.split("/").pop());
    const list = this.byName.get(k) ?? [];
    const next = add ? (list.includes(rel) ? list : [...list, rel]) : list.filter(f => f !== rel);
    if (next.length) this.byName.set(k, next); else this.byName.delete(k);
  }

  setAliases(rel, list) {
    for (const [k, notes] of this.alias) {
      const left = notes.filter(n => n !== rel);
      if (left.length) this.alias.set(k, left); else this.alias.delete(k);
    }
    for (const a of list) this.alias.set(key(a), [...(this.alias.get(key(a)) ?? []), rel]);
  }

  // Changed paths from the watch (absolute). Returns whether anything in the index moved.
  async update(paths, readNote) {
    let changed = false;
    const listed = new Map();
    for (const abs of paths) {
      const rel = this.rel(abs);
      if (rel === "") { await this.scan(); return true; }
      if (!rel || hidden(rel)) continue;
      // After "note" became "Note" the disk still answers to the old name: what it lists counts.
      const dir = dirOf(rel);
      if (!listed.has(dir)) listed.set(dir, await fs.readdir(dir ? this.abs(dir) : this.root).then(l => new Set(l.map(n => n.normalize("NFC"))), () => null));
      const named = listed.get(dir)?.has(rel.split("/").pop()) ?? true;
      const text = named && isNote(rel) ? await readNote(abs) : null;
      const exists = !named ? false : text !== null || (!isNote(rel) && (await exec("/bin/test", ["-f", abs]).catch(() => ({ code: 1 }))).code === 0);
      if (!exists) {
        if (named && (await exec("/bin/test", ["-d", abs]).catch(() => ({ code: 1 }))).code === 0) {
          if (this.dirs.has(rel)) continue;
          await this.scan(); // A new folder may have come with files in it.
          return true;
        }
        // A folder that went away takes its files with it.
        const inside = f => f === rel || f.startsWith(rel + "/");
        const gone = [...this.files].filter(inside), folders = [...this.dirs].filter(inside);
        for (const d of folders) this.dirs.delete(d);
        if (folders.length) changed = true;
        if (!gone.length) continue;
        for (const f of gone) { this.files.delete(f); this.out.delete(f); this.name(f, false); this.setAliases(f, []); }
        changed = true;
        continue;
      }
      if (!this.files.has(rel)) {
        this.files.add(rel); this.name(rel, true); changed = true;
        for (let d = dirOf(rel); d; d = dirOf(d)) this.dirs.add(d);
      }
      if (text !== null) {
        const links = linksIn(text);
        if (JSON.stringify(links) !== JSON.stringify(this.out.get(rel) ?? [])) {
          if (links.length) this.out.set(rel, links); else this.out.delete(rel);
          changed = true;
        }
        this.setAliases(rel, aliases(text));
      }
    }
    if (changed) { this.inbound = null; this.version++; }
    return changed;
  }

  // Where a link from `from` goes: a vault-relative file, or null when nothing matches.
  resolve(link, from) {
    const target = (link.target ?? "").replace(/\\$/, "").trim();
    if (!target) return from ?? null; // [[#Heading]]: this note.
    if (link.relative) {
      const near = normalize(`${dirOf(from ?? "")}/${target}`);
      for (const c of [near, near && `${near}.md`]) if (c && this.files.has(c)) return c;
    }
    const path = normalize(target.replace(/^\//, ""));
    if (!path) return null;
    // "photo.png" is that file, and "v1.2" the note v1.2.md when there is no such file.
    for (const file of /\.md$/i.test(path) ? [path] : [path, `${path}.md`]) {
      const want = key(file), named = this.byName.get(key(isNote(file) ? noteName(file) : file.split("/").pop())) ?? [];
      const hits = named.filter(f => isNote(f) === isNote(file) && (key(f) === want || key(f).endsWith("/" + want)));
      // "/note" is the one at the top.
      const top = target.startsWith("/") ? hits.filter(f => key(f) === want) : [];
      if (hits.length) return top[0] ?? pick(hits, from);
    }
    return path.includes("/") ? null : pick(this.alias.get(key(path.replace(/\.md$/i, ""))) ?? [], from);
  }

  // The notes that link to `rel`: [{source, line}], one entry per link.
  backlinks(rel) {
    if (!this.inbound) {
      this.inbound = new Map();
      for (const [source, links] of this.out) {
        for (const l of links) {
          const to = this.resolve(l, source);
          if (!to || to === source) continue;
          if (!this.inbound.has(to)) this.inbound.set(to, []);
          this.inbound.get(to).push({ source, line: l.line });
        }
      }
    }
    return this.inbound.get(rel) ?? [];
  }

  // A raw wikilink ("Note#Heading|Alias") from the reading view.
  resolveRaw(raw, from) {
    const link = splitLink(raw);
    return { link, to: this.resolve(link, from) };
  }
}

// Obsidian's tie-break: the same folder as the linking note, then the shortest path.
function pick(hits, from) {
  if (hits.length <= 1) return hits[0] ?? null;
  const here = dirOf(from ?? "");
  return [...hits].sort((a, b) => (dirOf(b) === here) - (dirOf(a) === here) || a.split("/").length - b.split("/").length || a.length - b.length)[0];
}
