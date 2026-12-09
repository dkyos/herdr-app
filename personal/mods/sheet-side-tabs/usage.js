// Claude Code's plan limits under the agent list: how much of the 5-hour and the weekly
// limit is used, what's left and when each resets. Claude Code gives these only to its
// status line, so ~/.claude/statusline-command.sh keeps the latest reading in
// ~/.cache/claude-usage/usage.json; this reads that file. A window whose reset time has
// passed reads as reset until the next reply brings a fresh number. Each window also gets a
// small chart of how its use changed over the recent past (across resets), from the readings ~/.claude/herdr-usage-history.sh keeps
// in ~/.cache/claude-usage/history.jsonl.

import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, window, tr } from "herdr";

const READ = ["-c", 'd="$HOME/.cache/claude-usage"; cat "$d/usage.json" || exit 1; echo; echo "--history--"; tail -n 4000 "$d/history.jsonl" 2>/dev/null; true'];
// back: how far the chart looks back, in slots columns (40 minutes and 12 hours each), and
// how its left end reads; field/resetField: the names in a history line.
const WINDOWS = [
  { key: "five_hour", label: "5-hour", short: "5h", back: 24 * 3600, slots: 36, since: ["{n}h ago", 24], field: "h5", resetField: "h5r" },
  { key: "seven_day", label: "Weekly", short: "7d", back: 14 * 86400, slots: 28, since: ["{n}d ago", 14], field: "d7", resetField: "d7r" },
];

// English day names are catalog keys; clock() translates them.
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const pad = (n) => String(n).padStart(2, "0");

// "in 2h 10m", "in 3d 4h", "in 5m".
function until(sec) {
  const s = Math.max(0, sec - Date.now() / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.ceil((s % 3600) / 60);
  if (d > 0) return tr("in {d}d {h}h", { d, h });
  if (h > 0) return tr("in {h}h {m}m", { h, m: m === 60 ? 0 : m });
  return tr("in {m}m", { m });
}

// Today's resets by time only; later ones with their day ("Wed 12/9 17:00").
function clock(sec) {
  const d = new Date(sec * 1000);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === new Date().toDateString()) return time;
  return `${tr(DAYS[d.getDay()])} ${d.getMonth() + 1}/${d.getDate()} ${time}`;
}

function ago(sec) {
  const s = Math.max(0, Date.now() / 1000 - sec);
  if (s < 60) return tr("just now");
  if (s < 3600) return tr("{n}m ago", { n: Math.floor(s / 60) });
  if (s < 86400) return tr("{n}h ago", { n: Math.floor(s / 3600) });
  return tr("{n}d ago", { n: Math.floor(s / 86400) });
}

export class UsageMeter {
  constructor(cx, live) {
    this.reading = null;
    this.history = [];
    this.points = {};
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
        const [now, past = ""] = r.code === 0 ? r.stdout.split("\n--history--\n") : [];
        this.reading = now ? JSON.parse(now) : null;
        this.history = past.split("\n").flatMap((line) => {
          try { const h = JSON.parse(line); return typeof h?.at === "number" ? [h] : []; } catch { return []; }
        });
      } catch { this.reading = null; this.history = []; }
      this.points = Object.fromEntries(WINDOWS.map(w => [w.key, this.trend(w)]));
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

  // The readings of one window kind, oldest first, from the history and the latest reading;
  // made once per load, not per render. Use inside a window only grows: a lower number for
  // the same window is an idle session's old one (older history has them), so each point is
  // its window's peak so far.
  trend(w) {
    const since = Date.now() / 1000 - w.back - 8 * 86400;
    const points = this.history
      .filter(h => typeof h[w.field] === "number" && h.at >= since)
      .map(h => ({ at: h.at, used: h[w.field], resets: h[w.resetField] }));
    const v = this.reading?.rate_limits?.[w.key];
    if (typeof this.reading?.at === "number" && typeof v?.used_percentage === "number")
      points.push({ at: this.reading.at, used: v.used_percentage, resets: v.resets_at });
    points.sort((a, b) => a.at - b.at);
    const peak = new Map();
    for (const p of points) {
      if (typeof p.resets !== "number") continue;
      const key = Math.round(p.resets / 600);
      p.used = Math.max(p.used, peak.get(key) ?? 0);
      peak.set(key, p.used);
    }
    return points;
  }

