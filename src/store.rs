//! `herdr-app vault-store`: the vault sync's encrypted store in a Google Cloud Storage bucket.
//!
//! sync.py makes git bundles; this seals each one on this Mac and keeps them in the bucket as
//! `b/000000001`, `b/000000002`, …. A number is written once only (`ifGenerationMatch=0`), so of
//! two Macs that push at the same time one is refused, takes the other's bundle and tries again.
//! The service account needs to read and create objects, never to delete or replace them.
//!
//! An object is `HVS1`, 32 random bytes, then AES-256-GCM of the bundle. Its key is made with
//! HKDF-SHA256 from the vault's master key and those random bytes, so no key is used twice. The
//! vault's id, the number and the hash of the object before it are authenticated with it: an
//! object that was changed, moved, or put after another one doesn't open.
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use ring::rand::{SecureRandom, SystemRandom};
use ring::{aead, digest, hkdf, hmac, signature};
use serde_json::{Value, json};
use std::time::Duration;

const MAGIC: &[u8; 4] = b"HVS1";
const SALT: usize = 32;
const LIMIT: u64 = 1024 * 1024 * 1024;
const TOKEN_URI: &str = "https://oauth2.googleapis.com/token";
const SCOPE: &str = "https://www.googleapis.com/auth/devstorage.read_write";
/// Before the first object there is none to follow (sync.py starts from it).
#[cfg(test)]
const FIRST: &str = "0000000000000000000000000000000000000000000000000000000000000000";

