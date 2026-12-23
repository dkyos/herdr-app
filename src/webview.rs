//! HERDR fork (prototype): a web page over a pane. A WKWebView is added to the window's
//! own view and placed each frame where its pane is drawn, the way cmux's browser panes
//! work. GPUI can't draw native views, so the page sits above everything else: it is
//! hidden while an overlay (a menu, popup or dialog) is open, and while its pane isn't
//! drawn (another tab, space or a zoomed neighbour). It ends above a toast.
//!
//! `browser.open {url, pane?}` puts a page over a pane (default: the focused one), or
//! loads the URL in the one already there; `browser.close {pane?}` takes it away.
//!
//! `page.*` is the same view as part of a mod: an HTML file from the app's folder over a
//! rectangle of the mod's pane, exchanging messages with that copy of the mod. The page
//! calls `webkit.messageHandlers.herdr.postMessage(string)`, which arrives in the mod's
//! `nextCommand()` as `page:<string>`; `page.send` calls the page's `herdrReceive(message)`.

/// Space kept clear of the page inside its pane, in points: top, left, right, bottom.
pub type Insets = [f64; 4];

#[cfg(target_os = "macos")]
mod platform {
    use super::Insets;
    use gpui::{Bounds, Pixels, Window};
    use objc2::encode::{Encode, Encoding};
    use objc2::runtime::{AnyClass, AnyObject, Bool, ClassBuilder, Sel};
    use objc2::{msg_send, sel};
    use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use std::cell::RefCell;
    use std::collections::{HashMap, HashSet};
    use std::time::{Duration, Instant};

    #[link(name = "WebKit", kind = "framework")]
    unsafe extern "C" {}

    struct Page {
        /// Retained WKWebView.
        view: *mut AnyObject,
        url: String,
        /// Kept clear in the pane's body (a mod's toolbar, its sidebars).
        inset: Insets,
        /// The copy of the mod whose page this is (`page.*`), else a web page (`browser.*`).
        copy: Option<u64>,
        /// The mod wants its page out of sight.
        hidden: bool,
        /// It gets the keyboard when it next shows, if its pane is still the focused one.
        focus: bool,
        /// When a click took the keyboard from it: maybe the click that covers it.
        let_go: Option<Instant>,
        /// The last state published to the mod, to publish only changes.
        published: Option<serde_json::Value>,
    }

    #[derive(Default)]
    struct State {
        pages: HashMap<String, Page>,
        /// Panes drawn this frame.
        drawn: HashSet<String>,
        covered: bool,
        /// The tops of the toasts laid out in the last frame, and in this one.
        toasts: [Option<f64>; 2],
        toast_count: usize,
        /// Panes whose page may not take the keyboard: another pane is the focused one.
        elsewhere: HashSet<String>,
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

    /// No completion handler.
    #[repr(transparent)]
    struct NoBlock(*const std::ffi::c_void);
    unsafe impl Encode for NoBlock {
        const ENCODING: Encoding = Encoding::Block;
    }

    /// A message from a mod's page. Only the file the mod opened may speak: not a frame in
    /// it, nor a site it was navigated to.
    extern "C" fn received(_: &AnyObject, _: Sel, _: *mut AnyObject, message: *mut AnyObject) {
        unsafe {
            let view: *mut AnyObject = msg_send![message, webView];
            let frame: *mut AnyObject = msg_send![message, frameInfo];
            let body: *mut AnyObject = msg_send![message, body];
            if view.is_null() || frame.is_null() || body.is_null() {
                return;
            }
            let main: Bool = msg_send![frame, isMainFrame];
            let Ok(string) = class("NSString") else { return };
            let is_text: Bool = msg_send![body, isKindOfClass: string];
            if !main.as_bool() || !is_text.as_bool() || !shows_file(view) {
                return;
            }
            let copy = STATE.with(|s| s.borrow().pages.values().find(|p| p.view == view).and_then(|p| p.copy));
            if let (Some(copy), Some(body)) = (copy, text(body)) {
                crate::mods::send_page_message(copy, &body);
            }
        }
    }

