# Personal layout and mods

Not part of the app build. These are copied into the Herdr app home by hand.

- `layouts/main-tabs.json`: a clone of the shipped `main` layout whose sidebar uses `sheet-side-tabs`.
- `mods/claude-sessions/`: every local Claude Code session (`~/.claude/projects`) in a tab.
  - Sessions: search titles and folders as you type, or press Enter to search everything said in every session (the detail then shows only the matching messages, with a toggle for the whole conversation). Filters: all, open, "to pick up" (closed while unanswered, interrupted, on an error or mid-task) and pinned. Sort by recency, size or prompts; group by project.
  - A session shows what it did (how it ended, files edited, commits made, tool errors, interruptions, compactions), its facts and conversation, and a private note. An open session jumps to its Herdr tab; a closed one resumes in a new tab. Pins and notes stay in the mod's storage, never in the session files.
  - Clean up: disk use in the header; pick sessions, or pick by rule (older than 30 days, no conversation, folder gone, short with no edits; pinned and noted sessions are never picked), and move them to the Trash together. Open sessions are never moved. Each move is remembered (`~/.cache/herdr-claude-sessions/trashed.json`), so "Put back" restores the latest one. "Ask Claude" sums up every closed session (pinned and noted ones left out) in `~/.cache/herdr-claude-sessions/cleanup-brief.json` and opens Claude Code in a new tab to sort them into trash, keep and unsure with a reason each; it moves only the ones you approve, with `sessions.py trash`.
  - Insights over 7/30/90 days or all time: totals with the change from the span before, takeaways, plan limits (used %, pace, when the 5-hour and weekly limits run out at that pace, peaks per 5-hour window), what the sessions did, prompt calls by day, hour, weekday, week or month, output tokens per day, a weekday-by-hour heatmap, projects, models, tools and the heaviest sessions.
  - Setup: Claude Code's global setup in one place: settings files, CLAUDE.md, plugins, hooks, skills, commands, agents, MCP servers, permissions and the status line, with how often each was used (from the session files) and about how many tokens they load into every conversation. Checks point out what looks wrong (hooks of an app that's gone, hooks on every tool call, plugins never used, stale marketplaces, permission conflicts, secrets in `env`, broken JSON). Every check has a fix button, applied after a confirm: turn off a plugin, take hooks out (put back from the Hooks list), move a plugin's old cached versions to the Trash, update a stale marketplace, put unused skills, commands and agents aside in `~/.cache/herdr-claude-sessions/aside/` (and back), remove an unused MCP server with `claude mcp remove` keeping its settings to add it back (only when they hold no secrets), or drop duplicate permission rules. A settings file is backed up to `~/.cache/herdr-claude-sessions/backups/` first. Where a fix takes judgment (a permission in two lists, a secret in `env`, broken JSON, hooks on every tool call, a missing MCP command), the button opens Claude Code in a new tab with that one finding; it explains first and changes nothing without your OK. "Review with Claude" opens Claude Code in a new tab with the findings to propose changes, making none without your OK. `config.py` reads the setup: credential files are never opened, `~/.claude.json` is read for MCP servers only, and env and header values are never shown.
  - `sessions.py` reads the files; summaries are cached in `~/.cache/herdr-claude-sessions/`. Open it from the archive button in the Agents heading or the palette ("Claude sessions").
