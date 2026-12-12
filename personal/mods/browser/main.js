// A browser pane: an address bar with back, forward and reload, over a web page the app
// draws (the fork's browser.* commands put a WKWebView over this pane's body, below the bar).
//
// props: {key, url}. `key` names this pane's page (a mod can't know its pane); `browser.new`
// makes one. The page's URL is kept in shared "browser.pages" so it comes back after a
// restart; its state arrives in shared "browser.state.<key>" (browser.sync, twice a second).

import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { exec, props, run, setShared, shared, theme, tr, window } from "herdr";

const BAR = 40;
const HOME = "https://www.google.com";

// "example.com" -> "https://example.com"; a scheme stays; other text is searched for.
function toUrl(text) {
  const s = text.trim();
  if (!s) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^localhost:\d/i.test(s)) return s;
  if (/^(localhost|[\w-]+(\.[\w-]+)+|\d+\.\d+\.\d+\.\d+)(:\d+)?(\/\S*)?$/i.test(s))
    return `${/^(localhost|\d+\.)/i.test(s) ? "http" : "https"}://${s}`;
  return `https://www.google.com/search?q=${encodeURIComponent(s)}`;
}

const pages = () => (shared("browser.pages") && typeof shared("browser.pages") === "object" ? shared("browser.pages") : {});

export default class BrowserPane extends View {
  init(_props, cx) {
    this.key = props()?.key ?? null;
    this.address = InputState.new({ value: "", placeholder: tr("Search or enter an address") });
    this.typing = false;
    this.address.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.address.on("blur", (_e, cx) => { this.typing = false; this.address.set_value(this.state()?.url ?? ""); cx.notify(); });
    this.address.on("submit", (_e, cx) => this.go(this.address.value(), cx));
    if (!this.key) return;
    const url = pages()[this.key] || props()?.url || HOME;
    this.address.set_value(url);
    // After this pane is in the layout.
    cx.timer.after(50, () => run("browser.open", { key: this.key, url, top: BAR, keep: true }));
    cx.timer.every(500, () => { if (window()?.visible) run("browser.sync", { key: this.key }); });
    if (!props()?.url && !pages()[this.key]) this.address.focus();
  }

  close() {
    if (this.key) run("browser.close", { key: this.key });
  }

  state() {
    return this.key ? shared(`browser.state.${this.key}`) ?? null : null;
  }

  go(text, cx) {
    const url = toUrl(text);
    if (!url || !this.key) return;
    run("browser.open", { key: this.key, url, top: BAR });
    this.remember(url);
    this.address.set_value(url);
    cx?.notify();
  }

  remember(url) {
    if (!url || /^about:/.test(url) || pages()[this.key] === url) return;
    setShared("browser.pages", { ...pages(), [this.key]: url });
  }

  render() {
    const t = theme();
    const s = this.state();
    if (s?.url && !this.typing) {
      if (this.address.value() !== s.url) this.address.set_value(s.url);
      this.remember(s.url);
    }
    const icon = (id, path, label, enabled, action) => h_flex().id(id).size(26).flex_none().items_center().justify_center().rounded(6)
      .text_color(enabled ? t.muted : t.dim).opacity(enabled ? 1 : 0.45).accessibility_label(label).tooltip(label)
      .when(enabled, el => el.cursor_pointer().hover(st => st.bg(t.hover).text_color(t.foreground)).on_click(action))
      .child(svg(`mods/browser/${path}.svg`).size(14));
    // The page's own zoom, apart from the app's cmd-+/-: shown when it is not 100%.
    const zoomBy = action => { run("browser.zoom", { key: this.key, action }); run("browser.sync", { key: this.key }); };
    const zoom = Math.round((s?.zoom ?? 1) * 100);
    const textButton = (id, text, label, action) => h_flex().id(id).h(26).min_w(22).px(4).flex_none().items_center().justify_center()
      .rounded(6).text_size(12.5).text_color(t.muted).accessibility_label(label).tooltip(label).cursor_pointer()
      .hover(st => st.bg(t.hover).text_color(t.foreground)).on_click(action).child(text);
    const zoomGroup = h_flex().flex_none().items_center().ml(2)
      .child(textButton("zoom-out", "−", tr("Zoom the page out"), () => zoomBy("out")))
      .when(zoom !== 100, el => el.child(textButton("zoom-reset", `${zoom}%`, tr("Actual size"), () => zoomBy("reset"))))
      .child(textButton("zoom-in", "+", tr("Zoom the page in"), () => zoomBy("in")));
    const loading = Boolean(s?.loading);
    const bar = h_flex().id("browser-bar").h(BAR).flex_none().px(6).gap(2).items_center().border_b(1).border_color(t.border).bg(t.background)
      .child(icon("back", "arrow-left", tr("Back"), Boolean(s?.back), () => run("browser.go", { key: this.key, action: "back" })))
      .child(icon("forward", "arrow-right", tr("Forward"), Boolean(s?.forward), () => run("browser.go", { key: this.key, action: "forward" })))
      .child(icon("reload", loading ? "stop" : "reload", loading ? tr("Stop") : tr("Reload"), Boolean(this.key),
        () => run("browser.go", { key: this.key, action: loading ? "stop" : "reload" })))
      .child(div().flex_1().min_w(0).ml(4).relative()
        .child(Input.new(this.address).h(28).px(10).rounded(7).border_1().border_color(this.typing ? t.accent : t.input)
          .bg(t.raised).text_size(12.5).text_color(t.foreground))
        .when(loading && typeof s?.progress === "number", el => el.child(div().absolute().left(2).bottom(1).h(2).rounded(1)
          .bg(t.accent).w(`${Math.max(4, Math.min(100, s.progress * 100))}%`))))
      .when(Boolean(this.key), el => el.child(zoomGroup))
      .child(icon("external", "external", tr("Open in your browser"), Boolean(s?.url), () => exec("/usr/bin/open", [s.url])));
    const body = this.key ? div().flex_1().min_h(0).bg(t.background)
      : div().flex_1().p(16).text_size(12.5).text_color(t.dim).child(tr("This browser pane has no key: open one with the palette's \"Open a browser pane\"."));
    return v_flex().size_full().bg(t.background).text_color(t.foreground)
      .child(bar).child(body);
  }
}