  // Use per slot over the last w.back seconds: the highest reading in the slot, else the last
  // one before it carried forward (0 once its window has reset). null: nothing recorded yet.
  slots(w) {
    const now = Date.now() / 1000, step = w.back / w.slots, start = now - w.back;
    const points = this.points[w.key] ?? [];
    let last = null, i = 0;
    return Array.from({ length: w.slots }, (_, n) => {
      const from = start + n * step, to = from + step;
      let top = null;
      while (i < points.length && points[i].at < to) {
        last = points[i++];
        if (last.at >= from) top = Math.max(top ?? 0, last.used);
      }
      if (top === null && last) top = typeof last.resets === "number" && last.resets <= from ? 0 : last.used;
      return { from, used: top === null ? null : Math.min(100, Math.max(0, top)) };
    });
  }

  // Columns from w.back ago (left) to now (right), with the two ends named under them.
  chart(t, w, color) {
    const slots = this.slots(w);
    if (!slots.some(s => s.used !== null)) return null;
    const height = 22;
    const plot = h_flex().id(`usage-chart-${w.key}`).h(height).w_full().items_end().gap(1)
      .children(slots.map((s, n) => {
        const col = v_flex().id(`usage-${w.key}-${n}`).flex_1().min_w(0).h_full().justify_end().rounded(1).bg(t.hover);
        if (s.used === null) return col.opacity(0.45).tooltip(tr("{time}: no reading", { time: clock(s.from) }));
        return col.tooltip(tr("{time}: {n}% used", { time: clock(s.from), n: Math.round(s.used) }))
          .child(div().w_full().rounded(1).bg(color).h(s.used > 0 ? Math.max(1, Math.round(s.used / 100 * height)) : 0));
      }));
    return v_flex().gap(2).child(plot)
      .child(h_flex().justify_between().text_size(10).text_color(t.dim)
        .child(tr(w.since[0], { n: w.since[1] })).child(tr("now")));
  }

  // Ink stays in text colors; the bar alone turns amber, then red, and the label says so.
  tone(t, used) {
    if (used >= 90) return { bar: t.ansi1 ?? t.blocked, note: tr("almost out") };
    if (used >= 70) return { bar: t.ansi3 ?? t.working, note: tr("running low") };
    return { bar: t.accent, note: null };
  }

  row(t, w) {
    const left = Math.round(100 - w.used);
    const { bar, note } = this.tone(t, w.used);
    const label = tr(w.label);
    const when = w.reset ? tr("reset · waiting for the next reply")
      : typeof w.resetsAt === "number" ? tr("resets {time} · {left}", { time: clock(w.resetsAt), left: until(w.resetsAt) }) : "";
    const chart = this.chart(t, w, bar);
    return v_flex().gap(4).id(`usage-${w.key}`)
      .tooltip(tr("{label} limit: {used}% used, {left}% left", { label, used: w.used.toFixed(1), left }))
      .child(h_flex().items_center().justify_between().text_size(12)
        .child(div().text_color(t.muted).child(label))
        .child(h_flex().gap(6).items_center()
          .when(Boolean(note), el => el.child(div().text_size(11).text_color(t.dim).child(note)))
          .child(div().text_color(t.foreground).child(tr("{n}% left", { n: left })))))
      .child(div().h(4).w_full().rounded(2).bg(t.hover)
        .child(div().h_full().rounded(2).bg(bar).w(`${Math.max(w.used > 0 ? 2 : 0, w.used)}%`)))
      .when(Boolean(chart), el => el.child(chart))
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
        .tooltip(rows.map(w => tr("{label}: {n}% left", { label: tr(w.label), n: Math.round(100 - w.used) })).join(" · "))
        .child(`${worst.short} ${Math.round(worst.used)}%`);
    }
    const head = h_flex().items_center().justify_between().text_size(11.5).font_medium().text_color(t.dim)
      .child(tr("Claude usage"))
      .when(Boolean(this.reading?.at), el => el.child(div().font_normal().text_size(11).child(ago(this.reading.at))));
    const body = rows.length ? rows.map(w => this.row(t, w))
      : [div().text_size(11.5).line_height("16px").text_color(t.dim)
        .child(this.reading ? tr("No limit is reported right now.")
          : tr("No reading yet. Run personal/install.sh from the herdr-app fork, then send Claude Code a message."))];
    return v_flex().flex_none().gap(8).mx(8).px(8).pt(10).pb(10).border_t(1).border_color(t.border)
      .child(head).children(body);
  }
}