- `mods/sheet-side-tabs/`: a clone of the shipped `sheet-side` mod (0.1.20). Each space lists its tabs under it; click a tab to show it, right-click for the tab menu, and use the chevron at the end of a space row to fold or unfold its tabs. Under the agent list, "Claude usage" shows how much of Claude Code's 5-hour and weekly limits is left and when each resets (see below).
  - Folders: the folder button in the Spaces heading makes one, with a name and rules: a folder name anywhere in a space's path (`herdr`) or a path where `*` is one folder name (`~/github/3_*`); the most specific rule wins. File a space by hand from its menu (Folder) or by dropping it on a folder or among a folder's spaces; that choice beats the rules. A folder folds with a click and still shows a dot when a space in it needs you or is done; right-click to edit it, color it (its spaces take the color), make a new space in it, or delete it (its spaces stay). Kept in shared `space.folders`. The idea follows [jankeesvw/herdr-space-folders](https://github.com/jankeesvw/herdr-space-folders) (MIT).
  - Claude chats after a restart: `~/.claude/herdr-resume-hook.py` (from `claude/resume-hook.py`, a SessionStart and SessionEnd hook that `install.sh` adds to `~/.claude/settings.json`) remembers which Claude session runs in which Herdr terminal in `~/.config/herdr-app/data/claude-resume/`; `/exit` forgets it. The first time Herdr starts after a boot, the sidebar types `claude --resume <id>` into each of those terminals that came back as a bare shell. The `↻ N` button by the Agents heading says how many chats would come back and resumes them now on a click; `↻ !` means the hook isn't set up. Adapted from [jordanlyall/herdr-claude-resume](https://github.com/jordanlyall/herdr-claude-resume) (MIT).
- `mods/sheet-pane-prompt/`: a clone of the shipped `sheet-pane` header (0.1.21). A Claude pane's header shows the latest prompt typed to it and how long ago (`› fix the api tests  12m`), with the folder moved to the right; hover for the whole prompt. The sidebar's agent rows show the same prompt as a dimmer second line.
  - `~/.claude/herdr-resume-hook.py` (also a UserPromptSubmit hook) keeps each terminal's latest prompt in `~/.config/herdr-app/data/claude-prompt/<terminal>.json`: its first 300 characters, slash commands skipped, forgotten on a new chat (startup, `/clear`) or `/exit`, kept on a resume. It never prints (Claude Code would add that to the prompt) and always exits 0. The sidebar (`sheet-side-tabs/prompts.js`) watches that folder and publishes shared `claude.prompts` for the headers. Only this computer's Claude terminals: a remote agent's hook writes on its own machine.
- `mods/vault/`: an [Obsidian](https://obsidian.md) vault in a tab: files, search, Markdown editing and reading, `[[links]]`, backlinks, outline and daily notes. It opens the vault Obsidian has open, and both can use it at once.
  - The Obsidian row above the sidebar's Spaces opens it, with today's note and a menu (find or create a note, the Obsidian app, settings) beside it; the row asks the vault through shared `vault.request`.
  - Laid out as Obsidian: a ribbon, a left sidebar (files, text search), notes in tabs (right-click a file for a new tab), a right sidebar (backlinks, links, outline) and a status bar. Drag a sidebar's edge to resize it. Widths, the files' order and whether the right sidebar shows start as in Obsidian's `workspace.json`.
  - The reading view draws properties, headings, tasks, tables, HTML, `==highlights==`, `#tags`, callouts, pictures and embedded notes. Pictures are shown through links in `~/.config/herdr-app/data/vault/media/`. The `</>` view is plain Markdown. Not there: graph, canvas, bookmarks, Mermaid or math.
  - Its settings (the gear) pick the vault, how notes open, where new notes go and the daily note's folder, name and template. They are kept in the mod's storage; Obsidian's own settings are only read, and used where a setting is left empty.
  - Live editing (⌘E; the `</>` button switches to plain Markdown and back): the note is edited as it is drawn, with marks showing only where the cursor is, table cells edited in place, checkboxes, pictures, callouts and `[[` suggestions. It is a CodeMirror 6 page, `mods/vault/live.html`, in a web view the app puts over the note (the fork's `page.*` commands, macOS), so it hides while a menu or popup is open. The page reads no files and lines nobody edits stay byte for byte. Its sources are in `personal/vault-live`: `bun install && bun run build` makes the page, `bun run test` tests it in a headless Chrome, and `bun test.js --vault DIR 0/1` checks that every note of a vault comes back unchanged (it only reads them).
  - Sync between Macs (`sync.py`, turned on in the settings, per Mac): the vault becomes a git repository pushed to a private GitHub one with the `gh` sign-in, every few minutes while Herdr is open. Changes to different lines merge; a real conflict keeps both notes, the other Mac's as `<name> (sync conflict <time>)`, until one is chosen. It never force-pushes, holds back a large deletion until it's allowed, and stops when the repository isn't private. Left out: files over 95 MB, package folders, `.env` and key files, `workspace.json`, and any text file holding a token or password (listed in the settings). Tests: `python3 personal/tests/test_vault_sync.py`.
- `mods/better-search/`: [Better Search](https://github.com/munza/herdr-mods/tree/main/better-search) (Apache-2.0, copied unchanged; `SOURCE` names the commit). One popup on `cmd-alt-p` (bound by `install.sh` when the key is free) that finds tabs on every machine (the ones that need you first), agents (`@`), commands (`>`), files in the space's repo (`/`), spaces (`~`) and what agents printed (`?`); Cmd+Enter sends an agent a message.

## Install

```sh
sh personal/install.sh
```

It copies the layout and the mods into `~/.config/herdr-app`, switches Herdr to `main-tabs`, and sets up the Claude usage reading (below). Run it again after pulling to update the copies. `just install` (`scripts/install-macos`) runs it too, after installing the app, so every Mac gets the same layout, mods and hooks (`sh personal/install.sh --mods-only` refreshes just the mods, their words and the Claude scripts, leaving the layout copy and the status line alone). A copy you changed in place, the layout included, and haven't copied back here is kept in `~/.config/herdr-app/backup/<time>/` before it is replaced (`~/.config/herdr-app/.installed/` remembers what was installed, so an out-of-date copy is simply replaced). The usage scripts below are refreshed too.

`ctrl-shift-l` switches between layouts. After editing the copy in `~/.config/herdr-app`, copy it back here and commit.

## Language

The app's words come from `defaults/i18n/<code>.json` (Korean ships with the fork); `i18n/ko.json` here holds the personal mods' words and `install.sh` copies it to `~/.config/herdr-app/i18n/`. Pick a language with the flag at the right of the tab row, in Settings → Look, or `herdr-app do app.language '{"code":"ko"}'`.

## Claude usage in the sidebar

Claude Code gives its plan limits (`rate_limits`) only to its status line, after a reply, and only with a subscription login (not an API key). `install.sh` makes `~/.claude/herdr-usage-statusline.sh` (from `claude/usage-statusline.sh`) the status line: it keeps the latest reading in `~/.cache/claude-usage/usage.json`, which the sidebar reads every 20 seconds, then runs the status line you had before (its command is kept in `~/.claude/herdr-usage-next-command`; the old settings in `~/.claude/settings.json.before-herdr-usage`). The reading itself is saved by `~/.claude/herdr-usage-save.sh` (from `claude/usage-save.sh`), which a status line of your own can call with its input: an idle session's redrawn status line still carries the numbers from its last reply, so a window's reading is only replaced by one for a later window or the same window used as much or more. It uses `jq` when there is one, else the system `python3`. A status line script that already writes `~/.cache/claude-usage/usage.json` is left alone. After each reading, `~/.claude/herdr-usage-history.sh` (from `claude/usage-history.sh`) appends it to `~/.cache/claude-usage/history.jsonl` when it changed, for the trend and forecast in Insights; a status line of your own can call it too.

The limits are shares of each window (0-100%), not token counts. A window whose reset time has passed shows as reset until the next reply.

## Chrome beside Herdr

The palette's "Open a page in Chrome beside Herdr" (and the globe button, in a layout whose
side panel has no browser) asks for an address, puts Herdr on the left half of its screen
and opens a new Chrome window on the right. Close that Chrome window and Herdr takes the
whole screen back (a watcher checks every 1.5 s). A split tab shows only the pane you were
in while Chrome is beside it, and its split comes back with the screen.

macOS asks once whether Herdr may control Google Chrome. If it was refused, allow it in
System Settings → Privacy & Security → Automation. The window placing is the fork's
`window.tile` / `window.untile` commands; the mod is `personal/mods/side-browser`.

## Browser panel (prototype)

The globe button left of the language flag, cmd-alt-b or the palette's "Show the browser
panel" shows a browser in the side panel at the right, where Files and Changes are, and
hides it again; the terminals' split stays as it is. A narrow panel opens at 45% of the
window, and its edge drags wider (up to 1600 px). Web links clicked in a terminal open there
too (shared `browser.links` = false gives them back to the default browser). The bar has
back, forward, reload, the address and "open in your browser"; the page is WebKit's, drawn
by the fork natively in the panel, and it comes back after a restart. Logins are WebKit's
own, not Chrome's. The palette's "Open a browser pane" still splits a pane with a browser,
and the Chrome-beside-Herdr dialog stays in the palette.
