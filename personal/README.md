# Personal layout and mods

Not part of the app build. These are copied into the Herdr app home by hand.

- `layouts/main-tabs.json`: a clone of the shipped `main` layout whose sidebar uses `sheet-side-tabs`.
- `mods/claude-sessions/`: every local Claude Code session (`~/.claude/projects`) in a tab: search, live status, facts and conversation, resume in a new tab, copy id or resume command, show in Finder, move to the Trash (not while open). `sessions.py` reads the files; summaries are cached in `~/.cache/herdr-claude-sessions/`. An Insights view shows activity over 7/30/90 days or all time: totals, takeaways, prompt calls by day, hour, weekday, week or month, output tokens per day, a weekday-by-hour heatmap, projects, models, tools and the heaviest sessions (sub-agents included). Open it from the archive button in the Agents heading or the palette ("Claude sessions").
- `mods/sheet-side-tabs/`: a clone of the shipped `sheet-side` mod (0.1.20). Each space lists its tabs under it; click a tab to show it, right-click for the tab menu, and use the chevron at the end of a space row to fold or unfold its tabs.

## Install

```sh
cp -R personal/mods/claude-sessions ~/.config/herdr-app/mods/
cp -R personal/mods/sheet-side-tabs ~/.config/herdr-app/mods/
cp personal/layouts/main-tabs.json ~/.config/herdr-app/layouts/
herdr-app check ~/.config/herdr-app/mods/sheet-side-tabs
herdr-app do layout.switch '{"name":"main-tabs"}'
```

`ctrl-shift-l` switches between layouts. After editing the copy in `~/.config/herdr-app`, copy it back here and commit.