/// What went wrong: a word sync.py acts on, and a sentence for people. Never holds a key.
#[derive(Debug, PartialEq)]
pub struct Error(pub &'static str, pub String);
type Result<T> = std::result::Result<T, Error>;

fn err<T>(code: &'static str, message: impl Into<String>) -> Result<T> {
    Err(Error(code, message.into()))
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn random<const N: usize>() -> Result<[u8; N]> {
    let mut out = [0; N];
    SystemRandom::new().fill(&mut out).map_err(|_| Error("other", "No random numbers".into()))?;
    Ok(out)
}

// ── Keys ────────────────────────────────────────────────────────────────────

/// The vault's master key. Without `Debug`, so it can't end up in a log.
#[derive(Clone, PartialEq)]
pub struct Master([u8; 32]);

/// Letters that aren't mistaken for one another (Crockford's base 32).
const LETTERS: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

impl Master {
    pub fn new() -> Result<Self> {
        Ok(Self(random()?))
    }

    /// The key as people keep it: 14 groups of 4, the last letters a check against typos.
    pub fn recovery(&self) -> String {
        let mut bytes = self.0.to_vec();
        bytes.extend(&digest::digest(&digest::SHA256, &self.0).as_ref()[..3]);
        let (mut out, mut have, mut bits) = (String::new(), 0u32, 0);
        for b in bytes {
            have = have << 8 | u32::from(b);
            bits += 8;
            while bits >= 5 {
                bits -= 5;
                out.push(LETTERS[(have >> bits & 31) as usize] as char);
            }
            have &= (1 << bits) - 1;
        }
        out.as_bytes().chunks(4).map(|c| String::from_utf8_lossy(c).into_owned()).collect::<Vec<_>>().join("-")
    }

    pub fn from_recovery(text: &str) -> Result<Self> {
        let wrong = || Error("bad-recovery", "That isn't the recovery key: check it for a typo".into());
        let (mut out, mut have, mut bits) = (Vec::new(), 0u32, 0);
        for c in text.chars().filter(|c| !c.is_whitespace() && *c != '-') {
            let c = match c.to_ascii_uppercase() {
                'O' => '0',
                'I' | 'L' => '1',
                c => c,
            };
            let at = LETTERS.iter().position(|l| *l as char == c).ok_or_else(wrong)?;
            have = have << 5 | at as u32;
            bits += 5;
            if bits >= 8 {
                bits -= 8;
                out.push((have >> bits) as u8);
            }
            have &= (1 << bits) - 1;
        }
        let key: [u8; 32] = out.get(..32).and_then(|k| k.try_into().ok()).ok_or_else(wrong)?;
        let key = Self(key);
        if out.len() != 35 || out[32..] != digest::digest(&digest::SHA256, &key.0).as_ref()[..3] {
            return Err(wrong());
        }
        Ok(key)
    }

    /// Kept in the open beside the bundles: tells the right key from another without telling the key.
    fn check(&self, id: &str) -> String {
        let key = hmac::Key::new(hmac::HMAC_SHA256, &self.0);
        hex(hmac::sign(&key, format!("herdr vault sync v1 check {id}").as_bytes()).as_ref())
    }

    fn sealing(&self, salt: &[u8]) -> Result<aead::LessSafeKey> {
        let failed = |_| Error("other", "The key couldn't be made".into());
        let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, salt).extract(&self.0);
        let okm = prk.expand(&[b"herdr vault sync v1 bundle"], &aead::AES_256_GCM).map_err(failed)?;
        Ok(aead::LessSafeKey::new(aead::UnboundKey::from(okm)))
    }
}

fn bound(id: &str, n: u64, before: &str) -> Vec<u8> {
    [MAGIC.as_slice(), format!("|{id}|{n}|{before}").as_bytes()].concat()
}

/// The nonce is all zeros: each key seals one bundle only.
fn nonce() -> aead::Nonce {
    aead::Nonce::assume_unique_for_key([0; 12])
}

pub fn seal(master: &Master, id: &str, n: u64, before: &str, mut data: Vec<u8>) -> Result<Vec<u8>> {
    let salt: [u8; SALT] = random()?;
    let tag = master.sealing(&salt)?
        .seal_in_place_separate_tag(nonce(), aead::Aad::from(bound(id, n, before)), &mut data)
        .map_err(|_| Error("other", "The bundle couldn't be encrypted".into()))?;
    Ok([MAGIC.as_slice(), &salt, &data, tag.as_ref()].concat())
}

pub fn open(master: &Master, id: &str, n: u64, before: &str, object: &[u8]) -> Result<Vec<u8>> {
    let damaged = || Error("damaged", format!("Bundle {n} in the bucket was changed or damaged"));
    let rest = object.strip_prefix(MAGIC.as_slice()).filter(|r| r.len() >= SALT + 16).ok_or_else(damaged)?;
    let (salt, sealed) = rest.split_at(SALT);
    let mut data = sealed.to_vec();
    let len = master.sealing(salt)?
        .open_in_place(nonce(), aead::Aad::from(bound(id, n, before)), &mut data)
        .map_err(|_| damaged())?.len();
    data.truncate(len);
    Ok(data)
}

pub fn hash(object: &[u8]) -> String {
    hex(digest::digest(&digest::SHA256, object).as_ref())
}

// ── The bucket ──────────────────────────────────────────────────────────────

/// A service account's key file: who signs in, and with what.
struct Account {
    email: String,
    key: signature::RsaKeyPair,
    token_uri: String,
}

impl Account {
    fn read(text: &str) -> Result<Self> {
        let wrong = || Error("bad-key-file", "That isn't a service account's key file (JSON)".into());
        let v: Value = serde_json::from_str(text).map_err(|_| wrong())?;
        let field = |k: &str| v.get(k).and_then(Value::as_str).ok_or_else(wrong);
        if field("type")? != "service_account" {
            return Err(wrong());
        }
        let pem: String = field("private_key")?.lines().filter(|l| !l.starts_with("-----")).collect();
        let der = STANDARD.decode(pem.trim()).map_err(|_| wrong())?;
        // Signed requests go to Google only, whatever the file says.
        let token_uri = test_endpoint().map_or(TOKEN_URI.to_owned(), |e| format!("{e}/token"));
        Ok(Self { email: field("client_email")?.to_owned(), key: signature::RsaKeyPair::from_pkcs8(&der).map_err(|_| wrong())?, token_uri })
    }

    fn assertion(&self, now: u64) -> Result<String> {
        let part = |v: Value| URL_SAFE_NO_PAD.encode(v.to_string());
        let text = format!("{}.{}", part(json!({ "alg": "RS256", "typ": "JWT" })),
            part(json!({ "iss": self.email, "scope": SCOPE, "aud": self.token_uri, "iat": now, "exp": now + 3600 })));
        let mut signed = vec![0; self.key.public().modulus_len()];
        self.key.sign(&signature::RSA_PKCS1_SHA256, &SystemRandom::new(), text.as_bytes(), &mut signed)
            .map_err(|_| Error("bad-key-file", "The key file's key can't sign".into()))?;
        Ok(format!("{text}.{}", URL_SAFE_NO_PAD.encode(signed)))
    }
}

/// A made-up store for the tests, on this Mac only. A release build has no such way in.
fn test_endpoint() -> Option<String> {
    if !cfg!(debug_assertions) {
        return None;
    }
    std::env::var("HERDR_STORE_TEST").ok().filter(|e| e.starts_with("http://127.0.0.1:"))
}

pub struct Bucket {
    http: reqwest::blocking::Client,
    base: String,
    name: String,
    token: String,
}

/// Google's own rule for names, which also keeps them safe in an address.
fn bucket_name(name: &str) -> Result<&str> {
    let ok = (3..=63).contains(&name.len())
        && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"-_.".contains(&b))
        && !name.starts_with(['-', '.']) && !name.ends_with(['-', '.']);
    if ok { Ok(name) } else { err("bad-bucket", "Not a bucket's name") }
}

