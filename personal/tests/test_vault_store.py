#!/usr/bin/python3
"""The vault sync over an encrypted bucket: python3 personal/tests/test_vault_store.py

Every test of test_vault_sync.py again, and the bucket's own, against a made-up Google Cloud Storage
on this Mac. Needs target/debug/herdr-app (a release build can't be pointed at a made-up store).
Nothing here reaches Google, the keychain or a real vault."""
import base64
import http.server
import json
import os
import re
import subprocess
import threading
import unicodedata
import unittest
from urllib.parse import parse_qs, unquote, urlsplit

import test_vault_sync as over_git

APP = os.path.join(os.path.dirname(os.path.abspath(__file__)), "../../target/debug/herdr-app")


class Store(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, public_key):
        super().__init__(("127.0.0.1", 0), Handler)
        self.objects, self.public_key, self.lock = {}, public_key, threading.Lock()
        self.down = self.refuse = self.read_only = False
        self.taken = 412
        self.lose_answers, self.before_put, self.calls = 0, None, []
        self.url = "http://127.0.0.1:%d" % self.server_port
        threading.Thread(target=self.serve_forever, daemon=True).start()


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def answer(self, code, body=b"{}"):
        self.send_response(code)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def allowed(self, s):
        s.calls.append((self.command, self.path))
        if s.down:
            self.answer(503)
        elif self.headers.get("authorization") != "Bearer good":
            self.answer(401)
        else:
            return True

    def do_GET(self):
        s, at = self.server, urlsplit(self.path)
        if not self.allowed(s):
            return
        if at.path == "/storage/v1/b/vault-test/iam/testPermissions":
            return self.answer(200, b"{}" if s.read_only else b'{"permissions":["storage.objects.create"]}')
        m = re.match(r"^/storage/v1/b/vault-test/o/([^/]+)$", at.path)
        name = m and unquote(m.group(1))
        if name not in s.objects:
            return self.answer(404)
        self.answer(200, s.objects[name] if "alt=media" in at.query else b'{"name":"x"}')

    def do_POST(self):
        s, at = self.server, urlsplit(self.path)
        body = self.rfile.read(int(self.headers.get("content-length", 0)))
        if at.path == "/token":
            return self.sign_in(s, body)
        if not self.allowed(s):
            return
        q = parse_qs(at.query)
        if at.path != "/upload/storage/v1/b/vault-test/o" or q.get("ifGenerationMatch") != ["0"]:
            return self.answer(400)
        if s.read_only:
            return self.answer(403)
        first, s.before_put = s.before_put, None
        if first:
            first()
        with s.lock:
            name = q["name"][0]
            if name in s.objects:
                return self.answer(s.taken)
            s.objects[name] = body
        if s.lose_answers:
            s.lose_answers -= 1
            self.connection.close()
            return
        self.answer(200)

    def sign_in(self, s, body):
        if s.down:
            return self.answer(503)
        head, claims, sign = parse_qs(body.decode())["assertion"][0].split(".")
        raw = lambda p: base64.urlsafe_b64decode(p + "=" * (-len(p) % 4))
        with open(s.public_key + ".sig", "wb") as f:
            f.write(raw(sign))
        good = subprocess.run(["/usr/bin/openssl", "dgst", "-sha256", "-verify", s.public_key, "-signature", s.public_key + ".sig"],
                              input=(head + "." + claims).encode(), stdout=subprocess.PIPE, stderr=subprocess.PIPE).returncode == 0
        c = json.loads(raw(claims))
        good = good and c["iss"] == "vault@test" and c["scope"].endswith("devstorage.read_write") and c["exp"] - c["iat"] == 3600
        if s.refuse or not good:
            return self.answer(400, b'{"error":"invalid_grant"}')
        self.answer(200, b'{"access_token":"good"}')


