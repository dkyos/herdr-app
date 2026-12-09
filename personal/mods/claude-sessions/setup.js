// The Setup view: Claude Code's global setup (settings, CLAUDE.md, plugins, hooks, skills,
// commands, agents, MCP servers, permissions), how often each part was used, and what looks
// wrong. Every finding comes with its fix: a change config.py (next to this file) makes
// after a confirm (backed up, or kept to put back), or Claude Code asked in a new tab where
// it takes judgment. Words below are English keys; tr() shows them in the person's language.

import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { tr } from "herdr";
import { compact } from "./insights.js";

const KINDS = [["skill", "Skills"], ["command", "Commands"], ["agent", "Agents"]];

function size(n) {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function since(sec) {
  if (!sec) return tr("never");
  const days = Math.floor((Date.now() / 1000 - sec) / 86400);
  return days < 1 ? tr("today") : tr("{n}d ago", { n: String(days) });
}

// A finding's text: its English template with sizes and counts made readable.
export function findingText(f) {
  const v = { ...f.values };
  if (typeof v.size === "number") v.size = size(v.size);
  if (typeof v.tokens === "number") v.tokens = compact(v.tokens);
  if (f.code.startsWith("About {n} tokens") && typeof v.n === "number") v.n = compact(v.n);
  for (const k of Object.keys(v)) v[k] = String(v[k]);
  return tr(f.code, v);
}

function card(t, title, body, note) {
  return v_flex().flex_none().gap(10).p(14).rounded(10).bg(t.background).border_1().border_color(t.border)
    .child(h_flex().items_center().gap(8)
      .child(div().flex_1().text_size(13).font_semibold().text_color(t.foreground).child(title))
      .when(Boolean(note), (el) => el.child(div().text_size(11).text_color(t.dim).child(note))))
    .child(body);
}

function tag(t, text, tone) {
  const color = tone === "warn" ? (t.working ?? t.accent) : tone === "off" ? t.dim : t.muted;
  return div().flex_none().px(6).py(1).rounded(4).bg(t.raised).text_size(10.5).text_color(color).child(text);
}

const usageText = (x) => x.used
  ? tr("{n30} in 30 days · {n} in all · last {when}", { n30: String(x.used30), n: String(x.used), when: since(x.lastUsed) })
  : tr("never used");

// What a change will do, with Apply and Cancel, shown in place of its button.
function confirmRow(self, t, id, text, apply) {
  return h_flex().gap(6).items_center().p(8).rounded(7).bg(t.raised)
    .child(div().flex_1().text_size(12).text_color(t.foreground).child(text))
    .child(self.button(t, `${id}-no`, tr("Cancel"), (_e, cx) => { self.configConfirm = null; cx.notify(); }))
    .child(self.button(t, `${id}-yes`, self.configBusy ? tr("Applying…") : tr("Apply"), apply, { primary: true, disabled: self.configBusy }));
}

// Each kind of fix: its button and what its confirm says it will do.
const FIXES = {
  "plugin-off": [() => tr("Turn off plugin…"),
    (a) => tr("Turn off plugin {name} in ~/.claude/settings.json (backed up first). New Claude Code sessions start without it.", { name: a.name })],
  "hooks-off": [() => tr("Turn off hooks…"),
    (a) => tr("Take {n} hooks out of their settings file (backed up first; they can be put back here). New Claude Code sessions run without them.", { n: String(a.n) })],
  "prune-versions": [() => tr("Move old versions to the Trash…"),
    (a) => tr("Move {n} old versions of plugin {name} ({size}) to the Trash. The version in use stays.", { n: String(a.n), name: a.name, size: size(a.size) })],
  "market-update": [() => tr("Update marketplace…"),
    (a) => tr("Run claude plugin marketplace update {name}: it fetches the marketplace's latest plugin list. Installed plugins stay as they are until you update them.", { name: a.name })],
  "items-off": [() => tr("Put aside…"),
    (a) => tr("Move {n} unused skills, commands and agents out of ~/.claude into ~/.cache/herdr-claude-sessions/aside (they can be put back here). New sessions start without them.", { n: String(a.n) })],
  "items-on": [() => tr("Put back…"),
    (a) => tr("Move {n} skills, commands and agents back into ~/.claude.", { n: String(a.n) })],
  "mcp-off": [() => tr("Remove server…"),
    (a) => tr("Remove MCP server {name} from your user setup with claude mcp remove. Its settings are kept here to add it back. New sessions start without it.", { name: a.name })],
  "mcp-on": [() => tr("Put back…"),
    (a) => tr("Add {n} MCP servers back with claude mcp add-json.", { n: String(a.n) })],
  "perm-dedupe": [() => tr("Remove duplicates…"),
    (a) => tr("Keep one {rule} in each list of your settings files (backed up first).", { rule: a.name })],
  ask: [() => tr("Ask Claude…"),
    () => tr("Open Claude Code in a new tab to fix this with you. It explains first and changes nothing until you approve.")],
};

const fixKey = (f, i) => `${f.action.kind}:${i}:${(f.action.args ?? []).join(",")}`;

// The finding's fix: a button, then (in its place) the confirm with Apply and Cancel.
function actionFor(self, t, f, i) {
  const a = f.action;
  const fix = a && FIXES[a.kind];
  if (!fix || (a.kind !== "ask" && !a.args?.length)) return null;
  const id = `cfg-fix-${i}`;
  const key = fixKey(f, i);
  if (self.configConfirm === key) {
    return confirmRow(self, t, id, fix[1](a), (_e, cx) => {
      if (a.kind === "ask") {
        self.askClaude(a.prompt);
        self.configConfirm = null;
        cx.notify();
      } else self.configChange(a.args, cx);
    });
  }
  return self.button(t, id, fix[0](a), (_e, cx) => { self.configConfirm = key; cx.notify(); });
}

function findings(self, t, c) {
  if (!c.findings.length) return div().text_size(12).text_color(t.muted).child(tr("Nothing looks wrong."));
  return v_flex().gap(8).children(c.findings.map((f, i) => {
    const action = actionFor(self, t, f, i);
    const confirming = f.action && self.configConfirm === fixKey(f, i);
    return v_flex().id(`cfg-finding-${i}`).gap(6)
      .child(h_flex().gap(8).items_start()
        .child(div().flex_none().mt(5).size(7).rounded_full().bg(f.level === "warn" ? (t.working ?? t.accent) : t.dim))
        .child(div().flex_1().min_w(0).text_size(12.5).text_color(f.level === "warn" ? t.foreground : t.muted).child(findingText(f)))
        .when(Boolean(action) && !confirming, (el) => el.child(action)))
      .when(Boolean(action) && confirming, (el) => el.child(div().pl(15).child(action)));
  }));
}

function costTiles(t, c) {
  const tile = (label, n, sub) => v_flex().flex_1().min_w(120).gap(2).p(10).rounded(8).border_1().border_color(t.border)
    .child(div().text_size(11).text_color(t.dim).child(label))
    .child(div().text_size(18).font_semibold().text_color(t.foreground).child(compact(n)))
    .child(div().text_size(11).text_color(t.muted).truncate().child(sub));
  const n = (k) => c.items.filter((i) => i.active && i.kind === k && !i.source.startsWith("project:")).length;
  return h_flex().gap(8).flex_wrap()
    .child(tile(tr("Total"), c.cost.total, tr("tokens before every conversation")))
    .child(tile("CLAUDE.md", c.cost.memory, "~/.claude/CLAUDE.md"))
    .child(tile(tr("Skills"), c.cost.skills, tr("{n} names and descriptions", { n: String(n("skill")) })))
    .child(tile(tr("Agents"), c.cost.agents, tr("{n} names and descriptions", { n: String(n("agent")) })))
    .child(tile(tr("Commands"), c.cost.commands, tr("{n} names and descriptions", { n: String(n("command")) })));
}

function plugins(self, t, c) {
  if (!c.plugins.length) return div().text_size(12).text_color(t.dim).child(tr("No plugins."));
  return v_flex().gap(8).children(c.plugins.map((p, i) => {
    const key = `plugin:${p.key}`;
    const parts = [
      p.skills && tr("{n} skills", { n: String(p.skills) }), p.agents && tr("{n} agents", { n: String(p.agents) }),
      p.commands && tr("{n} commands", { n: String(p.commands) }), p.hooks && tr("{n} hooks", { n: String(p.hooks) }),
      p.mcp && tr("{n} MCP servers", { n: String(p.mcp) }), tr("about {n} tokens", { n: compact(p.tokens) }),
    ].filter(Boolean);
    const old = p.oldVersions.reduce((a, v) => a + v.size, 0);
    return v_flex().id(`cfg-plugin-${i}`).gap(5).p(10).rounded(8).border_1().border_color(t.border)
      .child(h_flex().gap(8).items_center()
        .child(div().flex_none().text_size(13).font_semibold().text_color(p.enabled ? t.foreground : t.dim).child(p.name))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(`@${p.market} · ${p.version ?? "?"}`))
        .child(tag(t, p.enabled ? tr("On") : tr("Off"), p.enabled ? null : "off"))
        .when(self.configConfirm !== key, (el) => el.child(self.button(t, `cfg-plugin-${i}-toggle`, p.enabled ? tr("Turn off…") : tr("Turn on…"),
          (_e, cx) => { self.configConfirm = key; cx.notify(); }))))
      .child(div().text_size(11.5).text_color(t.muted).child(parts.join(" · ")))
      .child(div().text_size(11.5).text_color(p.used ? t.muted : (t.working ?? t.accent)).child(usageText(p)))
      .when(old > 0, (el) => el.child(div().text_size(11).text_color(t.dim)
        .child(tr("Older versions in the cache: {versions} ({size})", { versions: p.oldVersions.map((v) => v.version).join(", "), size: size(old) }))))
      .when(self.configConfirm === key, (el) => el.child(confirmRow(self, t, `cfg-plugin-${i}`,
        p.enabled ? tr("Turn off plugin {name} in ~/.claude/settings.json (backed up first). New Claude Code sessions start without it.", { name: p.key })
          : tr("Turn on plugin {name} in ~/.claude/settings.json (backed up first).", { name: p.key }),
        (_e, cx) => self.configChange(["plugin", p.key, p.enabled ? "off" : "on"], cx))));
  }));
}