fn offline(e: reqwest::Error) -> Error {
    Error("offline", format!("Google Cloud Storage can't be reached: {}", e.without_url()))
}

impl Bucket {
    pub fn sign_in(name: &str, key_file: &str) -> Result<Self> {
        let name = bucket_name(name)?.to_owned();
        let account = Account::read(key_file)?;
        let http = reqwest::blocking::Client::builder()
            .connect_timeout(Duration::from_secs(20)).timeout(Duration::from_secs(540))
            .redirect(reqwest::redirect::Policy::none()).build().map_err(offline)?;
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
        let body = format!("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion={}", account.assertion(now)?);
        let answer = http.post(&account.token_uri).header("content-type", "application/x-www-form-urlencoded").body(body).send().map_err(offline)?;
        let status = answer.status();
        if status.is_server_error() {
            return err("offline", format!("Google's sign-in answered {status}"));
        }
        let v: Value = answer.bytes().map_err(offline).map(|b| serde_json::from_slice(&b).unwrap_or(Value::Null))?;
        match v.get("access_token").and_then(Value::as_str) {
            Some(token) if status.is_success() => {
                let base = test_endpoint().unwrap_or_else(|| "https://storage.googleapis.com".into());
                Ok(Self { http, base, name, token: token.to_owned() })
            }
            _ => err("auth", format!("Google refused the key file ({}). It may be switched off, or this Mac's clock is wrong", 
                v.get("error").and_then(Value::as_str).unwrap_or("no reason given"))),
        }
    }

    fn refused(&self, status: reqwest::StatusCode, doing: &str) -> Error {
        match status.as_u16() {
            401 | 403 => Error("auth", format!("The key file isn't allowed to {doing} the bucket {}", self.name)),
            404 => Error("no-bucket", format!("There is no bucket {}", self.name)),
            408 | 429 | 500..=599 => Error("offline", format!("Google Cloud Storage answered {status}")),
            _ => Error("other", format!("Google Cloud Storage answered {status}")),
        }
    }

    fn object(&self, name: &str) -> String {
        format!("{}/storage/v1/b/{}/o/{}", self.base, self.name, name.replace('/', "%2F"))
    }

    /// `None` when there is no such object.
    pub fn get(&self, name: &str) -> Result<Option<Vec<u8>>> {
        use std::io::Read as _;
        let answer = self.http.get(self.object(name) + "?alt=media").bearer_auth(&self.token).send().map_err(offline)?;
        match answer.status() {
            s if s.is_success() => {
                let mut out = Vec::new();
                answer.take(LIMIT + 1).read_to_end(&mut out).map_err(|e| Error("offline", format!("The download broke off: {e}")))?;
                if out.len() as u64 > LIMIT { err("damaged", "An object in the bucket is too large") } else { Ok(Some(out)) }
            }
            s if s == 404 => Ok(None),
            s => Err(self.refused(s, "read")),
        }
    }

    pub fn has(&self, name: &str) -> Result<bool> {
        let answer = self.http.get(self.object(name) + "?fields=name").bearer_auth(&self.token).send().map_err(offline)?;
        match answer.status() {
            s if s.is_success() => Ok(true),
            s if s == 404 => Ok(false),
            s => Err(self.refused(s, "read")),
        }
    }

