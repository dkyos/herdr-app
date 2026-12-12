// Claude usage under the agent list, now and over the last 30 days, in one glance:
// - the 5-hour and weekly plan limits: how much is used, when each resets, and when it runs
//   out at the pace since it opened (Claude Code gives these only to its status line, which
//   ~/.claude/herdr-usage-save.sh saves in ~/.cache/claude-usage/);
// - a bar a day of the tokens Claude Code spent, from the session files themselves, so the
//   whole month shows however often the status line ran. Hover a day for its breakdown;
//   click the chart for the claude-sessions Insights.
// Both come from `sessions.py glance` in the claude-sessions mod (about 0.2s, cached).

import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { appHome, exec, panes, run, tr, window } from "herdr";

const WINDOWS = { five_hour: { label: "5-hour", short: "5h" }, seven_day: { label: "Weekly", short: "7d" } };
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

// Today's times by the clock only; later ones with their day ("Wed 17:00").
function clock(sec) {
  const d = new Date(sec * 1000);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === new Date().toDateString()) return time;
  return `${tr(DAYS[d.getDay()])} ${time}`;
}

function ago(sec) {
  const s = Math.max(0, Date.now() / 1000 - sec);
  if (s < 60) return tr("just now");
  if (s < 3600) return tr("{n}m ago", { n: Math.floor(s / 60) });
  if (s < 86400) return tr("{n}h ago", { n: Math.floor(s / 3600) });
  return tr("{n}d ago", { n: Math.floor(s / 86400) });
}

// 1234 -> 1.2K, 38316632 -> 38M, 1.2e9 -> 1.2B.
export function tokens(n) {
  const units = [[1e9, "B"], [1e6, "M"], [1e3, "K"]];
  for (const [size, unit] of units) {
    if (n >= size) {
      const v = n / size;
      return `${v >= 10 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, "")}${unit}`;
    }
  }
  return String(Math.round(n));
}

const total = (d) => d.input + d.output + d.cacheRead + d.cacheWrite;

export class UsageMeter {
  constructor(cx, live) {
    this.limits = null;
    this.daily = [];
    if (!live) return;
    this.load(cx);
    // A reply moves the limits; the countdowns move every minute.
    cx.timer.every(60000, (cx) => { if (window()?.visible) this.load(cx); });
  }

