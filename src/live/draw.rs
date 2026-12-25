//! Shapes and paints a note's blocks: lines, headings, code, callouts, tables, the properties,
//! pictures and embedded notes, with the geometry the cursor and the mouse need. All of it is the
//! app's own drawing; no web view.

use super::buffer::Buffer;
use super::markdown::{self as md, Align, Color, Kind, Shown, Structure, Target};
use crate::settings::color;
use gpui::*;
use std::collections::HashMap;
use std::ops::Range;
use std::path::PathBuf;

/// What an embed shows, as the mod answered.
#[derive(Clone, Debug, PartialEq)]
pub enum Media {
    Picture(PathBuf),
    Note(String),
    /// A file of another kind: its name.
    File,
    Missing,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Id {
    Title,
    Front,
    Line(usize),
    /// By its first line.
    Table(usize),
}

#[derive(Clone, Debug, PartialEq)]
pub enum Hit {
    /// A task's box, by its character in the note.
    Task(usize),
    Front,
    Cell { line: usize, col: usize },
    AddRow(usize),
    Source(usize),
    /// A picture: the cursor goes to its text's end.
    Picture(usize),
    Embed(String),
}

/// Some shaped text: one of the lines a piece has, wrapped into rows.
pub struct Part {
    line: WrappedLine,
    /// Its first byte in the drawn text.
    start: usize,
    pub at: Point<Pixels>,
    /// Where each row starts, in the part's own bytes.
    rows: Vec<usize>,
}

impl Part {
    fn new(line: WrappedLine, start: usize, at: Point<Pixels>) -> Self {
        let rows = std::iter::once(0)
            .chain(line.wrap_boundaries.iter().map(|b| line.unwrapped_layout.runs[b.run_ix].glyphs[b.glyph_ix].index))
            .collect();
        Self { line, start, at, rows }
    }
    fn len(&self) -> usize {
        self.line.text.len()
    }
    fn width(&self) -> Pixels {
        (0..self.rows.len()).map(|r| self.x(self.row_end(r), r)).fold(px(0.), Pixels::max)
    }
    fn row_end(&self, row: usize) -> usize {
        self.rows.get(row + 1).copied().unwrap_or(self.len())
    }
    fn x(&self, at: usize, row: usize) -> Pixels {
        self.line.unwrapped_layout.x_for_index(at) - self.line.unwrapped_layout.x_for_index(self.rows[row])
    }
}

/// A place in a piece: which row, and whether it is that row's end rather than the next one's start.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Place {
    pub source: usize,
    pub upstream: bool,
}

/// A stretch of the note drawn as text: a line, or a table's cell.
pub struct Piece {
    pub source: Range<usize>,
    pub shown: Shown,
    pub parts: Vec<Part>,
    pub at: Point<Pixels>,
    pub width: Pixels,
    pub row_height: Pixels,
    pub cell: Option<(usize, usize)>,
}

impl Piece {
    fn rows_height(&self) -> Pixels {
        self.parts.iter().map(|p| p.at.y + self.row_height * p.rows.len() as f32).fold(self.row_height, Pixels::max)
    }

    fn part(&self, shown: usize) -> Option<&Part> {
        self.parts.iter().rev().find(|p| p.start <= shown)
    }

    /// The cursor's box in the item, for a place in the note.
    pub fn caret(&self, source: usize, upstream: bool) -> Bounds<Pixels> {
        let shown = self.shown.to_shown(source.saturating_sub(self.source.start));
        let origin = self.part(shown).map_or(point(px(0.), px(0.)), |p| {
            let at = (shown - p.start).min(p.len());
            let mut row = p.rows.partition_point(|r| *r <= at) - 1;
            if upstream && row > 0 && p.rows[row] == at {
                row -= 1;
            }
            p.at + point(p.x(at, row), self.row_height * row as f32)
        });
        Bounds::new(self.at + origin, size(px(2.), self.row_height))
    }

    /// The place nearest to a point of the item.
    pub fn place(&self, p: Point<Pixels>) -> Place {
        let p = p - self.at;
        let mut found: Option<&Part> = None;
        for part in &self.parts {
            if found.is_none() || p.y >= part.at.y && (part.at.y > found.unwrap().at.y || p.x >= part.at.x || p.y >= part.at.y + self.row_height) {
                found = Some(part);
            }
        }
        let Some(part) = found else { return Place { source: self.source.start, upstream: false } };
        let row = (((p.y - part.at.y) / self.row_height).max(0.) as usize).min(part.rows.len() - 1);
        let layout = &part.line.unwrapped_layout;
        let x = (p.x - part.at.x).max(px(0.));
        let at = layout.closest_index_for_x(x + layout.x_for_index(part.rows[row])).clamp(part.rows[row], part.row_end(row));
        let upstream = row + 1 < part.rows.len() && at == part.row_end(row);
        Place { source: self.source.start + self.shown.to_source(part.start + at), upstream }
    }

