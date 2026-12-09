#!/usr/bin/env python3
"""Claude Code's setup on this Mac, for the Setup view of claude-sessions.

  config.py show                 settings, CLAUDE.md, plugins, hooks, skills, commands, agents,
                                 MCP servers and permissions, with how often each was used and
                                 what looks wrong (JSON)
  config.py plugin <key> on|off  turn a plugin on or off in ~/.claude/settings.json
  config.py hooks-off <id>...    take hooks out of their settings file (kept, to turn back on)
  config.py hooks-on <id>...     put hooks taken out back
  config.py prune-versions <key> move a plugin's old cached versions to the Trash
  config.py market-update <name> claude plugin marketplace update <name>
  config.py items-off <path>...  put your own skills, commands or agents aside (kept to put back)
  config.py items-on <path>...   put them back where they were
  config.py mcp-off <name>       remove a user MCP server with claude mcp remove (kept to put back)
  config.py mcp-on <name>        add it back with claude mcp add-json
  config.py perm-dedupe <rule>   keep one copy of a permission rule per list in each settings file

Every change backs the file up first (~/.cache/herdr-claude-sessions/backups/). Secrets stay
put: credential files are never opened, ~/.claude.json is read for its MCP servers only, and
env and header values are never printed (only their names).
"""

import glob
import hashlib
import json
import os
import re
import shutil
import sys
import subprocess
import time
from urllib.parse import urlsplit

HOME = os.path.expanduser("~")
CLAUDE = os.path.join(HOME, ".claude")
USER_SETTINGS = os.path.join(CLAUDE, "settings.json")
LOCAL_SETTINGS = os.path.join(CLAUDE, "settings.local.json")
MANAGED = "/Library/Application Support/ClaudeCode/managed-settings.json"
STATE = os.path.join(HOME, ".cache", "herdr-claude-sessions")
STASH = os.path.join(STATE, "disabled-hooks.json")
BACKUPS = os.path.join(STATE, "backups")
ASIDE = os.path.join(STATE, "aside")  # skills, commands and agents put aside
ASIDE_LIST = os.path.join(STATE, "aside.json")
MCP_STASH = os.path.join(STATE, "disabled-mcp.json")
DAY = 86400
TOOL_EVENTS = {"PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest"}
SECRETISH = re.compile(r"TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE", re.I)
# A path a hook command runs: absolute, ~/ or the plugin's root.
SCRIPT = re.compile(r"""(?:\$\{?[A-Z_]+\}?|~|(?<![\w.])/)[^\s'";|&()<>]*/[^\s'";|&()<>]+""")
VARIABLE = re.compile(r"\$\{?([A-Z_]+)\}?")
COMMAND_NAME = re.compile(r"<command-name>/?([^<\s]+)</command-name>")


def read_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def tokens(text):
    """About how many tokens a text costs: ~4 characters each in English, ~1 per Korean or
    other non-ASCII character."""
    text = text or ""
    ascii_chars = sum(1 for c in text if ord(c) < 128)
    return round(ascii_chars / 4 + (len(text) - ascii_chars) * 0.9)


def front_matter(path):
    """name and description from a Markdown file's --- front matter (folded values too)."""
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read(20000)
    except OSError:
        return {}
    if not text.startswith("---"):
        return {}
    end = text.find("\n---", 3)
    if end < 0:
        return {}
    out, key, folded = {}, None, []
    for line in text[3:end].splitlines():
        m = re.match(r"^([A-Za-z_-]+):\s*(.*)$", line)
        if m and not line.startswith((" ", "\t")):
            if key and folded:
                out[key] = " ".join(folded)
            key, value = m.group(1), m.group(2).strip()
            folded = []
            if value in (">", "|", ">-", "|-", ">+", "|+", ""):
                out[key] = ""
            else:
                out[key] = value.strip("'\"")
                key = None
        elif key and line.strip():
            folded.append(line.strip())
    if key and folded:
        out[key] = " ".join(folded)
    return out


def dir_size(path):
    total = 0
    for root, _dirs, files in os.walk(path):
        for f in files:
            try:
                total += os.lstat(os.path.join(root, f)).st_size
            except OSError:
                pass
    return total


def live_folders():
    """Folders of the Claude Code sessions open now: their project settings count too."""
    folders = set()
    for path in glob.glob(os.path.join(CLAUDE, "sessions", "*.json")):
        d = read_json(path)
        if isinstance(d, dict) and d.get("cwd"):
            try:
                os.kill(int(d.get("pid")), 0)
            except (OSError, TypeError, ValueError):
                continue
            folders.add(d["cwd"])
    return sorted(folders)


def short(path):
    return "~" + path[len(HOME):] if path.startswith(HOME + os.sep) else path


# ---- What was used, from the session files ------------------------------------------------

