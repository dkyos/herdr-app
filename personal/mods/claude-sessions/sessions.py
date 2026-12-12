"""Claude Code's local sessions, for the claude-sessions mod.

  sessions.py list                  every session, newest first (JSON array)
  sessions.py detail <file> [query] one session's facts and conversation (only matches with query)
  sessions.py search <query>        sessions whose prompts or replies contain the query
  sessions.py trash <file>...       move sessions (and their folders) to the Trash
  sessions.py last-trash            the latest move to the Trash that can still be undone
  sessions.py restore               put the sessions of that latest move back
  sessions.py stats [days]          activity over the last <days> days (0: all), JSON
  sessions.py usage                 plan limits: last reading, history, when each runs out
  sessions.py brief [keep-id]...    closed sessions summed up for Claude to sort for cleanup
                                    (a file under ~/.cache/herdr-claude-sessions; ids kept out)

Sessions are ~/.claude/projects/<project>/<id>.jsonl. Running ones are listed in
~/.claude/sessions/<pid>.json. Summaries are cached by file size and mtime.
"""

import datetime
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import time

HOME = os.path.expanduser("~")
CLAUDE = os.path.join(HOME, ".claude")
PROJECTS = os.path.join(CLAUDE, "projects")
RUNNING = os.path.join(CLAUDE, "sessions")
CACHE = os.path.join(HOME, ".cache", "herdr-claude-sessions", "index.json")
CACHE_VERSION = 13
# User records that aren't the person's prompt: what Claude Code itself sends (a finished
# background task) or a shell command typed with `!` and its output.
NOT_PROMPT = ("<task-notification>", "<bash-input>", "<bash-stdout>", "<bash-stderr>", "<local-command-stdout>")
REMINDER = re.compile(r"<system-reminder>.*?</system-reminder>\s*", re.S)
IDLE_GAP = 30 * 60  # seconds: a longer pause doesn't count as active time
USAGE = os.path.join(HOME, ".cache", "claude-usage")
INTERRUPTED = "[Request interrupted by user"
EDITING = ("Edit", "Write", "MultiEdit", "NotebookEdit")
# What `git commit` prints when it made a commit: "[branch sha] subject". Read from the tool's
# output, so only commits that happened count, with their real subject.
COMMITTED = re.compile(r"^\[([^\]\s]+)(?: \(root-commit\))? ([0-9a-f]{7,40})\] (.+)$", re.M)
# `git commit` run as a command (at the start, or after &&, ;, || or a new line), and its
# message: -m "..." / -m '...' / -m "$(cat <<'EOF' ...)" / -F - <<'EOF'. Used when the output
# was cut (| tail) and has no "[branch sha]" line.
COMMIT = re.compile(r"(?:^|&&|\|\||;|\n)\s*git\s+(?:-C\s+\S+\s+)?commit\b(?!-)")
COMMIT_MESSAGE = re.compile(r"""-m\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)')|<<-?\s*['"]?\w+['"]?\n(.*?)\n""", re.S)
HEREDOC = re.compile(r"""\s*\$\(cat\s*<<-?\s*['"]?\w+['"]?\n(.*)""", re.S)


def commit_message(command):
    """The subject of the commit a command makes, or None when it makes none."""
    at = COMMIT.search(command)
    if not at:
        return None
    m = COMMIT_MESSAGE.search(command, at.end())
    if not m or re.search(r"&&|\|\||;|\n", command[at.end():m.start()]):
        return "git commit"
    text = m.group(1) or m.group(2) or m.group(3) or ""
    inner = HEREDOC.match(text)
    return (inner.group(1) if inner else text).strip().split("\n")[0][:120] or "git commit"


def text_of(content):
    """The readable text of a message's content, and the tools it called."""
    if isinstance(content, str):
        return content, []
    texts, tools = [], []
    for block in content or []:
        if not isinstance(block, dict):
            continue
        kind = block.get("type")
        if kind == "text":
            texts.append(block.get("text", ""))
        elif kind == "tool_use":
            tools.append(block.get("name", "tool"))
    return "\n".join(t for t in texts if t), tools


def clean(text):
    """A prompt without the reminders Claude Code adds to it."""
    return REMINDER.sub("", text).strip()


def is_prompt(d, text):
    origin = d.get("origin")
    kind = origin.get("kind") if isinstance(origin, dict) else None
    if kind and kind != "human":
        return False
    return not text.lstrip().startswith(NOT_PROMPT)


def is_tool_result(content):
    return isinstance(content, list) and content and all(
        isinstance(b, dict) and b.get("type") == "tool_result" for b in content)


def local(ts):
    """An ISO timestamp as a local datetime, or None."""
    try:
        return datetime.datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone()
    except (AttributeError, ValueError):
        return None


