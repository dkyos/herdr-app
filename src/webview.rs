//! HERDR fork (prototype): a web page over a pane. A WKWebView is added to the window's
//! own view and placed each frame where its pane is drawn, the way cmux's browser panes
//! work. GPUI can't draw native views, so the page sits above everything else: it is
//! hidden while an overlay (a menu, popup or dialog) is open, and while its pane isn't
//! drawn (another tab, space or a zoomed neighbour).
//!
//! `browser.open {url, pane?}` puts a page over a pane (default: the focused one), or
//! loads the URL in the one already there; `browser.close {pane?}` takes it away.

#[cfg(target_os = "macos")]
mod platform {
    use gpui::{Bounds, Pixels, Window};
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use objc2::{msg_send, sel};
    use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use std::cell::RefCell;
    use std::collections::{HashMap, HashSet};

    #[link(name = "WebKit", kind = "framework")]
    unsafe extern "C" {}

    struct Page {
        /// Retained WKWebView.
        view: *mut AnyObject,
        url: String,
        /// Points kept clear at the top of the pane's body (a mod's toolbar).
        top: f64,
        /// The last state published to the mod, to publish only changes.
        published: Option<serde_json::Value>,
    }

    #[derive(Default)]
    struct State {
        pages: HashMap<String, Page>,
        /// Panes drawn this frame.
        drawn: HashSet<String>,
        covered: bool,
    }

    thread_local! {
        static STATE: RefCell<State> = RefCell::default();
    }

    fn content_view(window: &Window) -> Option<*mut AnyObject> {
        let RawWindowHandle::AppKit(h) = HasWindowHandle::window_handle(window).ok()?.as_raw() else {
            return None;
        };
        Some(h.ns_view.as_ptr() as *mut AnyObject)
    }