    /// The start or end of the row the place is in.
    pub fn row_edge(&self, source: usize, upstream: bool, end: bool) -> Place {
        let y = self.caret(source, upstream).center().y;
        self.place(point(if end { px(1e6) } else { px(-1e6) }, y))
    }

    /// The row above or below within the piece, at x.
    pub fn row_step(&self, source: usize, upstream: bool, down: bool, x: Pixels) -> Option<Place> {
        let caret = self.caret(source, upstream).center();
        let y = if down { caret.y + self.row_height } else { caret.y - self.row_height };
        (y > self.at.y && y < self.at.y + self.rows_height()).then(|| self.place(point(x, y)))
    }

    /// The first or last row at x.
    pub fn edge_row(&self, last: bool, x: Pixels) -> Place {
        let y = if last { self.at.y + self.rows_height() - self.row_height / 2. } else { self.at.y + self.row_height / 2. };
        self.place(point(x, y))
    }

    fn boxes(&self, r: Range<usize>, line_end: bool) -> Vec<Bounds<Pixels>> {
        let mut out = self.shown_boxes(self.shown.to_shown(r.start.saturating_sub(self.source.start)), self.shown.to_shown(r.end.saturating_sub(self.source.start)));
        // The line break is selected too.
        if line_end && r.end > self.source.end {
            out.push(Bounds::new(self.caret(self.source.end, false).origin, size(px(6.), self.row_height)));
        }
        out
    }

    /// Behind inline code, highlights and tags.
    fn backs(&self) -> Vec<(Bounds<Pixels>, Hsla)> {
        let (mut at, mut out) = (0, Vec::new());
        for &(len, s) in &self.shown.runs {
            let ink = if s & md::MARK != 0 {
                color("ansi3").opacity(0.35)
            } else if s & md::CODE != 0 {
                color("raised")
            } else if s & md::TAG != 0 {
                color("ansi4").opacity(0.14)
            } else {
                at += len;
                continue;
            };
            let tall = self.row_height * 0.8;
            for b in self.shown_boxes(at, at + len) {
                out.push((Bounds::new(b.origin + point(px(-2.), (self.row_height - tall) / 2.), size(b.size.width + px(4.), tall)), ink));
            }
            at += len;
        }
        out
    }

    fn shown_boxes(&self, a: usize, b: usize) -> Vec<Bounds<Pixels>> {
        let mut out = Vec::new();
        for p in &self.parts {
            for row in 0..p.rows.len() {
                let (from, to) = (p.start + p.rows[row], p.start + p.row_end(row));
                let (s, e) = (a.max(from), b.min(to));
                if s < e {
                    let (x, x2) = (p.x(s - p.start, row), p.x(e - p.start, row));
                    out.push(Bounds::new(self.at + p.at + point(x, self.row_height * row as f32), size(x2 - x, self.row_height)));
                }
            }
        }
        out
    }

    pub fn target(&self, p: Point<Pixels>) -> Option<(Range<usize>, Target)> {
        if self.shown.targets.is_empty() || p.x < self.at.x || p.x > self.at.x + self.width {
            return None;
        }
        let place = self.place(p);
        let hit = |at: usize| self.shown.target_at(at).filter(|(r, _)| {
            self.boxes(self.source.start + r.start..self.source.start + r.end, false).iter().any(|b| b.contains(&p))
        });
        let at = place.source - self.source.start;
        hit(at).or_else(|| hit(at.saturating_sub(1))).map(|(r, t)| (self.source.start + r.start..self.source.start + r.end, t.clone()))
    }
}

pub struct Fill {
    bounds: Bounds<Pixels>,
    color: Hsla,
    corners: Corners<Pixels>,
}

/// One block as laid out, in its own coordinates.
pub struct Item {
    pub id: Id,
    pub height: Pixels,
    pub pieces: Vec<Piece>,
    fills: Vec<Fill>,
    /// Text that isn't edited: the title, the properties, an embedded note.
    still: Vec<Piece>,
    pub hits: Vec<(Bounds<Pixels>, Hit)>,
    /// A task's box and whether it is done.
    checks: Vec<(Bounds<Pixels>, bool)>,
    pub elements: Vec<(Point<Pixels>, AnyElement)>,
    /// Shown with the pointer on the table.
    tools: Vec<(Bounds<Pixels>, WrappedLine)>,
    pub links: Vec<String>,
    pub media: Vec<String>,
}

impl Item {
    fn new(id: Id) -> Self {
        Self { id, height: px(0.), pieces: Vec::new(), fills: Vec::new(), still: Vec::new(), hits: Vec::new(), checks: Vec::new(), elements: Vec::new(), tools: Vec::new(), links: Vec::new(), media: Vec::new() }
    }

