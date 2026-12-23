// The vault mod's live editor: a note edited as it is drawn, as in Obsidian's live preview.
// CodeMirror holds the note's Markdown itself; everything else is decoration over it, so a
// line nobody edits stays as it was, byte for byte. Marks show where the cursor is.
//
// Talks to the mod (main.js) in JSON: `send` out, `window.herdrReceive` in. It reads no files:
// pictures, links and suggestions are asked for.
import { EditorState, StateField, StateEffect, Annotation, Facet, EditorSelection, Text } from "@codemirror/state";
import { EditorView, ViewPlugin, Decoration, WidgetType, keymap, drawSelection, dropCursor, placeholder } from "@codemirror/view";
import { history, historyKeymap, defaultKeymap, indentMore, indentLess, insertTab, undo, redo, cursorCharLeft, cursorCharRight, cursorLineUp, cursorLineDown } from "@codemirror/commands";
import { markdown, markdownLanguage, insertNewlineContinueMarkupCommand, deleteMarkupBackward } from "@codemirror/lang-markdown";
import { syntaxTree, ensureSyntaxTree, indentUnit } from "@codemirror/language";
import { search, searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { autocompletion, completionKeymap } from "@codemirror/autocomplete";
import { obsidian, shownPart, cells, structures } from "./syntax.js";

const send = message => window.webkit?.messageHandlers?.herdr?.postMessage(JSON.stringify(message));
// A press here also closes what the app has open beside the page.
addEventListener("pointerdown", () => send({ t: "press" }), true);
const words = { properties: "Properties", missing: "“{name}” isn't in the vault", source: "Edit as Markdown", row: "Add a row", empty: "Write something…" };
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

const refresh = StateEffect.define();
const remote = Annotation.define();
const note = Facet.define({ combine: v => v[0] ?? { title: "", embed: false } });

// ── What the page asks the mod for ──────────────────────────────────────────

const links = new Map();   // raw link → is there such a note?
const media = new Map();   // embed's raw link → {src} | {text, title} | {missing}
let asked = { links: new Set(), media: new Set() }, askTimer = null;
const waiting = new Map(); // completion requests
let requests = 0;

function ask(kind, key) {
  if ((kind === "links" ? links : media).has(key) || asked[kind].has(key)) return;
  asked[kind].add(key);
  askTimer ??= setTimeout(() => {
    askTimer = null;
    send({ t: "ask", id: docId, links: [...asked.links].filter(k => !links.has(k)), media: [...asked.media].filter(k => !media.has(k)) });
  }, 30);
}

// ── Where the cursor is ─────────────────────────────────────────────────────

// Marks are shown where the person is working, and nowhere when the editor isn't in use.
const focused = StateField.define({
  create: () => false,
  update: (v, tr) => { for (const e of tr.effects) if (e.is(setFocused)) v = e.value; return v; },
});
const setFocused = StateEffect.define();
const touches = (state, from, to) => state.field(focused, false) && state.selection.ranges.some(r => r.from <= to && r.to >= from);
const onLines = (state, from, to) => touches(state, state.doc.lineAt(from).from, state.doc.lineAt(Math.min(to, state.doc.length)).to);

// ── Widgets ─────────────────────────────────────────────────────────────────

class Bullet extends WidgetType {
  eq() { return true; }
  toDOM() { return el("span", "bullet", "•"); }
}

class Rule extends WidgetType {
  eq() { return true; }
  toDOM() { return el("span", "rule"); }
  ignoreEvent() { return false; }
}

class Check extends WidgetType {
  constructor(on) { super(); this.on = on; }
  eq(o) { return o.on === this.on; }
  toDOM(view) {
    const box = el("input", "check");
    box.type = "checkbox";
    box.checked = this.on;
    box.onmousedown = e => {
      e.preventDefault();
      if (view.state.readOnly) return;
      const at = view.posAtDOM(box), text = view.state.sliceDoc(at, at + 3);
      if (/^\[.\]$/.test(text)) view.dispatch({ changes: { from: at + 1, to: at + 2, insert: text[1] === " " ? "x" : " " }, userEvent: "input" });
    };
    box.onclick = e => e.preventDefault();
    return box;
  }
  ignoreEvent() { return true; }
}

class Label extends WidgetType {
  constructor(text, cls) { super(); this.text = text; this.cls = cls; }
  eq(o) { return o.text === this.text && o.cls === this.cls; }
  toDOM() { return el("span", this.cls, this.text); }
  ignoreEvent() { return false; }
}

class Title extends WidgetType {
  constructor(text) { super(); this.text = text; }
  eq(o) { return o.text === this.text; }
  toDOM() { return el("div", "title", this.text); }
  ignoreEvent() { return true; }
}

class Properties extends WidgetType {
  constructor(yaml) { super(); this.yaml = yaml; }
  eq(o) { return o.yaml === this.yaml; }
  toDOM(view) {
    const box = el("div", "props");
    box.append(el("div", "props-title", words.properties));
    const clean = s => s.trim().replace(/^(["'])(.*)\1$/, "$2");
    const rows = [];
    for (const line of this.yaml.split(/\r?\n/)) {
      const item = /^\s*-\s+(.*)$/.exec(line), pair = /^([^\s:#][^:]*):\s*(.*)$/.exec(line);
      if (item && rows.length) rows[rows.length - 1][1].push(clean(item[1]));
      else if (pair) {
        const v = pair[2].trim();
        rows.push([pair[1].trim(), /^\[.*\]$/.test(v) ? v.slice(1, -1).split(",").map(clean).filter(Boolean) : v ? [clean(v)] : []]);
      }
    }
    for (const [key, values] of rows) {
      const row = el("div", "prop"), list = el("div", "prop-values");
      row.append(el("div", "prop-key", key), list);
      const pills = values.length > 1 || /^(tags?|aliases|cssclasses)$/.test(key);
      for (const v of values) list.append(el("span", pills ? "pill" : "", v));
      box.append(row);
    }
    // A click edits them as they are written.
    box.onmousedown = e => {
      e.preventDefault();
      if (view.state.readOnly) return;
      view.dispatch({ selection: { anchor: Math.min(4, view.state.doc.length) } });
      view.focus();
    };
    return box;
  }
  ignoreEvent() { return true; }
}

class Embed extends WidgetType {
  constructor(raw, width, found) { super(); this.md = raw.startsWith("md:"); this.raw = raw.replace(/^md:/, ""); this.width = width; this.found = found; }
  open(newTab) { if (this.md) send({ t: "follow", url: this.raw, newTab }); else follow(this.raw, newTab); }
  eq(o) { return o.raw === this.raw && o.width === this.width && o.found === this.found; }
  toDOM(view) {
    const f = this.found, name = shownPart(this.raw).target.replace("#", " > ");
    if (f?.src) {
      const img = el("img", "picture");
      img.src = f.src;
      img.alt = name;
      if (this.width) img.style.width = `${this.width}px`;
      img.onload = () => view.requestMeasure();
      return img;
    }
    const box = el("span", f?.missing ? "embed missing" : "embed");
    if (f?.text != null && !view.state.facet(note).embed) {
      const head = el("div", "embed-title", name);
      head.onmousedown = e => { e.preventDefault(); e.stopPropagation(); this.open(e.metaKey); };
      const body = el("div", "embed-body");
      box.append(head, body);
      box.inner = new EditorView({ parent: body, state: EditorState.create({ doc: f.text, extensions: [drawing, EditorState.readOnly.of(true), EditorView.editable.of(false), note.of({ title: "", embed: true })] }) });
      return box;
    }
    box.textContent = f?.missing ? words.missing.replace("{name}", name) : name;
    if (!f?.missing) box.onmousedown = e => { if (!e.altKey) { e.preventDefault(); this.open(e.metaKey); } };
    return box;
  }
  destroy(dom) { dom.inner?.destroy(); }
  ignoreEvent(e) { return !(e.type === "mousedown" && this.found?.src); }
}

// Inline Markdown in a table cell, drawn while the cell isn't being edited.
function inline(into, text) {
  const PART = /\\([\\`*_{}[\]()#+.!|~=-])|`([^`]+)`|\*\*(.+?)\*\*|~~(.+?)~~|==(.+?)==|\*([^*\s][^*]*?)\*|!?\[\[([^\]]+)\]\]|\[([^\]]*)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>|]+)|<br\s*\/?>/g;
  let at = 0;
  const nest = (tag, cls, s) => { const e = el(tag, cls); inline(e, s); into.append(e); };
  for (const m of text.matchAll(PART)) {
    into.append(text.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[1]) into.append(m[1]);
    else if (m[2]) into.append(el("code", "code", m[2]));
    else if (m[3]) nest("strong", "strong", m[3]);
    else if (m[4]) nest("s", "", m[4]);
    else if (m[5]) nest("mark", "mark", m[5]);
    else if (m[6]) nest("em", "em", m[6]);
    else if (m[7]) {
      const { at: from, target } = shownPart(m[7]), a = el("span", "link", from ? m[7].slice(from) : target.replace("#", " > "));
      a.dataset.wiki = m[7].replace(/\\\|/g, "|");
      into.append(a);
    } else if (m[9]) { const a = el("span", "link", m[8] || m[9]); a.dataset.url = m[9]; into.append(a); }
    else if (m[10]) { const a = el("span", "link", m[10]); a.dataset.url = m[10]; into.append(a); }
    else into.append(el("br"));
  }
  into.append(text.slice(at));
}

// Goes into a table's cell with the cursor at the end of its text.
function enter(td) {
  if (!td) return false;
  td.focus();
  const s = getSelection();
  s.selectAllChildren(td);
  s.collapseToEnd();
  return true;
}

// A table whose cells are edited in place. Each edit replaces that cell's text only; the row's
// own spacing and every other row stay as written.
class Table extends WidgetType {
  constructor(source, from) { super(); this.source = source; this.from = from; }
  eq(o) { return o.source === this.source && o.from === this.from; }

  rows() {
    let at = this.from;
    return this.source.split("\n").map(line => {
      const row = cells(line.replace(/\r$/, "")).map(c => ({ from: at + c.from, to: at + c.to, text: line.slice(c.from, c.to) }));
      row.start = at;
      row.end = at + line.replace(/\r$/, "").length;
      at += line.length + 1;
      return row;
    });
  }

  toDOM(view) {
    const wrap = el("div", "table-wrap"), table = el("table");
    const tools = el("div", "table-tools");
    const tool = (text, title, run) => {
      const b = el("button", "", text);
      b.title = title;
      b.onmousedown = e => { e.preventDefault(); e.stopPropagation(); run(); };
      tools.append(b);
    };
    if (!view.state.readOnly) {
      tool("+", words.row, () => wrap.widget.addRow(view, wrap));
      tool("</>", words.source, () => {
        document.activeElement?.blur?.();
        view.dispatch({ selection: { anchor: wrap.widget.from + 1 }, scrollIntoView: true });
        view.focus();
      });
    }
    wrap.append(table, tools);
    this.fill(wrap, view);
    return wrap;
  }

  updateDOM(wrap, view) { this.fill(wrap, view); return true; }

  // Draws the cells, leaving alone the one being typed in.
  fill(wrap, view) {
    wrap.widget = this;
    const [head, rule, ...body] = this.rows(), table = wrap.firstChild, all = [head, ...body];
    const align = (rule ?? []).map(c => /^:-*:$/.test(c.text) ? "center" : /-:$/.test(c.text) ? "right" : "");
    while (table.rows.length > all.length) table.deleteRow(-1);
    all.forEach((row, r) => {
      const tr = table.rows[r] ?? table.insertRow();
      while (tr.cells.length > head.length) tr.deleteCell(-1);
      for (let c = 0; c < head.length; c++) {
        let td = tr.cells[c];
        if (!td) { td = document.createElement(r ? "td" : "th"); tr.append(td); this.wire(td, wrap, view); }
        td.at = [r, c];
        td.style.textAlign = align[c] || "";
        const text = row[c]?.text ?? "";
        if (td === document.activeElement || td.text === text) continue;
        td.text = text;
        td.replaceChildren();
        inline(td, text);
      }
    });
  }

  cell(at) { const [r, c] = at, rows = this.rows(); rows.splice(1, 1); return { row: rows[r], cell: rows[r]?.[c], c }; }

  wire(td, wrap, view) {
    if (view.state.readOnly) return;
    td.contentEditable = "plaintext-only";
    td.spellcheck = false;
    const shown = () => td.innerText.replace(/\n$/, "").replace(STRAY, "");
    // Only what was typed here: the text drawn in it may be older than the note's.
    const commit = () => {
      if (td.composing || !td.typed) return;
      const { row, cell, c } = wrap.widget.cell(td.at);
      if (!row) return;
      // What a cell can't hold as it is: a new line, and a bar that isn't escaped.
      const text = shown().replace(/\r?\n/g, "<br>").replace(/(\\.)|\|/g, (m, kept) => kept ?? "\\|").trim();
      td.typed = false;
      if (text === (cell?.text ?? "")) return;
      td.text = text;
      let from, to, insert = text;
      if (cell) {
        ({ from, to } = cell);
        // A backslash at the end would escape the bar after it.
        if (/(^|[^\\])(\\\\)*\\$/.test(text) && view.state.sliceDoc(to, to + 1) === "|") insert += " ";
        // An empty cell at a side without a bar would be no cell at all.
        if (!text && c === 0 && !view.state.sliceDoc(row.start, from).trim()) insert = "|  ";
        else if (!text && c === row.length - 1 && !view.state.sliceDoc(to, row.end).trim()) insert = " |";
        if (from === to) {
          if (view.state.sliceDoc(from - 1, from) === "|") insert = ` ${insert}`;
          if (view.state.sliceDoc(to, to + 1) === "|") insert += " ";
        }
      } else {
        // A short row: give it the cells up to this one.
        from = to = row.end;
        const closed = /(^|[^\\])\|\s*$/.test(view.state.sliceDoc(row.start, row.end));
        insert = `${closed ? "" : " |"}${"  |".repeat(Math.max(0, c - row.length))} ${text} |`;
      }
      view.dispatch({ changes: { from, to, insert }, userEvent: "input.type" });
    };
    // What is still being composed too: the note is about to be saved or left.
    td.handOver = () => { const composing = td.composing; td.composing = false; commit(); td.composing = composing; };
    td.addEventListener("compositionstart", () => { td.composing = true; });
    td.addEventListener("compositionend", () => { td.composing = false; commit(); });
    td.addEventListener("input", () => { td.typed = true; commit(); });
    td.addEventListener("beforeinput", e => {
      if (e.inputType === "insertText" && e.data && !e.data.replace(STRAY, "")) e.preventDefault();
      // Enter pressed while Korean is composed comes only as this.
      if ((e.inputType === "insertParagraph" || e.inputType === "insertLineBreak") && !td.shift) {
        e.preventDefault();
        setTimeout(() => act("Enter", false));
      }
    });
    td.addEventListener("mousedown", e => {
      const link = e.target.closest?.(".link");
      if (link && document.activeElement !== td) { e.preventDefault(); followElement(link, e.metaKey); }
      e.stopPropagation();
    });
    td.addEventListener("focus", () => {
      send({ t: "focus" });
      td.typed = false;
      const text = wrap.widget.cell(td.at).cell?.text ?? "";
      if (td.textContent !== text) {
        td.textContent = text;
        const s = getSelection();
        s.selectAllChildren(td);
        s.collapseToEnd();
      }
      td.text = null;
    });
    td.addEventListener("blur", () => {
      td.composing = false;
      commit();
      const text = wrap.widget.cell(td.at).cell?.text ?? "";
      td.text = text;
      td.replaceChildren();
      inline(td, text);
    });
    // Moves between the cells. Answers whether the key was one that does.
    const act = (key, shift) => {
      const [r, c] = td.at, table = wrap.firstChild;
      const go = (row, col) => enter(table.rows[row]?.cells[col]);
      const leave = after => {
        td.blur();
        const w = wrap.widget, end = w.from + w.source.length, insert = view.state.lineBreak;
        // With no line on that side there would be nowhere to type but in the table.
        if (after && end >= view.state.doc.length) view.dispatch({ changes: { from: end, insert }, selection: { anchor: end + 1 }, userEvent: "input" });
        else if (!after && w.from === 0) view.dispatch({ changes: { from: 0, insert }, selection: { anchor: 0 }, userEvent: "input" });
        else view.dispatch({ selection: { anchor: after ? end + 1 : w.from - 1 } });
        view.focus();
      };
      if (key === "Enter") { if (!go(r + 1, c)) { td.handOver(); wrap.widget.addRow(view, wrap, c); } }
      else if (key === "Tab") {
        const n = table.rows[0].cells.length, i = r * n + c + (shift ? -1 : 1);
        if (i >= 0 && !go(Math.floor(i / n), i % n)) wrap.widget.addRow(view, wrap, 0);
      } else if (key === "ArrowDown") { if (!go(r + 1, c)) leave(true); }
      else if (key === "ArrowUp") { if (!go(r - 1, c)) leave(false); }
      else if (key === "Escape") leave(true);
      else return false;
      return true;
    };
    td.addEventListener("keydown", e => {
      e.stopPropagation();
      td.shift = e.shiftKey;
      if (e.isComposing || e.keyCode === 229) {
        // The browser would go to the next cell in the text, not the one above or below.
        if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); setTimeout(() => act(e.key, false), 20); }
        return;
      }
      const mod = e.metaKey || e.ctrlKey;
      if (e.key === "Enter" && e.shiftKey) { appKey(e); return; }
      if (act(e.key, e.shiftKey)) {}
      else if (mod && letter(e) === "z") {
        commit();
        td.blur();
        (e.shiftKey ? redo : undo)(view);
        if (td.isConnected) enter(td); else view.focus();
      } else if ((e.key === "Home" || e.key === "End") && !mod && !e.altKey) getSelection().modify(e.shiftKey ? "extend" : "move", e.key === "Home" ? "backward" : "forward", "lineboundary");
      else { appKey(e); return; }
      e.preventDefault();
    });
  }

  addRow(view, wrap, col = 0) {
    const rows = this.rows(), n = rows[0].length;
    const end = this.from + this.source.length;
    const indent = /^\s*/.exec(this.source)[0];
    view.dispatch({ changes: { from: end, insert: view.state.lineBreak + indent + "|" + "  |".repeat(n) }, userEvent: "input" });
    // Drawn already, and at once: the next key belongs in the new row.
    enter(wrap.firstChild.rows[rows.length - 1]?.cells[col]);
  }

  ignoreEvent() { return true; }
}

// ── Drawing ─────────────────────────────────────────────────────────────────

const shape = StateField.define({
  create: s => structures(s.doc),
  update: (v, tr) => tr.docChanged ? structures(tr.newDoc) : v,
});

// Whole blocks: the title, the properties and tables.
const wholes = StateField.define({
  create: drawWholes,
  update: (v, tr) => tr.docChanged || tr.selection || tr.effects.length ? drawWholes(tr.state) : v.map(tr.changes),
  provide: f => EditorView.decorations.from(f),
});

function drawWholes(state) {
  const { front, tables } = state.field(shape), { title, embed } = state.facet(note), out = [];
  if (title) out.push(Decoration.widget({ widget: new Title(title), block: true, side: -2 }).range(0));
  if (front) {
    const from = state.doc.line(front.from).from, to = state.doc.line(front.to).to;
    if (embed) out.push(Decoration.replace({ block: true }).range(from, to));
    else if (!touches(state, from, to)) out.push(Decoration.replace({ widget: new Properties(state.sliceDoc(state.doc.line(front.from).to + 1, state.doc.line(front.to).from)), block: true }).range(from, to));
    else for (let n = front.from; n <= front.to; n++) out.push(Decoration.line({ class: "yaml" }).range(state.doc.line(n).from));
  }
  for (const t of tables) {
    const from = state.doc.line(t.from).from, to = state.doc.line(t.to).to;
    // doc.sliceString joins lines with \n whatever the note's line break, so offsets hold.
    if (!touches(state, from, to)) out.push(Decoration.replace({ widget: new Table(state.doc.sliceString(from, to), from), block: true }).range(from, to));
    else for (let n = t.from; n <= t.to; n++) out.push(Decoration.line({ class: "table-source" }).range(state.doc.line(n).from));
  }
  return Decoration.set(out, true);
}

const CALLOUT = /^(\s{0,3}>\s*)\[!([\w-]+)\]([+-]?)\s*/;
const COLORS = {
  blue: "note info todo abstract summary tldr", green: "tip hint important success check done",
  yellow: "question help faq warning caution attention", red: "failure fail missing danger error bug", purple: "example", gray: "quote cite",
};
const calloutColor = type => Object.keys(COLORS).find(c => COLORS[c].split(" ").includes(type)) ?? "blue";
const IMAGE = /\.(png|jpe?g|gif|webp|svg|bmp)$/i;

const hide = Decoration.replace({});
const mark = (cls, attributes) => Decoration.mark({ class: cls, attributes });
const MARKS = { StrongEmphasis: "strong", Emphasis: "em", Strikethrough: "strike", Highlight: "mark", InlineCode: "code" };
const INNER = new Set(["EmphasisMark", "StrikethroughMark", "HighlightMark"]);

function draw(view) {
  const { state } = view, { doc } = state, out = [], { front, tables } = state.field(shape);
  const skip = [front, ...tables].filter(Boolean).map(b => [doc.line(b.from).from, doc.line(b.to).to]);
  const line = (at, cls) => out.push(Decoration.line({ class: cls }).range(doc.lineAt(at).from));
  // What is hidden stays within its line: a view can't take a line break away.
  const put = (deco, from, to) => { if (to > from && (deco.spec.class || to <= doc.lineAt(from).to)) out.push(deco.range(from, to)); };
  const tree = ensureSyntaxTree(state, view.viewport.to, 40) ?? syntaxTree(state);
  const lined = new Set();

  for (const { from, to } of view.visibleRanges) {
    tree.iterate({ from, to, enter: node => {
      const { name, from: a, to: b } = node;
      if (skip.some(([x, y]) => a >= x && b <= y) && name !== "Document") return false;

      const h = /^(?:ATX|Setext)Heading(\d)$/.exec(name);
      if (h) { line(a, `h h${h[1]}`); return; }
      if (name === "HeaderMark") {
        if (onLines(state, a, b)) { put(mark("dim"), a, b); return; }
        const l = doc.lineAt(a);
        // "## " before the text, " ##" after it; a setext underline goes whole.
        put(hide, a === l.from || !doc.sliceString(l.from, a).trim() ? a : a - (/\s$/.test(doc.sliceString(l.from, a)) ? 1 : 0),
          !doc.sliceString(l.from, a).trim() && doc.sliceString(b, b + 1) === " " ? b + 1 : b);
        return;
      }
      if (MARKS[name]) {
        put(mark(MARKS[name]), a, b);
        if (name === "InlineCode" && !touches(state, a, b)) for (const m of node.node.getChildren("CodeMark")) put(hide, m.from, m.to);
        return;
      }
      if (INNER.has(name)) {
        const p = node.node.parent;
        put(touches(state, p.from, p.to) ? mark("dim") : hide, a, b);
        return;
      }
      if (name === "Escape") { if (!touches(state, a, b)) put(hide, a, a + 1); return; }
      if (name === "Tag") { put(mark("tag", { "data-tag": doc.sliceString(a + 1, b) }), a, b); return; }
      if (name === "WikiLink") {
        const raw = doc.sliceString(a + 2, b - 2), { at, target } = shownPart(raw);
        ask("links", raw);
        const cls = links.get(raw) === false ? "link missing" : "link";
        put(mark(cls, { "data-wiki": raw }), a, b);
        if (!touches(state, a, b)) {
          put(hide, a, a + 2 + at);
          if (!at && target.length < raw.length) put(hide, a + 2 + target.length, b); else put(hide, b - 2, b);
        }
        return false;
      }
      if (name === "WikiEmbed" || name === "Image") {
        let raw, width = null;
        if (name === "WikiEmbed") {
          raw = doc.sliceString(a + 3, b - 2);
          width = Number(/\|\s*(\d+)(?:x\d+)?\s*$/.exec(raw)?.[1]) || null;
        } else {
          const url = node.node.getChild("URL");
          if (!url) return false;
          raw = doc.sliceString(url.from, url.to).replace(/^<|>$/g, "");
          if (/^https?:/i.test(raw)) { if (!media.has(raw)) media.set(raw, { src: raw }); }
          else raw = `md:${raw}`;
        }
        if (touches(state, a, b)) { put(mark("dim"), a, b); return false; }
        ask("media", raw);
        put(Decoration.replace({ widget: new Embed(raw, width, media.get(raw)) }), a, b);
        return false;
      }
      if (name === "Link") {
        const url = node.node.getChild("URL"), marks = node.node.getChildren("LinkMark");
        if (!url || marks.length < 2) return;
        put(mark("link", { "data-url": doc.sliceString(url.from, url.to).replace(/^<|>$/g, "") }), a, b);
        if (!touches(state, a, b)) { put(hide, a, marks[0].to); put(hide, marks[1].from, b); }
        return;
      }
      if (name === "URL") {
        const p = node.node.parent?.name;
        if (p !== "Link" && p !== "Image" && p !== "LinkReference") put(mark("link", { "data-url": doc.sliceString(a, b) }), a, b);
        return;
      }
      if (name === "ListItem") {
        const l = doc.lineAt(a), task = node.node.getChild("Task")?.getChild("TaskMarker");
        const depth = (() => { let n = 0; for (let p = node.node.parent; p; p = p.parent) if (/List$/.test(p.name)) n++; return n; })();
        out.push(Decoration.line({ class: `li li${Math.min(depth, 6)}${task && /x/i.test(doc.sliceString(task.from, task.to)) ? " done" : ""}` }).range(l.from));
        return;
      }
      if (name === "ListMark") {
        const text = doc.sliceString(a, b), task = node.node.parent?.getChild("Task");
        if (task && !touches(state, a, b + 1)) { put(hide, a, Math.min(b + 1, task.from)); return; }
        if (/[-*+]/.test(text) && !touches(state, a, b)) out.push(Decoration.replace({ widget: new Bullet() }).range(a, b));
        else put(mark("dim"), a, b);
        return;
      }
      if (name === "TaskMarker") {
        if (!touches(state, a, b - 1)) out.push(Decoration.replace({ widget: new Check(doc.sliceString(a + 1, a + 2) !== " ") }).range(a, b));
        return;
      }
      if (name === "HorizontalRule") {
        if (!onLines(state, a, b)) out.push(Decoration.replace({ widget: new Rule() }).range(a, b));
        return;
      }
      if (name === "Blockquote" && node.node.parent?.name !== "Blockquote") {
        const first = doc.lineAt(a), last = doc.lineAt(b), c = CALLOUT.exec(first.text), color = c && calloutColor(c[2].toLowerCase());
        for (let n = first.number; n <= last.number; n++) {
          const l = doc.line(n);
          if (l.to < from || l.from > to || lined.has(n)) continue;
          lined.add(n);
          line(l.from, c ? `callout ${color}${n === first.number ? " callout-first" : ""}${n === last.number ? " callout-last" : ""}` : "quote");
        }
        if (c && !onLines(state, first.from, first.to)) {
          const at = first.from + c[0].length, type = c[2];
          if (at >= first.to) out.push(Decoration.replace({ widget: new Label(type[0].toUpperCase() + type.slice(1), "") }).range(first.from + c[1].length, first.to));
          else put(hide, first.from + c[1].length, at);
        }
        return;
      }
      if (name === "QuoteMark") {
        const l = doc.lineAt(a);
        put(onLines(state, a, b) ? mark("dim") : hide, a, b + (doc.sliceString(b, b + 1) === " " && b < l.to ? 1 : 0));
        return;
      }
      if (name === "FencedCode" || name === "CodeBlock") {
        const first = doc.lineAt(a), last = doc.lineAt(b), here = onLines(state, a, b);
        for (let n = first.number; n <= last.number; n++) {
          const l = doc.line(n);
          if (l.to >= from && l.from <= to) line(l.from, `fence${n === first.number ? " fence-first" : ""}${n === last.number ? " fence-last" : ""}`);
        }
        if (name === "FencedCode" && !here) {
          const info = node.node.getChild("CodeInfo"), marks = node.node.getChildren("CodeMark");
          const label = info ? doc.sliceString(info.from, info.to) : "";
          if (first.to > a) out.push(Decoration.replace({ widget: new Label(label, "lang") }).range(a, first.to));
          if (marks.length > 1 && last.number > first.number) put(hide, marks[1].from, marks[1].to);
        }
        return false;
      }
      if (name === "Comment" || name === "CommentBlock" || name === "HTMLTag" || name === "LinkReference") put(mark("dim"), a, b);
    } });
  }
  return Decoration.set(out, true);
}

const pieces = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = draw(view); }
  update(u) {
    if (u.docChanged || u.viewportChanged || u.selectionSet || u.transactions.some(t => t.effects.length) || syntaxTree(u.startState) !== syntaxTree(u.state)) this.decorations = draw(u.view);
  }
}, { decorations: p => p.decorations });

const drawing = [
  markdown({ base: markdownLanguage, extensions: obsidian, completeHTMLTags: false, pasteURLAsLink: true, addKeymap: false }),
  focused, shape, wholes, pieces, EditorView.lineWrapping,
];

// ── Links, keys and suggestions ─────────────────────────────────────────────

const follow = (raw, newTab) => send({ t: "follow", url: `vault:${encodeURIComponent(raw)}`, newTab: Boolean(newTab) });
function followElement(a, newTab) {
  const { wiki, url, tag } = a.dataset;
  if (wiki != null) follow(wiki, newTab);
  else if (tag != null) send({ t: "follow", url: `vault-tag:${encodeURIComponent(tag)}` });
  else if (url) send({ t: "follow", url, newTab: Boolean(newTab) });
}

const clicks = EditorView.domEventHandlers({
  mousedown(e, view) {
    if (e.button !== 0 || e.shiftKey || e.altKey) return false;
    const a = e.target.closest?.(".link, .tag");
    if (!a || !view.contentDOM.contains(a)) return false;
    // A link being edited (its marks are showing) takes the cursor; ⌘ follows it even so.
    const at = view.posAtDOM(a);
    if (!e.metaKey && touches(view.state, at, at + a.textContent.length)) return false;
    e.preventDefault();
    followElement(a, e.metaKey);
    return true;
  },
  focus: () => { send({ t: "focus" }); return false; },
});

// Keys the app acts on, which it doesn't get while the page has the keyboard.
// The Latin letter of a shortcut: with Korean input on, `key` is "ㅋ" where the shortcut is Z.
const letter = e => /^[a-z]$/i.test(e.key) ? e.key.toLowerCase() : /^Key([A-Z])$/.exec(e.code)?.[1].toLowerCase() ?? e.key;

function appKey(e) {
  if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
  const k = letter(e);
  if (k === "x") { document.execCommand("cut"); e.preventDefault(); return true; }
  if (!["o", "e", "s"].includes(k)) return false;
  e.preventDefault();
  post();
  send({ t: "key", key: `cmd-${k}` });
  return true;
}

const wrapWith = around => view => {
  view.dispatch(view.state.changeByRange(r => {
    const n = around.length, s = view.state;
    // **bold** isn't also italic, and ***both*** is each.
    const stars = Math.min(/\**$/.exec(s.sliceDoc(Math.max(0, r.from - 3), r.from))[0].length, /^\**/.exec(s.sliceDoc(r.to, r.to + 3))[0].length);
    if (n === 1 ? stars % 2 : stars >= 2) {
      return { changes: [{ from: r.from - n, to: r.from }, { from: r.to, to: r.to + n }], range: EditorSelection.range(r.from - n, r.to - n) };
    }
    return { changes: [{ from: r.from, insert: around }, { from: r.to, insert: around }], range: EditorSelection.range(r.from + n, r.to + n) };
  }), { userEvent: "input" });
  return true;
};

async function suggest(cx) {
  const before = cx.matchBefore(/\[\[[^\]\n|#]*$/);
  if (!before) return null;
  const n = ++requests;
  const items = await new Promise(resolve => {
    waiting.set(n, resolve);
    setTimeout(() => { if (waiting.delete(n)) resolve([]); }, 2000);
    send({ t: "complete", n, q: before.text.slice(2) });
  });
  if (cx.aborted || !items.length) return null;
  return {
    from: before.from + 2, filter: false,
    options: items.map(({ link, name, folder }) => ({
      label: name, detail: folder,
      apply: (view, _c, from, to) => {
        const closed = view.state.sliceDoc(to, to + 2) === "]]";
        view.dispatch({ changes: { from, to, insert: link + (closed ? "" : "]]") }, selection: { anchor: from + link.length + 2 }, userEvent: "input.complete" });
      },
    })),
  };
}

// ── The note ────────────────────────────────────────────────────────────────

let view = null, docId = null, rev = 0, posted = null, timer = null;

// The note's text as it is on disk, its own line breaks included.
const textOf = state => state.sliceDoc();

// Hands typing to the mod, which saves it: soon, not on every key.
function post() {
  clearTimeout(timer);
  timer = null;
  if (!view) return;
  const text = textOf(view.state);
  if (text === posted) return;
  posted = text;
  send({ t: "change", id: docId, rev: ++rev, text });
}

// Only a note that uses \r\n throughout is split there; otherwise a stray \r stays in its line.
const breakOf = text => /\r\n/.test(text) && !/[^\r]\n|^\n|\r(?!\n)/.test(text) ? "\r\n" : "\n";

const activeCell = () => document.activeElement?.handOver ? document.activeElement : null;

function open(m) {
  activeCell()?.handOver();
  activeCell()?.blur();
  post();
  docId = m.id;
  rev = 0;
  posted = m.text;
  media.clear();
  links.clear();
  asked = { links: new Set(), media: new Set() };
  document.documentElement.classList.toggle("wide", Boolean(m.wide));
  let fresh = EditorState.create({ doc: m.text, extensions: [EditorState.lineSeparator.of(breakOf(m.text)), ...extensions(m)] });
  // Typing goes under the properties, not above them.
  const front = structures(fresh.doc).front;
  if (front && front.to < fresh.doc.lines) fresh = fresh.update({ selection: { anchor: fresh.doc.line(front.to + 1).from } }).state;
  if (view) view.setState(fresh); else view = new EditorView({ parent: document.getElementById("note"), state: fresh });
  view.scrollDOM.scrollTop = 0;
  // Never edit a note that this page can't give back exactly.
  if (textOf(view.state) !== m.text) {
    send({ t: "refused", id: docId });
    view.setState(EditorState.create({ doc: "", extensions: EditorState.readOnly.of(true) }));
    return;
  }
  if (m.at != null) jump(m.at);
  if (m.focus) view.focus();
  // Now, not when the focus event is handled: a table the cursor is in must show its text first.
  if (view.hasFocus) view.dispatch({ effects: setFocused.of(true) });
}

// ── Keys that arrive as text ────────────────────────────────────────────────

// An arrow or Backspace pressed while Korean is being composed can come from the input method as
// a character (↑ is U+001E), drawn as a crossed box and saved in the note. It is never text: it is
// left out, and an arrow still moves the cursor.
const STRAY = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uf700-\uf7ff]/g;
const ARROWS = { "\x1c": cursorCharLeft, "\x1d": cursorCharRight, "\x1e": cursorLineUp, "\x1f": cursorLineDown,
  "\uf702": cursorCharLeft, "\uf703": cursorCharRight, "\uf700": cursorLineUp, "\uf701": cursorLineDown };

function strayKey(keys) {
  const move = ARROWS[keys.at(-1)], before = view.state.selection.main.head;
  // Unless the key itself moved the cursor as well.
  if (move) setTimeout(() => { if (view.hasFocus && view.state.selection.main.head === before) move(view); }, 20);
}

const noStrayKeys = [
  EditorView.domEventHandlers({ beforeinput(e) {
    if (e.inputType !== "insertText" || !e.data || e.data.replace(STRAY, "")) return false;
    e.preventDefault();
    strayKey(e.data);
    return true;
  } }),
  // Some come with the composed text, or as a change that can't be stopped before it is made.
  EditorState.transactionFilter.of(tr => {
    if (!tr.docChanged || !tr.isUserEvent("input.type")) return tr;
    const changes = [], head = tr.newSelection.main.head;
    let keys = "", ahead = 0;
    tr.changes.iterChanges((from, to, at, _end, insert) => {
      const text = insert.toString(), found = text.match(STRAY);
      if (found) { keys += found.join(""); ahead += text.slice(0, Math.max(0, head - at)).match(STRAY)?.length ?? 0; }
      changes.push({ from, to, insert: found ? Text.of(text.replace(STRAY, "").split("\n")) : insert });
    });
    if (!keys) return tr;
    setTimeout(() => strayKey(keys));
    return { changes, selection: { anchor: head - ahead }, effects: tr.effects, userEvent: "input.type", scrollIntoView: true };
  }),
];

// A list item goes one level in; anywhere else a tab is typed.
const tab = target => {
  const { state } = target;
  return state.selection.ranges.some(r => !r.empty || /^[\s>]*([-*+]|\d+[.)])\s/.test(state.doc.lineAt(r.head).text)) ? indentMore(target) : insertTab(target);
};

const extensions = m => [
  noStrayKeys,
  drawing, note.of({ title: m.title, embed: false }), history(), drawSelection(), dropCursor(), clicks,
  search({ top: true }), highlightSelectionMatches(), placeholder(words.empty), autocompletion({ override: [suggest], icons: false }),
  EditorState.allowMultipleSelections.of(true),
  EditorView.contentAttributes.of({ spellcheck: "false", autocorrect: "off", autocapitalize: "off" }),
  EditorView.domEventHandlers({ keydown: e => appKey(e) }),
  keymap.of([{ key: "Mod-b", run: wrapWith("**") }, { key: "Mod-i", run: wrapWith("*") }, ...completionKeymap,
    { key: "Enter", run: insertNewlineContinueMarkupCommand({ nonTightLists: false }) }, { key: "Backspace", run: deleteMarkupBackward }, ...searchKeymap, ...historyKeymap, ...defaultKeymap, { key: "Tab", run: tab, shift: indentLess }]),
  indentUnit.of("\t"), EditorState.tabSize.of(4),
  EditorView.clipboardInputFilter.of((text, state) => text.replace(/\r\n?|\n/g, state.lineBreak)),
  EditorView.updateListener.of(u => {
    if (u.docChanged && !u.transactions.every(t => t.annotation(remote))) timer ??= setTimeout(post, Math.min(150, 20 + u.state.doc.length / 1000));
    if (u.focusChanged) {
      const on = u.view.hasFocus;
      setTimeout(() => { if (view && view.state.field(focused) !== on) view.dispatch({ effects: setFocused.of(on) }); });
      if (!on) post();
    }
  }),
];

// An offset in the text as the mod counts it (\r\n is two there, one here).
const position = at => view.state.lineBreak.length > 1 ? view.state.toText(posted.slice(0, at)).length : at;

function jump(at) {
  const to = Math.min(position(at), view.state.doc.length);
  view.dispatch({ selection: { anchor: to }, effects: EditorView.scrollIntoView(to, { y: "start", yMargin: 24 }) });
}

// The note changed on disk: only what differs is replaced, so the cursor stays.
function replace(m) {
  const cell = activeCell(), was = cell && [...cell.at, cell.closest("table").rows.length].join();
  if (cell) { cell.handOver(); cell.blur(); }
  change(m);
  // Typing goes on in the same cell, if the table still has the shape it had.
  if (cell?.isConnected && was === [...cell.at, cell.closest("table").rows.length].join()) enter(cell);
}

function change(m) {
  const now = textOf(view.state);
  if (!m.force && (now !== posted || m.rev !== rev)) { posted = now; send({ t: "stale", id: docId, rev: ++rev, text: now }); return; }
  clearTimeout(timer);
  timer = null;
  if (breakOf(m.text) !== view.state.lineBreak && m.text.includes("\n")) { const n = rev; open({ ...m, title: view.state.facet(note).title, wide: document.documentElement.classList.contains("wide"), focus: view.hasFocus }); rev = n; return; }
  const next = view.state.toText(m.text), a = view.state.doc.toString(), b = next.toString();
  let from = 0, end = 0;
  const most = Math.min(a.length, b.length);
  while (from < most && a[from] === b[from]) from++;
  while (end < most - from && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  posted = m.text;
  view.dispatch({ changes: { from, to: a.length - end, insert: next.slice(from, b.length - end) }, annotations: remote.of(true) });
}

window.herdrReceive = m => {
  if (m.t === "setup") {
    Object.assign(words, m.words);
    for (const [k, v] of Object.entries(m.vars ?? {})) document.documentElement.style.setProperty(`--${k}`, v);
    document.documentElement.style.colorScheme = m.dark ? "dark" : "light";
  } else if (m.t === "open") open(m);
  else if (m.t === "flush") { activeCell()?.handOver(); post(); send({ t: "flushed", n: m.n, id: docId }); }
  else if (m.t === "complete") { waiting.get(m.n)?.(m.items); waiting.delete(m.n); }
  else if (!view || m.id !== docId) return;
  else if (m.t === "text") replace(m);
  else if (m.t === "jump") { jump(m.at); view.focus(); }
  else if (m.t === "focus") view.focus();
  else if (m.t === "answers") {
    for (const [k, v] of Object.entries(m.links ?? {})) links.set(k, v);
    for (const [k, v] of Object.entries(m.media ?? {})) media.set(k, v);
    view.dispatch({ effects: refresh.of(null) });
  } else if (m.t === "vault") {
    // Notes came or went: ask again, drawing what is known until the answer.
    asked = { links: new Set(), media: new Set() };
    send({ t: "ask", id: docId, links: [...links.keys()], media: [...media.keys()].filter(k => media.get(k)?.missing) });
  }
};

// A dropped file would replace the page, and so would a link dropped beside the text.
addEventListener("dragover", e => {
  const types = e.dataTransfer?.types ?? [];
  if (types.includes("Files")) e.preventDefault();
  else if (types.includes("text/uri-list") && !e.target.closest?.("[contenteditable]:not([contenteditable=false])")) { e.preventDefault(); e.dataTransfer.dropEffect = "none"; }
}, true);
addEventListener("drop", e => { if (e.dataTransfer?.files.length) { e.preventDefault(); e.stopPropagation(); } }, true);
addEventListener("click", e => { if (e.target.closest?.("a[href]")) e.preventDefault(); }, true);
send({ t: "ready" });
