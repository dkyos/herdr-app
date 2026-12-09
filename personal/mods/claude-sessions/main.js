// Claude Code's local sessions in one place: every session under ~/.claude/projects,
// searchable by title, folder or (Enter) everything said in them. Filter to the open ones or
// to those that stopped mid-task; sort by recency, size or prompts; group by project; pin
// and annotate. A session shows what it did (files changed, commits, errors) and its
// conversation; an open one jumps to its tab, a closed one resumes in a new tab. Cleanup
// picks several (or everything older than 30 days) for the Trash; open ones never go.
// `sessions.py` (next to this file) reads the files. Insights (insights.js) shows activity,
// the change from the span before, and the plan limits' pace. Setup (setup.js, config.py)
// shows Claude Code's settings, plugins, hooks, skills and MCP servers with what looks wrong.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextView } from "gpui-base";
import { exec, appHome, home, props, run, theme, notify, checking, window, panes, tr, language } from "herdr";
import { insightsView } from "./insights.js";
import { setupView, findingText } from "./setup.js";

const PY = "/usr/bin/python3";
const script = (name = "sessions.py") => `${appHome()}/mods/claude-sessions/${name}`;
const PAGE = 60; // messages shown at first; "Show earlier" adds more

async function helper(args, timeout = 60000, name = "sessions.py") {
  const r = await exec(PY, ["-I", script(name), ...args], { timeout });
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
// How a closed session ended; all but "done" and "empty" are worth picking up again.
const UNFINISHED = new Set(["unanswered", "interrupted", "error", "working"]);
const ENDINGS = {
  done: "Finished", unanswered: "Ended without a reply", interrupted: "Interrupted",
  error: "Ended on an error", working: "Stopped mid-task", empty: "No conversation",
};
const unfinished = (s) => !s.live && UNFINISHED.has(s.ending);
const META = "claude-sessions.meta"; // { id: { pin, note } }, kept here, never in the session files
const DAY = 86400000;
const SORTS = [["recent", "Recent"], ["size", "Size"], ["prompts", "Prompts"]];

export default class ClaudeSessions extends View {
  init(_props, cx) {
    this.sessions = [];
    this.loading = true;
    this.error = null;
    this.filter = "";
    this.mode = props()?.mode ?? "all"; // all | open | unfinished | pinned
    this.sort = "recent";
    this.grouped = localStorage.getItem("claude-sessions.grouped") === "1";
    try { this.meta = JSON.parse(localStorage.getItem(META) ?? "{}"); } catch { this.meta = {}; }
    this.cleaning = false;
    this.picked = new Set();
    this.confirmingMany = false;
    this.content = null; // full-text search: { query, hits: { id: { hits, snippets } } }
    this.searching = false;
    this.matchesOnly = true;
    this.usage = null;
    this.selected = props()?.select ?? null;
    this.detail = null; // the selected session's detail, once read
    this.detailFor = null;
    this.detailError = null;
    this.shown = PAGE;
    this.confirming = null;
    this.busy = false;
    this.view = ["insights", "setup"].includes(props()?.view) ? props().view : "sessions";
    this.config = null;
    this.configError = null;
    this.configLoading = false;
    this.configBusy = false;
    this.configConfirm = null; // the change waiting for Apply
    this.range = Number.isInteger(props()?.range) ? props().range : 30;
    this.grain = props()?.grain ?? "daily";
    this.stats = null;
    this.statsError = null;
    this.makeInputs();
    if (checking()) { this.loading = false; return; }
    this.refresh(cx);
    if (this.view === "insights") this.loadStats(cx);
    if (this.view === "setup") this.loadConfig(cx);
    // State can't be made while rendering: a timer notices the language change.
    cx.timer.every(1000, (cx) => { if (language() !== this.lang) { this.makeInputs(); cx.notify(); } });
    // Cheap (summaries are cached): keeps live status and new sessions current.
    cx.timer.every(15000, (cx) => { if (window()?.visible) this.refresh(cx, true); });
    cx.timer.every(60000, (cx) => { if (window()?.visible && this.view === "insights") this.loadStats(cx); });
  }

  refresh(cx, quiet = false) {
    // A list already on its way may predate a change (a session just trashed): read again after.
    if (this.refreshing) { this.refreshAgain = true; return; }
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
      if (this.refreshAgain) { this.refreshAgain = false; this.refresh(cx, true); }
    });
  }

  // One read per range at a time (the minute timer doesn't stack them); a result or an error
  // for a range no longer shown is dropped.
  loadStats(cx) {
    if (this.statsLoading === this.range) return;
    const range = (this.statsLoading = this.range);
    cx.spawn(async (cx) => {
      try {
        const [s, u] = await Promise.all([helper(["stats", String(range)], 300000), helper(["usage"]).catch(() => null)]);
        if (this.range === range) { this.stats = s; this.statsError = null; }
        this.usage = u;
      } catch (e) {
        if (this.range === range) this.statsError = String(e.message ?? e);
      }
      if (this.statsLoading === range) this.statsLoading = null;
      cx.notify();
    });
  }

  // The search and note fields. Their placeholders are set once, so they are made again,
  // keeping what is typed, when the language changes (checked each second in init).
  makeInputs() {
    this.lang = language();
    this.input?.release();
    this.noteInput?.release();
    this.input = InputState.new({ placeholder: tr("Search sessions: title, prompt, folder, branch, id…"), value: this.filter });
    this.input.on("change", (_e, cx) => {
      this.filter = this.input.value();
      if (this.content && this.content.query !== this.filter.trim()) {
        this.content = null;
        // The detail showed only the messages that matched: back to the whole conversation.
        const s = this.sessions.find((x) => x.id === this.selected);
        if (s && this.detail?.query) this.load(s, cx);
      }
      cx.notify();
    });
    // Enter searches everything said in every session, not just titles and folders.
    this.input.on("submit", (_e, cx) => this.searchContent(cx));
    this.noteInput = InputState.new({ placeholder: tr("A note for this session (only here)…"), value: this.meta[this.selected]?.note ?? "" });
    this.noteInput.on("change", (_e, cx) => this.setMeta(this.selected, { note: this.noteInput.value() }, cx));
  }

  // The newest read wins: one started before a change can't overwrite the one after it.
  loadConfig(cx) {
    const seq = (this.configSeq = (this.configSeq ?? 0) + 1);
    this.configLoading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      let config, error = null;
      try {
        config = await helper(["show"], 120000, "config.py");
      } catch (e) {
        error = String(e.message ?? e);
      }
      if (seq !== this.configSeq) return;
      if (config) this.config = config;
      this.configError = error;
      this.configLoading = false;
      cx.notify();
    });
  }

  // A change config.py makes (it backs the file up first), then the setup read again.
  configChange(args, cx) {
    this.configBusy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await helper(args, 200000, "config.py");
        const where = r.backup ?? r.backups?.[0];
        const skipped = r.skipped?.length ? tr("{n} skipped: {why}", { n: String(r.skipped.length), why: r.skipped[0].error }) : "";
        notify({ title: tr("Claude Code setup changed"),
          body: [where ? tr("Backup: {path}", { path: where }) : "", r.output ?? "", skipped].filter(Boolean).join("\n") });
      } catch (e) {
        notify({ title: tr("Couldn't change the setup"), body: String(e.message ?? e) });
      }
      this.configBusy = false;
      this.configConfirm = null;
      this.loadConfig(cx);
    });
  }

  openFile(path) {
    exec("/usr/bin/open", [path]).catch(() => {});
  }

  // Claude Code in a new tab with one finding to fix: it explains first and changes nothing
  // until the person approves (the prompt says so).
  askClaude(prompt) {
    run("tab.new", { name: tr("Claude setup fix"), folder: home(), argv: ["claude", prompt] });
  }

  // Claude Code in a new tab, asked to review the setup with what this view found. It
  // proposes; it changes nothing until the person says so.
  reviewSetup() {
    const c = this.config;
    if (!c) return;
    const lines = c.findings.map((f) => `- [${f.level}] ${findingText(f)}`).join("\n") || "- (none)";
    const plugins = c.plugins.map((p) => `${p.key} (${p.enabled ? "on" : "off"}, ~${p.tokens} tokens, used ${p.used30}/30d, ${p.used} total)`).join("; ");
    const prompt = [
      "Review my Claude Code setup and suggest improvements: ~/.claude/settings.json and settings.local.json, ~/.claude/CLAUDE.md, my skills, commands and agents in ~/.claude, plugins, hooks and MCP servers.",
      `Herdr's checks found:\n${lines}`,
      `Plugins: ${plugins || "none"}. About ${c.cost.total} tokens load before every conversation (CLAUDE.md ${c.cost.memory}, skills ${c.cost.skills}, agents ${c.cost.agents}).`,
      "Look at the files yourself, explain each suggestion and its trade-off, most valuable first. Change nothing until I approve that change. Never open credential files (.credentials*, *.key, ~/.ssh, .env) and read only mcpServers from ~/.claude.json.",
    ].join("\n\n");
    run("tab.new", { name: tr("Claude setup review"), folder: home(), argv: ["claude", prompt] });
  }

  searchContent(cx) {
    const query = this.filter.trim();
    if (query.length < 2 || this.searching) return;
    this.searching = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const found = await helper(["search", query], 120000);
        if (this.filter.trim() === query) {
          this.content = { query, hits: Object.fromEntries(found.map((f) => [f.id, f])) };
          this.matchesOnly = true;
          const first = this.visible()[0];
          if (first) this.select(first.id, cx);
        }
      } catch (e) {
        notify({ title: tr("Search failed"), body: String(e.message ?? e) });
      }
      this.searching = false;
      cx.notify();
    });
  }

  setMeta(id, change, cx) {
    if (!id) return;
    const next = { ...(this.meta[id] ?? {}), ...change };
    if (!next.pin) delete next.pin;
    if (!next.note) delete next.note;
    if (Object.keys(next).length) this.meta[id] = next;
    else delete this.meta[id];
    localStorage.setItem(META, JSON.stringify(this.meta));
    cx.notify();
  }

  setMode(mode, cx) {
    this.mode = mode;
    cx.notify();
  }

  showUnfinished(cx) {
    this.view = "sessions";
    this.mode = "unfinished";
    const first = this.visible()[0];
    if (first) this.select(first.id, cx);
    cx.notify();
  }

  // The Herdr pane a live session runs in, matched by its terminal (HC_TERMINAL_ID).
  paneOf(s) {
    const term = s?.live?.terminal;
    return term ? panes().find((p) => p.terminal === term || p.terminal?.endsWith(`/${term}`)) : null;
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
    if (view === "setup") this.loadConfig(cx);
    cx.notify();
  }

  openSession(id, cx) {
    this.view = "sessions";
    this.filter = "";
    this.input.set_value("");
    this.content = null;
    this.mode = "all";
    this.select(id, cx);
  }

  select(id, cx) {
    this.selected = id;
    this.confirming = null;
    this.shown = PAGE;
    this.allFiles = false;
    const s = this.sessions.find((x) => x.id === id);
    if (s) this.load(s, cx);
    else { this.detail = null; this.detailFor = null; }
    this.noteInput.set_value(this.meta[id]?.note ?? "");
    cx.notify();
  }

  // With a full-text search on, only the messages that mention it (until "whole conversation").
  load(s, cx) {
    const query = this.content?.hits[s.id] && this.matchesOnly ? this.content.query : null;
    const key = `${s.id}\n${query ?? ""}`;
    this.detailFor = s.id;
    this.detailKey = key;
    this.detailError = null;
    if (this.detail?.id !== s.id || this.detail?.query !== query) this.detail = null;
    cx.spawn(async (cx) => {
      try {
        const d = await helper(query ? ["detail", s.path, query] : ["detail", s.path]);
        if (this.detailKey === key) this.detail = { ...d, query };
      } catch (e) {
        if (this.detailFor === s.id) this.detailError = String(e.message ?? e);
      }
      cx.notify();
    });
  }

  visible() {
    const q = this.filter.trim().toLowerCase();
    const hits = this.content?.hits ?? {};
    const rows = this.sessions.filter((s) => {
      if (this.mode === "open" && !s.live) return false;
      if (this.mode === "unfinished" && !unfinished(s)) return false;
      if (this.mode === "pinned" && !this.meta[s.id]?.pin) return false;
      if (!q) return true;
      return Boolean(hits[s.id]) || [s.title, s.firstPrompt, s.lastPrompt, s.cwd, s.project, s.branch, s.id, s.live?.name, this.meta[s.id]?.note]
        .some((v) => v && String(v).toLowerCase().includes(q));
    });
    const by = {
      recent: (a, b) => b.mtime - a.mtime,
      size: (a, b) => (b.disk ?? b.size) - (a.disk ?? a.size),
      prompts: (a, b) => b.user - a.user,
    }[this.sort];
    // Pinned first, then the chosen order.
    return rows.sort((a, b) => (this.meta[b.id]?.pin ? 1 : 0) - (this.meta[a.id]?.pin ? 1 : 0) || by(a, b));
  }

  pick(s, cx) {
    if (s.live) return;
    if (this.picked.has(s.id)) this.picked.delete(s.id);
    else this.picked.add(s.id);
    this.confirmingMany = false;
    cx.notify();
  }

  trashPicked(cx) {
    const chosen = this.sessions.filter((s) => this.picked.has(s.id) && !s.live);
    if (!chosen.length) return;
    this.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await helper(["trash", ...chosen.map((s) => s.path)]);
        notify({ title: tr("{n} sessions moved to the Trash", { n: String(r.trashed.length) }),
          body: r.skipped.length ? tr("{n} skipped: {why}", { n: String(r.skipped.length), why: r.skipped[0].error }) : "" });
        // A session that couldn't go (opened since it was picked) keeps its pin and note.
        const skipped = new Set(r.skipped.map((x) => x.path));
        const gone = new Set(chosen.filter((s) => !skipped.has(s.path)).map((s) => s.id));
        this.sessions = this.sessions.filter((s) => !gone.has(s.id));
        for (const id of gone) delete this.meta[id];
        localStorage.setItem(META, JSON.stringify(this.meta));
        this.picked.clear();
        if (gone.has(this.selected)) this.select(this.visible()[0]?.id ?? null, cx);
      } catch (e) {
        notify({ title: tr("Couldn't delete the sessions"), body: String(e.message ?? e) });
      }
      this.busy = false;
      this.confirmingMany = false;
      this.refresh(cx, true);
      this.loadLastTrash(cx);
      cx.notify();
    });
  }

  // Claude Code in a new tab, given a summary of every closed session (pinned or noted ones
  // left out) to sort into trash, keep and unsure. It moves nothing before the person says
  // which, and only with sessions.py trash (to the Trash, never an open session).
  askCleanup(cx) {
    const keep = Object.entries(this.meta).filter(([, m]) => m.pin || m.note).map(([id]) => id);
    this.briefing = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const b = await helper(["brief", ...keep]);
        if (!b.n) notify({ title: tr("No closed sessions to sort"), body: "" });
        else {
          const prompt = [
            `Help me clean up my old Claude Code sessions. ${b.path} sums up ${b.n} closed sessions (${b.sizeMB} MB; open, pinned and noted ones are left out): title, first and last prompt, folder and whether it still exists, prompts, replies, edits, commits, how it ended, size and days since last use.`,
            "Sort them into Trash (nothing worth coming back to: empty or trivial, a one-off question answered, abandoned before any edit, superseded by a later session on the same work, its folder gone with nothing to keep), Keep (real work, commits, an unfinished task worth resuming) and Unsure. Give each a one-line reason, and the space Trash would free.",
            `Show Trash and Unsure as tables and ask me which to move. Only then run: /usr/bin/python3 -I ${script()} trash <path>... with the paths I approved. It moves them to the macOS Trash, where they can be restored, and refuses sessions that are open. Read a session's .jsonl only when its summary isn't enough, and only the part you need. Never delete or move anything any other way.`,
          ].join("\n\n");
          run("tab.new", { name: tr("Session cleanup"), folder: home(), argv: ["claude", prompt] });
        }
      } catch (e) {
        notify({ title: tr("Couldn't sum up the sessions"), body: String(e.message ?? e) });
      }
      this.briefing = false;
      cx.notify();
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
        const r = await helper(["trash", s.path]);
        if (r.skipped.length) throw new Error(r.skipped[0].error);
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
      this.loadLastTrash(cx);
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
    const meta = this.meta[s.id] ?? {};
    const hit = this.content?.hits[s.id];
    const picked = this.picked.has(s.id);
    const check = div().size(14).flex_none().rounded(4).border_1().border_color(s.live ? t.border : t.dim)
      .when(picked, (el) => el.bg(t.accent).border_color(t.accent))
      .when(Boolean(s.live), (el) => el.opacity(0.4).tooltip(tr("Open in Claude Code: can't be deleted")));
    const right = this.sort === "size" ? bytes(s.disk ?? s.size) : this.sort === "prompts" ? prompts(s.user) : ago(s.mtime);
    return v_flex().id(`cs-row-${s.id}`).flex_none().px(10).py(7).gap(3).rounded(7).cursor_pointer()
      .when(on && !this.cleaning, (el) => el.bg(t.selected))
      .when(!on || this.cleaning, (el) => el.hover((st) => st.bg(t.hover)))
      .on_click((_e, cx) => (this.cleaning ? this.pick(s, cx) : this.select(s.id, cx)))
      .child(h_flex().gap(7).items_center()
        .when(this.cleaning, (el) => el.child(check))
        .child(this.status(t, s.live) ?? div().w(7).flex_none())
        .when(Boolean(meta.pin), (el) => el.child(div().flex_none().text_size(11).text_color(t.accent).child("★")))
        .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(on ? t.foreground : t.muted)
          .child(s.title ?? tr("(untitled)")))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(right)))
      .child(h_flex().pl(14).gap(6).items_center().text_size(11).text_color(t.dim)
        .child(div().min_w(0).flex_shrink_1().truncate().child(base(s.cwd) || s.project))
        .when(Boolean(s.branch) && s.branch !== "HEAD", (el) => el.child(div().flex_none().max_w(110).truncate().child(`· ${s.branch}`)))
        .child(div().flex_1())
        .when(unfinished(s), (el) => el.child(div().flex_none().text_color(t.working ?? t.accent).child(tr(ENDINGS[s.ending]))))
        .when(!unfinished(s) && this.sort !== "prompts", (el) => el.child(div().flex_none().child(prompts(s.user)))))
      .when(Boolean(hit), (el) => el.child(div().pl(14).text_size(11).text_color(t.muted).line_height("15px")
        .child(`${tr("{n} matches", { n: String(hit.hits) })} · ${hit.snippets[0]?.text ?? ""}`)))
      .when(Boolean(meta.note), (el) => el.child(div().pl(14).text_size(11).text_color(t.muted).truncate().child(`✎ ${meta.note}`)));
  }

  // Rows, or rows under a heading per project when grouped.
  rows(t, list) {
    if (!this.grouped) return list.map((s) => this.row(t, s));
    const groups = new Map();
    for (const s of list) {
      const name = base(s.cwd) || s.project;
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name).push(s);
    }
    return [...groups].flatMap(([name, items]) => [
      h_flex().id(`cs-group-${name}`).flex_none().px(10).pt(8).pb(2).gap(6).text_size(11).text_color(t.dim)
        .child(div().flex_1().min_w(0).truncate().font_semibold().child(name))
        .child(div().flex_none().child(`${items.length} · ${bytes(items.reduce((a, s) => a + (s.disk ?? s.size), 0))}`)),
      ...items.map((s) => this.row(t, s)),
    ]);
  }

  // Cleanup: what's picked, quick picks, and the Trash with an inline confirm.
  // Ready-made picks: closed sessions (pinned or noted ones never) that match a rule.
  rules() {
    const kept = (s) => s.live || this.meta[s.id]?.pin || this.meta[s.id]?.note;
    const rows = this.visible().filter((s) => !kept(s));
    return [
      ["old", "Older than 30 days", rows.filter((s) => Date.now() - s.mtime > 30 * DAY)],
      ["empty", "No conversation", rows.filter((s) => s.ending === "empty")],
      ["gone", "Folder gone", rows.filter((s) => s.cwd && !s.folder)],
      ["short", "Short, no edits", rows.filter((s) => (s.user ?? 0) <= 2 && !s.editCount && !s.commitCount)],
    ];
  }

  loadLastTrash(cx) {
    cx.spawn(async (cx) => {
      this.lastTrash = await helper(["last-trash"]).catch(() => null);
      cx.notify();
    });
  }

  // The latest move to the Trash, back where it was.
  restoreLast(cx) {
    this.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await helper(["restore"]);
        notify({ title: tr("{n} sessions put back", { n: String(r.back.length) }),
          body: r.skipped.length ? tr("{n} skipped: {why}", { n: String(r.skipped.length), why: r.skipped[0].error }) : r.back.slice(0, 3).join(", ") });
      } catch (e) {
        notify({ title: tr("Couldn't put the sessions back"), body: String(e.message ?? e) });
      }
      this.busy = false;
      this.refresh(cx, true);
      this.loadLastTrash(cx);
    });
  }

  cleanupBar(t) {
    const chosen = this.sessions.filter((s) => this.picked.has(s.id));
    const size = chosen.reduce((a, s) => a + (s.disk ?? s.size), 0);
    const chip = (key, label, rows) => h_flex().id(`cs-rule-${key}`).h(22).px(8).items_center().rounded(11).text_size(11)
      .bg(t.raised).text_color(rows.length ? t.muted : t.dim)
      .when(rows.length > 0, (el) => el.cursor_pointer().hover((st) => st.text_color(t.foreground))
        .on_click((_e, cx) => { for (const s of rows) this.picked.add(s.id); this.confirmingMany = false; cx.notify(); }))
      .child(tr("{label} · {n}", { label: tr(label), n: String(rows.length) }));
    const last = this.lastTrash;
    return v_flex().flex_none().p(10).gap(8).border_t_1().border_color(t.border)
      .child(h_flex().gap(6).items_center().text_size(12)
        .child(div().flex_1().text_color(t.muted).child(tr("{n} picked · {size}", { n: String(chosen.length), size: bytes(size) })))
        .child(this.button(t, "cs-ask-cleanup", this.briefing ? tr("Preparing…") : tr("Ask Claude…"), (_e, cx) => this.askCleanup(cx),
          { disabled: this.briefing, tip: tr("Claude Code sorts the closed sessions into trash, keep and unsure, and moves only the ones you approve") }))
        .child(this.button(t, "cs-pick-none", tr("Clear"), (_e, cx) => { this.picked.clear(); this.confirmingMany = false; cx.notify(); }, { disabled: !chosen.length })))
      .child(h_flex().gap(5).flex_wrap().items_center()
        .child(div().text_size(11).text_color(t.dim).child(tr("Pick:")))
        .children(this.rules().map(([key, label, rows]) => chip(key, label, rows))))
      .child(this.confirmingMany
        ? h_flex().gap(6).items_center()
          .child(div().flex_1().text_size(12).text_color(t.foreground).child(tr("Move {n} sessions to the Trash?", { n: String(chosen.length) })))
          .child(this.button(t, "cs-many-no", tr("Cancel"), (_e, cx) => { this.confirmingMany = false; cx.notify(); }))
          .child(this.button(t, "cs-many-yes", this.busy ? tr("Moving…") : tr("Move to Trash"), (_e, cx) => this.trashPicked(cx), { danger: true, disabled: this.busy }))
        : this.button(t, "cs-many", tr("Move picked to Trash…"), (_e, cx) => { this.confirmingMany = true; cx.notify(); }, { danger: true, disabled: !chosen.length }))
      .when(Boolean(last), (el) => el.child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim)
          .child(tr("Last cleanup {when}: {n} sessions in the Trash", { when: ago(last.at * 1000), n: String(last.n) })))
        .child(this.button(t, "cs-restore", tr("Put back"), (_e, cx) => this.restoreLast(cx),
          { disabled: this.busy, tip: last.titles.join(" · ") }))));
  }

  list(t) {
    const rows = this.visible();
    const live = this.sessions.filter((s) => s.live).length;
    const todo = this.sessions.filter(unfinished).length;
    const pins = this.sessions.filter((s) => this.meta[s.id]?.pin).length;
    const disk = this.sessions.reduce((a, s) => a + (s.disk ?? s.size), 0);
    const chip = (id, label, on, onClick) => h_flex().id(id).h(22).px(8).items_center().rounded(11).text_size(11)
      .cursor_pointer().bg(on ? t.selected : t.raised).text_color(on ? t.foreground : t.muted)
      .hover((s) => s.text_color(t.foreground)).on_click(onClick).child(label);
    return v_flex().w(380).flex_none().h_full().min_h(0).border_r_1().border_color(t.border)
      .child(v_flex().flex_none().p(10).gap(8)
        .child(h_flex().items_center().gap(8)
          .child(div().flex_1().text_size(13).font_semibold().text_color(t.muted).child(tr("Sessions")))
          .child(div().id("cs-disk").text_size(11).text_color(t.dim).tooltip(tr("On disk, sub-agents and tool output included")).child(bytes(disk)))
          .child(div().id("cs-group").h(22).px(7).flex().items_center().rounded(6).text_size(11).cursor_pointer()
            .bg(this.grouped ? t.selected : t.background).text_color(this.grouped ? t.foreground : t.dim).hover((st) => st.text_color(t.foreground))
            .tooltip(tr("Group by project")).on_click((_e, cx) => { this.grouped = !this.grouped; localStorage.setItem("claude-sessions.grouped", this.grouped ? "1" : "0"); cx.notify(); })
            .child(tr("Projects")))
          .child(div().id("cs-clean").h(22).px(7).flex().items_center().rounded(6).text_size(11).cursor_pointer()
            .bg(this.cleaning ? t.selected : t.background).text_color(this.cleaning ? t.foreground : t.dim).hover((st) => st.text_color(t.foreground))
            .tooltip(tr("Pick sessions to move to the Trash")).on_click((_e, cx) => { this.cleaning = !this.cleaning; this.picked.clear(); this.confirmingMany = false; if (this.cleaning) this.loadLastTrash(cx); cx.notify(); })
            .child(tr("Clean up")))
          .child(div().id("cs-refresh").size(26).flex().items_center().justify_center().rounded(6).text_color(t.dim)
            .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tr("Refresh"))
            .on_click((_e, cx) => this.refresh(cx))
            .child(this.loading ? svg("mods/workspace-chrome/spinner.svg").size(13).spin(900) : div().text_size(14).child("↻"))))
        .child(h_flex().h(30).px(9).gap(6).items_center().rounded(7).bg(t.raised).border_1().border_color(t.input)
          .child(Input.new(this.input).flex_1().h_full().text_size(12.5).text_color(t.foreground))
          .when(this.searching, (el) => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).spin(900)))
          .when(!this.searching && this.filter.trim().length >= 2 && !this.content, (el) => el.child(div().id("cs-search-all").text_size(10.5).text_color(t.dim)
            .cursor_pointer().hover((st) => st.text_color(t.foreground)).on_click((_e, cx) => this.searchContent(cx))
            .tooltip(tr("Search everything said in every session")).child(tr("↵ all text")))))
        .when(Boolean(this.content), (el) => el.child(div().text_size(11).text_color(t.dim)
          .child(tr("Full text: {n} sessions mention “{query}”", { n: String(Object.keys(this.content.hits).length), query: this.content.query }))))
        .child(h_flex().gap(6).items_center().flex_wrap()
          .child(chip("cs-all", tr("All {n}", { n: this.sessions.length }), this.mode === "all", (_e, cx) => this.setMode("all", cx)))
          .child(chip("cs-live", tr("Open {n}", { n: live }), this.mode === "open", (_e, cx) => this.setMode("open", cx)))
          .child(chip("cs-todo", tr("To pick up {n}", { n: todo }), this.mode === "unfinished", (_e, cx) => this.setMode("unfinished", cx))
            .tooltip(tr("Closed while unanswered, interrupted, on an error or mid-task")))
          .when(pins > 0, (el) => el.child(chip("cs-pins", tr("Pinned {n}", { n: pins }), this.mode === "pinned", (_e, cx) => this.setMode("pinned", cx))))
          .child(div().flex_1())
          .children(SORTS.map(([k, l]) => div().id(`cs-sort-${k}`).text_size(11).cursor_pointer()
            .text_color(this.sort === k ? t.foreground : t.dim).hover((st) => st.text_color(t.foreground))
            .on_click((_e, cx) => { this.sort = k; cx.notify(); }).child(tr(l)))))
        .when(rows.length !== this.sessions.length, (el) => el.child(div().text_size(11).text_color(t.dim).child(tr("{n} match", { n: rows.length })))))
      .when(Boolean(this.error), (el) => el.child(div().px(12).py(6).text_size(12).text_color(t.blocked).child(this.error)))
      .child(v_flex().id("cs-list").flex_1().min_h(0).px(6).pb(8).gap(1).overflow_y_scrollbar()
        .when(!rows.length && !this.loading, (el) => el.child(div().p(12).text_size(12).text_color(t.dim)
          .child(this.sessions.length ? tr("No session matches.") : tr("No Claude Code sessions in ~/.claude/projects."))))
        .children(this.rows(t, rows)))
      .when(this.cleaning, (el) => el.child(this.cleanupBar(t)));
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
    const pane = this.paneOf(d ?? s);
    const pinned = Boolean(this.meta[s.id]?.pin);
    const hit = this.content?.hits[s.id];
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
          .child(pane
            ? this.button(t, "cs-goto", tr("Go to its tab"), () => run("tab.select", { id: pane.tab }), { primary: true, tip: tr("Open in Claude Code in this window") })
            : this.button(t, "cs-resume", tr("Resume in new tab"), () => this.resume(s), {
              primary: true, disabled: Boolean(live), tip: live ? tr("Already open in Claude Code (not in a Herdr tab)") : `claude --resume ${s.id}` }))
          .child(this.button(t, "cs-pin", pinned ? tr("Unpin") : tr("Pin"), (_e, cx) => this.setMeta(s.id, { pin: !pinned }, cx), { tip: tr("Pinned sessions stay at the top") }))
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
          .when(Boolean(live), (el) => el.child(this.fact(t, "Open", `${live.name ?? "Claude Code"} · ${statusLabel(live.status)} · pid ${live.pid}`))))
        .child(this.workView(t, s, d))
        .child(h_flex().h(28).px(9).items_center().rounded(7).bg(t.raised).border_1().border_color(t.input)
          .child(Input.new(this.noteInput).flex_1().h_full().text_size(12).text_color(t.foreground))))
      .when(Boolean(hit), (el) => el.child(h_flex().flex_none().px(14).py(6).gap(8).items_center().border_b_1().border_color(t.border).text_size(12)
        .child(div().flex_1().text_color(t.muted).child(this.matchesOnly
          ? tr("Showing the {n} messages that mention “{query}”", { n: String(d?.total ?? hit.hits), query: this.content.query })
          : tr("Whole conversation · “{query}” appears {n} times", { n: String(hit.hits), query: this.content.query })))
        .child(this.button(t, "cs-matches", this.matchesOnly ? tr("Whole conversation") : tr("Only matches"),
          (_e, cx) => { this.matchesOnly = !this.matchesOnly; this.shown = PAGE; this.load(s, cx); cx.notify(); }))))
      .child(v_flex().id(`cs-conv-${s.id}`).flex_1().min_h(0).p(14).gap(8).overflow_y_scrollbar()
        .when(Boolean(this.detailError), (el) => el.child(div().text_size(12).text_color(t.blocked).child(this.detailError)))
        .when(!d && !this.detailError, (el) => el.child(h_flex().gap(8).items_center().text_size(12).text_color(t.dim)
          .child(svg("mods/workspace-chrome/spinner.svg").size(12).spin(900)).child(tr("Reading the conversation…"))))
        .when(hidden > 0, (el) => el.child(h_flex().id("cs-earlier").flex_none().justify_center().py(6).rounded(7).text_size(12)
          .text_color(t.muted).cursor_pointer().hover((st) => st.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.shown += PAGE; cx.notify(); })
          .child(from > 0 ? tr("Show {n} earlier messages", { n: Math.min(PAGE, from) }) : tr("{n} earlier messages are not loaded", { n: hidden }))))
        .children(messages.slice(from).map((m, i) => this.message(t, m, (d?.total ?? messages.length) - messages.length + from + i))));
  }

  // What the session did and how it ended: from the list right away, files and commits once
  // the detail is read.
  workView(t, s, d) {
    const parts = [
      tr(ENDINGS[s.ending] ?? "Finished"),
      s.editCount ? tr("{n} files edited", { n: String(s.editCount) }) : null,
      s.commitCount ? tr("{n} commits", { n: String(s.commitCount) }) : null,
      s.errors ? tr("{n} tool errors", { n: String(s.errors) }) : null,
      s.interrupts ? tr("{n} interrupted", { n: String(s.interrupts) }) : null,
      s.compacts ? tr("{n} compactions", { n: String(s.compacts) }) : null,
    ].filter(Boolean);
    const files = d?.edits ?? [];
    const commits = d?.commits ?? [];
    const shownFiles = this.allFiles ? files : files.slice(0, 6);
    return v_flex().gap(6).p(10).rounded(8).bg(t.raised)
      .child(h_flex().gap(8).items_center().text_size(12)
        .child(div().flex_none().font_semibold().text_color(t.foreground).child(tr("What it did")))
        .child(div().flex_1().min_w(0).text_color(unfinished(s) ? (t.working ?? t.accent) : t.muted).child(parts.join(" · "))))
      .when(commits.length > 0, (el) => el.child(v_flex().gap(2)
        .children(commits.slice(-6).map((c, i) => h_flex().id(`cs-commit-${i}`).gap(8).text_size(11.5)
          .child(div().flex_none().text_color(t.dim).child(when(c.at).slice(5)))
          .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(c.message))))))
      .when(files.length > 0, (el) => el.child(v_flex().gap(1)
        .children(shownFiles.map((f, i) => div().id(`cs-file-${i}`).text_size(11.5).text_color(t.muted).truncate()
          .cursor_pointer().hover((st) => st.text_color(t.foreground)).tooltip(tr("Click to copy"))
          .on_click((_e, cx) => { cx.write_to_clipboard(f); notify({ title: tr("Copied"), body: f }); })
          .child(shortHome(f))))
        .when(files.length > 6, (el2) => el2.child(div().id("cs-files-more").text_size(11).text_color(t.dim).cursor_pointer()
          .hover((st) => st.text_color(t.foreground)).on_click((_e, cx) => { this.allFiles = !this.allFiles; cx.notify(); })
          .child(this.allFiles ? tr("Show fewer") : tr("{n} more files", { n: String(files.length - 6) }))))));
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
        .child(tab("insights", tr("Insights")))
        .child(tab("setup", tr("Setup"))))
      .child(this.view === "insights" ? insightsView(this, t)
        : this.view === "setup" ? setupView(this, t)
        : h_flex().flex_1().min_h(0).child(this.list(t)).child(this.detailView(t)));
  }
}