    /// WebKit's process for the page died: the page is blank until it loads again, and then
    /// asks its mod for its content as at first.
    extern "C" fn died(_: &AnyObject, _: Sel, view: *mut AnyObject) {
        unsafe { let _: *mut AnyObject = msg_send![view, reload]; }
    }

    /// What a block looks like in memory, up to the function it calls.
    #[repr(C)]
    struct Decision {
        isa: *const std::ffi::c_void,
        flags: i32,
        reserved: i32,
        invoke: extern "C" fn(*const std::ffi::c_void, isize),
    }

    /// A mod's page stays the file that was opened: a link dropped on it would put a site there.
    extern "C" fn decide(_: &AnyObject, _: Sel, view: *mut AnyObject, action: *mut AnyObject, handler: NoBlock) {
        let own = STATE.with(|s| s.borrow().pages.values().find(|p| p.view == view).map(|p| p.url.clone()));
        let allowed = unsafe {
            let request: *mut AnyObject = msg_send![action, request];
            let url: *mut AnyObject = if request.is_null() { std::ptr::null_mut() } else { msg_send![request, URL] };
            if url.is_null() {
                false
            } else {
                let file: Bool = msg_send![url, isFileURL];
                let path: *mut AnyObject = msg_send![url, path];
                // Not listed yet while it is being opened.
                file.as_bool() && own.is_none_or(|own| text(path).is_some_and(|path| path == own))
            }
        };
        if !handler.0.is_null() {
            unsafe { ((*(handler.0 as *const Decision)).invoke)(handler.0, isize::from(allowed)) };
        }
    }

    unsafe fn shows_file(view: *mut AnyObject) -> bool {
        unsafe {
            let url: *mut AnyObject = msg_send![view, URL];
            if url.is_null() {
                return false;
            }
            let file: Bool = msg_send![url, isFileURL];
            file.as_bool()
        }
    }

    /// The one object that hears from mods' pages; it lives as long as the app.
    fn listener() -> Result<*mut AnyObject, String> {
        thread_local! {
            static LISTENER: std::cell::Cell<*mut AnyObject> = const { std::cell::Cell::new(std::ptr::null_mut()) };
        }
        let made = LISTENER.get();
        if !made.is_null() {
            return Ok(made);
        }
        let mut builder = ClassBuilder::new(c"HerdrPageListener", class("NSObject")?).ok_or("no page listener class")?;
        let listener: *mut AnyObject = unsafe {
            builder.add_method(sel!(userContentController:didReceiveScriptMessage:), received as extern "C" fn(_, _, _, _));
            builder.add_method(sel!(webViewWebContentProcessDidTerminate:), died as extern "C" fn(_, _, _));
            builder.add_method(sel!(webView:decidePolicyForNavigationAction:decisionHandler:), decide as extern "C" fn(_, _, _, _, _));
            msg_send![builder.register(), new]
        };
        LISTENER.set(listener);
        Ok(listener)
    }