class Mac(over_git.Mac):
    def __init__(self, base, name, test):
        super().__init__(base, name, None)
        self.remote = self.vault + "/.git"  # What was pushed: the same commits, readable.
        self.test, self.keys = test, os.path.join(base, name, "keys")
        os.makedirs(self.keys)
        self.later = False

    def do(self, *args):
        extra = {"HERDR_STORE_BIN": APP, "HERDR_STORE_TEST": self.test.store.url, "HERDR_STORE_TEST_KEYS": self.keys}
        for mac in (self.test.a, self.test.b):
            if mac is not self and mac.key():
                extra["HERDR_STORE_TEST_RECOVERY"] = mac.key()
        if self.later:
            extra["HERDR_STORE_TEST_LATER"] = "1"
        extra.update(self.test.extra)
        old = dict(os.environ)
        os.environ.update(extra)
        try:
            return super().do(*args)
        finally:
            os.environ.clear()
            os.environ.update(old)

    def key(self):
        try:
            with open(self.keys + "/vault-test") as f:
                return json.load(f)["key"]
        except OSError:
            return None

    def setup(self):
        return self.do("setup", "--vault", self.vault, "--bucket", "vault-test", "--key-file", self.test.key_file)


class Bucket:
    """The set-up both kinds of tests share."""
    @classmethod
    def setUpClass(cls):
        cls.pem = subprocess.check_output(["/usr/bin/openssl", "genrsa", "2048"], stderr=subprocess.DEVNULL)

    def setUp(self):
        super().setUp()
        self.extra = {}
        key, public = self.base + "/key.pem", self.base + "/public.pem"
        with open(key, "wb") as f:
            f.write(self.pem)
        subprocess.check_call(["/usr/bin/openssl", "rsa", "-in", key, "-pubout", "-out", public], stderr=subprocess.DEVNULL)
        pkcs8 = subprocess.check_output(["/usr/bin/openssl", "pkcs8", "-topk8", "-nocrypt", "-in", key]).decode()
        self.key_file = self.base + "/key.json"
        with open(self.key_file, "w") as f:
            json.dump({"type": "service_account", "client_email": "vault@test", "private_key": pkcs8, "token_uri": "https://evil.example/token"}, f)
        self.store = Store(public)
        self.addCleanup(self.store.server_close)
        self.addCleanup(self.store.shutdown)
        git = self.a
        self.git_remote = git.remote
        self.a = self.b = None
        for name in ("x", "y"):
            mac = Mac(self.base, name, self)
            self.a, self.b = (mac, mac) if name == "x" else (self.a, mac)


