// The Insights view: activity across Claude Code sessions over a range of days. Every chart
// is one series in one hue (the theme accent); magnitude is bar length or cell strength.
// Tokens and prompts differ by orders of magnitude, so they get separate charts.
// Names and labels below stay English (they are keys); tr() translates them where shown.

import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { tr } from "herdr";

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const WEEKDAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
export const RANGES = [[7, "7 days"], [30, "30 days"], [90, "90 days"], [0, "All"]];

export function compact(n) {
  if (n == null) return "—";
  const a = Math.abs(n);
  if (a >= 1e9) return `${(n / 1e9).toFixed(a >= 1e10 ? 0 : 1)}B`;
  if (a >= 1e6) return `${(n / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e3) return `${(n / 1e3).toFixed(a >= 1e4 ? 0 : 1)}K`;
  return String(Math.round(n));
}
const full = (n) => (n ?? 0).toLocaleString("en-US");
const pct = (x) => (x == null ? "—" : `${Math.round(x * 100)}%`);
const md = (date) => date.slice(5).replace("-", "/");
const hour = (h) => `${String(h).padStart(2, "0")}:00`;
const prompts = (n, fmt = String) => (n === 1 ? tr("1 prompt") : tr("{n} prompts", { n: fmt(n) }));
const weekday = (wd) => tr(WEEKDAYS[wd]);
const weekdayName = (wd) => tr(WEEKDAY_NAMES[wd]);

function card(t, title, body, note) {
  return v_flex().flex_none().gap(10).p(14).rounded(10).bg(t.background).border_1().border_color(t.border)
    .child(h_flex().items_center().gap(8)
      .child(div().flex_1().text_size(13).font_semibold().text_color(t.foreground).child(title))
      .when(Boolean(note), (el) => el.child(div().text_size(11).text_color(t.dim).child(note))))
    .child(body);
}

// The change from the span before as "▲ 12%" (or "new" when there was nothing before).
function change(now, before) {
  if (before == null || now == null) return null;
  if (!before) return now ? tr("new") : null;
  const d = (now - before) / before;
  if (Math.abs(d) < 0.005) return "± 0%";
  return `${d > 0 ? "▲" : "▼"} ${Math.round(Math.abs(d) * 100)}%`;
}

function tile(t, label, value, sub, delta, prevDays) {
  return v_flex().flex_1().min_w(130).gap(3).p(12).rounded(10).bg(t.background).border_1().border_color(t.border)
    .child(div().text_size(11).text_color(t.dim).child(label))
    .child(h_flex().gap(8).items_end()
      .child(div().text_size(22).font_semibold().text_color(t.foreground).child(value))
      .when(Boolean(delta), (el) => el.child(div().id(`delta-${label}`).pb(4).text_size(11).text_color(t.muted)
        .tooltip(tr("Compared with the {n} days before", { n: String(prevDays) })).child(delta))))
    .child(div().text_size(11).text_color(t.muted).truncate().child(sub ?? ""));
}

const clock = (sec) => {
  const d = new Date(sec * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

// Each plan limit: used share, the pace since the window opened (and over the last day once
// the status line has recorded some history), and whether that pace runs it out before reset.
function limitRow(t, w) {
  const label = w.key === "five_hour" ? tr("5-hour") : tr("Weekly");
  if (w.reset) {
    return v_flex().gap(4).child(h_flex().text_size(12.5).child(div().flex_1().text_color(t.muted).child(label))
      .child(div().text_color(t.dim).child(tr("reset · waiting for the next reply"))));
  }
  const atReset = Math.min(100, w.used + (w.pacePerHour ?? 0) * Math.max(0, (w.resetsAt - Date.now() / 1000) / 3600));
  const verdict = w.runsOut
    ? tr("At this pace it runs out around {time}, before it resets at {reset}.", { time: clock(w.runsOut), reset: clock(w.resetsAt) })
    : tr("At this pace it reaches about {n}% by its reset at {reset}.", { n: String(Math.round(atReset)), reset: clock(w.resetsAt) });
  const recent = w.recentPerHour == null ? null : w.runsOutRecent
    ? tr("Over the last day: {n}% an hour, out around {time}.", { n: w.recentPerHour.toFixed(1), time: clock(w.runsOutRecent) })
    : tr("Over the last day: {n}% an hour.", { n: w.recentPerHour.toFixed(1) });
  const fill = w.used >= 90 || w.runsOut ? (t.ansi1 ?? t.blocked) : w.used >= 70 ? (t.ansi3 ?? t.working) : t.accent;
  return v_flex().gap(5)
    .child(h_flex().gap(8).items_center().text_size(12.5)
      .child(div().w(70).flex_none().text_color(t.muted).child(label))
      .child(div().flex_1().h(6).rounded(3).bg(t.raised).child(div().h_full().rounded(3).bg(fill).w(`${Math.max(1, w.used)}%`)))
      .child(div().w(92).flex_none().text_right().text_color(t.foreground).child(tr("{n}% used", { n: String(Math.round(w.used)) }))))
    .child(div().pl(78).text_size(12).text_color(t.foreground).child(verdict))
    .child(div().pl(78).text_size(11).text_color(t.dim)
      .child([tr("{n}% an hour since it opened", { n: (w.pacePerHour ?? 0).toFixed(1) }), recent].filter(Boolean).join(" · ")));
}

function limits(t, u) {
  if (!u?.windows?.length) {
    return div().text_size(12).text_color(t.dim)
      .child(tr("No reading yet: the status line saves one after Claude Code's next reply (see personal/README.md)."));
  }
  const peaks = u.fiveHourPeaks ?? [];
  return v_flex().gap(12)
    .children(u.windows.map((w) => limitRow(t, w)))
    .when(peaks.length > 1, (el) => el.child(v_flex().gap(6)
      .child(div().text_size(11.5).text_color(t.muted).child(tr("Highest use in each 5-hour window")))
      .child(bars(t, "peaks", peaks, (r) => r.peak, (r) => tr("Window ending {time}: {n}% at most", { time: clock(r.resetsAt), n: String(Math.round(r.peak)) }),
        (r) => clock(r.resetsAt).slice(0, 5), 70))))
    .when(!u.recorded, (el) => el.child(div().text_size(11).text_color(t.dim)
      .child(tr("The trend fills in as the status line records readings."))));
}

// What the sessions in range produced and how they went; unfinished ones open in Sessions.
function work(self, t, w) {
  const stat = (id, label, value, sub, onClick) => v_flex().id(`work-${id}`).flex_1().min_w(110).gap(2).p(10).rounded(8).bg(t.raised)
    .when(Boolean(onClick), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(onClick))
    .child(div().text_size(11).text_color(t.dim).child(label))
    .child(div().text_size(18).font_semibold().text_color(t.foreground).child(value))
    .child(div().text_size(11).text_color(t.muted).truncate().child(sub ?? ""));
  const unfinished = ["unanswered", "interrupted", "error", "working"].reduce((a, k) => a + (w.endings?.[k] ?? 0), 0);
  return h_flex().gap(8).flex_wrap()
    .child(stat("files", tr("Files edited"), full(w.filesEdited)))
    .child(stat("commits", tr("Commits"), full(w.commits)))
    .child(stat("errors", tr("Tool errors"), full(w.errors), tr("in {n} sessions", { n: String(w.sessionsWithErrors) })))
    .child(stat("interrupts", tr("Interrupted"), full(w.interrupts), tr("turns you stopped")))
    .child(stat("compacts", tr("Compactions"), full(w.compacts), tr("context summarized")))
    .child(stat("unfinished", tr("To pick up"), full(unfinished), tr("closed mid-task · open list"), (_e, cx) => self.showUnfinished(cx)));
}

// Vertical bars anchored to the baseline. Each column is the hover target. `label(r)` names a
// bar on the axis: every bar when there are few, else the first, middle and last.
function bars(t, id, rows, value, tip, label = (r) => md(r.date), height = 120) {
  const max = Math.max(1, ...rows.map(value));
  const many = rows.length > 45;
  const few = rows.length <= 24;
  return v_flex().gap(4)
    .child(h_flex().gap(6).items_start()
      .child(v_flex().w(40).flex_none().h(height).justify_between().text_size(10).text_color(t.dim).items_end()
        .child(compact(max)).child(compact(max / 2)).child("0"))
      .child(h_flex().id(`${id}-plot`).flex_1().min_w(0).h(height).items_end().gap(many ? 1 : 2)
        .border_b_1().border_color(t.border)
        .children(rows.map((r, i) => {
          const v = value(r);
          const h = v > 0 ? Math.max(2, (v / max) * height) : 0;
          return v_flex().id(`${id}-${i}`).flex_1().min_w(1).max_w(72).h_full().justify_end().tooltip(tip(r))
            .hover((s) => s.bg(t.hover))
            .child(div().h(h).rounded_t(many ? 1 : 3).bg(t.accent));
        }))))
    .child(few
      ? h_flex().pl(46).gap(2).text_size(10).text_color(t.dim)
        .children(rows.map((r) => div().flex_1().min_w(0).max_w(72).text_center().truncate().child(label(r))))
      : h_flex().pl(46).justify_between().text_size(10).text_color(t.dim)
        .child(rows.length ? label(rows[0]) : "")
        .when(rows.length > 2, (el) => el.child(label(rows[Math.floor(rows.length / 2)])))
        .child(rows.length > 1 ? label(rows[rows.length - 1]) : ""));
}

export const GRAINS = [["daily", "Daily"], ["hourly", "By hour"], ["weekday", "By weekday"], ["weekly", "Weekly"], ["monthly", "Monthly"]];

// Prompt calls at one grain: the bars, and a line with the peak and the average.
function promptCalls(self, t, s) {
  const grain = self.grain ?? "daily";
  const plural = (n) => prompts(n, full);
  let rows, label, tip, unit;
  if (grain === "hourly") {
    rows = s.hourly.map((n, h) => ({ prompts: n, h }));
    label = (r) => (r.h % 3 === 0 ? String(r.h) : "");
    tip = (r) => `${hour(r.h)}–${hour((r.h + 1) % 24)}\n${plural(r.prompts)}`;
    unit = "hour";
  } else if (grain === "weekday") {
    rows = s.weekdays.map((n, wd) => ({ prompts: n, wd }));
    label = (r) => weekday(r.wd);
    tip = (r) => `${weekdayName(r.wd)}\n${plural(r.prompts)}`;
    unit = "weekday";
  } else if (grain === "weekly" || grain === "monthly") {
    rows = grain === "weekly" ? s.weekly : s.monthly;
    label = (r) => (grain === "weekly" ? md(r.key) : r.key);
    tip = (r) => `${grain === "weekly" ? tr("Week of {date}", { date: r.key }) : r.key}${r.days < (grain === "weekly" ? 7 : 28) ? ` ${tr("({n} days in range)", { n: r.days })}` : ""}\n`
      + `${plural(r.prompts)} · ${tr("{n} replies", { n: full(r.replies) })} · ${tr("{n} tool calls", { n: full(r.tools) })}\n`
      + tr("Active {n} of {days} days", { n: r.active, days: r.days });
    unit = grain === "weekly" ? "week" : "month";
  } else {
    rows = s.daily;
    label = (r) => md(r.date);
    tip = (r) => `${r.date} (${weekdayName((new Date(r.date + "T00:00:00").getDay() + 6) % 7)})\n${plural(r.prompts)} · ${tr("{n} replies", { n: full(r.replies) })} · ${tr("{n} tool calls", { n: full(r.tools) })}`;
    unit = "day";
  }
  const total = rows.reduce((a, r) => a + r.prompts, 0);
  const peak = rows.reduce((a, r) => (r.prompts > (a?.prompts ?? -1) ? r : a), null);
  const peakName = !peak ? "—" : grain === "hourly" ? hour(peak.h) : grain === "weekday" ? weekdayName(peak.wd)
    : grain === "daily" ? peak.date : grain === "weekly" ? tr("week of {date}", { date: peak.key }) : peak.key;
  const average = rows.length ? (total / rows.length).toFixed(1) : "0";
  const averageLine = {
    hour: () => tr("Average {n} per hour", { n: average }),
    weekday: () => tr("Average {n} per weekday", { n: average }),
    week: () => tr("Average {n} per week", { n: average }),
    month: () => tr("Average {n} per month", { n: average }),
    day: () => tr("Average {n} per day", { n: average }),
  }[unit];
  const chip = (g, l) => h_flex().id(`grain-${g}`).h(22).px(9).items_center().rounded(11).text_size(11)
    .cursor_pointer().bg(grain === g ? t.selected : t.raised).text_color(grain === g ? t.foreground : t.muted)
    .hover((st) => st.text_color(t.foreground)).on_click((_e, cx) => self.setGrain(g, cx)).child(tr(l));
  return v_flex().gap(10)
    .child(h_flex().gap(6).flex_wrap().children(GRAINS.map(([g, l]) => chip(g, l))))
    .child(h_flex().gap(16).text_size(12).text_color(t.muted)
      .child(div().child(tr("Total {prompts}", { prompts: plural(total) })))
      .child(div().child(peak ? tr("Peak {name} ({n})", { name: peakName, n: full(peak.prompts) }) : tr("Peak {name}", { name: peakName })))
      .child(div().child(averageLine())))
    .child(bars(t, `calls-${grain}`, rows, (r) => r.prompts, tip, label));
}

// Weekday x hour: cell strength is how many prompts started then.
function heatmap(t, heat) {
  const max = Math.max(1, ...heat.flat());
  const cell = (wd, h) => {
    const v = heat[wd][h];
    const step = v ? Math.ceil((v / max) * 5) : 0; // 0..5
    return div().id(`heat-${wd}-${h}`).flex_1().h(16).rounded(3)
      .bg(step ? t.accent : t.raised).opacity(step ? [0, 0.28, 0.44, 0.6, 0.8, 1][step] : 1)
      .tooltip(`${weekday(wd)} ${hour(h)}–${hour((h + 1) % 24)} · ${prompts(v)}`);
  };
  return v_flex().gap(3)
    .child(h_flex().pl(36).gap(3).text_size(10).text_color(t.dim)
      .children(Array.from({ length: 24 }, (_, h) => div().flex_1().child(h % 6 === 0 ? String(h) : ""))))
    .children(WEEKDAYS.map((name, wd) => h_flex().gap(3).items_center()
      .child(div().w(33).flex_none().text_size(10).text_color(t.dim).child(tr(name)))
      .children(Array.from({ length: 24 }, (_, h) => cell(wd, h)))))
    .child(h_flex().pl(36).pt(4).gap(4).items_center().text_size(10).text_color(t.dim)
      .child(tr("Fewer"))
      .children([0, 0.28, 0.6, 1].map((o, i) => div().size(10).rounded(2).bg(i ? t.accent : t.raised).opacity(i ? o : 1)))
      .child(tr("More")));
}

// Horizontal bars: a ranked list, each with its own value label in text ink.
function ranked(t, id, items, label, value, text, onClick) {
  const max = Math.max(1, ...items.map(value));
  if (!items.length) return div().text_size(12).text_color(t.dim).child(tr("Nothing in this range."));
  return v_flex().gap(7).children(items.map((it, i) => v_flex().id(`${id}-${i}`).gap(3)
    .when(Boolean(onClick), (el) => el.cursor_pointer().rounded(5).hover((s) => s.bg(t.hover)).on_click((_e, cx) => onClick(it, cx)))
    .child(h_flex().gap(8).text_size(12)
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(label(it)))
      .child(div().flex_none().text_color(t.foreground).child(text(it))))
    .child(div().h(6).w_full().rounded(3).bg(t.raised)
      .child(div().h_full().rounded(3).bg(t.accent).w(`${Math.max(1, (value(it) / max) * 100)}%`)))));
}

function takeaways(t, s, u) {
  const i = s.insights, tot = s.totals, p = s.previous;
  const lines = [];
  for (const w of u?.windows ?? []) {
    if (w.runsOut) lines.push(tr("{window} limit: at this pace it runs out around {time}, before its reset.",
      { window: w.key === "five_hour" ? tr("5-hour") : tr("Weekly"), time: clock(w.runsOut) }));
  }
  if (p && p.prompts) {
    const d = (tot.prompts - p.prompts) / p.prompts;
    lines.push(Math.abs(d) < 0.05
      ? tr("About as many prompts as the {n} days before ({prev}).", { n: String(s.days), prev: full(p.prompts) })
      : d > 0 ? tr("{pct} more prompts than the {n} days before ({prev} then).", { pct: `${Math.round(d * 100)}%`, n: String(s.days), prev: full(p.prompts) })
      : tr("{pct} fewer prompts than the {n} days before ({prev} then).", { pct: `${Math.round(-d * 100)}%`, n: String(s.days), prev: full(p.prompts) }));
  }
  if (s.work?.errors && tot.tools) lines.push(tr("{rate} of tool calls failed ({n} errors in {sessions} sessions).",
    { rate: `${((s.work.errors / tot.tools) * 100).toFixed(1)}%`, n: full(s.work.errors), sessions: String(s.work.sessionsWithErrors) }));
  if (i.busiestDay) lines.push(tr("Busiest day: {date} with {prompts} prompts and {tools} tool calls.",
    { date: String(i.busiestDay.date), prompts: String(i.busiestDay.prompts), tools: full(i.busiestDay.tools) }));
  if (i.peakHour != null) lines.push(i.peakWeekday != null
    ? tr("You prompt most around {hour}, and most on {weekday}s.", { hour: hour(i.peakHour), weekday: weekdayName(i.peakWeekday) })
    : tr("You prompt most around {hour}.", { hour: hour(i.peakHour) }));
  if (tot.activeDays) lines.push(tr("Active on {days} days: {perDay} prompts a day, {perSession} per session.",
    { days: String(tot.activeDays), perDay: String(i.promptsPerActiveDay), perSession: String(i.promptsPerSession) }));
  if (i.longestStreak) lines.push(i.streak === 1
    ? tr("Streak: 1 day now, longest {longest}.", { longest: String(i.longestStreak) })
    : tr("Streak: {n} days now, longest {longest}.", { n: String(i.streak), longest: String(i.longestStreak) }));
  if (i.cacheHitRate != null) lines.push(tr("{rate} of input came from the prompt cache; {n} tokens were new.",
    { rate: pct(i.cacheHitRate), n: compact(tot.input + tot.cacheWrite) }));
  if (tot.replies) lines.push(tr("Each reply averages {n} output tokens; {calls} tool calls per prompt.",
    { n: full(i.outputPerReply), calls: String(Math.round(tot.tools / Math.max(1, tot.prompts))) }));
  if (i.avgPromptChars) lines.push(tr("Your prompts average {n} characters.", { n: full(i.avgPromptChars) }));
  return v_flex().gap(6).children(lines.map((l, n) => h_flex().gap(8).items_start().text_size(12.5)
    .child(div().flex_none().text_color(t.accent).child("•"))
    .child(div().id(`insight-${n}`).flex_1().text_color(t.foreground).child(l))));
}

export function insightsView(self, t) {
  const s = self.stats;
  const chip = (days, label) => h_flex().id(`range-${days}`).h(24).px(10).items_center().rounded(12).text_size(11.5)
    .cursor_pointer().bg(self.range === days ? t.selected : t.raised)
    .text_color(self.range === days ? t.foreground : t.muted).hover((st) => st.text_color(t.foreground))
    .on_click((_e, cx) => self.setRange(days, cx)).child(tr(label));
  const head = h_flex().flex_none().px(16).py(10).gap(6).items_center().border_b_1().border_color(t.border)
    .children(RANGES.map(([d, l]) => chip(d, l)))
    .child(div().flex_1())
    .when(Boolean(s), (el) => el.child(div().text_size(11).text_color(t.dim).child(`${s.since ?? ""} – ${s.until}`)));
  if (self.statsError) return v_flex().size_full().child(head).child(div().p(16).text_size(12).text_color(t.blocked).child(self.statsError));
  if (!s) return v_flex().size_full().child(head).child(div().p(16).text_size(12).text_color(t.dim).child(tr("Reading sessions…")));
  const tot = s.totals, i = s.insights, p = s.previous;
  const vs = (now, key) => (p ? change(now, p[key]) : null);
  const tokTip = (r) => `${r.date}\n${tr("Output {n}", { n: full(r.output) })}\n${tr("Input {input} · cache read {read} · cache write {write}", { input: full(r.input), read: full(r.cacheRead), write: full(r.cacheWrite) })}`;
  return v_flex().size_full().min_h(0)
    .child(head)
    .child(v_flex().id("insights-body").flex_1().min_h(0).p(16).gap(14).overflow_y_scrollbar()
      .child(h_flex().gap(10).flex_wrap()
        .child(tile(t, tr("Sessions"), full(tot.sessions), tr("{n} prompts each", { n: String(i.promptsPerSession) }), vs(tot.sessions, "sessions"), s.days))
        .child(tile(t, tr("Prompts"), full(tot.prompts), tr("{n} replies", { n: full(tot.replies) }), vs(tot.prompts, "prompts"), s.days))
        .child(tile(t, tr("Active days"), full(tot.activeDays), tr("streak {n} · longest {longest}", { n: String(i.streak), longest: String(i.longestStreak) }), vs(tot.activeDays, "activeDays"), s.days))
        .child(tile(t, tr("Active time"), tr("{n}h", { n: String(tot.activeHours) }), tr("breaks over 30m excluded")))
        .child(tile(t, tr("Tool calls"), compact(tot.tools), tr("{n} per prompt", { n: (tot.tools / Math.max(1, tot.prompts)).toFixed(1) }), vs(tot.tools, "tools"), s.days))
        .child(tile(t, tr("Output tokens"), compact(tot.output), tr("{n} per reply", { n: full(i.outputPerReply) }), vs(tot.output, "output"), s.days))
        .child(tile(t, tr("All tokens"), compact(tot.tokens), tr("input, output and cache"), vs(tot.tokens, "tokens"), s.days))
        .child(tile(t, tr("Cache hit rate"), pct(i.cacheHitRate), tr("{n} read from cache", { n: compact(tot.cacheRead) }))))
      .child(card(t, tr("Takeaways"), takeaways(t, s, self.usage)))
      .child(card(t, tr("Plan limits"), limits(t, self.usage), tr("from Claude Code's status line")))
      .child(card(t, tr("What the sessions did"), work(self, t, s.work ?? {}), tr("sessions active in this range")))
      .child(card(t, tr("Prompt calls"), promptCalls(self, t, s), tr("hover a bar for details")))
      .child(card(t, tr("Output tokens per day"), bars(t, "tokens", s.daily, (r) => r.output, tokTip), tr("input and cache in the tooltip")))
      .child(card(t, tr("When you prompt"), heatmap(t, s.heat), tr("local time")))
      .child(h_flex().gap(14).items_start()
        .child(div().flex_1().min_w(0).child(card(t, tr("Projects"), ranked(t, "proj", s.projects, (p) => p.name, (p) => p.prompts,
          (p) => tr("{n} prompts · {tokens} tok", { n: String(p.prompts), tokens: compact(p.tokens) })), tr("by prompts"))))
        .child(div().flex_1().min_w(0).child(card(t, tr("Models"), ranked(t, "model", s.models, (m) => m.model, (m) => m.tokens,
          (m) => tr("{tokens} tok · {replies} replies", { tokens: compact(m.tokens), replies: full(m.replies) })), tr("by tokens")))))
      .child(h_flex().gap(14).items_start()
        .child(div().flex_1().min_w(0).child(card(t, tr("Tools"), ranked(t, "tool", s.tools, (x) => x.name, (x) => x.count, (x) => full(x.count)), tr("by calls"))))
        .child(div().flex_1().min_w(0).child(card(t, tr("Heaviest sessions"), ranked(t, "top", s.topSessions, (x) => x.title ?? x.id, (x) => x.tokens,
          (x) => tr("{tokens} tok · {n} prompts", { tokens: compact(x.tokens), n: String(x.prompts) }), (x, cx) => self.openSession(x.id, cx)), tr("click to open")))))
      .child(div().text_size(11).text_color(t.dim)
        .child(tr("Counted from the session files in ~/.claude/projects, sub-agents included. Deleted sessions are not counted."))));
}