def used_counts():
    """{kind: {name: {"n", "n30", "last"}}} for skills, agents, commands and MCP servers."""
    since = time.time() - 30 * DAY
    out = {"skill": {}, "agent": {}, "command": {}, "mcp": {}}

    def bump(kind, name, at):
        e = out[kind].setdefault(name, {"n": 0, "n30": 0, "last": None})
        e["n"] += 1
        if at:
            if at >= since:
                e["n30"] += 1
            if not e["last"] or at > e["last"]:
                e["last"] = at

    files = glob.glob(os.path.join(CLAUDE, "projects", "*", "*.jsonl")) + \
        glob.glob(os.path.join(CLAUDE, "projects", "*", "*", "subagents", "*.jsonl"))
    for path in files:
        try:
            f = open(path, encoding="utf-8", errors="replace")
        except OSError:
            continue
        with f:
            for line in f:
                if '"Skill"' not in line and "mcp__" not in line and "subagent_type" not in line and "<command-name>" not in line:
                    continue
                try:
                    d = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(d, dict):
                    continue
                at = None
                ts = d.get("timestamp")
                if isinstance(ts, str):
                    try:
                        at = time.mktime(time.strptime(ts[:19], "%Y-%m-%dT%H:%M:%S")) - time.timezone
                    except ValueError:
                        at = None
                content = (d.get("message") or {}).get("content")
                if d.get("type") == "user":
                    text = content if isinstance(content, str) else " ".join(
                        b.get("text", "") for b in content or [] if isinstance(b, dict) and b.get("type") == "text")
                    for m in COMMAND_NAME.finditer(text or ""):
                        bump("command", m.group(1), at)
                    continue
                if not isinstance(content, list):
                    continue
                for b in content:
                    if not isinstance(b, dict) or b.get("type") != "tool_use":
                        continue
                    name, args = b.get("name") or "", b.get("input") or {}
                    if name == "Skill" and args.get("skill"):
                        bump("skill", str(args["skill"]).lstrip("/"), at)
                    elif name in ("Agent", "Task") and args.get("subagent_type"):
                        bump("agent", str(args["subagent_type"]), at)
                    elif name.startswith("mcp__"):
                        bump("mcp", name.split("__")[1], at)
    return out


def usage_of(counts, kind, *names):
    n = n30 = 0
    last = None
    for name in names:
        e = counts[kind].get(name)
        if e:
            n += e["n"]
            n30 += e["n30"]
            if e["last"] and (not last or e["last"] > last):
                last = e["last"]
    return {"used": n, "used30": n30, "lastUsed": last}


# ---- Inventory ----------------------------------------------------------------------------

def unique(files):
    """Each file once, by its real path: a session started in ~ makes ~/.claude its project
    folder too, and a link points two names at one file."""
    seen, out = set(), []
    for scope, path in files:
        real = os.path.realpath(path)
        if real not in seen:
            seen.add(real)
            out.append((scope, path))
    return out


def project_dirs(folders):
    """The live folders whose .claude isn't the user's own ~/.claude."""
    mine = os.path.realpath(CLAUDE)
    return [f for f in folders if os.path.realpath(os.path.join(f, ".claude")) != mine]


def settings_files(folders):
    files = [("user", USER_SETTINGS), ("local", LOCAL_SETTINGS)]
    for folder in folders:
        files.append(("project", os.path.join(folder, ".claude", "settings.json")))
        files.append(("projectLocal", os.path.join(folder, ".claude", "settings.local.json")))
    if os.path.exists(MANAGED):
        files.append(("managed", MANAGED))
    return unique(files)


def memory_files(folders):
    files = [("user", os.path.join(CLAUDE, "CLAUDE.md"))]
    for folder in folders:
        files.append(("project", os.path.join(folder, "CLAUDE.md")))
        files.append(("project", os.path.join(folder, ".claude", "CLAUDE.md")))
        files.append(("projectLocal", os.path.join(folder, "CLAUDE.local.md")))
    out = []
    for scope, path in unique(files):
        try:
            with open(path, encoding="utf-8") as f:
                text = f.read()
        except OSError:
            continue
        out.append({"scope": scope, "path": path, "short": short(path), "size": len(text.encode()),
                    "lines": text.count("\n") + 1, "tokens": tokens(text)})
    return out


def markdown_items(folder, kind, source, prefix=""):
    """Skills (folder/<name>/SKILL.md), commands or agents (folder/*.md)."""
    items = []
    paths = glob.glob(os.path.join(folder, "*", "SKILL.md")) if kind == "skill" else glob.glob(os.path.join(folder, "*.md"))
    for path in sorted(paths):
        meta = front_matter(path)
        base = os.path.basename(os.path.dirname(path)) if kind == "skill" else os.path.splitext(os.path.basename(path))[0]
        name = meta.get("name") or base
        description = meta.get("description") or ""
        items.append({"kind": kind, "name": name, "id": prefix + name, "source": source, "path": path,
                      "description": description[:400], "tokens": tokens(f"{name}: {description}")})
    return items


