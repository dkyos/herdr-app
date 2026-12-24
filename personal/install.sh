#!/bin/sh
# Installs the personal Herdr layout and mods on this Mac and sets up the Claude usage
# reading for the sidebar. Safe to run again: it updates the copies and leaves a status
# line that's already set up alone.
#
# scripts/install-macos runs it after installing the app. --mods-only updates just the mods,
# their words and the Claude scripts: the layout copy, the status line and the current layout
# stay as they are.
set -e
here=$(cd "$(dirname "$0")" && pwd)
app="$HOME/.config/herdr-app"
claude="$HOME/.claude"
mods_only=
[ "${1-}" = --mods-only ] && mods_only=1

# A copy edited in place and not yet brought back here is kept under backup/<time>/ before
# it is replaced, so installing the app mid-edit loses nothing. .installed/ holds what was
# installed last: a live copy still equal to it is only out of date, not edited.
backup="$app/backup/$(date +%Y%m%d-%H%M%S)"
kept=
put() { # put <file> <dir>
  dst="$2/$(basename "$1")"
  rel=${dst#"$app"/}
  last="$app/.installed/$rel"
  if [ -f "$dst" ] && ! cmp -s "$1" "$dst" && ! cmp -s "$dst" "$last" 2>/dev/null; then
    mkdir -p "$backup/$(dirname "$rel")"
    cp "$dst" "$backup/$rel"
    kept=1
  fi
  cp "$1" "$2/"
  mkdir -p "$(dirname "$last")"
  cp "$1" "$last"
}
mkdir -p "$app/mods"
for m in sheet-side-tabs sheet-pane-prompt claude-sessions better-search side-browser browser vault; do
  mkdir -p "$app/mods/$m"
  # mod.json first: a mod that shows up before its manifest is opened as a layout block,
  # not as the popup its manifest describes.
  for f in "$here/mods/$m/mod.json" "$here/mods/$m/mod.schema.json" "$here/mods/$m/"*.js "$here/mods/$m/"*.py \
      "$here/mods/$m/"*.sh "$here/mods/$m/"*.applescript "$here/mods/$m/"*.svg "$here/mods/$m/"*.html; do
    if [ -f "$f" ]; then put "$f" "$app/mods/$m"; fi
  done
done
# The vault's web page editor of earlier versions; the app has its own now.
rm -f "$app/mods/vault/live.html"
# The personal mods' words in other languages (the app's own catalogs ship with it).
mkdir -p "$app/i18n"
for f in "$here/i18n/"*.json; do put "$f" "$app/i18n"; done
if [ -n "$kept" ]; then echo "Kept the copies edited in place in $backup"; fi

# Keys Herdr leaves free: cmd-alt-p opens Better Search, cmd-alt-b shows or hides the
# browser panel. A key
# already set there stays.
/usr/bin/python3 -I - "$app/keys.json" <<'PY'
import json, os, shutil, sys, tempfile
path = sys.argv[1]
keys = {}
if os.path.exists(path):
    with open(path, encoding="utf-8") as f:
        keys = json.load(f)
glob = keys.setdefault("global", {})
wanted = [("cmd-alt-p", "mod.open:better-search", "Better Search"), ("cmd-alt-b", "browser.panel", "the browser panel")]
# cmd-alt-b first split in a browser pane; it shows the side panel's browser now.
if isinstance(glob, dict) and glob.get("cmd-alt-b") == "browser.new":
    del glob["cmd-alt-b"]
added = [w for w in wanted if isinstance(glob, dict) and w[0] not in glob]
if not added:
    sys.exit(0)
for key, command, _ in added:
    glob[key] = command
real = os.path.realpath(path)
if os.path.exists(real):
    shutil.copy2(real, path + ".before-personal-keys")
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(real), prefix=".keys.", suffix=".tmp")
try:
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(keys, f, indent=2, ensure_ascii=False)
        f.write("\n")
    if os.path.exists(real):
        shutil.copymode(real, tmp)
    os.replace(tmp, real)
except BaseException:
    os.unlink(tmp)
    raise
for key, _, what in added:
    print(f"Bound {key} to {what}")
PY

# The scripts that save Claude Code's plan-limit reading, updated with the mods (a status
# line of your own may call them directly).
mkdir -p "$claude" "$HOME/.cache/claude-usage"
cp "$here/claude/usage-statusline.sh" "$claude/herdr-usage-statusline.sh"
cp "$here/claude/usage-history.sh" "$claude/herdr-usage-history.sh"
cp "$here/claude/usage-save.sh" "$claude/herdr-usage-save.sh"
chmod +x "$claude/herdr-usage-statusline.sh"

# The hook that remembers which Claude chat runs in which Herdr terminal, so the sidebar can
# resume them after a restart, and each terminal's latest prompt for the agent rows and pane
# headers. Added to the SessionStart, SessionEnd and UserPromptSubmit hooks once, next to
# any already there; settings.json is backed up first and replaced in one step.
cp "$here/claude/resume-hook.py" "$claude/herdr-resume-hook.py"
/usr/bin/python3 -I - "$claude/settings.json" <<'PY'
import json, os, shutil, sys, tempfile
path = sys.argv[1]
command = "/usr/bin/python3 -I ~/.claude/herdr-resume-hook.py"
settings = {}
if os.path.exists(path):
    with open(path, encoding="utf-8") as f:
        settings = json.load(f)