    pub fn piece(&self, source: usize) -> Option<&Piece> {
        self.pieces.iter().find(|p| p.source.start <= source && source <= p.source.end)
    }

    /// The piece a click belongs to.
    pub fn piece_at(&self, p: Point<Pixels>) -> Option<&Piece> {
        let away = |b: &Piece| {
            let dx = (b.at.x - p.x).max(p.x - b.at.x - b.width).max(px(0.));
            let dy = (b.at.y - p.y).max(p.y - b.at.y - b.rows_height()).max(px(0.));
            f32::from(dy) * 10. + f32::from(dx)
        };
        self.pieces.iter().min_by(|a, b| away(a).total_cmp(&away(b)))
    }

    /// The place in the title nearest to a point.
    pub fn title(&self, p: Point<Pixels>) -> Option<usize> {
        Some(self.still.first().filter(|_| self.id == Id::Title)?.place(p).source)
    }

    /// The title is being typed in a field of its own, drawn over its place.
    pub fn hide_title(&mut self) {
        if self.id == Id::Title {
            self.still.clear();
        }
    }

    fn fill(&mut self, bounds: Bounds<Pixels>, color: Hsla) {
        self.fills.push(Fill { bounds, color, corners: Corners::default() });
    }
}

/// The title's letters and its rows.
pub const TITLE: (f32, f32) = (28., 38.);

/// What a note is drawn from.
pub struct Scene<'a> {
    pub text: &'a str,
    pub structure: &'a Structure,
    /// None: nothing of the note is being edited, so no marks show.
    pub sel: Option<Range<usize>>,
    pub buffer: Option<&'a Buffer>,
    pub title: &'a str,
    pub links: &'a HashMap<String, bool>,
    pub media: &'a HashMap<String, Media>,
    pub words: &'a HashMap<String, String>,
    pub zoom: f32,
    pub width: Pixels,
}

#[derive(Clone)]
struct Face {
    size: Pixels,
    row: Pixels,
    mono: bool,
    weight: FontWeight,
    color: Hsla,
}

pub fn callout(c: Color) -> Hsla {
    color(match c {
        Color::Blue => "ansi4",
        Color::Green => "ansi2",
        Color::Yellow => "ansi3",
        Color::Red => "ansi1",
        Color::Purple => "ansi5",
        Color::Gray => "dim",
    })
}

/// The app's own font has one weight for Korean, so bold wouldn't show in a note.
pub fn text_font() -> String {
    if cfg!(target_os = "macos") { "Apple SD Gothic Neo".into() } else { crate::settings::get().ui_font_family.clone() }
}

fn runs(shown: &Shown, face: &Face) -> Vec<TextRun> {
    let (ui, mono) = (text_font(), crate::settings::get().font_family.clone());
    shown.runs.iter().map(|&(len, s)| {
        // Nor has it an italic; the system's has one for Latin letters (no Mac font does for Korean).
        let slanted = s & md::ITALIC != 0 && cfg!(target_os = "macos");
        let mut f = font(if face.mono || s & md::CODE != 0 { mono.clone() } else if slanted { ".SystemUIFont".into() } else { ui.clone() });
        f.weight = if s & md::BOLD != 0 { FontWeight::BOLD } else { face.weight };
        if s & md::ITALIC != 0 {
            f.style = FontStyle::Italic;
        }
        let ink = if s & (md::DIM | md::LABEL) != 0 {
            color("dim")
        } else if s & md::MISSING != 0 {
            color("ansi4").opacity(0.6)
        } else if s & (md::LINK | md::TAG) != 0 {
            color("ansi4")
        } else if s & md::STRIKE != 0 {
            color("muted")
        } else {
            face.color
        };
        TextRun {
            len,
            font: f,
            color: ink,
            background_color: None,
            underline: None,
            strikethrough: (s & md::STRIKE != 0).then_some(StrikethroughStyle { thickness: px(1.), color: Some(ink) }),
        }
    }).collect()
}

fn cut(runs: &[TextRun], r: Range<usize>) -> Vec<TextRun> {
    let mut at = 0;
    let mut out = Vec::new();
    for run in runs {
        let (from, to) = (at.max(r.start), (at + run.len).min(r.end));
        if from < to {
            out.push(TextRun { len: to - from, ..run.clone() });
        }
        at += run.len;
    }
    out
}

