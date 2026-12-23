#!/usr/bin/python3
"""Two made-up Macs and a local repository in place of GitHub: python3 personal/tests/test_vault_sync.py"""
import json
import os
import shutil
import subprocess
import tempfile
import time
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
