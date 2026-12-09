#!/bin/sh
# Claude Code status line wrapper: keeps Claude Code's latest plan-limit reading
# (rate_limits: 5-hour and weekly) in ~/.cache/claude-usage/usage.json for Herdr's
# sidebar, then hands the same input to the status line you had before, if any
# (its command is kept in ~/.claude/herdr-usage-next-command by install.sh).
input=$(cat)
dir="$HOME/.cache/claude-usage"
# herdr-usage-save.sh keeps a reading unless the new one is as fresh (see there).
printf '%s' "$input" | sh "$HOME/.claude/herdr-usage-save.sh"
next=$(cat "$HOME/.claude/herdr-usage-next-command" 2>/dev/null || cat "$dir/next-command" 2>/dev/null)
if [ -n "$next" ]; then
  printf '%s' "$input" | sh -c "$next"
fi
