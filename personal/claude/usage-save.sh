#!/bin/sh
# Saves the plan-limit reading (rate_limits) from Claude Code's status line input (stdin)
# to ~/.cache/claude-usage/usage.json, then records it with herdr-usage-history.sh.
#
# Every Claude Code session runs the status line, also an idle one that is only redrawn
# (a tab switch, a resize), and that one still holds the numbers from its last reply. So a
# window's reading is kept unless the new one is at least as fresh: a later window (a later
# resets_at), or the same window used as much or more, since use inside a window only grows.
dir="$HOME/.cache/claude-usage"
mkdir -p "$dir"
old="$dir/usage.json"
[ -f "$old" ] || old=/dev/null
tmp="$dir/usage.$$.tmp"
if command -v jq >/dev/null 2>&1; then
  jq -ce --slurpfile old "$old" '
    def keep(n; o):
      if (o | type) != "object" or (o.resets_at | type) != "number" then n
      elif (n | type) != "object" or (n.resets_at | type) != "number" then o
      elif n.resets_at < o.resets_at - 60 then o
      elif n.resets_at > o.resets_at + 60 then n
      elif (n.used_percentage // 0) < (o.used_percentage // 0) then o
      else n end;
    select(.rate_limits | type == "object")
    | ($old[0].rate_limits // {}) as $o
    | (.rate_limits + {five_hour: keep(.rate_limits.five_hour; $o.five_hour),
                       seven_day: keep(.rate_limits.seven_day; $o.seven_day)}
       | with_entries(select(.value != null))) as $m
    | select($m == .rate_limits or $m != $o)
    | {rate_limits: $m, model: .model.display_name, session_id, at: (now | floor)}' > "$tmp" 2>/dev/null &&
    mv -f "$tmp" "$dir/usage.json"
elif xcode-select -p >/dev/null 2>&1; then
  /usr/bin/python3 -I -c '
import json, sys, time
d = json.load(sys.stdin)
new = d.get("rate_limits")
if not isinstance(new, dict):
    sys.exit(1)
try:
    old = (json.load(open(sys.argv[1])) or {}).get("rate_limits") or {}
except (OSError, ValueError):
    old = {}
def num(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool)
def keep(n, o):
    if not isinstance(o, dict) or not num(o.get("resets_at")):
        return n
    if not isinstance(n, dict) or not num(n.get("resets_at")):
        return o
    if n["resets_at"] < o["resets_at"] - 60:
        return o
    if n["resets_at"] > o["resets_at"] + 60:
        return n
    return o if (n.get("used_percentage") or 0) < (o.get("used_percentage") or 0) else n
merged = dict(new)
for k in ("five_hour", "seven_day"):
    merged[k] = keep(new.get(k), old.get(k))
merged = {k: v for k, v in merged.items() if v is not None}
if merged != new and merged == old:
    sys.exit(1)
print(json.dumps({"rate_limits": merged, "model": (d.get("model") or {}).get("display_name"),
                  "session_id": d.get("session_id"), "at": int(time.time())}))' "$old" > "$tmp" 2>/dev/null &&
    mv -f "$tmp" "$dir/usage.json"
fi
rm -f "$tmp"
[ -f "$HOME/.claude/herdr-usage-history.sh" ] && sh "$HOME/.claude/herdr-usage-history.sh"
exit 0