def new_stats():
    # days: date -> [prompts, replies, tools, input, output, cache read, cache write]
    # hours: date -> prompts in each local hour [24]
    # models: model -> [replies, input, output, cache read, cache write]
    return {"days": {}, "hours": {}, "models": {}, "tools": {}, "promptChars": 0, "activeSec": 0}


def bump(stats, day, i, n=1):
    row = stats["days"].setdefault(day, [0] * 7)
    row[i] += n


def scan(path, info, stats, main):
    """One pass over a session file. `info` is filled only for the main file."""
    models, seen, last = set(), set(), None
    edits, ending = {}, None
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            try:
                d = json.loads(line)
            except ValueError:
                continue
            if not isinstance(d, dict):
                continue
            kind = d.get("type")
            if main:
                if kind == "custom-title":
                    info["customTitle"] = d.get("customTitle") or info["customTitle"]
                elif kind == "ai-title":
                    info["aiTitle"] = d.get("aiTitle") or info["aiTitle"]
                elif kind == "summary":
                    info["summary"] = d.get("summary") or info["summary"]
                elif kind == "last-prompt":
                    info["lastPrompt"] = d.get("lastPrompt") or info["lastPrompt"]
            if kind not in ("user", "assistant"):
                continue
            at = local(d.get("timestamp"))
            day = at.strftime("%Y-%m-%d") if at else None
            if main and at and not d.get("isSidechain"):
                info["started"] = info["started"] or d["timestamp"]
                info["ended"] = d["timestamp"]
            if at and main:
                if last is not None:
                    gap = (at - last).total_seconds()
                    if 0 < gap < IDLE_GAP:
                        stats["activeSec"] += int(gap)
                last = at
            msg = d.get("message") or {}
            content = msg.get("content")
            if main and not d.get("isSidechain"):
                work(d, kind, content, info, edits)
                ending = end_state(d, kind, content, ending)
            if kind == "assistant":
                # One reply is often several records sharing the message id and its usage.
                mid = msg.get("id") or d.get("requestId") or d.get("uuid")
                _, tools = text_of(content)
                for t in tools:
                    stats["tools"][t] = stats["tools"].get(t, 0) + 1
                if day and tools:
                    bump(stats, day, 2, len(tools))
                if mid in seen:
                    continue
                seen.add(mid)
                model = msg.get("model")
                if main and not d.get("isSidechain"):
                    info["assistant"] += 1
                    if model:
                        models.add(model)
                u = msg.get("usage") or {}
                tok = [u.get("input_tokens") or 0, u.get("output_tokens") or 0,
                       u.get("cache_read_input_tokens") or 0, u.get("cache_creation_input_tokens") or 0]
                if model and not model.startswith("<"):
                    m = stats["models"].setdefault(model, [0, 0, 0, 0, 0])
                    m[0] += 1
                    for i, n in enumerate(tok):
                        m[i + 1] += n
                if day:
                    bump(stats, day, 1)
                    for i, n in enumerate(tok):
                        bump(stats, day, 3 + i, n)
                continue
            if not main or d.get("isSidechain") or d.get("isMeta") or is_tool_result(content):
                continue
            info["cwd"] = info["cwd"] or d.get("cwd")
            info["branch"] = d.get("gitBranch") or info["branch"]
            info["version"] = d.get("version") or info["version"]
            text, _ = text_of(content)
            if not is_prompt(d, text):
                continue
            text = clean(text)
            info["user"] += 1
            stats["promptChars"] += len(text)
            if day:
                bump(stats, day, 0)
                stats["hours"].setdefault(day, [0] * 24)[at.hour] += 1
            if info["firstPrompt"] is None and text.strip():
                info["firstPrompt"] = text.strip()[:300]
    if main:
        info["models"] = sorted(m for m in models if not m.startswith("<"))
        info["edits"] = sorted(edits, key=lambda p: -edits[p])[:200]
        info["editCount"] = len(edits)
        info["ending"] = ending or "empty"
        info.pop("pendingCommits", None)


def work(d, kind, content, info, edits):
    """What the session did: files it changed, commits it made, tools that failed, turns
    the person stopped and context compactions."""
    if kind == "user":
        if d.get("isCompactSummary"):
            info["compacts"] += 1
        if isinstance(content, list):
            for b in content:
                if not isinstance(b, dict):
                    continue
                if b.get("type") == "tool_result" and b.get("is_error"):
                    info["errors"] += 1
                    info["pendingCommits"].pop(b.get("tool_use_id"), None)
                elif b.get("type") == "tool_result" and b.get("tool_use_id") in info["pendingCommits"]:
                    planned = info["pendingCommits"].pop(b["tool_use_id"])
                    out, _ = text_of(b.get("content"))
                    made = list(COMMITTED.finditer(out or ""))
                    if "nothing to commit" in (out or "") or "no changes added" in (out or ""):
                        continue
                    for m in made or [None]:
                        if len(info["commits"]) < 100:
                            info["commits"].append({"message": m.group(3).strip()[:120] if m else planned,
                                                    "sha": m.group(2)[:7] if m else None, "at": d.get("timestamp")})
                if b.get("type") == "text" and INTERRUPTED in (b.get("text") or ""):
                    info["interrupts"] += 1
        elif isinstance(content, str) and INTERRUPTED in content:
            info["interrupts"] += 1
        return
    if not isinstance(content, list):
        return
    for b in content:
        if not isinstance(b, dict) or b.get("type") != "tool_use":
            continue
        args = b.get("input") or {}
        if b.get("name") in EDITING:
            p = args.get("file_path") or args.get("notebook_path")
            if p:
                edits[p] = edits.get(p, 0) + 1
        elif b.get("name") == "Bash" and b.get("id"):
            planned = commit_message(args.get("command") or "")
            if planned:
                info["pendingCommits"][b["id"]] = planned


