"""Claude Code's local sessions, for the claude-sessions mod.

  sessions.py list            every session, newest first (JSON array)
  sessions.py detail <file>   one session's facts and its conversation (JSON)
  sessions.py trash <file>    move a session (and its folder) to the Trash
  sessions.py stats [days]    activity over the last <days> days (0: all), JSON

Sessions are ~/.claude/projects/<project>/<id>.jsonl. Running ones are listed in
~/.claude/sessions/<pid>.json. Summaries are cached by file size and mtime.
"""

import datetime
import glob
import json
import os
import re
import shutil
import sys
import time

HOME = os.path.expanduser("~")
CLAUDE = os.path.join(HOME, ".claude")
PROJECTS = os.path.join(CLAUDE, "projects")
RUNNING = os.path.join(CLAUDE, "sessions")
CACHE = os.path.join(HOME, ".cache", "herdr-claude-sessions", "index.json")
CACHE_VERSION = 5
# User records that aren't the person's prompt: what Claude Code itself sends (a finished
# background task) or a shell command typed with `!` and its output.
NOT_PROMPT = ("<task-notification>", "<bash-input>", "<bash-stdout>", "<bash-stderr>", "<local-command-stdout>")
REMINDER = re.compile(r"<system-reminder>.*?</system-reminder>\s*", re.S)
IDLE_GAP = 30 * 60  # seconds: a longer pause doesn't count as active time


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
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            try:
                d = json.loads(line)
            except ValueError:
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


def subagent_files(path):
    return sorted(glob.glob(os.path.join(path[:-len(".jsonl")], "subagents", "*.jsonl")))


def summarize(path):
    info = {
        "title": None, "customTitle": None, "aiTitle": None, "summary": None,
        "firstPrompt": None, "lastPrompt": None, "cwd": None, "branch": None,
        "version": None, "started": None, "ended": None, "user": 0, "assistant": 0,
        "models": [],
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
            live[d["sessionId"]] = {"pid": pid, "status": d.get("status"), "name": d.get("name")}
    return live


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
    return [s for s, _ in index()]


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
            out.append((dict(info, id=sid, project=project, path=path, size=st.st_size,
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
    for s, st in index():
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


def checked(path):
    real = os.path.realpath(path)
    if not (real.startswith(os.path.realpath(PROJECTS) + os.sep) and real.endswith(".jsonl")
            and os.path.isfile(real)):
        raise SystemExit(json.dumps({"error": "not a Claude Code session file"}))
    return real


def detail(path, limit=300):
    path = checked(path)
    sid = os.path.basename(path)[:-len(".jsonl")]
    info, _ = summarize(path)
    messages, tools = [], {}
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            try:
                d = json.loads(line)
            except ValueError:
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
    total = len(messages)
    return dict(info, id=sid, path=path, size=st.st_size, mtime=int(st.st_mtime * 1000),
                live=running().get(sid), tools=sorted(tools.items(), key=lambda kv: -kv[1]),
                total=total, messages=messages[-limit:])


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
    return {"trashed": dest}


def main(argv):
    if len(argv) < 2:
        raise SystemExit(__doc__)
    cmd = argv[1]
    if cmd == "list":
        result = list_sessions()
    elif cmd == "detail" and len(argv) == 3:
        result = detail(argv[2])
    elif cmd == "stats" and len(argv) <= 3:
        result = stats(int(argv[2]) if len(argv) == 3 else 30)
    elif cmd == "trash" and len(argv) == 3:
        result = trash(argv[2])
    else:
        raise SystemExit(__doc__)
    json.dump(result, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main(sys.argv)