    /// Whether the account may add objects, without adding one.
    fn may_add(&self) -> Result<()> {
        let to = format!("{}/storage/v1/b/{}/iam/testPermissions?permissions=storage.objects.create", self.base, self.name);
        let answer = self.http.get(to).bearer_auth(&self.token).send().map_err(offline)?;
        let status = answer.status();
        if !status.is_success() {
            return Err(self.refused(status, "add to"));
        }
        let v: Value = serde_json::from_slice(&answer.bytes().map_err(offline)?).unwrap_or(Value::Null);
        if v["permissions"].as_array().is_some_and(|p| !p.is_empty()) { Ok(()) } else { Err(self.refused(reqwest::StatusCode::FORBIDDEN, "add to")) }
    }

    /// Writes a new object; `false` when there is one of that name already.
    pub fn put(&self, name: &str, data: Vec<u8>) -> Result<bool> {
        let to = format!("{}/upload/storage/v1/b/{}/o?uploadType=media&ifGenerationMatch=0&name={}", self.base, self.name, name.replace('/', "%2F"));
        let answer = self.http.post(to).bearer_auth(&self.token).header("content-type", "application/octet-stream").body(data).send().map_err(offline)?;
        match answer.status() {
            s if s.is_success() => Ok(true),
            s if s == 412 => Ok(false),
            // An account that may not replace objects can be told so instead.
            s if s == 403 && self.has(name)? => Ok(false),
            s => Err(self.refused(s, "add to")),
        }
    }
}

pub fn object_name(n: u64) -> String {
    format!("b/{n:09}")
}

const HEAD: &str = "vault.json";

/// Joins the store in the bucket, or starts one when it is empty. `recovery` is asked for only
/// when a store is there. Answers the vault's id, its key and whether the store is new.
pub fn join(bucket: &Bucket, recovery: impl FnOnce() -> Result<String>) -> Result<(String, Master, bool)> {
    bucket.may_add()?;
    if bucket.get(HEAD)?.is_none() {
        if bucket.has(&object_name(1))? {
            return err("damaged", "The bucket holds bundles but not what they belong to");
        }
        let (id, master) = (hex(&random::<16>()?), Master::new()?);
        let head = json!({ "v": 1, "id": id, "check": master.check(&id) });
        if bucket.put(HEAD, head.to_string().into_bytes())? {
            return Ok((id, master, true));
        }
        // Another Mac started it a moment ago.
    }
    let head: Value = bucket.get(HEAD)?.and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null);
    let (Some(1), Some(id), Some(check)) = (head["v"].as_u64(), head["id"].as_str(), head["check"].as_str()) else {
        return err("damaged", "The bucket's vault.json can't be read, or a newer Herdr wrote it");
    };
    let master = Master::from_recovery(&recovery()?)?;
    if master.check(id) != check {
        return err("bad-recovery", "That recovery key belongs to another vault");
    }
    Ok((id.to_owned(), master, false))
}

// ── What this Mac keeps ─────────────────────────────────────────────────────

/// One keychain item for each bucket (so macOS asks once): the key file, the vault's id and key.
struct Kept {
    account: String,
    id: String,
    master: Master,
}

const SERVICE: &str = "Herdr vault sync";

/// In place of the keychain, for the tests: only beside a made-up store.
fn test_keys(bucket: &str) -> Option<std::path::PathBuf> {
    test_endpoint()?;
    Some(std::path::PathBuf::from(std::env::var_os("HERDR_STORE_TEST_KEYS")?).join(bucket))
}

#[cfg(target_os = "macos")]
fn keychain(e: security_framework::base::Error) -> Error {
    match e.code() {
        -25300 => Error("no-key", "This Mac has no key for the bucket: connect it again".into()),
        -128 | -25293 | -25308 | -25315 => Error("locked", "macOS asks before Herdr reads its key: press Sync now and allow it".into()),
        code => Error("locked", format!("The keychain can't be read ({code})")),
    }
}

impl Kept {
    fn read(bucket: &str) -> Result<Self> {
        let none = || Error("no-key", "This Mac has no key for the bucket: connect it again".into());
        let data = if test_endpoint().is_some() {
            test_keys(bucket).and_then(|p| std::fs::read(p).ok()).ok_or_else(none)?
        } else {
            #[cfg(target_os = "macos")]
            { security_framework::passwords::get_generic_password(SERVICE, bucket).map_err(keychain)? }
            #[cfg(not(target_os = "macos"))]
            return Err(none());
        };
        let v: Value = serde_json::from_slice(&data).map_err(|_| none())?;
        let field = |k: &str| v[k].as_str().map(str::to_owned).ok_or_else(none);
        Ok(Self { account: field("account")?, id: field("id")?, master: Master::from_recovery(&field("key")?)? })
    }

