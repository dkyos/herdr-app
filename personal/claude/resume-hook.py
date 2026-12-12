#!/usr/bin/env python3
# Claude Code hook (SessionStart and SessionEnd) that remembers which Claude session runs in
# which Herdr terminal, so the sidebar can bring the chats back after a restart:
#   <app home>/data/claude-resume/<HC_TERMINAL_ID>.json = {session, cwd, transcript}
# A deliberate exit (/exit, ctrl-D, /logout) forgets the terminal's entry; a restart or a
# crash that kills Claude leaves it for the sidebar to resume.
# Adapted from jordanlyall/herdr-claude-resume (MIT, Copyright (c) 2026 Jordan Lyall).
import json
import os
import sys

APP = os.environ.get("HERDR_APP_HOME") or os.path.expanduser("~/.config/herdr-app")
DIR = os.path.join(APP, "data", "claude-resume")
DELIBERATE = {"prompt_input_exit", "logout"}

term = os.environ.get("HC_TERMINAL_ID", "")
# Only a terminal id names the file: nothing that could climb out of DIR.
if not term or not term.replace("-", "").replace("_", "").isalnum():
    sys.exit(0)
try:
    data = json.load(sys.stdin)
except ValueError:
    sys.exit(0)
if not isinstance(data, dict) or data.get("agent_id"):
    sys.exit(0)
sid = data.get("session_id")
event = data.get("hook_event_name")
path = os.path.join(DIR, term + ".json")

if event == "SessionStart" and isinstance(sid, str) and sid:
    os.makedirs(DIR, exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"session": sid, "cwd": data.get("cwd") or os.getcwd(),
                   "transcript": data.get("transcript_path")}, f)
    os.replace(tmp, path)
elif event == "SessionEnd" and data.get("reason") in DELIBERATE:
    try:
        with open(path, encoding="utf-8") as f:
            if json.load(f).get("session") == sid:
                os.remove(path)
    except (OSError, ValueError, AttributeError):
        pass
