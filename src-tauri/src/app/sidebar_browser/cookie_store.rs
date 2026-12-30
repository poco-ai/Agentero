//! Host-only browser credentials. Neither records nor ciphertext are IPC types.
use super::cookie_file::{ImportedCookie, MAX_COOKIE_ROWS, MAX_FILE_BYTES};
use crypto_box::{
    aead::{Aead, AeadCore, OsRng},
    SalsaBox, SecretKey,
};
use futures_util::future::BoxFuture;
use reqwest::header::HeaderValue;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{Read, Write},
    path::PathBuf,
    sync::Arc,
};
use tauri::{Manager, WebviewWindow};

const SERVICE: &str = "app.agentero.preview-cookies";
const ACCOUNT: &str = "snapshot-key-v1";
const HEADER: &[u8] = b"AGCOOKIE\x01";
const CORRUPT: &str =
    "Browser cookie snapshot is damaged or its key has changed; it was not overwritten";
const KEY_ERROR: &str = "Cannot access the browser cookie key in the system credential store";
const WRITE_ERROR: &str = "Could not persist encrypted browser cookies";
const REVIEW_CLEARANCE: &str = "openreview.clearanceToken";

// All native reads/mutations, hydration, persistence and reset use this lock.
// It is only acquired by async Host tasks, never by the native UI thread.
pub(super) static STATE: tokio::sync::Mutex<Option<Store>> = tokio::sync::Mutex::const_new(None);

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Record {
    name: String,
    value: String,
    domain: String,
    path: String,
    host_only: bool,
    secure: bool,
    http_only: bool,
    expires: Option<i64>,
    same_site: Option<String>,
}

impl From<ImportedCookie> for Record {
    fn from(cookie: ImportedCookie) -> Self {
        Self {
            name: cookie.name,
            value: cookie.value,
            domain: cookie.domain,
            path: cookie.path,
            host_only: cookie.host_only,
            secure: cookie.secure,
            http_only: cookie.http_only,
            expires: cookie.expires,
            same_site: cookie.same_site.map(|site| site.to_string()),
        }
    }
}

impl Record {
    fn cookie(&self) -> Result<ImportedCookie, String> {
        let same_site = match self.same_site.as_deref() {
            None => None,
            Some("None") => Some(wry::cookie::SameSite::None),
            Some("Lax") => Some(wry::cookie::SameSite::Lax),
            Some("Strict") => Some(wry::cookie::SameSite::Strict),
            _ => return Err(CORRUPT.into()),
        };
        if super::cookie_file::normalize_domain(&self.domain).as_ref() != Ok(&self.domain) {
            return Err(CORRUPT.into());
        }
        Ok(ImportedCookie {
            name: self.name.clone(),
            value: self.value.clone(),
            domain: self.domain.clone(),
            path: self.path.clone(),
            host_only: self.host_only,
            secure: self.secure,
            http_only: self.http_only,
            expires: self.expires,
            same_site,
        })
    }
}

#[derive(Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Snapshot {
    cookies: Vec<Record>,
    imported_domains: BTreeSet<String>,
}

impl Snapshot {
    // The only browser credential shared with the reader is the site's
    // short-lived verification for https://api2.openreview.net/notes.
    fn openreview_clearance(&self) -> Option<&str> {
        let now = chrono::Utc::now().timestamp();
        self.cookies.iter().find_map(|cookie| {
            (cookie.name == REVIEW_CLEARANCE
                && cookie.secure
                && (cookie.domain == "api2.openreview.net"
                    || (cookie.domain == "openreview.net" && !cookie.host_only))
                && matches!(cookie.path.as_str(), "/" | "/notes")
                && cookie.expires.is_none_or(|expiry| expiry > now)
                && !cookie.value.is_empty()
                && cookie
                    .value
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'='))
                && agentero_core::features::paper::import::openreview::jwt_expiry(&cookie.value)
                    .is_none_or(|expiry| expiry > now))
            .then_some(cookie.value.as_str())
        })
    }
}

