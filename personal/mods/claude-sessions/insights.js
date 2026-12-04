// The Insights view: activity across Claude Code sessions over a range of days. Every chart
// is one series in one hue (the theme accent); magnitude is bar length or cell strength.
// Tokens and prompts differ by orders of magnitude, so they get separate charts.

import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";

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

function card(t, title, body, note) {
  return v_flex().flex_none().gap(10).p(14).rounded(10).bg(t.background).border_1().border_color(t.border)
    .child(h_flex().items_center().gap(8)
      .child(div().flex_1().text_size(13).font_semibold().text_color(t.foreground).child(title))
      .when(Boolean(note), (el) => el.child(div().text_size(11).text_color(t.dim).child(note))))
    .child(body);
}

function tile(t, label, value, sub) {
  return v_flex().flex_1().min_w(130).gap(3).p(12).rounded(10).bg(t.background).border_1().border_color(t.border)
    .child(div().text_size(11).text_color(t.dim).child(label))
    .child(div().text_size(22).font_semibold().text_color(t.foreground).child(value))
    .child(div().text_size(11).text_color(t.muted).truncate().child(sub ?? ""));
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
  const plural = (n, w) => `${full(n)} ${w}${n === 1 ? "" : "s"}`;
  let rows, label, tip, unit;
  if (grain === "hourly") {
    rows = s.hourly.map((n, h) => ({ prompts: n, h }));
    label = (r) => (r.h % 3 === 0 ? String(r.h) : "");
    tip = (r) => `${hour(r.h)}–${hour((r.h + 1) % 24)}\n${plural(r.prompts, "prompt")}`;
    unit = "hour";
  } else if (grain === "weekday") {
    rows = s.weekdays.map((n, wd) => ({ prompts: n, wd }));
    label = (r) => WEEKDAYS[r.wd];
    tip = (r) => `${WEEKDAY_NAMES[r.wd]}\n${plural(r.prompts, "prompt")}`;
    unit = "weekday";
  } else if (grain === "weekly" || grain === "monthly") {
    rows = grain === "weekly" ? s.weekly : s.monthly;
    label = (r) => (grain === "weekly" ? md(r.key) : r.key);
    tip = (r) => `${grain === "weekly" ? `Week of ${r.key}` : r.key}${r.days < (grain === "weekly" ? 7 : 28) ? ` (${r.days} days in range)` : ""}\n`
      + `${plural(r.prompts, "prompt")} · ${full(r.replies)} replies · ${full(r.tools)} tool calls\nActive ${r.active} of ${r.days} days`;
    unit = grain === "weekly" ? "week" : "month";
  } else {
    rows = s.daily;
    label = (r) => md(r.date);
    tip = (r) => `${r.date} (${WEEKDAY_NAMES[(new Date(r.date + "T00:00:00").getDay() + 6) % 7]})\n${plural(r.prompts, "prompt")} · ${full(r.replies)} replies · ${full(r.tools)} tool calls`;
    unit = "day";
  }
  const total = rows.reduce((a, r) => a + r.prompts, 0);
  const peak = rows.reduce((a, r) => (r.prompts > (a?.prompts ?? -1) ? r : a), null);
  const peakName = !peak ? "—" : grain === "hourly" ? hour(peak.h) : grain === "weekday" ? WEEKDAY_NAMES[peak.wd]
    : grain === "daily" ? peak.date : grain === "weekly" ? `week of ${peak.key}` : peak.key;
  const chip = (g, l) => h_flex().id(`grain-${g}`).h(22).px(9).items_center().rounded(11).text_size(11)
    .cursor_pointer().bg(grain === g ? t.selected : t.raised).text_color(grain === g ? t.foreground : t.muted)
    .hover((st) => st.text_color(t.foreground)).on_click((_e, cx) => self.setGrain(g, cx)).child(l);
  return v_flex().gap(10)
    .child(h_flex().gap(6).flex_wrap().children(GRAINS.map(([g, l]) => chip(g, l))))
    .child(h_flex().gap(16).text_size(12).text_color(t.muted)
      .child(div().child(`Total ${plural(total, "prompt")}`))
      .child(div().child(`Peak ${peakName}${peak ? ` (${full(peak.prompts)})` : ""}`))
      .child(div().child(`Average ${rows.length ? (total / rows.length).toFixed(1) : 0} per ${unit}`)))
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
      .tooltip(`${WEEKDAYS[wd]} ${hour(h)}–${hour((h + 1) % 24)} · ${v} prompt${v === 1 ? "" : "s"}`);
  };
  return v_flex().gap(3)
    .child(h_flex().pl(36).gap(3).text_size(10).text_color(t.dim)
      .children(Array.from({ length: 24 }, (_, h) => div().flex_1().child(h % 6 === 0 ? String(h) : ""))))
    .children(WEEKDAYS.map((name, wd) => h_flex().gap(3).items_center()
      .child(div().w(33).flex_none().text_size(10).text_color(t.dim).child(name))
      .children(Array.from({ length: 24 }, (_, h) => cell(wd, h)))))
    .child(h_flex().pl(36).pt(4).gap(4).items_center().text_size(10).text_color(t.dim)
      .child("Fewer")
      .children([0, 0.28, 0.6, 1].map((o, i) => div().size(10).rounded(2).bg(i ? t.accent : t.raised).opacity(i ? o : 1)))
      .child("More"));
}

