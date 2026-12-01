use crate::error::{NativeError, Result};

const SERVICE: &str = "alice-desktop";

/// Where refresh credentials live. Only the Rust core can reach it; the WebView never can.
pub trait CredentialStore: Send + Sync {
    fn name(&self) -> &'static str;
    fn get(&self, account: &str) -> Result<Option<String>>;
    fn set(&self, account: &str, secret: &str) -> Result<()>;
    fn delete(&self, account: &str) -> Result<()>;
}

/// macOS Keychain, Windows Credential Manager or Linux Secret Service.
pub struct OsKeyring;

impl CredentialStore for OsKeyring {
    fn name(&self) -> &'static str {
        "operating-system keyring"
    }
    fn get(&self, account: &str) -> Result<Option<String>> {
        let entry = keyring::Entry::new(SERVICE, account).map_err(storage)?;
        match entry.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(storage(e)),
        }
    }
    fn set(&self, account: &str, secret: &str) -> Result<()> {
        keyring::Entry::new(SERVICE, account).and_then(|e| e.set_password(secret)).map_err(storage)
    }
    fn delete(&self, account: &str) -> Result<()> {
        match keyring::Entry::new(SERVICE, account).and_then(|e| e.delete_credential()) {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(storage(e)),
        }
    }
}

fn storage(_: keyring::Error) -> NativeError {
    // ไม่ใส่รายละเอียดของ error จาก keyring เพื่อไม่ให้มีข้อมูลลับหลุดใน UI/log
    storage_unavailable()
}

fn storage_unavailable() -> NativeError {
    NativeError::new("STORAGE_ERROR", "The operating-system credential store is unavailable")
}

/// macOS Keychain through the system `security` tool, as the Local workspaces and the CLI do.
///
/// Items written by the app itself are bound to its code directory hash: the app is self-signed and
/// has no Team ID, so macOS records `cdhash:` as the item's partition and asks for Keychain access
/// again after every update. Items written by `/usr/bin/security` carry the stable `apple-tool:`
/// partition instead. The secret travels on stdin/stdout, never in argv.
#[cfg(target_os = "macos")]
pub struct MacKeychain {
    pub service: String,
    /// Items from earlier versions, written through the `keyring` crate. Read once, then moved.
    pub legacy_service: Option<String>,
}

#[cfg(target_os = "macos")]
impl MacKeychain {
    pub fn new() -> Self {
        MacKeychain { service: MAC_SERVICE.to_string(), legacy_service: Some(SERVICE.to_string()) }
    }

    fn security(args: &[&str], input: Option<&str>) -> Result<std::process::Output> {
        use std::io::Write;
        use std::process::{Command, Stdio};
        let mut child = Command::new("/usr/bin/security")
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|_| storage_unavailable())?;
        let mut stdin = child.stdin.take().expect("piped stdin");
        if let Some(text) = input {
            stdin.write_all(text.as_bytes()).map_err(|_| storage_unavailable())?;
        }
        drop(stdin);
        child.wait_with_output().map_err(|_| storage_unavailable())
    }

    fn find(&self, account: &str) -> Result<Option<String>> {
        let out = Self::security(&["find-generic-password", "-a", account, "-s", &self.service, "-w"], None)?;
        // 44 = errSecItemNotFound
        if out.status.code() == Some(44) {
            return Ok(None);
        }
        if !out.status.success() {
            return Err(storage_unavailable());
        }
        let text = String::from_utf8(out.stdout).map_err(|_| storage_unavailable())?;
        let secret = text.strip_suffix('\n').unwrap_or(&text);
        Ok((!secret.is_empty()).then(|| secret.to_string()))
    }

    /// Moves an item written by an earlier version into this store. Reading it may ask for Keychain
    /// access one last time; afterwards the old item is removed.
    fn migrate(&self, account: &str) -> Result<Option<String>> {
        let Some(legacy) = &self.legacy_service else { return Ok(None) };
        let Ok(entry) = keyring::Entry::new(legacy, account) else { return Ok(None) };
        let secret = match entry.get_password() {
            Ok(secret) => secret,
            Err(_) => return Ok(None),
        };
        self.set(account, &secret)?;
        let _ = entry.delete_credential();
        Ok(Some(secret))
    }
}