def plugins(settings, counts):
    installed = (read_json(os.path.join(CLAUDE, "plugins", "installed_plugins.json")) or {}).get("plugins") or {}
    markets = read_json(os.path.join(CLAUDE, "plugins", "known_marketplaces.json")) or {}
    enabled = settings.get("enabledPlugins") or {}
    out, items, hooks, servers = [], [], [], []
    for key in sorted(set(installed) | set(enabled)):
        name, _, market = key.partition("@")
        entry = (installed.get(key) or [{}])[0]
        root = entry.get("installPath") or ""
        on = bool(enabled.get(key))
        own = []
        if root and os.path.isdir(root):
            own += markdown_items(os.path.join(root, "skills"), "skill", key, f"{name}:")
            own += markdown_items(os.path.join(root, "commands"), "command", key, f"{name}:")
            own += markdown_items(os.path.join(root, "agents"), "agent", key, f"{name}:")
            hook_file = os.path.join(root, "hooks", "hooks.json")
            data = read_json(hook_file)
            if isinstance(data, dict):
                hooks += hook_entries(data.get("hooks", data), f"plugin:{key}", hook_file, root, editable=False, active=on)
            mcp = read_json(os.path.join(root, ".mcp.json"))
            if isinstance(mcp, dict):
                for server, spec in (mcp.get("mcpServers", mcp) or {}).items():
                    if isinstance(spec, dict):
                        servers.append(server_entry(server, spec, f"plugin:{key}", active=on))
        for it in own:
            it["active"] = on
            it.update(usage_of(counts, it["kind"], it["id"], it["name"]) if it["kind"] != "command"
                      else usage_of(counts, "command", it["id"], it["name"]))
        items += own
        used = sum(i["used"] for i in own)
        used30 = sum(i["used30"] for i in own)
        last = max([i["lastUsed"] for i in own if i["lastUsed"]] or [None], key=lambda x: x or 0)
        # Versions in the cache other than the one in use.
        old = []
        version_dir = os.path.dirname(root) if root else ""
        if version_dir and os.path.isdir(version_dir):
            for v in sorted(os.listdir(version_dir)):
                p = os.path.join(version_dir, v)
                if os.path.isdir(p) and os.path.normpath(p) != os.path.normpath(root):
                    old.append({"version": v, "size": dir_size(p)})
        info = markets.get(market) or {}
        out.append({
            "key": key, "name": name, "market": market, "version": entry.get("version"), "enabled": on,
            "installed": bool(root), "path": root,
            "skills": sum(1 for i in own if i["kind"] == "skill"), "commands": sum(1 for i in own if i["kind"] == "command"),
            "agents": sum(1 for i in own if i["kind"] == "agent"),
            "hooks": sum(1 for h in hooks if h["source"] == f"plugin:{key}"),
            "mcp": sum(1 for s in servers if s["source"] == f"plugin:{key}"),
            "tokens": sum(i["tokens"] for i in own), "used": used, "used30": used30, "lastUsed": last,
            "oldVersions": old, "marketUpdated": info.get("lastUpdated"),
        })
    return out, items, hooks, servers


def hook_id(file, event, matcher, hook):
    raw = f"{file}\n{event}\n{matcher}\n{json.dumps(hook, sort_keys=True)}"
    return hashlib.sha1(raw.encode()).hexdigest()[:12]


def app_missing(path):
    """For a script under ~/.<app>/, the app's name when no such app is installed."""
    m = re.match(re.escape(HOME) + r"/\.([A-Za-z0-9_-]+)/", path)
    if not m or m.group(1).lower() in ("claude", "local", "config", "cache", "npm", "nvm", "bun", "cargo"):
        return None
    app = m.group(1).lower()
    for apps in ("/Applications", os.path.join(HOME, "Applications")):
        for bundle in glob.glob(os.path.join(apps, "*.app")):
            if app in os.path.basename(bundle).lower():
                return None
    if shutil.which(app):
        return None
    return app


def hook_entries(table, source, file, plugin_root=None, editable=True, active=True, project=None):
    out = []
    if not isinstance(table, dict):
        return out
    for event, groups in table.items():
        for g in groups if isinstance(groups, list) else []:
            if not isinstance(g, dict):
                continue
            matcher = g.get("matcher", "")
            for h in g.get("hooks") or []:
                if not isinstance(h, dict):
                    continue
                run = " ".join([h.get("command") or ""] + [str(a) for a in h.get("args") or []])
                command = run.strip() or h.get("prompt") or h.get("url") or ""
                known = {"CLAUDE_PLUGIN_ROOT": plugin_root, "CLAUDE_PROJECT_DIR": project, "HOME": HOME}
                scripts, missing_app = [], None
                for raw in dict.fromkeys(SCRIPT.findall(h.get("command") and run or "")):
                    names = VARIABLE.findall(raw)
                    if any(not known.get(n) for n in names):
                        continue  # set only while the hook runs: can't check it here
                    p = os.path.expanduser(VARIABLE.sub(lambda m: known[m.group(1)], raw))
                    if p.startswith(("/bin/", "/usr/", "/dev/", "/opt/homebrew/bin/")):
                        continue
                    scripts.append({"path": short(p), "exists": os.path.exists(p)})
                    missing_app = missing_app or app_missing(p)
                out.append({
                    "id": hook_id(file, event, matcher, h), "source": source, "file": short(file), "event": event,
                    "matcher": matcher, "type": h.get("type", "command"), "command": command[:600],
                    "timeout": h.get("timeout"), "scripts": scripts, "appMissing": missing_app,
                    "everyTool": event in TOOL_EVENTS and matcher in ("", "*", ".*", None),
                    "editable": editable, "active": active, "disabled": False,
                })
    return out


def safe_url(url):
    """The URL without what may carry a key: no user:password, query or fragment, and a long
    path segment with digits in it (".../s/<key>/mcp") shown as "…"."""
    try:
        u = urlsplit(str(url))
        port = f":{u.port}" if u.port else ""
    except ValueError:
        return "…"
    parts = ["…" if len(p) >= 16 and any(c.isdigit() for c in p) else p for p in u.path.split("/")]
    return f"{u.scheme}://{u.hostname or ''}{port}{'/'.join(parts)}" if u.scheme else "…"


