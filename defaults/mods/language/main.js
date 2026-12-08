// The language picker: every language with a catalog, each by its flag and its own name.
// Opened from the language button at the right of the tab row; a pick runs `app.language`,
// and every mod and the menus show the new language at once.

import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, run, closeOverlay, props, language, languages, tr } from "herdr";

export const ROW = 32;

export default class LanguageMenu extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  pick(code) {
    closeOverlay(props().overlay);
    if (code !== language()) run("app.language", { code });
  }

  render() {
    const t = theme();
    const current = language();
    const list = languages();
    return v_flex().id("language-menu").track_focus(this.handle).w_full().bg(t.popover).p(5).gap(1).text_size(12.8)
      .on_key_down((e) => {
        const n = /^[1-9]$/.test(e.key) ? list[Number(e.key) - 1] : null;
        if (n) this.pick(n.code);
      })
      .child(div().px(9).pt(4).pb(4).text_size(11).text_color(t.dim).child(tr("Language")))
      .children(list.map((l, i) => {
        const on = l.code === current;
        return h_flex().id(`language-${l.code}`).h(ROW).px(9).gap(10).rounded(7).items_center().flex_none()
          .text_color(t.foreground).when(on, el => el.bg(t.selected)).hover(s => s.bg(t.selected)).cursor_pointer()
          .on_click(() => this.pick(l.code))
          .child(div().w(20).text_size(15).child(l.flag || "🏳️"))
          .child(div().flex_1().min_w(0).truncate().child(l.name))
          .child(div().text_size(11).text_color(t.dim).child(on ? "✓" : i < 9 ? String(i + 1) : ""));
      }));
  }
}