    fn write(&self, bucket: &str) -> Result<()> {
        let data = json!({ "account": self.account, "id": self.id, "key": self.master.recovery() }).to_string();
        if test_endpoint().is_some() {
            return match test_keys(bucket) {
                Some(p) => std::fs::write(p, data).map_err(|e| Error("other", e.to_string())),
                None => err("other", "No place for the test's keys"),
            };
        }
        #[cfg(target_os = "macos")]
        return security_framework::passwords::set_generic_password(SERVICE, bucket, data.as_bytes()).map_err(keychain);
        #[cfg(not(target_os = "macos"))]
        err("other", "The encrypted store works on a Mac only")
    }

    fn forget(bucket: &str) -> Result<()> {
        if test_endpoint().is_some() {
            if let Some(p) = test_keys(bucket) { let _ = std::fs::remove_file(p); }
            return Ok(());
        }
        #[cfg(target_os = "macos")]
        if let Err(e) = security_framework::passwords::delete_generic_password(SERVICE, bucket) && e.code() != -25300 {
            return Err(keychain(e));
        }
        Ok(())
    }
}

// ── Asking the person ───────────────────────────────────────────────────────

/// A window of macOS's own, so the recovery key never passes through a mod. The script goes in
/// on stdin: arguments can be read by other programs. `None`: cancelled.
fn dialog(text: &str, answer: Option<&str>, buttons: [&str; 2]) -> Result<Option<String>> {
    use std::io::Write as _;
    use std::process::{Command, Stdio};
    let quote = |s: &str| format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', "\\n"));
    let script = format!("activate\nset r to display dialog {} with title \"Herdr\"{} buttons {{{}, {}}} default button 2 cancel button 1 giving up after 500\nif gave up of r then error number -128\n{}",
        quote(text), answer.map_or(String::new(), |a| format!(" default answer {}", quote(a))), quote(buttons[0]), quote(buttons[1]),
        if answer.is_some() { "text returned of r" } else { "\"\"" });
    let failed = |e: std::io::Error| Error("other", format!("The window couldn't be shown: {e}"));
    let mut child = Command::new("/usr/bin/osascript").arg("-").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(failed)?;
    child.stdin.take().map(|mut i| i.write_all(script.as_bytes())).transpose().map_err(failed)?;
    let out = child.wait_with_output().map_err(failed)?;
    Ok(out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim_end_matches('\n').to_owned()))
}

/// Shows the recovery key and has its end typed back. Whether that was done.
fn hand_over(master: &Master, tr: &dyn Fn(&str) -> String) -> Result<bool> {
    if test_endpoint().is_some() {
        return Ok(std::env::var_os("HERDR_STORE_TEST_LATER").is_none());
    }
    let key = master.recovery();
    let (later, saved, next) = (tr("Later"), tr("I saved it"), tr("Continue"));
    let mut text = tr("This is the recovery key of your vault. Keep it in a password manager or on paper: another Mac needs it to join, and without it and your Macs nobody can read what is in the bucket.");
    loop {
        if dialog(&text, Some(&key), [&later, &saved])?.is_none() {
            return Ok(false);
        }
        let Some(end) = dialog(&tr("To check: type the last 4 letters of the recovery key."), Some(""), [&later, &next])? else { return Ok(false) };
        if end.trim().eq_ignore_ascii_case(&key[key.len() - 4..]) {
            return Ok(true);
        }
        text = tr("Those weren't its last 4 letters. Here is the recovery key again.");
    }
}