def server_entry(name, spec, source, active=True):
    kind = spec.get("type") or ("stdio" if spec.get("command") else "http")
    target = spec.get("command") or spec.get("url") or ""
    if spec.get("url"):
        target = safe_url(spec["url"])
    found = None
    if spec.get("command"):
        cmd = spec["command"]
        found = bool(shutil.which(cmd) or (os.path.isabs(cmd) and os.path.exists(cmd)))
    return {"name": name, "source": source, "type": kind, "target": target,
            "args": len(spec.get("args") or []), "envKeys": sorted((spec.get("env") or {}).keys()),
            "headerKeys": sorted((spec.get("headers") or {}).keys()), "commandFound": found, "active": active,
            "keepable": keepable(spec)}


def keepable(spec):
    """A server whose settings hold nothing secret, so they can be kept to add it back: no env
    or header values, and no argument that looks like a key or a password."""
    if spec.get("env") or spec.get("headers"):
        return False
    args = [str(a) for a in spec.get("args") or []]
    return not any(SECRETISH.search(a) or "=" in a or (len(a) >= 24 and any(c.isdigit() for c in a)) for a in args)


def mcp_servers(folders):
    """User and local-scope servers from ~/.claude.json, project ones from .mcp.json."""
    out = []
    data = read_json(os.path.join(HOME, ".claude.json")) or {}
    for name, spec in (data.get("mcpServers") or {}).items():
        if isinstance(spec, dict):
            out.append(server_entry(name, spec, "user"))
    projects = data.get("projects") or {}
    for folder in folders:
        for name, spec in ((projects.get(folder) or {}).get("mcpServers") or {}).items():
            if isinstance(spec, dict):
                out.append(server_entry(name, spec, f"local:{short(folder)}"))
        project = read_json(os.path.join(folder, ".mcp.json")) or {}
        for name, spec in (project.get("mcpServers") or {}).items():
            if isinstance(spec, dict):
                out.append(server_entry(name, spec, f"project:{short(folder)}"))
    return out


def stash():
    data = read_json(STASH)
    return data if isinstance(data, list) else []


def show():
    folders = live_folders()
    counts = used_counts()
    files, permissions, hooks, secrets = [], [], [], []
    user = read_json(USER_SETTINGS) or {}
    status_line = None
    default_mode = None
    for scope, path in settings_files(folders):
        data = read_json(path)
        exists = os.path.exists(path)
        if exists:
            files.append({"scope": scope, "path": path, "short": short(path), "size": os.path.getsize(path),
                          "valid": isinstance(data, dict)})
        if not isinstance(data, dict):
            continue
        label = scope if scope in ("user", "local", "managed") else f"{scope}:{short(os.path.dirname(os.path.dirname(path)))}"
        perms = data.get("permissions") or {}
        for kind in ("allow", "ask", "deny"):
            for rule in perms.get(kind) or []:
                permissions.append({"list": kind, "rule": rule, "source": label})
        if perms.get("defaultMode") and (scope != "user" or not default_mode):
            default_mode = perms["defaultMode"]
        project = os.path.dirname(os.path.dirname(path)) if scope.startswith("project") else None
        hooks += hook_entries(data.get("hooks"), label, path, editable=scope in ("user", "local"), project=project)
        if data.get("statusLine") and not status_line:
            status_line = {"command": (data["statusLine"].get("command") or "")[:300], "source": label}
        for key, value in (data.get("env") or {}).items():
            if SECRETISH.search(key) and value:
                secrets.append({"file": short(path), "key": key})
    for h in stash():
        if h.get("hook"):
            e = hook_entries({h["event"]: [{"matcher": h.get("matcher", ""), "hooks": [h["hook"]]}]}, h.get("source", "user"), h["file"])[0]
            e.update({"id": h["id"], "disabled": True, "active": False})
            hooks.append(e)

    plugin_list, plugin_items, plugin_hooks, plugin_servers = plugins(user, counts)
    hooks += plugin_hooks
    items = markdown_items(os.path.join(CLAUDE, "skills"), "skill", "user") + \
        markdown_items(os.path.join(CLAUDE, "commands"), "command", "user") + \
        markdown_items(os.path.join(CLAUDE, "agents"), "agent", "user")
    for folder in project_dirs(folders):
        src = f"project:{short(folder)}"
        items += markdown_items(os.path.join(folder, ".claude", "skills"), "skill", src) + \
            markdown_items(os.path.join(folder, ".claude", "commands"), "command", src) + \
            markdown_items(os.path.join(folder, ".claude", "agents"), "agent", src)
    for it in items:
        it["active"] = True
        it.update(usage_of(counts, it["kind"], it["id"]))
    items += plugin_items
    servers = mcp_servers(folders) + plugin_servers
    for s in servers:
        s.update(usage_of(counts, "mcp", s["name"], f"plugin_{s['source'].split(':', 1)[-1].split('@')[0]}_{s['name']}"))
    memory = memory_files(folders)

    # What every conversation loads, wherever it runs: ~/.claude and the plugins (a project's
    # own CLAUDE.md and skills load only there).
    active = [i for i in items if i["active"] and not i["source"].startswith("project:")]
    cost = {
        "memory": sum(m["tokens"] for m in memory if m["scope"] == "user"),
        "skills": sum(i["tokens"] for i in active if i["kind"] == "skill"),
        "commands": sum(i["tokens"] for i in active if i["kind"] == "command"),
        "agents": sum(i["tokens"] for i in active if i["kind"] == "agent"),
    }
    cost["total"] = sum(cost.values())
    result = {
        "folders": [short(f) for f in folders], "files": files, "memory": memory, "cost": cost,
        "plugins": plugin_list, "hooks": hooks, "items": items, "mcp": servers,
        "permissions": {"defaultMode": default_mode, "rules": permissions}, "statusLine": status_line,
        "markets": [{"name": k, "updated": v.get("lastUpdated")} for k, v in
                    (read_json(os.path.join(CLAUDE, "plugins", "known_marketplaces.json")) or {}).items()],
    }
    result["aside"] = [{k: a[k] for k in ("from", "kind", "name")} for a in aside_list()]
    result["mcpAside"] = [m["name"] for m in mcp_stash()]
    result["findings"] = findings(result, secrets)
    return result