def end_state(d, kind, content, ending):
    """How the conversation stands at its last record: done (Claude answered), interrupted,
    error (an API error ended the turn), working (it stopped while calling tools) or
    unanswered (a prompt or tool result got no reply)."""
    if d.get("isMeta") or d.get("isCompactSummary"):
        return ending
    if kind == "assistant":
        if d.get("isApiErrorMessage"):
            return "error"
        uses = isinstance(content, list) and any(isinstance(b, dict) and b.get("type") == "tool_use" for b in content)
        return "working" if uses else "done"
    text, _ = text_of(content)
    if INTERRUPTED in (text or "") or (isinstance(content, str) and INTERRUPTED in content):
        return "interrupted"
    if is_tool_result(content):
        return "working"
    # A local slash command (/exit, /model) and what it printed: no reply is expected.
    if not is_prompt(d, text) or text.lstrip().startswith(("<command-name>", "<command-message>")):
        return ending
    return "unanswered"


def subagent_files(path):
    return sorted(glob.glob(os.path.join(path[:-len(".jsonl")], "subagents", "*.jsonl")))


def summarize(path):
    info = {
        "title": None, "customTitle": None, "aiTitle": None, "summary": None,
        "firstPrompt": None, "lastPrompt": None, "cwd": None, "branch": None,
        "version": None, "started": None, "ended": None, "user": 0, "assistant": 0,
        "models": [], "edits": [], "editCount": 0, "commits": [], "pendingCommits": {}, "errors": 0, "interrupts": 0,
        "compacts": 0, "ending": "empty",
    }
    stats = new_stats()
    scan(path, info, stats, True)
    for sub in subagent_files(path):
        try:
            scan(sub, None, stats, False)
        except OSError:
            pass
    info["title"] = (info["customTitle"] or info["aiTitle"] or info["summary"]
                     or (info["firstPrompt"] or "").split("\n")[0][:120] or None)
    return info, stats


def file_key(path, st):
    """Changes when the session or any of its sub-agents' files change."""
    subs = []
    for sub in subagent_files(path):
        try:
            ss = os.stat(sub)
            subs.append([ss.st_size, int(ss.st_mtime)])
        except OSError:
            pass
    return [st.st_size, int(st.st_mtime), len(subs), sum(a for a, _ in subs), max([b for _, b in subs] or [0])]


def running():
    """sessionId -> the live process that has it open."""
    live = {}
    try:
        names = os.listdir(RUNNING)
    except OSError:
        return live
    for name in names:
        if not name.endswith(".json"):
            continue
        try:
            with open(os.path.join(RUNNING, name), encoding="utf-8") as f:
                d = json.load(f)
            pid = int(d.get("pid"))
            os.kill(pid, 0)
        except (OSError, ValueError, TypeError):
            continue
        if d.get("sessionId"):
            live[d["sessionId"]] = {"pid": pid, "status": d.get("status"), "name": d.get("name"),
                                    "terminal": terminal_of(pid)}
    return live


def terminal_of(pid):
    """The herdr-core terminal a process runs in: its HC_TERMINAL_ID. Only that variable is
    read out of the process environment; nothing else is kept or printed."""
    try:
        out = subprocess.run(["/bin/ps", "-E", "-ww", "-p", str(pid), "-o", "command="],
                             capture_output=True, text=True, timeout=3).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    m = re.search(r"(?:^|\s)HC_TERMINAL_ID=(\S+)", out)
    return m.group(1) if m else None


def disk_size(path, size):
    """The session file and its folder (sub-agents, tool output) together."""
    folder = path[:-len(".jsonl")]
    total = size
    if os.path.isdir(folder):
        for root, _, names in os.walk(folder):
            for n in names:
                try:
                    total += os.path.getsize(os.path.join(root, n))
                except OSError:
                    pass
    return total


def load_cache():
    try:
        with open(CACHE, encoding="utf-8") as f:
            cache = json.load(f)
        if cache.get("version") == CACHE_VERSION:
            return cache.get("files", {})
    except (OSError, ValueError):
        pass
    return {}