function hooks(self, t, c) {
  if (!c.hooks.length) return div().text_size(12).text_color(t.dim).child(tr("No hooks."));
  const sources = [...new Set(c.hooks.map((h) => h.source))];
  return v_flex().gap(12).children(sources.map((src) => v_flex().gap(6)
    .child(div().text_size(11.5).font_semibold().text_color(t.dim).child(src))
    .children(c.hooks.filter((h) => h.source === src).map((h) => {
      const key = `hook:${h.id}`;
      const gone = h.scripts.filter((s) => !s.exists);
      return v_flex().id(`cfg-hook-${h.id}`).gap(4).p(9).rounded(8).border_1().border_color(t.border).when(h.disabled || !h.active, (el) => el.opacity(0.6))
        .child(h_flex().gap(6).items_center()
          .child(div().flex_none().text_size(12.5).font_semibold().text_color(t.foreground).child(h.event))
          .when(Boolean(h.matcher), (el) => el.child(div().flex_none().text_size(11.5).text_color(t.muted).child(h.matcher)))
          .child(div().flex_1())
          .when(h.everyTool, (el) => el.child(tag(t, tr("every tool call"), "warn")))
          .when(Boolean(h.appMissing), (el) => el.child(tag(t, tr("{app} not installed", { app: h.appMissing }), "warn")))
          .when(gone.length > 0, (el) => el.child(tag(t, tr("script missing"), "warn")))
          .when(h.disabled, (el) => el.child(tag(t, tr("Off"), "off")))
          .when(!h.disabled && !h.active, (el) => el.child(tag(t, tr("plugin off"), "off")))
          .when(h.editable && self.configConfirm !== key, (el) => el.child(self.button(t, `cfg-hook-${h.id}-toggle`,
            h.disabled ? tr("Put back…") : tr("Turn off…"), (_e, cx) => { self.configConfirm = key; cx.notify(); }))))
        .child(div().id(`cfg-hook-${h.id}-cmd`).text_size(11).text_color(t.muted).truncate().tooltip(h.command).child(h.command))
        .when(self.configConfirm === key, (el) => el.child(confirmRow(self, t, `cfg-hook-${h.id}`,
          h.disabled ? tr("Put this hook back into {file} (backed up first).", { file: h.file })
            : tr("Take this hook out of {file} (backed up first; it can be put back here).", { file: h.file }),
          (_e, cx) => self.configChange([h.disabled ? "hooks-on" : "hooks-off", h.id], cx))));
    }))));
}