# ---- What looks wrong -----------------------------------------------------------------------

SAFE_ASK = ("Look at the files yourself, explain what you'd change and why, and change nothing until I "
            "approve it. Never open credential files (.credentials*, *.key, ~/.ssh, .env) or print "
            "secret values, and read only mcpServers from ~/.claude.json.")


def ask(task):
    """Claude Code in a new tab, given one finding to fix with the person."""
    return {"kind": "ask", "prompt": f"{task}\n\n{SAFE_ASK}"}


def findings(r, secrets):
    """What looks wrong, each with the change that fixes it: one config.py makes here (after a
    confirm, with a backup or kept to put back), or, where it takes judgment, Claude Code
    asked to work it out with the person."""
    out = []

    def add(level, code, values=None, action=None):
        out.append({"level": level, "code": code, "values": values or {}, "action": action})

    def hooks_fix(hs, task):
        """Hooks out of a settings file; a plugin's hooks go with the plugin; else Claude."""
        ids = [h["id"] for h in hs if h["editable"]]
        if ids:
            return {"kind": "hooks-off", "args": ["hooks-off", *ids], "n": len(ids)}
        keys = {h["source"][len("plugin:"):] for h in hs if h["source"].startswith("plugin:")}
        if len(keys) == 1 and all(h["source"].startswith("plugin:") for h in hs):
            key = keys.pop()
            return {"kind": "plugin-off", "args": ["plugin", key, "off"], "name": key}
        return ask(task)

    live_hooks = [h for h in r["hooks"] if h["active"] and not h["disabled"]]
    by_app = {}
    for h in live_hooks:
        if h["appMissing"]:
            by_app.setdefault(h["appMissing"], []).append(h)
    for app, hs in by_app.items():
        add("warn", "Hooks run a script of {app}, which isn't installed ({n} hooks)", {"app": app, "n": len(hs)},
            hooks_fix(hs, f"These Claude Code hooks run scripts of {app}, which isn't installed: "
                          + "; ".join(f"{h['event']} in {h['file']}: {h['command'][:200]}" for h in hs)
                          + ". Help me remove them or install what they need."))
    for h in live_hooks:
        gone = [x["path"] for x in h["scripts"] if not x["exists"]]
        if gone and not h["appMissing"]:
            add("warn", "A {event} hook runs {path}, which doesn't exist", {"event": h["event"], "path": gone[0]},
                hooks_fix([h], f"A Claude Code {h['event']} hook in {h['file']} runs {gone[0]}, which doesn't exist "
                               f"(command: {h['command'][:200]}). Help me fix or remove it."))
    every = [h for h in live_hooks if h["everyTool"] and not h["appMissing"]]
    if every:
        add("info", "{n} hooks run on every tool call: each adds its run time to every step", {"n": len(every)},
            ask("These Claude Code hooks run on every tool call: "
                + "; ".join(f"{h['event']} ({h['source']}): {h['command'][:160]}" for h in every)
                + ". Measure or estimate what each costs per step, and suggest narrower matchers or removing "
                  "the ones that don't earn their time."))

    for p in r["plugins"]:
        if not p["enabled"]:
            continue
        off = {"kind": "plugin-off", "args": ["plugin", p["key"], "off"], "name": p["key"]}
        if not p["used"] and p["tokens"]:
            add("warn" if p["tokens"] >= 500 else "info", "Plugin {name} was never used, yet its {n} skills, commands and agents cost about {tokens} tokens in every conversation",
                {"name": p["name"], "n": p["skills"] + p["commands"] + p["agents"], "tokens": p["tokens"]}, off)
        elif not p["used30"] and p["tokens"]:
            add("info", "Plugin {name} wasn't used in 30 days (about {tokens} tokens in every conversation)",
                {"name": p["name"], "tokens": p["tokens"]}, off)
        old = sum(v["size"] for v in p["oldVersions"])
        if old > 5 * 1024 * 1024:
            add("info", "Old versions of plugin {name} take {size} in the plugin cache", {"name": p["name"], "size": old},
                {"kind": "prune-versions", "args": ["prune-versions", p["key"]], "name": p["name"],
                 "n": len(p["oldVersions"]), "size": old})
    for m in r["markets"]:
        if m["updated"]:
            try:
                age = (time.time() - time.mktime(time.strptime(m["updated"][:19], "%Y-%m-%dT%H:%M:%S")) + time.timezone) / DAY
            except ValueError:
                continue
            if age > 60:
                add("info", "Marketplace {name} was last updated {n} days ago: /plugin marketplace update", {"name": m["name"], "n": int(age)},
                    {"kind": "market-update", "args": ["market-update", m["name"]], "name": m["name"]})

    unused = [i for i in r["items"] if i["active"] and i["source"] == "user" and not i["used30"]]
    if unused:
        add("info", "{n} of your own skills, commands and agents weren't used in 30 days: {names}",
            {"n": len(unused), "names": ", ".join(i["name"] for i in unused[:6])},
            {"kind": "items-off", "args": ["items-off", *[i["path"] for i in unused]], "n": len(unused)})
    if r.get("aside"):
        add("info", "{n} of your skills, commands and agents are put aside: {names}",
            {"n": len(r["aside"]), "names": ", ".join(a["name"] for a in r["aside"][:6])},
            {"kind": "items-on", "args": ["items-on", *[a["from"] for a in r["aside"]]], "n": len(r["aside"])})
    for s in r["mcp"]:
        if not s["active"]:
            continue
        if s["source"].startswith("plugin:"):
            key = s["source"][len("plugin:"):]
            fix = {"kind": "plugin-off", "args": ["plugin", key, "off"], "name": key}
        elif s["source"] == "user" and s.get("keepable"):
            fix = {"kind": "mcp-off", "args": ["mcp-off", s["name"]], "name": s["name"]}
        else:
            fix = None
        if s["commandFound"] is False:
            add("warn", "MCP server {name} starts {command}, which isn't found", {"name": s["name"], "command": s["target"]},
                ask(f"My Claude Code MCP server {s['name']} ({s['source']}) starts {s['target']}, which isn't on PATH. "
                    "Help me install it, fix the command, or remove the server."))
        elif not s["used30"]:
            add("info", "MCP server {name} wasn't used in 30 days; its tools still load", {"name": s["name"]},
                fix or ask(f"My Claude Code MCP server {s['name']} ({s['source']}) wasn't used in 30 days. "
                           "Help me decide whether to remove it, and do it with claude mcp remove if I agree."))
    if r.get("mcpAside"):
        add("info", "MCP servers put aside: {names}", {"names": ", ".join(r["mcpAside"])},
            {"kind": "mcp-on", "args": ["mcp-on", *r["mcpAside"]], "n": len(r["mcpAside"])})

    if r["cost"]["total"] > 8000:
        add("info", "About {n} tokens of instructions, skills and agents load before every conversation", {"n": r["cost"]["total"]},
            ask(f"About {r['cost']['total']} tokens load before every Claude Code conversation "
                f"(~/.claude/CLAUDE.md {r['cost']['memory']}, skills {r['cost']['skills']}, commands {r['cost']['commands']}, "
                f"agents {r['cost']['agents']}). Find what to trim, merge or move into a project, biggest win first."))

    seen = {}
    for p in r["permissions"]["rules"]:
        seen.setdefault(p["rule"], []).append(p)
    for rule, ps in seen.items():
        lists = sorted({p["list"] for p in ps})
        where = "; ".join(f"{p['list']} in {p['source']}" for p in ps)
        if len(lists) > 1:
            add("warn", "Permission {rule} is in both {lists}: deny wins over ask, ask over allow", {"rule": rule, "lists": " · ".join(lists)},
                ask(f"The Claude Code permission rule {rule} is in more than one list ({where}). Deny wins over ask, "
                    "ask over allow. Help me decide which list it belongs in and remove the others."))
        elif len(ps) > 1:
            same_file = len({p["source"] for p in ps}) < len(ps) and all(p["source"] in ("user", "local") for p in ps)
            add("info", "Permission {rule} is listed {n} times", {"rule": rule, "n": len(ps)},
                {"kind": "perm-dedupe", "args": ["perm-dedupe", rule], "name": rule} if same_file else
                ask(f"The Claude Code permission rule {rule} is listed in several settings files ({where}). "
                    "Help me keep it in the one place it belongs."))
    for x in secrets:
        add("warn", "{file} keeps {key} in plain text (env)", x,
            ask(f"{x['file']} keeps {x['key']} in its env block in plain text. Without printing the value, help me "
                "move it out (for example to the macOS keychain or a shell profile the settings file doesn't hold) "
                "and check the file isn't in a git repository."))
    for f in r["files"]:
        if not f["valid"]:
            add("warn", "{file} isn't valid JSON: Claude Code ignores it", {"file": f["short"]},
                ask(f"{f['short']} isn't valid JSON, so Claude Code ignores it. Find the error and fix it, keeping every setting."))
    order = {"warn": 0, "info": 1}
    out.sort(key=lambda f: order[f["level"]])
    return out