pub(crate) fn openreview_verification() -> BoxFuture<'static, Option<HeaderValue>> {
    Box::pin(async {
        let state = STATE.lock().await;
        let store = state.as_ref()?;
        if store.hydrated.is_none() || store.dirty || store.background_error.is_some() {
            return None;
        }
        let value = store.snapshot.openreview_clearance()?;
        let mut header = HeaderValue::from_str(&format!("{REVIEW_CLEARANCE}={value}")).ok()?;
        header.set_sensitive(true);
        Some(header)
    })
}

#[derive(Default)]
pub(super) struct SessionChanges {
    pub openreview_verification: bool,
}

struct Disk {
    path: PathBuf,
    // The credential store is only touched once there is a snapshot to protect
    // or new cookies to persist; listing an empty store must not ask for access.
    cipher: Option<SalsaBox>,
}

pub(super) struct Store {
    disk: Arc<Disk>,
    snapshot: Snapshot,
    dirty: bool,
    pub hydrated: Option<String>,
    // Surface background failures on the next Host command instead of logging credentials
    // or silently claiming that a page's rotated cookies have been saved.
    pub background_error: Option<String>,
}

fn decrypt(cipher: &SalsaBox, bytes: &[u8]) -> Result<Snapshot, String> {
    let bytes = bytes.strip_prefix(HEADER).ok_or(CORRUPT)?;
    if bytes.len() < 24 + 16 {
        return Err(CORRUPT.into());
    }
    let plaintext = cipher
        .decrypt(bytes[..24].into(), &bytes[24..])
        .map_err(|_| CORRUPT)?;
    let snapshot: Snapshot = serde_json::from_slice(&plaintext).map_err(|_| CORRUPT)?;
    if snapshot.cookies.len() > MAX_COOKIE_ROWS {
        return Err(CORRUPT.into());
    }
    for cookie in &snapshot.cookies {
        cookie.cookie()?;
    }
    for domain in &snapshot.imported_domains {
        if super::cookie_file::normalize_domain(domain).as_ref() != Ok(domain) {
            return Err(CORRUPT.into());
        }
    }
    Ok(snapshot)
}

impl Store {
    pub fn has_openreview_verification(&self) -> bool {
        self.snapshot.openreview_clearance().is_some()
    }