    fn class(name: &str) -> Result<&'static AnyClass, String> {
        let c = std::ffi::CString::new(name).unwrap();
        AnyClass::get(&c).ok_or_else(|| format!("{name} isn't available"))
    }

    fn load(view: *mut AnyObject, url: &str) -> Result<(), String> {
        unsafe {
            let s = NSString::from_str(url);
            let nsurl: *mut AnyObject = msg_send![class("NSURL")?, URLWithString: &*s];
            if nsurl.is_null() {
                return Err(format!("not a URL: {url:?}"));
            }
            let request: *mut AnyObject = msg_send![class("NSURLRequest")?, requestWithURL: nsurl];
            let _: *mut AnyObject = msg_send![view, loadRequest: request];
        }
        Ok(())
    }

    pub fn open(window: &Window, pane: &str, url: &str, top: f64) -> Result<(), String> {
        let existing = STATE.with(|s| s.borrow().pages.get(pane).map(|p| p.view));
        if let Some(view) = existing {
            load(view, url)?;
            STATE.with(|s| s.borrow_mut().pages.get_mut(pane).map(|p| { p.url = url.to_owned(); p.top = top; }));
            return Ok(());
        }
        let parent = content_view(window).ok_or("no window view")?;
        let view = unsafe {
            let config: *mut AnyObject = msg_send![class("WKWebViewConfiguration")?, new];
            let alloc: *mut AnyObject = msg_send![class("WKWebView")?, alloc];
            let zero = NSRect::new(NSPoint::new(0., 0.), NSSize::new(0., 0.));
            let view: *mut AnyObject = msg_send![alloc, initWithFrame: zero, configuration: config];
            let _: () = msg_send![config, release];
            if view.is_null() {
                return Err("WebKit didn't make a view".into());
            }
            // Pages see a Safari user agent, so sites don't send a reduced version.
            let agent = NSString::from_str("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15");
            let _: () = msg_send![view, setCustomUserAgent: &*agent];
            let responds: Bool = msg_send![view, respondsToSelector: sel!(setInspectable:)];
            if responds.as_bool() {
                let _: () = msg_send![view, setInspectable: Bool::YES];
            }
            let _: () = msg_send![view, setHidden: Bool::YES];
            let _: () = msg_send![parent, addSubview: view];
            view
        };
        if let Err(e) = load(view, url) {
            unsafe {
                let _: () = msg_send![view, removeFromSuperview];
                let _: () = msg_send![view, release];
            }
            return Err(e);
        }
        STATE.with(|s| s.borrow_mut().pages.insert(pane.to_owned(), Page { view, url: url.to_owned(), top, published: None }));
        Ok(())
    }

    /// Whether the window's keyboard is in this page.
    fn has_keyboard(view: *mut AnyObject) -> bool {
        unsafe {
            let window: *mut AnyObject = msg_send![view, window];
            if window.is_null() {
                return false;
            }
            let first: *mut AnyObject = msg_send![window, firstResponder];
            if first.is_null() {
                return false;
            }
            // The first responder can be the window itself, which isn't a view.
            let Ok(nsview) = class("NSView") else { return false };
            let is_view: Bool = msg_send![first, isKindOfClass: nsview];
            if !is_view.as_bool() {
                return false;
            }
            let inside: Bool = msg_send![first, isDescendantOf: view];
            inside.as_bool()
        }
    }

    /// Gives the keyboard back to the app's own view (GPUI's), which is where it must be
    /// for terminals and the app's keys to get typing.
    fn give_back(view: *mut AnyObject) {
        unsafe {
            let window: *mut AnyObject = msg_send![view, window];
            let parent: *mut AnyObject = msg_send![view, superview];
            if !window.is_null() && !parent.is_null() {
                let _: Bool = msg_send![window, makeFirstResponder: parent];
            }
        }
    }

    /// The pane whose page has the keyboard, if one does.
    pub fn keyboard_pane() -> Option<String> {
        STATE.with(|s| s.borrow().pages.iter().find(|(_, p)| has_keyboard(p.view)).map(|(k, _)| k.clone()))
    }

    /// Takes the keyboard back from a page that has it.
    pub fn release() {
        let view = STATE.with(|s| s.borrow().pages.values().find(|p| has_keyboard(p.view)).map(|p| p.view));
        if let Some(view) = view {
            give_back(view);
        }
    }

    pub fn close(pane: &str) -> bool {
        let Some(page) = STATE.with(|s| s.borrow_mut().pages.remove(pane)) else { return false };
        // Closing the view that has the keyboard would leave it nowhere.
        if has_keyboard(page.view) {
            give_back(page.view);
        }
        unsafe {
            let _: () = msg_send![page.view, removeFromSuperview];
            let _: () = msg_send![page.view, release];
        }
        true
    }

    pub fn any() -> bool {
        STATE.with(|s| !s.borrow().pages.is_empty())
    }

    pub fn has(pane: &str) -> bool {
        STATE.with(|s| s.borrow().pages.contains_key(pane))
    }

    /// back, forward, reload or stop.
    pub fn go(pane: &str, action: &str) -> Result<(), String> {
        let view = STATE.with(|s| s.borrow().pages.get(pane).map(|p| p.view)).ok_or("no page on that pane")?;
        unsafe {
            match action {
                "back" => { let _: *mut AnyObject = msg_send![view, goBack]; }
                "forward" => { let _: *mut AnyObject = msg_send![view, goForward]; }
                "reload" => { let _: *mut AnyObject = msg_send![view, reload]; }
                "stop" => { let _: () = msg_send![view, stopLoading]; }
                other => return Err(format!("unknown action {other:?}: back, forward, reload or stop")),
            }
        }
        Ok(())
    }

    /// The page's zoom steps, as Safari's.
    const ZOOMS: [f64; 12] = [0.5, 0.67, 0.75, 0.85, 1.0, 1.15, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0];
    const GUTTER: f64 = 4.;

    /// Zooms the page alone (in, out or reset) and returns its new zoom.
    pub fn zoom(pane: &str, action: &str) -> Result<f64, String> {
        let view = STATE.with(|s| s.borrow().pages.get(pane).map(|p| p.view)).ok_or("no page on that pane")?;
        let now: f64 = unsafe { msg_send![view, pageZoom] };
        let next = match action {
            "in" => ZOOMS.iter().copied().find(|z| *z > now + 0.001).unwrap_or(now),
            "out" => ZOOMS.iter().rev().copied().find(|z| *z < now - 0.001).unwrap_or(now),
            "reset" => 1.0,
            other => return Err(format!("unknown zoom {other:?}: in, out or reset")),
        };
        unsafe { let _: () = msg_send![view, setPageZoom: next]; }
        Ok(next)
    }

    /// What the page shows now: URL, title, loading, and where it can go.
    pub fn state(pane: &str) -> Option<serde_json::Value> {
        let view = STATE.with(|s| s.borrow().pages.get(pane).map(|p| p.view))?;
        unsafe {
            let title: *mut AnyObject = msg_send![view, title];
            let url: *mut AnyObject = msg_send![view, URL];
            let url_text: *mut AnyObject = if url.is_null() { std::ptr::null_mut() } else { msg_send![url, absoluteString] };
            let loading: Bool = msg_send![view, isLoading];
            let progress: f64 = msg_send![view, estimatedProgress];
            let back: Bool = msg_send![view, canGoBack];
            let forward: Bool = msg_send![view, canGoForward];
            let zoom: f64 = msg_send![view, pageZoom];
            Some(serde_json::json!({
                "zoom": (zoom * 100.).round() / 100.,
                "url": text(url_text), "title": text(title), "loading": loading.as_bool(),
                "progress": (progress * 100.).round() / 100., "back": back.as_bool(), "forward": forward.as_bool(),
            }))
        }
    }

    /// The state if it changed since the last call (for publishing to the mod).
    pub fn changed(pane: &str) -> Option<serde_json::Value> {
        let now = state(pane)?;
        STATE.with(|s| {
            let mut s = s.borrow_mut();
            let page = s.pages.get_mut(pane)?;
            if page.published.as_ref() == Some(&now) {
                return None;
            }
            page.published = Some(now.clone());
            Some(now)
        })
    }

    /// Closes the pages whose pane is gone.
    pub fn retain(keep: impl Fn(&str) -> bool) {
        let gone: Vec<String> = STATE.with(|s| s.borrow().pages.keys().filter(|k| !keep(k)).cloned().collect());
        for pane in gone {
            close(&pane);
        }
    }

    fn text(o: *mut AnyObject) -> Option<String> {
        if o.is_null() {
            return None;
        }
        let s: &NSString = unsafe { &*(o as *const NSString) };
        Some(s.to_string())
    }

    /// Each page as WebKit has it: what it shows and where, for checking without eyes.
    pub fn status() -> serde_json::Value {
        STATE.with(|s| {
            let s = s.borrow();
            serde_json::Value::Array(s.pages.iter().map(|(pane, p)| unsafe {
                let frame: NSRect = msg_send![p.view, frame];
                let hidden: Bool = msg_send![p.view, isHidden];
                let loading: Bool = msg_send![p.view, isLoading];
                let progress: f64 = msg_send![p.view, estimatedProgress];
                let title: *mut AnyObject = msg_send![p.view, title];
                let url: *mut AnyObject = msg_send![p.view, URL];
                let url_text: *mut AnyObject = if url.is_null() { std::ptr::null_mut() } else { msg_send![url, absoluteString] };
                let has_keys = Bool::new(has_keyboard(p.view));
                serde_json::json!({
                    "pane": pane, "asked": p.url, "url": text(url_text), "title": text(title),
                    "loading": loading.as_bool(), "progress": progress, "hidden": hidden.as_bool(),
                    "drawn": s.drawn.contains(pane), "covered": s.covered,
                    "frame": [frame.origin.x, frame.origin.y, frame.size.width, frame.size.height],
                    "keyboard": has_keys.as_bool(),
                })
            }).collect())
        })
    }

    /// Before the window's tree is built: nothing drawn yet.
    pub fn begin_frame() {
        STATE.with(|s| s.borrow_mut().drawn.clear());
    }

    /// The pane is in this frame's tree.
    pub fn drawn(pane: &str) {
        STATE.with(|s| {
            let mut s = s.borrow_mut();
            if s.pages.contains_key(pane) {
                s.drawn.insert(pane.to_owned());
            }
        });
    }

    /// After the tree is built: pages whose pane isn't drawn, or all while an overlay is
    /// open, are hidden.
    pub fn end_frame(covered: bool) {
        STATE.with(|s| {
            let mut s = s.borrow_mut();
            s.covered = covered;
            for (pane, page) in &s.pages {
                if covered || !s.drawn.contains(pane) {
                    let shown: Bool = unsafe { msg_send![page.view, isHidden] };
                    if !shown.as_bool() && has_keyboard(page.view) {
                        give_back(page.view);
                    }
                    unsafe { let _: () = msg_send![page.view, setHidden: Bool::YES]; }
                }
            }
        });
    }

    /// Where the pane was laid out this frame (window coordinates, top left).
    pub fn place(window: &Window, pane: &str, b: Bounds<Pixels>) {
        let Some((view, inset)) = STATE.with(|s| {
            let s = s.borrow();
            (!s.covered && s.drawn.contains(pane)).then(|| s.pages.get(pane).map(|p| (p.view, p.top))).flatten()
        }) else {
            return;
        };
        let Some(parent) = content_view(window) else { return };
        unsafe {
            let flipped: Bool = msg_send![parent, isFlipped];
            let frame: NSRect = msg_send![parent, frame];
            // A gutter at the sides and bottom keeps the dividers' grab strips on the app's
            // view: a page there takes the mouse.
            let (x, top, w, h) = (
                b.origin.x.as_f32() as f64 + GUTTER,
                b.origin.y.as_f32() as f64 + inset,
                b.size.width.as_f32() as f64 - 2. * GUTTER,
                (b.size.height.as_f32() as f64 - inset - GUTTER).max(0.),
            );
            let y = if flipped.as_bool() { top } else { frame.size.height - top - h };
            let to = NSRect::new(NSPoint::new(x, y), NSSize::new(w.max(0.), h.max(0.)));
            let now: NSRect = msg_send![view, frame];
            if now != to {
                let _: () = msg_send![view, setFrame: to];
            }
            let _: () = msg_send![view, setHidden: Bool::NO];
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use gpui::{Bounds, Pixels, Window};
    pub fn go(_: &str, _: &str) -> Result<(), String> {
        Err("web pages over panes are macOS only for now".into())
    }
    pub fn zoom(_: &str, _: &str) -> Result<f64, String> {
        Err("web pages over panes are macOS only for now".into())
    }
    pub fn state(_: &str) -> Option<serde_json::Value> {
        None
    }
    pub fn changed(_: &str) -> Option<serde_json::Value> {
        None
    }
    pub fn retain(_: impl Fn(&str) -> bool) {}
    pub fn keyboard_pane() -> Option<String> {
        None
    }
    pub fn release() {}
    pub fn open(_: &Window, _: &str, _: &str, _: f64) -> Result<(), String> {
        Err("web pages over panes are macOS only for now".into())
    }
    pub fn close(_: &str) -> bool {
        false
    }
    pub fn any() -> bool {
        false
    }
    pub fn has(_: &str) -> bool {
        false
    }
    pub fn status() -> serde_json::Value {
        serde_json::Value::Array(Vec::new())
    }
    pub fn begin_frame() {}
    pub fn drawn(_: &str) {}
    pub fn end_frame(_: bool) {}
    pub fn place(_: &Window, _: &str, _: Bounds<Pixels>) {}
}

pub use platform::*;
