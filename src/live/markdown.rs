//! What a note's Markdown looks like, line by line: Obsidian's live preview drawn from the
//! source itself. Nothing here changes the text. A line's `Shown` is what is drawn of it and
//! how its places map to the source's; marks are left out unless the selection touches them.

use regex::Regex;
use std::ops::Range;
use std::sync::LazyLock;

pub const BOLD: u16 = 1;
pub const ITALIC: u16 = 1 << 1;
pub const STRIKE: u16 = 1 << 2;
pub const MARK: u16 = 1 << 3;
pub const CODE: u16 = 1 << 4;
pub const DIM: u16 = 1 << 5;
pub const LINK: u16 = 1 << 6;
pub const MISSING: u16 = 1 << 7;
pub const TAG: u16 = 1 << 8;
pub const LABEL: u16 = 1 << 9;

macro_rules! regex {
    ($name:ident, $re:expr) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($re).unwrap());
    };
}

regex!(FENCE, r"^\s*(`{3,}|~{3,})(.*)$");
regex!(DELIMITER, r"^\s{0,3}\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$");
regex!(HEADING, r"^ {0,3}(#{1,6})(?:[ \t]+|$)");
regex!(RULE, r"^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$");
regex!(UNDERLINE, r"^ {0,3}(=+|-{2,})[ \t]*$");
regex!(QUOTE, r"^(?: {0,3}> ?)+");
regex!(CALLOUT, r"^\[!([\w-]+)\]([+-]?)[ \t]*");
regex!(ITEM, r"^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+|$)");
regex!(TASK, r"^\[(.)\](?:[ \t]+|$)");
regex!(HTML_TAG, r"^</?[A-Za-z][^<>]*>");
regex!(BR, r"(?i)^<br\s*/?>");
regex!(TAG_RE, r"^#[\p{L}\p{N}_/-]*[\p{L}_][\p{L}\p{N}_/-]*");
regex!(URL_RE, r"^https?://[^\s<>|]+");
regex!(WIDTH, r"\|\s*(\d+)(?:x\d+)?\s*$");

