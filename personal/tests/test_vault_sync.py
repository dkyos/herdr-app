#!/usr/bin/python3
"""Two made-up Macs and a local repository in place of GitHub: python3 personal/tests/test_vault_sync.py"""
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import unicodedata
import unittest

SYNC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "../mods/vault/sync.py")


class Mac:
    def __init__(self, base, name, remote):
        self.home, self.vault, self.remote = os.path.join(base, name), os.path.join(base, name, "vault"), remote
        os.makedirs(self.vault)

    def do(self, *args):
        env = dict(os.environ, HOME=self.home, HERDR_APP_HOME=os.path.join(self.home, "app"))
        p = subprocess.run(["/usr/bin/python3", "-I", SYNC, *args], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True)
        assert p.returncode == 0, p.stderr
        return json.loads(p.stdout)

    def setup(self):
        return self.do("setup", "--vault", self.vault, "--repo", self.remote)

    def put(self, rel, text):
        path = os.path.join(self.vault, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)

    def get(self, rel):
        with open(os.path.join(self.vault, rel), encoding="utf-8") as f:
            return f.read()

    def rm(self, rel):
        os.unlink(os.path.join(self.vault, rel))

    def files(self):
        return sorted(os.path.relpath(os.path.join(d, f), self.vault) for d, dirs, fs in os.walk(self.vault)
                      if ".git" not in os.path.relpath(d, self.vault).split(os.sep) for f in fs)


