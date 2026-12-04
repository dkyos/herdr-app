"""Claude Code's local sessions, for the claude-sessions mod.

  sessions.py list            every session, newest first (JSON array)
  sessions.py detail <file>   one session's facts and its conversation (JSON)
  sessions.py trash <file>    move a session (and its folder) to the Trash

Sessions are ~/.claude/projects/<project>/<id>.jsonl. Running ones are listed in
~/.claude/sessions/<pid>.json. Summaries are cached by file size and mtime.
"""

import json
import os
import shutil
import sys
import time

HOME = os.path.expanduser("~")
CLAUDE = os.path.join(HOME, ".claude")
PROJECTS = os.path.join(CLAUDE, "projects")
RUNNING = os.path.join(CLAUDE, "sessions")
CACHE = os.path.join(HOME, ".cache", "herdr-claude-sessions", "index.json")
CACHE_VERSION = 2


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


def is_tool_result(content):
    return isinstance(content, list) and content and all(
        isinstance(b, dict) and b.get("type") == "tool_result" for b in content)


def summarize(path):
    info = {
        "title": None, "customTitle": None, "aiTitle": None, "summary": None,
        "firstPrompt": None, "lastPrompt": None, "cwd": None, "branch": None,
        "version": None, "started": None, "ended": None, "user": 0, "assistant": 0,
        "models": [],
    }
    models = set()
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            try:
                d = json.loads(line)
            except ValueError:
                continue
            kind = d.get("type")
            if kind == "custom-title":
                info["customTitle"] = d.get("customTitle") or info["customTitle"]
            elif kind == "ai-title":
                info["aiTitle"] = d.get("aiTitle") or info["aiTitle"]
            elif kind == "summary":
                info["summary"] = d.get("summary") or info["summary"]
            elif kind == "last-prompt":
                info["lastPrompt"] = d.get("lastPrompt") or info["lastPrompt"]
            if kind not in ("user", "assistant") or d.get("isSidechain"):
                continue
            info["cwd"] = info["cwd"] or d.get("cwd")
            info["branch"] = d.get("gitBranch") or info["branch"]
            info["version"] = d.get("version") or info["version"]
            ts = d.get("timestamp")
            if ts:
                info["started"] = info["started"] or ts
                info["ended"] = ts
            msg = d.get("message") or {}
            if kind == "assistant":
                info["assistant"] += 1
                if msg.get("model"):
                    models.add(msg["model"])
                continue
            content = msg.get("content")
            if d.get("isMeta") or is_tool_result(content):
                continue
            info["user"] += 1
            if info["firstPrompt"] is None:
                text, _ = text_of(content)
                if text.strip():
                    info["firstPrompt"] = text.strip()[:300]
    info["models"] = sorted(m for m in models if not m.startswith("<"))
    info["title"] = (info["customTitle"] or info["aiTitle"] or info["summary"]
                     or (info["firstPrompt"] or "").split("\n")[0][:120] or None)
    return info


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
    os.makedirs(os.path.dirname(CACHE), exist_ok=True)
    tmp = CACHE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"version": CACHE_VERSION, "files": files}, f)
    os.replace(tmp, CACHE)


def list_sessions():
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
            key = [st.st_size, int(st.st_mtime)]
            hit = cache.get(path)
            if hit and hit.get("key") == key:
                info = hit["info"]
            else:
                try:
                    info = summarize(path)
                except OSError:
                    continue
            fresh[path] = {"key": key, "info": info}
            sid = name[:-len(".jsonl")]
            # A session with no conversation yet (opened and left) has nothing to show.
            if not info["user"] and not info["assistant"] and sid not in live:
                continue
            out.append(dict(info, id=sid, project=project, path=path, size=st.st_size,
                            mtime=int(st.st_mtime * 1000), live=live.get(sid),
                            folder=os.path.isdir(path[:-len(".jsonl")])))
    save_cache(fresh)
    out.sort(key=lambda s: s["mtime"], reverse=True)
    return out


def checked(path):
    real = os.path.realpath(path)
    if not (real.startswith(os.path.realpath(PROJECTS) + os.sep) and real.endswith(".jsonl")
            and os.path.isfile(real)):
        raise SystemExit(json.dumps({"error": "not a Claude Code session file"}))
    return real


def detail(path, limit=300):
    path = checked(path)
    sid = os.path.basename(path)[:-len(".jsonl")]
    info = summarize(path)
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
            messages.append({"role": kind, "text": text, "tools": used, "at": d.get("timestamp")})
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
    elif cmd == "trash" and len(argv) == 3:
        result = trash(argv[2])
    else:
        raise SystemExit(__doc__)
    json.dump(result, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main(sys.argv)
