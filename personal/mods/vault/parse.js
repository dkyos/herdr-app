// Obsidian-flavoured Markdown, read the way a vault means it: [[wikilinks]] (with #heading and
// |alias), ![[embeds]], relative [text](note.md) links, front matter and headings. Pure functions:
// no host calls, so the index and the view share them.

const WIKI = /(!?)\[\[([^\]\n]+?)\]\]/g;
// Its path may be in <>, have (parentheses), and be followed by a "title".
const MDLINK = /(!?)\[([^\]\n]*)\]\((<[^<>\n]*>|(?:[^()\s]|\([^()\s]*\))+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\)/g;
const FENCE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;

// "folder/Note#Heading|Shown" → {target: "folder/Note", heading: "Heading", alias: "Shown"}.
export function splitLink(raw) {
  let s = raw, alias = null, heading = null;
  const bar = s.search(/\\?\|/);
  if (bar >= 0) {
    alias = s.slice(s[bar] === "\\" ? bar + 2 : bar + 1).trim() || null;
    s = s.slice(0, bar);
  }
  const hash = s.indexOf("#");
  if (hash >= 0) {
    heading = s.slice(hash + 1).trim() || null;
    s = s.slice(0, hash);
  }
  return { target: s.trim(), heading, alias };
}

// Front matter: [body start offset, the YAML text] ("" and 0 when there is none).
export function frontMatter(text) {
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) return { yaml: "", end: 0 };
  const m = /\r?\n---[ \t]*(\r?\n|$)/.exec(text.slice(3));
  if (!m) return { yaml: "", end: 0 };
  return { yaml: text.slice(text.indexOf("\n") + 1, 3 + m.index), end: 3 + m.index + m[0].length };
}

