// Claude Code's plan limits under the agent list: how much of the 5-hour and the weekly
// limit is used, what's left and when each resets. Claude Code gives these only to its
// status line, so ~/.claude/statusline-command.sh keeps the latest reading in
// ~/.cache/claude-usage/usage.json; this reads that file. A window whose reset time has
// passed reads as reset until the next reply brings a fresh number.

import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, window } from "herdr";

const READ = ["-c", 'cat "$HOME/.cache/claude-usage/usage.json"'];
const WINDOWS = [
  { key: "five_hour", label: "5-hour", short: "5h" },
  { key: "seven_day", label: "Weekly", short: "7d" },
];

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const pad = (n) => String(n).padStart(2, "0");

// "in 2h 10m", "in 3d 4h", "in 5m".
function until(sec) {
  const s = Math.max(0, sec - Date.now() / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.ceil((s % 3600) / 60);
  if (d > 0) return `in ${d}d ${h}h`;
  if (h > 0) return `in ${h}h ${m === 60 ? 0 : m}m`;
  return `in ${m}m`;
}

// Today's resets by time only; later ones with their day ("Wed 12/9 17:00").
function clock(sec) {
  const d = new Date(sec * 1000);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === new Date().toDateString()) return time;
  return `${DAYS[d.getDay()]} ${d.getMonth() + 1}/${d.getDate()} ${time}`;
}

function ago(sec) {
  const s = Math.max(0, Date.now() / 1000 - sec);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export class UsageMeter {
  constructor(cx, live) {
    this.reading = null;
    if (!live) return;
    this.load(cx);
    // The file changes on every reply; the countdowns move every minute.
    cx.timer.every(20000, (cx) => { if (window()?.visible) this.load(cx); });
  }

  load(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("/bin/sh", READ, { timeout: 5000 });
        this.reading = r.code === 0 ? JSON.parse(r.stdout) : null;
      } catch { this.reading = null; }
      this.loading = false;
      cx.notify();
    });
  }

  // Each window still in effect: used share, reset time, whether it already reset.
  windows() {
    const limits = this.reading?.rate_limits ?? {};
    const now = Date.now() / 1000;
    return WINDOWS.flatMap((w) => {
      const v = limits[w.key];
      if (!v || typeof v.used_percentage !== "number") return [];
      const reset = typeof v.resets_at === "number" && v.resets_at <= now;
      const used = reset ? 0 : Math.min(100, Math.max(0, v.used_percentage));
      return [{ ...w, used, reset, resetsAt: v.resets_at }];
    });
  }

  // Ink stays in text colors; the bar alone turns amber, then red, and the label says so.
  tone(t, used) {
    if (used >= 90) return { bar: t.ansi1 ?? t.blocked, note: "almost out" };
    if (used >= 70) return { bar: t.ansi3 ?? t.working, note: "running low" };
    return { bar: t.accent, note: null };
  }

  row(t, w) {
    const left = Math.round(100 - w.used);
    const { bar, note } = this.tone(t, w.used);
    const when = w.reset ? "reset · waiting for the next reply"
      : typeof w.resetsAt === "number" ? `resets ${clock(w.resetsAt)} · ${until(w.resetsAt)}` : "";
    return v_flex().gap(4).id(`usage-${w.key}`)
      .tooltip(`${w.label} limit: ${w.used.toFixed(1)}% used, ${left}% left`)
      .child(h_flex().items_center().justify_between().text_size(12)
        .child(div().text_color(t.muted).child(w.label))
        .child(h_flex().gap(6).items_center()
          .when(Boolean(note), el => el.child(div().text_size(11).text_color(t.dim).child(note)))
          .child(div().text_color(t.foreground).child(`${left}% left`))))
      .child(div().h(4).w_full().rounded(2).bg(t.hover)
        .child(div().h_full().rounded(2).bg(bar).w(`${Math.max(w.used > 0 ? 2 : 0, w.used)}%`)))
      .when(Boolean(when), el => el.child(div().text_size(11).text_color(t.dim).truncate().child(when)));
  }

  render(t, narrow) {
    const rows = this.windows();
    if (narrow) {
      // The rail has room for the tighter of the two only.
      if (!rows.length) return null;
      const worst = rows.reduce((a, b) => (b.used > a.used ? b : a));
      return h_flex().id("usage-narrow").h(24).flex_none().justify_center().items_center()
        .text_size(10.5).text_color(t.dim)
        .tooltip(rows.map(w => `${w.label}: ${Math.round(100 - w.used)}% left`).join(" · "))
        .child(`${worst.short} ${Math.round(worst.used)}%`);
    }
    const head = h_flex().items_center().justify_between().text_size(11.5).font_medium().text_color(t.dim)
      .child("Claude usage")
      .when(Boolean(this.reading?.at), el => el.child(div().font_normal().text_size(11).child(ago(this.reading.at))));
    const body = rows.length ? rows.map(w => this.row(t, w))
      : [div().text_size(11.5).line_height("16px").text_color(t.dim)
        .child(this.reading ? "No limit is reported right now."
          : "No reading yet. Run personal/install.sh from the herdr-app fork, then send Claude Code a message.")];
    return v_flex().flex_none().gap(8).mx(8).px(8).pt(10).pb(10).border_t(1).border_color(t.border)
      .child(head).children(body);
  }
}
