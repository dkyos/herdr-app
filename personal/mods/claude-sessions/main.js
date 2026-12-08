// Claude Code's local sessions in one place: every session under ~/.claude/projects,
// newest first, searchable. Select one to read its facts and conversation; resume it in
// a new tab, copy its id or resume command, show its file in Finder, or move it to the
// Trash. `sessions.py` (next to this file) reads the files; open sessions can't be deleted.
// Insights (insights.js) shows activity across them: prompts, tokens, tools, hours, projects.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextView } from "gpui-base";
import { exec, appHome, props, run, theme, notify, checking, window, tr } from "herdr";
import { insightsView } from "./insights.js";

const PY = "/usr/bin/python3";
const script = () => `${appHome()}/mods/claude-sessions/sessions.py`;
const PAGE = 60; // messages shown at first; "Show earlier" adds more

async function helper(args, timeout = 60000) {
  const r = await exec(PY, ["-I", script(), ...args], { timeout });
  let out = null;
  try { out = JSON.parse(r.stdout || r.stderr); } catch {}
  if (r.code !== 0 || out?.error) throw new Error(out?.error || r.stderr.trim() || `sessions.py exited ${r.code}`);
  return out;
}

function ago(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return tr("now");
  if (s < 3600) return tr("{n}m", { n: Math.floor(s / 60) });
  if (s < 86400) return tr("{n}h", { n: Math.floor(s / 3600) });
  if (s < 86400 * 30) return tr("{n}d", { n: Math.floor(s / 86400) });
  return new Date(ms).toISOString().slice(0, 10);
}

