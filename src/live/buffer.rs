//! A note being edited: its text exactly as the file has it, the selection, the undo steps, and
//! what each key does to them. A table's cells are stretches of the text itself; while the
//! table is drawn the cursor stands only in them. Offsets are bytes.

use super::markdown::{self as md, Kind, Structure};
use std::ops::Range;
use std::time::{Duration, Instant};
use unicode_segmentation::UnicodeSegmentation;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Selection {
    pub anchor: usize,
    pub head: usize,
}

impl Selection {
    pub fn at(at: usize) -> Self {
        Self { anchor: at, head: at }
    }
    pub fn range(&self) -> Range<usize> {
        self.anchor.min(self.head)..self.anchor.max(self.head)
    }
    pub fn is_empty(&self) -> bool {
        self.anchor == self.head
    }
}

struct Edit {
    at: usize,
    deleted: String,
    inserted: String,
}

struct Step {
    edits: Vec<Edit>,
    before: Selection,
    after: Selection,
}

/// A drawn table's cell in the note's offsets.
#[derive(Clone, Debug, PartialEq)]
pub struct CellAt {
    /// The table's lines.
    pub table: Range<usize>,
    pub line: usize,
    pub col: usize,
    pub text: Range<usize>,
    pub whole: Range<usize>,
}

#[derive(Default)]
pub struct Buffer {
    text: String,
    structure: Structure,
    pub sel: Selection,
    /// What the input method is composing.
    pub marked: Option<Range<usize>>,
    /// The table (its first line) shown as written, while the cursor is in it.
    raw_table: Option<usize>,
    undo: Vec<Step>,
    redo: Vec<Step>,
    /// When typing last went on, to join it into one undo step.
    typing: Option<Instant>,
    /// Counts the edits.
    pub edits: u64,
}

const STEPS: usize = 1000;

/// Keys that arrive as text: an arrow or Backspace pressed while Korean is composed can come from
/// the input method as a character. It is never text.
pub fn clean(text: &str) -> String {
    text.chars().filter(|c| !matches!(c, '\0'..='\x08' | '\x0b' | '\x0c' | '\x0e'..='\x1f' | '\x7f' | '\u{f700}'..='\u{f7ff}')).collect()
}

fn escaped(before: &str) -> bool {
    before.bytes().rev().take_while(|b| *b == b'\\').count() % 2 == 1
}

impl Buffer {
    pub fn new(text: &str) -> Self {
        let mut b = Self { text: text.to_owned(), structure: md::structure(text), ..Default::default() };
        // Typing goes under the properties, not above them.
        if let Some(l) = b.structure.front.as_ref().and_then(|f| b.structure.lines.get(f.end)) {
            b.sel = Selection::at(l.range.start);
        }
        b.sel = Selection::at(b.snap(b.sel.head, 1));
        b
    }