// The note's aliases from its front matter ("aliases: [a, b]" or a "- a" list).
export function aliases(text) {
  const { yaml } = frontMatter(text);
  if (!yaml) return [];
  const lines = yaml.split(/\r?\n/);
  const i = lines.findIndex(l => /^(aliases|alias):/.test(l));
  if (i < 0) return [];
  const clean = s => s.trim().replace(/^["']|["']$/g, "").trim();
  const inline = lines[i].replace(/^(aliases|alias):/, "").trim();
  if (inline) return inline.replace(/^\[|\]$/g, "").split(",").map(clean).filter(Boolean);
  const out = [];
  for (const l of lines.slice(i + 1)) {
    const m = /^\s*-\s+(.*)$/.exec(l);
    if (!m) break;
    out.push(clean(m[1]));
  }
  return out.filter(Boolean);
}

// Each line, with its UTF-16 start offset and whether it is inside a fenced code block.
function* lines(text) {
  let at = 0, open = null;
  for (const line of text.split("\n")) {
    const was = open, [, marks, rest] = FENCE.exec(line.replace(/\r$/, "")) ?? [];
    // Closed by the same marks, as many at least, and nothing after them.
    if (open) { if (marks && marks[0] === open[0] && marks.length >= open.length && !rest.trim()) open = null; }
    else if (marks && !(marks[0] === "`" && rest.includes("`"))) open = marks;
    yield { line, at, code: Boolean(was || open) };
    at += line.length + 1;
  }
}

// Inline `code` blanked out (same length), so links inside it aren't links.
const blankCode = line => line.replace(/`[^`\n]*`/g, s => " ".repeat(s.length));

// The links a note makes: [{target, heading, alias, embed, line}] (line is 1-based).
export function linksIn(text) {
  const out = [];
  let n = 0;
  for (const { line, code } of lines(text)) {
    n++;
    if (code) continue;
    const plain = blankCode(line);
    for (const m of plain.matchAll(WIKI)) out.push({ ...splitLink(m[2]), embed: m[1] === "!", line: n });
    for (const m of plain.matchAll(MDLINK)) {
      const dest = mdTarget(m[3]);
      if (dest) out.push({ ...dest, alias: m[2] || null, embed: m[1] === "!", line: n });
    }
  }
  return out;
}

// A [text](dest) destination that points into the vault, or null for a URL or an anchor.
export function mdTarget(dest) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(dest) || dest.startsWith("#")) return null;
  let s = dest.replace(/^<|>$/g, "");
  try { s = decodeURIComponent(s); } catch {}
  const { target, heading } = splitLink(s);
  return target ? { target, heading, relative: true } : null;
}

// The text with its links' targets changed: `change(link)` answers the new target, or nothing to
// leave a link alone. Everything else, a link's heading and shown name too, stays as it is.
export function relink(text, change) {
  return [...lines(text)].map(({ line, code }) => {
    if (code) return line;
    const plain = blankCode(line), edits = [];
    for (const m of plain.matchAll(WIKI)) {
      const raw = m[2], end = raw.search(/\\?\||#/), part = end < 0 ? raw : raw.slice(0, end), to = change(splitLink(raw));
      if (to != null && part.trim()) edits.push([m.index + m[1].length + 2 + part.search(/\S/), part.trim().length, to]);
    }
    for (const m of plain.matchAll(MDLINK)) {
      const dest = m[3], link = mdTarget(dest), to = link && change(link);
      if (to == null) continue;
      const lt = dest.startsWith("<") ? 1 : 0, hash = dest.indexOf("#");
      const end = hash >= 0 ? hash : dest.length - (dest.endsWith(">") ? 1 : 0);
      edits.push([m.index + m[1].length + m[2].length + 3 + lt, end - lt, to.replace(/[ %()#<>|]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)]);
    }
    let out = "", at = 0;
    for (const [from, length, to] of edits.sort((a, b) => a[0] - b[0])) {
      if (from < at) continue;
      out += line.slice(at, from) + to;
      at = from + length;
    }
    return out + line.slice(at);
  }).join("\n");
}

// Headings outside code: [{level, text, at}] (at: UTF-16 offset of the line).
export function headings(text) {
  const out = [];
  const start = frontMatter(text).end;
  for (const { line, at, code } of lines(text)) {
    if (code || at < start) continue;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) out.push({ level: m[1].length, text: m[2], at });
  }
  return out;
}

// The text around a 1-based line, for a backlink's preview.
export function lineAt(text, n) {
  const line = text.split("\n")[n - 1] ?? "";
  return line.trim().replace(/^[-*+>]\s+|^#{1,6}\s+/, "").slice(0, 220);
}

// A line's inline Obsidian syntax as Markdown: wikilinks become clickable "vault:" links (⁺: no
// such note yet), inline embeds links, ==marks== highlighted, #tags clickable, %%comments%% gone.
// Inline code stays as it is. `exists(link)` says whether a link resolves.
export function inlineMarkdown(line, exists) {
  return line.split(/(`[^`\n]*`)/).map((part, i) => i % 2 ? part : part
    .replace(/%%[^%]*%%/g, "")
    .replace(/(^|\s)#([\p{L}\p{N}_/-]*[\p{L}_][\p{L}\p{N}_/-]*)/gu, (_m, gap, tag) => `${gap}[#${md(tag)}](vault-tag:${encodeURIComponent(tag)})`)
    .replace(WIKI, (_m, _bang, raw) => {
      const link = splitLink(raw);
      const shown = link.alias || (link.heading ? `${link.target || ""}${link.target ? " > " : ""}${link.heading}` : link.target);
      return `[${md(shown)}${exists(link) ? "" : " ⁺"}](vault:${encodeURIComponent(raw.replace(/\\\|/g, "|"))})`;
    })
    .replace(/==([^=\n]+)==/g, "<mark>$1</mark>")).join("");
}

// The front matter's properties: [[key, [values]]].
export function properties(text) {
  const out = [];
  const clean = s => s.trim().replace(/^(["'])(.*)\1$/, "$2");
  for (const line of frontMatter(text).yaml.split(/\r?\n/)) {
    const item = /^\s*-\s+(.*)$/.exec(line), pair = /^([^\s:#][^:]*):\s*(.*)$/.exec(line);
    if (item && out.length) out[out.length - 1][1].push(clean(item[1]));
    else if (pair) {
      const v = pair[2].trim();
      out.push([pair[1].trim(), /^\[.*\]$/.test(v) ? v.slice(1, -1).split(",").map(clean).filter(Boolean) : v ? [clean(v)] : []]);
    }
  }
  return out;
}

const CALLOUT = /^\s{0,3}>\s*\[!([\w-]+)\]([+-]?)\s*(.*)$/;
const WIKI_EMBED = /^\s*!\[\[([^\]\n]+?)\]\]\s*$/;
const MD_IMAGE = /^\s*!\[([^\]\n]*)\]\((<[^<>]*>|(?:[^()<>]|\([^()]*\))+?)(?:\s+(?:"[^"]*"|'[^']*'))?\)\s*$/;
export const IMAGE = /\.(png|jpe?g|gif|webp|svg|bmp)$/i;

// The note as the reading view draws it, block by block:
// {kind: "md", text} | {kind: "heading", level, text, n} | {kind: "callout", type, fold, title, body}
// | {kind: "embed", link} (a line that is one embed). Everything else stays Markdown.
export function blocks(text, exists) {
  const out = [];
  let run = [];
  const flush = () => { if (run.some(l => l.trim())) out.push({ kind: "md", text: run.join("\n") }); run = []; };
  const all = [...lines(text.slice(frontMatter(text).end).replace(/\r\n/g, "\n"))];
  let n = 0;
  for (let i = 0; i < all.length; i++) {
    const { line, code } = all[i];
    if (code) { run.push(line); continue; }
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) { flush(); out.push({ kind: "heading", level: heading[1].length, text: inlineMarkdown(heading[2], exists), n: n++ }); continue; }
    const callout = CALLOUT.exec(line);
    if (callout) {
      flush();
      const body = [];
      while (i + 1 < all.length && /^\s{0,3}>/.test(all[i + 1].line)) body.push(all[++i].line.replace(/^\s{0,3}>\s?/, ""));
      out.push({ kind: "callout", type: callout[1].toLowerCase(), fold: callout[2], title: callout[3], body: body.join("\n") });
      continue;
    }
    const wiki = WIKI_EMBED.exec(line), image = wiki ? null : MD_IMAGE.exec(line);
    if (wiki) { flush(); out.push({ kind: "embed", link: splitLink(wiki[1]) }); continue; }
    const dest = image && mdTarget(image[2]);
    if (dest && IMAGE.test(dest.target)) { flush(); out.push({ kind: "embed", link: { ...dest, alias: image[1] || null } }); continue; }
    // Obsidian keeps a single line break; Markdown would join the lines.
    const next = all[i + 1];
    const hard = line.trim() && next && !next.code && next.line.trim() && !/^\s*[|<]/.test(line) && !/^\s*([|<]|=+\s*$|-+\s*$)/.test(next.line);
    run.push(inlineMarkdown(line, exists) + (hard ? "  " : ""));
  }
  flush();
  return out;
}

// The part of a note under one heading, for ![[Note#Heading]].
export function section(text, heading) {
  const all = headings(text);
  const i = all.findIndex(h => h.text.toLowerCase() === heading.toLowerCase());
  if (i < 0) return "";
  const end = all.slice(i + 1).find(h => h.level <= all[i].level);
  return text.slice(all[i].at, end?.at);
}

const md = s => String(s).replace(/([\[\]\\*_`])/g, "\\$1");