function when(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function bytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const base = (p) => (p ?? "").replace(/\/+$/, "").split("/").pop() || p || "";
const shortHome = (p) => (p ?? "").replace(/^\/Users\/[^/]+/, "~");
const prompts = (n) => (n === 1 ? tr("1 prompt") : tr("{n} prompts", { n: String(n) }));
const replies = (n) => (n === 1 ? tr("1 reply") : tr("{n} replies", { n: String(n) }));
// Claude Code's own status word, shown in the current language.
const statusLabel = (st) => tr(st ?? "running");
const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export default class ClaudeSessions extends View {
  init(_props, cx) {
    this.sessions = [];
    this.loading = true;
    this.error = null;
    this.filter = "";
    this.liveOnly = false;
    this.selected = props()?.select ?? null;
    this.detail = null; // the selected session's detail, once read
    this.detailFor = null;
    this.detailError = null;
    this.shown = PAGE;
    this.confirming = null;
    this.busy = false;
    this.view = props()?.view === "insights" ? "insights" : "sessions";
    this.range = Number.isInteger(props()?.range) ? props().range : 30;
    this.grain = props()?.grain ?? "daily";
    this.stats = null;
    this.statsError = null;
    this.input = InputState.new({ placeholder: tr("Search sessions: title, prompt, folder, branch, id…") });
    this.input.on("change", (_e, cx) => { this.filter = this.input.value(); cx.notify(); });
    if (checking()) { this.loading = false; return; }
    this.refresh(cx);
    if (this.view === "insights") this.loadStats(cx);
    // Cheap (summaries are cached): keeps live status and new sessions current.
    cx.timer.every(15000, (cx) => { if (window()?.visible) this.refresh(cx, true); });
    cx.timer.every(60000, (cx) => { if (window()?.visible && this.view === "insights") this.loadStats(cx); });
  }

  refresh(cx, quiet = false) {
    if (this.refreshing) return;
    this.refreshing = true;
    if (!quiet) { this.loading = true; cx.notify(); }
    cx.spawn(async (cx) => {
      try {
        this.sessions = await helper(["list"]);
        this.error = null;
      } catch (e) {
        this.error = String(e.message ?? e);
      }
      this.loading = false;
      this.refreshing = false;
      const still = this.sessions.find((s) => s.id === this.selected);
      if (!still) this.select(this.sessions[0]?.id ?? null, cx);
      // The open session changed on disk (a new turn): read it again.
      else if (this.detail && still.mtime !== this.detail.mtime) this.load(still, cx);
      cx.notify();
    });
  }

  loadStats(cx) {
    const range = this.range;
    cx.spawn(async (cx) => {
      try {
        const s = await helper(["stats", String(range)], 300000);
        if (this.range === range) { this.stats = s; this.statsError = null; }
      } catch (e) {
        this.statsError = String(e.message ?? e);
      }
      cx.notify();
    });
  }

  setRange(days, cx) {
    if (this.range === days) return;
    this.range = days;
    this.stats = null;
    this.loadStats(cx);
    cx.notify();
  }

  setGrain(grain, cx) {
    this.grain = grain;
    cx.notify();
  }

  setView(view, cx) {
    this.view = view;
    if (view === "insights") this.loadStats(cx);
    cx.notify();
  }

  openSession(id, cx) {
    this.view = "sessions";
    this.filter = "";
    this.liveOnly = false;
    this.select(id, cx);
  }

  select(id, cx) {
    this.selected = id;
    this.confirming = null;
    this.shown = PAGE;
    const s = this.sessions.find((x) => x.id === id);
    if (s) this.load(s, cx);
    else { this.detail = null; this.detailFor = null; }
    cx.notify();
  }

  load(s, cx) {
    this.detailFor = s.id;
    this.detailError = null;
    if (this.detail?.id !== s.id) this.detail = null;
    cx.spawn(async (cx) => {
      try {
        const d = await helper(["detail", s.path]);
        if (this.detailFor === s.id) this.detail = d;
      } catch (e) {
        if (this.detailFor === s.id) this.detailError = String(e.message ?? e);
      }
      cx.notify();
    });
  }

  visible() {
    const q = this.filter.trim().toLowerCase();
    return this.sessions.filter((s) => {
      if (this.liveOnly && !s.live) return false;
      if (!q) return true;
      return [s.title, s.firstPrompt, s.lastPrompt, s.cwd, s.project, s.branch, s.id, s.live?.name]
        .some((v) => v && String(v).toLowerCase().includes(q));
    });
  }

  resume(s) {
    run("tab.new", { name: (s.title ?? "Claude").slice(0, 40), folder: s.cwd ?? undefined, argv: ["claude", "--resume", s.id] });
  }

  trash(s, cx) {
    this.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await helper(["trash", s.path]);
        notify({ title: tr("Session moved to the Trash"), body: s.title ?? s.id });
        const list = this.visible();
        const at = list.findIndex((x) => x.id === s.id);
        const next = list[at + 1] ?? list[at - 1];
        this.sessions = this.sessions.filter((x) => x.id !== s.id);
        this.select(next?.id ?? null, cx);
      } catch (e) {
        notify({ title: tr("Couldn't delete the session"), body: String(e.message ?? e) });
      }
      this.busy = false;
      this.confirming = null;
      this.refresh(cx, true);
      cx.notify();
    });
  }

  // ---- view

  button(t, id, label, onClick, { primary = false, danger = false, disabled = false, tip } = {}) {
    const bg = primary ? t.solid : danger ? t.blocked : t.raised;
    const fg = primary ? t.solid_foreground : danger ? "#ffffff" : t.foreground;
    return h_flex().id(id).h(28).px(11).flex_none().items_center().rounded(7).text_size(12)
      .bg(bg).text_color(fg)
      .when(disabled, (el) => el.opacity(0.4))
      .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85)).on_click(onClick))
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .child(label);
  }

  status(t, live) {
    if (!live) return null;
    const color = live.status === "busy" || live.status === "working" ? t.working
      : live.status === "blocked" || live.status === "waiting" ? t.blocked : t.ansi2;
    return div().size(7).rounded(4).flex_none().bg(color ?? t.ansi2).tooltip(tr("Open in Claude Code · {status} · pid {pid}", { status: statusLabel(live.status), pid: String(live.pid) }));
  }

  row(t, s) {
    const on = s.id === this.selected;
    return v_flex().id(`cs-row-${s.id}`).flex_none().px(10).py(7).gap(3).rounded(7).cursor_pointer()
      .when(on, (el) => el.bg(t.selected))
      .when(!on, (el) => el.hover((st) => st.bg(t.hover)))
      .on_click((_e, cx) => this.select(s.id, cx))
      .child(h_flex().gap(7).items_center()
        .child(this.status(t, s.live) ?? div().w(7).flex_none())
        .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(on ? t.foreground : t.muted)
          .child(s.title ?? tr("(untitled)")))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(ago(s.mtime))))
      .child(h_flex().pl(14).gap(6).items_center().text_size(11).text_color(t.dim)
        .child(div().min_w(0).flex_shrink_1().truncate().child(base(s.cwd) || s.project))
        .when(Boolean(s.branch) && s.branch !== "HEAD", (el) => el.child(div().flex_none().max_w(110).truncate().child(`· ${s.branch}`)))
        .child(div().flex_1())
        .child(div().flex_none().child(prompts(s.user))));
  }

  list(t) {
    const rows = this.visible();
    const live = this.sessions.filter((s) => s.live).length;
    const chip = (id, label, on, onClick) => h_flex().id(id).h(22).px(8).items_center().rounded(11).text_size(11)
      .cursor_pointer().bg(on ? t.selected : t.raised).text_color(on ? t.foreground : t.muted)
      .hover((s) => s.text_color(t.foreground)).on_click(onClick).child(label);
    return v_flex().w(380).flex_none().h_full().min_h(0).border_r_1().border_color(t.border)
      .child(v_flex().flex_none().p(10).gap(8)
        .child(h_flex().items_center().gap(8)
          .child(div().flex_1().text_size(13).font_semibold().text_color(t.muted).child(tr("Sessions")))
          .child(div().id("cs-refresh").size(26).flex().items_center().justify_center().rounded(6).text_color(t.dim)
            .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tr("Refresh"))
            .on_click((_e, cx) => this.refresh(cx))
            .child(this.loading ? svg("mods/workspace-chrome/spinner.svg").size(13).spin(900) : div().text_size(14).child("↻"))))
        .child(h_flex().h(30).px(9).items_center().rounded(7).bg(t.raised).border_1().border_color(t.input)
          .child(Input.new(this.input).flex_1().h_full().text_size(12.5).text_color(t.foreground)))
        .child(h_flex().gap(6).items_center()
          .child(chip("cs-all", tr("All {n}", { n: this.sessions.length }), !this.liveOnly, (_e, cx) => { this.liveOnly = false; cx.notify(); }))
          .child(chip("cs-live", tr("Open {n}", { n: live }), this.liveOnly, (_e, cx) => { this.liveOnly = true; cx.notify(); }))
          .when(rows.length !== this.sessions.length && !this.liveOnly, (el) => el.child(div().text_size(11).text_color(t.dim).child(tr("{n} match", { n: rows.length }))))))
      .when(Boolean(this.error), (el) => el.child(div().px(12).py(6).text_size(12).text_color(t.blocked).child(this.error)))
      .child(v_flex().id("cs-list").flex_1().min_h(0).px(6).pb(8).gap(1).overflow_y_scrollbar()
        .when(!rows.length && !this.loading, (el) => el.child(div().p(12).text_size(12).text_color(t.dim)
          .child(this.sessions.length ? tr("No session matches.") : tr("No Claude Code sessions in ~/.claude/projects."))))
        .children(rows.map((s) => this.row(t, s))));
  }

  // `label` is the English name: it keys the element id and is translated for display.
  fact(t, label, value, copy) {
    return h_flex().gap(10).items_start().text_size(12)
      .child(div().w(84).flex_none().text_color(t.dim).child(tr(label)))
      .child(div().id(`cs-fact-${label}`).flex_1().min_w(0).text_color(t.muted)
        .when(Boolean(copy), (el) => el.cursor_pointer().hover((s) => s.text_color(t.foreground)).tooltip(tr("Click to copy"))
          .on_click((_e, cx) => { cx.write_to_clipboard(copy); notify({ title: tr("Copied"), body: copy }); }))
        .child(value ?? "—"));
  }

  message(t, m, i) {
    // What Claude Code sent on its own (a finished background task) or a `!` shell command.
    if (m.role === "notice") {
      return h_flex().flex_none().gap(8).px(10).py(4).items_start().text_size(11).text_color(t.dim)
        .child(div().flex_none().child(when(m.at)))
        .child(div().flex_1().min_w(0).child(`· ${m.text || tr("event")}`));
    }
    const user = m.role === "user";
    return v_flex().flex_none().gap(4).p(10).rounded(8)
      .bg(user ? t.raised : t.background)
      .border_1().border_color(user ? t.input : t.border)
      .child(h_flex().gap(8).items_center().text_size(11).text_color(t.dim)
        .child(div().font_semibold().text_color(user ? t.accent : t.ansi2).child(user ? tr("You") : "Claude"))
        .child(div().child(when(m.at)))
        .when(m.tools.length > 0, (el) => el.child(div().min_w(0).truncate()
          .child(`· ${[...new Set(m.tools)].join(", ")}${m.tools.length > 1 ? ` (${m.tools.length})` : ""}`))))
      .when(Boolean(m.text), (el) => el.child(div().text_size(12.5).text_color(t.foreground)
        .child(TextView.markdown(`cs-msg-${this.detail.id}-${i}`, m.text).selectable(true))));
  }

  detailView(t) {
    const s = this.sessions.find((x) => x.id === this.selected);
    if (!s) {
      return v_flex().flex_1().h_full().items_center().justify_center().text_color(t.dim).text_size(13)
        .child(this.loading ? tr("Reading sessions…") : tr("Select a session."));
    }
    const d = this.detail?.id === s.id ? this.detail : null;
    const live = (d ?? s).live;
    const resumeCmd = `cd ${quote(s.cwd ?? "~")} && claude --resume ${s.id}`;
    const confirming = this.confirming === s.id;
    const messages = d?.messages ?? [];
    const from = Math.max(0, messages.length - this.shown);
    const hidden = (d?.total ?? 0) - (messages.length - from);
    return v_flex().flex_1().min_w(0).h_full().min_h(0)
      .child(v_flex().flex_none().p(14).gap(10).border_b_1().border_color(t.border)
        .child(h_flex().gap(8).items_center()
          .child(this.status(t, live) ?? div())
          .child(div().flex_1().min_w(0).truncate().text_size(16).font_semibold().text_color(t.foreground).child(s.title ?? tr("(untitled)"))))
        .child(h_flex().gap(6).flex_wrap()
          .child(this.button(t, "cs-resume", tr("Resume in new tab"), () => this.resume(s), {
            primary: true, disabled: Boolean(live), tip: live ? tr("Already open in Claude Code") : `claude --resume ${s.id}` }))
          .child(this.button(t, "cs-copy-id", tr("Copy ID"), (_e, cx) => { cx.write_to_clipboard(s.id); notify({ title: tr("Copied session id"), body: s.id }); }))
          .child(this.button(t, "cs-copy-cmd", tr("Copy resume command"), (_e, cx) => { cx.write_to_clipboard(resumeCmd); notify({ title: tr("Copied"), body: resumeCmd }); }))
          .child(this.button(t, "cs-reveal", tr("Show in Finder"), () => exec("open", ["-R", s.path])))
          .child(this.button(t, "cs-delete", tr("Delete…"), (_e, cx) => { this.confirming = s.id; cx.notify(); }, {
            danger: true, disabled: Boolean(live) || this.busy, tip: live ? tr("Close it in Claude Code first") : tr("Move this session to the Trash") })))
        .when(confirming, (el) => el.child(h_flex().gap(8).items_center().p(10).rounded(8).bg(t.raised).border_1().border_color(t.blocked)
          .child(div().flex_1().text_size(12).text_color(t.foreground)
            .child(s.folder ? tr("Move this session and its folder to the Trash? You can restore it from the Trash.")
              : tr("Move this session to the Trash? You can restore it from the Trash.")))
          .child(this.button(t, "cs-delete-no", tr("Cancel"), (_e, cx) => { this.confirming = null; cx.notify(); }))
          .child(this.button(t, "cs-delete-yes", this.busy ? tr("Moving…") : tr("Move to Trash"), (_e, cx) => this.trash(s, cx), { danger: true, disabled: this.busy }))))
        .child(v_flex().gap(4)
          .child(this.fact(t, "Folder", shortHome(s.cwd), s.cwd))
          .child(this.fact(t, "Branch", s.branch))
          .child(this.fact(t, "Session id", s.id, s.id))
          .child(this.fact(t, "Started", when(s.started)))
          .child(this.fact(t, "Last active", tr("{time} ({ago} ago)", { time: when(s.ended), ago: ago(s.mtime) })))
          .child(this.fact(t, "Turns", `${prompts(s.user)} · ${replies(s.assistant)}`))
          .child(this.fact(t, "Models", (d?.models ?? s.models ?? []).join(", ") || null))
          .when(Boolean(d?.tools?.length), (el) => el.child(this.fact(t, "Tools", d.tools.slice(0, 8).map(([n, c]) => `${n} ${c}`).join(" · "))))
          .child(this.fact(t, "Version", s.version ? `Claude Code ${s.version}` : null))
          .child(this.fact(t, "File", `${shortHome(s.path)} · ${bytes(s.size)}`, s.path))
          .when(Boolean(live), (el) => el.child(this.fact(t, "Open", `${live.name ?? "Claude Code"} · ${statusLabel(live.status)} · pid ${live.pid}`)))))
      .child(v_flex().id(`cs-conv-${s.id}`).flex_1().min_h(0).p(14).gap(8).overflow_y_scrollbar()
        .when(Boolean(this.detailError), (el) => el.child(div().text_size(12).text_color(t.blocked).child(this.detailError)))
        .when(!d && !this.detailError, (el) => el.child(h_flex().gap(8).items_center().text_size(12).text_color(t.dim)
          .child(svg("mods/workspace-chrome/spinner.svg").size(12).spin(900)).child(tr("Reading the conversation…"))))
        .when(hidden > 0, (el) => el.child(h_flex().id("cs-earlier").flex_none().justify_center().py(6).rounded(7).text_size(12)
          .text_color(t.muted).cursor_pointer().hover((st) => st.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.shown += PAGE; cx.notify(); })
          .child(from > 0 ? tr("Show {n} earlier messages", { n: Math.min(PAGE, from) }) : tr("{n} earlier messages are not loaded", { n: hidden }))))
        .children(messages.slice(from).map((m, i) => this.message(t, m, from + i))));
  }

  render() {
    const t = theme();
    const tab = (view, label) => h_flex().id(`cs-view-${view}`).h(26).px(12).items_center().rounded(7).text_size(12.5)
      .cursor_pointer().bg(this.view === view ? t.selected : t.background)
      .text_color(this.view === view ? t.foreground : t.muted).hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => this.setView(view, cx)).child(label);
    return v_flex().id("claude-sessions").size_full().min_h(0).bg(t.surface ?? t.background).text_color(t.foreground)
      .child(h_flex().flex_none().px(12).py(8).gap(6).items_center().border_b_1().border_color(t.border)
        .child(div().text_size(15).font_semibold().mr(8).child("Claude Code"))
        .child(tab("sessions", tr("Sessions")))
        .child(tab("insights", tr("Insights"))))
      .child(this.view === "insights"
        ? insightsView(this, t)
        : h_flex().flex_1().min_h(0).child(this.list(t)).child(this.detailView(t)));
  }
}
