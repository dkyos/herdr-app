#!/usr/bin/python3
"""Keeps a folder of notes (a vault) the same on several Macs through a private GitHub repository,
or through a Google Cloud Storage bucket that only ever holds encrypted bundles (src/store.rs).

    sync.py preview --vault DIR             what would be uploaded (changes nothing)
    sync.py setup --vault DIR --repo NAME   makes or joins the private repository, first sync
    sync.py setup --vault DIR --bucket NAME --key-file FILE   the same with a bucket; a vault synced
                                            through GitHub moves over, its repository stays as it is
    sync.py rekey --key-file FILE           a new key file for the bucket
    sync.py recovery                        shows the bucket's recovery key
    sync.py disconnect                      stops syncing on this Mac and forgets its keys
    sync.py run [--due]                     one sync (--due: only when the interval has passed)
    sync.py set [--enabled 0|1] [--minutes N]
    sync.py allow-delete                    syncs a large deletion that was held back
    sync.py resolve --file COPY --keep original|copy
    sync.py status

Every command prints one JSON object. Nothing is ever force-pushed. Merges are worked out apart
from the vault, and a file is only replaced while it still is what was committed a moment ago. When a note changed
on two Macs, changes to different lines are merged; otherwise this Mac's note keeps its name and
the other is saved beside it as "<name> (sync conflict <time>)". What `resolve` puts away goes to
the Trash. A file holding a token or a password is never uploaded to GitHub; a bucket gets every file,
as only this vault's Macs can read it. Runs while Herdr is open: a launchd job would need its own access to ~/Documents.
"""
import argparse
import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unicodedata

