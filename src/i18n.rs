//! The app's words in the person's language. English is the source: a catalog maps an
//! English text, exactly as the code writes it, to the language's. `{name}` placeholders
//! stay in both and are filled from the caller's values, so word order can change.
//!
//! A catalog is `{ "name": "한국어", "flag": "🇰🇷", "texts": { "New space": "새 스페이스" } }`.
//! defaults/i18n/<code>.json ship with the app; <app home>/i18n/<code>.json adds texts or
//! overrides them (personal mods put theirs there) and can add a language of its own.
//! A text a catalog lacks shows in English.

use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

include!(concat!(env!("OUT_DIR"), "/languages.rs"));

pub const ENGLISH: &str = "en";

#[derive(Default, Deserialize)]
#[serde(default)]
struct Catalog {
    name: String,
    flag: String,
    texts: HashMap<String, String>,
}

/// Each language's catalog once read; `None` for one that can't be read, so a broken file
/// isn't read again (and warned about) on every lookup until `reload`.
static LOADED: Mutex<Option<HashMap<String, Option<Arc<Catalog>>>>> = Mutex::new(None);
/// The languages to choose from, once listed (a mod may ask on every render).
static LIST: Mutex<Option<Vec<Value>>> = Mutex::new(None);

fn user_dir() -> PathBuf {
    crate::mods::app_dir().join("i18n")
}

fn shipped(code: &str) -> Option<&'static [u8]> {
    let file = format!("{code}.json");
    LANGUAGES.iter().find(|(name, _)| *name == file).map(|(_, bytes)| *bytes)
}

fn parse(bytes: &[u8], what: &str) -> Option<Catalog> {
    match serde_json::from_slice(bytes) {
        Ok(c) => Some(c),
        Err(e) => {
            tracing::warn!("cannot read {what}: {e}");
            None
        }
    }
}

/// The shipped catalog with the person's on top.
fn load(code: &str) -> Option<Catalog> {
    let mut catalog = shipped(code).and_then(|b| parse(b, &format!("defaults/i18n/{code}.json")));
    let path = user_dir().join(format!("{code}.json"));
    if let Ok(bytes) = std::fs::read(&path)
        && let Some(user) = parse(&bytes, &path.display().to_string())
    {
        let base = catalog.get_or_insert_with(Catalog::default);
        if !user.name.is_empty() {
            base.name = user.name;
        }
        if !user.flag.is_empty() {
            base.flag = user.flag;
        }
        base.texts.extend(user.texts);
    }
    catalog
}

fn catalog(code: &str) -> Option<Arc<Catalog>> {
    let mut loaded = LOADED.lock().unwrap_or_else(|e| e.into_inner());
    let cache = loaded.get_or_insert_with(HashMap::new);
    if let Some(c) = cache.get(code) {
        return c.clone();
    }
    let c = load(code).map(Arc::new);
    cache.insert(code.to_owned(), c.clone());
    c
}

/// Reads the catalogs and the list of languages again on next use (after settings.json or
/// a catalog changed).
pub fn reload() {
    *LOADED.lock().unwrap_or_else(|e| e.into_inner()) = None;
    *LIST.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

/// A language that can be shown: English, or one whose catalog reads.
pub fn usable(code: &str) -> bool {
    code == ENGLISH || (known(code) && catalog(code).is_some())
}

/// When the personal catalogs last changed: the newest of <app home>/i18n and its files
/// (the folder's own time covers a removed file).
pub fn stamp() -> Option<std::time::SystemTime> {
    let dir = user_dir();
    let mut newest = std::fs::metadata(&dir).and_then(|m| m.modified()).ok();
    for e in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
        if let Ok(t) = e.metadata().and_then(|m| m.modified()) {
            newest = newest.max(Some(t));
        }
    }
    newest
}

/// English, or a language with a shipped or personal catalog.
pub fn known(code: &str) -> bool {
    code == ENGLISH
        || (!code.is_empty()
            && code.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            && (shipped(code).is_some() || user_dir().join(format!("{code}.json")).is_file()))
}

