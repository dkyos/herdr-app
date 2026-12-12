// Chrome beside Herdr: Herdr takes the left half of its screen (window.tile) and a new Chrome
// window the right; when that window closes, a small watcher (watch.sh) gives Herdr its space
// back (window.untile). Shared by the dialog (main.js) and terminal links (link.js).
//
// Shared state: "side-browser" = {window: Chrome's window id} while one is open,
// "side-browser.recent" = the last URLs opened, newest first,
// "side-browser.links" = false to leave terminal links to the default browser.

import { appHome, exec, home, run, setShared, shared, window } from "herdr";

const dir = () => `${appHome()}/mods/side-browser`;
const state = () => `${home()}/.cache/herdr-side-browser/window`;
const osa = (...args) => exec("/usr/bin/osascript", [`${dir()}/chrome.applescript`, ...args], { timeout: 20000 });

export const linksOn = () => shared("side-browser.links") !== false;
export const recent = () => (Array.isArray(shared("side-browser.recent")) ? shared("side-browser.recent") : []);
export const current = () => (window()?.tiled ? shared("side-browser")?.window ?? null : null);

// "example.com" -> "https://example.com"; anything with a scheme stays; text that isn't a
// host becomes a Google search.
export function toUrl(text) {
  const s = text.trim();
  if (!s) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s;
  if (/^(localhost|[\w-]+(\.[\w-]+)+)(:\d+)?(\/\S*)?$/i.test(s)) return `${/^localhost/i.test(s) ? "http" : "https"}://${s}`;
  return `https://www.google.com/search?q=${encodeURIComponent(s)}`;
}

// Opens the URL beside Herdr; an error message when it couldn't.
export async function openBeside(url) {
  setShared("side-browser.recent", [url, ...recent().filter(u => u !== url)].slice(0, 8));
  run("window.tile", { side: "left" });
  const r = await osa("open", url);
  const id = r.stdout.trim();
  if (r.code !== 0 || !/^\d+$/.test(id)) {
    run("window.untile");
    return /-1743|not allowed|authori/i.test(r.stderr)
      ? "macOS didn't let Herdr control Chrome: allow it in System Settings → Privacy & Security → Automation."
      : (r.stderr.trim().split("\n").pop() || "Chrome didn't open.");
  }
  setShared("side-browser", { window: Number(id) });
  const herdr = `${home()}/.local/bin/herdr-app`;
  // Detached, so it outlives this call; it ends itself once the window closes or another opens.
  // Only the watcher goes to the background, its output away from this call's pipes, or the
  // call would wait for it (and kill it at the timeout).
  await exec("/bin/sh", ["-c", 'mkdir -p "$(dirname "$2")" && printf %s "$1" > "$2" || exit 1\nnohup /bin/sh "$0" "$1" "$2" "$3" </dev/null >/dev/null 2>&1 &',
    `${dir()}/watch.sh`, id, state(), herdr], { timeout: 5000 });
  return null;
}

export const focusBeside = (id) => osa("focus", String(id));

// Closing the window is the end: the watcher sees it go and gives Herdr its space back.
export async function closeBeside(id) {
  const r = await osa("close", String(id));
  if (r.stdout.trim() !== "true") run("window.untile");
}
