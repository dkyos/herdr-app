#!/usr/bin/python3
"""Keeps an Obsidian vault the same on several Macs through a private GitHub repository.

    sync.py preview --vault DIR             what would be uploaded (changes nothing)
    sync.py setup --vault DIR --repo NAME   makes or joins the private repository, first sync
    sync.py run [--due]                     one sync (--due: only when the interval has passed)
    sync.py set [--enabled 0|1] [--minutes N]
    sync.py allow-delete                    syncs a large deletion that was held back
    sync.py resolve --file COPY --keep original|copy
    sync.py status

Every command prints one JSON object. Nothing is ever force-pushed or reset. When a note changed
on two Macs, changes to different lines are merged; otherwise this Mac's note keeps its name and
the other is saved beside it as "<name> (sync conflict <time>)". What `resolve` puts away goes to
the Trash. A file holding a token or a password is never uploaded. Runs while Herdr is open: a launchd job would need its own access to ~/Documents.
"""
import argparse
import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
import time
import unicodedata

HOME = os.path.expanduser("~")
DATA = os.path.join(os.environ.get("HERDR_APP_HOME") or os.path.join(HOME, ".config/herdr-app"), "data/vault-sync")
BRANCH = "main"
MAX_FILE = 95 * 1024 * 1024  # GitHub refuses files over 100 MB.
QUIET = 45                   # Seconds without a change before a scheduled sync,
STARVED = 600                # but no longer than this since the last one.
COPY = re.compile(r" \(sync conflict \d{4}-\d\d-\d\d \d{6}(?: \d+)?\)")
SKIP_DIRS = [".git", ".trash", ".venv", "venv", "node_modules", "site-packages", "__pycache__"]
EXCLUDE = """# Written by Herdr's vault sync; edits here are replaced.
.DS_Store
.trash/
.venv/
venv/
node_modules/
site-packages/
__pycache__/
.obsidian/workspace*.json
.obsidian/cache
.env
.env.*
*.pem
*.key
id_rsa*
id_ed25519*
.netrc
.npmrc
"""


# A file with one of these never leaves this Mac: a token stays in a repository's history.
SECRET = re.compile(rb"""(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}
|(?:AKIA|ASIA)[0-9A-Z]{16}
|\bsk-[A-Za-z0-9_-]{24,}
|xox[abeprs]-[A-Za-z0-9-]{10,}|hooks\.slack\.com/(?:services|workflows)/T[A-Z0-9]+/
|AIza[0-9A-Za-z_-]{35}|GOCSPX-[A-Za-z0-9_-]{20,}
|\b(?:ntn_|secret_)[A-Za-z0-9]{30,}
|\b(?:hf_|npm_|glpat-|pplx-|gsk_)[A-Za-z0-9_-]{20,}
|BEGIN\ [A-Z\ ]*PRIVATE\ KEY
|\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}
|://[^/\s:@]+:[^/\s:@]{6,}@
|\bBearer\s+[A-Za-z0-9._~+/-]{24,}
|(?i:(?:api|access|secret|auth)[_-]?(?:key|token|secret))["']?\s*[:=]\s*["']?[A-Za-z0-9_/+.-]{20,}
|(?i:password|passwd|pwd|\xeb\xb9\x84\xeb\xb0\x80\xeb\xb2\x88\xed\x98\xb8|\xed\x8c\xa8\xec\x8a\xa4\xec\x9b\x8c\xeb\x93\x9c)["']?[ \t]*[:=][ \t]*["']?[^\s"']{6,}
""", re.X)