    /// Shows a mod's own page (an HTML file) over its pane. One already there is made again: a mod
    /// that was reloaded knows nothing of what its old page holds.
    pub fn open_page(window: &Window, pane: &str, copy: u64, file: &std::path::Path, inset: Insets, zoom: f64) -> Result<(), String> {
        let path = file.to_str().ok_or("the page's path isn't text")?;
        let typing = STATE.with(|s| s.borrow().pages.get(pane).map(|p| (p.view, p.focus))).is_some_and(|(view, focus)| focus || has_keyboard(view));
        close(pane);
        let parent = content_view(window).ok_or("no window view")?;
        let listener = listener()?;
        let view = unsafe {
            let config: *mut AnyObject = msg_send![class("WKWebViewConfiguration")?, new];
            let controller: *mut AnyObject = msg_send![config, userContentController];
            let _: () = msg_send![controller, addScriptMessageHandler: listener, name: &*NSString::from_str("herdr")];
            let alloc: *mut AnyObject = msg_send![class("WKWebView")?, alloc];
            let zero = NSRect::new(NSPoint::new(0., 0.), NSSize::new(0., 0.));
            let view: *mut AnyObject = msg_send![alloc, initWithFrame: zero, configuration: config];
            let _: () = msg_send![config, release];
            if view.is_null() {
                return Err("WebKit didn't make a view".into());
            }
            let _: () = msg_send![view, setNavigationDelegate: listener];
            // The pane shows through until the page has drawn, not white.
            let no: *mut AnyObject = msg_send![class("NSNumber")?, numberWithBool: Bool::NO];
            let _: () = msg_send![view, setValue: no, forKey: &*NSString::from_str("drawsBackground")];
            let _: () = msg_send![view, setPageZoom: zoom];
            let _: () = msg_send![view, setHidden: Bool::YES];
            let _: () = msg_send![parent, addSubview: view];
            let url: *mut AnyObject = msg_send![class("NSURL")?, fileURLWithPath: &*NSString::from_str(path)];
            // It reads itself only.
            let _: *mut AnyObject = msg_send![view, loadFileURL: url, allowingReadAccessToURL: url];
            view
        };
        STATE.with(|s| s.borrow_mut().pages.insert(pane.to_owned(), Page { view, url: path.to_owned(), inset, copy: Some(copy), hidden: false, focus: typing, let_go: None, published: None }));
        Ok(())
    }

    fn mod_page(pane: &str, copy: u64) -> Result<*mut AnyObject, String> {
        STATE.with(|s| s.borrow().pages.get(pane).filter(|p| p.copy == Some(copy)).map(|p| p.view)).ok_or_else(|| "this mod has no page open".into())
    }

    /// Whether the page over this pane is a mod's own.
    pub fn is_mod_page(pane: &str) -> bool {
        STATE.with(|s| s.borrow().pages.get(pane).is_some_and(|p| p.copy.is_some()))
    }

    pub fn place_page(pane: &str, copy: u64, inset: Insets, zoom: f64, hidden: bool) -> Result<(), String> {
        let view = mod_page(pane, copy)?;
        STATE.with(|s| {
            if let Some(p) = s.borrow_mut().pages.get_mut(pane) {
                p.inset = inset;
                p.hidden = hidden;
                p.focus &= !hidden;
            }
        });
        // At once: what the app draws there next must be seen, and get the typing.
        if hidden {
            if has_keyboard(view) {
                give_back(view);
            }
            unsafe { let _: () = msg_send![view, setHidden: Bool::YES]; }
        }
        unsafe {
            let now: f64 = msg_send![view, pageZoom];
            if (now - zoom).abs() > 0.001 {
                let _: () = msg_send![view, setPageZoom: zoom];
            }
        }
        Ok(())
    }

    /// Hands the page a message.
    pub fn send(pane: &str, copy: u64, message: &serde_json::Value) -> Result<(), String> {
        let view = mod_page(pane, copy)?;
        let script = NSString::from_str(&format!("window.herdrReceive && window.herdrReceive({message}); null"));
        unsafe {
            if shows_file(view) {
                let _: () = msg_send![view, evaluateJavaScript: &*script, completionHandler: NoBlock(std::ptr::null())];
            }
        }
        Ok(())
    }

    /// Gives a mod's page the keyboard.
    pub fn focus_page(pane: &str, copy: u64) -> Result<(), String> {
        let view = mod_page(pane, copy)?;
        let shown = STATE.with(|s| {
            let s = s.borrow();
            !s.covered && s.drawn.contains(pane) && s.pages.get(pane).is_some_and(|p| !p.hidden)
        });
        STATE.with(|s| if let Some(p) = s.borrow_mut().pages.get_mut(pane) { p.focus = !shown && !p.hidden });
        if shown && !has_keyboard(view) {
            unsafe {
                let window: *mut AnyObject = msg_send![view, window];
                if !window.is_null() {
                    // It may be about to show again (`place`): a hidden view can't take the keyboard.
                    let _: () = msg_send![view, setHidden: Bool::NO];
                    let _: Bool = msg_send![window, makeFirstResponder: view];
                }
            }
        }
        Ok(())
    }