fn shape(shown: &Shown, face: &Face, width: Option<Pixels>, task: Pixels, window: &Window) -> Vec<Part> {
    let all = runs(shown, face);
    let text = &shown.text;
    let mut parts = Vec::new();
    let mut put = |r: Range<usize>, at: Point<Pixels>, width: Option<Pixels>| {
        let lines = window.text_system().shape_text(text[r.clone()].to_owned().into(), face.size, &cut(&all, r.clone()), width, None).unwrap_or_default();
        let (mut start, mut y) = (r.start, at.y);
        for line in lines {
            let len = line.text.len();
            let part = Part::new(line, start, point(at.x, y));
            y += face.row * part.rows.len() as f32;
            start += len + 1;
            parts.push(part);
        }
    };
    if shown.hang > 0 {
        put(0..shown.hang, point(px(0.), px(0.)), None);
        if shown.hang < text.len() {
            let x = parts.last().map_or(px(0.), |p| match shown.task {
                Some((at, ..)) => p.x(at.min(p.len()), 0) + task,
                None => p.width(),
            });
            let at = point(x, px(0.));
            let mut put = |r: Range<usize>| {
                let lines = window.text_system().shape_text(text[r.clone()].to_owned().into(), face.size, &cut(&all, r.clone()), width.map(|w| (w - x).max(px(40.))), None).unwrap_or_default();
                for line in lines {
                    parts.push(Part::new(line, r.start, at));
                }
            };
            put(shown.hang..text.len());
        }
    } else {
        put(0..text.len(), point(px(0.), px(0.)), width);
    }
    parts
}