# ---- Changes ----------------------------------------------------------------------------

def backup(path):
    os.makedirs(BACKUPS, exist_ok=True)
    name = os.path.basename(path)
    stamp = time.strftime('%Y%m%d-%H%M%S')
    dest, n = os.path.join(BACKUPS, f"{name}.{stamp}"), 1
    while os.path.exists(dest):  # two changes in one second keep both
        n += 1
        dest = os.path.join(BACKUPS, f"{name}.{stamp}-{n}")
    shutil.copy2(path, dest)
    return dest


def write_json(path, data):
    """Replaced in one step, through a link (a dotfiles repo), keeping the file's mode."""
    path = os.path.realpath(path)
    tmp = f"{path}.herdr.{os.getpid()}"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        if os.path.exists(path):
            shutil.copymode(path, tmp)
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def set_plugin(key, on):
    data = read_json(USER_SETTINGS)
    if not isinstance(data, dict):
        raise SystemExit(json.dumps({"error": "~/.claude/settings.json can't be read"}))
    saved = backup(USER_SETTINGS)
    data.setdefault("enabledPlugins", {})[key] = on
    write_json(USER_SETTINGS, data)
    return {"key": key, "enabled": on, "backup": short(saved)}


def hooks_off(ids):
    ids = set(ids)
    kept = stash()
    done, backups, writes = [], [], []
    for path, source in ((USER_SETTINGS, "user"), (LOCAL_SETTINGS, "local")):
        data = read_json(path)
        if not isinstance(data, dict) or not isinstance(data.get("hooks"), dict):
            continue
        changed = False
        for event in list(data["hooks"]):
            groups = data["hooks"][event]
            for g in list(groups) if isinstance(groups, list) else []:
                matcher = g.get("matcher", "")
                for h in list(g.get("hooks") or []):
                    hid = hook_id(path, event, matcher, h)
                    if hid in ids:
                        g["hooks"].remove(h)
                        kept.append({"id": hid, "file": path, "source": source, "event": event, "matcher": matcher,
                                     "hasMatcher": "matcher" in g,
                                     "hook": h, "at": int(time.time())})
                        done.append(hid)
                        changed = True
                if not g.get("hooks"):
                    groups.remove(g)
            if not groups:
                del data["hooks"][event]
        if changed:
            if not data["hooks"]:
                del data["hooks"]
            writes.append((path, data))
    if not writes:
        return {"off": done, "backups": backups}
    # The stash first: a hook taken out of settings is always somewhere to put back from.
    os.makedirs(STATE, exist_ok=True)
    before = stash()
    write_json(STASH, kept)
    written = 0
    try:
        for path, data in writes:
            backups.append(short(backup(path)))
            write_json(path, data)
            written += 1
    except BaseException:
        if not written:  # nothing taken out after all: the stash goes back as it was
            write_json(STASH, before)
        raise
    return {"off": done, "backups": backups}


