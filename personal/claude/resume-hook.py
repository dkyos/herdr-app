#!/usr/bin/env python3
# Claude Code hook (SessionStart, SessionEnd and UserPromptSubmit) for Herdr terminals.
#
# Resume: remembers which Claude session runs in which Herdr terminal, so the sidebar can
# bring the chats back after a restart:
#   <app home>/data/claude-resume/<HC_TERMINAL_ID>.json = {session, cwd, transcript}
# A deliberate exit (/exit, ctrl-D, /logout) forgets the terminal's entry; a restart or a
# crash that kills Claude leaves it for the sidebar to resume.
#
# Latest prompt: the last thing typed to Claude in that terminal, for the sidebar's agent
# rows and the pane header:
#   <app home>/data/claude-prompt/<HC_TERMINAL_ID>.json = {prompt, at, session}
# Only its first 300 characters are kept; slash commands are skipped. A new chat (startup,
# /clear) or a deliberate exit forgets it; a resume keeps it.
#
# It never writes to stdout (Claude Code would add that to the prompt) and always exits 0
# (a failing hook must not hold up a prompt).
# Adapted from jordanlyall/herdr-claude-resume (MIT, Copyright (c) 2026 Jordan Lyall).
import json
import os
import sys
import time

APP = os.environ.get("HERDR_APP_HOME") or os.path.expanduser("~/.config/herdr-app")
RESUME = os.path.join(APP, "data", "claude-resume")
PROMPT = os.path.join(APP, "data", "claude-prompt")
DELIBERATE = {"prompt_input_exit", "logout"}
KEEP = 300


def write(folder, name, value):
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, name)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(value, f, ensure_ascii=False)
    os.replace(tmp, path)


def forget(folder, name, sid=None):
    path = os.path.join(folder, name)
    try:
        if sid is not None:
            with open(path, encoding="utf-8") as f:
                if json.load(f).get("session") != sid:
                    return
        os.remove(path)
    except (OSError, ValueError, AttributeError):
        pass


def main():
    term = os.environ.get("HC_TERMINAL_ID", "")
    # Only a terminal id names the file: nothing that could climb out of the folder.
    if not term or not term.replace("-", "").replace("_", "").isalnum():
        return
    try:
        data = json.load(sys.stdin)
    except ValueError:
        return
    if not isinstance(data, dict) or data.get("agent_id"):
        return
    sid = data.get("session_id")
    event = data.get("hook_event_name")
    name = term + ".json"

    if event == "SessionStart" and isinstance(sid, str) and sid:
        write(RESUME, name, {"session": sid, "cwd": data.get("cwd") or os.getcwd(),
                             "transcript": data.get("transcript_path")})
        if data.get("source") in ("startup", "clear"):
            forget(PROMPT, name)
    elif event == "SessionEnd" and data.get("reason") in DELIBERATE:
        forget(RESUME, name, sid)
        forget(PROMPT, name, sid)
    elif event == "UserPromptSubmit":
        prompt = " ".join(str(data.get("prompt") or "").split())
        if not prompt or prompt.startswith("/"):
            return
        if len(prompt) > KEEP:
            prompt = prompt[:KEEP - 1] + "\u2026"
        write(PROMPT, name, {"prompt": prompt, "at": int(time.time() * 1000), "session": sid})


try:
    main()
except BaseException:
    pass
sys.exit(0)