#[cfg(target_os = "macos")]
impl CredentialStore for MacKeychain {
    fn name(&self) -> &'static str {
        "macOS Keychain"
    }
    fn get(&self, account: &str) -> Result<Option<String>> {
        match self.find(account)? {
            Some(secret) => Ok(Some(secret)),
            None => self.migrate(account),
        }
    }
    fn set(&self, account: &str, secret: &str) -> Result<()> {
        if secret.contains('\n') {
            return Err(NativeError::invalid("The credential cannot contain a line break"));
        }
        let label = format!("Alice Desktop ({account})");
        // -w ตัวสุดท้ายไม่มีค่า: security อ่านรหัสจาก stdin สองครั้ง (ใส่และยืนยัน) จึงไม่โผล่ใน argv
        let input = format!("{secret}\n{secret}\n");
        let out = Self::security(&["add-generic-password", "-a", account, "-s", &self.service, "-l", &label, "-U", "-w"], Some(&input))?;
        if out.status.success() { Ok(()) } else { Err(storage_unavailable()) }
    }
    fn delete(&self, account: &str) -> Result<()> {
        let out = Self::security(&["delete-generic-password", "-a", account, "-s", &self.service], None)?;
        if !out.status.success() && out.status.code() != Some(44) {
            return Err(storage_unavailable());
        }
        if let Some(legacy) = &self.legacy_service {
            if let Ok(entry) = keyring::Entry::new(legacy, account) {
                let _ = entry.delete_credential();
            }
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
const MAC_SERVICE: &str = "alice-desktop-keychain";

/// Plain JSON file for automated tests. Compiled only with the `test-credential-store` feature.
#[cfg(any(test, feature = "test-credential-store"))]
pub struct FileStore {
    pub path: std::path::PathBuf,
}

#[cfg(any(test, feature = "test-credential-store"))]
impl FileStore {
    fn read(&self) -> std::collections::BTreeMap<String, String> {
        std::fs::read_to_string(&self.path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
    }
    fn write(&self, data: &std::collections::BTreeMap<String, String>) -> Result<()> {
        std::fs::write(&self.path, serde_json::to_string(data).unwrap()).map_err(|_| NativeError::new("STORAGE_ERROR", "test store write failed"))
    }
}

#[cfg(any(test, feature = "test-credential-store"))]
impl CredentialStore for FileStore {
    fn name(&self) -> &'static str {
        "plaintext test store"
    }
    fn get(&self, account: &str) -> Result<Option<String>> {
        Ok(self.read().get(account).cloned())
    }
    fn set(&self, account: &str, secret: &str) -> Result<()> {
        let mut d = self.read();
        d.insert(account.to_string(), secret.to_string());
        self.write(&d)
    }
    fn delete(&self, account: &str) -> Result<()> {
        let mut d = self.read();
        d.remove(account);
        self.write(&d)
    }
}

/// Production builds always use the OS keyring. Test builds may select a file via
/// `ALICE_DESKTOP_CREDENTIAL_STORE=file:/path.json`.
pub fn select_store() -> Box<dyn CredentialStore> {
    #[cfg(feature = "test-credential-store")]
    if let Ok(choice) = std::env::var("ALICE_DESKTOP_CREDENTIAL_STORE") {
        if let Some(path) = choice.strip_prefix("file:") {
            return Box::new(FileStore { path: path.into() });
        }
    }
    #[cfg(target_os = "macos")]
    return Box::new(MacKeychain::new());
    #[cfg(not(target_os = "macos"))]
    Box::new(OsKeyring)
}

pub fn account(profile: &str, server: &str) -> String {
    format!("{profile}@{server}")
}

/// แตะ login keychain จริง จึงไม่รันใน `cargo test` ปกติ:
/// `cargo test --manifest-path src-tauri/Cargo.toml --lib credentials -- --ignored`
#[cfg(all(test, target_os = "macos"))]
mod mac_keychain_tests {
    use super::*;

    fn stores(tag: &str) -> MacKeychain {
        let pid = std::process::id();
        MacKeychain { service: format!("alice-desktop-test-{tag}-{pid}"), legacy_service: Some(format!("alice-desktop-test-legacy-{tag}-{pid}")) }
    }

    #[test]
    #[ignore = "uses the real login keychain"]
    fn stores_reads_and_deletes_through_security() {
        let store = stores("roundtrip");
        let account = "Test-work@http://127.0.0.1:1";
        assert_eq!(store.get(account).unwrap(), None);
        store.set(account, "first-synthetic-secret").unwrap();
        store.set(account, "second-synthetic-secret").unwrap();
        assert_eq!(store.get(account).unwrap().as_deref(), Some("second-synthetic-secret"));
        store.delete(account).unwrap();
        assert_eq!(store.get(account).unwrap(), None);
        store.delete(account).unwrap();
        assert!(store.set(account, "two\nlines").is_err());
    }

    #[test]
    #[ignore = "uses the real login keychain"]
    fn moves_an_item_written_by_an_earlier_version() {
        let store = stores("migrate");
        let account = "Test-work@http://127.0.0.1:2";
        let legacy = keyring::Entry::new(store.legacy_service.as_deref().unwrap(), account).unwrap();
        legacy.set_password("legacy-synthetic-secret").unwrap();
        assert_eq!(store.get(account).unwrap().as_deref(), Some("legacy-synthetic-secret"));
        assert!(matches!(legacy.get_password(), Err(keyring::Error::NoEntry)));
        assert_eq!(store.find(account).unwrap().as_deref(), Some("legacy-synthetic-secret"));
        store.delete(account).unwrap();
    }
}