    pub async fn load(window: &WebviewWindow) -> Result<Self, String> {
        let path = window
            .path()
            .app_data_dir()
            .map_err(|_| "Browser cookie directory is unavailable")?
            .join("preview-cookies.bin");
        tauri::async_runtime::spawn_blocking(move || {
            let bytes = match std::fs::File::open(&path) {
                Ok(file) => {
                    let mut bytes = Vec::new();
                    file.take((MAX_FILE_BYTES + 1) as u64)
                        .read_to_end(&mut bytes)
                        .map_err(|_| "Cannot read encrypted browser cookies")?;
                    if bytes.len() > MAX_FILE_BYTES {
                        return Err(CORRUPT.into());
                    }
                    Some(bytes)
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(_) => return Err("Cannot read encrypted browser cookies".into()),
            };
            let (cipher, snapshot) = match bytes {
                Some(bytes) => {
                    let entry = keyring::Entry::new(SERVICE, ACCOUNT).map_err(|_| KEY_ERROR)?;
                    let key = match entry.get_password() {
                        Ok(key) => {
                            let bytes: [u8; 32] = hex::decode(key)
                                .map_err(|_| KEY_ERROR)?
                                .try_into()
                                .map_err(|_| KEY_ERROR)?;
                            SecretKey::from(bytes)
                        }
                        Err(keyring::Error::NoEntry) => return Err(
                            "Browser cookie key is missing; the encrypted snapshot was not overwritten"
                                .into(),
                        ),
                        Err(_) => return Err(KEY_ERROR.into()),
                    };
                    let cipher = SalsaBox::new(&key.public_key(), &key);
                    let snapshot = decrypt(&cipher, &bytes)?;
                    (Some(cipher), snapshot)
                }
                None => (None, Snapshot::default()),
            };
            Ok(Self {
                disk: Arc::new(Disk {
                    path,
                    cipher,
                }),
                snapshot,
                dirty: false,
                hydrated: None,
                background_error: None,
            })
        })
        .await
        .map_err(|_| KEY_ERROR.to_owned())?
    }

    pub fn cookies(&self) -> Result<Vec<ImportedCookie>, String> {
        let now = chrono::Utc::now().timestamp();
        self.snapshot
            .cookies
            .iter()
            .filter(|cookie| cookie.expires.is_none_or(|expiry| expiry > now))
            .map(Record::cookie)
            .collect()
    }

    pub fn sites(&self) -> Vec<(String, usize)> {
        let mut counts = BTreeMap::new();
        for cookie in &self.snapshot.cookies {
            if self.snapshot.imported_domains.contains(&cookie.domain)
                && cookie
                    .expires
                    .is_none_or(|expiry| expiry > chrono::Utc::now().timestamp())
            {
                *counts.entry(cookie.domain.clone()).or_default() += 1;
            }
        }
        counts.into_iter().collect()
    }

    pub fn require_persistence(&mut self) {
        self.dirty = true;
    }

    pub fn record_imports(&mut self, domains: BTreeSet<String>) {
        for domain in domains {
            self.dirty |= self.snapshot.imported_domains.insert(domain);
        }
    }

    pub async fn save(
        &mut self,
        cookies: Vec<ImportedCookie>,
        imported: BTreeSet<String>,
        clear: bool,
    ) -> Result<SessionChanges, String> {
        self.record_imports(imported);
        let now = chrono::Utc::now().timestamp();
        let mut next = Snapshot {
            cookies: cookies
                .into_iter()
                .filter(|cookie| cookie.expires.is_none_or(|expiry| expiry > now))
                .map(Record::from)
                .collect(),
            imported_domains: if clear {
                BTreeSet::new()
            } else {
                self.snapshot.imported_domains.clone()
            },
        };
        // Enumeration order is platform-dependent; do not rewrite an unchanged snapshot on every Read.
        next.cookies.sort_by(|a, b| {
            (&a.domain, &a.path, &a.name, a.host_only).cmp(&(
                &b.domain,
                &b.path,
                &b.name,
                b.host_only,
            ))
        });
        if next.cookies.len() > MAX_COOKIE_ROWS {
            return Err("Browser cookie snapshot exceeds 20000 entries".into());
        }
        let empty = next.cookies.is_empty() && next.imported_domains.is_empty();
        if !self.dirty && next == self.snapshot && (self.disk.path.exists() || empty) {
            return Ok(SessionChanges::default());
        }
        let plaintext = serde_json::to_vec(&next).map_err(|_| WRITE_ERROR)?;
        if plaintext.len() + HEADER.len() + 24 + 16 > MAX_FILE_BYTES {
            return Err("Browser cookie snapshot exceeds 16 MiB".into());
        }
        if self.disk.cipher.is_none() {
            // First real save: create the snapshot key only now, so browsing,
            // importing or opening settings without cookies never touches it.
            let key = tauri::async_runtime::spawn_blocking(|| {
                let entry = keyring::Entry::new(SERVICE, ACCOUNT).map_err(|_| KEY_ERROR)?;
                let key = SecretKey::generate(&mut OsRng);
                entry
                    .set_password(&hex::encode(key.to_bytes()))
                    .map_err(|_| KEY_ERROR)?;
                Ok::<_, String>(key)
            })
            .await
            .map_err(|_| KEY_ERROR.to_owned())??;
            self.disk = Arc::new(Disk {
                path: self.disk.path.clone(),
                cipher: Some(SalsaBox::new(&key.public_key(), &key)),
            });
        }
        let disk = self.disk.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let cipher = disk.cipher.as_ref().ok_or_else(|| KEY_ERROR.to_owned())?;
            // Detect an externally damaged/replaced snapshot before overwriting it.
            match std::fs::File::open(&disk.path) {
                Ok(file) => {
                    let mut bytes = Vec::new();
                    file.take((MAX_FILE_BYTES + 1) as u64)
                        .read_to_end(&mut bytes)
                        .map_err(|_| CORRUPT)?;
                    if bytes.len() > MAX_FILE_BYTES {
                        return Err(CORRUPT.into());
                    }
                    decrypt(cipher, &bytes)?;
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err(CORRUPT.into()),
            }
            let nonce = SalsaBox::generate_nonce(&mut OsRng);
            let ciphertext = cipher
                .encrypt(&nonce, plaintext.as_slice())
                .map_err(|_| WRITE_ERROR)?;
            let parent = disk.path.parent().ok_or(WRITE_ERROR)?;
            std::fs::create_dir_all(parent).map_err(|_| WRITE_ERROR)?;
            let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(|_| WRITE_ERROR)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                temp.as_file()
                    .set_permissions(std::fs::Permissions::from_mode(0o600))
                    .map_err(|_| WRITE_ERROR)?;
            }
            temp.write_all(HEADER)
                .and_then(|_| temp.write_all(&nonce))
                .and_then(|_| temp.write_all(&ciphertext))
                .and_then(|_| temp.as_file().sync_all())
                .map_err(|_| WRITE_ERROR)?;
            temp.persist(&disk.path).map_err(|_| WRITE_ERROR)?;
            #[cfg(unix)]
            std::fs::File::open(parent)
                .and_then(|dir| dir.sync_all())
                .map_err(|_| WRITE_ERROR)?;
            Ok::<_, String>(())
        })
        .await
        .map_err(|_| WRITE_ERROR.to_owned())??;
        let changes = SessionChanges {
            openreview_verification: next
                .openreview_clearance()
                .is_some_and(|value| self.snapshot.openreview_clearance() != Some(value)),
        };
        self.snapshot = next;
        self.dirty = false;
        Ok(changes)
    }
}

