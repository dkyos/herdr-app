// Each Herdr terminal's latest Claude prompt, for the agent rows and the pane headers.
// The Claude Code hook (claude/resume-hook.py, UserPromptSubmit) writes
// data/claude-prompt/<terminal>.json = {prompt, at, session}; this watches that folder and
// publishes the lot as shared "claude.prompts" ({terminal: {prompt, at}}), so the pane
// headers (sheet-pane-prompt) read it without a watch of their own.
// Only this computer's terminals: a remote agent's hook writes on its own machine.
import { appHome, readTextFile, shared, setShared, watchFolder } from "herdr";
import * as fs from "fs/promises";

export const PROMPTS_KEY = "claude.prompts";
const DIR = () => `${appHome()}/data/claude-prompt`;
const TERM = /^[A-Za-z0-9_-]+$/;

// {terminal: {prompt, at}} as last published; {} when none.
export function prompts() {
  const value = shared(PROMPTS_KEY);
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

// A local agent's latest prompt, or null (a remote address has a machine/ prefix).
export function promptFor(address) {
  return address && TERM.test(address) ? prompts()[address] ?? null : null;
}

async function read() {
  const out = {};
  for (const f of await fs.readdir(DIR()).catch(() => [])) {
    if (!f.endsWith(".json")) continue;
    const term = f.slice(0, -5);
    if (!TERM.test(term)) continue;
    try {
      const e = JSON.parse(await readTextFile(`${DIR()}/${f}`));
      if (e && typeof e.prompt === "string" && e.prompt) out[term] = { prompt: e.prompt, at: Number(e.at) || 0 };
    } catch {}
  }
  return out;
}

export class ClaudePrompts {
  constructor(cx, live) {
    if (!live) return;
    cx.spawn(async (cx) => {
      await fs.mkdir(DIR(), { recursive: true }).catch(() => {});
      for (;;) {
        // Watch first, then read: a prompt saved in between still wakes the next round.
        const watch = watchFolder(DIR());
        const next = await read();
        if (JSON.stringify(next) !== JSON.stringify(prompts())) setShared(PROMPTS_KEY, next);
        try {
          await watch;
        } catch {
          await cx.sleep(5000); // The watch was refused (too many): look again later.
        }
        await cx.sleep(150); // Let a burst of writes (tmp + rename) settle.
      }
    });
  }
}
