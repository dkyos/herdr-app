//! HERDR fork: a note edited as it is drawn, as in Obsidian's live preview, in the app's own
//! drawing (GPUI): no web view, so it works where a browser engine isn't allowed.
//!
//! `note.open` puts the editor over a rectangle of the mod's pane; `note.send {message}` and
//! `page:<json>` in the mod's `nextCommand()` are how the two talk. The mod reads and writes the
//! files; the editor holds the text exactly as it was given and changes only what is typed.
//!
//! To the editor: setup, open, flush, text, title, jump, focus, answers, vault, complete.
//! From it: ready, change, stale, flushed, title, ask, complete, follow, focus, key.

mod buffer;
mod draw;
mod markdown;

use crate::settings::color;
use buffer::{Buffer, Selection};
use draw::{Hit, Id, Ink, Item, Media, Place, Scene};
use gpui::prelude::FluentBuilder as _;
use gpui::*;
use gpui_base::input::{Copy, Cut, IndentInline, Input, InputEvent, InputState, MoveDown, OutdentInline, Paste, Redo, SelectAll, Textarea, TextareaState, Undo};
use markdown::Target;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::time::Duration;

actions!(live_note, [Bold, Italic]);

/// Space kept clear of the editor inside its pane: top, left, right, bottom.
pub type Insets = [f64; 4];

struct Popup {
    from: usize,
    items: Vec<(String, String, String)>,
    at: usize,
}

struct Find {
    input: Entity<InputState>,
    found: Vec<Range<usize>>,
    at: Option<usize>,
    /// The note's edits when `found` was made.
    edits: u64,
}

/// The title while it is typed.
struct Naming {
    input: Entity<TextareaState>,
    text: String,
    _watch: Subscription,
}

/// The blocks on screen, as last drawn.
#[derive(Default)]
struct Frame {
    bounds: Bounds<Pixels>,
    left: Pixels,
    width: Pixels,
    items: Vec<(Pixels, Item)>,
}

pub struct Live {
    copy: u64,
    focus: FocusHandle,
    zoom: f32,
    buffer: Option<Buffer>,
    id: String,
    title: String,
    naming: Option<Naming>,
    wide: bool,
    /// Counts the texts handed to the mod.
    rev: u64,
    posted: String,
    post: Option<Task<()>>,
    words: HashMap<String, String>,
    links: HashMap<String, bool>,
    media: HashMap<String, Media>,
    asked: HashSet<String>,
    wanted: Vec<(bool, String)>,
    ask: Option<Task<()>>,
    /// The block at the top, and how far it is scrolled past.
    top: (Id, Pixels),
    /// Bring the cursor into view when next drawn; `Some(true)`: to the top.
    reveal: Option<bool>,
    goal: Option<Pixels>,
    upstream: bool,
    frame: Frame,
    /// What the mouse is selecting by: the place, and how many clicks.
    drag: Option<(Range<usize>, usize)>,
    mouse: Point<Pixels>,
    /// The block under the pointer, and whether it is on something to press.
    over: Option<(Id, bool)>,
    popup: Option<Popup>,
    requests: u64,
    find: Option<Find>,
    blink: bool,
    blinking: Option<Task<()>>,
    _watch: Vec<Subscription>,
}

fn regex_escape(s: &str) -> String {
    format!("(?i){}", regex::escape(s))
}

impl Live {
    pub fn new(copy: u64, zoom: f32, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus = cx.focus_handle();
        let watch = vec![
            cx.on_focus(&focus, window, |this, _, cx| {
                this.send(json!({ "t": "focus" }));
                this.beat(cx);
                cx.notify();
            }),
            cx.on_blur(&focus, window, |this, _, cx| {
                this.blinking = None;
                this.popup = None;
                if let Some(b) = &mut this.buffer {
                    b.marked = None;
                }
                this.hand_over();
                cx.notify();
            }),
        ];
        let this = Self {
            copy, focus, zoom,
            buffer: None,
            id: String::new(),
            title: String::new(),
            naming: None,
            wide: false,
            rev: 0,
            posted: String::new(),
            post: None,
            words: HashMap::new(),
            links: HashMap::new(),
            media: HashMap::new(),
            asked: HashSet::new(),
            wanted: Vec::new(),
            ask: None,
            top: (Id::Title, px(0.)),
            reveal: None,
            goal: None,
            upstream: false,
            frame: Frame::default(),
            drag: None,
            mouse: Point::default(),
            over: None,
            popup: None,
            requests: 0,
            find: None,
            blink: true,
            blinking: None,
            _watch: watch,
        };
        this.send(json!({ "t": "ready" }));
        this
    }

    pub fn focus_handle(&self) -> &FocusHandle {
        &self.focus
    }

    /// Whether the keyboard is in the note or its find bar.
    pub fn typing(&self, window: &Window, cx: &App) -> bool {
        self.focus.is_focused(window) || self.find.as_ref().is_some_and(|f| f.input.read(cx).focus_handle(cx).is_focused(window))
    }

    pub fn set_zoom(&mut self, zoom: f32, cx: &mut Context<Self>) {
        if self.zoom != zoom {
            self.zoom = zoom;
            cx.notify();
        }
    }

    fn send(&self, message: Value) {
        crate::mods::send_page_message(self.copy, &message.to_string());
    }

    // ── The mod ─────────────────────────────────────────────────────────────

