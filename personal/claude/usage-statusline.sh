#!/bin/sh
# Claude Code status line wrapper: keeps Claude Code's latest plan-limit reading
# (rate_limits: 5-hour and weekly) in ~/.cache/claude-usage/usage.json for Herdr's
# sidebar, then hands the same input to the status line you had before, if any
# (its command is kept in ~/.cache/claude-usage/next-command by install.sh).
input=$(cat)
dir="$HOME/.cache/claude-usage"
mkdir -p "$dir"
tmp="$dir/usage.$$.tmp"
if command -v jq >/dev/null 2>&1; then
  printf '%s' "$input" | jq -ce 'select(.rate_limits | type == "object")
    | {rate_limits, model: .model.display_name, session_id, at: (now | floor)}' > "$tmp" 2>/dev/null &&
    mv -f "$tmp" "$dir/usage.json"
elif xcode-select -p >/dev/null 2>&1; then
  printf '%s' "$input" | /usr/bin/python3 -I -c '
import json, sys, time
d = json.load(sys.stdin)
if isinstance(d.get("rate_limits"), dict):
    print(json.dumps({"rate_limits": d["rate_limits"], "model": (d.get("model") or {}).get("display_name"),
                      "session_id": d.get("session_id"), "at": int(time.time())}))
else:
    sys.exit(1)' > "$tmp" 2>/dev/null && mv -f "$tmp" "$dir/usage.json"
fi
rm -f "$tmp"
[ -f "$HOME/.claude/herdr-usage-history.sh" ] && sh "$HOME/.claude/herdr-usage-history.sh"
next=$(cat "$dir/next-command" 2>/dev/null)
if [ -n "$next" ]; then
  printf '%s' "$input" | sh -c "$next"
fi
