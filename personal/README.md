# Personal layout and mods

Not part of the app build. These are copied into the Herdr app home by hand.

- `layouts/main-tabs.json`: a clone of the shipped `main` layout whose sidebar uses `sheet-side-tabs`.
- `mods/claude-sessions/`: every local Claude Code session (`~/.claude/projects`) in a tab: search, live status, facts and conversation, resume in a new tab, copy id or resume command, show in Finder, move to the Trash (not while open). `sessions.py` reads the files; summaries are cached in `~/.cache/herdr-claude-sessions/`. An Insights view shows activity over 7/30/90 days or all time: totals, takeaways, prompt calls by day, hour, weekday, week or month, output tokens per day, a weekday-by-hour heatmap, projects, models, tools and the heaviest sessions (sub-agents included). Open it from the archive button in the Agents heading or the palette ("Claude sessions").
- `mods/sheet-side-tabs/`: a clone of the shipped `sheet-side` mod (0.1.20). Each space lists its tabs under it; click a tab to show it, right-click for the tab menu, and use the chevron at the end of a space row to fold or unfold its tabs. Under the agent list, "Claude usage" shows how much of Claude Code's 5-hour and weekly limits is left and when each resets (see below).

## Install

```sh
sh personal/install.sh
```

It copies the layout and both mods into `~/.config/herdr-app`, switches Herdr to `main-tabs`, and sets up the Claude usage reading (below). Run it again after pulling to update the copies.

`ctrl-shift-l` switches between layouts. After editing the copy in `~/.config/herdr-app`, copy it back here and commit.

## Language

The app's words come from `defaults/i18n/<code>.json` (Korean ships with the fork); `i18n/ko.json` here holds the personal mods' words and `install.sh` copies it to `~/.config/herdr-app/i18n/`. Pick a language with the flag at the right of the tab row, in Settings → Look, or `herdr-app do app.language '{"code":"ko"}'`.

## Claude usage in the sidebar

Claude Code gives its plan limits (`rate_limits`) only to its status line, after a reply, and only with a subscription login (not an API key). `install.sh` makes `~/.claude/herdr-usage-statusline.sh` (from `claude/usage-statusline.sh`) the status line: it keeps the latest reading in `~/.cache/claude-usage/usage.json`, which the sidebar reads every 20 seconds, then runs the status line you had before (its command is kept in `~/.cache/claude-usage/next-command`; the old settings in `~/.claude/settings.json.before-herdr-usage`). It uses `jq` when there is one, else the system `python3`. A status line script that already writes `~/.cache/claude-usage/usage.json` is left alone.

The limits are shares of each window (0-100%), not token counts. A window whose reset time has passed shows as reset until the next reply.