#[cfg(test)]
pub(super) fn test_encrypted_roundtrip() {
    let secret = SecretKey::generate(&mut OsRng);
    let cipher = SalsaBox::new(&secret.public_key(), &secret);
    let cookies = super::cookie_file::parse(r#"[{"name":"session","value":"secret-demo","domain":".example.org","path":"/","httpOnly":true,"secure":true,"sameSite":"none"}]"#, 0).unwrap().cookies;
    let snapshot = Snapshot {
        cookies: cookies.into_iter().map(Record::from).collect(),
        imported_domains: BTreeSet::from(["example.org".into()]),
    };
    let nonce = SalsaBox::generate_nonce(&mut OsRng);
    let mut bytes = HEADER.to_vec();
    bytes.extend_from_slice(&nonce);
    bytes.extend_from_slice(
        &cipher
            .encrypt(&nonce, serde_json::to_vec(&snapshot).unwrap().as_slice())
            .unwrap(),
    );
    assert!(!bytes.windows(11).any(|bytes| bytes == b"secret-demo"));
    let restored = decrypt(&cipher, &bytes).unwrap();
    assert!(restored == snapshot);
    let cookie = restored.cookies[0].cookie().unwrap();
    assert!(!cookie.host_only && cookie.http_only && cookie.secure);
    assert!(cookie.expires.is_none());
    assert_eq!(cookie.same_site, Some(wry::cookie::SameSite::None));
    *bytes.last_mut().unwrap() ^= 1;
    assert!(decrypt(&cipher, &bytes).is_err());
    let other = SecretKey::generate(&mut OsRng);
    assert!(decrypt(&SalsaBox::new(&other.public_key(), &other), &bytes).is_err());

    let mut store = Store {
        disk: Arc::new(Disk {
            path: PathBuf::new(),
            cipher: Some(cipher),
        }),
        snapshot: restored,
        dirty: false,
        hydrated: None,
        background_error: None,
    };
    let mut child = store.snapshot.cookies[0].clone();
    child.domain = "child.example.org".into();
    store.snapshot.cookies.push(child);
    assert_eq!(store.sites(), vec![("example.org".into(), 1)]);
    store.record_imports(BTreeSet::from(["child.example.org".into()]));
    assert_eq!(
        store.sites(),
        vec![("child.example.org".into(), 1), ("example.org".into(), 1)]
    );
    store.snapshot.cookies[0].expires = Some(1);
    assert_eq!(store.sites(), vec![("child.example.org".into(), 1)]);
    assert_eq!(store.cookies().unwrap().len(), 1);
    store.snapshot.cookies.clear();
    assert!(store.sites().is_empty());
}