// Horizontal bars: a ranked list, each with its own value label in text ink.
function ranked(t, id, items, label, value, text, onClick) {
  const max = Math.max(1, ...items.map(value));
  if (!items.length) return div().text_size(12).text_color(t.dim).child("Nothing in this range.");
  return v_flex().gap(7).children(items.map((it, i) => v_flex().id(`${id}-${i}`).gap(3)
    .when(Boolean(onClick), (el) => el.cursor_pointer().rounded(5).hover((s) => s.bg(t.hover)).on_click((_e, cx) => onClick(it, cx)))
    .child(h_flex().gap(8).text_size(12)
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(label(it)))
      .child(div().flex_none().text_color(t.foreground).child(text(it))))
    .child(div().h(6).w_full().rounded(3).bg(t.raised)
      .child(div().h_full().rounded(3).bg(t.accent).w(`${Math.max(1, (value(it) / max) * 100)}%`)))));
}

function takeaways(t, s) {
  const i = s.insights, tot = s.totals;
  const lines = [];
  if (i.busiestDay) lines.push(`Busiest day: ${i.busiestDay.date} with ${i.busiestDay.prompts} prompts and ${full(i.busiestDay.tools)} tool calls.`);
  if (i.peakHour != null) lines.push(`You prompt most around ${hour(i.peakHour)}${i.peakWeekday != null ? `, and most on ${WEEKDAY_NAMES[i.peakWeekday]}s` : ""}.`);
  if (tot.activeDays) lines.push(`Active on ${tot.activeDays} days: ${i.promptsPerActiveDay} prompts a day, ${i.promptsPerSession} per session.`);
  if (i.longestStreak) lines.push(`Streak: ${i.streak} day${i.streak === 1 ? "" : "s"} now, longest ${i.longestStreak}.`);
  if (i.cacheHitRate != null) lines.push(`${pct(i.cacheHitRate)} of input came from the prompt cache; ${compact(tot.input + tot.cacheWrite)} tokens were new.`);
  if (tot.replies) lines.push(`Each reply averages ${full(i.outputPerReply)} output tokens; ${Math.round(tot.tools / Math.max(1, tot.prompts))} tool calls per prompt.`);
  if (i.avgPromptChars) lines.push(`Your prompts average ${full(i.avgPromptChars)} characters.`);
  return v_flex().gap(6).children(lines.map((l, n) => h_flex().gap(8).items_start().text_size(12.5)
    .child(div().flex_none().text_color(t.accent).child("•"))
    .child(div().id(`insight-${n}`).flex_1().text_color(t.foreground).child(l))));
}