def hooks_on(ids):
    ids = set(ids)
    kept, rest, done, backups = stash(), [], [], []
    by_file = {}
    for h in kept:
        (by_file.setdefault(h["file"], []) if h["id"] in ids else rest).append(h)
    for path, entries in by_file.items():
        data = read_json(path)
        if not isinstance(data, dict):
            rest += entries
            continue
        backups.append(short(backup(path)))
        table = data.setdefault("hooks", {})
        for e in entries:
            groups = table.setdefault(e["event"], [])
            group = next((g for g in groups if g.get("matcher", "") == e["matcher"]), None)
            if group is None:
                # A group that had a matcher, even "", gets it back as it was.
                had = e.get("hasMatcher", e["matcher"] not in ("", None))
                group = {"matcher": e["matcher"], "hooks": []} if had else {"hooks": []}
                groups.append(group)
            group.setdefault("hooks", []).append(e["hook"])
            done.append(e["id"])
        write_json(path, data)
    write_json(STASH, rest)
    return {"on": done, "backups": backups}


def aside_list():
    data = read_json(ASIDE_LIST)
    return data if isinstance(data, list) else []


def mcp_stash():
    data = read_json(MCP_STASH)
    return data if isinstance(data, list) else []


def trash_path(path, label):
    """`path` into the Trash under a name that says what it was."""
    dest = os.path.join(HOME, ".Trash", f"{label}-{time.strftime('%Y%m%d-%H%M%S')}")
    n = 1
    while os.path.exists(dest):
        n += 1
        dest = f"{dest}-{n}"
    shutil.move(path, dest)
    return dest


def prune_versions(key):
    """A plugin's cached versions other than the one installed, to the Trash."""
    entry = ((read_json(os.path.join(CLAUDE, "plugins", "installed_plugins.json")) or {}).get("plugins") or {}).get(key)
    root = os.path.realpath((entry or [{}])[0].get("installPath") or "")
    cache = os.path.realpath(os.path.join(CLAUDE, "plugins", "cache"))
    if not root or not root.startswith(cache + os.sep) or not os.path.isdir(root):
        raise SystemExit(json.dumps({"error": f"{key} isn't installed in the plugin cache"}))
    moved = []
    versions = os.path.dirname(root)
    for v in sorted(os.listdir(versions)):
        p = os.path.join(versions, v)
        if os.path.isdir(p) and os.path.realpath(p) != root:
            trash_path(p, f"claude-plugin-{key.split('@')[0]}-{v}")
            moved.append(v)
    return {"trashed": moved}