impl Scene<'_> {
    pub fn px(&self, v: f32) -> Pixels {
        px(v * self.zoom)
    }

    fn face(&self, size: f32, row: f32) -> Face {
        Face { size: self.px(size), row: self.px(row), mono: false, weight: FontWeight::NORMAL, color: color("foreground") }
    }

    fn word(&self, key: &str) -> String {
        self.words.get(key).cloned().unwrap_or_default()
    }

    fn missing(&self, raw: &str) -> bool {
        self.links.get(raw) == Some(&false)
    }

    fn touches(&self, r: &Range<usize>) -> bool {
        self.sel.as_ref().is_some_and(|s| s.start <= r.end && s.end >= r.start)
    }

    /// The part of the selection in `r`, from its start.
    fn sel_in(&self, r: &Range<usize>) -> Option<Range<usize>> {
        self.sel.as_ref().filter(|_| self.touches(r)).map(|s| s.start.max(r.start) - r.start..s.end.min(r.end) - r.start)
    }

    fn drawn_table(&self, line: usize) -> Option<Range<usize>> {
        match self.buffer {
            Some(b) => b.drawn_table(line),
            None => self.structure.table_at(line).cloned(),
        }
    }

    pub fn items(&self) -> Vec<Id> {
        let mut out = Vec::with_capacity(self.structure.lines.len() + 1);
        if !self.title.is_empty() {
            out.push(Id::Title);
        }
        let mut n = 0;
        if let Some(front) = &self.structure.front {
            let r = self.lines_range(front);
            if !self.touches(&r) {
                if self.buffer.is_some() {
                    out.push(Id::Front);
                }
                n = front.end;
            }
        }
        while n < self.structure.lines.len() {
            if let Some(t) = self.structure.table_at(n).filter(|t| t.start == n).and_then(|t| self.drawn_table(t.start)) {
                out.push(Id::Table(n));
                n = t.end;
            } else {
                out.push(Id::Line(n));
                n += 1;
            }
        }
        out
    }

    fn lines_range(&self, lines: &Range<usize>) -> Range<usize> {
        self.structure.lines[lines.start].range.start..self.structure.lines[lines.end - 1].range.end
    }

    pub fn lay(&self, id: Id, window: &mut Window, cx: &mut App) -> Item {
        match id {
            Id::Title => self.lay_title(window),
            Id::Front => self.lay_front(window),
            Id::Line(n) => self.lay_line(n, window, cx),
            Id::Table(n) => self.lay_table(n, window),
        }
    }

    fn still(&self, text: &str, face: &Face, at: Point<Pixels>, width: Option<Pixels>, window: &Window) -> Piece {
        let shown = Shown::plain(text);
        let parts = shape(&shown, face, width, px(0.), window);
        let wide = parts.iter().map(Part::width).fold(px(0.), Pixels::max);
        Piece { source: 0..0, shown, parts, at, width: wide, row_height: face.row, cell: None }
    }

    fn lay_title(&self, window: &Window) -> Item {
        let mut item = Item::new(Id::Title);
        let face = Face { weight: FontWeight::SEMIBOLD, ..self.face(TITLE.0, TITLE.1) };
        let p = self.still(self.title, &face, point(px(0.), self.px(24.)), Some(self.width), window);
        item.height = self.px(24. + 14.) + p.rows_height();
        item.still.push(p);
        item
    }

    fn lay_front(&self, window: &Window) -> Item {
        let mut item = Item::new(Id::Front);
        let front = self.structure.front.clone().unwrap_or(0..1);
        let lines = &self.structure.lines;
        let yaml = &self.text[lines[(front.start + 1).min(lines.len() - 1)].range.start.min(lines[front.end - 1].range.start)..lines[front.end - 1].range.start];
        let head = Face { weight: FontWeight::SEMIBOLD, color: color("muted"), ..self.face(13., 20.) };
        item.still.push(self.still(&self.word("properties"), &head, point(px(0.), px(0.)), None, window));
        let mut y = self.px(26.);
        let key_face = Face { color: color("dim"), ..self.face(13., 20.) };
        let value_face = self.face(13., 20.);
        let left = self.px(162.);
        for (key, values) in md::properties(yaml) {
            let k = self.still(&key, &key_face, point(px(0.), y), Some(self.px(150.)), window);
            let mut bottom = y + k.rows_height();
            item.still.push(k);
            let pills = values.len() > 1 || matches!(key.as_str(), "tag" | "tags" | "aliases" | "cssclasses");
            let mut x = left;
            for v in &values {
                let pad = if pills { self.px(8.) } else { px(0.) };
                let mut p = self.still(v, &value_face, point(x + pad, y), Some((self.width - left - pad * 2.).max(self.px(60.))), window);
                if x > left && x + p.width + pad * 2. > self.width {
                    y = bottom + self.px(4.);
                    x = left;
                    p.at = point(x + pad, y);
                }
                if pills {
                    item.fills.push(Fill { bounds: Bounds::new(point(x, y), size(p.width + pad * 2., p.rows_height())), color: color("selected"), corners: Corners::all(self.px(9.)) });
                }
                x += p.width + pad * 2. + self.px(5.);
                bottom = bottom.max(y + p.rows_height());
                item.still.push(p);
            }
            y = bottom + self.px(6.);
        }
        item.height = y + self.px(12.);
        item.hits.push((Bounds::new(point(px(0.), px(0.)), size(self.width, item.height)), Hit::Front));
        item
    }

    fn lay_line(&self, n: usize, window: &mut Window, cx: &mut App) -> Item {
        let mut item = Item::new(Id::Line(n));
        let info = &self.structure.lines[n];
        let line = &self.text[info.range.clone()];
        let block = self.lines_range(&info.block);
        let (first, last) = (info.first(n), info.last(n));
        let look = md::Look { sel: self.sel_in(&info.range), block_touched: self.touches(&block), first, last, missing: &|raw| self.missing(raw) };
        let shown = md::show(line, info, &look);
        let mut face = self.face(15., 24.);
        let (mut top, mut bottom, mut left, mut right) = (0., 0., 0., 0.);
        match info.kind {
            Kind::Heading(level) => {
                let size = [26., 23., 20.5, 18.5, 16.5, 15.5][level as usize - 1];
                face = Face { weight: FontWeight::SEMIBOLD, ..self.face(size, (size * 1.4_f32).round()) };
                top = 10.;
            }
            Kind::Code | Kind::Yaml => {
                face = Face { mono: true, ..self.face(13., 20.) };
                if info.kind == Kind::Yaml {
                    face.color = color("muted");
                }
            }
            Kind::Underline if !look.block_touched => face = self.face(15., 1.),
            _ => {}
        }
        if shown.done {
            face.color = color("dim");
        }
        let code_block = info.kind == Kind::Code && info.quote == 0 && info.callout.is_none();
        let quoted = info.quote > 0;
        if code_block {
            (left, right) = (14., 14.);
            if first { top = 6. }
            if last { bottom = 6. }
        } else if quoted {
            if let Some(c) = info.callout {
                (left, right) = (14., 14.);
                if first {
                    top = 9.;
                    if face.weight == FontWeight::NORMAL {
                        face.weight = FontWeight::SEMIBOLD;
                    }
                    face.color = callout(c);
                }
                if last { bottom = 9. }
            } else {
                left = 17.;
                if face.color == color("foreground") {
                    face.color = color("muted");
                }
            }
        }
        let width = (self.width - self.px(left + right)).max(self.px(80.));
        let at = point(self.px(left), self.px(top));
        let parts = shape(&shown, &face, Some(width), self.px(23.), window);
        item.links = shown.wikis.clone();
        // A line of nothing but pictures has no text to give room to.
        let only_media = !shown.embeds.is_empty() && look.sel.is_none() && shown.text.trim().is_empty();
        let piece = Piece { source: info.range.clone(), shown, parts, at, width, row_height: face.row, cell: None };
        let mut y = at.y + if only_media { px(0.) } else { piece.rows_height() };
        if let Some((place, tick, done)) = piece.shown.task {
            let side = self.px(15.);
            let x = piece.part(place).map_or(px(0.), |p| p.at.x + p.x((place - p.start).min(p.len()), 0));
            let b = Bounds::new(at + point(x, (face.row - side) / 2.), size(side, side));
            item.hits.push((b.dilate(self.px(3.)), Hit::Task(info.range.start + tick)));
            item.checks.push((b, done));
        }
        if piece.shown.rule {
            item.fill(Bounds::new(at + point(px(0.), face.row / 2.), size(width, px(1.))), color("border"));
        }
        for e in &piece.shown.embeds {
            item.media.push(e.key.clone());
            self.lay_embed(&mut item, e, info.range.start, at.x, &mut y, width, window, cx);
        }
        item.pieces.push(piece);
        item.height = y + self.px(bottom);
        let whole = Bounds::new(point(px(0.), px(0.)), size(self.width, item.height));
        let r = self.px(6.);
        let corners = Corners { top_left: if first { r } else { px(0.) }, top_right: if first { r } else { px(0.) }, bottom_left: if last { r } else { px(0.) }, bottom_right: if last { r } else { px(0.) } };
        if code_block {
            item.fills.push(Fill { bounds: whole, color: color("raised").opacity(0.55), corners });
        } else if quoted {
            match info.callout {
                Some(c) => item.fills.push(Fill { bounds: whole, color: callout(c).opacity(0.11), corners }),
                None => item.fill(Bounds::new(point(px(0.), px(0.)), size(self.px(3.), item.height)), color("border")),
            }
        }
        item
    }

    #[allow(clippy::too_many_arguments)]
    fn lay_embed(&self, item: &mut Item, e: &md::Embed, line: usize, x: Pixels, y: &mut Pixels, width: Pixels, window: &mut Window, cx: &mut App) {
        let raw = e.key.strip_prefix("md:").unwrap_or(&e.key);
        let name = md::shown_part(raw).1.replace('#', " > ");
        let label = |text: &str, ink: Hsla, item: &mut Item, y: &mut Pixels, open: bool| {
            let face = Face { color: ink, ..self.face(15., 24.) };
            let p = self.still(text, &face, point(x + self.px(16.), *y), Some(width - self.px(16.)), window);
            let b = Bounds::new(point(x, *y), size(self.px(16.) + p.width, p.rows_height()));
            item.fill(Bounds::new(b.origin, size(self.px(2.), b.size.height)), if open { color("accent") } else { color("border") });
            if open {
                item.hits.push((b, Hit::Embed(e.key.clone())));
            }
            *y += b.size.height;
            item.still.push(p);
        };
        match self.media.get(&e.key) {
            Some(Media::Picture(path)) => {
                let most = f32::from(width);
                let mut el = img(path.clone()).max_w(px(most)).rounded(self.px(4.));
                if let Some(w) = e.width {
                    el = el.w(px((w * self.zoom).min(most)));
                }
                // A flex parent keeps the picture its own size and shape.
                let mut el = div().flex().items_start().child(el).into_any_element();
                let s = el.layout_as_root(size(AvailableSpace::Definite(width), AvailableSpace::MaxContent), window, cx);
                let at = point(x, *y + self.px(4.));
                item.hits.push((Bounds::new(at, s), Hit::Picture(line + e.range.end)));
                item.elements.push((at, el));
                *y += s.height + self.px(8.);
            }
            // An embed within an embedded note is only named.
            Some(Media::Note(text)) if self.buffer.is_some() => {
                let left = self.px(18.);
                let top = *y + self.px(4.);
                let face = Face { weight: FontWeight::SEMIBOLD, color: color("muted"), ..self.face(13., 20.) };
                item.still.push(self.still(&name, &face, point(x + left, top), Some(width - left), window));
                let mut inner = top + self.px(24.);
                let structure = md::structure(text);
                let scene = Scene { text, structure: &structure, sel: None, buffer: None, title: "", links: self.links, media: self.media, words: self.words, zoom: self.zoom, width: width - left };
                for id in scene.items().into_iter().take(300) {
                    let it = scene.lay(id, window, cx);
                    let by = point(x + left, inner);
                    inner += it.height;
                    for f in it.fills {
                        item.fills.push(Fill { bounds: f.bounds + by, ..f });
                    }
                    for mut p in it.pieces.into_iter().chain(it.still) {
                        p.at += by;
                        item.still.push(p);
                    }
                    item.checks.extend(it.checks.into_iter().map(|(b, on)| (b + by, on)));
                    item.elements.extend(it.elements.into_iter().map(|(at, e)| (at + by, e)));
                    item.links.extend(it.links);
                    item.media.extend(it.media);
                }
                let b = Bounds::new(point(x, top), size(width, inner - top));
                item.fill(Bounds::new(b.origin, size(self.px(2.), b.size.height)), color("accent"));
                item.hits.push((b, Hit::Embed(e.key.clone())));
                *y = inner + self.px(4.);
            }
            Some(Media::Missing) => label(&self.word("missing").replace("{name}", &name), color("dim"), item, y, false),
            _ => label(&name, color("ansi4"), item, y, true),
        }
    }

    fn lay_table(&self, start: usize, window: &Window) -> Item {
        let mut item = Item::new(Id::Table(start));
        let Some(table) = self.drawn_table(start) else { return item };
        let of = |n: usize| &self.text[self.structure.lines[n].range.clone()];
        let count = md::cells(of(table.start)).len();
        let aligns = md::aligns(of(table.start + 1));
        let (pad_x, pad_y) = (self.px(10.), self.px(5.));
        let body = self.face(14., 22.);
        let head = Face { weight: FontWeight::SEMIBOLD, ..body.clone() };
        let rows: Vec<usize> = std::iter::once(table.start).chain(table.start + 2..table.end).collect();
        // Each cell's text, then how wide it would like to be.
        let mut texts: Vec<Vec<Option<(Range<usize>, Shown)>>> = Vec::new();
        let mut want = vec![self.px(24.); count];
        for &n in &rows {
            let base = self.structure.lines[n].range.start;
            let cells = md::cells(of(n));
            let mut row = Vec::new();
            for col in 0..count {
                row.push(cells.get(col).map(|c| {
                    let whole = base + c.whole.start..base + c.whole.end;
                    let mut r = base + c.text.start..base + c.text.end;
                    // Spaces just typed at the end show under the cursor.
                    if let Some(s) = self.sel.as_ref().filter(|s| s.is_empty() && s.end > r.end && s.end <= whole.end) {
                        r.end = s.end;
                    }
                    let shown = md::show_cell(&self.text[r.clone()], self.sel_in(&r), &|raw| self.missing(raw));
                    item.links.extend(shown.wikis.iter().cloned());
                    let wide = shape(&shown, if n == start { &head } else { &body }, None, px(0.), window).iter().map(Part::width).fold(px(0.), Pixels::max);
                    want[col] = want[col].max(wide.ceil() + px(1.));
                    (r, shown)
                }));
            }
            texts.push(row);
        }
        let room = self.width - px(1.) - pad_x * 2. * count as f32;
        let total = want.iter().fold(px(0.), |a, b| a + *b);
        if total > room {
            // Narrow columns keep their width; the others share what is left.
            let mut left = room.max(self.px(40.) * count as f32);
            let mut open: Vec<usize> = (0..count).collect();
            loop {
                let share = left / open.len().max(1) as f32;
                let fits: Vec<usize> = open.iter().copied().filter(|&c| want[c] <= share).collect();
                if fits.is_empty() || fits.len() == open.len() {
                    let sum = open.iter().fold(px(0.), |a, &c| a + want[c]);
                    for &c in &open {
                        want[c] = if fits.is_empty() { (share * 0.5 + left * (want[c] / sum) * 0.5).max(self.px(40.)) } else { want[c] };
                    }
                    break;
                }
                for c in &fits {
                    left -= want[*c];
                }
                open.retain(|c| !fits.contains(c));
            }
        }
        let mut y = self.px(6.);
        let top = y;
        let wide = want.iter().fold(px(0.), |a, b| a + *b + pad_x * 2.);
        let mut lines = Vec::new();
        for (row, &n) in texts.into_iter().zip(&rows) {
            let face = if n == start { &head } else { &body };
            let mut x = px(0.);
            let mut height = face.row;
            let from = item.pieces.len();
            for (col, cell) in row.into_iter().enumerate() {
                if let Some((source, shown)) = cell {
                    let mut parts = shape(&shown, face, Some(want[col]), px(0.), window);
                    for p in parts.iter_mut().filter(|p| p.rows.len() == 1) {
                        p.at.x = match aligns.get(col) {
                            Some(Align::Center) => (want[col] - p.width()) / 2.,
                            Some(Align::Right) => want[col] - p.width(),
                            _ => px(0.),
                        };
                    }
                    let p = Piece { source, shown, parts, at: point(x + pad_x, y + pad_y), width: want[col], row_height: face.row, cell: Some((n, col)) };
                    height = height.max(p.rows_height());
                    item.pieces.push(p);
                }
                x += want[col] + pad_x * 2.;
            }
            let height = height + pad_y * 2.;
            if n == start {
                item.fill(Bounds::new(point(px(0.), y), size(wide, height)), color("raised").opacity(0.55));
            }
            let mut x = px(0.);
            for (col, w) in want.iter().enumerate() {
                let b = Bounds::new(point(x, y), size(*w + pad_x * 2., height));
                item.hits.push((b, Hit::Cell { line: n, col }));
                if item.pieces[from..].iter().any(|p| p.cell == Some((n, col)) && self.touches(&p.source)) && self.sel.as_ref().is_some_and(Range::is_empty) {
                    let t = self.px(2.);
                    for edge in [Bounds::new(b.origin, size(b.size.width, t)), Bounds::new(point(b.left(), b.bottom() - t), size(b.size.width, t)), Bounds::new(b.origin, size(t, b.size.height)), Bounds::new(point(b.right() - t, b.top()), size(t, b.size.height))] {
                        lines.push((edge, color("accent")));
                    }
                }
                x += b.size.width;
            }
            item.fill(Bounds::new(point(px(0.), y), size(wide + px(1.), px(1.))), color("border"));
            y += height;
        }
        item.fill(Bounds::new(point(px(0.), y), size(wide + px(1.), px(1.))), color("border"));
        let mut x = px(0.);
        for w in std::iter::once(px(0.)).chain(want.iter().map(|w| *w + pad_x * 2.)) {
            x += w;
            item.fill(Bounds::new(point(x, top), size(px(1.), y - top)), color("border"));
        }
        for (b, c) in lines {
            item.fill(b, c);
        }
        if self.buffer.is_some() {
            let face = Face { mono: true, color: color("muted"), ..self.face(11., 16.) };
            let mut x = wide.min(self.width);
            for (text, hit) in [("</>", Hit::Source(start)), ("+", Hit::AddRow(start))] {
                let p = self.still(text, &face, point(px(0.), px(0.)), None, window);
                let w = p.width + self.px(12.);
                x -= w + self.px(4.);
                let b = Bounds::new(point(x, y + self.px(3.)), size(w, self.px(18.)));
                item.hits.insert(0, (b, hit));
                if let Some(part) = p.parts.into_iter().next() {
                    item.tools.push((b, part.line));
                }
            }
        }
        item.height = y + self.px(24.);
        item
    }
}