    pub fn receive(&mut self, m: &Value, window: &mut Window, cx: &mut Context<Self>) {
        let text = |k: &str| m.get(k).and_then(Value::as_str).unwrap_or_default();
        match text("t") {
            "setup" => {
                if let Some(words) = m.get("words").and_then(Value::as_object) {
                    self.words = words.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_owned()))).collect();
                }
            }
            "open" => {
                self.hand_over();
                self.id = text("id").to_owned();
                self.title = text("title").to_owned();
                self.naming = None;
                self.wide = m.get("wide").and_then(Value::as_bool) == Some(true);
                self.rev = 0;
                self.posted = text("text").to_owned();
                self.buffer = Some(Buffer::new(&self.posted));
                self.links.clear();
                self.media.clear();
                self.asked.clear();
                self.wanted.clear();
                self.top = (Id::Title, px(0.));
                (self.goal, self.upstream, self.reveal, self.popup, self.drag) = (None, false, None, None, None);
                if let Some(f) = &mut self.find {
                    f.edits = u64::MAX;
                }
                if let Some(at) = m.get("at").and_then(Value::as_u64) {
                    self.jump(at as usize);
                }
            }
            "flush" => {
                self.hand_over();
                self.send(json!({ "t": "flushed", "n": m.get("n"), "id": self.id }));
            }
            "complete" if m.get("n").and_then(Value::as_u64) == Some(self.requests) => {
                let items: Vec<_> = m.get("items").and_then(Value::as_array).into_iter().flatten()
                    .map(|i| ["name", "folder", "link"].map(|k| i.get(k).and_then(Value::as_str).unwrap_or_default().to_owned()).into())
                    .collect();
                self.popup = self.link_start().filter(|_| !items.is_empty()).map(|from| Popup { from, items, at: 0 });
            }
            _ if self.buffer.is_none() || text("id") != self.id => return,
            "text" => {
                let force = m.get("force").and_then(Value::as_bool) == Some(true);
                let now = self.buffer.as_ref().map(|b| b.text().to_owned()).unwrap_or_default();
                if !force && (now != self.posted || m.get("rev").and_then(Value::as_u64) != Some(self.rev)) {
                    // Typed meanwhile: the mod keeps both until one is chosen.
                    self.rev += 1;
                    self.send(json!({ "t": "stale", "id": self.id, "rev": self.rev, "text": now }));
                    self.posted = now;
                    return;
                }
                self.post = None;
                self.posted = text("text").to_owned();
                if let Some(b) = &mut self.buffer {
                    b.replace_all(&self.posted);
                }
                self.popup = None;
            }
            // The name the note really has now, whatever was typed.
            "title" => self.title = text("title").to_owned(),
            "jump" => {
                self.jump(m.get("at").and_then(Value::as_u64).unwrap_or(0) as usize);
                self.focus.focus(window, cx);
            }
            "focus" => self.focus.focus(window, cx),
            "answers" => {
                for (k, v) in m.get("links").and_then(Value::as_object).into_iter().flatten() {
                    self.links.insert(k.clone(), v.as_bool() == Some(true));
                }
                for (k, v) in m.get("media").and_then(Value::as_object).into_iter().flatten() {
                    let s = |k: &str| v.get(k).and_then(Value::as_str);
                    let media = if v.get("missing").is_some() {
                        Media::Missing
                    } else if let Some(path) = s("path") {
                        Media::Picture(path.into())
                    } else if let Some(text) = s("text") {
                        Media::Note(text.to_owned())
                    } else {
                        Media::File
                    };
                    self.media.insert(k.clone(), media);
                }
            }
            "vault" => {
                // Notes came or went: ask again, drawing what is known until the answer.
                self.asked.clear();
                let links: Vec<_> = self.links.keys().cloned().collect();
                let media: Vec<_> = self.media.iter().filter(|(_, m)| matches!(m, Media::Missing)).map(|(k, _)| k.clone()).collect();
                self.send(json!({ "t": "ask", "id": self.id, "links": links, "media": media }));
            }
            _ => {}
        }
        cx.notify();
    }

    /// Gives the mod what was typed, which saves it.
    fn hand_over(&mut self) {
        self.post = None;
        let Some(b) = &self.buffer else { return };
        if b.text() != self.posted {
            self.posted = b.text().to_owned();
            self.rev += 1;
            self.send(json!({ "t": "change", "id": self.id, "rev": self.rev, "text": self.posted }));
        }
    }

    fn jump(&mut self, units: usize) {
        if let Some(b) = &mut self.buffer {
            let at = b.from_utf16(units);
            b.select(at, false);
            self.reveal = Some(true);
        }
    }

    /// Asks the mod about links and embeds that came into view.
    fn want(&mut self, links: Vec<String>, media: Vec<String>, cx: &mut Context<Self>) {
        for (is_link, key) in links.into_iter().map(|k| (true, k)).chain(media.into_iter().map(|k| (false, k))) {
            // A picture on the web isn't loaded: it is shown as a link.
            if !is_link && (key.starts_with("md:http://") || key.starts_with("md:https://")) {
                continue;
            }
            let known = if is_link { self.links.contains_key(&key) } else { self.media.contains_key(&key) };
            if !known && self.asked.insert(format!("{is_link}{key}")) {
                self.wanted.push((is_link, key));
            }
        }
        if !self.wanted.is_empty() && self.ask.is_none() {
            self.ask = Some(cx.spawn(async move |this, cx| {
                cx.background_executor().timer(Duration::from_millis(30)).await;
                let _ = this.update(cx, |this, _| {
                    this.ask = None;
                    let of = |want: bool| this.wanted.iter().filter(|(l, _)| *l == want).map(|(_, k)| k.clone()).collect::<Vec<_>>();
                    this.send(json!({ "t": "ask", "id": this.id, "links": of(true), "media": of(false) }));
                    this.wanted.clear();
                });
            }));
        }
    }

    // ── After each change ───────────────────────────────────────────────────

    /// Does something to the note and what follows from it.
    fn act(&mut self, cx: &mut Context<Self>, f: impl FnOnce(&mut Buffer)) {
        let Some(b) = &mut self.buffer else { return };
        let before = b.edits;
        f(b);
        let edited = b.edits != before;
        (self.goal, self.upstream) = (None, false);
        self.moved(cx);
        if edited {
            let wait = Duration::from_millis((20 + b_len(&self.buffer) as u64 / 1000).min(150));
            if self.post.is_none() {
                self.post = Some(cx.spawn(async move |this, cx| {
                    cx.background_executor().timer(wait).await;
                    let _ = this.update(cx, |this, _| this.hand_over());
                }));
            }
            self.suggest();
        } else {
            self.popup = None;
        }
    }

    fn moved(&mut self, cx: &mut Context<Self>) {
        self.reveal = Some(false);
        self.beat(cx);
        cx.notify();
    }

    /// The cursor shows, then blinks.
    fn beat(&mut self, cx: &mut Context<Self>) {
        self.blink = true;
        self.blinking = Some(cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_millis(530)).await;
                let go = this.update(cx, |this, cx| {
                    this.blink = !this.blink;
                    cx.notify();
                });
                if go.is_err() {
                    break;
                }
            }
        }));
    }

    /// Where the text of a "[[" being typed starts.
    fn link_start(&self) -> Option<usize> {
        let b = self.buffer.as_ref()?;
        let at = b.sel.head;
        let line = b.structure().lines[b.line_of(at)].range.start;
        let from = b.text()[line..at].rfind("[[")? + 2;
        (b.sel.is_empty() && !b.text()[line + from..at].contains([']', '|', '#'])).then_some(line + from)
    }

    fn suggest(&mut self) {
        self.requests += 1;
        match self.link_start() {
            Some(from) => {
                let q = self.buffer.as_ref().map(|b| b.text()[from..b.sel.head].to_owned());
                self.send(json!({ "t": "complete", "n": self.requests, "q": q }));
            }
            None => self.popup = None,
        }
    }

    fn accept(&mut self, at: usize, cx: &mut Context<Self>) {
        if let Some(p) = self.popup.take()
            && let Some((_, _, link)) = p.items.get(at)
        {
            self.act(cx, |b| b.complete(p.from, link));
            self.popup = None;
            self.requests += 1;
        }
    }

    // ── Moving ──────────────────────────────────────────────────────────────

    fn with_scene<R>(&self, window: &mut Window, cx: &mut App, f: impl FnOnce(&Scene, &mut Window, &mut App) -> R) -> Option<R> {
        let b = self.buffer.as_ref()?;
        let sel = self.typing(window, cx).then(|| b.sel.range());
        // An emptied title keeps its row.
        let title = self.naming.as_ref().map_or(&*self.title, |n| if n.text.is_empty() { " " } else { &n.text });
        let scene = Scene { text: b.text(), structure: b.structure(), sel, buffer: Some(b), title, links: &self.links, media: &self.media, words: &self.words, zoom: self.zoom, width: self.frame.width };
        Some(f(&scene, window, cx))
    }

    fn go(&mut self, at: usize, extend: bool, cx: &mut Context<Self>) {
        self.act(cx, |b| b.select(at, extend));
    }

    fn go_place(&mut self, p: Place, extend: bool, cx: &mut Context<Self>) {
        self.go(p.source, extend, cx);
        self.upstream = p.upstream && self.buffer.as_ref().is_some_and(|b| b.sel.head == p.source);
    }

    /// Up or down one row, keeping the column.
    /// Answers whether that was up from the first row, where the title is.
    fn vertical(&mut self, down: bool, extend: bool, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(b) = &self.buffer else { return false };
        let out = std::cell::Cell::new(false);
        let (head, upstream, goal) = (b.sel.head, self.upstream, self.goal);
        let found = self.with_scene(window, cx, |scene, window, cx| {
            let items = scene.items();
            let line = b.line_of(head);
            let i = items.iter().position(|id| holds(*id, line, scene))?;
            let item = scene.lay(items[i], window, cx);
            let piece = item.piece(head)?;
            let x = goal.unwrap_or_else(|| piece.caret(head, upstream).left());
            if let Some(p) = piece.row_step(head, upstream, down, x) {
                return Some((Some(p), x));
            }
            if let Some((_, col)) = piece.cell {
                // The cell above or below, the row at its near side.
                if let Some(to) = b.row_step(head, down) {
                    let l2 = b.line_of(to);
                    let to_piece = item.pieces.iter().filter(|p| p.cell.is_some_and(|(n, c)| n == l2 && c <= col)).next_back()?;
                    return Some((Some(to_piece.edge_row(!down, x)), x));
                }
                return Some((None, x));
            }
            let next = if down { items.get(i + 1) } else { i.checked_sub(1).and_then(|i| items.get(i)) };
            let edge = |at| Some((Some(Place { source: at, upstream: false }), x));
            match next {
                None => edge(if down { b.text().len() } else { 0 }),
                Some(Id::Title) => { out.set(true); edge(0) }
                Some(Id::Front) => {
                    let front = scene.structure.front.clone()?;
                    edge(scene.structure.lines[if down { front.start } else { front.end - 1 }].range.start)
                }
                Some(id) => {
                    let item = scene.lay(*id, window, cx);
                    // In a table, the row next to here.
                    let near = item.pieces.iter().map(|p| p.cell.map_or(0, |c| c.0));
                    let row = if down { near.min() } else { near.max() }?;
                    let piece = item.pieces.iter().filter(|p| p.cell.is_none_or(|c| c.0 == row)).min_by(|a, b| {
                        let away = |p: &draw::Piece| f32::from((p.at.x - x).max(x - p.at.x - p.width).max(px(0.)));
                        away(a).total_cmp(&away(b))
                    });
                    Some((Some(piece?.edge_row(!down, x)), x))
                }
            }
        }).flatten();
        match found {
            Some((Some(p), x)) => {
                self.go_place(p, extend, cx);
                self.goal = Some(x);
            }
            // Out of a table.
            Some((None, x)) => {
                if extend {
                    let t = b.drawn_table(b.line_of(head));
                    let lines = &b.structure().lines;
                    if let Some(t) = t {
                        let to = if down { lines.get(t.end).map_or(b.text().len(), |l| l.range.start) } else { t.start.checked_sub(1).map_or(0, |n| lines[n].range.end) };
                        self.go(to, true, cx);
                    }
                } else {
                    self.act(cx, |b| { b.leave_table(down); });
                }
                self.goal = Some(x);
            }
            None => {}
        }
        out.get()
    }

    fn row_edge(&mut self, end: bool, extend: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(p) = self.edge_place(end, window, cx) else { return };
        self.go_place(p, extend, cx);
    }

    fn edge_place(&self, end: bool, window: &mut Window, cx: &mut App) -> Option<Place> {
        let b = self.buffer.as_ref()?;
        let head = b.sel.head;
        let line = b.line_of(head);
        let mut p = self.with_scene(window, cx, |scene, window, cx| {
            let id = scene.items().into_iter().find(|id| holds(*id, line, scene))?;
            let item = scene.lay(id, window, cx);
            Some(item.piece(head)?.row_edge(head, self.upstream, end))
        }).flatten()?;
        // First to where a list item's own text starts, then to the line's start.
        if !end && b.cell_at(head).is_none() {
            let start = b.structure().lines[line].range.start;
            let text = markdown::item(b.line(line)).map_or(start, |i| start + i.text);
            if p.source <= text {
                p = Place { source: if head > text { text } else { start }, upstream: false };
            }
        }
        Some(p)
    }

    fn page(&mut self, down: bool, extend: bool, window: &mut Window, cx: &mut Context<Self>) {
        let rows = (self.frame.bounds.size.height / px(24. * self.zoom)) as usize;
        for _ in 0..rows.saturating_sub(2).max(1) {
            self.vertical(down, extend, window, cx);
        }
    }

    // ── Keys ────────────────────────────────────────────────────────────────

    fn key(&mut self, ev: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if self.buffer.is_none() {
            return;
        }
        let k = &ev.keystroke;
        let m = k.modifiers;
        let (shift, alt, ctrl) = (m.shift, m.alt, m.control && !m.secondary(cx));
        let main = m.secondary(cx);
        let mac = cfg!(target_os = "macos");
        let word = if mac { alt } else { main };
        let popup = self.popup.is_some() && !main && !alt && !ctrl;
        let key = match (ctrl && mac, k.key.as_str()) {
            (true, "a") => "home",
            (true, "e") => "end",
            (true, "b") => "left",
            (true, "f") => "right",
            (true, "p") => "up",
            (true, "n") => "down",
            (true, "h") => "backspace",
            (true, "d") => "delete",
            (_, k) => k,
        };
        match key {
            "up" | "down" if popup => {
                if let Some(p) = &mut self.popup {
                    p.at = (p.at + if key == "down" { 1 } else { p.items.len() - 1 }) % p.items.len();
                }
                cx.notify();
            }
            "enter" if popup && !shift => {
                let at = self.popup.as_ref().map_or(0, |p| p.at);
                self.accept(at, cx);
            }
            "escape" => {
                if self.popup.take().is_none() {
                    if self.find.is_some() {
                        self.close_find(window, cx);
                    } else {
                        let head = self.buffer.as_ref().map_or(0, |b| b.sel.head);
                        self.go(head, false, cx);
                    }
                }
                cx.notify();
            }
            "left" | "right" => {
                let right = key == "right";
                if main && mac {
                    self.row_edge(right, shift, window, cx);
                } else {
                    self.act(cx, |b| {
                        let r = b.sel.range();
                        let to = match (word, right) {
                            (false, _) if !b.sel.is_empty() && !shift => if right { r.end } else { r.start },
                            (true, true) => b.word_right(b.sel.head),
                            (true, false) => b.word_left(b.sel.head),
                            (false, true) => b.right(b.sel.head),
                            (false, false) => b.left(b.sel.head),
                        };
                        b.select(to, shift);
                    });
                }
            }
            "up" | "down" if main && mac => {
                let end = self.buffer.as_ref().map_or(0, |b| b.text().len());
                self.go(if key == "down" { end } else { 0 }, shift, cx);
            }
            "up" | "down" => {
                if self.vertical(key == "down", shift, window, cx) && !shift {
                    self.name(self.title.len(), window, cx);
                }
            }
            "home" | "end" if main => {
                let end = self.buffer.as_ref().map_or(0, |b| b.text().len());
                self.go(if key == "end" { end } else { 0 }, shift, cx);
            }
            "home" | "end" => self.row_edge(key == "end", shift, window, cx),
            "pageup" | "pagedown" => self.page(key == "pagedown", shift, window, cx),
            "enter" if !main => self.act(cx, |b| if shift && b.cell_at(b.sel.head).is_some() { b.insert("\n") } else { b.enter() }),
            "backspace" if main && mac => {
                let to = self.edge_place(false, window, cx).map_or(0, |p| p.source);
                self.act(cx, |b| b.delete(|b, at| if to < at { to } else { b.left(at) }));
            }
            "backspace" if word => self.act(cx, |b| b.delete(Buffer::word_left)),
            "backspace" => self.act(cx, Buffer::backspace),
            "delete" if word => self.act(cx, |b| b.delete(Buffer::word_right)),
            "delete" => self.act(cx, |b| b.delete(Buffer::right)),
            "k" if ctrl && mac => {
                let to = self.edge_place(true, window, cx).map_or(0, |p| p.source);
                self.act(cx, |b| b.delete(|b, at| if to > at { to } else { b.right(at) }));
            }
            "tab" => self.tab(shift, cx),
            "a" if main => self.act(cx, Buffer::select_all),
            "c" if main => self.copy(cx),
            "x" if main => self.cut(cx),
            "v" if main => self.paste(cx),
            "z" if main => self.act(cx, |b| { if shift { b.redo() } else { b.undo() }; }),
            "y" if main && !mac => self.act(cx, |b| { b.redo(); }),
            "f" if main && !shift && !alt => self.open_find(window, cx),
            "g" if main => self.find_next(shift, cx),
            // Keys the mod acts on, which it doesn't get while the note has the keyboard.
            "o" | "e" | "s" if main && !shift && !alt && !m.control || matches!(key, "o" | "e" | "s") && main && !mac => {
                self.hand_over();
                self.send(json!({ "t": "key", "key": format!("cmd-{key}") }));
            }
            _ => return,
        }
        cx.stop_propagation();
    }

    fn tab(&mut self, out: bool, cx: &mut Context<Self>) {
        match &self.popup {
            Some(p) if !out => self.accept(p.at, cx),
            _ => self.act(cx, |b| b.tab(out)),
        }
    }

    fn copy(&mut self, cx: &mut Context<Self>) {
        if let Some(b) = self.buffer.as_ref().filter(|b| !b.sel.is_empty()) {
            cx.write_to_clipboard(ClipboardItem::new_string(b.selected().to_owned()));
        }
    }

    fn cut(&mut self, cx: &mut Context<Self>) {
        if self.buffer.as_ref().is_some_and(|b| !b.sel.is_empty()) {
            self.copy(cx);
            self.act(cx, |b| b.insert(""));
        }
    }

    fn paste(&mut self, cx: &mut Context<Self>) {
        let Some(text) = cx.read_from_clipboard().and_then(|c| c.text()) else { return };
        let link = markdown::is_url(&text);
        self.act(cx, |b| {
            // An address over a selection makes it a link.
            if link && !b.sel.is_empty() && !b.selected().contains(['\n', '[', ']']) {
                let label = b.selected().to_owned();
                b.insert(&format!("[{label}]({})", text.trim()));
            } else {
                b.insert(&text);
            }
        });
    }

    // ── The title ───────────────────────────────────────────────────────────

    /// Types in the title, which is the file's name. It takes effect when it is left.
    fn name(&mut self, at: usize, window: &mut Window, cx: &mut Context<Self>) {
        if self.naming.is_none() {
            let text = self.title.clone();
            let input = cx.new(|cx| TextareaState::new(window, cx).auto_grow(1, 50).submit_on_enter(true).default_value(text.clone()));
            let watch = cx.subscribe_in(&input, window, |this, input, ev: &InputEvent, window, cx| match ev {
                InputEvent::Change => {
                    // A name has one line, however it was pasted.
                    let typed = input.read(cx).value().to_string();
                    let text = buffer::clean(&typed).split(['\n', '\r', '\t']).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ");
                    if text != typed {
                        input.update(cx, |input, cx| {
                            input.set_value(text.clone(), window, cx);
                            input.set_selected_range(text.len()..text.len(), cx);
                        });
                    }
                    if let Some(n) = &mut this.naming {
                        n.text = text;
                    }
                    cx.notify();
                }
                InputEvent::PressEnter { .. } => this.named(true, true, window, cx),
                InputEvent::Blur => this.named(true, false, window, cx),
                _ => {}
            });
            self.naming = Some(Naming { input, text, _watch: watch });
        }
        self.popup = None;
        (self.top, self.reveal) = ((Id::Title, px(0.)), None);
        if let Some(n) = &self.naming {
            n.input.clone().update(cx, |input, cx| {
                input.focus(window, cx);
                input.set_selected_range(at..at, cx);
            });
        }
        cx.notify();
    }

    /// Done with the title: the mod renames the file, or says that it is still the old name.
    fn named(&mut self, keep: bool, to_note: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(n) = self.naming.take() else { return };
        if keep && n.text != self.title {
            self.title = n.text;
            self.hand_over();
            self.send(json!({ "t": "title", "id": self.id, "title": self.title }));
        }
        if to_note {
            let first = self.buffer.as_ref().map_or(0, |b| b.structure().front.as_ref().map_or(0, |f| b.structure().lines.get(f.end).map_or(0, |l| l.range.start)));
            self.go(first, false, cx);
            self.focus.focus(window, cx);
        }
        cx.notify();
    }

    // ── Finding ─────────────────────────────────────────────────────────────

    fn open_find(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let picked = self.buffer.as_ref().map(|b| b.selected().to_owned()).filter(|s| !s.is_empty() && !s.contains('\n'));
        if self.find.is_none() {
            let input = cx.new(|cx| InputState::new(window, cx).placeholder(crate::i18n::tr("Find")));
            self._watch.push(cx.subscribe(&input, |this, _, ev: &InputEvent, cx| match ev {
                InputEvent::Change => {
                    if let Some(f) = &mut this.find {
                        (f.edits, f.at) = (u64::MAX, None);
                    }
                    this.search(cx);
                    this.find_next(false, cx);
                }
                InputEvent::PressEnter { shift, .. } => this.find_next(*shift, cx),
                _ => {}
            }));
            self.find = Some(Find { input, found: Vec::new(), at: None, edits: u64::MAX });
        }
        if let Some(f) = &self.find {
            f.input.clone().update(cx, |input, cx| {
                if let Some(s) = picked {
                    input.set_value(s, window, cx);
                }
                input.focus(window, cx);
                input.select_all(window, cx);
            });
        }
        self.search(cx);
        cx.notify();
    }

    fn close_find(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.find = None;
        self._watch.truncate(2);
        self.focus.focus(window, cx);
        cx.notify();
    }

    fn search(&mut self, cx: &App) {
        let (Some(f), Some(b)) = (&mut self.find, &self.buffer) else { return };
        if f.edits == b.edits {
            return;
        }
        f.edits = b.edits;
        let q = f.input.read(cx).value().to_string();
        f.found = if q.is_empty() { Vec::new() } else { regex::Regex::new(&regex_escape(&q)).map(|r| r.find_iter(b.text()).map(|m| m.range()).take(10_000).collect()).unwrap_or_default() };
        f.at = f.at.filter(|i| *i < f.found.len());
    }

    fn find_next(&mut self, back: bool, cx: &mut Context<Self>) {
        self.search(cx);
        let (Some(f), Some(b)) = (&mut self.find, &mut self.buffer) else { return };
        if f.found.is_empty() {
            return cx.notify();
        }
        let n = f.found.len();
        let at = match f.at {
            Some(i) => (i + if back { n - 1 } else { 1 }) % n,
            None => f.found.iter().position(|r| r.start >= b.sel.range().start).unwrap_or(0),
        };
        f.at = Some(at);
        b.select_range(f.found[at].clone());
        self.moved(cx);
    }

    // ── The mouse ───────────────────────────────────────────────────────────

    /// The block under a point of the window, and the point in it.
    fn block_at(&self, p: Point<Pixels>) -> Option<(&Item, Point<Pixels>)> {
        let f = &self.frame;
        let y = p.y - f.bounds.top();
        let i = f.items.iter().rposition(|(top, _)| *top <= y).unwrap_or(0);
        f.items.get(i).map(|(top, item)| (item, point(p.x - f.bounds.left() - f.left, y - *top)))
    }

    fn place_at(&self, p: Point<Pixels>) -> Option<Place> {
        let (item, at) = self.block_at(p)?;
        if let Some(piece) = item.piece_at(at) {
            return Some(piece.place(at));
        }
        // The title and closed properties: the text after them.
        let b = self.buffer.as_ref()?;
        let line = if item.id == Id::Front { b.structure().front.as_ref()?.end } else { 0 };
        Some(Place { source: b.structure().lines.get(line).map_or(b.text().len(), |l| l.range.start), upstream: false })
    }

    fn follow(&self, target: &Target, new_tab: bool) {
        let url = match target {
            Target::Wiki(raw) => format!("vault:{}", encode(raw)),
            Target::Tag(tag) => format!("vault-tag:{}", encode(tag)),
            Target::Url(url) => url.clone(),
        };
        self.send(json!({ "t": "follow", "url": url, "newTab": new_tab }));
    }

    fn down(&mut self, ev: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        self.send(json!({ "t": "press" }));
        if let Some(to) = self.block_at(ev.position).and_then(|(item, at)| item.title(at)) {
            window.prevent_default();
            return self.name(to, window, cx);
        }
        self.named(true, false, window, cx);
        self.focus.focus(window, cx);
        // The pane under this doesn't take the keyboard back.
        window.prevent_default();
        self.popup = None;
        if let Some(b) = &mut self.buffer {
            // What was being composed stays as it is.
            b.marked = None;
        }
        window.invalidate_character_coordinates();
        let Some((item, at)) = self.block_at(ev.position) else { return };
        let (main, shift) = (ev.modifiers.secondary(cx), ev.modifiers.shift);
        let hit = item.hits.iter().find(|(b, _)| b.contains(&at)).map(|(_, h)| h.clone());
        let target = item.pieces.iter().find_map(|p| p.target(at));
        match hit {
            Some(Hit::Task(at)) => return self.act(cx, |b| b.toggle_task(at)),
            Some(Hit::Front) => {
                let to = self.buffer.as_ref().and_then(|b| b.structure().lines.get(1).map(|l| l.range.start)).unwrap_or(0);
                return self.go(to, false, cx);
            }
            Some(Hit::AddRow(line)) => return self.act(cx, |b| b.add_row(b.structure().table_at(line).map_or(line, |t| t.start), 0)),
            Some(Hit::Source(line)) => return self.act(cx, |b| b.show_raw_table(line)),
            Some(Hit::Picture(at)) => return self.go(at, shift, cx),
            Some(Hit::Embed(key)) => {
                let target = key.strip_prefix("md:").map_or_else(|| Target::Wiki(key.clone()), |url| Target::Url(url.to_owned()));
                return self.follow(&target, main);
            }
            Some(Hit::Cell { line, col }) if !item.pieces.iter().any(|p| p.cell == Some((line, col))) => {
                return self.act(cx, |b| {
                    if let Some(at) = b.drawn_table(line).and_then(|t| b.ensure_cell(&t, line, col)) {
                        b.select(at, false);
                    }
                });
            }
            _ => {}
        }
        if let Some((r, target)) = target
            && !shift && !ev.modifiers.alt && ev.click_count == 1
        {
            // A link being edited (its marks are showing) takes the cursor; ⌘ follows it even so.
            let editing = self.buffer.as_ref().is_some_and(|b| b.sel.range().start <= r.end && b.sel.range().end >= r.start) && self.reveal.is_none();
            if main || !editing {
                self.hand_over();
                return self.follow(&target, main);
            }
        }
        let Some(p) = self.place_at(ev.position) else { return };
        let Some(b) = &self.buffer else { return };
        let r = match ev.click_count {
            _ if shift => p.source..p.source,
            2 => b.word_at(p.source),
            n if n > 2 => b.cell_at(p.source).map_or_else(|| b.structure().lines[b.line_of(p.source)].range.clone(), |c| c.text),
            _ => p.source..p.source,
        };
        if shift {
            self.go_place(p, true, cx);
            let a = self.buffer.as_ref().map_or(0, |b| b.sel.anchor);
            self.drag = Some((a..a, 1));
        } else if r.is_empty() {
            self.go_place(p, false, cx);
            self.drag = Some((r, 1));
        } else {
            self.act(cx, |b| b.select_range(r.clone()));
            self.drag = Some((r, ev.click_count));
        }
        // The click is where the eyes are already.
        self.reveal = None;
    }

    fn drag_to(&mut self, position: Point<Pixels>, cx: &mut Context<Self>) {
        let (Some((from, clicks)), Some(p)) = (self.drag.clone(), self.place_at(position)) else { return };
        let Some(b) = &mut self.buffer else { return };
        let to = match clicks {
            2 => b.word_at(p.source),
            n if n > 2 => b.structure().lines[b.line_of(p.source)].range.clone(),
            _ => p.source..p.source,
        };
        let (anchor, head) = if to.start < from.start { (from.end, to.start) } else { (from.start, to.end) };
        if (Selection { anchor, head }) != b.sel {
            b.sel = Selection::at(anchor);
            b.select(head, true);
            self.upstream = p.upstream;
            cx.notify();
        }
    }

    fn under(&self, p: Point<Pixels>, focused: bool) -> Option<(Id, bool)> {
        let b = self.buffer.as_ref()?;
        let (item, at) = self.block_at(p)?;
        let hit = item.hits.iter().find(|(b, _)| b.contains(&at)).map(|(_, h)| h);
        let link = |r: Range<usize>| !focused || b.sel.range().start > r.end || b.sel.range().end < r.start;
        let hand = matches!(hit, Some(Hit::Task(_) | Hit::Embed(_) | Hit::AddRow(_) | Hit::Source(_)))
            || item.pieces.iter().any(|p| p.target(at).is_some_and(|(r, _)| link(r)));
        Some((item.id, hand))
    }

    fn scroll(&mut self, by: Pixels, cx: &mut Context<Self>) {
        self.top.1 -= by;
        self.reveal = None;
        cx.notify();
    }

    // ── Drawing ─────────────────────────────────────────────────────────────

    /// Lays out what is on screen, from the block at the top.
    fn layout(&mut self, bounds: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let z = self.zoom;
        let pad = px(32. * z);
        let room = bounds.size.width - pad * 2.;
        let width = if self.wide { room } else { room.min(px(740. * z)) }.max(px(80.));
        let left = ((bounds.size.width - width) / 2.).max(px(0.));
        (self.frame.bounds, self.frame.left, self.frame.width) = (bounds, left, width);
        let view = bounds.size.height;
        // A selection dragged past an edge scrolls.
        if self.drag.is_some() {
            let over = (self.mouse.y - bounds.bottom()).max(px(0.)) - (bounds.top() - self.mouse.y).max(px(0.));
            if over != px(0.) {
                self.top.1 += (over / 4.).clamp(px(-24.), px(24.));
                window.request_animation_frame();
                let to = self.mouse;
                cx.defer_in(window, move |this, _, cx| this.drag_to(to, cx));
            }
        }
        let (top, reveal, upstream) = (self.top, self.reveal, self.upstream);
        let Some(b) = &self.buffer else {
            self.frame.items.clear();
            return;
        };
        let head = b.sel.head;
        let laid = self.with_scene(window, cx, |scene, window, cx| {
            let ids = scene.items();
            let find = |id: Id| ids.iter().position(|i| *i == id).or_else(|| {
                // The block changed its kind (a table, the properties): the one with its line.
                let line = match id { Id::Line(n) | Id::Table(n) => n, _ => 0 };
                ids.iter().position(|i| holds(*i, line.min(scene.structure.lines.len() - 1), scene))
            }).unwrap_or(0);
            let (mut i, mut off) = (find(top.0), top.1);
            let mut cache: HashMap<usize, Item> = HashMap::new();
            macro_rules! lay { ($i:expr) => {{ let i = $i; cache.entry(i).or_insert_with(|| scene.lay(ids[i], window, cx)) }}; }
            let cursor = ids.iter().position(|id| holds(*id, b.line_of(head), scene));
            if let (Some(start), Some(c)) = (reveal, cursor) {
                let caret = lay!(c).piece(head).map_or(Bounds::default(), |p| p.caret(head, upstream));
                let margin = px(24. * z).min(view / 4.);
                // How far the cursor's block is below the top, if that is near enough to matter.
                let mut y = -off;
                let near = if c >= i {
                    for k in i..c {
                        if y > view { break }
                        y += lay!(k).height;
                    }
                    y <= view
                } else {
                    for k in (c..i).rev() {
                        if y < -view { break }
                        y -= lay!(k).height;
                    }
                    y >= -view
                };
                let (t, e) = (y + caret.top(), y + caret.bottom());
                if start || !near && c < i {
                    (i, off) = (c, caret.top() - margin);
                } else if !near {
                    (i, off) = (c, caret.bottom() + margin - view);
                } else if t < margin {
                    off += t - margin;
                } else if e > view - margin {
                    off += e - view + margin;
                }
            }
            // Settles the top on a block that is on screen.
            for _ in 0..3 {
                while off < px(0.) && i > 0 {
                    i -= 1;
                    off += lay!(i).height;
                }
                while i + 1 < ids.len() && off >= lay!(i).height {
                    off -= lay!(i).height;
                    i += 1;
                }
                if i == 0 {
                    off = off.max(px(0.));
                }
                // The end may come up to the middle, not away.
                let mut y = -off;
                let mut k = i;
                while k < ids.len() && y < view {
                    y += lay!(k).height;
                    k += 1;
                }
                let short = view * 0.6 - y;
                if k < ids.len() || short <= px(0.) || (i == 0 && off <= px(0.)) {
                    break;
                }
                off -= short;
            }
            let mut out = Vec::new();
            let mut y = -off;
            let mut k = i;
            while k < ids.len() && y < view {
                lay!(k);
                let item = cache.remove(&k).unwrap();
                let height = item.height;
                out.push((y, item));
                y += height;
                k += 1;
            }
            (out, (ids[i], off))
        });
        let Some((mut items, top)) = laid else { return };
        self.top = top;
        self.reveal = None;
        for (y, item) in &mut items {
            if self.naming.is_some() {
                item.hide_title();
            }
            for (at, el) in &mut item.elements {
                el.prepaint_at(bounds.origin + point(left, *y) + *at, window, cx);
            }
        }
        let links = items.iter_mut().flat_map(|(_, i)| std::mem::take(&mut i.links)).collect();
        let media = items.iter_mut().flat_map(|(_, i)| std::mem::take(&mut i.media)).collect();
        self.frame.items = items;
        self.want(links, media, cx);
    }

    /// Where the title's field goes in the window, and the note's own box around it.
    fn title_place(&self) -> Option<(Bounds<Pixels>, Bounds<Pixels>)> {
        let f = &self.frame;
        let (y, item) = f.items.first().filter(|(_, i)| i.id == Id::Title)?;
        let (top, below) = (px(24. * self.zoom), px(14. * self.zoom));
        Some((f.bounds, Bounds::new(f.bounds.origin + point(f.left, *y + top), size(f.width, item.height - top - below))))
    }

    /// The cursor's box in the window, when it is on screen.
    fn caret(&self) -> Option<Bounds<Pixels>> {
        let b = self.buffer.as_ref()?;
        self.box_of(b.sel.head, self.upstream)
    }

    fn box_of(&self, at: usize, upstream: bool) -> Option<Bounds<Pixels>> {
        let f = &self.frame;
        f.items.iter().find_map(|(y, item)| Some(item.piece(at)?.caret(at, upstream) + f.bounds.origin + point(f.left, *y)))
    }

    fn paint(&mut self, hitbox: &Hitbox, window: &mut Window, cx: &mut Context<Self>) {
        let bounds = self.frame.bounds;
        let focused = self.focus.is_focused(window);
        self.search(cx);
        let caret = self.caret();
        let Some(b) = &self.buffer else { return };
        let inside = hitbox.is_hovered(window);
        let (finds, find) = self.find.as_ref().map_or((&[][..], None), |f| (&f.found[..], f.at));
        let over = self.over;
        if inside {
            window.set_cursor_style(if over.is_some_and(|(_, hand)| hand) { CursorStyle::PointingHand } else { CursorStyle::IBeam }, hitbox);
        }
        let mut ink = Ink { sel: b.sel.range(), focused, finds, find, marked: b.marked.clone(), tools: false, zoom: self.zoom };
        let left = self.frame.left;
        let blank = b.text().is_empty().then(|| self.words.get("empty").cloned()).flatten();
        let (lines, first) = (b.structure().lines.len(), self.frame.items.first().map(|(_, i)| i.id));
        window.with_content_mask(Some(ContentMask { bounds }), |window| {
            for (y, item) in &mut self.frame.items {
                ink.tools = inside && over.is_some_and(|(id, _)| id == item.id);
                draw::paint(item, bounds.origin + point(left, *y), &ink, window, cx);
            }
            if let (Some(text), Some(c)) = (blank, caret) {
                let run = TextRun { len: text.len(), font: font(crate::settings::get().ui_font_family.clone()), color: color("dim"), background_color: None, underline: None, strikethrough: None };
                let line = window.text_system().shape_line(text.into(), px(15. * self.zoom), &[run], None);
                let _ = line.paint(c.origin, c.size.height, TextAlign::Left, None, window, cx);
            }
            if focused && self.blink && b.sel.is_empty()
                && let Some(c) = caret
            {
                let inset = (c.size.height * 0.1).min(px(3.));
                window.paint_quad(fill(Bounds::new(c.origin + point(px(-1.), inset), size(px(2.), c.size.height - inset * 2.)), color("accent")));
            }
            // Where in the note this is, roughly: blocks off screen aren't measured.
            if let Some(Id::Line(n) | Id::Table(n)) = first {
                let track = bounds.size.height - px(48.);
                let at = track * (n as f32 / lines.max(1) as f32);
                window.paint_quad(fill(Bounds::new(point(bounds.right() - px(6.), bounds.top() + at), size(px(4.), px(48.))), color("border")).corner_radii(px(2.)));
            }
        });
    }
}