def claude_bin():
    for c in (shutil.which("claude"), os.path.join(HOME, ".local", "bin", "claude"),
              os.path.join(CLAUDE, "local", "claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude"):
        if c and os.path.isfile(c) and os.access(c, os.X_OK):
            return c
    raise SystemExit(json.dumps({"error": "the claude command isn't found"}))


def run_claude(args, timeout=180):
    """The claude CLI's answer (its last lines): the changes it owns are made by it."""
    try:
        r = subprocess.run([claude_bin(), *args], capture_output=True, text=True, timeout=timeout,
                           stdin=subprocess.DEVNULL, cwd=HOME)
    except subprocess.TimeoutExpired:
        raise SystemExit(json.dumps({"error": f"claude {' '.join(args[:3])} took too long"}))
    out = (r.stdout + r.stderr).strip()[-600:]
    if r.returncode != 0:
        raise SystemExit(json.dumps({"error": out or f"claude {' '.join(args[:3])} failed"}))
    return out


def market_update(name):
    return {"output": run_claude(["plugin", "marketplace", "update", name])}


def own_item(path):
    """The file or skill folder of one of your own skills, commands or agents in ~/.claude."""
    real = os.path.realpath(path)
    for kind, folder in (("skill", "skills"), ("command", "commands"), ("agent", "agents")):
        base = os.path.realpath(os.path.join(CLAUDE, folder))
        if real.startswith(base + os.sep):
            rel = os.path.relpath(real, base)
            if kind == "skill":
                parts = rel.split(os.sep)
                if len(parts) == 2 and parts[1] == "SKILL.md":
                    return kind, os.path.join(base, parts[0])
            elif os.sep not in rel and rel.endswith(".md"):
                return kind, real
    raise SystemExit(json.dumps({"error": f"{short(path)} isn't one of your skills, commands or agents"}))


def items_off(paths):
    """Moved out of ~/.claude into the aside folder, remembered to put back."""
    kept, done = aside_list(), []
    for path in paths:
        kind, item = own_item(path)
        dest = os.path.join(ASIDE, kind, os.path.basename(item))
        n = 1
        while os.path.exists(dest):
            n += 1
            dest = os.path.join(ASIDE, kind, f"{os.path.basename(item)}-{n}")
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        shutil.move(item, dest)
        name = os.path.basename(item)[:-3] if item.endswith(".md") else os.path.basename(item)
        kept.append({"from": item, "to": dest, "kind": kind, "name": name, "at": int(time.time())})
        write_json(ASIDE_LIST, kept)
        done.append(name)
    return {"aside": done, "where": short(ASIDE)}


def items_on(froms):
    kept, done, skipped = aside_list(), [], []
    rest = []
    for a in kept:
        if a["from"] not in froms:
            rest.append(a)
        elif os.path.exists(a["from"]):
            skipped.append({"name": a["name"], "error": "something new is in its place"})
            rest.append(a)
        elif not os.path.exists(a["to"]):
            skipped.append({"name": a["name"], "error": "its aside copy is gone"})
        else:
            os.makedirs(os.path.dirname(a["from"]), exist_ok=True)
            shutil.move(a["to"], a["from"])
            done.append(a["name"])
    os.makedirs(STATE, exist_ok=True)
    write_json(ASIDE_LIST, rest)
    return {"back": done, "skipped": skipped}


def mcp_off(name):
    """A user-scope server removed with claude mcp remove; its settings kept to add it back.
    Only servers with nothing secret in their settings (see keepable)."""
    spec = ((read_json(os.path.join(HOME, ".claude.json")) or {}).get("mcpServers") or {}).get(name)
    if not isinstance(spec, dict):
        raise SystemExit(json.dumps({"error": f"no user MCP server {name}"}))
    if not keepable(spec):
        raise SystemExit(json.dumps({"error": f"{name} has secrets in its settings: remove it with claude mcp remove yourself"}))
    kept = [m for m in mcp_stash() if m["name"] != name] + [{"name": name, "spec": spec, "at": int(time.time())}]
    os.makedirs(STATE, exist_ok=True)
    write_json(MCP_STASH, kept)  # first: removed is always somewhere to put back from
    run_claude(["mcp", "remove", name, "-s", "user"])
    return {"off": name}


def mcp_on(names):
    kept, done = mcp_stash(), []
    for m in list(kept):
        if m["name"] in names:
            run_claude(["mcp", "add-json", m["name"], json.dumps(m["spec"]), "-s", "user"])
            kept.remove(m)
            write_json(MCP_STASH, kept)
            done.append(m["name"])
    return {"back": done}


def perm_dedupe(rule):
    """One copy of `rule` per list in each of your settings files."""
    backups = []
    for path in (USER_SETTINGS, LOCAL_SETTINGS):
        data = read_json(path)
        perms = data.get("permissions") if isinstance(data, dict) else None
        if not isinstance(perms, dict):
            continue
        changed = False
        for kind in ("allow", "ask", "deny"):
            rules = perms.get(kind)
            if isinstance(rules, list) and rules.count(rule) > 1:
                first = rules.index(rule)
                perms[kind] = [x for i, x in enumerate(rules) if x != rule or i == first]
                changed = True
        if changed:
            backups.append(short(backup(path)))
            write_json(path, data)
    return {"rule": rule, "backups": backups}


def main(argv):
    if len(argv) < 2:
        raise SystemExit(__doc__)
    cmd = argv[1]
    if cmd == "show" and len(argv) == 2:
        result = show()
    elif cmd == "plugin" and len(argv) == 4 and argv[3] in ("on", "off"):
        result = set_plugin(argv[2], argv[3] == "on")
    elif cmd == "hooks-off" and len(argv) >= 3:
        result = hooks_off(argv[2:])
    elif cmd == "hooks-on" and len(argv) >= 3:
        result = hooks_on(argv[2:])
    elif cmd == "prune-versions" and len(argv) == 3:
        result = prune_versions(argv[2])
    elif cmd == "market-update" and len(argv) == 3:
        result = market_update(argv[2])
    elif cmd == "items-off" and len(argv) >= 3:
        result = items_off(argv[2:])
    elif cmd == "items-on" and len(argv) >= 3:
        result = items_on(argv[2:])
    elif cmd == "mcp-off" and len(argv) == 3:
        result = mcp_off(argv[2])
    elif cmd == "mcp-on" and len(argv) >= 3:
        result = mcp_on(argv[2:])
    elif cmd == "perm-dedupe" and len(argv) == 3:
        result = perm_dedupe(argv[2])
    else:
        raise SystemExit(__doc__)
    json.dump(result, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main(sys.argv)
