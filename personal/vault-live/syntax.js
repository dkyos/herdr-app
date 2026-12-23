// Obsidian's inline syntax for CodeMirror's Markdown parser, and the block structures the
// editor draws as a whole. Nothing here changes the text.

const wiki = (name, before, open) => ({
  defineNodes: [name],
  parseInline: [{
    name, before,
    parse(cx, next, pos) {
      if (next !== open.charCodeAt(0) || cx.slice(pos, Math.min(cx.end, pos + open.length)) !== open) return -1;
      const rest = cx.slice(pos + open.length, cx.end), end = rest.indexOf("]]");
      if (end < 1 || /[\n\]]/.test(rest.slice(0, end))) return -1;
      return cx.addElement(cx.elt(name, pos, pos + open.length + end + 2));
    },
  }],
});

const MARK = { resolve: "Highlight", mark: "HighlightMark" };
const TAG = /^#[\p{L}\p{N}_/-]*[\p{L}_][\p{L}\p{N}_/-]*/u;

// A list mark with nothing after it yet, right under a line of text. Markdown itself takes "-"
// there as an underline that makes the line above a heading, and the others as plain text;
// Obsidian starts the list as soon as the space is typed.
const NEW_ITEM = /^(?:-|[-*+][ \t]+|\d{1,9}[.)][ \t]+)$/;

export const obsidian = [
  { parseBlock: [{ name: "NewItem", endLeaf: (cx, line) => NEW_ITEM.test(line.text.slice(line.pos)) }] },
  wiki("WikiLink", "Link", "[["),
  wiki("WikiEmbed", "Image", "![["),
  {
    defineNodes: ["Highlight", "HighlightMark"],
    parseInline: [{
      name: "Highlight", after: "Emphasis",
      parse(cx, next, pos) {
        if (next !== 61 || cx.char(pos + 1) !== 61 || cx.char(pos + 2) === 61) return -1;
        return cx.addDelimiter(MARK, pos, pos + 2, !/\s|^$/.test(cx.slice(pos + 2, Math.min(cx.end, pos + 3))), pos > cx.offset && !/\s/.test(cx.slice(pos - 1, pos)));
      },
    }],
  },
  {
    defineNodes: ["Tag"],
    parseInline: [{
      name: "Tag",
      parse(cx, next, pos) {
        if (next !== 35 || (pos > cx.offset && !/\s/.test(cx.slice(pos - 1, pos)))) return -1;
        const m = TAG.exec(cx.slice(pos, cx.end));
        return m ? cx.addElement(cx.elt("Tag", pos, pos + m[0].length)) : -1;
      },
    }],
  },
];

// "Note#Heading|Shown" → what is shown, and where that starts in the raw text.
export function shownPart(raw) {
  const bar = raw.search(/\\?\|/);
  if (bar >= 0) {
    const at = bar + (raw[bar] === "\\" ? 2 : 1);
    if (raw.slice(at).trim()) return { at, target: raw.slice(0, bar) };
  }
  return { at: 0, target: bar >= 0 ? raw.slice(0, bar) : raw };
}

// The cells of a table row: [{from, to}] around each cell's trimmed text, relative to the line.
export function cells(line) {
  const out = [];
  let i = line.search(/\S/);
  if (i < 0) return out;
  if (line[i] === "|") i++;
  let start = i, code = false;
  const push = end => {
    let a = start, b = end;
    while (a < b && /\s/.test(line[a])) a++;
    while (b > a && /\s/.test(line[b - 1])) b--;
    // An empty cell: write after one space, when there is one.
    if (a === b) a = b = Math.min(start + 1, end);
    out.push({ from: a, to: b });
  };
  for (; i < line.length; i++) {
    if (line[i] === "\\") { i++; continue; }
    if (line[i] === "`") code = !code && line.indexOf("`", i + 1) > 0;
    // GitHub and Obsidian split at a bar even inside code, unless it is escaped.
    if (line[i] === "|") { push(i); start = i + 1; }
  }
  if (line.slice(start).trim()) push(line.length);
  return out;
}

const DELIMITER = /^\s{0,3}\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const FENCE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;

// Front matter and tables, by line number (1-based, inclusive).
export function structures(doc) {
  const out = { front: null, tables: [] };
  let n = 1;
  const text = i => doc.line(i).text.replace(/\r$/, "");
  if (doc.lines > 1 && text(1) === "---") {
    for (let i = 2; i <= doc.lines; i++) {
      if (/^---[ \t]*$/.test(text(i))) { out.front = { from: 1, to: i }; n = i + 1; break; }
    }
  }
  let fence = null;
  for (; n <= doc.lines; n++) {
    const line = text(n), f = FENCE.exec(line);
    if (fence) { if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) fence = null; continue; }
    if (f) { fence = f[1]; continue; }
    if (n < doc.lines && line.includes("|") && !/^\s*>/.test(line) && !/^ {4}|^\t/.test(line)) {
      const under = text(n + 1);
      if (under.includes("-") && DELIMITER.test(under) && cells(line).length === cells(under).length) {
        let to = n + 1;
        while (to < doc.lines && text(to + 1).trim() && text(to + 1).includes("|")) to++;
        out.tables.push({ from: n, to });
        n = to;
      }
    }
  }
  return out;
}