    pub fn open(window: &Window, pane: &str, url: &str, top: f64) -> Result<(), String> {
        // A site never loads in a mod's own page, which may speak to the mod.
        if is_mod_page(pane) {
            return Err("a mod's own page is there".into());
        }
        let inset = [top, 0., 0., 0.];
        let existing = STATE.with(|s| s.borrow().pages.get(pane).map(|p| p.view));
        if let Some(view) = existing {
            load(view, url)?;
            STATE.with(|s| s.borrow_mut().pages.get_mut(pane).map(|p| { p.url = url.to_owned(); p.inset = inset; }));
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
        STATE.with(|s| s.borrow_mut().pages.insert(pane.to_owned(), Page { view, url: url.to_owned(), inset, copy: None, hidden: false, focus: false, let_go: None, published: None }));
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

    /// Takes the keyboard back from a page that has it, or was about to get it.
    pub fn release() {
        let view = STATE.with(|s| {
            let mut s = s.borrow_mut();
            let covered = s.covered;
            let mut view = None;
            for p in s.pages.values_mut() {
                // A click in a dialog over the page doesn't end the typing there.
                p.focus &= covered;
                if has_keyboard(p.view) {
                    p.let_go = Some(Instant::now());
                    view = Some(p.view);
                }
            }
            view
        });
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
            if page.copy.is_some() {
                let config: *mut AnyObject = msg_send![page.view, configuration];
                let controller: *mut AnyObject = msg_send![config, userContentController];
                let _: () = msg_send![controller, removeScriptMessageHandlerForName: &*NSString::from_str("herdr")];
                let _: () = msg_send![page.view, setNavigationDelegate: std::ptr::null_mut::<AnyObject>()];
            }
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

    /// Closes the pages whose pane, or whose mod's copy (`page.*`), is gone.
    pub fn retain(keep: impl Fn(&str, Option<u64>) -> bool) {
        let gone: Vec<String> = STATE.with(|s| s.borrow().pages.iter().filter(|(k, p)| !keep(k, p.copy)).map(|(k, _)| k.clone()).collect());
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

    /// Before the window's tree is built: nothing drawn yet. `toasts`: how many show;
    /// `elsewhere`: whether a pane's page may not take the keyboard now.
    pub fn begin_frame(toasts: usize, elsewhere: impl Fn(&str) -> bool) {
        STATE.with(|s| {
            let mut s = s.borrow_mut();
            s.drawn.clear();
            s.toasts = [if toasts > 0 && toasts >= s.toast_count { s.toasts[1] } else { None }, None];
            s.toast_count = toasts;
            s.elsewhere = s.pages.keys().filter(|pane| elsewhere(pane)).cloned().collect();
        });
    }

    /// A toast was laid out here. Pages are drawn above everything of the app's, so they end
    /// above the toasts rather than hide them.
    pub fn toast(window: &Window, b: Bounds<Pixels>) {
        let top = b.origin.y.as_f32() as f64;
        let cut = STATE.with(|s| {
            let mut s = s.borrow_mut();
            s.toasts[1] = Some(s.toasts[1].map_or(top, |t| t.min(top)));
            s.toasts[0].is_none_or(|t| t > top + 0.5)
        });
        // It is new, or the stack grew: the pages were placed without it.
        if cut {
            window.request_animation_frame();
        }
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
            let State { pages, drawn, .. } = &mut *s;
            for (pane, page) in pages {
                if covered || page.hidden || !drawn.contains(pane) {
                    let hidden: Bool = unsafe { msg_send![page.view, isHidden] };
                    let typing = !hidden.as_bool() && has_keyboard(page.view);
                    // Taken by the app, not the mod: typing goes on there when it shows again.
                    if !hidden.as_bool() && !page.hidden && (typing || page.let_go.is_some_and(|t| t.elapsed() < Duration::from_secs(1))) {
                        page.focus = true;
                    }
                    page.let_go = None;
                    if typing {
                        give_back(page.view);
                    }
                    unsafe { let _: () = msg_send![page.view, setHidden: Bool::YES]; }
                }
            }
        });
    }

    /// Where the pane was laid out this frame (window coordinates, top left).
    pub fn place(window: &Window, pane: &str, b: Bounds<Pixels>) {
        let Some((view, [top, left, right, bottom], toasts)) = STATE.with(|s| {
            let s = s.borrow();
            (!s.covered && s.drawn.contains(pane)).then(|| s.pages.get(pane).filter(|p| !p.hidden).map(|p| (p.view, p.inset, s.toasts[0]))).flatten()
        }) else {
            return;
        };
        let Some(parent) = content_view(window) else { return };
        unsafe {
            let flipped: Bool = msg_send![parent, isFlipped];
            let frame: NSRect = msg_send![parent, frame];
            // A gutter at the sides and bottom keeps the dividers' grab strips on the app's
            // view: a page there takes the mouse.
            let (x, top, w, mut h) = (
                b.origin.x.as_f32() as f64 + left.max(GUTTER),
                b.origin.y.as_f32() as f64 + top,
                b.size.width.as_f32() as f64 - left.max(GUTTER) - right.max(GUTTER),
                (b.size.height.as_f32() as f64 - top - bottom.max(GUTTER)).max(0.),
            );
            // Toasts are 340 wide at the window's right.
            if let Some(t) = toasts && x + w > frame.size.width - 400. {
                h = h.min((t - 8. - top).max(0.));
            }
            let y = if flipped.as_bool() { top } else { frame.size.height - top - h };
            let to = NSRect::new(NSPoint::new(x, y), NSSize::new(w.max(0.), h.max(0.)));
            let now: NSRect = msg_send![view, frame];
            if now != to {
                let _: () = msg_send![view, setFrame: to];
            }
            let _: () = msg_send![view, setHidden: Bool::NO];
            let focus = STATE.with(|s| {
                let mut s = s.borrow_mut();
                let elsewhere = s.elsewhere.contains(pane);
                s.pages.get_mut(pane).is_some_and(|p| std::mem::take(&mut p.focus)) && !elsewhere
            });
            if focus {
                let window: *mut AnyObject = msg_send![view, window];
                if !window.is_null() {
                    let _: Bool = msg_send![window, makeFirstResponder: view];
                }
            }
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use super::Insets;
    use gpui::{Bounds, Pixels, Window};
    const MAC_ONLY: &str = "a mod's page over its pane is macOS only for now";
    pub fn open_page(_: &Window, _: &str, _: u64, _: &std::path::Path, _: Insets, _: f64) -> Result<(), String> {
        Err(MAC_ONLY.into())
    }
    pub fn place_page(_: &str, _: u64, _: Insets, _: f64, _: bool) -> Result<(), String> {
        Err(MAC_ONLY.into())
    }
    pub fn send(_: &str, _: u64, _: &serde_json::Value) -> Result<(), String> {
        Err(MAC_ONLY.into())
    }
    pub fn focus_page(_: &str, _: u64) -> Result<(), String> {
        Err(MAC_ONLY.into())
    }
    pub fn is_mod_page(_: &str) -> bool {
        false
    }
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
    pub fn retain(_: impl Fn(&str, Option<u64>) -> bool) {}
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
    pub fn begin_frame(_: usize, _: impl Fn(&str) -> bool) {}
    pub fn toast(_: &Window, _: Bounds<Pixels>) {}
    pub fn drawn(_: &str) {}
    pub fn end_frame(_: bool) {}
    pub fn place(_: &Window, _: &str, _: Bounds<Pixels>) {}
}

pub use platform::*;