function items(self, t, c) {
  const kind = self.configKind ?? "skill";
  const unusedOnly = Boolean(self.configUnused);
  const rows = c.items.filter((i) => i.kind === kind && (!unusedOnly || (i.active && !i.used30)))
    .sort((a, b) => (b.active - a.active) || b.tokens - a.tokens);
  const shown = self.configAll ? rows : rows.slice(0, 25);
  const chip = (id, label, on, click) => h_flex().id(id).h(22).px(9).items_center().rounded(11).text_size(11)
    .cursor_pointer().bg(on ? t.selected : t.raised).text_color(on ? t.foreground : t.muted)
    .hover((s) => s.text_color(t.foreground)).on_click(click).child(label);
  return v_flex().gap(8)
    .child(h_flex().gap(6).flex_wrap()
      .children(KINDS.map(([k, l]) => chip(`cfg-kind-${k}`, `${tr(l)} ${c.items.filter((i) => i.kind === k).length}`, kind === k,
        (_e, cx) => { self.configKind = k; self.configAll = false; cx.notify(); })))
      .child(div().w(8))
      .child(chip("cfg-unused", tr("Unused in 30 days"), unusedOnly, (_e, cx) => { self.configUnused = !unusedOnly; cx.notify(); })))
    .child(h_flex().px(8).gap(8).text_size(10.5).text_color(t.dim)
      .child(div().flex_1().child(tr("Name")))
      .child(div().w(150).flex_none().child(tr("From")))
      .child(div().w(60).flex_none().text_right().child(tr("Tokens")))
      .child(div().w(200).flex_none().text_right().child(tr("Used"))))
    .children(shown.map((i, n) => h_flex().id(`cfg-item-${kind}-${n}`).px(8).py(4).gap(8).rounded(6).items_center()
      .hover((s) => s.bg(t.hover)).tooltip(i.description || i.name).when(!i.active, (el) => el.opacity(0.5))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(i.name))
      .child(div().w(150).flex_none().truncate().text_size(11).text_color(t.dim).child(i.source.split("@")[0]))
      .child(div().w(60).flex_none().text_right().text_size(11.5).text_color(t.muted).child(compact(i.tokens)))
      .child(div().w(200).flex_none().text_right().truncate().text_size(11).text_color(i.used ? t.muted : t.dim)
        .child(i.used ? `${i.used30} / ${i.used} · ${since(i.lastUsed)}` : tr("never used")))))
    .when(rows.length > 25, (el) => el.child(div().id("cfg-items-more").text_size(11).text_color(t.dim).cursor_pointer()
      .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => { self.configAll = !self.configAll; cx.notify(); })
      .child(self.configAll ? tr("Show fewer") : tr("{n} more", { n: String(rows.length - 25) }))))
    .when(!rows.length, (el) => el.child(div().text_size(12).text_color(t.dim).child(tr("None."))));
}