    pub fn text(&self) -> &str {
        &self.text
    }
    pub fn structure(&self) -> &Structure {
        &self.structure
    }
    pub fn line(&self, n: usize) -> &str {
        &self.text[self.structure.lines[n].range.clone()]
    }
    fn line_range(&self, n: usize) -> Range<usize> {
        self.structure.lines[n].range.clone()
    }
    pub fn line_of(&self, at: usize) -> usize {
        self.structure.line_at(at)
    }
    pub fn selected(&self) -> &str {
        &self.text[self.sel.range()]
    }
    /// The line break the note uses.
    fn eol(&self) -> &'static str {
        match self.text.find('\n') {
            Some(at) if self.text[..at].ends_with('\r') => "\r\n",
            _ => "\n",
        }
    }

    // ── Places ──────────────────────────────────────────────────────────────

    /// The table on this line, when it is drawn as one.
    pub fn drawn_table(&self, line: usize) -> Option<Range<usize>> {
        self.structure.table_at(line).filter(|t| self.raw_table != Some(t.start)).cloned()
    }

    pub fn show_raw_table(&mut self, line: usize) {
        if let Some(t) = self.structure.table_at(line).cloned() {
            self.raw_table = Some(t.start);
            self.sel = Selection::at(self.line_range(t.start).start);
        }
    }

    pub fn columns(&self, table: &Range<usize>) -> usize {
        md::cells(self.line(table.start)).len()
    }

    pub fn cell(&self, table: &Range<usize>, line: usize, col: usize) -> Option<CellAt> {
        if line == table.start + 1 || !table.contains(&line) || col >= self.columns(table) {
            return None;
        }
        let base = self.line_range(line).start;
        let c = md::cells(self.line(line)).into_iter().nth(col)?;
        Some(CellAt { table: table.clone(), line, col, text: base + c.text.start..base + c.text.end, whole: base + c.whole.start..base + c.whole.end })
    }

    pub fn cell_at(&self, at: usize) -> Option<CellAt> {
        let line = self.line_of(at);
        let table = self.drawn_table(line)?;
        (0..self.columns(&table)).filter_map(|c| self.cell(&table, line, c)).find(|c| at >= c.whole.start && at <= c.whole.end)
    }

    /// The nearest place the cursor can be, going the way of `dir`.
    pub fn snap(&self, at: usize, dir: i32) -> usize {
        let mut at = at.min(self.text.len());
        while !self.text.is_char_boundary(at) {
            at -= 1;
        }
        let line = self.line_of(at);
        let end = self.line_range(line).end;
        // Not between \r and \n.
        at = at.min(end);
        let Some(table) = self.drawn_table(line) else { return at };
        if line == table.start + 1 {
            return if dir < 0 { self.row_end(&table, table.start) } else { self.after_row(&table, line) };
        }
        match self.cell_at(at) {
            Some(c) => at.clamp(c.text.start, c.text.end),
            None => self.cell(&table, line, 0).filter(|c| at < c.whole.start).map_or_else(|| self.row_end(&table, line), |c| c.text.start),
        }
    }

    fn row_end(&self, table: &Range<usize>, line: usize) -> usize {
        (0..self.columns(table)).rev().find_map(|c| self.cell(table, line, c)).map_or(self.line_range(line).end, |c| c.text.end)
    }

    fn after_row(&self, table: &Range<usize>, line: usize) -> usize {
        let next = if line == table.start { line + 2 } else { line + 1 };
        if next < table.end {
            self.cell(table, next, 0).map_or(self.line_range(next).start, |c| c.text.start)
        } else {
            self.structure.lines.get(table.end).map_or_else(|| self.row_end(table, if table.end - 1 == table.start + 1 { table.start } else { table.end - 1 }), |l| l.range.start)
        }
    }

    pub fn left(&self, at: usize) -> usize {
        if let Some(c) = self.cell_at(at)
            && at <= c.text.start
        {
            return if c.col > 0 {
                self.cell(&c.table, c.line, c.col - 1).map_or(at, |c| c.text.end)
            } else if c.line > c.table.start {
                self.row_end(&c.table, if c.line == c.table.start + 2 { c.table.start } else { c.line - 1 })
            } else if c.table.start > 0 {
                self.snap(self.line_range(c.table.start - 1).end, -1)
            } else {
                at
            };
        }
        let line = self.line_range(self.line_of(at));
        if at <= line.start {
            return if line.start == 0 { 0 } else { self.snap(self.line_range(self.line_of(at) - 1).end, -1) };
        }
        at - self.text[line.start..at].graphemes(true).next_back().map_or(0, str::len)
    }

    pub fn right(&self, at: usize) -> usize {
        if let Some(c) = self.cell_at(at)
            && at >= c.text.end
        {
            return self.cell(&c.table, c.line, c.col + 1).map_or_else(|| self.after_row(&c.table, c.line), |c| c.text.start);
        }
        let n = self.line_of(at);
        let line = self.line_range(n);
        if at >= line.end {
            return self.structure.lines.get(n + 1).map_or(at, |l| self.snap(l.range.start, 1));
        }
        at + self.text[at..line.end].graphemes(true).next().map_or(0, str::len)
    }

    pub fn word_left(&self, at: usize) -> usize {
        let floor = self.cell_at(at).map_or(self.line_range(self.line_of(at)).start, |c| c.text.start);
        if at <= floor {
            return self.left(at);
        }
        let before = self.text[floor..at].trim_end_matches(|c: char| !c.is_alphanumeric());
        floor + before.trim_end_matches(char::is_alphanumeric).len()
    }

    pub fn word_right(&self, at: usize) -> usize {
        let ceil = self.cell_at(at).map_or(self.line_range(self.line_of(at)).end, |c| c.text.end);
        if at >= ceil {
            return self.right(at);
        }
        let after = self.text[at..ceil].trim_start_matches(|c: char| !c.is_alphanumeric());
        ceil - after.trim_start_matches(char::is_alphanumeric).len()
    }

    pub fn word_at(&self, at: usize) -> Range<usize> {
        let line = self.cell_at(at).map_or(self.line_range(self.line_of(at)), |c| c.text);
        let at = at.clamp(line.start, line.end);
        let mut start = line.start;
        for part in self.text[line.clone()].split_word_bounds() {
            let end = start + part.len();
            if at < end || end == line.end {
                return start..end;
            }
            start = end;
        }
        line
    }

    /// The row above or below in the same column of a drawn table; past its edge, the line there.
    pub fn row_step(&self, at: usize, down: bool) -> Option<usize> {
        let c = self.cell_at(at)?;
        let body = c.table.start + 2;
        let line = match (down, c.line) {
            (true, l) if l == c.table.start => body,
            (true, l) => l + 1,
            (false, l) if l == body => c.table.start,
            (false, l) if l == c.table.start => return None,
            (false, l) => l - 1,
        };
        if line >= c.table.end {
            return None;
        }
        Some((0..=c.col).rev().find_map(|col| self.cell(&c.table, line, col)).map_or(self.line_range(line).start, |c| c.text.start))
    }

    /// Moves the cursor (`extend`: the selection's end). A selection takes in a drawn table whole
    /// or stays within it.
    pub fn select(&mut self, head: usize, extend: bool) {
        self.typing = None;
        let dir = if head >= self.sel.head { 1 } else { -1 };
        let mut head = self.snap(head, dir);
        if extend {
            let table_of = |b: &Self, at: usize| b.drawn_table(b.line_of(at));
            let (from, to) = (table_of(self, self.sel.anchor), table_of(self, head));
            if from != to {
                let forward = head > self.sel.anchor;
                let edge = |t: &Range<usize>, start: bool| if start { self.structure.lines[t.start].range.start } else { self.structure.lines[t.end - 1].range.end };
                let anchor = from.map_or(self.sel.anchor, |t| edge(&t, forward));
                head = to.map_or(head, |t| edge(&t, !forward));
                self.sel.anchor = anchor;
            }
            self.sel.head = head;
        } else {
            self.sel = Selection::at(head);
        }
        self.leave_raw_table();
    }

    pub fn select_all(&mut self) {
        self.typing = None;
        self.sel = Selection { anchor: 0, head: self.text.len() };
        self.raw_table = None;
    }

    pub fn select_range(&mut self, r: Range<usize>) {
        self.typing = None;
        self.sel = Selection { anchor: r.start, head: r.end };
        self.leave_raw_table();
    }

    fn leave_raw_table(&mut self) {
        if let Some(t) = self.raw_table {
            let line = self.line_of(self.sel.head);
            if !self.structure.table_at(line).is_some_and(|r| r.start == t) {
                self.raw_table = None;
            }
        }
    }

    // ── Changes ─────────────────────────────────────────────────────────────

    fn begin(&mut self, typing: bool) {
        let joins = typing && self.typing.is_some_and(|t| t.elapsed() < Duration::from_millis(700)) && self.undo.last().is_some_and(|s| s.after == self.sel);
        if !joins {
            self.undo.push(Step { edits: Vec::new(), before: self.sel, after: self.sel });
            if self.undo.len() > STEPS {
                self.undo.remove(0);
            }
        }
        self.typing = typing.then(Instant::now);
        self.redo.clear();
    }

    fn end(&mut self) {
        if let Some(step) = self.undo.last_mut() {
            step.after = self.sel;
            if step.edits.is_empty() {
                self.undo.pop();
            }
        }
        self.leave_raw_table();
    }

    fn put(&mut self, r: Range<usize>, with: &str) {
        if &self.text[r.clone()] == with {
            return;
        }
        let deleted = self.text[r.clone()].to_owned();
        self.apply(r.clone(), with);
        if let Some(step) = self.undo.last_mut() {
            step.edits.push(Edit { at: r.start, deleted, inserted: with.to_owned() });
        }
    }

    fn apply(&mut self, r: Range<usize>, with: &str) {
        let line = self.raw_table.map(|t| (t, self.line_of(r.start)));
        let before = self.structure.lines.len();
        self.text.replace_range(r, with);
        self.structure = md::structure(&self.text);
        self.edits += 1;
        // A table shown as written stays the same one when lines come or go above it.
        if let Some((t, at)) = line && at < t {
            self.raw_table = Some((t + self.structure.lines.len()).saturating_sub(before));
        }
    }

    pub fn undo(&mut self) -> bool {
        self.marked = None;
        self.typing = None;
        let Some(step) = self.undo.pop() else { return false };
        for e in step.edits.iter().rev() {
            self.apply(e.at..e.at + e.inserted.len(), &e.deleted);
        }
        self.sel = step.before;
        self.redo.push(step);
        self.leave_raw_table();
        true
    }

    pub fn redo(&mut self) -> bool {
        self.marked = None;
        self.typing = None;
        let Some(step) = self.redo.pop() else { return false };
        for e in &step.edits {
            self.apply(e.at..e.at + e.deleted.len(), &e.inserted);
        }
        self.sel = step.after;
        self.undo.push(step);
        self.leave_raw_table();
        true
    }

    /// The note changed on disk: only what differs is replaced, so the cursor stays.
    pub fn replace_all(&mut self, text: &str) {
        let (a, b) = (self.text.as_bytes(), text.as_bytes());
        let most = a.len().min(b.len());
        let mut from = (0..most).find(|&i| a[i] != b[i]).unwrap_or(most);
        while !self.text.is_char_boundary(from) || !text.is_char_boundary(from) {
            from -= 1;
        }
        let mut end = (0..most - from).find(|&i| a[a.len() - 1 - i] != b[b.len() - 1 - i]).unwrap_or(most - from);
        while !self.text.is_char_boundary(a.len() - end) || !text.is_char_boundary(b.len() - end) {
            end -= 1;
        }
        let (old_end, new_end) = (a.len() - end, b.len() - end);
        self.marked = None;
        self.begin(false);
        self.put(from..old_end, &text[from..new_end]);
        let moved = |at: usize| if at <= from { at } else if at >= old_end { at - old_end + new_end } else { at.min(new_end) };
        self.sel = Selection { anchor: moved(self.sel.anchor), head: moved(self.sel.head) };
        if self.sel.is_empty() {
            self.sel = Selection::at(self.snap(self.sel.head, 1));
        } else {
            self.sel = Selection { anchor: self.floor(self.sel.anchor), head: self.floor(self.sel.head) };
        }
        self.end();
    }

    fn floor(&self, mut at: usize) -> usize {
        at = at.min(self.text.len());
        while !self.text.is_char_boundary(at) {
            at -= 1;
        }
        at
    }

    /// Typed or pasted text in place of the selection.
    pub fn insert(&mut self, text: &str) {
        self.begin(text.chars().count() == 1 && self.sel.is_empty());
        let r = self.sel.range();
        self.replace(r, text);
        self.end();
    }

    /// The input method's text: `marked` while it is composed (with its own selection in it).
    pub fn compose(&mut self, range: Option<Range<usize>>, text: &str, marked: Option<Range<usize>>) {
        let going_on = self.marked.is_some();
        let r = range.or_else(|| self.marked.clone()).unwrap_or_else(|| self.sel.range());
        let r = self.floor(r.start)..self.floor(r.end.max(r.start));
        if going_on && let (Some(_), Some(step)) = (self.typing, self.undo.last_mut()) {
            // One syllable is one step whatever time it took.
            step.after = self.sel;
            self.typing = Some(Instant::now());
        }
        self.begin(true);
        let put = self.replace(r, text);
        self.marked = marked.as_ref().filter(|_| !put.is_empty()).map(|_| put.clone());
        if let Some(m) = marked {
            self.sel = Selection { anchor: self.floor(put.start + m.start.min(put.len())), head: self.floor(put.start + m.end.min(put.len())) };
        }
        self.end();
    }

    /// Replaces a range with text as its place can hold it. Answers where the text is now.
    fn replace(&mut self, r: Range<usize>, text: &str) -> Range<usize> {
        let text = clean(text).replace("\r\n", "\n").replace('\r', "\n");
        let table = self.drawn_table(self.line_of(r.start)).filter(|t| {
            // A table selected whole goes whole.
            !(r.start == self.line_range(t.start).start && r.end >= self.line_range(t.end - 1).end && !r.is_empty())
        });
        let Some(table) = table else {
            let text = text.replace('\n', self.eol());
            self.put(r.clone(), &text);
            let at = r.start..r.start + text.len();
            self.sel = Selection::at(at.end);
            return at;
        };
        let mut at = r.start;
        if !r.is_empty() {
            at = self.clear_cells(&table, r);
        }
        if text.is_empty() {
            self.sel = Selection::at(at);
            return at..at;
        }
        let text = text.replace('\n', "<br>");
        let mut safe = String::with_capacity(text.len());
        for c in text.chars() {
            if c == '|' && !escaped(if safe.is_empty() { &self.text[..at] } else { &safe }) {
                safe.push('\\');
            }
            safe.push(c);
        }
        if let Some(c) = self.cell_at(at).filter(|c| c.text.is_empty()) {
            if self.text[c.whole.end..].starts_with('|') && !self.text[at..c.whole.end].starts_with(' ') {
                self.put(at..at, " ");
            }
            if self.text[..at].ends_with('|') {
                self.put(at..at, " ");
                at += 1;
            }
        }
        self.put(at..at, &safe);
        let end = at + safe.len();
        // A backslash at the end would escape the bar after it.
        if self.text[end..].starts_with('|') && escaped(&self.text[..end]) {
            self.put(end..end, " ");
        }
        self.sel = Selection::at(end);
        at..end
    }

    /// Takes the selected text out of a table's cells, never their bars. Answers where it began.
    fn clear_cells(&mut self, table: &Range<usize>, r: Range<usize>) -> usize {
        let mut start = r.start;
        for line in table.clone().rev() {
            for col in (0..self.columns(table)).rev() {
                let Some(c) = self.cell(table, line, col) else { continue };
                // The spaces around a cell's text stay, unless they are what is selected.
                let bounds = if r.start >= c.whole.start && r.end <= c.whole.end { &c.whole } else { &c.text };
                let (from, to) = (r.start.max(bounds.start), r.end.min(bounds.end));
                if from >= to {
                    continue;
                }
                // An empty cell at a side without a bar would be no cell at all.
                if from <= c.text.start && to >= c.text.end {
                    let l = self.line_range(line);
                    if !self.text[c.whole.end..l.end].starts_with('|') {
                        self.put(c.whole.end..c.whole.end, " |");
                    }
                    if self.text[l.start..c.whole.start].trim().is_empty() {
                        self.put(from..to, "");
                        self.put(from..from, "| ");
                        if from == r.start {
                            start = from + 2;
                        }
                        continue;
                    }
                }
                self.put(from..to, "");
            }
        }
        start
    }

    /// Makes the cells a short row lacks. Answers the cell's place.
    pub fn ensure_cell(&mut self, table: &Range<usize>, line: usize, col: usize) -> Option<usize> {
        if self.cell(table, line, col).is_none() && line != table.start + 1 && table.contains(&line) && col < self.columns(table) {
            let have = md::cells(self.line(line)).len();
            let r = self.line_range(line);
            let row = self.text[r.clone()].trim_end();
            let closed = row.ends_with('|') && !escaped(&row[..row.len() - 1]);
            self.begin(false);
            let more = format!("{}{}", if closed { "" } else { " |" }, "  |".repeat(col + 1 - have));
            self.put(r.end..r.end, &more);
            self.end();
        }
        self.cell(table, line, col).map(|c| c.text.start)
    }

    pub fn add_row(&mut self, line: usize, col: usize) {
        let Some(t) = self.structure.table_at(line).cloned() else { return };
        let indent: String = self.line(t.start).chars().take_while(|c| c.is_whitespace()).collect();
        let row = format!("{}{indent}|{}", self.eol(), "  |".repeat(self.columns(&t)));
        let end = self.line_range(t.end - 1).end;
        self.begin(false);
        self.put(end..end, &row);
        let t = t.start..t.end + 1;
        self.sel = Selection::at(self.cell(&t, t.end - 1, col).map_or(end + row.len(), |c| c.text.start));
        self.end();
    }

    /// Goes out of a drawn table, making a line there when the note has none.
    pub fn leave_table(&mut self, down: bool) -> bool {
        let Some(c) = self.cell_at(self.sel.head) else { return false };
        let eol = self.eol();
        if down && c.table.end == self.structure.lines.len() {
            self.begin(false);
            let end = self.text.len();
            self.put(end..end, eol);
            self.sel = Selection::at(self.text.len());
            self.end();
        } else if !down && c.table.start == 0 {
            self.begin(false);
            self.put(0..0, eol);
            self.sel = Selection::at(0);
            self.end();
        } else {
            let to = if down { self.line_range(c.table.end).start } else { self.line_range(c.table.start - 1).end };
            self.select(to, false);
        }
        true
    }

    pub fn delete(&mut self, to: impl Fn(&Self, usize) -> usize) {
        let mut r = self.sel.range();
        let at = r.start;
        if r.is_empty() {
            let to = to(self, at);
            r = at.min(to)..at.max(to);
            // Not from one cell into another.
            if let Some(c) = self.cell_at(at) {
                r = r.start.max(c.text.start)..r.end.min(c.text.end.max(at));
            } else if self.drawn_table(self.line_of(to)).is_some() {
                // Next to a table: the cursor goes into it, the table stays.
                return self.select(to, false);
            }
            if r.start >= r.end {
                return;
            }
        }
        self.begin(self.sel.is_empty());
        self.replace(r, "");
        self.end();
    }

    pub fn backspace(&mut self) {
        let at = self.sel.head;
        if self.sel.is_empty() && self.cell_at(at).is_none() {
            let n = self.line_of(at);
            let l = self.line_range(n);
            let line = &self.text[l.clone()];
            if !matches!(self.structure.lines[n].kind, Kind::Code | Kind::Yaml) {
                let cut = match md::item(line) {
                    Some(i) if at == l.start + i.text => Some(l.start + i.quote.len() + i.indent.len()),
                    None if at > l.start && at == l.start + md::quote_prefix(line).len() => {
                        Some(l.start + line[..at - l.start].trim_end().trim_end_matches('>').len())
                    }
                    _ => None,
                };
                if let Some(from) = cut {
                    self.begin(false);
                    self.replace(from..at, "");
                    return self.end();
                }
            }
        }
        self.delete(Self::left);
    }

    pub fn enter(&mut self) {
        if let Some(c) = self.cell_at(self.sel.head) {
            match self.row_step(self.sel.head, true) {
                Some(to) => {
                    let line = self.line_of(to);
                    if let Some(to) = self.ensure_cell(&c.table, line, c.col) {
                        let end = self.cell_at(to).map_or(to, |c| c.text.end);
                        self.select(end, false);
                    }
                }
                None => self.add_row(c.line, c.col),
            }
            return;
        }
        let eol = self.eol();
        self.begin(false);
        let r = self.sel.range();
        self.replace(r, "");
        let at = self.sel.head;
        let n = self.line_of(at);
        let l = self.line_range(n);
        let line = self.text[l.clone()].to_owned();
        let col = at - l.start;
        let code = matches!(self.structure.lines[n].kind, Kind::Code | Kind::Yaml);
        let quote = md::quote_prefix(&line).len();
        let mut with = eol.to_owned();
        if code {
            let ws = line.len() - line.trim_start_matches([' ', '\t']).len();
            with += if quote > 0 { &line[..quote.min(col)] } else { &line[..ws.min(col)] };
        } else if let Some(i) = md::item(&line).filter(|i| col >= i.text) {
            if line[i.text..].trim().is_empty() {
                // An empty item ends the list, or goes one level out of it.
                let from = l.start + quote;
                if i.indent.is_empty() {
                    self.replace(from..l.end, "");
                } else {
                    let cut = if i.indent.ends_with('\t') { 1 } else { i.indent.len().min(4) };
                    self.put(from..from + cut, "");
                    self.sel = Selection::at(at - cut);
                }
                return self.end();
            }
            let number = i.mark[..i.mark.len() - 1].parse::<u64>().ok();
            let mark = number.map_or(i.mark.to_owned(), |n| format!("{}{}", n + 1, &i.mark[i.mark.len() - 1..]));
            let space = if i.space.is_empty() { " " } else { i.space };
            with += &format!("{}{}{mark}{space}{}", i.quote, i.indent, if i.task { "[ ] " } else { "" });
            let indent = i.indent.to_owned();
            // The spaces before the cursor would end up at the line's end.
            self.replace(at..at, &with);
            let here = self.sel;
            if let Some(number) = number {
                self.renumber(n + 2, &indent, number + 1);
            }
            self.sel = here;
            return self.end();
        } else if quote > 0 && col >= quote {
            if line[quote..].trim().is_empty() {
                self.replace(l, "");
                return self.end();
            }
            with += &line[..quote];
        } else {
            let ws = line.len() - line.trim_start_matches([' ', '\t']).len();
            if ws > 0 && ws < line.len() {
                with += &line[..ws.min(col)];
            }
        }
        self.replace(at..at, &with);
        self.end();
    }

    /// The items after a new one, which had its number, count on from it.
    fn renumber(&mut self, from: usize, indent: &str, mut last: u64) {
        let mut n = from;
        while n < self.structure.lines.len() {
            let r = self.line_range(n);
            let line = self.text[r.clone()].to_owned();
            let Some(i) = md::item(&line) else {
                if line.trim().is_empty() || !line.starts_with([' ', '\t']) { break }
                n += 1;
                continue;
            };
            if i.indent.len() > indent.len() {
                n += 1;
                continue;
            }
            let Ok(number) = i.mark[..i.mark.len() - 1].parse::<u64>() else { break };
            if i.indent != indent || number != last {
                break;
            }
            last += 1;
            let at = r.start + i.quote.len() + i.indent.len();
            self.put(at..at + i.mark.len() - 1, &last.to_string());
            n += 1;
        }
    }

    pub fn tab(&mut self, out: bool) {
        if let Some(c) = self.cell_at(self.sel.head) {
            let n = self.columns(&c.table);
            let body = |l: usize| if l == c.table.start + 1 { if out { l - 1 } else { l + 1 } } else { l };
            let (line, col) = match (out, c.col) {
                (false, col) if col + 1 < n => (c.line, col + 1),
                (false, _) => (body(c.line + 1), 0),
                (true, 0) if c.line == c.table.start => return,
                (true, 0) => (body(c.line - 1), n - 1),
                (true, col) => (c.line, col - 1),
            };
            if line >= c.table.end {
                self.add_row(c.line, 0);
            } else if let Some(to) = self.ensure_cell(&c.table, line, col) {
                let end = self.cell_at(to).map_or(to, |c| c.text.end);
                self.select(end, false);
            }
            return;
        }
        let r = self.sel.range();
        let (first, last) = (self.line_of(r.start), self.line_of(r.end));
        if !out && r.is_empty() && md::item(self.line(first)).is_none() {
            return self.insert("\t");
        }
        self.begin(false);
        let mut sel = self.sel;
        for n in (first..=last).rev() {
            let l = self.line_range(n);
            let line = &self.text[l.clone()];
            if self.drawn_table(n).is_some() || (line.trim().is_empty() && first != last) {
                continue;
            }
            let at = l.start + md::quote_prefix(line).len();
            let rest = &self.text[at..l.end];
            let cut = if rest.starts_with('\t') { 1 } else { rest.bytes().take(4).take_while(|b| *b == b' ').count() };
            if out {
                self.put(at..at + cut, "");
            } else {
                self.put(at..at, "\t");
            }
            for p in [&mut sel.anchor, &mut sel.head] {
                if out && *p > at {
                    *p = (*p - cut.min(*p)).max(at);
                } else if !out && *p >= at {
                    *p += 1;
                }
            }
        }
        self.sel = sel;
        self.end();
    }

    /// Bold or italic around the selection, or taken from around it.
    pub fn wrap(&mut self, around: &str) {
        let r = self.sel.range();
        let n = around.len();
        // **bold** isn't also italic, and ***both*** is each.
        let count = |it: &mut dyn Iterator<Item = u8>| it.take_while(|b| *b == b'*').take(3).count();
        let stars = count(&mut self.text[..r.start].bytes().rev()).min(count(&mut self.text[r.end..].bytes()));
        self.begin(false);
        if if n == 1 { stars % 2 == 1 } else { stars >= 2 } {
            self.put(r.end..r.end + n, "");
            self.put(r.start - n..r.start, "");
            self.sel = Selection { anchor: self.sel.anchor - n, head: self.sel.head - n };
        } else {
            self.put(r.end..r.end, around);
            self.put(r.start..r.start, around);
            self.sel = Selection { anchor: self.sel.anchor + n, head: self.sel.head + n };
        }
        self.end();
    }

    pub fn toggle_task(&mut self, tick: usize) {
        let Some(c) = self.text[tick..].chars().next() else { return };
        let mut sel = self.sel;
        self.begin(false);
        self.put(tick..tick + c.len_utf8(), if c == ' ' { "x" } else { " " });
        for p in [&mut sel.anchor, &mut sel.head] {
            if *p > tick {
                *p = *p + 1 - c.len_utf8();
            }
        }
        self.sel = sel;
        self.end();
    }

    /// A suggested link in place of what was typed after "[[".
    pub fn complete(&mut self, from: usize, link: &str) {
        let at = self.sel.head;
        let closed = self.text[at..].starts_with("]]");
        self.begin(false);
        let put = self.replace(from..at, link);
        if !closed {
            self.put(put.end..put.end, "]]");
        }
        self.sel = Selection::at(put.end + 2);
        self.end();
    }

    // ── UTF-16, as the input method and the mod count ───────────────────────

    pub fn utf16(&self, at: usize) -> usize {
        self.text[..self.floor(at)].encode_utf16().count()
    }

    pub fn from_utf16(&self, units: usize) -> usize {
        let mut n = 0;
        for (at, c) in self.text.char_indices() {
            if n >= units {
                return at;
            }
            n += c.len_utf16();
        }
        self.text.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// "|" is the cursor in what is given and answered (‸ here, as | is a table's).
    fn at(marked: &str) -> Buffer {
        let i = marked.find('‸').unwrap();
        let mut b = Buffer::new(&marked.replace('‸', ""));
        b.sel = Selection::at(i);
        b
    }
    fn got(b: &Buffer) -> String {
        let mut s = b.text().to_owned();
        s.insert(b.sel.head, '‸');
        s
    }
    fn after(marked: &str, f: impl Fn(&mut Buffer)) -> String {
        let mut b = at(marked);
        let before = b.text().to_owned();
        f(&mut b);
        let out = got(&b);
        let done = b.text().to_owned();
        while b.undo() {}
        assert_eq!(b.text(), before, "undone");
        while b.redo() {}
        assert_eq!(b.text(), done, "redone");
        out
    }

    #[test]
    fn enter_goes_on_with_lists_and_quotes() {
        let enter = |s| after(s, Buffer::enter);
        assert_eq!(enter("- 가‸"), "- 가\n- ‸");
        assert_eq!(enter("- [x] 가‸나"), "- [x] 가\n- [ ] ‸나");
        assert_eq!(enter("1. 가‸\n2. 나\n3. 다"), "1. 가\n2. ‸\n3. 나\n4. 다");
        assert_eq!(enter("- 가\n- ‸"), "- 가\n‸");
        assert_eq!(enter("- 가\n\t- ‸"), "- 가\n- ‸");
        assert_eq!(enter("> 글‸"), "> 글\n> ‸");
        assert_eq!(enter("> 글\n> ‸"), "> 글\n‸");
        assert_eq!(enter("글‸\r\n끝"), "글\r\n‸\r\n끝");
        assert_eq!(enter("```\n  a‸\n```"), "```\n  a\n  ‸\n```");
        assert_eq!(enter("‸- 가"), "\n‸- 가");
    }

    #[test]
    fn backspace_and_tab() {
        assert_eq!(after("- ‸가", Buffer::backspace), "‸가");
        assert_eq!(after("> ‸가", Buffer::backspace), "‸가");
        assert_eq!(after("가\r\n‸나", Buffer::backspace), "가‸나");
        assert_eq!(after("👨‍👩‍👧‸", Buffer::backspace), "‸");
        assert_eq!(after("- 가‸", |b| b.tab(false)), "\t- 가‸");
        assert_eq!(after("\t- 가‸", |b| b.tab(true)), "- 가‸");
        assert_eq!(after("가‸", |b| b.tab(false)), "가\t‸");
    }

    #[test]
    fn typing_in_a_cell_leaves_the_rest_as_written() {
        let t = "|  가 |나|\n|---|---|\n| 1‸ |   2 |\n| 짧은 |";
        assert_eq!(after(t, |b| b.insert("|")), "|  가 |나|\n|---|---|\n| 1\\|‸ |   2 |\n| 짧은 |");
        assert_eq!(after(t, |b| b.insert("a\nb")), "|  가 |나|\n|---|---|\n| 1a<br>b‸ |   2 |\n| 짧은 |");
        assert_eq!(after("|a|b|\n|-|-|\n|x‸|y|", |b| b.insert("\\")), "|a|b|\n|-|-|\n|x\\‸ |y|");
        assert_eq!(after("|a|b|\n|-|-|\n|‸|y|", |b| b.insert("z")), "|a|b|\n|-|-|\n| z‸ |y|");
        // Backspace stays in its cell, Enter goes down and at the end makes a row.
        assert_eq!(after("|a|b|\n|-|-|\n|x|‸y|", Buffer::backspace), "|a|b|\n|-|-|\n|x|‸y|");
        assert_eq!(after("|a‸|b|\n|-|-|\n|x|y|", Buffer::enter), "|a|b|\n|-|-|\n|x‸|y|");
        assert_eq!(after("|a|b|\n|-|-|\n|x|y‸|", Buffer::enter), "|a|b|\n|-|-|\n|x|y|\n|  | ‸ |");
        assert_eq!(after("|a|b|\n|-|-|\n|x|y‸|", |b| b.tab(false)), "|a|b|\n|-|-|\n|x|y|\n| ‸ |  |");
        // A short row gets its cells when they are gone to.
        assert_eq!(after("|a|b|\n|-|-|\n|x‸|", |b| b.tab(false)), "|a|b|\n|-|-|\n|x| ‸ |");
        // Without outer bars an emptied side stays a cell.
        let s = after("a | b\n--|--\nx‸ | y", Buffer::backspace);
        assert_eq!(s, "a | b\n--|--\n| ‸ | y");
        assert_eq!(md::cells("|  | y").len(), 2);
        assert_eq!(after("a | b\n--|--\nx | y‸", Buffer::backspace), "a | b\n--|--\nx | ‸ |");
    }

    #[test]
    fn the_cursor_goes_from_cell_to_cell() {
        let mut b = Buffer::new("앞\n| a | b |\n|---|---|\n| c | d |\n뒤");
        let mut seen = Vec::new();
        let mut p = 0;
        for _ in 0..12 {
            seen.push(p);
            p = b.right(p);
        }
        let text = b.text().to_owned();
        let places: Vec<usize> = ["앞", "a", "b", "c", "d", "뒤"].iter().flat_map(|c| { let i = text.find(c).unwrap(); [i, i + c.len()] }).collect();
        assert_eq!(seen, places);
        for want in places.iter().rev().skip(1) {
            p = b.left(p);
            assert_eq!(p, *want);
        }
        // Down through the rows, and out.
        b.select(text.find('b').unwrap(), false);
        b.sel = Selection::at(b.row_step(b.sel.head, true).unwrap());
        assert_eq!(b.sel.head, text.find('d').unwrap());
        assert!(b.row_step(b.sel.head, true).is_none());
        b.leave_table(true);
        assert_eq!(b.sel.head, text.find('뒤').unwrap());
        // A selection that leaves the table has all of it.
        b.select(text.find('d').unwrap(), true);
        assert_eq!(b.selected(), "| a | b |\n|---|---|\n| c | d |\n");
        b.insert("");
        assert_eq!(b.text(), "앞\n뒤");
        let mut only = Buffer::new("|a|\n|-|\n|b|");
        only.select(8, false);
        only.leave_table(true);
        assert_eq!(got(&only), "|a|\n|-|\n|b|\n‸");
    }

    #[test]
    fn clearing_cells_keeps_the_bars() {
        let mut b = Buffer::new("| a | b |\n|---|---|\n| c | d |");
        b.sel = Selection { anchor: 2, head: b.text().find('d').unwrap() + 1 };
        b.insert("");
        assert_eq!(b.text(), "|  |  |\n|---|---|\n|  |  |");
    }

    #[test]
    fn korean_is_composed_in_place_and_undone_whole() {
        let mut b = at("가‸나");
        b.compose(None, "ㅎ", Some(1..1));
        b.compose(None, "하", Some(1..1));
        b.compose(None, "한", Some(3..3));
        assert_eq!((b.text(), b.marked.clone()), ("가한나", Some(3..6)));
        b.compose(None, "한", None);
        assert_eq!((got(&b).as_str(), b.marked.clone()), ("가한‸나", None));
        // An arrow that comes as a character isn't text.
        b.compose(None, "\u{1e}", None);
        assert_eq!(b.text(), "가한나");
        b.undo();
        assert_eq!(b.text(), "가나");
        let mut b = Buffer::new("|a|b|\n|-|-|\n||y|");
        b.select(b.text().len() - 3, false);
        b.compose(None, "ㅎ", Some(3..3));
        b.compose(None, "하", Some(3..3));
        assert_eq!(b.text(), "|a|b|\n|-|-|\n| 하 |y|");
    }

    #[test]
    fn disk_changes_keep_the_cursor() {
        let mut b = at("앞\n가운데‸\n뒤");
        b.replace_all("앞줄\n가운데\n뒤");
        assert_eq!(got(&b), "앞줄\n가운데‸\n뒤");
        b.undo();
        assert_eq!(b.text(), "앞\n가운데\n뒤");
    }

    #[test]
    fn bold_italic_and_links() {
        let wrap = |s: &str, with: &str| {
            let mut b = Buffer::new(s);
            let from = s.find('가').unwrap();
            b.select_range(from..from + 3);
            b.wrap(with);
            b.text().to_owned()
        };
        assert_eq!(wrap("가", "**"), "**가**");
        assert_eq!(wrap("**가**", "**"), "가");
        assert_eq!(wrap("**가**", "*"), "***가***");
        assert_eq!(wrap("***가***", "*"), "**가**");
        let mut b = at("[[회‸");
        b.complete(2, "업무/회의");
        assert_eq!(got(&b), "[[업무/회의]]‸");
        let mut b = at("- [ ] 가‸");
        b.toggle_task(3);
        assert_eq!(got(&b), "- [x] 가‸");
    }

    #[test]
    fn utf16_places() {
        let b = Buffer::new("가😀a");
        assert_eq!((b.utf16(7), b.from_utf16(3), b.from_utf16(99)), (3, 7, 8));
    }
}