/// Touch ID, or the Mac's password.
#[cfg(target_os = "macos")]
fn confirm_person(reason: &str) -> Result<()> {
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use objc2::{msg_send, rc::Retained};
    #[link(name = "LocalAuthentication", kind = "framework")]
    unsafe extern "C" {}
    let (tx, rx) = std::sync::mpsc::channel();
    let reply = block2::RcBlock::new(move |ok: Bool, _: *mut AnyObject| { let _ = tx.send(ok.as_bool()); });
    let reason = objc2_foundation::NSString::from_str(reason);
    let class = AnyClass::get(c"LAContext").ok_or_else(|| Error("other", "macOS can't ask for Touch ID".into()))?;
    // SAFETY: LAContext's documented initializer and method; the block and the context outlive the answer.
    let context: Retained<AnyObject> = unsafe { msg_send![class, new] };
    const DEVICE_OWNER: isize = 2;
    let _: () = unsafe { msg_send![&*context, evaluatePolicy: DEVICE_OWNER, localizedReason: &*reason, reply: &*reply] };
    match rx.recv_timeout(Duration::from_secs(300)) {
        Ok(true) => Ok(()),
        _ => err("cancelled", "Not confirmed"),
    }
}

#[cfg(not(target_os = "macos"))]
fn confirm_person(_: &str) -> Result<()> {
    err("other", "The encrypted store works on a Mac only")
}

// ── The command ─────────────────────────────────────────────────────────────

/// `herdr-app vault-store <connect|recovery|pull|put|forget> --bucket B …`: one JSON object out.
pub fn command(args: &[String]) -> i32 {
    let answer = run(args).unwrap_or_else(|Error(code, message)| json!({ "error": code, "message": message }));
    println!("{answer}");
    0
}

fn run(args: &[String]) -> Result<Value> {
    let find = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).map(String::as_str);
    let arg = |name: &str| find(name).ok_or_else(|| Error("other", format!("vault-store: {name} is missing")));
    let number = |name: &str| arg(name)?.parse::<u64>().map_err(|_| Error("other", format!("vault-store: {name} is a number")));
    let lang = find("--lang").unwrap_or("en").to_owned();
    let tr = move |text: &str| crate::i18n::translate_in(&lang, text, None);
    let file = |e: std::io::Error| Error("other", format!("A file of the sync can't be used: {e}"));
    let name = bucket_name(arg("--bucket")?)?;
    // A sync on a timer mustn't put a question of macOS on the screen.
    #[cfg(target_os = "macos")]
    let _quiet = if args.iter().any(|a| a == "--quiet") && test_endpoint().is_none() {
        Some(security_framework::os::macos::keychain::SecKeychain::disable_user_interaction().map_err(keychain)?)
    } else {
        None
    };
    match args.first().map(String::as_str) {
        Some("connect") => {
            let account = std::fs::read_to_string(arg("--key-file")?).map_err(|_| Error("bad-key-file", "The key file can't be read".into()))?;
            let bucket = Bucket::sign_in(name, &account)?;
            // Connected before: only the key file is new.
            let old = match Kept::read(name) {
                Ok(k) => Some(k),
                Err(Error("no-key", _)) => None,
                Err(e) => return Err(e),
            };
            let (id, master, fresh) = join(&bucket, || match &old {
                Some(k) => Ok(k.master.recovery()),
                None if test_endpoint().is_some() => std::env::var("HERDR_STORE_TEST_RECOVERY").map_err(|_| Error("cancelled", "No recovery key".into())),
                None => dialog(&tr("This bucket holds a vault already. Type the recovery key you kept when you set it up."), Some(""), [&tr("Cancel"), &tr("Continue")])?
                    .ok_or_else(|| Error("cancelled", "No recovery key".into())),
            })?;
            let kept = Kept { account, id, master };
            kept.write(name)?;
            // Kept already, so a window that is closed loses nothing.
            let saved = !fresh || hand_over(&kept.master, &tr).unwrap_or(false);
            Ok(json!({ "id": kept.id, "fresh": fresh, "saved": saved }))
        }
        Some("recovery") => {
            let kept = Kept::read(name)?;
            if test_endpoint().is_none() { confirm_person(&tr("show the recovery key of your vault"))?; }
            Ok(json!({ "saved": hand_over(&kept.master, &tr)? }))
        }
        Some("forget") => Kept::forget(name).map(|()| json!({ "ok": true })),
        // Everything after bundle N (whose object has that hash), into a folder.
        Some("pull") => {
            let (kept, mut n, mut before) = (Kept::read(name)?, number("--after")?, arg("--hash")?.to_owned());
            same_vault(&kept, arg("--id")?)?;
            let bucket = Bucket::sign_in(name, &kept.account)?;
            if !bucket.has(&if n == 0 { HEAD.to_owned() } else { object_name(n) })? {
                return err("damaged", "What was synced before is gone from the bucket");
            }
            let (mut bundles, mut size, mut more) = (Vec::new(), 0, false);
            while let Some(object) = bucket.get(&object_name(n + 1))? {
                let data = open(&kept.master, &kept.id, n + 1, &before, &object)?;
                n += 1;
                before = hash(&object);
                size += data.len();
                let to = std::path::Path::new(arg("--dir")?).join(format!("{n}.bundle"));
                std::fs::write(&to, data).map_err(file)?;
                bundles.push(json!({ "n": n, "hash": before, "file": to }));
                if size > 200 << 20 || bundles.len() >= 200 {
                    more = true;
                    break;
                }
            }
            Ok(json!({ "bundles": bundles, "more": more }))
        }
        Some("put") => {
            let (kept, n) = (Kept::read(name)?, number("--n")?);
            same_vault(&kept, arg("--id")?)?;
            let path = arg("--file")?;
            if n == 0 || std::fs::metadata(path).map_err(file)?.len() > LIMIT - 1024 {
                return err("other", "Too much at once to sync (over 1 GB)");
            }
            let object = seal(&kept.master, &kept.id, n, arg("--hash")?, std::fs::read(path).map_err(file)?)?;
            let hash = hash(&object);
            let bucket = Bucket::sign_in(name, &kept.account)?;
            Ok(if bucket.put(&object_name(n), object)? { json!({ "hash": hash }) } else { json!({ "taken": true }) })
        }
        _ => err("other", "vault-store: connect, recovery, pull, put or forget"),
    }
}