/// The note's lines without their line breaks; a \r before the \n belongs to the break.
pub fn lines(text: &str) -> Vec<Range<usize>> {
    let mut out = Vec::new();
    let mut at = 0;
    for piece in text.split('\n') {
        let end = at + piece.len();
        let last = end == text.len();
        out.push(at..if !last && piece.ends_with('\r') { end - 1 } else { end });
        at = end + 1;
    }
    out
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Color {
    Blue,
    Green,
    Yellow,
    Red,
    Purple,
    Gray,
}

fn callout_color(kind: &str) -> Color {
    match kind.to_lowercase().as_str() {
        "tip" | "hint" | "important" | "success" | "check" | "done" => Color::Green,
        "question" | "help" | "faq" | "warning" | "caution" | "attention" => Color::Yellow,
        "failure" | "fail" | "missing" | "danger" | "error" | "bug" => Color::Red,
        "example" => Color::Purple,
        "quote" | "cite" => Color::Gray,
        _ => Color::Blue,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Text,
    Heading(u8),
    /// The line of = or - that makes the one above a heading.
    Underline,
    Rule,
    Code,
    Yaml,
}

/// One line as a part of the note.
#[derive(Clone, Debug, PartialEq)]
pub struct Line {
    pub range: Range<usize>,
    pub kind: Kind,
    /// Bytes of "> " before the line's own text.
    pub quote: usize,
    pub callout: Option<Color>,
    /// The lines of the code block or quote it is in (its own, else).
    pub block: Range<usize>,
}

impl Line {
    pub fn first(&self, n: usize) -> bool {
        self.block.start == n
    }
    pub fn last(&self, n: usize) -> bool {
        self.block.end == n + 1
    }
}

#[derive(Clone, Debug, Default)]
pub struct Structure {
    pub lines: Vec<Line>,
    /// The properties' lines, both --- included.
    pub front: Option<Range<usize>>,
    /// Tables' lines.
    pub tables: Vec<Range<usize>>,
}

impl Structure {
    pub fn line_at(&self, at: usize) -> usize {
        self.lines.partition_point(|l| l.range.start <= at).saturating_sub(1)
    }

    pub fn table_at(&self, line: usize) -> Option<&Range<usize>> {
        self.tables.iter().find(|t| t.contains(&line))
    }
}

pub fn structure(text: &str) -> Structure {
    let ranges = lines(text);
    let of = |n: usize| &text[ranges[n].clone()];
    let mut out = Structure {
        lines: ranges.iter().enumerate().map(|(n, r)| Line { range: r.clone(), kind: Kind::Text, quote: 0, callout: None, block: n..n + 1 }).collect(),
        ..Default::default()
    };
    let mut n = 0;
    if ranges.len() > 1 && of(0) == "---"
        && let Some(end) = (1..ranges.len()).find(|&i| of(i).strip_prefix("---").is_some_and(|rest| rest.trim_matches([' ', '\t']).is_empty()))
    {
        for l in &mut out.lines[..=end] {
            l.kind = Kind::Yaml;
            l.block = 0..end + 1;
        }
        out.front = Some(0..end + 1);
        n = end + 1;
    }
    let mut in_list = false;
    let mut blank = true;
    let mut paragraph = false;
    while n < ranges.len() {
        let line = of(n);
        if line.trim().is_empty() {
            (blank, paragraph) = (true, false);
            n += 1;
            continue;
        }
        if let Some(q) = QUOTE.find(line) {
            let mut end = n + 1;
            while end < ranges.len() && QUOTE.is_match(of(end)) {
                end += 1;
            }
            let color = CALLOUT.captures(&line[q.end()..]).map(|c| callout_color(&c[1]));
            quote_lines(&mut out.lines, n..end, color, &of);
            (n, blank, paragraph, in_list) = (end, false, false, false);
            continue;
        }
        if let Some(f) = FENCE.captures(line).filter(|f| (in_list || line.len() - line.trim_start().len() < 4) && !(f[1].starts_with('`') && f[2].contains('`'))) {
            let mark = f[1].to_owned();
            let closed = (n + 1..ranges.len()).find(|&i| closes(of(i), &mark));
            let end = closed.map_or(ranges.len(), |i| i + 1);
            for l in &mut out.lines[n..end] {
                l.kind = Kind::Code;
                l.block = n..end;
            }
            (n, blank, paragraph) = (end, true, false);
            continue;
        }
        let indented = line.starts_with("    ") || line.starts_with('\t');
        if indented && blank && !in_list {
            let mut end = n + 1;
            while end < ranges.len() && (of(end).starts_with("    ") || of(end).starts_with('\t')) {
                end += 1;
            }
            for l in &mut out.lines[n..end] {
                l.kind = Kind::Code;
                l.block = n..end;
            }
            (n, paragraph) = (end, false);
            continue;
        }
        if n + 1 < ranges.len() && line.contains('|') && !indented {
            let under = of(n + 1);
            if under.contains('-') && DELIMITER.is_match(under) && cells(line).len() == cells(under).len() {
                let mut end = n + 2;
                while end < ranges.len() && !of(end).trim().is_empty() && of(end).contains('|') {
                    end += 1;
                }
                out.tables.push(n..end);
                (n, blank, paragraph, in_list) = (end, false, false, false);
                continue;
            }
        }
        let item = ITEM.is_match(line);
        if let Some(h) = HEADING.captures(line) {
            out.lines[n].kind = Kind::Heading(h[1].len() as u8);
            (paragraph, in_list) = (false, false);
        } else if paragraph && let Some(u) = UNDERLINE.captures(line) {
            out.lines[n - 1].kind = Kind::Heading(if u[1].starts_with('=') { 1 } else { 2 });
            out.lines[n].kind = Kind::Underline;
            out.lines[n - 1].block = n - 1..n + 1;
            out.lines[n].block = n - 1..n + 1;
            paragraph = false;
        } else if RULE.is_match(line) {
            out.lines[n].kind = Kind::Rule;
            (paragraph, in_list) = (false, false);
        } else if item {
            (in_list, paragraph) = (true, false);
        } else {
            if blank && !indented && !line.starts_with(' ') {
                in_list = false;
            }
            paragraph = !in_list;
        }
        blank = false;
        n += 1;
    }
    out
}

fn closes(line: &str, mark: &str) -> bool {
    let t = line.trim();
    t.len() >= mark.len() && t.bytes().all(|b| b == mark.as_bytes()[0])
}

fn quote_lines<'a>(lines: &mut [Line], at: Range<usize>, callout: Option<Color>, of: &dyn Fn(usize) -> &'a str) {
    let mut fence: Option<String> = None;
    for n in at.clone() {
        let line = of(n);
        let quote = QUOTE.find(line).map_or(0, |m| m.end());
        let rest = &line[quote..];
        let l = &mut lines[n];
        l.quote = quote;
        l.callout = callout;
        l.block = at.clone();
        if let Some(mark) = &fence {
            l.kind = Kind::Code;
            if closes(rest, mark) {
                fence = None;
            }
        } else if let Some(f) = FENCE.captures(rest) {
            l.kind = Kind::Code;
            fence = Some(f[1].to_owned());
        } else if let Some(h) = HEADING.captures(rest) {
            l.kind = Kind::Heading(h[1].len() as u8);
        }
    }
}

// ── Tables ──────────────────────────────────────────────────────────────────

/// A table's cell within its line: its trimmed text, and all between its bars.
#[derive(Clone, Debug, PartialEq)]
pub struct Cell {
    pub text: Range<usize>,
    pub whole: Range<usize>,
}

pub fn cells(line: &str) -> Vec<Cell> {
    let mut out = Vec::new();
    let b = line.as_bytes();
    let mut i = line.len() - line.trim_start().len();
    if i == line.len() {
        return out;
    }
    if b[i] == b'|' {
        i += 1;
    }
    let mut start = i;
    let mut push = |start: usize, end: usize| {
        let s = &line[start..end];
        let text = if s.trim().is_empty() {
            // An empty cell: write after one space, when there is one.
            let at = if s.starts_with([' ', '\t']) { start + 1 } else { start };
            at..at
        } else {
            let from = start + (s.len() - s.trim_start().len());
            from..from + s.trim().len()
        };
        out.push(Cell { text, whole: start..end });
    };
    while i < b.len() {
        match b[i] {
            b'\\' => i += 1,
            // GitHub and Obsidian split at a bar even inside code, unless it is escaped.
            b'|' => {
                push(start, i);
                start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    if !line[start.min(line.len())..].trim().is_empty() {
        push(start, line.len());
    }
    out
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Align {
    Left,
    Center,
    Right,
}

pub fn aligns(rule: &str) -> Vec<Align> {
    cells(rule)
        .iter()
        .map(|c| match (rule[c.text.clone()].starts_with(':'), rule[c.text.clone()].ends_with(':')) {
            (true, true) => Align::Center,
            (false, true) => Align::Right,
            _ => Align::Left,
        })
        .collect()
}

// ── Inline ──────────────────────────────────────────────────────────────────

#[derive(Clone, Debug, PartialEq)]
pub enum Target {
    Wiki(String),
    Url(String),
    Tag(String),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Embed {
    pub range: Range<usize>,
    /// As the mod is asked for it: a wiki link's inside, or "md:" and a Markdown picture's address.
    pub key: String,
    pub width: Option<f32>,
}

/// "Note#Heading|Shown": where the shown part starts, and the note it names.
pub fn shown_part(raw: &str) -> (usize, &str) {
    let Some(bar) = raw.find('|') else { return (0, raw) };
    let target = raw[..bar].strip_suffix('\\').unwrap_or(&raw[..bar]);
    if raw[bar + 1..].trim().is_empty() { (0, target) } else { (bar + 1, target) }
}

struct Inline<'a> {
    text: &'a str,
    sel: Option<Range<usize>>,
    missing: &'a dyn Fn(&str) -> bool,
    style: Vec<u16>,
    hidden: Vec<bool>,
    swaps: Vec<(Range<usize>, &'static str, u16)>,
    targets: Vec<(Range<usize>, Target)>,
    embeds: Vec<Embed>,
    wikis: Vec<String>,
}

struct Delimiter {
    at: usize,
    len: usize,
    ch: u8,
    whole: usize,
    open: bool,
    close: bool,
}

impl Inline<'_> {
    fn touched(&self, r: &Range<usize>) -> bool {
        self.sel.as_ref().is_some_and(|s| s.start <= r.end && s.end >= r.start)
    }
    fn mark(&mut self, r: Range<usize>, style: u16) {
        for s in &mut self.style[r] {
            *s |= style;
        }
    }
    fn hide(&mut self, r: Range<usize>) {
        self.hidden[r].fill(true);
    }
    /// A mark of `whole`: dim while the cursor is there, else left out.
    fn mark_of(&mut self, r: Range<usize>, whole: &Range<usize>) {
        if self.touched(whole) { self.mark(r, DIM) } else { self.hide(r) }
    }

    fn run(&mut self, at: Range<usize>, in_cell: bool) {
        let text = self.text;
        let b = text.as_bytes();
        let mut delimiters: Vec<Delimiter> = Vec::new();
        let mut i = at.start;
        while i < at.end {
            let rest = &text[i..at.end];
            match b[i] {
                b'\\' if rest.len() > 1 && b[i + 1].is_ascii_punctuation() => {
                    if !self.touched(&(i..i + 2)) {
                        self.hide(i..i + 1);
                    }
                    i += 2;
                    continue;
                }
                b'`' => {
                    let n = rest.bytes().take_while(|c| *c == b'`').count();
                    if let Some(end) = code_end(rest, n) {
                        let whole = i..i + end + n;
                        self.mark(whole.clone(), CODE);
                        if !self.touched(&whole) {
                            self.hide(i..i + n);
                            self.hide(i + end..i + end + n);
                        }
                        i = whole.end;
                    } else {
                        i += n;
                    }
                    continue;
                }
                b'!' if rest.starts_with("![[") => {
                    if let Some(end) = wiki_end(&rest[3..]) {
                        let whole = i..i + 5 + end;
                        let raw = &rest[3..3 + end];
                        let width = WIDTH.captures(raw).and_then(|c| c[1].parse().ok());
                        self.embed(whole.clone(), raw.replace("\\|", "|"), width);
                        i = whole.end;
                        continue;
                    }
                }
                b'!' if rest.starts_with("![") => {
                    if let Some((_, url, end)) = md_link(&rest[1..]) {
                        let whole = i..i + 1 + end;
                        self.embed(whole.clone(), format!("md:{url}"), None);
                        i = whole.end;
                        continue;
                    }
                }
                b'[' if rest.starts_with("[[") => {
                    if let Some(end) = wiki_end(&rest[2..]) {
                        let whole = i..i + 4 + end;
                        let raw = &rest[2..2 + end];
                        let (from, target) = shown_part(raw);
                        let link = raw.replace("\\|", "|");
                        let missing = (self.missing)(&link);
                        self.mark(whole.clone(), if missing { LINK | MISSING } else { LINK });
                        if !self.touched(&whole) {
                            let inner = i + 2;
                            self.hide(i..inner + from);
                            self.hide(if from == 0 { inner + target.len()..whole.end } else { whole.end - 2..whole.end });
                        }
                        self.wikis.push(link.clone());
                        self.targets.push((whole.clone(), Target::Wiki(link)));
                        i = whole.end;
                        continue;
                    }
                }
                b'[' => {
                    if let Some((label, url, end)) = md_link(rest) {
                        let whole = i..i + end;
                        self.mark(whole.clone(), LINK);
                        self.run(i + 1..i + 1 + label, in_cell);
                        if !self.touched(&whole) && label > 0 {
                            self.hide(i..i + 1);
                            self.hide(i + 1 + label..whole.end);
                        }
                        self.targets.push((whole.clone(), Target::Url(url)));
                        i = whole.end;
                        continue;
                    }
                }
                b'<' => {
                    if in_cell && let Some(m) = BR.find(rest) {
                        let whole = i..i + m.end();
                        if self.touched(&whole) { self.mark(whole.clone(), DIM) } else { self.swaps.push((whole.clone(), "\n", 0)) }
                        i = whole.end;
                        continue;
                    }
                    if let Some(end) = rest.find('>').filter(|&e| URL_RE.find(&rest[1..]).is_some_and(|m| m.end() == e - 1)) {
                        let whole = i..i + end + 1;
                        self.mark(whole.clone(), LINK);
                        self.targets.push((whole.clone(), Target::Url(rest[1..end].to_owned())));
                        i = whole.end;
                        continue;
                    }
                    let end = if rest.starts_with("<!--") { rest.find("-->").map(|e| e + 3) } else { HTML_TAG.find(rest).map(|m| m.end()) };
                    if let Some(end) = end {
                        self.mark(i..i + end, DIM);
                        i += end;
                        continue;
                    }
                }
                b'%' if rest.starts_with("%%") => {
                    if let Some(end) = rest[2..].find("%%") {
                        self.mark(i..i + end + 4, DIM);
                        i += end + 4;
                        continue;
                    }
                }
                b'#' if i == 0 || text[..i].ends_with(char::is_whitespace) => {
                    if let Some(m) = TAG_RE.find(rest) {
                        self.mark(i..i + m.end(), TAG);
                        self.targets.push((i..i + m.end(), Target::Tag(rest[1..m.end()].to_owned())));
                        i += m.end();
                        continue;
                    }
                }
                b'h' if !text[..i].ends_with(char::is_alphanumeric) => {
                    if let Some(m) = URL_RE.find(rest) {
                        let mut url = m.as_str().trim_end_matches(['.', ',', ';', ':', '!', '?', '\'', '"', '*', '_', '~']);
                        while url.ends_with(')') && url.matches(')').count() > url.matches('(').count() {
                            url = &url[..url.len() - 1];
                        }
                        self.mark(i..i + url.len(), LINK);
                        self.targets.push((i..i + url.len(), Target::Url(url.to_owned())));
                        i += url.len();
                        continue;
                    }
                }
                ch @ (b'*' | b'_' | b'~' | b'=') => {
                    let len = rest.bytes().take_while(|c| *c == ch).count();
                    if matches!(ch, b'~' | b'=') && len != 2 {
                        i += len;
                        continue;
                    }
                    let before = text[..i].chars().next_back();
                    let after = text[i + len..].chars().next();
                    let space = |c: Option<char>| c.is_none_or(char::is_whitespace);
                    let punct = |c: Option<char>| c.is_some_and(|c| c.is_ascii_punctuation() || (!c.is_alphanumeric() && !c.is_whitespace() && c != '\u{fffc}'));
                    let left = !space(after) && (!punct(after) || space(before) || punct(before));
                    let right = !space(before) && (!punct(before) || space(after) || punct(after));
                    let (open, close) = match ch {
                        b'_' => (left && (!right || punct(before)), right && (!left || punct(after))),
                        b'*' => (left, right),
                        _ => (!space(after), !space(before)),
                    };
                    delimiters.push(Delimiter { at: i, len, ch, whole: len, open, close });
                    i += len;
                    continue;
                }
                _ => {}
            }
            i += rest.chars().next().map_or(1, char::len_utf8);
        }
        self.emphasis(delimiters);
    }

    /// CommonMark's pairing of delimiter runs.
    fn emphasis(&mut self, mut d: Vec<Delimiter>) {
        let mut c = 0;
        while c < d.len() {
            if !d[c].close || d[c].len == 0 {
                c += 1;
                continue;
            }
            let pairs = |o: &Delimiter, c: &Delimiter| {
                o.ch == c.ch && o.open && o.len > 0
                    && !((o.close || c.open) && (o.whole + c.whole).is_multiple_of(3) && !(o.whole.is_multiple_of(3) && c.whole.is_multiple_of(3)))
            };
            let Some(o) = (0..c).rev().find(|&o| pairs(&d[o], &d[c])) else {
                c += 1;
                continue;
            };
            let n = if d[o].len >= 2 && d[c].len >= 2 { 2 } else { 1 };
            let style = match (d[c].ch, n) {
                (b'~', _) => STRIKE,
                (b'=', _) => MARK,
                (_, 2) => BOLD,
                _ => ITALIC,
            };
            let from = d[o].at + d[o].len - n;
            let to = d[c].at + n;
            self.mark(from..to, style);
            // The whole run's text counts, so ***both*** shows its marks together.
            let whole = d[o].at..d[c].at + d[c].len;
            self.mark_of(from..from + n, &whole);
            self.mark_of(to - n..to, &whole);
            d[o].len -= n;
            d[c].at += n;
            d[c].len -= n;
            for between in &mut d[o + 1..c] {
                between.len = 0;
            }
        }
    }

    fn embed(&mut self, whole: Range<usize>, key: String, width: Option<f32>) {
        self.mark_of(whole.clone(), &whole);
        self.embeds.push(Embed { range: whole, key, width });
    }
}

fn code_end(rest: &str, n: usize) -> Option<usize> {
    let b = rest.as_bytes();
    let mut i = n;
    while i < b.len() {
        if b[i] == b'`' {
            let run = b[i..].iter().take_while(|c| **c == b'`').count();
            if run == n {
                return Some(i);
            }
            i += run;
        } else {
            i += 1;
        }
    }
    None
}

fn wiki_end(inside: &str) -> Option<usize> {
    let end = inside.find("]]")?;
    (end > 0 && !inside[..end].contains(']')).then_some(end)
}

/// `[label](url "title")`: the label's length, the address and the whole length.
fn md_link(s: &str) -> Option<(usize, String, usize)> {
    let b = s.as_bytes();
    let (mut i, mut depth) = (1, 1);
    while i < b.len() {
        match b[i] {
            b'\\' => i += 1,
            b'[' => depth += 1,
            b']' => {
                depth -= 1;
                if depth == 0 {
                    break;
                }
            }
            _ => {}
        }
        i += 1;
    }
    if b.get(i) != Some(&b']') || b.get(i + 1) != Some(&b'(') {
        return None;
    }
    let label = i - 1;
    let start = i + 2;
    if b.get(start) == Some(&b'<') {
        let end = start + s[start..].find('>')?;
        let close = end + s[end..].find(')')?;
        return Some((label, s[start + 1..end].to_owned(), close + 1));
    }
    let (mut j, mut depth) = (start, 1);
    while j < b.len() {
        match b[j] {
            b'\\' => j += 1,
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    break;
                }
            }
            _ => {}
        }
        j += 1;
    }
    if b.get(j) != Some(&b')') {
        return None;
    }
    let inside = s[start..j].trim();
    let url = match inside.find([' ', '\t']) {
        Some(sp) if inside[sp..].trim_start().starts_with(['"', '\'']) => &inside[..sp],
        _ => inside,
    };
    (!url.is_empty()).then(|| (label, url.to_owned(), j + 1))
}

// ── What is drawn ───────────────────────────────────────────────────────────

/// A stretch of the line and what is drawn for it: the same text, nothing, or something else.
#[derive(Clone, Debug, PartialEq)]
struct Piece {
    source: Range<usize>,
    shown: Range<usize>,
    same: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Shown {
    pub text: String,
    /// Stretches of `text` by length, with their style.
    pub runs: Vec<(usize, u16)>,
    pieces: Vec<Piece>,
    pub targets: Vec<(Range<usize>, Target)>,
    pub embeds: Vec<Embed>,
    /// Wiki links, to ask whether their notes exist.
    pub wikis: Vec<String>,
    /// Where the text after a list mark starts in `text`: wrapped lines hang from there.
    pub hang: usize,
    /// A task's box: where in `text` it is drawn, its character's place in the source, done?
    pub task: Option<(usize, usize, bool)>,
    pub done: bool,
    pub rule: bool,
}

impl Shown {
    /// Text drawn as it is.
    pub fn plain(text: &str) -> Self {
        let mut out = Self::default();
        if !text.is_empty() {
            out.push(0..text.len(), text, 0, true);
        }
        out
    }

    /// Where a place in the source is drawn.
    pub fn to_shown(&self, at: usize) -> usize {
        for p in &self.pieces {
            if at < p.source.end || (at == p.source.end && p.same) {
                return if p.same { p.shown.start + at.saturating_sub(p.source.start) } else { p.shown.start };
            }
        }
        self.text.len()
    }

    /// The place in the source of one in the drawn text.
    pub fn to_source(&self, at: usize) -> usize {
        let same = || self.pieces.iter().filter(|p| p.same);
        // Right after a stretch of text belongs to it, except at the very start.
        if let Some(p) = same().find(|p| at > p.shown.start && at <= p.shown.end) {
            return p.source.start + (at - p.shown.start);
        }
        if let Some(p) = same().find(|p| p.shown.start == at) {
            return p.source.start;
        }
        self.pieces.iter().find(|p| at < p.shown.end).map(|p| p.source.start).or_else(|| self.pieces.last().map(|p| p.source.end)).unwrap_or(0)
    }

    pub fn target_at(&self, source: usize) -> Option<&(Range<usize>, Target)> {
        self.targets.iter().find(|(r, _)| r.contains(&source))
    }

    fn push(&mut self, source: Range<usize>, shown: &str, style: u16, same: bool) {
        let from = self.text.len();
        self.text.push_str(shown);
        let to = self.text.len();
        if to > from {
            match self.runs.last_mut() {
                Some((len, s)) if *s == style => *len += to - from,
                _ => self.runs.push((to - from, style)),
            }
        }
        match self.pieces.last_mut() {
            Some(p) if p.same && same => {
                p.source.end = source.end;
                p.shown.end = to;
            }
            _ => self.pieces.push(Piece { source, shown: from..to, same }),
        }
    }
}

fn build(i: Inline) -> Shown {
    let mut out = Shown { targets: i.targets, embeds: i.embeds, wikis: i.wikis, ..Default::default() };
    let mut swaps = i.swaps;
    swaps.sort_by_key(|(r, _, _)| r.start);
    let mut swaps = swaps.into_iter().peekable();
    let mut at = 0;
    while at < i.text.len() {
        if let Some((r, with, style)) = swaps.next_if(|(r, _, _)| r.start == at) {
            at = r.end;
            out.push(r, with, style, false);
            continue;
        }
        let c = i.text[at..].chars().next().unwrap();
        let end = at + c.len_utf8();
        if i.hidden[at] {
            out.push(at..end, "", 0, false);
        } else {
            out.push(at..end, &i.text[at..end], i.style[at], true);
        }
        at = end;
    }
    out
}

/// What the presenter needs to know beside the line.
pub struct Look<'a> {
    /// The selection within the line's own offsets, when it reaches the line.
    pub sel: Option<Range<usize>>,
    /// Whether the selection is in the line's code block or heading as a whole.
    pub block_touched: bool,
    pub first: bool,
    pub last: bool,
    pub missing: &'a dyn Fn(&str) -> bool,
}

pub fn show(line: &str, info: &Line, look: &Look) -> Shown {
    let len = line.len();
    let mut i = Inline {
        text: line,
        sel: look.sel.clone(),
        missing: look.missing,
        style: vec![0; len],
        hidden: vec![false; len],
        swaps: Vec::new(),
        targets: Vec::new(),
        embeds: Vec::new(),
        wikis: Vec::new(),
    };
    let here = look.sel.is_some();
    let quote = info.quote;
    if quote > 0 {
        i.mark_line(0..quote, here);
    }
    let rest = &line[quote..];
    match info.kind {
        Kind::Yaml => {
            i.mark(0..len, DIM);
            return build(i);
        }
        Kind::Code => {
            let fence = FENCE.captures(rest);
            if let Some(f) = fence.filter(|_| (look.first || look.last || quote > 0) && !look.block_touched) {
                let name = f[2].split_whitespace().next().unwrap_or("");
                let info_at = quote + rest.len() - f[2].len();
                i.hide(quote..info_at);
                let from = info_at + f[2].find(name).unwrap_or(0);
                i.hide(info_at..from);
                i.mark(from..from + name.len(), LABEL);
                i.hide(from + name.len()..len);
            }
            // A tab has no width of its own in shaped text.
            for (at, _) in line.match_indices('\t') {
                if !i.hidden[at] {
                    i.swaps.push((at..at + 1, "    ", 0));
                }
            }
            return build(i);
        }
        Kind::Rule => {
            if here {
                i.mark(0..len, DIM);
                return build(i);
            }
            i.hide(0..len);
            let mut out = build(i);
            out.rule = true;
            return out;
        }
        Kind::Underline => {
            if look.block_touched { i.mark(0..len, DIM) } else { i.hide(0..len) }
            return build(i);
        }
        Kind::Heading(_) => {
            let mark = HEADING.find(rest).map_or(0, |m| m.end());
            i.mark_line(quote..quote + mark, here);
            let mut end = len;
            // " ##" after the text.
            let bare = rest.trim_end().trim_end_matches('#');
            if mark > 0 && bare.len() >= mark && bare.len() < rest.trim_end().len() && bare.ends_with([' ', '\t']) {
                end = quote + bare.trim_end().len().max(mark);
                i.mark_line(end..len, here);
            }
            i.run(quote + mark..end.max(quote + mark), false);
            return build(i);
        }
        Kind::Text => {}
    }
    let mut at = quote;
    if look.first && let Some(c) = CALLOUT.captures(rest).filter(|_| info.callout.is_some()) {
        let head = quote..quote + c[0].len();
        if here {
            i.mark(head.clone(), DIM);
        } else if head.end >= len {
            // Without a title of its own the kind is the title.
            let kind = c.get(1).unwrap().range();
            i.hide(head.start..quote + kind.start);
            i.hide(quote + kind.end..len);
            let mut out = build(i);
            if let Some(first) = out.text.chars().next() {
                let upper: String = first.to_uppercase().collect();
                if upper.len() == first.len_utf8() {
                    out.text.replace_range(..first.len_utf8(), &upper);
                }
            }
            return out;
        } else {
            i.hide(head.clone());
        }
        i.run(head.end..len, false);
        return build(i);
    }
    let mut task = None;
    let mut hang = None;
    if let Some(m) = ITEM.captures(rest) {
        let mark = quote + m.get(2).unwrap().start()..quote + m.get(2).unwrap().end();
        at = quote + m[0].len();
        for (t, _) in line[quote..mark.start].match_indices('\t') {
            i.swaps.push((quote + t..quote + t + 1, "      ", 0));
        }
        if let Some(t) = TASK.captures(&line[at..]) {
            let tick = at + 1..at + 1 + t[1].len();
            let whole = mark.start..at + t[0].len().min(2 + t[1].len());
            let done = !t[1].trim().is_empty();
            if !i.touched(&whole) {
                i.hide(mark.start..at);
                i.swaps.push((whole.start.max(at)..whole.end, "\u{2003}\u{2005}", 0));
                task = Some((at, tick.start, done));
            } else {
                i.mark(mark.clone(), DIM);
            }
            if done {
                i.mark(at + t[0].len()..len, DIM | STRIKE);
            }
            at += t[0].len();
        } else if matches!(&line[mark.clone()], "-" | "*" | "+") && !i.touched(&mark) {
            i.swaps.push((mark.clone(), "•", DIM));
        } else {
            i.mark(mark.clone(), DIM);
        }
        hang = Some(at);
    } else if let Some(indent) = Some(rest.len() - rest.trim_start_matches([' ', '\t']).len()).filter(|n| *n > 0) {
        for (t, _) in line[quote..quote + indent].match_indices('\t') {
            i.swaps.push((quote + t..quote + t + 1, "      ", 0));
        }
        hang = Some(quote + indent);
    }
    i.run(at..len, false);
    let mut out = build(i);
    if let Some(h) = hang {
        out.hang = if h >= len { out.text.len() } else { out.pieces.iter().find(|p| p.source.end > h).map_or(out.text.len(), |p| if p.same { p.shown.start + h.saturating_sub(p.source.start) } else { p.shown.start }) };
    }
    if let Some((at, tick, done)) = task {
        out.task = Some((out.to_shown(at), tick, done));
        out.done = done;
    }
    out
}

impl Inline<'_> {
    fn mark_line(&mut self, r: Range<usize>, here: bool) {
        if here { self.mark(r, DIM) } else { self.hide(r) }
    }
}

/// A table cell's text, `sel` in its own offsets.
pub fn show_cell(text: &str, sel: Option<Range<usize>>, missing: &dyn Fn(&str) -> bool) -> Shown {
    let mut i = Inline {
        text,
        sel,
        missing,
        style: vec![0; text.len()],
        hidden: vec![false; text.len()],
        swaps: Vec::new(),
        targets: Vec::new(),
        embeds: Vec::new(),
        wikis: Vec::new(),
    };
    i.run(0..text.len(), true);
    build(i)
}

/// The properties as they are listed: names and their values.
pub fn properties(yaml: &str) -> Vec<(String, Vec<String>)> {
    let clean = |s: &str| {
        let s = s.trim();
        let quoted = s.len() > 1 && ((s.starts_with('"') && s.ends_with('"')) || (s.starts_with('\'') && s.ends_with('\'')));
        if quoted { s[1..s.len() - 1].to_owned() } else { s.to_owned() }
    };
    let mut rows: Vec<(String, Vec<String>)> = Vec::new();
    for line in yaml.lines() {
        if let Some(item) = line.trim_start().strip_prefix("- ") {
            if let Some((_, values)) = rows.last_mut() {
                values.push(clean(item));
            }
            continue;
        }
        if line.starts_with([' ', '\t', '#', ':']) {
            continue;
        }
        let Some((key, value)) = line.split_once(':') else { continue };
        let v = value.trim();
        let values = match v.strip_prefix('[').and_then(|v| v.strip_suffix(']')) {
            Some(list) => list.split(',').map(clean).filter(|v| !v.is_empty()).collect(),
            None if v.is_empty() => Vec::new(),
            None => vec![clean(v)],
        };
        rows.push((key.trim().to_owned(), values));
    }
    rows
}

pub fn is_url(text: &str) -> bool {
    let t = text.trim();
    URL_RE.find(t).is_some_and(|m| m.end() == t.len())
}

/// A list mark (and task box) at the start of a line, after quotes: its indent, the mark's text,
/// whether a task, and where the item's own text starts.
pub struct Item<'a> {
    pub quote: &'a str,
    pub indent: &'a str,
    pub mark: &'a str,
    pub space: &'a str,
    pub task: bool,
    pub text: usize,
}

pub fn item(line: &str) -> Option<Item<'_>> {
    let q = QUOTE.find(line).map_or(0, |m| m.end());
    let rest = &line[q..];
    let c = ITEM.captures(rest)?;
    let at = q + c[0].len();
    let task = TASK.find(&line[at..]).map(|m| m.end());
    let part = |n: usize| &rest[c.get(n).unwrap().range()];
    Some(Item { quote: &line[..q], indent: part(1), mark: part(2), space: part(3), task: task.is_some(), text: at + task.unwrap_or(0) })
}