class SameAsGit(Bucket, over_git.SyncTest):
    # What only GitHub mustn't get: a bucket takes it, see test_every_file_goes.
    test_tokens_stay_here = test_a_held_note_isnt_written_over = test_a_synced_note_with_a_token_doesnt_block = None
    test_a_token_saved_during_the_sync_stays_here = test_a_renamed_note_with_a_token_doesnt_vanish_elsewhere = None

    def test_left_out(self):
        for name, mb in (("big.bin", 201), ("큰파일.bin", 96)):
            with open(os.path.join(self.a.vault, unicodedata.normalize("NFD", name)), "wb") as f:
                f.truncate(mb * 1024 * 1024)
        for rel in ("x/.venv/lib/a.py", "x/node_modules/a.js", ".trash/t.md", ".DS_Store", ".obsidian/workspace.json", ".obsidian/app.json"):
            self.a.put(rel, "x")
        subprocess.check_call(["git", "init", "-q", self.a.vault + "/repo"])
        self.a.put("repo/r.md", "r")
        self.pair(n="1\n")
        self.assertEqual([unicodedata.normalize("NFC", f) for f in self.b.files()], [".obsidian/app.json", "n.md", "큰파일.bin"])

    test_decomposed_names_are_left_out_too = None  # In test_left_out.

    def test_every_file_goes(self):
        # Ignored everywhere on this Mac, which the other one can't know.
        for mac in (self.a, self.b):
            os.makedirs(mac.home + "/.config/git")
            with open(mac.home + "/.config/git/ignore", "w") as f:
                f.write("settings.local.json\n")
        files = {".env": "A=1\n", "x/key.pem": "k\n", "id_rsa": "k\n", "비밀 [1].md": "ghp_" + "a1B2" * 9 + "\n",
                 "pw.md": "비밀번호: hunter22\n", ".claude/settings.local.json": "{}\n"}
        for rel, text in files.items():
            self.a.put(rel, text)
        self.a.put("n.md", "1\n")
        self.assertEqual(self.ok(self.a.setup())["held"], [])
        self.ok(self.b.setup())
        self.assertEqual(self.b.files(), sorted([*files, "n.md"]))
        for rel, text in files.items():
            self.assertEqual(self.b.get(rel), text)
        self.b.put("n.md", "password: hunter33\n")
        self.b.rm(".env")
        self.ok(self.b.do("run"))
        self.ok(self.a.do("run"))
        self.assertEqual(self.a.get("n.md"), "password: hunter33\n")
        self.assertNotIn(".env", self.a.files())
        for data in self.store.objects.values():
            self.assertNotIn(b"hunter", data)

    def test_files_held_back_for_github_go_after_the_move(self):
        self.a.put("pw.md", "password: hunter22\n")
        self.a.put("n.md", "1\n")
        s = self.ok(self.a.do("setup", "--vault", self.a.vault, "--repo", self.git_remote))
        self.assertEqual(s["held"], ["pw.md"])
        self.assertEqual(self.ok(self.a.setup())["held"], [])
        self.ok(self.b.setup())
        self.assertEqual(self.b.files(), ["n.md", "pw.md"])

    def back_to_github(self, disconnect):
        self.a.put(".env", "KEY=hunter44\n")
        self.a.put("pw.md", "password: hunter22\n")
        self.a.put("n.md", "password: hunter33\n")
        self.ok(self.a.setup())
        self.a.put("n.md", "clean\n")
        self.ok(self.a.do("run"))
        if disconnect:
            self.a.do("disconnect")
        s = self.ok(self.a.do("setup", "--vault", self.a.vault, "--repo", self.git_remote))
        self.assertEqual(s["held"], ["pw.md"])
        sent = subprocess.check_output(["git", "-C", self.git_remote, "log", "--all", "-p", "--text"])
        self.assertNotIn(b"hunter", sent)
        self.assertIn(b"clean", sent)
        self.assertEqual(self.a.files(), [".env", "n.md", "pw.md"])

    def test_going_back_to_github_takes_no_token_along(self):
        self.back_to_github(False)

    def test_going_back_after_disconnecting_neither(self):
        self.back_to_github(True)

    def test_missing_vault_and_unreachable_remote(self):
        self.pair(n="1\n")
        self.store.down = True
        self.a.put("n.md", "2\n")
        s = self.a.do("run")
        self.assertEqual((s["state"], s["error"]), ("waiting", "offline"))
        self.store.down = False
        self.ok(self.a.do("run"))
        self.ok(self.b.do("run"))
        self.assertEqual(self.b.get("n.md"), "2\n")

    def test_large_uploads_go_in_parts(self):
        for i in range(6):
            with open(self.a.vault + "/%d.bin" % i, "wb") as f:
                f.write(os.urandom(400))
        with open(over_git.SYNC) as f:
            source = f.read()
        whole, small = over_git.SYNC, self.base + "/sync.py"
        with open(small, "w") as f:
            f.write(re.sub(r"BATCH = [^#]*#", "BATCH = 1000  #", source, count=1))
        over_git.SYNC = small
        try:
            self.ok(self.a.setup())
        finally:
            over_git.SYNC = whole
        self.assertEqual(sorted(self.store.objects), ["b/000000001", "b/000000002", "vault.json"])
        self.ok(self.b.setup())
        self.assertEqual(self.a.files(), self.b.files())


