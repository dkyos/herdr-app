#!/bin/sh
# Appends Claude Code's plan-limit reading (~/.cache/claude-usage/usage.json) to
# history.jsonl when it changed: {"at", "h5", "h5r", "d7", "d7r"} (used % and reset time of
# the 5-hour and weekly windows). claude-sessions draws the trend and forecast from it.
# Run by herdr-usage-save.sh right after it saved usage.json, inside its lock.
dir="$HOME/.cache/claude-usage"
[ -f "$dir/usage.json" ] || exit 0
if command -v jq >/dev/null 2>&1; then
  rec=$(jq -c '.rate_limits | {h5: .five_hour.used_percentage, h5r: .five_hour.resets_at,
    d7: .seven_day.used_percentage, d7r: .seven_day.resets_at}' "$dir/usage.json" 2>/dev/null)
elif xcode-select -p >/dev/null 2>&1; then
  rec=$(/usr/bin/python3 -I -c '
import json, sys
r = (json.load(open(sys.argv[1])).get("rate_limits") or {})
f, s = r.get("five_hour") or {}, r.get("seven_day") or {}
print(json.dumps({"h5": f.get("used_percentage"), "h5r": f.get("resets_at"),
                  "d7": s.get("used_percentage"), "d7r": s.get("resets_at")}, separators=(",", ":")))' "$dir/usage.json" 2>/dev/null)
fi
[ -n "$rec" ] || exit 0
[ "$rec" = "$(cat "$dir/last-reading" 2>/dev/null)" ] && exit 0
printf '%s' "$rec" > "$dir/last-reading"
printf '{"at":%s,%s\n' "$(date +%s)" "${rec#\{}" >> "$dir/history.jsonl"
# Kept to the newest 20000 readings (a few MB).
if [ "$(wc -c < "$dir/history.jsonl")" -gt 3000000 ]; then
  tail -n 20000 "$dir/history.jsonl" > "$dir/history.$$.tmp" && mv -f "$dir/history.$$.tmp" "$dir/history.jsonl"
fi