def save_cache(files):
    """Best effort: runs may overlap (the list and the stats), so each writes its own temp file
    and the last rename wins. A cache that can't be written only costs a re-read next time."""
    tmp = "%s.%d.tmp" % (CACHE, os.getpid())
    try:
        os.makedirs(os.path.dirname(CACHE), exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"version": CACHE_VERSION, "files": files}, f)
        os.replace(tmp, CACHE)
    except OSError:
        try:
            os.remove(tmp)
        except OSError:
            pass


def list_sessions():
    # The lists stay with the detail: the list needs only their counts.
    return [{k: v for k, v in s.items() if k not in ("edits", "commits")} | {"commitCount": len(s.get("commits") or [])}
            for s, _ in index()]


def brief(keep):
    """The closed sessions not in `keep` (pinned or noted), one short record each, written to
    a file Claude Code reads to sort them into trash, keep and unsure. Nothing is deleted
    here; the brief names `trash` as the only way to move one."""
    keep, now, out = set(keep), time.time(), []
    for s, _ in index():
        if s.get("live") or s["id"] in keep:
            continue
        cut = lambda x: (x or "")[:240]
        out.append({
            "id": s["id"], "path": s["path"], "title": cut(s.get("title")),
            "firstPrompt": cut(s.get("firstPrompt")), "lastPrompt": cut(s.get("lastPrompt")),
            "folder": s.get("cwd"), "folderExists": bool(s.get("folder")), "branch": s.get("branch"),
            "started": s.get("started"), "ended": s.get("ended"),
            "daysIdle": int((now - s["mtime"] / 1000) / 86400) if s.get("mtime") else None,
            "prompts": s.get("user", 0), "replies": s.get("assistant", 0), "edits": s.get("editCount", 0),
            "commits": len(s.get("commits") or []), "ending": s.get("ending"),
            "sizeMB": round((s.get("disk") or s.get("size") or 0) / 1e6, 1),
        })
    os.makedirs(os.path.dirname(CACHE), exist_ok=True)
    path = os.path.join(os.path.dirname(CACHE), "cleanup-brief.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    return {"path": path, "n": len(out), "sizeMB": round(sum(x["sizeMB"] for x in out), 1)}


def index():
    """Every session with its activity stats, newest first."""
    cache, fresh, out = load_cache(), {}, []
    live = running()
    try:
        projects = os.listdir(PROJECTS)
    except OSError:
        projects = []
    for project in projects:
        folder = os.path.join(PROJECTS, project)
        if not os.path.isdir(folder):
            continue
        for name in os.listdir(folder):
            if not name.endswith(".jsonl"):
                continue
            path = os.path.join(folder, name)
            try:
                st = os.stat(path)
            except OSError:
                continue
            key = file_key(path, st)
            hit = cache.get(path)
            if hit and hit.get("key") == key:
                info, stats = hit["info"], hit["stats"]
            else:
                try:
                    info, stats = summarize(path)
                except OSError:
                    continue
            fresh[path] = {"key": key, "info": info, "stats": stats}
            sid = name[:-len(".jsonl")]
            # A session with no conversation yet (opened and left) has nothing to show.
            if not info["user"] and not info["assistant"] and sid not in live:
                continue
            disk = hit.get("disk") if hit and hit.get("key") == key else None
            if disk is None:
                disk = disk_size(path, st.st_size)
            fresh[path]["disk"] = disk
            out.append((dict(info, id=sid, project=project, path=path, size=st.st_size, disk=disk,
                             mtime=int(st.st_mtime * 1000), live=live.get(sid),
                             folder=os.path.isdir(path[:-len(".jsonl")])), stats))
    save_cache(fresh)
    out.sort(key=lambda e: e[0]["mtime"], reverse=True)
    return out


def streaks(active_days, today):
    """(current, longest) runs of consecutive active days; current counts back from today."""
    days = sorted(active_days)
    longest = run = 0
    prev = None
    for d in days:
        run = run + 1 if prev and (d - prev).days == 1 else 1
        longest = max(longest, run)
        prev = d
    current, d = 0, today
    if d not in active_days:
        d -= datetime.timedelta(days=1)  # today not started yet: yesterday's run still counts
    while d in active_days:
        current += 1
        d -= datetime.timedelta(days=1)
    return current, longest


def stats(days):
    today = datetime.date.today()
    since = (today - datetime.timedelta(days=days - 1)) if days > 0 else None
    keep = lambda day: since is None or day >= since.isoformat()
    daily, heat, models, tools, projects = {}, [[0] * 24 for _ in range(7)], {}, {}, {}
    total = [0] * 7
    sessions, prompt_chars, active_sec, top = 0, 0, 0, []
    first_day = None
    # The same span just before, for "vs previous": prompts, replies, tools, tokens, sessions, days.
    before = (since - datetime.timedelta(days=days)).isoformat() if since else None
    prev = [0] * 7
    prev_sessions, prev_days = 0, set()
    for s, st in (entries := index()):
        if before:
            older = {d: r for d, r in st["days"].items() if before <= d < since.isoformat()}
            if older:
                prev_sessions += 1
            for d, r in older.items():
                if r[0] or r[1]:
                    prev_days.add(d)
                for i, n in enumerate(r):
                    prev[i] += n
    for s, st in entries:
        rows = {d: r for d, r in st["days"].items() if keep(d)}
        if not rows:
            continue
        sessions += 1
        p = [0] * 7
        for d, r in rows.items():
            acc = daily.setdefault(d, [0] * 7)
            for i, n in enumerate(r):
                acc[i] += n
                p[i] += n
                total[i] += n
            first_day = min(first_day or d, d)
        for d, hs in st["hours"].items():
            if keep(d):
                wd = datetime.date.fromisoformat(d).weekday()
                for h, n in enumerate(hs):
                    heat[wd][h] += n
        whole = since is None or (s.get("started") or "")[:10] >= since.isoformat()
        # Models, tools and prompt length aren't kept per day: whole sessions only,
        # those that started in the range.
        if whole:
            for m, r in st["models"].items():
                acc = models.setdefault(m, [0] * 5)
                for i, n in enumerate(r):
                    acc[i] += n
            for t, n in st["tools"].items():
                tools[t] = tools.get(t, 0) + n
            prompt_chars += st["promptChars"]
            active_sec += st["activeSec"]
        name = os.path.basename((s.get("cwd") or "").rstrip("/")) or s["project"]
        pr = projects.setdefault(name, {"name": name, "cwd": s.get("cwd"), "sessions": 0, "prompts": 0, "tokens": 0, "output": 0})
        pr["sessions"] += 1
        pr["prompts"] += p[0]
        pr["tokens"] += p[3] + p[4] + p[5] + p[6]
        pr["output"] += p[4]
        top.append({"id": s["id"], "title": s.get("title"), "cwd": s.get("cwd"), "prompts": p[0],
                    "tokens": p[3] + p[4] + p[5] + p[6], "activeSec": st["activeSec"] if whole else None})
    # Every day of the range, the quiet ones too.
    start = since or (datetime.date.fromisoformat(first_day) if first_day else today)
    span = [(start + datetime.timedelta(days=i)).isoformat() for i in range((today - start).days + 1)]
    series = [dict(zip(["date", "prompts", "replies", "tools", "input", "output", "cacheRead", "cacheWrite"],
                       [d] + daily.get(d, [0] * 7))) for d in span]
    # Weeks start on Monday; a partial first or last week counts the days it has.
    weekly, monthly = {}, {}
    for r in series:
        day = datetime.date.fromisoformat(r["date"])
        for table, key in ((weekly, (day - datetime.timedelta(days=day.weekday())).isoformat()), (monthly, r["date"][:7])):
            acc = table.setdefault(key, {"key": key, "prompts": 0, "replies": 0, "tools": 0, "output": 0, "days": 0, "active": 0})
            acc["prompts"] += r["prompts"]
            acc["replies"] += r["replies"]
            acc["tools"] += r["tools"]
            acc["output"] += r["output"]
            acc["days"] += 1
            acc["active"] += 1 if r["prompts"] or r["replies"] else 0
    active_days = {datetime.date.fromisoformat(d) for d, r in daily.items() if r[0] or r[1]}
    current, longest = streaks(active_days, today)
    tokens_in = total[3] + total[5] + total[6]
    busiest = max(series, key=lambda r: r["prompts"], default=None)
    hours = [sum(heat[wd][h] for wd in range(7)) for h in range(24)]
    weekdays = [sum(row) for row in heat]
    return {
        "days": days, "since": since.isoformat() if since else first_day, "until": today.isoformat(),
        "totals": {
            "sessions": sessions, "prompts": total[0], "replies": total[1], "tools": total[2],
            "input": total[3], "output": total[4], "cacheRead": total[5], "cacheWrite": total[6],
            "tokens": total[3] + total[4] + total[5] + total[6], "activeHours": round(active_sec / 3600, 1),
            "activeDays": len(active_days), "promptChars": prompt_chars,
        },
        "insights": {
            "busiestDay": busiest if busiest and busiest["prompts"] else None,
            "peakHour": max(range(24), key=lambda h: hours[h]) if any(hours) else None,
            "peakWeekday": max(range(7), key=lambda w: weekdays[w]) if any(weekdays) else None,
            "streak": current, "longestStreak": longest,
            "promptsPerSession": round(total[0] / sessions, 1) if sessions else 0,
            "promptsPerActiveDay": round(total[0] / len(active_days), 1) if active_days else 0,
            "cacheHitRate": round(total[5] / tokens_in, 3) if tokens_in else None,
            "outputPerReply": round(total[4] / total[1]) if total[1] else 0,
            "avgPromptChars": round(prompt_chars / total[0]) if total[0] else 0,
        },
        "previous": None if not before else {
            "since": before, "sessions": prev_sessions, "prompts": prev[0], "replies": prev[1], "tools": prev[2],
            "output": prev[4], "tokens": prev[3] + prev[4] + prev[5] + prev[6], "activeDays": len(prev_days),
        },
        "work": work_totals([s for s, st in entries if any(keep(d) for d in st["days"])]),
        "daily": series,
        "heat": heat,
        "hourly": [sum(heat[wd][h] for wd in range(7)) for h in range(24)],
        "weekdays": [sum(row) for row in heat],
        "weekly": list(weekly.values()),
        "monthly": list(monthly.values()),
        "projects": sorted(projects.values(), key=lambda p: -p["prompts"])[:10],
        "models": sorted(({"model": m, "replies": r[0], "input": r[1], "output": r[2], "cacheRead": r[3],
                           "cacheWrite": r[4], "tokens": sum(r[1:])} for m, r in models.items()),
                         key=lambda m: -m["tokens"]),
        "tools": sorted(({"name": t, "count": n} for t, n in tools.items()), key=lambda t: -t["count"])[:12],
        "topSessions": sorted(top, key=lambda t: -t["tokens"])[:8],
    }


def work_totals(sessions):
    """What the sessions in range did and how they went."""
    endings = {}
    for s in sessions:
        e = s.get("ending") or "empty"
        if not s.get("live"):
            endings[e] = endings.get(e, 0) + 1
    return {
        "filesEdited": sum(s.get("editCount") or 0 for s in sessions),
        "commits": sum(len(s.get("commits") or []) for s in sessions),
        "errors": sum(s.get("errors") or 0 for s in sessions),
        "interrupts": sum(s.get("interrupts") or 0 for s in sessions),
        "compacts": sum(s.get("compacts") or 0 for s in sessions),
        "sessionsWithErrors": sum(1 for s in sessions if s.get("errors")),
        "endings": endings,
    }


def search(query, limit=200):
    """Sessions whose prompts or replies contain `query` (case ignored), with snippets."""
    q = query.strip().lower()
    if len(q) < 2:
        return []
    # The lines are JSON, where " and \ appear escaped: look for that spelling too.
    escaped = json.dumps(q, ensure_ascii=False)[1:-1]
    out = []
    for s, _ in index():
        hits, snippets = 0, []
        try:
            f = open(s["path"], encoding="utf-8", errors="replace")
        except OSError:
            continue
        with f:
            for line in f:
                low = line.lower()
                if q not in low and escaped not in low:  # cheap: most lines never parse
                    continue
                try:
                    d = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(d, dict):
                    continue
                kind = d.get("type")
                if kind not in ("user", "assistant") or d.get("isSidechain") or d.get("isMeta"):
                    continue
                content = (d.get("message") or {}).get("content")
                if kind == "user" and is_tool_result(content):
                    continue
                text, _ = text_of(content)
                text = clean(text) if kind == "user" else text
                low = text.lower()
                at = low.find(q)
                if at < 0:
                    continue
                hits += low.count(q)
                if len(snippets) < 3:
                    a, b = max(0, at - 60), min(len(text), at + len(q) + 80)
                    snippets.append({"role": kind, "at": d.get("timestamp"),
                                     "text": ("…" if a else "") + re.sub(r"\s+", " ", text[a:b]) + ("…" if b < len(text) else "")})
        if hits:
            out.append({"id": s["id"], "hits": hits, "snippets": snippets})
        if len(out) >= limit:
            break
    return out


def checked(path):
    real = os.path.realpath(path)
    if not (real.startswith(os.path.realpath(PROJECTS) + os.sep) and real.endswith(".jsonl")
            and os.path.isfile(real)):
        raise SystemExit(json.dumps({"error": "not a Claude Code session file"}))
    return real


def detail(path, limit=300, query=None):
    path = checked(path)
    q = (query or "").strip().lower()
    sid = os.path.basename(path)[:-len(".jsonl")]
    info, _ = summarize(path)
    messages, tools = [], {}
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            try:
                d = json.loads(line)
            except ValueError:
                continue
            if not isinstance(d, dict):
                continue
            kind = d.get("type")
            if kind not in ("user", "assistant") or d.get("isSidechain"):
                continue
            content = (d.get("message") or {}).get("content")
            if kind == "user" and (d.get("isMeta") or is_tool_result(content)):
                continue
            text, used = text_of(content)
            for t in used:
                tools[t] = tools.get(t, 0) + 1
            role = kind
            if kind == "user":
                role = "user" if is_prompt(d, text) else "notice"
                text = clean(text)
                if role == "notice":
                    summary = re.search(r"<summary>(.*?)</summary>", text, re.S)
                    text = summary.group(1) if summary else re.sub(r"<[^>]+>", " ", text)
                    text = re.sub(r"\s+", " ", text).strip()[:300]
            text = text.strip()
            if not text and not used:
                continue
            if len(text) > 4000:
                text = text[:4000] + "\n…"
            last = messages[-1] if messages else None
            # One assistant turn is often several records (text, then tool calls): join them.
            if last and kind == "assistant" and last["role"] == "assistant":
                if text:
                    last["text"] = (last["text"] + "\n\n" + text).strip()
                last["tools"] += used
                continue
            messages.append({"role": role, "text": text, "tools": used, "at": d.get("timestamp")})
    st = os.stat(path)
    if q:
        # Only the messages that mention the search, all of them.
        messages = [m for m in messages if q in m["text"].lower()]
        limit = len(messages) or 1
    total = len(messages)
    return dict(info, id=sid, path=path, size=st.st_size, mtime=int(st.st_mtime * 1000),
                live=running().get(sid), tools=sorted(tools.items(), key=lambda kv: -kv[1]),
                total=total, messages=messages[-limit:])


TRASH_LOG = os.path.join(os.path.dirname(CACHE), "trashed.json")


def trash_log():
    try:
        with open(TRASH_LOG, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, list) else []
    except (OSError, ValueError):
        return []


def save_trash_log(batches):
    os.makedirs(os.path.dirname(TRASH_LOG), exist_ok=True)
    tmp = f"{TRASH_LOG}.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(batches[-20:], f, ensure_ascii=False)
    os.replace(tmp, TRASH_LOG)


def trash_many(paths):
    """Each session to the Trash; the ones that can't go (open, gone) say why. The move is
    remembered as one batch, so restore can put it back."""
    done, skipped, moved = [], [], []
    for p in paths:
        try:
            r = trash(p)
            done.append(r["trashed"])
            moved.append(r["record"])
        except SystemExit as e:
            skipped.append({"path": p, "error": json.loads(str(e)).get("error") if str(e).startswith("{") else str(e)})
        except OSError as e:
            skipped.append({"path": p, "error": str(e)})
    if moved:
        save_trash_log(trash_log() + [{"at": int(time.time()), "items": moved}])
    return {"trashed": done, "skipped": skipped}


def in_trash(item):
    return os.path.exists(os.path.join(item["dest"], os.path.basename(item["file"])))


def last_trash():
    """The newest batch with sessions still in the Trash: how many and when."""
    for b in reversed(trash_log()):
        n = sum(1 for i in b["items"] if in_trash(i))
        if n:
            return {"at": b["at"], "n": n, "titles": [i.get("title") or i["sid"] for i in b["items"] if in_trash(i)][:5]}
    return None


def restore():
    """The newest batch's sessions back where they were (each one whose place is still free)."""
    batches = trash_log()
    while batches and not any(in_trash(i) for i in batches[-1]["items"]):
        batches.pop()
    if not batches:
        raise SystemExit(json.dumps({"error": "nothing to put back"}))
    batch, back, skipped = batches.pop(), [], []
    for i in batch["items"]:
        if not in_trash(i):
            continue
        if os.path.exists(i["file"]):
            skipped.append({"title": i.get("title") or i["sid"], "error": "a session file is in its place"})
            continue
        os.makedirs(os.path.dirname(i["file"]), exist_ok=True)
        shutil.move(os.path.join(i["dest"], os.path.basename(i["file"])), i["file"])
        kept = os.path.join(i["dest"], i["sid"])
        if os.path.isdir(kept) and not os.path.exists(i["folder"]):
            shutil.move(kept, i["folder"])
        try:
            os.rmdir(i["dest"])
        except OSError:
            pass
        back.append(i.get("title") or i["sid"])
    if skipped:
        batches.append({"at": batch["at"], "items": [i for i in batch["items"] if in_trash(i)]})
    save_trash_log(batches)
    return {"back": back, "skipped": skipped}


def usage():
    """Claude Code's plan limits as the status line last saw them, their history, and when
    each window runs out at the pace since it opened (and over the last day)."""
    try:
        with open(os.path.join(USAGE, "usage.json"), encoding="utf-8") as f:
            now_reading = json.load(f)
    except (OSError, ValueError):
        return {"reading": None, "windows": [], "history": []}
    history = []
    try:
        with open(os.path.join(USAGE, "history.jsonl"), encoding="utf-8") as f:
            for line in f:
                try:
                    h = json.loads(line)
                    if isinstance(h, dict) and isinstance(h.get("at"), (int, float)):
                        history.append(h)
                except ValueError:
                    pass
    except OSError:
        pass
    now = time.time()
    windows = []
    for key, short, length in (("five_hour", "h5", 5 * 3600), ("seven_day", "d7", 7 * 86400)):
        w = (now_reading.get("rate_limits") or {}).get(key) or {}
        used, resets = w.get("used_percentage"), w.get("resets_at")
        if not isinstance(used, (int, float)) or not isinstance(resets, (int, float)):
            continue
        if resets <= now:
            windows.append({"key": key, "used": 0, "resetsAt": resets, "reset": True})
            continue
        opened = resets - length
        elapsed = max(60, (now_reading.get("at") or now) - opened)
        pace = used / elapsed  # % per second since the window opened
        points = [(h["at"], h[short]) for h in history if h.get(short + "r") == resets and isinstance(h.get(short), (int, float))]
        # Use inside a window only grows; a lower number is an idle session's old one.
        top = 0
        for i, (at, u) in enumerate(points):
            top = max(top, u)
            points[i] = (at, top)
        recent = None
        day_ago = [p for p in points if p[0] >= now - 86400]
        # Only once the readings span an hour: a few minutes' jump says nothing about pace.
        if len(day_ago) >= 2 and day_ago[-1][0] - day_ago[0][0] >= 3600:
            recent = (day_ago[-1][1] - day_ago[0][1]) / (day_ago[-1][0] - day_ago[0][0])
        def runs_out(rate):
            if not rate or rate <= 0:
                return None
            t = (now_reading.get("at") or now) + (100 - used) / rate
            return t if t < resets else None
        windows.append({"key": key, "used": used, "resetsAt": resets, "opened": opened, "reset": False,
                        "pacePerHour": round(pace * 3600, 2), "runsOut": runs_out(pace),
                        "recentPerHour": round(recent * 3600, 2) if recent is not None else None,
                        "runsOutRecent": runs_out(recent),
                        "points": [{"at": a, "used": u} for a, u in points][-500:]})
    # Each finished 5-hour window's highest reading, newest last: how close the limits came.
    peaks = {}
    for h in history:
        if isinstance(h.get("h5"), (int, float)) and h.get("h5r"):
            peaks[h["h5r"]] = max(peaks.get(h["h5r"], 0), h["h5"])
    return {"reading": now_reading.get("at"), "windows": windows,
            "fiveHourPeaks": [{"resetsAt": k, "peak": v} for k, v in sorted(peaks.items())][-30:],
            "recorded": len(history)}


def glance(days=30):
    """For the sidebar: the plan limits now (with when each runs out at its pace) and the
    tokens of the last `days` days, a row a day, oldest first, from the session files."""
    today = datetime.date.today()
    since = (today - datetime.timedelta(days=days - 1)).isoformat()
    daily = {}
    for _, st in index():
        for d, r in st["days"].items():
            if d >= since:
                acc = daily.setdefault(d, [0] * 7)
                for i, n in enumerate(r):
                    acc[i] += n
    rows = []
    for i in range(days):
        d = (today - datetime.timedelta(days=days - 1 - i)).isoformat()
        r = daily.get(d, [0] * 7)
        rows.append({"date": d, "prompts": r[0], "replies": r[1], "input": r[3], "output": r[4],
                     "cacheRead": r[5], "cacheWrite": r[6]})
    limits = usage()
    for w in limits.get("windows", []):
        w.pop("points", None)
    limits.pop("fiveHourPeaks", None)
    return {"limits": limits, "daily": rows}


def trash(path):
    path = checked(path)
    sid = os.path.basename(path)[:-len(".jsonl")]
    if sid in running():
        raise SystemExit(json.dumps({"error": "this session is still open in Claude Code"}))
    dest = os.path.join(HOME, ".Trash", "claude-session-%s-%s" % (sid, time.strftime("%Y%m%d-%H%M%S")))
    os.makedirs(dest)
    shutil.move(path, os.path.join(dest, os.path.basename(path)))
    folder = path[:-len(".jsonl")]
    if os.path.isdir(folder):
        shutil.move(folder, os.path.join(dest, sid))
    info = (load_cache().get(path) or {}).get("info") or {}
    title = info.get("customTitle") or info.get("title") or info.get("aiTitle")
    return {"trashed": dest, "record": {"sid": sid, "file": path, "folder": folder, "dest": dest,
                                        "title": (title or "")[:80] or None}}


def main(argv):
    if len(argv) < 2:
        raise SystemExit(__doc__)
    cmd = argv[1]
    if cmd == "list":
        result = list_sessions()
    elif cmd == "detail" and len(argv) in (3, 4):
        result = detail(argv[2], query=argv[3] if len(argv) == 4 else None)
    elif cmd == "search" and len(argv) == 3:
        result = search(argv[2])
    elif cmd == "usage" and len(argv) == 2:
        result = usage()
    elif cmd == "glance" and len(argv) == 2:
        result = glance()
    elif cmd == "stats" and len(argv) <= 3:
        result = stats(int(argv[2]) if len(argv) == 3 else 30)
    elif cmd == "last-trash" and len(argv) == 2:
        result = last_trash()
    elif cmd == "restore" and len(argv) == 2:
        result = restore()
    elif cmd == "brief":
        result = brief(argv[2:])
    elif cmd == "trash" and len(argv) >= 3:
        result = trash_many(argv[2:])
    else:
        raise SystemExit(__doc__)
    json.dump(result, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main(sys.argv)
