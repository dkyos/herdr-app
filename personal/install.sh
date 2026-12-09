#!/bin/sh
# Installs the personal Herdr layout and mods on this Mac and sets up the Claude usage
# reading for the sidebar. Safe to run again: it updates the copies and leaves a status
# line that's already set up alone.
#
# --mods-only updates just the mods and their words, as scripts/install-macos does after
# installing the app: the layout copy, the status line and the current layout stay as they are.
set -e
here=$(cd "$(dirname "$0")" && pwd)
app="$HOME/.config/herdr-app"
claude="$HOME/.claude"
mods_only=
[ "${1-}" = --mods-only ] && mods_only=1

# A copy edited in place and not yet brought back here is kept under backup/<time>/ before
# it is replaced, so installing the app mid-edit loses nothing.
backup="$app/backup/$(date +%Y%m%d-%H%M%S)"
kept=
put() { # put <file> <dir>
  dst="$2/$(basename "$1")"
  if [ -f "$dst" ] && ! cmp -s "$1" "$dst"; then
    rel=${dst#"$app"/}
    mkdir -p "$backup/$(dirname "$rel")"
    cp "$dst" "$backup/$rel"
    kept=1
  fi
  cp "$1" "$2/"
}
mkdir -p "$app/mods"
for m in sheet-side-tabs claude-sessions; do
  mkdir -p "$app/mods/$m"
  for f in "$here/mods/$m/"*.js "$here/mods/$m/mod.json" "$here/mods/$m/"*.py; do
    if [ -f "$f" ]; then put "$f" "$app/mods/$m"; fi
  done
done
# The personal mods' words in other languages (the app's own catalogs ship with it).
mkdir -p "$app/i18n"
for f in "$here/i18n/"*.json; do put "$f" "$app/i18n"; done
if [ -n "$kept" ]; then echo "Kept the copies that differed from this checkout in $backup"; fi
if [ -n "$mods_only" ]; then
  echo "Updated the personal mods and their words in $app"
  exit 0
fi
mkdir -p "$app/layouts"
cp "$here/layouts/main-tabs.json" "$app/layouts/"
echo "Copied the layout and mods to $app"

# The Claude usage reading: Claude Code gives rate_limits only to its status line.
mkdir -p "$claude" "$HOME/.cache/claude-usage"
cp "$here/claude/usage-statusline.sh" "$claude/herdr-usage-statusline.sh"
cp "$here/claude/usage-history.sh" "$claude/herdr-usage-history.sh"
cp "$here/claude/usage-save.sh" "$claude/herdr-usage-save.sh"
chmod +x "$claude/herdr-usage-statusline.sh"
/usr/bin/python3 -I - "$claude/settings.json" "$HOME/.cache/claude-usage/next-command" <<'PY'
import json, os, sys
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
if os.path.exists(path):
    os.replace(path, path + ".before-herdr-usage")
    print("Saved the old settings as", path + ".before-herdr-usage")
settings["statusLine"] = {**line, "type": "command", "command": wrapper}
with open(path, "w", encoding="utf-8") as f:
    json.dump(settings, f, indent=2, ensure_ascii=False)
    f.write("\n")
print("Status line now saves the reading" + (" and then runs: " + cmd if cmd else ""))
PY

if command -v herdr-app >/dev/null 2>&1; then
  herdr-app do layout.switch '{"name":"main-tabs"}' >/dev/null 2>&1 && echo "Switched Herdr to the main-tabs layout" ||
    echo "Open Herdr and press ctrl-shift-l to pick the main-tabs layout"
fi
echo "Send Claude Code a message (a subscription login); the sidebar shows the limits after its reply."