fn same_vault(kept: &Kept, id: &str) -> Result<()> {
    if kept.id == id { Ok(()) } else { err("no-key", "The key on this Mac is another vault's: connect it again") }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_cipher_gives_the_published_answers() {
        // HKDF: RFC 5869, test case 1. AES-256-GCM: NIST's test case 14 (zero key, nonce and block).
        struct Len(usize);
        impl hkdf::KeyType for Len { fn len(&self) -> usize { self.0 } }
        let mut okm = [0; 42];
        let salt: Vec<u8> = (0..=12).collect();
        let info: Vec<u8> = (0xf0..=0xf9).collect();
        hkdf::Salt::new(hkdf::HKDF_SHA256, &salt).extract(&[0x0b; 22]).expand(&[&info], Len(42)).unwrap().fill(&mut okm).unwrap();
        assert_eq!(hex(&okm), "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865");
        let key = aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_256_GCM, &[0; 32]).unwrap());
        let mut block = vec![0; 16];
        key.seal_in_place_append_tag(nonce(), aead::Aad::empty(), &mut block).unwrap();
        assert_eq!(hex(&block), "cea7403d4d606b6e074ec5d3baf39d18d0d1c8a799996bf0265b98b5d48ab919");
    }

    #[test]
    fn a_bundle_opens_only_where_it_belongs() {
        let (key, other) = (Master::new().unwrap(), Master::new().unwrap());
        let text = "노트".as_bytes().to_vec();
        let object = seal(&key, "id", 2, FIRST, text.clone()).unwrap();
        assert_eq!(open(&key, "id", 2, FIRST, &object).unwrap(), text);
        assert!(!object.windows(3).any(|w| w == &text[..3]));
        assert_ne!(object, seal(&key, "id", 2, FIRST, text).unwrap(), "each has its own key");
        let damaged = |r: Result<Vec<u8>>| assert_eq!(r.unwrap_err().0, "damaged");
        damaged(open(&other, "id", 2, FIRST, &object));
        damaged(open(&key, "other", 2, FIRST, &object));
        damaged(open(&key, "id", 3, FIRST, &object));
        damaged(open(&key, "id", 2, &hash(b"x"), &object));
        for at in 0..object.len() {
            let mut bad = object.clone();
            bad[at] ^= 1;
            damaged(open(&key, "id", 2, FIRST, &bad));
            damaged(open(&key, "id", 2, FIRST, &object[..at]));
        }
    }

    #[test]
    fn recovery_keys_come_back_and_typos_dont() {
        for _ in 0..50 {
            let key = Master::new().unwrap();
            let text = key.recovery();
            assert_eq!(text.len(), 56 + 13);
            assert!(Master::from_recovery(&text).unwrap() == key);
            assert!(Master::from_recovery(&text.to_lowercase().replace('-', " ").replace('0', "o")).unwrap() == key);
            for at in (0..text.len()).filter(|a| text.as_bytes()[*a] != b'-') {
                let mut bad = text.clone().into_bytes();
                bad[at] = if bad[at] == b'7' { b'8' } else { b'7' };
                assert!(Master::from_recovery(std::str::from_utf8(&bad).unwrap()).is_err());
            }
            assert!(Master::from_recovery(&text[..text.len() - 1]).is_err());
        }
        assert!(Master::from_recovery("").is_err());
    }

    #[test]
    fn bucket_names_cant_reach_elsewhere() {
        assert!(bucket_name("my-vault_1.kr").is_ok());
        for bad in ["", "ab", "a/b/c", "UPPER", "a?b=c", "../../x", "-abc", "abc."] {
            assert!(bucket_name(bad).is_err(), "{bad}");
        }
    }

    /// Uses the real login keychain, for an item of its own that it takes away again.
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "writes to the keychain"]
    fn the_keychain_keeps_and_forgets() {
        let name = "herdr-test-not-a-bucket";
        let kept = Kept { account: "{}".into(), id: "id".into(), master: Master::new().unwrap() };
        kept.write(name).unwrap();
        kept.write(name).unwrap();
        let read = Kept::read(name).map(|k| k.master == kept.master && k.id == "id");
        Kept::forget(name).unwrap();
        assert_eq!(read, Ok(true));
        assert_eq!(Kept::read(name).err().map(|e| e.0), Some("no-key"));
        Kept::forget(name).unwrap();
    }

    /// `HERDR_STORE_BUCKET=<an empty bucket> HERDR_STORE_KEY_FILE=<json> cargo test real_bucket -- --ignored --nocapture`.
    /// It leaves `vault.json` and `b/000000001` behind, which the account can't delete.
    #[test]
    #[ignore = "needs an empty bucket on Google Cloud Storage"]
    fn a_real_bucket_does_as_the_made_up_one() {
        let (name, file) = (std::env::var("HERDR_STORE_BUCKET").unwrap(), std::env::var("HERDR_STORE_KEY_FILE").unwrap());
        let bucket = Bucket::sign_in(&name, &std::fs::read_to_string(file).unwrap()).unwrap();
        assert!(!bucket.has(HEAD).unwrap(), "the bucket is in use");
        let (id, key, fresh) = join(&bucket, || panic!("asked for a recovery key")).unwrap();
        assert!(fresh);
        let (again, _, fresh) = join(&bucket, || Ok(key.recovery())).unwrap();
        assert!(again == id && !fresh);
        assert_eq!(join(&bucket, || Ok(Master::new().unwrap().recovery())).err().map(|e| e.0), Some("bad-recovery"));
        let one = object_name(1);
        assert_eq!(bucket.get(&one).unwrap(), None);
        let object = seal(&key, &id, 1, FIRST, vec![7; 3 << 20]).unwrap();
        assert!(bucket.put(&one, object.clone()).unwrap());
        assert!(!bucket.put(&one, b"other".to_vec()).unwrap(), "a number is written once");
        let raw = bucket.http.post(format!("{}/upload/storage/v1/b/{name}/o?uploadType=media&ifGenerationMatch=0&name={HEAD}", bucket.base)).bearer_auth(&bucket.token).body("x").send().unwrap();
        println!("an object that is there: {}", raw.status());
        let raw = bucket.http.post(format!("{}/upload/storage/v1/b/{name}/o?uploadType=media&name={HEAD}", bucket.base)).bearer_auth(&bucket.token).body("x").send().unwrap();
        println!("replacing: {}", raw.status());
        assert_eq!(raw.status(), 403);
        assert_eq!(bucket.http.delete(bucket.object(&one)).bearer_auth(&bucket.token).send().unwrap().status(), 403);
        assert_eq!(open(&key, &id, 1, FIRST, &bucket.get(&one).unwrap().unwrap()).unwrap(), vec![7; 3 << 20]);
        assert_eq!(Bucket { name: "herdr-no-such-bucket-0000".into(), ..bucket }.may_add().unwrap_err().0, "no-bucket");
    }
}