HOME = os.path.expanduser("~")
DATA = os.path.join(os.environ.get("HERDR_APP_HOME") or os.path.join(HOME, ".config/herdr-app"), "data/vault-sync")
BRANCH = "main"
MAX_FILE = 95 * 1024 * 1024  # GitHub refuses files over 100 MB.
MAX_SEALED = 200 * 1024 * 1024  # A bucket takes more; one upload has to end before it times out.
QUIET = 45                   # Seconds without a change before a scheduled sync,
STARVED = 600                # but no longer than this since the last one.
BATCH = 200 * 1024 * 1024    # One push stays under this: a slow line has to finish it in one run.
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
"""
# Only for GitHub, which could read them.
EXCLUDE_OPEN = """.env
.env.*
*.pem
*.key
id_rsa*
id_ed25519*
.netrc
.npmrc
"""


# A file with one of these never goes to GitHub: a token stays in a repository's history.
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


def bucket_of(repo):  # The bucket's name, or None for GitHub.
    return repo[4:] if repo and repo.startswith("gcs:") else None


def app():
    """The Herdr that runs this, whose keys the keychain hands out; or the installed one."""
    given = os.environ.get("HERDR_STORE_BIN")
    if given:
        return given
    pid = os.getppid()
    for _ in range(4):
        p = subprocess.run(["/bin/ps", "-o", "ppid=,comm=", "-p", str(pid)], stdout=subprocess.PIPE, universal_newlines=True)
        parent, _, path = p.stdout.strip().partition(" ")
        path = path.strip()
        if os.path.basename(path) in ("Herdr", "herdr-app") and os.path.isabs(path) and os.path.exists(path):
            return path
        if not parent.isdigit() or int(parent) <= 1:
            break
        pid = int(parent)
    # Where scripts/install-macos and the released app put it.
    for path in (HOME + "/Applications/Herdr.app/Contents/MacOS/Herdr", "/Applications/Herdr.app/Contents/MacOS/Herdr", HOME + "/.local/bin/herdr-app"):
        if os.path.exists(path):
            return path
    raise SyncError("old-app", "Herdr isn't installed")


def store(command, bucket, *args, quiet=False):
    try:
        p = subprocess.run([app(), "vault-store", command, "--bucket", bucket, *args, *(["--quiet"] if quiet else [])],
                           stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=590)
    except subprocess.TimeoutExpired:
        raise SyncError("timeout", "The bucket took too long")
    try:
        out = json.loads(p.stdout.decode("utf-8"))
    except ValueError:
        raise SyncError("old-app", "This Herdr has no encrypted store yet: install the new version")
    if out.get("error"):
        raise SyncError(out["error"], out["message"])
    return out


def nfc(text):
    return unicodedata.normalize("NFC", text)


def fold(rel):  # Two names that are one file on a Mac's disk.
    return nfc(rel).casefold()


class Vault:
    def __init__(self, root, bucket=None, quiet=False):
        self.root = os.path.realpath(root)
        self.bucket, self.quiet = bucket, quiet
        self.held, self.nested = [], []
        self.max = MAX_SEALED if bucket else MAX_FILE
        if not os.path.isdir(self.root):
            raise SyncError("no-vault", "The vault folder isn't there: " + root)
        if self.root in (os.path.realpath(HOME), "/"):
            raise SyncError("bad-vault", "Pick the vault's own folder")

    def git(self, *args, ok=(0,), raw=False, timeout=540, data=None, index=None):
        env = dict(os.environ, GIT_TERMINAL_PROMPT="0", LC_ALL="C", GIT_MERGE_AUTOEDIT="no")
        for name in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"):
            env.pop(name, None)
        if index:
            env["GIT_INDEX_FILE"] = index
        try:
            # What this Mac ignores everywhere else would be missing on the others without a word.
            everything = ["-c", "core.excludesFile=/dev/null"] if self.bucket else []
            p = subprocess.run([tool("git"), "-C", self.root, *everything, *args], env=env, input=data or b"",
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

    def is_repo(self):
        """Not so for a .git that was emptied or thrown away."""
        return os.path.isfile(self.path(".git")) or os.path.exists(self.path(".git/HEAD"))

    def merging(self):
        return self.git("rev-parse", "-q", "--verify", "MERGE_HEAD", ok=None)[0] == 0

    def scan(self):
        """What is uploaded, what is too big, and folders that are repositories of their own."""
        count = size = 0
        big, nested, newest = [], [], 0
        for folder, dirs, files in os.walk(self.root):
            if folder != self.root and (".git" in dirs or ".git" in files):
                nested.append(nfc(os.path.relpath(folder, self.root)))
                dirs[:] = []
                continue
            dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
            for name in files:
                path = os.path.join(folder, name)
                try:
                    st = os.lstat(path)
                except OSError:
                    continue
                if st.st_size > self.max:
                    big.append(nfc(os.path.relpath(path, self.root)))
                    continue
                count, size = count + 1, size + st.st_size
                if not name.startswith("workspace") and name != ".DS_Store":
                    newest = max(newest, st.st_mtime)
        return {"files": count, "bytes": size, "big": big, "nested": nested, "newest": newest}

    def secrets(self):
        """Files with something like a token or password in them. Read again only when changed.
        None for a bucket: it holds nothing that can be read without the key."""
        if self.bucket:
            return []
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
                    held.append(nfc(os.path.relpath(path, self.root)))
        write("secrets.json", new)
        return sorted(held)

    def exclude(self, found):
        self.nested = found["nested"]
        quote = lambda p: "/" + re.sub(r"([\\*?\[\] ])", r"\\\1", p)
        text = EXCLUDE + ("" if self.bucket else EXCLUDE_OPEN) + "".join(quote(p) + "\n" for p in found["big"] + self.held) + "".join(quote(p) + "/\n" for p in found["nested"])
        path = self.path(".git/info/exclude")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        # A synced file that has grown past the limit would block every push from now on.
        tracked = set(self.names("ls-files", "-z"))
        for rel in found["big"]:
            if rel in tracked:
                raise SyncError("big-file", rel + " has grown over %d MB" % (self.max >> 20))

    def kept_here(self, rel):
        """Held for a token, or in a folder that became a repository of its own."""
        return rel in self.held or any(rel.startswith(n + "/") for n in self.nested)

    def unstage(self, rels):
        if rels and self.has("HEAD"):
            self.git("reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul", data=b"".join(b":(literal)" + r.encode("utf-8", "surrogateescape") + b"\0" for r in rels))
        elif rels:
            self.git("update-index", "--force-remove", "-z", "--stdin", data=b"".join(r.encode("utf-8", "surrogateescape") + b"\0" for r in rels))

    def blobs(self, shas):
        """Each blob's content, from one git."""
        p = subprocess.Popen([tool("git"), "-C", self.root, "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        try:
            for sha in shas:
                p.stdin.write(sha.encode() + b"\n")
                p.stdin.flush()
                head = p.stdout.readline().split()
                if len(head) != 3 or head[1] != b"blob":
                    raise SyncError("git", "Can't read " + sha)
                data = p.stdout.read(int(head[2]))
                p.stdout.read(1)
                yield data
        finally:
            p.stdin.close()
            p.stdout.close()
            p.wait()

    def raw_diff(self, *args):
        """[(status, path, old mode, old sha, new mode, new sha)]"""
        out = self.names(*args, "--raw", "--no-renames", "--no-abbrev", "-z")
        return [(meta.split()[4][0], rel, meta.split()[0][1:], meta.split()[2], meta.split()[1], meta.split()[3]) for meta, rel in zip(out[::2], out[1::2])]

    def case_renames(self):
        """git doesn't see "Note" becoming "note" on a Mac's disk: puts the new name in the index."""
        disk = {}
        for folder, dirs, files in os.walk(self.root):
            dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
            for name in files:
                rel = nfc(os.path.relpath(os.path.join(folder, name), self.root))
                disk[fold(rel)] = rel
        lines = b""
        entries = [e.split("\t", 1) for e in self.names("ls-files", "-s", "-z")]
        tracked = {rel for _, rel in entries}
        for meta, rel in entries:
            now = disk.get(fold(rel))
            if now and now != nfc(rel) and now not in tracked:
                mode, sha, _ = meta.split()
                lines += b"0 %s\t%s\0" % (b"0" * 40, rel.encode("utf-8", "surrogateescape"))
                lines += b"%s %s\t%s\0" % (mode.encode(), sha.encode(), now.encode("utf-8", "surrogateescape"))
        if lines:
            self.git("update-index", "-z", "--index-info", data=lines)

    def commit(self, allow_delete):
        self.git("add", "-A")
        self.case_renames()
        # A synced note that has a token now: its last clean version stays in the repository.
        self.unstage([d[1] for d in self.raw_diff("diff", "--cached") if self.kept_here(d[1])])
        # What is really about to go, whatever was saved since the files were read.
        new = [d for d in self.raw_diff("diff", "--cached") if d[0] != "D" and d[4] in ("100644", "100755")]
        sizes, late = {}, []
        for d, data in zip(new, self.blobs(d[5] for d in new)):
            sizes[d[1]] = len(data)
            if len(data) > self.max or (not self.bucket and b"\0" not in data[:8192] and SECRET.search(data)):
                late.append(d[1])
        self.unstage(late)
        self.held = sorted(set(self.held) | {rel for rel in late if sizes[rel] <= self.max})
        self.keep_renamed()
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
            message = "vault: sync from " + os.uname().nodename.split(".")[0]
            self.in_parts([(d, sizes[d[1]]) for d in new if d[1] not in late], message)
            self.git("commit", "-q", "-m", message)

    def keep_renamed(self):
        """A note that got a token and a new name: elsewhere the old one stays, not to vanish there."""
        lost = [d for d in self.raw_diff("diff", "--cached") if d[0] == "D"]
        if not lost or not self.held:
            return
        tracked, held = set(self.names("ls-files", "-z")), []
        for rel in self.held:
            if rel not in tracked:
                try:
                    with open(self.path(rel), "rb") as f:
                        held.append(set(f.read().split(b"\n")) - {b""})
                except OSError:
                    pass
        if held:
            same = []
            for d, data in zip(lost, self.blobs(d[3] for d in lost)):
                lines = set(data.split(b"\n")) - {b""}
                if lines and any(len(lines & h) * 2 >= len(lines) for h in held):
                    same.append(d[1])
            self.unstage(same)

    def in_parts(self, new, message):
        """A very large first upload goes up piece by piece, so that a slow line gets it done."""
        if sum(size for _, size in new) <= BATCH:
            return
        index = self.path(".git/herdr-index")
        part, size = [], 0
        for i, (d, n) in enumerate(new):
            part.append(b"%s %s\t%s\0" % (d[4].encode(), d[5].encode(), d[1].encode("utf-8", "surrogateescape")))
            size += n
            if size < BATCH or i == len(new) - 1:
                continue
            head = self.git("rev-parse", "HEAD").strip() if self.has("HEAD") else None
            self.git("read-tree", *([head] if head else ["--empty"]), index=index)
            self.git("update-index", "-z", "--index-info", data=b"".join(part), index=index)
            tree = self.git("write-tree", index=index).strip()
            commit = self.git("commit-tree", tree, *(["-p", head] if head else []), "-m", message).strip()
            self.git("update-ref", "HEAD", commit)
            try:
                self.push()
            except SyncError:
                pass  # The push at the end takes it along, or says what is wrong.
            part, size = [], 0

    def copy_name(self, rel, taken=()):
        base, ext = os.path.splitext(rel)
        base = COPY.sub("", base)
        folder, name = os.path.split(base)
        base = os.path.join(folder, name[:200])  # A file's name can't be longer than 255.
        stamp = time.strftime("%Y-%m-%d %H%M%S")
        n = 1
        while True:
            name = "%s (sync conflict %s%s)%s" % (base, stamp, "" if n == 1 else " %d" % n, ext)
            if not os.path.lexists(self.path(name)) and name not in taken:
                return name
            n += 1

    def end_old_merge(self):
        """An earlier version merged in the vault itself. Ends one that was cut off; what was
        written since stays, and the merge is made again."""
        out = self.git("merge-tree", "--write-tree", "-z", "--allow-unrelated-histories", "HEAD", "origin/" + BRANCH, ok=None)[1].split("\0")
        for entry in self.names("ls-files", "-u", "-z"):
            meta, rel = entry.split("\t", 1)
            mode, sha, stage = meta.split()
            if stage != "2" or mode not in ("100644", "100755"):
                continue
            code, marked = self.git("rev-parse", "-q", "--verify", "%s:%s" % (out[0], rel), ok=None)
            if code == 0 and self.on_disk(rel) == marked.strip():
                self.put(rel, mode, next(self.blobs([sha])))
        self.git("merge", "--quit")
        self.git("reset", "-q")

    def on_disk(self, rel):
        """What git would call the file there now; None when there is none."""
        path = self.path(rel)
        try:
            if os.path.islink(path):
                data = os.fsencode(os.readlink(path))
            else:
                with open(path, "rb") as f:
                    data = f.read()
        except (FileNotFoundError, NotADirectoryError):
            return None
        return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()

    def put(self, rel, mode, data):
        path, tmp = self.path(rel), self.path(".git/herdr-new")
        if os.path.lexists(tmp):
            os.unlink(tmp)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        if mode == "120000":
            os.symlink(os.fsdecode(data), tmp)
        else:
            with open(tmp, "wb") as f:
                f.write(data)
            os.chmod(tmp, 0o755 if mode == "100755" else 0o644)
        os.replace(tmp, path)

    def merged_tree(self, head, ref):
        """The tree both sides make. This Mac's version keeps the name; the other is a copy beside it."""
        if not head:
            tree, conflicts = self.git("rev-parse", ref + "^{tree}").strip(), []
        else:
            code, out = self.git("-c", "merge.renames=false", "merge-tree", "--write-tree", "-z", "--allow-unrelated-histories", head, ref, ok=(0, 1))
            out = out.split("\0")
            tree, conflicts = out[0], out[1:out.index("", 1)] if code else []
        entries = {}
        for entry in self.names("ls-tree", "-r", "-z", tree):
            meta, rel = entry.split("\t", 1)
            entries[rel] = (meta.split()[0], meta.split()[2])
        sides = {}
        for entry in conflicts:
            meta, rel = entry.split("\t", 1)
            mode, sha, stage = meta.split()
            sides.setdefault(rel, {})[stage] = (mode, sha)
        for rel, side in sides.items():
            ours, theirs = side.get("2"), side.get("3")
            if not ours and not theirs:
                entries.pop(rel, None)
                continue
            entries[rel] = ours or theirs
            if ours and theirs and ours != theirs:
                entries[self.copy_name(rel, entries)] = theirs
        # "Note" and "note" are one file on a Mac: the one that is here keeps its name.
        mine = set(self.names("ls-tree", "-r", "--name-only", "-z", head)) if head else set()
        groups = {}
        for rel in entries:
            groups.setdefault(fold(rel), []).append(rel)
        for rels in groups.values():
            rels.sort(key=lambda rel: (rel not in mine, rel))
            for rel in rels[1:]:
                other = entries.pop(rel)
                if other[1] != entries[rels[0]][1]:
                    entries[self.copy_name(rel, entries)] = other
        index = self.path(".git/herdr-index")
        self.git("read-tree", "--empty", index=index)
        self.git("update-index", "-z", "--index-info", index=index, data=b"".join(
            b"%s %s\t%s\0" % (mode.encode(), sha.encode(), rel.encode("utf-8", "surrogateescape")) for rel, (mode, sha) in entries.items()))
        return self.git("write-tree", index=index).strip()

    def merge(self):
        ref = "origin/" + BRANCH
        if not self.has(ref) or self.git("merge-base", "--is-ancestor", ref, "HEAD", ok=None)[0] == 0:
            return False
        head = self.git("rev-parse", "HEAD").strip() if self.has("HEAD") else None
        tree = self.merged_tree(head, ref)
        nothing = self.git("hash-object", "-t", "tree", "-w", "--stdin").strip()
        changes = self.raw_diff("diff-tree", "-r", head or nothing, tree)
        before = {fold(d[1]): d[3] for d in changes if d[0] == "D"}
        for status, rel, _, _, mode, _ in changes:
            if mode == "160000" or any(p.lower() in (".git", "..") for p in rel.split("/")):
                raise SyncError("git", "Can't merge " + rel)
            folder = os.path.dirname(self.path(rel))
            while not os.path.isdir(folder) and folder != self.root:
                folder = os.path.dirname(folder)
            if os.path.commonpath([os.path.realpath(folder), self.root]) != self.root or (status != "D" and os.path.isdir(self.path(rel)) and not os.path.islink(self.path(rel))):
                raise SyncError("git", "Can't merge " + rel)

        def differs(d):
            """Whether something else is on the disk than was committed (nothing at all may be written over)."""
            now = self.on_disk(d[1])
            return now is not None and now not in (d[3], d[5], before.get(fold(d[1])))

        def ignored(rel):
            return self.kept_here(rel) or self.git("check-ignore", "-q", "--no-index", "--", rel, ok=None)[0] == 0

        for d in changes:
            if d[0] != "D" and differs(d) and not ignored(d[1]):
                # Saved while this ran: it is committed first, next time. Nothing has been touched.
                raise SyncError("busy", "The vault changed during the sync")
        # The files first, then the commit: were this cut off, what is here already would just be
        # committed as this Mac's, and it is what the other one has.
        for d in changes:
            if d[0] == "D" and self.on_disk(d[1]) == d[3] and not self.kept_here(d[1]):
                os.unlink(self.path(d[1]))
                folder = os.path.dirname(d[1])
                while folder:
                    try:
                        os.rmdir(self.path(folder))
                    except OSError:
                        break
                    folder = os.path.dirname(folder)
        new = [d for d in changes if d[0] != "D" and not any(d[1].startswith(n + "/") for n in self.nested)]
        for d, data in zip(new, self.blobs(d[5] for d in new)):
            _, rel, _, _, mode, sha = d
            if differs(d):
                if ignored(rel):
                    # A text that never leaves this Mac steps aside for the synced one, as a copy.
                    aside = self.copy_name(rel)
                    os.rename(self.path(rel), self.path(aside))
                    if rel in self.held:
                        self.held = sorted(set(self.held) - {rel} | {aside})
                else:
                    self.put(self.copy_name(rel), mode, data)  # Saved this very moment: both stay.
                    continue
            if self.on_disk(rel) != sha or d[2] != mode:
                self.put(rel, mode, data)
        if head and (self.git("merge-base", "--is-ancestor", head, ref, ok=None)[0] or tree != self.git("rev-parse", ref + "^{tree}").strip()):
            made = self.git("commit-tree", tree, "-p", head, "-p", ref, "-m", "vault: merge").strip()
        elif tree != self.git("rev-parse", ref + "^{tree}").strip():
            made = self.git("commit-tree", tree, "-p", ref, "-m", "vault: merge").strip()
        else:
            made = self.git("rev-parse", ref).strip()
        self.git("update-ref", "HEAD", made, *([head] if head else []))
        self.git("reset", "-q")
        return True

    def place(self):
        """Which bundle of the bucket origin/main is."""
        try:
            with open(self.path(".git/herdr-store.json"), encoding="utf-8") as f:
                return json.load(f)
        except (OSError, ValueError):
            raise SyncError("no-key", "This vault isn't connected to the bucket: connect it again")

    def set_place(self, **new):
        path = self.path(".git/herdr-store.json")
        with open(path + ".tmp", "w", encoding="utf-8") as f:
            json.dump(new, f)
        os.replace(path + ".tmp", path)

    def fetch(self):
        if not self.bucket:
            self.git("fetch", "-q", "origin")
            return
        more = True
        while more:
            at = self.place()
            with tempfile.TemporaryDirectory(prefix="herdr-store-", dir=self.path(".git")) as folder:
                got = store("pull", self.bucket, "--id", at["id"], "--after", str(at["n"]), "--hash", at["hash"], "--dir", folder, quiet=self.quiet)
                for b in got["bundles"]:
                    # Not forced: a bundle always goes on from the one before.
                    self.git("fetch", "-q", "--no-tags", b["file"], "HEAD:refs/remotes/origin/" + BRANCH)
                    self.set_place(id=at["id"], n=b["n"], hash=b["hash"])
                more = got["more"]

    def push(self):
        if not self.bucket:
            self.git("push", "-q", "origin", "HEAD:refs/heads/" + BRANCH)
            return
        at, ref = self.place(), "refs/remotes/origin/" + BRANCH
        head = self.git("rev-parse", "HEAD").strip()
        known = self.has(ref)
        if known and self.git("merge-base", "--is-ancestor", ref, head, ok=None)[0]:
            raise SyncError("git", "rejected: the bucket has newer notes")
        with tempfile.TemporaryDirectory(prefix="herdr-store-", dir=self.path(".git")) as folder:
            bundle = os.path.join(folder, "new.bundle")
            self.git("bundle", "create", "-q", bundle, "HEAD", *(["^" + ref] if known else []))
            put = store("put", self.bucket, "--id", at["id"], "--n", str(at["n"] + 1), "--hash", at["hash"], "--file", bundle, quiet=self.quiet)
        if put.get("taken"):
            raise SyncError("git", "rejected: another Mac synced first")
        self.git("update-ref", ref, head)
        self.set_place(id=at["id"], n=at["n"] + 1, hash=put["hash"])

    def copies(self):
        return sorted(r for r in {*self.names("ls-files", "-z"), *self.held} if COPY.search(r) and os.path.exists(self.path(r)))

    def sync(self, allow_delete=False):
        # Left by a git that was stopped; no sync of ours is running.
        locks = [self.path(".git/" + n) for n in ("index.lock", "HEAD.lock", "config.lock", "packed-refs.lock", "herdr-index.lock")]
        locks += [os.path.join(d, f) for d, _, fs in os.walk(self.path(".git/refs")) for f in fs if f.endswith(".lock")]
        for lock in locks:
            if os.path.exists(lock) and time.time() - os.path.getmtime(lock) > 900:
                os.unlink(lock)
        self.held = self.secrets()
        self.exclude(self.scan())
        if self.merging():
            self.end_old_merge()
        self.commit(allow_delete)
        received = False
        for attempt in range(4):
            self.fetch()
            received = self.merge() or received
            if not self.has("HEAD"):
                break
            if self.has("origin/" + BRANCH) and self.git("rev-parse", "HEAD") == self.git("rev-parse", "origin/" + BRANCH):
                break
            try:
                self.push()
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
    if is_local(repo) or bucket_of(repo):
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
           "vault": config.get("vault"), "repo": config.get("repo"), "state": "off", "at": None, "error": None, "copies": [], "held": [], "saved": config.get("saved", True)}
    out.update(last)
    out.update(extra)
    return out


def record(state, **more):
    old = read("status.json", {})
    new = {"state": state, "at": old.get("at"), "tried": time.time(), "error": None, "message": None, "copies": old.get("copies", []), "held": old.get("held", [])}
    new.update(more)
    write("status.json", new)


def do_sync(config, allow_delete=False, quiet=False):
    try:
        vault = Vault(config["vault"], bucket_of(config["repo"]), quiet)
        if not vault.is_repo():
            raise SyncError("no-git", "The vault's .git folder is gone")
        # Checked daily: a repository made public must not get another note.
        if time.time() - config.get("checked", 0) > 86400:
            must_be_private(config["repo"])
            write("config.json", dict(read("config.json", config), checked=time.time()))
        vault.sync(allow_delete)
        record("ok", at=time.time(), copies=vault.copies(), held=vault.held)
    except SyncError as e:
        record("waiting" if e.code in ("busy", "offline", "locked") else "error", error=e.code, message=str(e), count=getattr(e, "count", None))


def github_url(repo):
    return repo if is_local(repo) else "https://github.com/%s.git" % repo


def prepare(vault, url):
    """The vault's own git with `url` as its origin. Only a vault this sync set up is moved over."""
    settings = {"core.quotepath": "false", "core.precomposeunicode": "true", "core.autocrlf": "false", "http.postBuffer": "209715200"}
    if not vault.is_repo():
        vault.git("init", "-q", "-b", BRANCH)
        vault.git("remote", "add", "origin", url)
    now = vault.git("config", "--get", "remote.origin.url", ok=None)[1].strip()
    if now != url:
        if now.startswith("herdr-gcs:") and not url.startswith("herdr-gcs:"):
            # What the bucket's history holds may have tokens in it: GitHub gets a new one, of today's
            # files without those. The files themselves stay as they are.
            vault.git("update-ref", "-d", "HEAD")
            vault.git("read-tree", "--empty")
        if not now.startswith("herdr-gcs:"):
            # The old place stays written down, and what is in it as it is.
            vault.git("config", "remote.before.url", now)
        vault.git("config", "remote.origin.url", url)
        vault.git("update-ref", "-d", "refs/remotes/origin/" + BRANCH)
        if os.path.exists(vault.path(".git/herdr-store.json")):
            os.unlink(vault.path(".git/herdr-store.json"))
    for key, value in settings.items():
        vault.git("config", key, value)
    if vault.git("config", "user.email", ok=None)[0]:
        vault.git("config", "user.name", "Vault sync")
        vault.git("config", "user.email", "vault-sync@localhost")


def ours(vault, url):
    """Whether the vault's git is new, there already, or this sync's own."""
    if not vault.is_repo():
        return
    config = read("config.json", {})
    now = vault.git("config", "--get", "remote.origin.url", ok=None)[1].strip()
    mine = config.get("repo") and config.get("vault") == vault.root and not bucket_of(config["repo"]) and now == github_url(config["repo"])
    if now != url and not mine and not now.startswith("herdr-gcs:"):
        raise SyncError("other-git", "This vault is already a git repository of its own")


def setup(args):
    old = read("config.json", {})
    config = {"enabled": True, "minutes": old.get("minutes", 3), "checked": time.time()}
    if args.bucket:
        repo, url = "gcs:" + args.bucket, "herdr-gcs:" + args.bucket
        vault = Vault(args.vault, args.bucket)
        ours(vault, url)
        # Before anything changes here: a wrong key leaves the sync as it was.
        joined = store("connect", args.bucket, "--key-file", args.key_file or "", "--lang", args.lang)
        config["saved"] = joined["saved"] and (joined["fresh"] or old.get("repo") != repo or old.get("saved", True))
        prepare(vault, url)
        try:
            same = vault.place()["id"] == joined["id"]
        except SyncError:
            same = False
        if not same:
            vault.git("update-ref", "-d", "refs/remotes/origin/" + BRANCH)
            vault.set_place(id=joined["id"], n=0, hash="0" * 64)
    else:
        repo = full_name(args.repo)
        vault, url = Vault(args.vault), github_url(repo)
        ours(vault, url)
        if not is_local(repo):
            seen = visibility(repo)
            if seen is None:
                p = gh("repo", "create", repo, "--private", "--description", "Notes, synced by Herdr")
                if p.returncode:
                    raise SyncError("git", p.stderr.strip()[-300:])
            must_be_private(repo)
        prepare(vault, url)
        if not is_local(repo):
            # gh keeps the sign-in; an empty helper first drops any others for this vault.
            vault.git("config", "--replace-all", "credential.https://github.com.helper", "")
            vault.git("config", "--add", "credential.https://github.com.helper", "!'%s' auth git-credential" % tool("gh"))
    config.update(vault=vault.root, repo=repo)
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
    vault.held = read("status.json", {}).get("held", [])
    if rel not in vault.copies():
        raise SyncError("gone", "That copy is gone")
    copy, original = vault.path(rel), vault.path(COPY.sub("", rel))
    if not os.path.lexists(original) and len(os.path.splitext(os.path.basename(original))[0]) == 200:
        # A very long name was cut short in the copy's.
        base, ext = os.path.splitext(os.path.basename(original))
        whole = [n for n in os.listdir(os.path.dirname(original)) if nfc(n).startswith(nfc(base)) and n.endswith(ext) and not COPY.search(n)]
        if len(whole) == 1:
            original = os.path.join(os.path.dirname(original), whole[0])
    if keep == "original":
        trash(copy)
    else:
        if os.path.lexists(original):
            trash(original)
        os.rename(copy, original)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("command", choices=["preview", "setup", "run", "set", "allow-delete", "resolve", "status", "rekey", "recovery", "disconnect"])
    p.add_argument("--vault")
    p.add_argument("--repo")
    p.add_argument("--bucket")
    p.add_argument("--key-file")
    p.add_argument("--lang", default="en")
    p.add_argument("--due", action="store_true")
    p.add_argument("--enabled", type=int)
    p.add_argument("--minutes", type=int)
    p.add_argument("--file")
    p.add_argument("--keep", choices=["original", "copy"])
    args = p.parse_args()
    os.makedirs(DATA, exist_ok=True)
    try:
        if args.command == "preview":
            found = Vault(args.vault, args.bucket).scan()
            found.pop("newest")
            found["held"] = Vault(args.vault, args.bucket).secrets()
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
            # A choice the person made waits for the sync that is running; another sync needn't.
            until = time.time() + (300 if args.command in ("setup", "resolve", "allow-delete", "rekey", "disconnect") else 0)
            while True:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except OSError:
                    if time.time() >= until:
                        print(json.dumps(status(state="syncing"), ensure_ascii=False))
                        return
                    time.sleep(0.5)
            config = read("config.json", {})
            if args.command == "setup":
                setup(args)
            elif not config.get("repo"):
                raise SyncError("off", "Sync isn't set up")
            elif args.command == "resolve":
                resolve(config, args.file, args.keep)
                do_sync(config)
            elif args.command == "allow-delete":
                do_sync(config, allow_delete=True)
            elif args.command == "disconnect":
                # The vault, its history and what is in the bucket or repository stay.
                if bucket_of(config["repo"]):
                    store("forget", bucket_of(config["repo"]))
                write("config.json", {"minutes": config.get("minutes", 3)})
                write("status.json", {})
            elif args.command in ("rekey", "recovery"):
                bucket = bucket_of(config["repo"])
                if not bucket:
                    raise SyncError("other", "Only a bucket has keys")
                if args.command == "rekey":
                    store("connect", bucket, "--key-file", args.key_file or "", "--lang", args.lang)
                    do_sync(config)
                elif store("recovery", bucket, "--lang", args.lang)["saved"]:
                    write("config.json", dict(config, saved=True))
            elif not args.due or due(config):
                do_sync(config, quiet=args.due)
        print(json.dumps(status(), ensure_ascii=False))
    except SyncError as e:
        print(json.dumps(status(state="error", error=e.code, message=str(e)), ensure_ascii=False))
    except (OSError, subprocess.SubprocessError) as e:
        print(json.dumps(status(state="error", error="other", message=str(e)[-300:]), ensure_ascii=False))


if __name__ == "__main__":
    main()
