// The side browser's dialog, from the globe button in the tab row (or the palette): a URL to
// open in Chrome beside Herdr, the recent ones, and, while one is open, bringing it forward
// or ending it. See side.js.

import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { closeOverlay, exec, props, setShared, theme, tr } from "herdr";
import { closeBeside, current, focusBeside, linksOn, openBeside, recent, toUrl } from "./side.js";

const close = () => closeOverlay(props()?.overlay);

export default class SideBrowser extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.url = InputState.new({ value: "", placeholder: tr("A web address, or words to search for") });
    this.url.on("submit", (_e, cx) => this.open(this.url.value(), cx));
    this.url.focus();
    cx.timer.after(250, () => this.url.focus());
    // A copied link is likely the one to open.
    cx.spawn(async (cx) => {
      try {
        const r = await exec("/usr/bin/pbpaste", [], { timeout: 2000 });
        const text = r.code === 0 ? r.stdout.trim() : "";
        if (/^https?:\/\/\S+$/.test(text) && !this.url.value()) {
          this.url.set_value(text);
          cx.notify();
        }
      } catch {}
    });
  }

  open(text, cx) {
    const url = toUrl(text);
    if (!url || this.busy) return;
    this.busy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      const error = await openBeside(url);
      this.busy = false;
      if (error) { this.error = tr(error); cx.notify(); } else close();
    });
  }

  render() {
    const t = theme();
    const id = current();
    const button = (key, text, primary, action) => h_flex().id(key).h(30).px(14).items_center().rounded(8)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
      .hover(s => s.opacity(0.88)).on_click(action).child(text);
    const shorten = u => u.replace(/^https?:\/\//, "").replace(/\/$/, "");
    const recentRow = (u, i) => h_flex().id(`recent-${i}`).h(28).px(8).gap(8).items_center().rounded(6).cursor_pointer()
      .hover(s => s.bg(t.hover)).on_click((_e, cx) => this.open(u, cx))
      .child(svg("mods/workspace-chrome/clock.svg").size(12).flex_none().text_color(t.dim))
      .child(div().flex_1().min_w(0).truncate().text_size(12.3).text_color(t.muted).child(shorten(u)));
    const links = linksOn();
    return v_flex().id("side-browser").track_focus(this.handle).size_full().p(18).gap(10).bg(t.popover).text_color(t.foreground)
      .on_key_down((e, cx) => { if (e.key === "escape") { close(); cx.stop_propagation(); } })
      .child(h_flex().items_center().gap(8)
        .child(svg("mods/side-browser/globe.svg").size(15).text_color(t.muted))
        .child(div().flex_1().text_size(15).font_semibold().child(tr("Open in Chrome beside Herdr")))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .when(Boolean(id), el => el.child(h_flex().gap(8).items_center().p(10).rounded(8).bg(t.raised)
        .child(div().flex_1().text_size(12.3).text_color(t.muted).child(tr("Chrome is open beside Herdr.")))
        .child(button("side-focus", tr("Bring forward"), false, () => { focusBeside(id); close(); }))
        .child(button("side-end", tr("Close it"), false, () => { closeBeside(id); close(); }))))
      .child(Input.new(this.url).h(34).px(10).rounded(8).border_1().border_color(t.input)
        .bg(t.background).text_size(12.8).text_color(t.foreground))
      .when(Boolean(this.error), el => el.child(div().text_size(11.5).line_height("16px").text_color(t.ansi1 ?? t.blocked).child(this.error)))
      .child(v_flex().flex_1().min_h(0).overflow_y_scroll().gap(1)
        .when(recent().length > 0, el => el.child(div().pb(4).text_size(11).text_color(t.dim).child(tr("Recent"))))
        .children(recent().map(recentRow)))
      .child(h_flex().gap(8).items_center()
        .child(h_flex().id("side-links").flex_1().gap(6).items_center().cursor_pointer().text_size(11.5).text_color(t.dim)
          .tooltip(tr("When off, links open in your default browser as before."))
          .on_click((_e, cx) => { setShared("side-browser.links", !links); cx.notify(); })
          .child(div().size(14).flex_none().rounded(4).border_1().border_color(links ? t.solid : t.input).bg(links ? t.solid : t.background)
            .flex().items_center().justify_center()
            .when(links, el => el.child(svg("mods/workspace-chrome/check.svg").size(10).text_color(t.solid_foreground))))
          .child(tr("Terminal links open here too")))
        .child(button("side-cancel", tr("Cancel"), false, close))
        .child(button("side-open", this.busy ? tr("Opening…") : tr("Open page"), true, (_e, cx) => this.open(this.url.value(), cx))));
  }
}