pub fn quote_prefix(line: &str) -> &str {
    QUOTE.find(line).map_or("", |m| m.as_str())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn drawn(line: &str, sel: Option<Range<usize>>) -> Shown {
        let s = structure(line);
        show(line, &s.lines[0], &Look { sel, block_touched: false, first: true, last: true, missing: &|_| false })
    }

    #[test]
    fn marks_show_only_at_the_cursor() {
        let line = "가 **굵게** 나 *기울임* `코드` ==형광== ~~취소~~ [[노트#절|별칭]] [밖](https://a.b/c_(d))";
        assert_eq!(drawn(line, None).text, "가 굵게 나 기울임 코드 형광 취소 별칭 밖");
        let at = line.find("굵게").unwrap();
        assert!(drawn(line, Some(at..at)).text.starts_with("가 **굵게** 나 기울임"));
        assert_eq!(drawn("## 제목 ##", None).text, "제목");
        assert_eq!(drawn("## 제목", Some(5..5)).text, "## 제목");
        assert_eq!(drawn("***둘 다***", None).runs, vec![("둘 다".len(), BOLD | ITALIC)]);
        assert_eq!(drawn(r"\*별\* a_b_c 2*3*4", None).text, "*별* a_b_c 2*3*4".replace("*3*", "3"));
        assert_eq!(drawn("[[노트]] [[폴더/노트|]]", None).text, "노트 폴더/노트");
    }

    #[test]
    fn places_map_both_ways() {
        for line in ["가 **굵게** 나 [[노트|별칭]] 끝", "- [ ] 할 일 `x`", "\t- 둘째 *기울임*", "> 인용 **a**", "| 표", "### 제목"] {
            let s = drawn(line, None);
            for (at, _) in s.text.char_indices().chain([(s.text.len(), ' ')]) {
                let source = s.to_source(at);
                assert!(line.is_char_boundary(source), "{line} {at}");
                if source < line.len() {
                    assert!(s.text.is_char_boundary(s.to_shown(source)), "{line} {at}");
                }
            }
            for (at, _) in line.char_indices().chain([(line.len(), ' ')]) {
                assert!(s.text.is_char_boundary(s.to_shown(at)), "{line} {at}");
            }
        }
        let s = drawn("가 **굵게** 나", None);
        assert_eq!(s.to_source("가 굵게".len()), "가 **굵게".len());
        assert_eq!(s.to_shown("가 **굵게".len()), "가 굵게".len());
    }

    #[test]
    fn blocks() {
        let text = "---\ntags: [a, b]\n---\n# 제목\n글\n---\n\n- 하나\n    - 둘\n\n```js\nlet a\n```\n> [!tip] 팁\n> 글\n\n| a | b |\n|---|--:|\n| 1 | 2 |\n\n    code\n글\n-";
        let s = structure(text);
        assert_eq!(s.front, Some(0..3));
        assert_eq!(s.tables, vec![16..19]);
        let kinds: Vec<Kind> = s.lines.iter().map(|l| l.kind).collect();
        assert_eq!(&kinds[3..13], &[Kind::Heading(1), Kind::Heading(2), Kind::Underline, Kind::Text, Kind::Text, Kind::Text, Kind::Text, Kind::Code, Kind::Code, Kind::Code]);
        assert_eq!(s.lines[14].callout, Some(Color::Green));
        assert_eq!(kinds[20], Kind::Code);
        // "-" being typed under a line starts a list, not a heading.
        assert_eq!(kinds[21], Kind::Text);
        assert_eq!(aligns("|---|--:|"), vec![Align::Left, Align::Right]);
    }

    #[test]
    fn cells_keep_their_places() {
        let of = |line: &str| cells(line).iter().map(|c| line[c.text.clone()].to_owned()).collect::<Vec<_>>();
        assert_eq!(of("| 가 | b\\|c |  |"), ["가", "b\\|c", ""]);
        assert_eq!(of("a | b"), ["a", "b"]);
        assert_eq!(of("||x|"), ["", "x"]);
        assert_eq!(show_cell("a<br>b \\| c", None, &|_| false).text, "a\nb | c");
    }

    #[test]
    fn embeds_and_tasks() {
        let s = drawn("앞 ![[그림.png|300]] ![a](b%20c.png)", None);
        assert_eq!(s.text, "앞  ");
        assert_eq!(s.embeds.iter().map(|e| (e.key.as_str(), e.width)).collect::<Vec<_>>(), [("그림.png|300", Some(300.)), ("md:b%20c.png", None)]);
        let s = drawn("- [x] 끝", None);
        assert_eq!(s.task.unwrap(), (0, 3, true));
        assert!(s.text.ends_with(" 끝"));
        assert_eq!(drawn("- [ ] 할 일", Some(3..3)).text, "- [ ] 할 일");
    }
}