  load(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("/usr/bin/python3", ["-I", `${appHome()}/mods/claude-sessions/sessions.py`, "glance"], { timeout: 20000 });
        const data = r.code === 0 ? JSON.parse(r.stdout) : null;
        if (data) {
          this.limits = data.limits ?? null;
          this.daily = Array.isArray(data.daily) ? data.daily : [];
          this.error = null;
        } else this.error = tr("Couldn't read the sessions: is the claude-sessions mod installed?");
      } catch { this.error = tr("Couldn't read the sessions: is the claude-sessions mod installed?"); }
      this.loading = false;
      cx.notify();
    });
  }

  // Ink stays in text colors; the bar alone turns amber, then red, and a word says so.
  tone(t, used) {
    if (used >= 90) return { bar: t.ansi1 ?? t.blocked, note: tr("almost out") };
    if (used >= 70) return { bar: t.ansi3 ?? t.working, note: tr("running low") };
    return { bar: t.accent, note: null };
  }

  // One limit: "5-hour  9% used", a bar, then when it resets and, if the pace says it will
  // run out before that, when.
  limit(t, w) {
    const kind = WINDOWS[w.key];
    if (!kind) return null;
    const used = Math.min(100, Math.max(0, w.used ?? 0));
    const { bar, note } = this.tone(t, used);
    const label = tr(kind.label);
    const out = w.runsOutRecent ?? w.runsOut;
    const when = w.reset ? tr("reset · waiting for the next reply")
      : tr("resets {time} · {left}", { time: clock(w.resetsAt), left: until(w.resetsAt) });
    const pace = !w.reset && typeof w.pacePerHour === "number"
      ? tr("{n}%/h since it opened", { n: w.pacePerHour < 10 ? w.pacePerHour.toFixed(1) : Math.round(w.pacePerHour) }) : null;
    return v_flex().id(`usage-${w.key}`).gap(3)
      .tooltip([tr("{label} limit: {used}% used, {left}% left", { label, used: used.toFixed(0), left: Math.round(100 - used) }), pace].filter(Boolean).join("\n"))
      .child(h_flex().items_center().justify_between().text_size(12)
        .child(div().text_color(t.muted).child(label))
        .child(h_flex().gap(6).items_center()
          .when(Boolean(note), el => el.child(div().text_size(11).text_color(t.dim).child(note)))
          .child(div().text_color(t.foreground).font_medium().child(tr("{n}% used", { n: Math.round(used) })))))
      .child(div().h(5).w_full().rounded(3).bg(t.hover)
        .child(div().h_full().rounded(3).bg(bar).w(`${Math.max(used > 0 ? 2 : 0, used)}%`)))
      .child(div().text_size(11).text_color(t.dim).truncate().child(when))
      .when(Boolean(out), el => el.child(div().text_size(11).text_color(t.ansi3 ?? t.working).truncate()
        .child(tr("at this pace, runs out {time}", { time: clock(out) }))));
  }

  openInsights() {
    const open = panes().find(p => p.mod === "claude-sessions");
    if (open) run("tab.select", { id: open.tab });
    else run("tab.new", { name: "Claude sessions", mod: "claude-sessions", props: { view: "insights" } });
  }

  // A bar a day, oldest left, today right and in the accent color.
  month(t) {
    const days = this.daily;
    if (!days.length) return null;
    const sums = days.map(total);
    const top = Math.max(...sums, 1);
    const today = sums[sums.length - 1];
    const month = sums.reduce((a, b) => a + b, 0);
    const active = sums.filter(n => n > 0).length;
    const height = 34;
    const plot = h_flex().id("usage-month").h(height).w_full().items_end().gap(1).cursor_pointer()
      .on_click(() => this.openInsights())
      .children(days.map((d, i) => {
        const n = sums[i];
        const date = new Date(`${d.date}T12:00:00`);
        const tip = n ? tr("{day}: {total} tokens\noutput {output} · cache read {read}\ncache write {write} · input {input}\n{prompts} prompts · {replies} replies", {
          day: `${date.getMonth() + 1}/${date.getDate()} ${tr(DAYS[date.getDay()])}`, total: tokens(n), output: tokens(d.output),
          read: tokens(d.cacheRead), write: tokens(d.cacheWrite), input: tokens(d.input), prompts: d.prompts, replies: d.replies,
        }) : tr("{day}: no Claude Code use", { day: `${date.getMonth() + 1}/${date.getDate()} ${tr(DAYS[date.getDay()])}` });
        const last = i === days.length - 1;
        return v_flex().id(`usage-day-${i}`).flex_1().min_w(0).h_full().justify_end().tooltip(tip)
          .child(div().w_full().rounded(1)
            .bg(last ? t.accent : t.muted).opacity(last ? 1 : 0.55)
            .h(n > 0 ? Math.max(2, Math.round(n / top * height)) : 1)
            .when(n === 0, el => el.bg(t.hover).opacity(1)));
      }));
    const first = new Date(`${days[0].date}T12:00:00`);
    return v_flex().gap(4)
      .child(h_flex().items_center().justify_between().text_size(12)
        .child(div().text_color(t.muted).child(tr("Tokens, last 30 days")))
        .child(div().text_color(t.foreground).font_medium().child(tokens(month))))
      .child(plot)
      .child(h_flex().justify_between().text_size(10.5).text_color(t.dim)
        .child(`${first.getMonth() + 1}/${first.getDate()}`)
        .child(tr("today {n}", { n: tokens(today) })))
      .child(div().text_size(11).text_color(t.dim).truncate()
        .child(tr("{n} active days · {avg} a day on those", { n: active, avg: tokens(active ? month / active : 0) })));
  }

  render(t, narrow) {
    const windows = (this.limits?.windows ?? []).filter(w => WINDOWS[w.key]);
    if (narrow) {
      // The rail has room for the tighter of the two only.
      if (!windows.length) return null;
      const worst = windows.reduce((a, b) => ((b.used ?? 0) > (a.used ?? 0) ? b : a));
      return h_flex().id("usage-narrow").h(24).flex_none().justify_center().items_center()
        .text_size(10.5).text_color(t.dim)
        .tooltip(windows.map(w => tr("{label}: {n}% used", { label: tr(WINDOWS[w.key].label), n: Math.round(w.used ?? 0) })).join(" · "))
        .child(`${WINDOWS[worst.key].short} ${Math.round(worst.used ?? 0)}%`);
    }
    const at = this.limits?.reading;
    const head = h_flex().items_center().justify_between().text_size(11.5).font_medium().text_color(t.dim)
      .child(tr("Claude usage"))
      .when(typeof at === "number", el => el.child(div().font_normal().text_size(11)
        .tooltip(tr("When the plan limits were last read (the status line of a Claude Code reply)")).child(ago(at))));
    const limits = windows.length ? windows.map(w => this.limit(t, w)).filter(Boolean)
      : [div().text_size(11.5).line_height("16px").text_color(t.dim)
        .child(this.limits?.reading ? tr("No limit is reported right now.")
          : tr("No reading yet. Run personal/install.sh from the herdr-app fork, then send Claude Code a message."))];
    const month = this.month(t);
    return v_flex().flex_none().gap(9).mx(8).px(8).pt(10).pb(10).border_t(1).border_color(t.border)
      .child(head).children(limits)
      .when(Boolean(month), el => el.child(div().h(1).bg(t.border).opacity(0.6)).child(month))
      .when(Boolean(this.error), el => el.child(div().text_size(11).text_color(t.dim).child(this.error)));
  }
}