// ── Painting ────────────────────────────────────────────────────────────────

pub struct Ink<'a> {
    pub sel: Range<usize>,
    pub focused: bool,
    pub finds: &'a [Range<usize>],
    pub find: Option<usize>,
    pub marked: Option<Range<usize>>,
    pub tools: bool,
    pub zoom: f32,
}

fn paint_backs(p: &Piece, by: Point<Pixels>, window: &mut Window) {
    for (b, c) in p.backs() {
        window.paint_quad(fill(b + by, c).corner_radii(px(4.)));
    }
}

fn paint_piece(p: &Piece, by: Point<Pixels>, window: &mut Window, cx: &mut App) {
    for part in &p.parts {
        let at = by + p.at + part.at;
        let _ = part.line.paint(at, p.row_height, TextAlign::Left, None, window, cx);
    }
}

pub fn paint(item: &mut Item, by: Point<Pixels>, ink: &Ink, window: &mut Window, cx: &mut App) {
    for f in &item.fills {
        window.paint_quad(fill(f.bounds + by, f.color).corner_radii(f.corners));
    }
    for p in &item.pieces {
        paint_backs(p, by, window);
        let reaches = |r: &Range<usize>| r.start <= p.source.end && r.end >= p.source.start;
        let clip = |r: &Range<usize>| r.start.max(p.source.start)..r.end.max(p.source.start);
        for (i, r) in ink.finds.iter().enumerate().filter(|(_, r)| reaches(r)) {
            for b in p.boxes(clip(r), false) {
                window.paint_quad(fill(b + by, color("ansi3").opacity(if ink.find == Some(i) { 0.6 } else { 0.3 })));
            }
        }
        if !ink.sel.is_empty() && reaches(&ink.sel) {
            let c = if ink.focused { color("selection") } else { color("selection").opacity(0.5) };
            for b in p.boxes(clip(&ink.sel), p.cell.is_none()) {
                window.paint_quad(fill(b + by, c));
            }
        }
        paint_piece(p, by, window, cx);
        if let Some(m) = ink.marked.as_ref().filter(|m| reaches(m)) {
            for b in p.boxes(clip(m), false) {
                window.paint_quad(fill(Bounds::new(point(b.left(), b.bottom() - px(3.)) + by, size(b.size.width, px(1.))), color("foreground")));
            }
        }
    }
    for p in &item.still {
        paint_backs(p, by, window);
        paint_piece(p, by, window, cx);
    }
    for (b, done) in &item.checks {
        let b = *b + by;
        let r = px(3. * ink.zoom);
        if *done {
            window.paint_quad(fill(b, color("accent")).corner_radii(r));
            let mut path = PathBuilder::stroke(px(1.8 * ink.zoom));
            let at = |x: f32, y: f32| b.origin + point(b.size.width * x, b.size.height * y);
            path.move_to(at(0.24, 0.52));
            path.line_to(at(0.43, 0.71));
            path.line_to(at(0.77, 0.3));
            if let Ok(path) = path.build() {
                window.paint_path(path, color("background"));
            }
        } else {
            window.paint_quad(quad(b, r, transparent_black(), px(1.), color("muted"), BorderStyle::Solid));
        }
    }
    for (_, el) in &mut item.elements {
        el.paint(window, cx);
    }
    if ink.tools {
        for (b, text) in &item.tools {
            let b = *b + by;
            window.paint_quad(quad(b, px(5. * ink.zoom), color("raised"), px(1.), color("border"), BorderStyle::Solid));
            let _ = text.paint(b.origin + point(px(6. * ink.zoom), px(ink.zoom)), px(16. * ink.zoom), TextAlign::Left, None, window, cx);
        }
    }
}