fn b_len(b: &Option<Buffer>) -> usize {
    b.as_ref().map_or(0, |b| b.text().len())
}

fn encode(s: &str) -> String {
    s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

/// Whether a block has this line.
fn holds(id: Id, line: usize, scene: &Scene) -> bool {
    match id {
        Id::Title => false,
        Id::Front => scene.structure.front.as_ref().is_some_and(|f| f.contains(&line)),
        Id::Line(n) => n == line,
        Id::Table(n) => scene.structure.table_at(n).is_some_and(|t| t.contains(&line)),
    }
}

impl EntityInputHandler for Live {
    fn text_for_range(&mut self, range: Range<usize>, adjusted: &mut Option<Range<usize>>, _: &mut Window, _: &mut Context<Self>) -> Option<String> {
        let b = self.buffer.as_ref()?;
        let r = b.from_utf16(range.start)..b.from_utf16(range.end);
        *adjusted = Some(b.utf16(r.start)..b.utf16(r.end));
        b.text().get(r).map(str::to_owned)
    }

    fn selected_text_range(&mut self, _: bool, _: &mut Window, _: &mut Context<Self>) -> Option<UTF16Selection> {
        let b = self.buffer.as_ref()?;
        let r = b.sel.range();
        Some(UTF16Selection { range: b.utf16(r.start)..b.utf16(r.end), reversed: b.sel.head < b.sel.anchor })
    }

    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        let b = self.buffer.as_ref()?;
        b.marked.as_ref().map(|m| b.utf16(m.start)..b.utf16(m.end))
    }

    fn unmark_text(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        if let Some(b) = &mut self.buffer {
            b.marked = None;
        }
        cx.notify();
    }

    fn replace_text_in_range(&mut self, range: Option<Range<usize>>, text: &str, window: &mut Window, cx: &mut Context<Self>) {
        // A key pressed while Korean is composed can come as a character: an arrow moves.
        if !text.is_empty() && buffer::clean(text).is_empty() {
            let Some(b) = &self.buffer else { return };
            let at = b.sel.head;
            match text.chars().next_back() {
                Some('\x1c' | '\u{f702}') => { let to = b.left(at); self.go(to, false, cx) }
                Some('\x1d' | '\u{f703}') => { let to = b.right(at); self.go(to, false, cx) }
                Some('\x1e' | '\u{f700}') => { self.vertical(false, false, window, cx); }
                Some('\x1f' | '\u{f701}') => { self.vertical(true, false, window, cx); }
                _ => {}
            }
            return;
        }
        self.act(cx, |b| {
            let range = range.map(|r| b.from_utf16(r.start)..b.from_utf16(r.end));
            b.compose(range, text, None);
        });
    }

    fn replace_and_mark_text_in_range(&mut self, range: Option<Range<usize>>, text: &str, selected: Option<Range<usize>>, _: &mut Window, cx: &mut Context<Self>) {
        self.act(cx, |b| {
            let range = range.map(|r| b.from_utf16(r.start)..b.from_utf16(r.end));
            let units = |n: usize| text.char_indices().scan(0, |u, (i, c)| { let at = *u; *u += c.len_utf16(); Some((at, i)) }).find(|(u, _)| *u >= n).map_or(text.len(), |(_, i)| i);
            let selected = selected.map_or(text.len()..text.len(), |s| units(s.start)..units(s.end));
            b.compose(range, text, Some(selected));
        });
    }

    fn bounds_for_range(&mut self, range: Range<usize>, _: Bounds<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<Bounds<Pixels>> {
        let at = self.buffer.as_ref()?.from_utf16(range.start);
        self.box_of(at, false)
    }

    fn character_index_for_point(&mut self, p: Point<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<usize> {
        let place = self.place_at(p)?;
        Some(self.buffer.as_ref()?.utf16(place.source))
    }

    fn accepts_text_input(&self, _: &mut Window, _: &mut Context<Self>) -> bool {
        self.buffer.is_some()
    }
}

impl Render for Live {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let (view, painter) = (cx.entity(), cx.entity());
        let z = self.zoom;
        let button = |id: &'static str, label: &'static str| {
            div().id(id).flex_none().w(px(26.)).h(px(26.)).flex().items_center().justify_center().rounded_sm().cursor_pointer().hover(|d| d.bg(color("hover"))).child(label)
        };
        div()
            .id("live-note")
            .relative()
            .size_full()
            .bg(color("background"))
            .child(
                div()
                    .size_full()
                    // The app's text field keys, where they mean the same here.
                    .key_context("Input LiveNote")
                    .track_focus(&self.focus)
                    .on_action(cx.listener(|this, _: &Bold, _, cx| this.act(cx, |b| b.wrap("**"))))
                    .on_action(cx.listener(|this, _: &Italic, _, cx| this.act(cx, |b| b.wrap("*"))))
                    .on_action(cx.listener(|this, _: &Copy, _, cx| this.copy(cx)))
                    .on_action(cx.listener(|this, _: &Cut, _, cx| this.cut(cx)))
                    .on_action(cx.listener(|this, _: &Paste, _, cx| this.paste(cx)))
                    .on_action(cx.listener(|this, _: &SelectAll, _, cx| this.act(cx, Buffer::select_all)))
                    .on_action(cx.listener(|this, _: &Undo, _, cx| this.act(cx, |b| { b.undo(); })))
                    .on_action(cx.listener(|this, _: &Redo, _, cx| this.act(cx, |b| { b.redo(); })))
                    .on_action(cx.listener(|this, _: &IndentInline, _, cx| this.tab(false, cx)))
                    .on_action(cx.listener(|this, _: &OutdentInline, _, cx| this.tab(true, cx)))
                    .on_key_down(cx.listener(Self::key))
                    .on_mouse_down(MouseButton::Left, cx.listener(Self::down))
                    .on_scroll(cx.listener(|this, ev: &ScrollEvent, _, cx| {
                        let by = ev.delta.pixel_delta(px(24. * this.zoom)).y;
                        this.scroll(by, cx);
                        cx.stop_propagation();
                    }))
                    .child(canvas(
                        move |bounds, window, cx| {
                            view.update(cx, |this, cx| this.layout(bounds, window, cx));
                            window.insert_hitbox(bounds, HitboxBehavior::Normal)
                        },
                        move |bounds, hitbox, window, cx| {
                            painter.update(cx, |this, cx| this.paint(&hitbox, window, cx));
                            let focus = painter.read(cx).focus.clone();
                            window.handle_input(&focus, ElementInputHandler::new(bounds, painter.clone()), cx);
                            let live = painter.clone();
                            window.on_mouse_event(move |ev: &MouseMoveEvent, phase, window, cx| {
                                if phase != DispatchPhase::Bubble { return }
                                live.update(cx, |this, cx| {
                                    this.mouse = ev.position;
                                    if this.drag.is_some() {
                                        if ev.pressed_button == Some(MouseButton::Left) { this.drag_to(ev.position, cx) } else { this.drag = None }
                                    }
                                    // The pointer's look and a table's buttons follow it.
                                    let over = if hitbox.is_hovered(window) { this.under(ev.position, this.focus.is_focused(window)) } else { None };
                                    if over != this.over {
                                        this.over = over;
                                        cx.notify();
                                    }
                                });
                            });
                            let live = painter.clone();
                            window.on_mouse_event(move |ev: &MouseUpEvent, _, _, cx| {
                                if ev.button == MouseButton::Left { live.update(cx, |this, _| this.drag = None) }
                            });
                        },
                    ).size_full()),
            )
            .when_some(self.naming.as_ref(), |d, n| {
                let field = div()
                    .id("live-title")
                    .size_full()
                    .occlude()
                    .font_family(draw::text_font()).font_weight(FontWeight::SEMIBOLD).text_size(px(draw::TITLE.0 * z)).line_height(px(draw::TITLE.1 * z)).text_color(color("foreground"))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .capture_action(cx.listener(|this, _: &MoveDown, window, cx| {
                        cx.stop_propagation();
                        this.named(true, true, window, cx);
                    }))
                    .on_key_down(cx.listener(|this, ev: &KeyDownEvent, window, cx| {
                        let (key, main) = (ev.keystroke.key.as_str(), ev.keystroke.modifiers.secondary(cx));
                        match key {
                            "escape" => this.named(false, true, window, cx),
                            "o" | "e" | "s" if main => {
                                this.named(true, true, window, cx);
                                this.send(json!({ "t": "key", "key": format!("cmd-{key}") }));
                            }
                            _ => return,
                        }
                        cx.stop_propagation();
                    }))
                    .child(Textarea::new(&n.input))
                    .into_any_element();
                let live = cx.entity();
                // After the note's own layout, which says where the title is now.
                d.child(canvas(
                    move |_, window, cx| {
                        let (bounds, place) = live.read(cx).title_place()?;
                        let mut field = field;
                        field.layout_as_root(place.size.map(AvailableSpace::Definite), window, cx);
                        window.with_content_mask(Some(ContentMask { bounds }), |window| field.prepaint_at(place.origin, window, cx));
                        Some((bounds, field))
                    },
                    |_, field, window, cx| {
                        if let Some((bounds, mut field)) = field {
                            window.with_content_mask(Some(ContentMask { bounds }), |window| field.paint(window, cx));
                        }
                    },
                ).absolute().size_full())
            })
            .when_some(self.popup.as_ref().zip(self.caret()), |d, (p, caret)| {
                d.child(deferred(anchored().position(caret.bottom_left() + point(px(0.), px(4.))).snap_to_window_with_margin(px(8.)).child(
                    div().id("live-links").w(px(320. * z)).max_h(px(300. * z)).overflow_y_scroll().py_1().rounded_md().border_1().border_color(color("border")).bg(color("popover")).shadow_md().text_size(px(13. * z))
                        .children(p.items.iter().enumerate().skip(p.at.saturating_sub(8)).take(9).map(|(i, (name, folder, _))| {
                            div().id(i).px_2().py_1().flex().gap_2().cursor_pointer()
                                .when(i == p.at, |d| d.bg(color("selected")))
                                .hover(|d| d.bg(color("hover")))
                                .child(div().min_w_0().truncate().text_color(color("foreground")).child(name.clone()))
                                .child(div().flex_none().max_w(px(140. * z)).truncate().text_color(color("dim")).child(folder.clone()))
                                .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, window, cx| {
                                    window.prevent_default();
                                    cx.stop_propagation();
                                    this.accept(i, cx);
                                }))
                        })),
                )))
            })
            .when_some(self.find.as_ref(), |d, f| {
                let count = if f.found.is_empty() { "0".to_owned() } else { format!("{}/{}", f.at.map_or(0, |i| i + 1), f.found.len()) };
                d.child(
                    div().absolute().top_2().right_4().w(px(360.)).max_w_full().min_h(px(38.)).flex().items_center().px_1().rounded_md().border_1().border_color(color("border")).bg(color("popover")).shadow_md()
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .on_key_down(cx.listener(|this, ev: &KeyDownEvent, window, cx| {
                            let k = &ev.keystroke;
                            if k.key == "escape" { this.close_find(window, cx) } else if k.key == "g" && k.modifiers.secondary(cx) { this.find_next(k.modifiers.shift, cx) } else { return }
                            cx.stop_propagation();
                        }))
                        .child(div().flex_1().min_w(px(48.)).child(Input::new(&f.input)))
                        .child(div().px_1().text_xs().text_color(color("muted")).child(count))
                        .child(button("live-find-up", "↑").on_click(cx.listener(|this, _, _, cx| this.find_next(true, cx))))
                        .child(button("live-find-down", "↓").on_click(cx.listener(|this, _, _, cx| this.find_next(false, cx))))
                        .child(button("live-find-close", "×").on_click(cx.listener(|this, _, window, cx| this.close_find(window, cx)))),
                )
            })
    }
}

#[cfg(test)]
mod tests;