function servers(t, c) {
  if (!c.mcp.length) return div().text_size(12).text_color(t.dim).child(tr("No MCP servers in the files read."));
  return v_flex().gap(6).children(c.mcp.map((s, i) => v_flex().id(`cfg-mcp-${i}`).gap(3).p(9).rounded(8).border_1().border_color(t.border)
    .when(!s.active, (el) => el.opacity(0.6))
    .child(h_flex().gap(8).items_center()
      .child(div().flex_none().text_size(12.5).font_semibold().text_color(t.foreground).child(s.name))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(`${s.type} · ${s.source.split("@")[0]}`))
      .child(div().flex_1())
      .when(s.commandFound === false, (el) => el.child(tag(t, tr("command missing"), "warn"))))
    .child(div().text_size(11).text_color(t.muted).truncate().child(s.target))
    .when(s.envKeys.length + s.headerKeys.length > 0, (el) => el.child(div().text_size(11).text_color(t.dim)
      .child(tr("Values hidden: {keys}", { keys: [...s.envKeys, ...s.headerKeys].join(", ") }))))
    .child(div().text_size(11).text_color(s.used ? t.muted : t.dim).child(usageText(s)))));
}

function permissions(t, c) {
  const p = c.permissions;
  const lists = ["deny", "ask", "allow"];
  return v_flex().gap(8)
    .child(div().text_size(12).text_color(t.muted).child(tr("Default mode: {mode}", { mode: p.defaultMode ?? "default" })))
    .children(lists.map((l) => {
      const rules = p.rules.filter((r) => r.list === l);
      if (!rules.length) return null;
      return v_flex().gap(4)
        .child(div().text_size(11.5).font_semibold().text_color(t.dim).child(`${l} · ${rules.length}`))
        .child(h_flex().gap(4).flex_wrap().children(rules.map((r, i) => div().id(`cfg-perm-${l}-${i}`).px(6).py(2).rounded(5)
          .bg(t.raised).text_size(11).text_color(t.muted).tooltip(r.source).child(r.rule))));
    }).filter(Boolean));
}

