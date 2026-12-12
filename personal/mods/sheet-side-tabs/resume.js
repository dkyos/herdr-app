// Brings Claude Code chats back after a restart. A restart ends every program, and Herdr
// brings each pane back as a bare shell in its last folder. ~/.claude/herdr-resume-hook.py
// (a Claude Code hook) keeps data/claude-resume/<terminal>.json: which session runs in which
// terminal. Once per boot this types `claude --resume <id>` into each saved terminal that is
// live and at a shell; busy terminals are left alone, entries for terminals that are gone
// are dropped. A button by the agents heading says how many chats would come back, and
// "Resumed N" for a while after a pass; a click runs a pass now.
// Adapted from jordanlyall/herdr-claude-resume (MIT, Copyright (c) 2026 Jordan Lyall).

import { div } from "gpui-kit";
import { exec, hc, home, appHome, readTextFile, shared, setShared, tr, window } from "herdr";
import * as fs from "fs/promises";

const DIR = () => `${appHome()}/data/claude-resume`;
const SHELLS = new Set(["zsh", "-zsh", "bash", "-bash", "fish", "-fish", "sh", "-sh"]);
const BOOT_KEY = "claude-resume.boot";
const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHOW_RESUMED_MS = 10 * 60 * 1000;

const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const json = (r) => { try { return r?.code === 0 ? JSON.parse(r.stdout) : null; } catch { return null; } };

async function bootTime() {
  const r = await exec("sysctl", ["-n", "kern.boottime"]).catch(() => null);
  return r?.stdout.match(/sec = (\d+)/)?.[1] ?? null;
}

// Without the hook nothing is saved, and "0 chats" would look fine.
async function hookInstalled() {
  const s = await readTextFile(`${home()}/.claude/settings.json`).catch(() => null);
  return Boolean(s?.includes("herdr-resume-hook.py"));
}

async function entries() {
  const out = [];
  for (const f of await fs.readdir(DIR()).catch(() => [])) {
    if (!f.endsWith(".json")) continue;
    try {
      const e = JSON.parse(await readTextFile(`${DIR()}/${f}`));
      if (e && typeof e === "object") out.push({ ...e, term: f.slice(0, -5), file: `${DIR()}/${f}` });
    } catch {}
  }
  return out;
}

async function liveTerminals() {
  const ls = json(await hc(["ls", "--json"]).catch(() => null));
  if (!Array.isArray(ls?.terminals)) return null;
  return new Map(ls.terminals.filter((t) => t.state === "live").map((t) => [t.address, t]));
}

// One pass: the places ("space / tab") of the chats it resumed.
async function pass() {
  const live = await liveTerminals();
  if (!live) return null;
  const done = [];
  for (const e of await entries()) {
    const t = live.get(e.term);
    if (!SESSION.test(e.session ?? "")) continue; // typed into a shell: session ids only
    if (!t) { await fs.unlink(e.file).catch(() => {}); continue; }
    if (t.agent === "claude-code") continue;
    const fg = json(await hc(["get", e.term, "--json"]).catch(() => null))?.foreground?.name ?? "";
    if (!SHELLS.has(fg)) continue;
    if (e.transcript && (await exec("test", ["-f", String(e.transcript)]).catch(() => null))?.code !== 0) continue;
    const cwd = typeof e.cwd === "string" && e.cwd ? quote(e.cwd) : "~";
    await hc(["send", e.term, `cd ${cwd} && claude --resume ${e.session}`]).catch(() => null);
    done.push(t.where || e.term);
  }
  return done;
}

export class ClaudeResume {
  constructor(cx, live) {
    this.saved = 0;
    this.resumed = null;
    this.resumedAt = 0;
    this.busy = false;
    this.hook = true;
    if (!live) return;
    this.count(cx);
    cx.timer.every(30000, (cx) => { if (window()?.visible) this.count(cx); });
    cx.spawn(async (cx) => {
      const boot = await bootTime();
      if (!boot || shared(BOOT_KEY) === boot) return;
      // Taken before waiting, so a second window doesn't run the same pass.
      setShared(BOOT_KEY, boot);
      // First start after a boot: wait for herdr-core to bring the terminals back.
      for (let i = 0; i < 60 && !(await liveTerminals())?.size; i++) await cx.sleep(2000);
      await cx.sleep(3000);
      await this.run(cx);
    });
  }

  count(cx) {
    cx.spawn(async (cx) => {
      [this.saved, this.hook] = [(await entries()).length, await hookInstalled()];
      if (this.resumed && Date.now() - this.resumedAt > SHOW_RESUMED_MS) this.resumed = null;
      cx.notify();
    });
  }

  async run(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.notify();
    const done = await pass();
    this.busy = false;
    if (done?.length) { this.resumed = done; this.resumedAt = Date.now(); }
    this.saved = (await entries()).length;
    cx.notify();
  }

  click(cx) {
    if (this.resumed) { this.resumed = null; cx.notify(); return; }
    cx.spawn(async (cx) => this.run(cx));
  }

  // "↻ 3" by the agents heading; amber "↻ !" when the hook isn't set up.
  render(t) {
    const n = this.resumed?.length ?? 0;
    const [label, color, tip] =
      this.busy ? ["↻ …", t.dim, tr("Typing claude --resume into panes at a bare shell…")]
      : n ? [`↻ ${n}`, t.accent, `${tr("Resumed {n} Claude chats:", { n })}\n${this.resumed.join("\n")}\n\n${tr("Click to dismiss.")}`]
      : !this.hook ? ["↻ !", t.blocked, tr("Claude chats aren't saved for a restart: the hook isn't in ~/.claude/settings.json. Run personal/install.sh to add it.")]
      : [`↻ ${this.saved}`, t.dim, `${tr("{n} Claude chats come back after a restart.", { n: this.saved })}\n${tr("Click to resume any sitting at a bare shell now.")}`];
    return div().id("sheet-claude-resume").flex_none().h(26).px(6).rounded(7).flex().items_center()
      .text_size(11.5).text_color(color).cursor_pointer().tooltip(tip)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => this.click(cx))
      .child(label);
  }
}