class SyncError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def read(name, default):
    try:
        with open(os.path.join(DATA, name), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def write(name, value):
    os.makedirs(DATA, exist_ok=True)
    path = os.path.join(DATA, name)
    with open(path + ".tmp", "w", encoding="utf-8") as f:
        json.dump(value, f, ensure_ascii=False, indent=1)
    os.replace(path + ".tmp", path)


def tool(name):
    path = shutil.which(name, path=os.environ.get("PATH", "") + ":/opt/homebrew/bin:/usr/local/bin:/usr/bin")
    if not path:
        raise SyncError("no-" + name, name + " isn't installed")
    return path


def is_local(repo):  # A folder instead of GitHub: for the tests.
    return repo.startswith("/")


class Vault:
    def __init__(self, root):
        self.root = os.path.realpath(root)
        self.held = []
        if not os.path.isdir(self.root):
            raise SyncError("no-vault", "The vault folder isn't there: " + root)
        if self.root in (os.path.realpath(HOME), "/"):
            raise SyncError("bad-vault", "Pick the vault's own folder")

    def git(self, *args, ok=(0,), raw=False, timeout=540):
        env = dict(os.environ, GIT_TERMINAL_PROMPT="0", LC_ALL="C", GIT_MERGE_AUTOEDIT="no")
        for name in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"):
            env.pop(name, None)
        try:
            p = subprocess.run([tool("git"), "-C", self.root, *args], env=env, stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
        except subprocess.TimeoutExpired:
            raise SyncError("timeout", "git " + args[0] + " took too long")
        if ok is not None and p.returncode not in ok:
            text = re.sub(r"//[^/@\s]+@", "//", p.stderr.decode("utf-8", "replace").strip())
            raise SyncError(self.reason(text), text[-600:] or "git " + args[0] + " failed")
        out = p.stdout if raw else p.stdout.decode("utf-8", "surrogateescape")
        return (p.returncode, out) if ok is None or len(ok) > 1 else out

    @staticmethod
    def reason(text):
        if re.search(r"Could not resolve host|unable to access|Failed to connect|timed out|Operation too slow", text) and "403" not in text:
            return "offline"
        if re.search(r"Authentication failed|could not read Username|\b403\b|Repository not found", text):
            return "auth"
        return "git"

    def names(self, *args):
        return [n for n in self.git(*args).split("\0") if n]

    def path(self, rel):
        return os.path.join(self.root, rel)

    def has(self, ref):
        return self.git("rev-parse", "-q", "--verify", ref + "^{commit}", ok=None)[0] == 0

    def merging(self):
        return self.git("rev-parse", "-q", "--verify", "MERGE_HEAD", ok=None)[0] == 0

    def scan(self):
        """What is uploaded, what is too big, and folders that are repositories of their own."""
        count = size = 0
        big, nested, newest = [], [], 0
        for folder, dirs, files in os.walk(self.root):
            if folder != self.root and (".git" in dirs or ".git" in files):
                nested.append(os.path.relpath(folder, self.root))
                dirs[:] = []
                continue
            dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
            for name in files:
                path = os.path.join(folder, name)
                try:
                    st = os.lstat(path)
                except OSError:
                    continue
                if st.st_size > MAX_FILE:
                    big.append(os.path.relpath(path, self.root))
                    continue
                count, size = count + 1, size + st.st_size
                if not name.startswith("workspace") and name != ".DS_Store":
                    newest = max(newest, st.st_mtime)
        return {"files": count, "bytes": size, "big": big, "nested": nested, "newest": newest}

    def secrets(self):
        """Files with something like a token or password in them. Read again only when changed."""
        old, new, held = read("secrets.json", {}), {}, []
        for folder, dirs, files in os.walk(self.root):
            if folder != self.root and (".git" in dirs or ".git" in files):
                dirs[:] = []
                continue
            dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
            for name in files:
                path = os.path.join(folder, name)
                try:
                    st = os.lstat(path)
                    if not os.path.isfile(path) or os.path.islink(path) or st.st_size > MAX_FILE:
                        continue
                    key = [st.st_size, st.st_mtime_ns, len(SECRET.pattern)]
                    seen = old.get(path)
                    if not seen or seen[0] != key:
                        with open(path, "rb") as f:
                            data = f.read()
                        seen = [key, b"\0" not in data[:8192] and bool(SECRET.search(data))]
                except OSError as e:
                    raise SyncError("other", "Can't read %s: %s" % (name, e.strerror))
                new[path] = seen
                if seen[1]:
                    held.append(unicodedata.normalize("NFC", os.path.relpath(path, self.root)))
        write("secrets.json", new)
        return sorted(held)

    def exclude(self, found):
        quote = lambda p: "/" + re.sub(r"([\\*?\[\] ])", r"\\\1", p)
        text = EXCLUDE + "".join(quote(p) + "\n" for p in found["big"] + self.held) + "".join(quote(p) + "/\n" for p in found["nested"])
        path = self.path(".git/info/exclude")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        # A synced file that has grown past the limit would block every push from now on.
        tracked = set(self.names("ls-files", "-z"))
        for rel in found["big"]:
            if rel in tracked:
                raise SyncError("big-file", rel + " has grown over 95 MB")

    def commit(self, allow_delete):
        self.git("add", "-A")
        # A synced note that has a token now: its last clean version stays in the repository.
        changed = set(self.names("diff", "--cached", "--name-only", "--no-renames", "-z")) & set(self.held)
        for rel in changed:
            self.git("reset", "-q", "--", ":(literal)" + rel)
        gone = len(self.names("diff", "--cached", "--name-only", "--diff-filter=D", "--no-renames", "-z"))
        if gone and not allow_delete:
            before = len(self.names("ls-tree", "-r", "--name-only", "-z", "HEAD")) if self.has("HEAD") else 0
            moved = sum(1 for s in self.names("diff", "--cached", "--name-status", "-M", "--diff-filter=R", "-z") if re.match(r"R\d+$", s))
            if gone - moved > max(20, before * 0.1):
                self.git("reset", "-q")  # Only the index: the files stay as they are.
                error = SyncError("many-deleted", "%d files are gone here" % (gone - moved))
                error.count = gone - moved
                raise error
        if self.git("diff", "--cached", "--quiet", ok=(0, 1))[0] == 1:
            host = os.uname().nodename.split(".")[0]
            self.git("commit", "-q", "-m", "vault: sync from " + host)

    def copy_name(self, rel):
        base, ext = os.path.splitext(rel)
        base = COPY.sub("", base)
        stamp = time.strftime("%Y-%m-%d %H%M%S")
        n = 1
        while True:
            name = "%s (sync conflict %s%s)%s" % (base, stamp, "" if n == 1 else " %d" % n, ext)
            if not os.path.lexists(self.path(name)):
                return name
            n += 1

    def settle(self):
        """Ends a merge: this Mac's version keeps the name, the other becomes a copy beside it."""
        stages = {}
        for entry in self.names("ls-files", "-u", "-z"):
            meta, rel = entry.split("\t", 1)
            mode, sha, stage = meta.split()
            stages.setdefault(rel, {})[stage] = (mode, sha)
        for rel, side in stages.items():
            ours, theirs = side.get("2"), side.get("3")
            if any(s and s[0] not in ("100644", "100755") for s in (ours, theirs)):
                raise SyncError("git", "Can't merge " + rel)
            for kept, name in ((ours or theirs, rel), (theirs if ours else None, None)):
                if not kept:
                    continue
                name = name or self.copy_name(rel)
                os.makedirs(os.path.dirname(self.path(name)), exist_ok=True)
                with open(self.path(name) + ".synctmp", "wb") as f:
                    f.write(self.git("cat-file", "blob", kept[1], raw=True))
                os.replace(self.path(name) + ".synctmp", self.path(name))
                self.git("add", "-f", "--", name)
        self.git("commit", "-q", "--no-edit")

    def merge(self):
        ref = "origin/" + BRANCH
        if not self.has(ref) or self.git("merge-base", "--is-ancestor", ref, "HEAD", ok=None)[0] == 0:
            return False
        code, _ = self.git("-c", "merge.renames=false", "-c", "merge.conflictStyle=merge", "merge", "--no-edit",
                           "--allow-unrelated-histories", ref, ok=None)
        if code and not self.merging():
            # A note was saved while this ran, so git left everything alone: next time.
            raise SyncError("busy", "The vault changed during the sync")
        if code:
            try:
                self.settle()
            except SyncError:
                self.git("merge", "--abort", ok=None)
                raise
        return True

    def copies(self):
        return sorted(r for r in self.names("ls-files", "-z") if COPY.search(r) and os.path.exists(self.path(r)))

    def sync(self, allow_delete=False):
        lock = self.path(".git/index.lock")
        if os.path.exists(lock) and time.time() - os.path.getmtime(lock) > 900:
            os.unlink(lock)  # Left by a git that was stopped; no sync of ours is running.
        self.held = self.secrets()
        self.exclude(self.scan())
        if self.merging():
            self.settle()
        self.commit(allow_delete)
        received = False
        for attempt in range(4):
            self.git("fetch", "-q", "origin")
            received = self.merge() or received
            if not self.has("HEAD"):
                break
            if self.has("origin/" + BRANCH) and self.git("rev-parse", "HEAD") == self.git("rev-parse", "origin/" + BRANCH):
                break
            try:
                self.git("push", "-q", "origin", "HEAD:refs/heads/" + BRANCH)
                break
            except SyncError as e:
                # Another Mac pushed in between: take its changes and try again.
                if attempt == 3 or not re.search(r"fetch first|non-fast-forward|rejected|cannot lock ref", str(e)):
                    raise
        return received


def gh(*args):
    env = dict(os.environ, GH_PROMPT_DISABLED="1", NO_COLOR="1")
    return subprocess.run([tool("gh"), *args], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, timeout=90, universal_newlines=True)


def visibility(repo):
    """PRIVATE, PUBLIC, … or None when there's no such repository."""
    p = gh("repo", "view", repo, "--json", "visibility", "--jq", ".visibility")
    if p.returncode == 0:
        return p.stdout.strip().upper()
    if "Could not resolve to a Repository" in p.stderr:
        return None
    raise SyncError("auth" if "auth" in p.stderr.lower() else "offline", p.stderr.strip()[-300:])


def must_be_private(repo):
    if is_local(repo):
        return
    seen = visibility(repo)
    if seen != "PRIVATE":
        raise SyncError("not-private", "%s isn't a private repository" % repo if seen else "%s isn't on GitHub" % repo)


def full_name(repo):
    if is_local(repo):
        return repo
    if not re.match(r"^([A-Za-z0-9-]+/)?[A-Za-z0-9._-]+$", repo):
        raise SyncError("bad-repo", "Not a repository name: " + repo)
    p = gh("api", "user", "--jq", ".login")
    if p.returncode:
        raise SyncError("auth", "Sign in to GitHub first: gh auth login")
    return repo if "/" in repo else p.stdout.strip() + "/" + repo


def status(**extra):
    config, last = read("config.json", {}), read("status.json", {})
    out = {"configured": bool(config.get("repo")), "enabled": bool(config.get("enabled")), "minutes": config.get("minutes", 3),
           "vault": config.get("vault"), "repo": config.get("repo"), "state": "off", "at": None, "error": None, "copies": [], "held": []}
    out.update(last)
    out.update(extra)
    return out


def record(state, **more):
    old = read("status.json", {})
    new = {"state": state, "at": old.get("at"), "tried": time.time(), "error": None, "message": None, "copies": old.get("copies", []), "held": old.get("held", [])}
    new.update(more)
    write("status.json", new)


def do_sync(config, allow_delete=False):
    try:
        vault = Vault(config["vault"])
        # Checked daily: a repository made public must not get another note.
        if time.time() - config.get("checked", 0) > 86400:
            must_be_private(config["repo"])
            write("config.json", dict(config, checked=time.time()))
        vault.sync(allow_delete)
        record("ok", at=time.time(), copies=vault.copies(), held=vault.held)
    except SyncError as e:
        record("waiting" if e.code in ("busy", "offline") else "error", error=e.code, message=str(e), count=getattr(e, "count", None))


def setup(args):
    repo = full_name(args.repo)
    vault = Vault(args.vault)
    url = repo if is_local(repo) else "https://github.com/%s.git" % repo
    fresh = not os.path.exists(vault.path(".git"))
    if not fresh and vault.git("config", "--get", "remote.origin.url", ok=None)[1].strip() != url:
        raise SyncError("other-git", "This vault is already a git repository of its own")
    if not is_local(repo):
        seen = visibility(repo)
        if seen is None:
            p = gh("repo", "create", repo, "--private", "--description", "Obsidian vault, synced by Herdr")
            if p.returncode:
                raise SyncError("git", p.stderr.strip()[-300:])
        must_be_private(repo)
    if fresh:
        vault.git("init", "-q", "-b", BRANCH)
        vault.git("remote", "add", "origin", url)
    settings = {"core.quotepath": "false", "core.precomposeunicode": "true", "core.autocrlf": "false", "http.postBuffer": "209715200"}
    for key, value in settings.items():
        vault.git("config", key, value)
    if not is_local(repo):
        # gh keeps the sign-in; an empty helper first drops any others for this vault.
        vault.git("config", "--replace-all", "credential.https://github.com.helper", "")
        vault.git("config", "--add", "credential.https://github.com.helper", "!'%s' auth git-credential" % tool("gh"))
    if vault.git("config", "user.email", ok=None)[0]:
        vault.git("config", "user.name", "Vault sync")
        vault.git("config", "user.email", "vault-sync@localhost")
    config = {"vault": vault.root, "repo": repo, "enabled": True, "minutes": read("config.json", {}).get("minutes", 3), "checked": time.time()}
    write("config.json", config)
    do_sync(config)


def due(config):
    last = read("status.json", {})
    now = time.time()
    if not config.get("enabled") or now - last.get("tried", 0) < config.get("minutes", 3) * 60 - 5:
        return False
    if last.get("error") == "many-deleted" and now - last.get("tried", 0) < 1800:
        return False
    try:
        newest = Vault(config["vault"]).scan()["newest"]
    except SyncError:
        return True
    return now - newest > QUIET or now - (last.get("at") or 0) > STARVED


def trash(path):
    folder = os.path.join(HOME, ".Trash")
    os.makedirs(folder, exist_ok=True)
    base, ext = os.path.splitext(os.path.basename(path))
    to, n = os.path.join(folder, base + ext), 2
    while os.path.lexists(to):
        to, n = os.path.join(folder, "%s %d%s" % (base, n, ext)), n + 1
    shutil.move(path, to)


def resolve(config, rel, keep):
    vault = Vault(config["vault"])
    if rel not in vault.copies():
        raise SyncError("gone", "That copy is gone")
    copy, original = vault.path(rel), vault.path(COPY.sub("", rel))
    if keep == "original":
        trash(copy)
    else:
        if os.path.lexists(original):
            trash(original)
        os.rename(copy, original)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("command", choices=["preview", "setup", "run", "set", "allow-delete", "resolve", "status"])
    p.add_argument("--vault")
    p.add_argument("--repo")
    p.add_argument("--due", action="store_true")
    p.add_argument("--enabled", type=int)
    p.add_argument("--minutes", type=int)
    p.add_argument("--file")
    p.add_argument("--keep", choices=["original", "copy"])
    args = p.parse_args()
    os.makedirs(DATA, exist_ok=True)
    try:
        if args.command == "preview":
            found = Vault(args.vault).scan()
            found.pop("newest")
            found["held"] = Vault(args.vault).secrets()
            print(json.dumps(found, ensure_ascii=False))
            return
        if args.command == "status":
            print(json.dumps(status(), ensure_ascii=False))
            return
        config = read("config.json", {})
        if args.command == "set":
            if args.enabled is not None:
                config["enabled"] = bool(args.enabled)
            if args.minutes:
                config["minutes"] = max(1, min(60, args.minutes))
            write("config.json", config)
            print(json.dumps(status(), ensure_ascii=False))
            return
        with open(os.path.join(DATA, "lock"), "w") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                print(json.dumps(status(state="syncing"), ensure_ascii=False))
                return
            if args.command == "setup":
                setup(args)
            elif not config.get("repo"):
                raise SyncError("off", "Sync isn't set up")
            elif args.command == "resolve":
                resolve(config, args.file, args.keep)
                do_sync(config)
            elif args.command == "allow-delete":
                do_sync(config, allow_delete=True)
            elif not args.due or due(config):
                do_sync(config)
        print(json.dumps(status(), ensure_ascii=False))
    except SyncError as e:
        print(json.dumps(status(state="error", error=e.code, message=str(e)), ensure_ascii=False))
    except (OSError, subprocess.SubprocessError) as e:
        print(json.dumps(status(state="error", error="other", message=str(e)[-300:]), ensure_ascii=False))


if __name__ == "__main__":
    main()