function files(self, t, c) {
  const row = (id, label, path, sub) => h_flex().id(id).gap(8).px(8).py(5).rounded(6).items_center().cursor_pointer()
    .hover((s) => s.bg(t.hover)).tooltip(tr("Open the file")).on_click(() => self.openFile(path))
    .child(div().w(110).flex_none().text_size(11).text_color(t.dim).child(label))
    .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(path.replace(/^\/Users\/[^/]+/, "~")))
    .child(div().flex_none().text_size(11).text_color(t.muted).child(sub));
  return v_flex().gap(2)
    .children(c.files.map((f, i) => row(`cfg-file-${i}`, f.scope, f.path, size(f.size))))
    .children(c.memory.map((m, i) => row(`cfg-mem-${i}`, `CLAUDE.md · ${m.scope}`, m.path,
      tr("{lines} lines · about {n} tokens", { lines: String(m.lines), n: compact(m.tokens) }))))
    .when(Boolean(c.statusLine), (el) => el.child(div().px(8).pt(4).text_size(11).text_color(t.dim).truncate()
      .child(tr("Status line: {command}", { command: c.statusLine.command }))));
}

export function setupView(self, t) {
  const c = self.config;
  const head = h_flex().flex_none().px(16).py(10).gap(8).items_center().border_b_1().border_color(t.border)
    .child(div().flex_1().text_size(11.5).text_color(t.dim).child(c
      ? tr("Global setup in ~/.claude, plus the projects of the {n} open sessions", { n: String(c.folders.length) })
      : ""))
    .child(self.button(t, "cfg-refresh", tr("Refresh"), (_e, cx) => self.loadConfig(cx), { disabled: self.configLoading }))
    .child(self.button(t, "cfg-review", tr("Review with Claude"), () => self.reviewSetup(), {
      primary: true, disabled: !c, tip: tr("Opens Claude Code in a new tab with these findings; it proposes changes and makes none without your OK") }));
  if (self.configError) return v_flex().size_full().child(head).child(div().p(16).text_size(12).text_color(t.blocked).child(self.configError));
  if (!c) return v_flex().size_full().child(head).child(div().p(16).text_size(12).text_color(t.dim).child(tr("Reading the setup…")));
  const warn = c.findings.filter((f) => f.level === "warn").length;
  return v_flex().size_full().min_h(0)
    .child(head)
    .child(v_flex().id("setup-body").flex_1().min_h(0).p(16).gap(14).overflow_y_scrollbar()
      .child(card(t, tr("Checks"), findings(self, t, c), warn ? tr("{n} to look at", { n: String(warn) })
        : c.findings.length ? tr("{n} suggestions", { n: String(c.findings.length) }) : tr("all fine")))
      .child(card(t, tr("Context cost"), costTiles(t, c), tr("estimated; what ~/.claude and plugins load in every conversation")))
      .child(card(t, tr("Plugins"), plugins(self, t, c), tr("changes apply to new sessions")))
      .child(card(t, tr("Hooks"), hooks(self, t, c), tr("by where they are set")))
      .child(card(t, tr("Skills, commands and agents"), items(self, t, c), tr("used: last 30 days / all")))
      .child(h_flex().gap(14).items_start()
        .child(div().flex_1().min_w(0).child(card(t, tr("MCP servers"), servers(t, c))))
        .child(div().flex_1().min_w(0).child(card(t, tr("Permissions"), permissions(t, c), tr("hover a rule for its file")))))
      .child(card(t, tr("Files"), files(self, t, c), tr("click to open")))
      .child(div().text_size(11).text_color(t.dim)
        .child(tr("Use counts come from the session files in ~/.claude/projects. Credential files are never read; env and header values are never shown."))));
}