/// Every language to choose from: code, its own name and its flag, English first.
pub fn languages() -> Vec<Value> {
    if let Some(list) = LIST.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        return list.clone();
    }
    let list = scan_languages();
    *LIST.lock().unwrap_or_else(|e| e.into_inner()) = Some(list.clone());
    list
}

fn scan_languages() -> Vec<Value> {
    let mut codes: BTreeMap<String, ()> = BTreeMap::new();
    for (file, _) in LANGUAGES {
        if let Some(code) = file.strip_suffix(".json") {
            codes.insert(code.to_owned(), ());
        }
    }
    if let Ok(entries) = std::fs::read_dir(user_dir()) {
        for e in entries.flatten() {
            if let Some(code) = e.file_name().to_str().and_then(|n| n.strip_suffix(".json"))
                && known(code)
            {
                codes.insert(code.to_owned(), ());
            }
        }
    }
    let mut out = vec![serde_json::json!({ "code": ENGLISH, "name": "English", "flag": "🇺🇸" })];
    for code in codes.keys().filter(|c| c.as_str() != ENGLISH) {
        if let Some(c) = catalog(code) {
            let name = if c.name.is_empty() { code.clone() } else { c.name.clone() };
            out.push(serde_json::json!({ "code": code, "name": name, "flag": c.flag }));
        }
    }
    out
}

/// The language showing now.
pub fn current() -> String {
    crate::settings::get().language.clone()
}

/// `text` in `code`, its `{name}` placeholders filled from `values`.
pub fn translate_in(code: &str, text: &str, values: Option<&Map<String, Value>>) -> String {
    let found = if code == ENGLISH { None } else { catalog(code) };
    let out = found.as_ref().and_then(|c| c.texts.get(text)).map_or(text, String::as_str);
    match values {
        Some(values) if !values.is_empty() => fill(out, values),
        _ => out.to_owned(),
    }
}

/// `text` in the language showing now.
pub fn tr(text: &str) -> String {
    translate_in(&crate::settings::get().language, text, None)
}

fn fill(text: &str, values: &Map<String, Value>) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        match after.find('}') {
            Some(close) if values.contains_key(&after[..close]) => {
                match &values[&after[..close]] {
                    Value::String(s) => out.push_str(s),
                    Value::Null => {}
                    v => out.push_str(&v.to_string()),
                }
                rest = &after[close + 1..];
            }
            _ => {
                out.push('{');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn english_is_the_text_itself_with_its_values() {
        let values = serde_json::json!({ "n": 3, "name": "main" });
        assert_eq!(translate_in(ENGLISH, "{n} tabs in {name}", values.as_object()), "3 tabs in main");
        assert_eq!(translate_in(ENGLISH, "Keep {braces} {n}", serde_json::json!({ "n": 1 }).as_object()), "Keep {braces} 1");
    }

    #[test]
    fn every_shipped_catalog_parses_and_keeps_its_placeholders() {
        for (file, bytes) in LANGUAGES {
            let c: Catalog = serde_json::from_slice(bytes).unwrap_or_else(|e| panic!("{file}: {e}"));
            assert!(!c.name.is_empty() && !c.flag.is_empty(), "{file} needs a name and a flag");
            let holes = |s: &str| {
                let mut v: Vec<String> = s.split('{').skip(1).filter_map(|p| p.split_once('}').map(|(k, _)| k.to_owned())).collect();
                v.sort();
                v
            };
            for (en, text) in &c.texts {
                assert_eq!(holes(en), holes(text), "{file}: {en:?} -> {text:?} changes its placeholders");
            }
        }
    }

    #[test]
    fn korean_translates_and_falls_back_to_english() {
        assert!(known("ko"));
        assert_eq!(translate_in("ko", "New Tab", None), "새 탭");
        assert_eq!(translate_in("ko", "A text no catalog has", None), "A text no catalog has");
        assert!(!known("../etc"));
    }
}