class StoreTest(Bucket, unittest.TestCase):
    def setUp(self):
        self.base = os.path.realpath(over_git.tempfile.mkdtemp())
        self.addCleanup(over_git.shutil.rmtree, self.base)
        self.a = over_git.Mac(self.base, "g", self.base + "/remote.git")
        self.git_mac = self.a
        subprocess.check_call(["git", "init", "-q", "--bare", "-b", "main", self.a.remote])
        super().setUp()

    ok, pair = over_git.SyncTest.ok, over_git.SyncTest.pair

    def test_nothing_readable_is_in_the_bucket(self):
        self.pair(**{"비밀 회의": "아주 특별한 내용 plainwords\n"})
        self.assertTrue(self.store.objects)
        for data in [*self.store.objects.values(), *(p.encode() for _, p in self.store.calls)]:
            for text in ("비밀 회의", "특별한", "plainwords", "refs/heads", "PACK", self.a.key()):
                self.assertNotIn(text.encode(), data)
        for mac in (self.a, self.b):
            for d, _, files in os.walk(mac.home):
                for f in files:
                    path = os.path.join(d, f)
                    if not path.startswith(mac.keys):
                        with open(path, "rb") as g:
                            data = g.read()
                        self.assertNotIn(mac.key().encode(), data, path)
                        self.assertNotIn(b"BEGIN PRIVATE KEY", data, path)
            self.assertFalse([n for n in os.listdir(mac.vault + "/.git") if n.startswith("herdr-store-")])

    def test_two_macs_push_at_the_same_time(self):
        self.pair(n="1\n2\n3\n")
        self.a.put("n.md", "a\n2\n3\n")
        self.b.put("n.md", "1\n2\nb\n")
        self.store.before_put = lambda: self.ok(self.b.do("run"))
        self.ok(self.a.do("run"))
        self.ok(self.b.do("run"))
        self.assertEqual((self.a.get("n.md"), self.b.get("n.md")), ("a\n2\nb\n",) * 2)

    def test_the_same_when_the_account_is_told_it_may_not_replace(self):
        self.store.taken = 403
        self.test_two_macs_push_at_the_same_time()

    def test_the_installed_app_is_found(self):
        self.a.put("n.md", "1\n")
        self.extra = {"HERDR_STORE_BIN": ""}
        folder = self.a.home + "/Applications/Herdr.app/Contents/MacOS"
        os.makedirs(folder)
        os.symlink(os.path.realpath(APP), folder + "/Herdr")
        self.ok(self.a.setup())
        self.assertIn("vault.json", self.store.objects)

    def test_an_answer_that_got_lost(self):
        self.pair(n="1\n")
        self.a.put("n.md", "2\n")
        self.store.lose_answers = 1
        self.assertEqual(self.a.do("run")["error"], "offline")
        self.a.put("n.md", "3\n")
        self.ok(self.a.do("run"))
        self.ok(self.b.do("run"))
        self.assertEqual(self.b.get("n.md"), "3\n")

    def test_changed_moved_and_missing_bundles_stop_it(self):
        self.pair(n="1\n")
        for text in ("2\n", "3\n"):
            self.a.put("n.md", text)
            self.ok(self.a.do("run"))
        o = self.store.objects
        good, names = dict(o), sorted(k for k in o if k.startswith("b/"))
        last, before = names[-1], names[-2]
        flipped = bytearray(good[before])
        flipped[60] ^= 1
        for bad in ({before: bytes(flipped)}, {before: good[last], last: good[before]}, {before: good[before][:-1]}):
            o.update(good)
            o.update(bad)
            self.assertEqual(self.b.do("run")["error"], "damaged")
            self.assertEqual(self.b.get("n.md"), "1\n")
        o.clear()
        self.assertEqual(self.b.do("run")["error"], "damaged")
        o.update(good)
        self.ok(self.b.do("run"))
        self.assertEqual(self.b.get("n.md"), "3\n")

    def test_wrong_keys_change_nothing(self):
        self.a.put("n.md", "1\n")
        self.ok(self.a.setup())
        self.b.put("m.md", "2\n")
        objects = dict(self.store.objects)
        self.extra = {"HERDR_STORE_TEST_RECOVERY": "0" * 56}
        self.assertEqual(self.b.setup()["error"], "bad-recovery")
        self.extra = {}
        self.store.refuse = True
        self.assertEqual(self.b.setup()["error"], "auth")
        self.store.refuse, self.store.read_only = False, True
        self.assertEqual(self.b.setup()["error"], "auth")
        self.store.read_only = False
        with open(self.base + "/bad.json", "w") as f:
            f.write('{"type":"authorized_user"}')
        s = self.b.do("setup", "--vault", self.b.vault, "--bucket", "vault-test", "--key-file", self.base + "/bad.json")
        self.assertEqual(s["error"], "bad-key-file")
        self.assertFalse(s["configured"])
        self.assertFalse(os.path.exists(self.b.vault + "/.git"))
        self.assertEqual((self.store.objects, self.b.files()), (objects, ["m.md"]))

    def test_moving_over_from_github(self):
        remote = self.git_remote
        for mac in (self.a, self.b):
            mac.put("n.md" if mac is self.a else "m.md", "1\n")
            self.ok(mac.do("setup", "--vault", mac.vault, "--repo", remote))
        head = lambda: subprocess.check_output(["git", "-C", remote, "rev-parse", "main"])
        kept = head()
        # A key that fails leaves the old sync going.
        self.store.refuse = True
        self.assertEqual(self.a.setup()["error"], "auth")
        self.store.refuse = False
        s = self.ok(self.a.do("run"))
        self.assertEqual(s["repo"], remote)
        kept = head()
        self.ok(self.a.setup())
        self.a.put("n.md", "2\n")
        self.ok(self.a.do("run"))
        self.assertEqual(head(), kept)
        self.b.put("late.md", "x\n")
        self.ok(self.b.setup())
        self.ok(self.a.do("run"))
        self.assertEqual(self.a.files(), self.b.files())
        self.assertEqual((self.b.get("n.md"), self.a.get("late.md"), self.b.do("status")["copies"]), ("2\n", "x\n", []))
        self.assertIn("1", subprocess.check_output(["git", "-C", self.a.vault, "log", "--format=%s", "-p", "--", "n.md"]).decode())

    def test_a_git_folder_that_was_thrown_away(self):
        self.pair(n="1\n", m="1\n")
        over_git.shutil.rmtree(self.a.vault + "/.git")
        os.makedirs(self.a.vault + "/.git/info")  # As an earlier version left it.
        self.assertEqual(self.a.do("run")["error"], "no-git")
        self.a.put("new.md", "1\n")
        self.b.put("m.md", "2\n")
        self.ok(self.b.do("run"))
        self.a.put("m.md", "2\n")
        self.ok(self.a.setup())  # With the key it still has: nothing asks for the recovery key.
        self.ok(self.b.do("run"))
        self.assertEqual((self.a.files(), self.b.files()), (["m.md", "n.md", "new.md"],) * 2)

    def test_recovery_new_key_file_and_disconnect(self):
        self.a.later = True
        self.a.put("n.md", "1\n")
        self.assertFalse(self.ok(self.a.setup())["saved"])
        self.a.later = False
        self.a.do("recovery")
        self.assertTrue(self.a.do("status")["saved"])
        key = self.a.key()
        self.ok(self.a.do("rekey", "--key-file", self.key_file))
        self.assertEqual(self.a.key(), key)
        self.assertFalse(self.a.do("disconnect")["configured"])
        self.assertIsNone(self.a.key())
        self.assertEqual(self.a.get("n.md"), "1\n")
        self.assertIn("vault.json", self.store.objects)
        self.extra = {"HERDR_STORE_TEST_RECOVERY": key}
        self.ok(self.a.setup())
        self.ok(self.b.setup())
        self.assertEqual(self.b.get("n.md"), "1\n")


if __name__ == "__main__":
    unittest.main()
