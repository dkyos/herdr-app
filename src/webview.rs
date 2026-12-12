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

    pub fn open(window: &Window, pane: &str, url: &str) -> Result<(), String> {
        let existing = STATE.with(|s| s.borrow().pages.get(pane).map(|p| p.view));
        if let Some(view) = existing {
            load(view, url)?;
            STATE.with(|s| s.borrow_mut().pages.get_mut(pane).map(|p| p.url = url.to_owned()));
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
        STATE.with(|s| s.borrow_mut().pages.insert(pane.to_owned(), Page { view, url: url.to_owned() }));
        Ok(())
    }

    pub fn close(pane: &str) -> bool {
        let Some(page) = STATE.with(|s| s.borrow_mut().pages.remove(pane)) else { return false };
        unsafe {
            let _: () = msg_send![page.view, removeFromSuperview];
            let _: () = msg_send![page.view, release];
        }
        true
    }

    pub fn has(pane: &str) -> bool {
        STATE.with(|s| s.borrow().pages.contains_key(pane))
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
                let window: *mut AnyObject = msg_send![p.view, window];
                let first: *mut AnyObject = if window.is_null() { std::ptr::null_mut() } else { msg_send![window, firstResponder] };
                // The first responder can be the window itself, which isn't a view.
                let is_view: Bool = if first.is_null() { Bool::NO } else { msg_send![first, isKindOfClass: class("NSView").unwrap()] };
                let has_keys: Bool = if is_view.as_bool() { msg_send![first, isDescendantOf: p.view] } else { Bool::NO };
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
                    unsafe { let _: () = msg_send![page.view, setHidden: Bool::YES]; }
                }
            }
        });
    }

    /// Where the pane was laid out this frame (window coordinates, top left).
    pub fn place(window: &Window, pane: &str, b: Bounds<Pixels>) {
        let Some(view) = STATE.with(|s| {
            let s = s.borrow();
            (!s.covered && s.drawn.contains(pane)).then(|| s.pages.get(pane).map(|p| p.view)).flatten()
        }) else {
            return;
        };
        let Some(parent) = content_view(window) else { return };
        unsafe {
            let flipped: Bool = msg_send![parent, isFlipped];
            let frame: NSRect = msg_send![parent, frame];
            let (x, top, w, h) = (b.origin.x.as_f32() as f64, b.origin.y.as_f32() as f64, b.size.width.as_f32() as f64, b.size.height.as_f32() as f64);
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
    pub fn open(_: &Window, _: &str, _: &str) -> Result<(), String> {
        Err("web pages over panes are macOS only for now".into())
    }
    pub fn close(_: &str) -> bool {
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