export function insightsView(self, t) {
  const s = self.stats;
  const chip = (days, label) => h_flex().id(`range-${days}`).h(24).px(10).items_center().rounded(12).text_size(11.5)
    .cursor_pointer().bg(self.range === days ? t.selected : t.raised)
    .text_color(self.range === days ? t.foreground : t.muted).hover((st) => st.text_color(t.foreground))
    .on_click((_e, cx) => self.setRange(days, cx)).child(label);
  const head = h_flex().flex_none().px(16).py(10).gap(6).items_center().border_b_1().border_color(t.border)
    .children(RANGES.map(([d, l]) => chip(d, l)))
    .child(div().flex_1())
    .when(Boolean(s), (el) => el.child(div().text_size(11).text_color(t.dim).child(`${s.since ?? ""} – ${s.until}`)));
  if (self.statsError) return v_flex().size_full().child(head).child(div().p(16).text_size(12).text_color(t.blocked).child(self.statsError));
  if (!s) return v_flex().size_full().child(head).child(div().p(16).text_size(12).text_color(t.dim).child("Reading sessions…"));
  const tot = s.totals, i = s.insights;
  const tokTip = (r) => `${r.date}\nOutput ${full(r.output)}\nInput ${full(r.input)} · cache read ${full(r.cacheRead)} · cache write ${full(r.cacheWrite)}`;
  return v_flex().size_full().min_h(0)
    .child(head)
    .child(v_flex().id("insights-body").flex_1().min_h(0).p(16).gap(14).overflow_y_scrollbar()
      .child(h_flex().gap(10).flex_wrap()
        .child(tile(t, "Sessions", full(tot.sessions), `${i.promptsPerSession} prompts each`))
        .child(tile(t, "Prompts", full(tot.prompts), `${full(tot.replies)} replies`))
        .child(tile(t, "Active days", full(tot.activeDays), `streak ${i.streak} · longest ${i.longestStreak}`))
        .child(tile(t, "Active time", `${tot.activeHours}h`, "breaks over 30m excluded"))
        .child(tile(t, "Tool calls", compact(tot.tools), `${(tot.tools / Math.max(1, tot.prompts)).toFixed(1)} per prompt`))
        .child(tile(t, "Output tokens", compact(tot.output), `${full(i.outputPerReply)} per reply`))
        .child(tile(t, "All tokens", compact(tot.tokens), "input, output and cache"))
        .child(tile(t, "Cache hit rate", pct(i.cacheHitRate), `${compact(tot.cacheRead)} read from cache`)))
      .child(card(t, "Takeaways", takeaways(t, s)))
      .child(card(t, "Prompt calls", promptCalls(self, t, s), "hover a bar for details"))
      .child(card(t, "Output tokens per day", bars(t, "tokens", s.daily, (r) => r.output, tokTip), "input and cache in the tooltip"))
      .child(card(t, "When you prompt", heatmap(t, s.heat), "local time"))
      .child(h_flex().gap(14).items_start()
        .child(div().flex_1().min_w(0).child(card(t, "Projects", ranked(t, "proj", s.projects, (p) => p.name, (p) => p.prompts,
          (p) => `${p.prompts} prompts · ${compact(p.tokens)} tok`), "by prompts")))
        .child(div().flex_1().min_w(0).child(card(t, "Models", ranked(t, "model", s.models, (m) => m.model, (m) => m.tokens,
          (m) => `${compact(m.tokens)} tok · ${full(m.replies)} replies`), "by tokens"))))
      .child(h_flex().gap(14).items_start()
        .child(div().flex_1().min_w(0).child(card(t, "Tools", ranked(t, "tool", s.tools, (x) => x.name, (x) => x.count, (x) => full(x.count)), "by calls")))
        .child(div().flex_1().min_w(0).child(card(t, "Heaviest sessions", ranked(t, "top", s.topSessions, (x) => x.title ?? x.id, (x) => x.tokens,
          (x) => `${compact(x.tokens)} tok · ${x.prompts} prompts`, (x, cx) => self.openSession(x.id, cx)), "click to open"))))
      .child(div().text_size(11).text_color(t.dim)
        .child("Counted from the session files in ~/.claude/projects, sub-agents included. Deleted sessions are not counted.")));
}