hooks = settings.get("hooks")
if hooks is None:
    hooks = {}
if not isinstance(hooks, dict):
    print("Left settings.json alone: its hooks aren't an object")
    sys.exit(0)
changed = False
for event in ("SessionStart", "SessionEnd", "UserPromptSubmit"):
    groups = hooks.get(event) or []
    if not isinstance(groups, list):
        print("Left settings.json alone: hooks." + event + " isn't a list")
        sys.exit(0)
    if any("herdr-resume-hook" in str(h.get("command", "")) for g in groups if isinstance(g, dict)
           for h in (g.get("hooks") or []) if isinstance(h, dict)):
        continue
    groups.append({"hooks": [{"type": "command", "command": command, "timeout": 5}]})
    hooks[event] = groups
    changed = True
if not changed:
    sys.exit(0)
settings["hooks"] = hooks
real = os.path.realpath(path)
if os.path.exists(real):
    shutil.copy2(real, path + ".before-herdr-resume")
    print("Saved the old settings as", path + ".before-herdr-resume")
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(real), prefix=".settings.", suffix=".tmp")
try:
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(settings, f, indent=2, ensure_ascii=False)
        f.write("\n")
    if os.path.exists(real):
        shutil.copymode(real, tmp)
    os.replace(tmp, real)
except BaseException:
    os.unlink(tmp)
    raise
print("Claude chats in Herdr terminals are now remembered for a restart")
PY
if [ -n "$mods_only" ]; then
  echo "Updated the personal mods, their words and the usage scripts"
  exit 0
fi
mkdir -p "$app/layouts"
kept=
put "$here/layouts/main-tabs.json" "$app/layouts"
if [ -n "$kept" ]; then echo "Kept the layout edited in place in $backup"; fi
echo "Copied the layout and mods to $app"

# The Claude usage reading: Claude Code gives rate_limits only to its status line. The
# status line you had is kept in ~/.claude/herdr-usage-next-command (not the cache, which
# may be cleared) and run after the reading is saved.
old_next="$HOME/.cache/claude-usage/next-command"
if [ -f "$old_next" ] && [ ! -f "$claude/herdr-usage-next-command" ]; then
  cp "$old_next" "$claude/herdr-usage-next-command"
fi
/usr/bin/python3 -I - "$claude/settings.json" "$claude/herdr-usage-next-command" <<'PY'
import json, os, shutil, sys, tempfile
path, nxt = sys.argv[1], sys.argv[2]
wrapper = "sh ~/.claude/herdr-usage-statusline.sh"
settings = {}
if os.path.exists(path):
    with open(path, encoding="utf-8") as f:
        settings = json.load(f)
line = settings.get("statusLine") or {}
cmd = line.get("command", "") if line.get("type") == "command" else ""
if "herdr-usage-statusline" in cmd:
    print("Status line already set up")
    sys.exit(0)
# A status line script that saves the reading itself needs no wrapper.
script = cmd.split()[-1] if cmd else ""
script = os.path.expanduser(script)
if script and os.path.isfile(script) and any(s in open(script, errors="replace").read() for s in (".cache/claude-usage", "herdr-usage-save")):
    print("Status line already saves the reading:", script)
    sys.exit(0)
with open(nxt, "w", encoding="utf-8") as f:
    f.write(cmd)
# Written through a link (a dotfiles repo) and replaced in one step, so Claude Code never
# reads a half-written file.
real = os.path.realpath(path)
if os.path.exists(real):
    shutil.copy2(real, path + ".before-herdr-usage")
    print("Saved the old settings as", path + ".before-herdr-usage")
settings["statusLine"] = {**line, "type": "command", "command": wrapper}
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(real), prefix=".settings.", suffix=".tmp")
try:
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(settings, f, indent=2, ensure_ascii=False)
        f.write("\n")
    if os.path.exists(real):
        shutil.copymode(real, tmp)
    os.replace(tmp, real)
except BaseException:
    os.unlink(tmp)
    raise
print("Status line now saves the reading" + (" and then runs: " + cmd if cmd else ""))
PY

if command -v herdr-app >/dev/null 2>&1; then
  # Switching to the layout already shown changes nothing: step away first so the new
  # copy of main-tabs.json is read.
  if herdr-app status 2>/dev/null | grep -q '"layout": "main-tabs"'; then
    herdr-app do layout.switch '{"name":"main"}' >/dev/null 2>&1 || true
  fi
  herdr-app do layout.switch '{"name":"main-tabs"}' >/dev/null 2>&1 && echo "Switched Herdr to the main-tabs layout (reloaded)" ||
    echo "Open Herdr and press ctrl-shift-l to pick the main-tabs layout"
fi
echo "Send Claude Code a message (a subscription login); the sidebar shows the limits after its reply."