class SyncTest(unittest.TestCase):
    def setUp(self):
        self.base = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.base)
        remote = os.path.join(self.base, "remote.git")
        subprocess.check_call(["git", "init", "-q", "--bare", "-b", "main", remote])
        self.a, self.b = Mac(self.base, "a", remote), Mac(self.base, "b", remote)

    def ok(self, s):
        self.assertEqual((s["state"], s["error"]), ("ok", None), s)
        return s

    def pair(self, **notes):
        for name, text in notes.items():
            self.a.put(name + ".md", text)
        self.ok(self.a.setup())
        self.ok(self.b.setup())

    def test_new_changed_and_deleted_notes_cross(self):
        self.a.put("업무/회의 #1 (월) [초안].md", "하나\n")
        self.pair(n="1\n")
        self.assertEqual(self.b.get("업무/회의 #1 (월) [초안].md"), "하나\n")
        self.b.put("n.md", "2\n")
        self.b.rm("업무/회의 #1 (월) [초안].md")
        self.ok(self.b.do("run"))
        self.ok(self.a.do("run"))
        self.assertEqual(self.a.files(), ["n.md"])
        self.assertEqual(self.a.get("n.md"), "2\n")

    def test_different_lines_merge(self):
        self.pair(n="1\n2\n3\n4\n5\n")
        self.a.put("n.md", "A\n2\n3\n4\n5\n")
        self.b.put("n.md", "1\n2\n3\n4\nB\n")
        self.a.do("run")
        self.assertEqual(self.ok(self.b.do("run"))["copies"], [])
        self.a.do("run")
        self.assertEqual(self.a.get("n.md"), "A\n2\n3\n4\nB\n")

    def conflict(self):
        self.pair(n="0\n")
        self.a.put("n.md", "from a\n")
        self.b.put("n.md", "from b\n")
        self.a.do("run")
        copies = self.ok(self.b.do("run"))["copies"]
        self.assertEqual(len(copies), 1)
        self.assertEqual((self.b.get("n.md"), self.b.get(copies[0])), ("from b\n", "from a\n"))
        self.ok(self.a.do("run"))
        self.assertEqual(self.a.files(), self.b.files())
        return copies[0]

    def test_conflict_keeps_both_then_original(self):
        copy = self.conflict()
        self.assertEqual(self.ok(self.b.do("resolve", "--file", copy, "--keep", "original"))["copies"], [])
        self.a.do("run")
        self.assertEqual((self.a.files(), self.a.get("n.md")), (["n.md"], "from b\n"))
        self.assertEqual(len(os.listdir(self.b.home + "/.Trash")), 1)

    def test_conflict_then_copy(self):
        copy = self.conflict()
        self.ok(self.b.do("resolve", "--file", copy, "--keep", "copy"))
        self.a.do("run")
        self.assertEqual((self.a.files(), self.a.get("n.md")), (["n.md"], "from a\n"))

    def test_resolve_only_takes_copies(self):
        self.pair(n="1\n")
        self.assertEqual(self.a.do("resolve", "--file", "n.md", "--keep", "original")["error"], "gone")
        self.assertEqual(self.a.files(), ["n.md"])

    def test_an_edit_beats_a_deletion(self):
        for first, second in ((self.a, self.b), (self.b, self.a)):
            with self.subTest(deleter=first.home):
                if not os.path.exists(self.a.vault + "/.git"):
                    self.pair(n="1\n", keep="k\n")
                first.do("run")
                first.rm("n.md")
                second.put("n.md", "edited %s\n" % second.home)
                first.do("run")
                self.ok(second.do("run"))
                self.ok(first.do("run"))
                self.assertEqual(first.get("n.md"), "edited %s\n" % second.home)

    def test_both_macs_had_notes(self):
        self.a.put("same.md", "same\n")
        self.b.put("same.md", "same\n")
        self.a.put("diff.md", "a\n")
        self.b.put("diff.md", "b\n")
        self.b.put("only b.md", "b\n")
        self.ok(self.a.setup())
        s = self.ok(self.b.setup())
        self.ok(self.a.do("run"))
        self.assertEqual(self.a.files(), self.b.files())
        self.assertEqual((len(s["copies"]), len(self.a.files())), (1, 4))

    def test_binary_conflict(self):
        self.pair(n="1\n")
        for mac, data in ((self.a, b"\0a\xff"), (self.b, b"\0b\xfe")):
            with open(mac.vault + "/p.png", "wb") as f:
                f.write(data)
        self.a.do("run")
        copy = self.ok(self.b.do("run"))["copies"][0]
        with open(os.path.join(self.b.vault, copy), "rb") as f:
            self.assertEqual(f.read(), b"\0a\xff")

    def test_left_out(self):
        with open(self.a.vault + "/big file [1].bin", "wb") as f:
            f.truncate(96 * 1024 * 1024)
        for rel in (".env", "x/.venv/lib/a.py", ".obsidian/workspace.json", ".obsidian/app.json", "x/key.pem"):
            self.a.put(rel, "x")
        subprocess.check_call(["git", "init", "-q", self.a.vault + "/repo"])
        self.a.put("repo/r.md", "r")
        self.pair(n="1\n")
        self.assertEqual(self.b.files(), [".obsidian/app.json", "n.md"])

    def test_tokens_stay_here(self):
        token = "ghp_" + "a1B2" * 9
        self.a.put("비밀 [1].md", "키: %s\n" % token)
        self.a.put("pw.md", "비밀번호: hunter22\n")
        self.a.put("talk.md", "비밀번호를 바꾸자. password reset\n")
        self.a.put("n.md", "1\n")
        s = self.ok(self.a.setup())
        self.assertEqual(s["held"], ["pw.md", "비밀 [1].md"])
        self.ok(self.b.setup())
        self.assertEqual(self.b.files(), ["n.md", "talk.md"])
        # One that was synced before keeps its clean version there, and the token here.
        self.a.put("n.md", token)
        self.a.put("new.md", "x\n")
        self.assertIn("n.md", self.ok(self.a.do("run"))["held"])
        self.ok(self.b.do("run"))
        self.assertEqual((self.a.get("n.md"), self.b.get("n.md"), self.b.get("new.md")), (token, "1\n", "x\n"))
        self.assertNotEqual(subprocess.call(["git", "-C", self.a.remote, "grep", "-q", "ghp_", "main"]), 0)
        self.a.put("n.md", "clean\n")
        self.a.do("run")
        self.ok(self.b.do("run"))
        self.assertEqual(self.b.get("n.md"), "clean\n")

    def test_a_large_deletion_waits(self):
        for i in range(40):
            self.a.put("m/%d.md" % i, "%d\n" % i)
        self.pair(n="1\n")
        shutil.rmtree(self.a.vault + "/m")
        s = self.a.do("run")
        self.assertEqual((s["error"], s["count"]), ("many-deleted", 40))
        self.ok(self.b.do("run"))
        self.assertEqual(len(self.b.files()), 41)
        self.ok(self.a.do("allow-delete"))
        self.ok(self.b.do("run"))
        self.assertEqual(self.b.files(), ["n.md"])

    def test_moving_a_folder_is_no_deletion(self):
        for i in range(40):
            self.a.put("m/%d.md" % i, "note number %d\n" % i)
        self.pair(n="1\n")
        os.rename(self.a.vault + "/m", self.a.vault + "/moved")
        self.ok(self.a.do("run"))
        self.ok(self.b.do("run"))
        self.assertEqual(self.a.files(), self.b.files())

    def test_a_merge_that_was_cut_off_is_finished(self):
        self.pair(n="0\n")
        self.a.put("n.md", "a\n")
        self.a.do("run")
        self.b.put("n.md", "b\n")
        git = lambda *args: subprocess.call(["git", "-C", self.b.vault, *args], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        git("commit", "-qam", "x")
        git("fetch", "-q")
        git("merge", "origin/main")
        s = self.ok(self.b.do("run"))
        self.assertEqual((self.b.get("n.md"), self.b.get(s["copies"][0])), ("b\n", "a\n"))

    def test_someone_elses_repository_is_left_alone(self):
        subprocess.check_call(["git", "init", "-q", self.a.vault])
        self.assertEqual(self.a.setup()["error"], "other-git")

    def test_missing_vault_and_unreachable_remote(self):
        self.pair(n="1\n")
        os.rename(self.a.remote, self.a.remote + ".gone")
        self.a.put("n.md", "2\n")
        self.assertIn(self.a.do("run")["state"], ("error", "waiting"))
        os.rename(self.a.remote + ".gone", self.a.remote)
        self.ok(self.a.do("run"))
        os.rename(self.a.vault, self.a.vault + ".gone")
        self.assertEqual(self.a.do("run")["error"], "no-vault")
        self.ok(self.b.do("run"))
        self.assertEqual(self.b.get("n.md"), "2\n")

    def tried(self, path):  # As if the last try was long ago.
        with open(path) as f:
            old = json.load(f)
        with open(path, "w") as f:
            json.dump(dict(old, tried=0), f)
        return old

    def during(self, mac, when, action):
        """Runs `action` (sh) once, just before the first git call that matches `when`."""
        folder = os.path.join(self.base, "bin")
        os.makedirs(folder, exist_ok=True)
        once = os.path.join(folder, "once")
        open(once, "w").close()
        with open(folder + "/git", "w") as f:
            f.write('#!/bin/sh\ncase "$*" in *"%s"*) if [ -e "%s" ]; then rm "%s"; %s; fi;; esac\nexec /usr/bin/git "$@"\n' % (when, once, once, action))
        os.chmod(folder + "/git", 0o755)
        old = os.environ["PATH"]
        os.environ["PATH"] = folder + ":" + old
        try:
            return mac.do("run")
        finally:
            os.environ["PATH"] = old
            self.assertFalse(os.path.exists(once), "never matched " + when)

    def everything(self, mac):
        return "\n".join(mac.get(f) for f in mac.files())

    def test_a_held_note_isnt_written_over(self):
        self.pair(n="1\n")
        self.b.put("acct.md", "password: hunter22 mine\n")
        self.a.put("acct.md", "from a\n")
        self.a.do("run")
        s = self.ok(self.b.do("run"))
        self.assertEqual(self.b.get("acct.md"), "from a\n")
        self.assertEqual((s["copies"], s["held"]), ([s["copies"][0]], [s["copies"][0]]))
        self.assertEqual(self.b.get(s["copies"][0]), "password: hunter22 mine\n")
        self.ok(self.b.do("run"))
        self.ok(self.a.do("run"))
        self.assertNotIn("hunter22", self.everything(self.a))
        self.b.do("resolve", "--file", s["copies"][0], "--keep", "copy")
        self.assertEqual(self.b.get("acct.md"), "password: hunter22 mine\n")

    def test_a_synced_note_with_a_token_doesnt_block(self):
        self.pair(n="1\n", m="1\n", k="1\n")
        self.b.put("n.md", "password: hunter22\n")
        self.b.put("m.md", "password: hunter33\n")
        self.ok(self.b.do("run"))
        self.a.put("n.md", "2\n")
        self.a.rm("m.md")
        self.a.put("k.md", "2\n")
        self.a.do("run")
        self.ok(self.b.do("run"))
        self.ok(self.b.do("run"))
        self.assertEqual((self.b.get("n.md"), self.b.get("m.md"), self.b.get("k.md")), ("2\n", "password: hunter33\n", "2\n"))
        self.assertIn("hunter22", self.everything(self.b))

    def test_a_save_during_the_merge_stays(self):
        self.pair(n="0\n", m="0\n")
        for mac, text in ((self.a, "a\n"), (self.b, "b\n")):
            mac.put("n.md", text)
        self.a.put("m.md", "a\n")
        self.a.do("run")
        s = self.during(self.b, "merge-tree", "printf 'late\\n' > '%s/n.md'; printf 'late m\\n' > '%s/m.md'" % (self.b.vault, self.b.vault))
        self.assertIn("late\n", self.everything(self.b))
        self.assertIn("late m\n", self.everything(self.b))
        for mac in (self.b, self.a, self.b):
            self.ok(mac.do("run"))
        self.assertEqual(self.a.files(), self.b.files())
        for text in ("late\n", "late m\n", "a\n"):
            self.assertIn(text, self.everything(self.a))
        self.assertNotIn("<<<<", self.everything(self.a))

    def test_writing_after_a_cut_off_merge_stays(self):
        self.pair(n="0\n")
        self.a.put("n.md", "a\n")
        self.a.do("run")
        self.b.put("n.md", "b\n")
        for args in (("commit", "-qam", "x"), ("fetch", "-q"), ("merge", "origin/main")):
            subprocess.call(["git", "-C", self.b.vault, *args], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.b.put("n.md", "written since\n")
        s = self.ok(self.b.do("run"))
        self.assertEqual((self.b.get("n.md"), self.b.get(s["copies"][0])), ("written since\n", "a\n"))

    def test_names_that_differ_in_case(self):
        self.pair(n="1\n", Old="o\n")
        self.a.put("Meeting.md", "from a\n")
        self.b.put("meeting.md", "from b\n")
        self.a.do("run")
        s = self.ok(self.b.do("run"))
        self.assertEqual((self.b.get("meeting.md"), self.b.get(s["copies"][0])), ("from b\n", "from a\n"))
        self.ok(self.a.do("run"))
        self.assertEqual((self.a.files(), self.everything(self.a)), (self.b.files(), self.everything(self.b)))
        os.rename(self.a.vault + "/Old.md", self.a.vault + "/old.md")
        self.ok(self.a.do("run"))
        self.ok(self.b.do("run"))
        self.assertIn("old.md", self.b.files())
        self.assertNotIn("Old.md", self.b.files())
        self.ok(self.b.do("run"))
        self.ok(self.a.do("run"))
        self.assertIn("old.md", self.a.files())

    def test_very_long_names(self):
        name = "가" * 80 + "x" * 150 + ".md"
        self.pair(n="0\n")
        for mac, text in ((self.a, "a\n"), (self.b, "b\n")):
            mac.put(name, text)
            mac.put("n.md", text)
        self.a.do("run")
        s = self.ok(self.b.do("run"))
        self.assertEqual((self.b.get(name), self.b.get("n.md"), len(s["copies"])), ("b\n", "b\n", 2))
        self.ok(self.b.do("resolve", "--file", next(c for c in s["copies"] if c.startswith("가")), "--keep", "copy"))
        self.assertEqual(self.b.get(name), "a\n")

    def pushed(self, text):
        out = subprocess.run(["git", "-C", self.a.remote, "log", "--all", "-p", "--text"], stdout=subprocess.PIPE).stdout
        return text.encode() in out

    def test_a_token_saved_during_the_sync_stays_here(self):
        self.pair(n="1\n", m="1\n")
        s = self.during(self.a, "add -A", "printf 'password: hunter22\\n' > '%s/n.md'; printf 'password: hunter33\\n' > '%s/new.md'" % (self.a.vault, self.a.vault))
        self.assertEqual(s["held"], ["n.md", "new.md"])
        self.assertFalse(self.pushed("hunter22") or self.pushed("hunter33"))
        self.assertEqual(self.a.get("n.md"), "password: hunter22\n")

    def test_a_folder_that_became_a_repository(self):
        self.a.put("proj/r.md", "1\n")
        self.pair(n="1\n")
        subprocess.check_call(["git", "init", "-q", self.a.vault + "/proj"])
        self.a.put("proj/r.md", "password: hunter22\n")
        self.ok(self.a.do("run"))
        self.assertFalse(self.pushed("hunter22"))
        self.b.put("proj/r.md", "2\n")
        self.b.do("run")
        self.ok(self.a.do("run"))
        self.ok(self.a.do("run"))
        self.ok(self.b.do("run"))
        self.assertEqual((self.a.get("proj/r.md"), self.b.get("proj/r.md")), ("password: hunter22\n", "2\n"))

    def test_decomposed_names_are_left_out_too(self):
        nfd = lambda s: unicodedata.normalize("NFD", s)
        with open(os.path.join(self.a.vault, nfd("큰파일.bin")), "wb") as f:
            f.truncate(96 * 1024 * 1024)
        os.makedirs(os.path.join(self.a.vault, nfd("저장소")))
        subprocess.check_call(["git", "init", "-q", os.path.join(self.a.vault, nfd("저장소"))])
        self.a.put(nfd("노트.md"), "1\n")
        self.pair(n="1\n")
        self.assertEqual([unicodedata.normalize("NFC", f) for f in self.b.files()], ["n.md", "노트.md"])

    def test_old_locks_go(self):
        self.pair(n="1\n")
        for name in ("HEAD.lock", "refs/heads/main.lock", "index.lock"):
            path = os.path.join(self.a.vault, ".git", name)
            open(path, "w").close()
            os.utime(path, (time.time() - 1000,) * 2)
        self.a.put("n.md", "2\n")
        self.ok(self.a.do("run"))

    def test_a_renamed_note_with_a_token_doesnt_vanish_elsewhere(self):
        self.pair(n="one\ntwo\nthree\n", k="1\n")
        self.a.rm("n.md")
        self.a.put("m.md", "one\ntwo\nthree\npassword: hunter22\n")
        self.ok(self.a.do("run"))
        self.ok(self.b.do("run"))
        self.assertEqual(self.b.get("n.md"), "one\ntwo\nthree\n")
        self.b.put("n.md", "one\ntwo\nthree\nfour\n")
        self.b.do("run")
        self.ok(self.a.do("run"))
        self.assertIn("four", self.everything(self.a))

    def test_a_note_deleted_elsewhere_goes_with_its_folder(self):
        self.a.put("d/e/x.md", "1\n")
        self.pair(n="1\n")
        self.a.rm("d/e/x.md")
        self.a.do("run")
        self.ok(self.b.do("run"))
        self.assertFalse(os.path.exists(self.b.vault + "/d"))

    def test_large_uploads_go_in_parts(self):
        for i in range(6):
            with open(self.a.vault + "/%d.bin" % i, "wb") as f:
                f.write(os.urandom(400))
        with open(SYNC) as f:
            source = f.read()
        small = os.path.join(self.base, "sync.py")
        with open(small, "w") as f:
            f.write(re.sub(r"BATCH = [^#]*#", "BATCH = 1000  #", source, count=1))
        env = dict(os.environ, HOME=self.a.home, HERDR_APP_HOME=self.a.home + "/app")
        out = subprocess.check_output(["/usr/bin/python3", "-I", small, "setup", "--vault", self.a.vault, "--repo", self.a.remote], env=env)
        self.ok(json.loads(out))
        self.assertEqual(int(subprocess.check_output(["git", "-C", self.a.remote, "rev-list", "--count", "main"])), 2)
        self.ok(self.b.setup())
        self.assertEqual(self.a.files(), self.b.files())

    def test_due(self):
        self.pair(n="1\n")
        at = self.a.do("run")["at"]
        self.assertEqual(self.a.do("run", "--due")["at"], at)
        path = self.a.home + "/app/data/vault-sync/status.json"
        old = self.tried(path)
        self.a.put("n.md", "typing")
        self.assertEqual(self.a.do("run", "--due")["at"], at)
        os.utime(self.a.vault + "/n.md", (time.time() - 100,) * 2)
        self.assertGreater(self.a.do("run", "--due")["at"], at)
        self.a.do("set", "--enabled", "0")
        old = self.tried(path)
        self.assertEqual(self.a.do("run", "--due")["at"], old["at"])


if __name__ == "__main__":
    unittest.main()
