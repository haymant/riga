use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, AeadCore, KeyInit, OsRng},
};
use sha2::{Digest, Sha256};
use std::{fs, path::PathBuf};

use sqlx::Row;

#[derive(Clone)]
pub struct SecureStore {
    root: PathBuf,
    key: [u8; 32],
}

impl SecureStore {
    pub fn new(root: PathBuf, token: &str) -> Self {
        let mut key = [0_u8; 32];
        key.copy_from_slice(&Sha256::digest(token.as_bytes()));
        Self { root, key }
    }

    pub fn from_env() -> Option<Self> {
        let token = std::env::var("RIGA_TOKEN")
            .ok()
            .filter(|value| !value.is_empty())?;
        let root = std::env::var_os("RIGA_DATA_DIR")
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/share/riga"))
            })
            .unwrap_or_else(|| PathBuf::from(".riga-data"));
        Some(Self::new(root, &token))
    }

    pub fn load<T: serde::de::DeserializeOwned>(&self, name: &str) -> Result<Option<T>, String> {
        let path = self.root.join(format!("{name}.enc"));
        let bytes = match fs::read(path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.to_string()),
        };
        if bytes.len() < 12 {
            return Err("encrypted state is truncated".into());
        }
        let cipher = Aes256Gcm::new_from_slice(&self.key).map_err(|e| e.to_string())?;
        let plaintext = cipher
            .decrypt(Nonce::from_slice(&bytes[..12]), &bytes[12..])
            .map_err(|_| {
                "encrypted state cannot be decrypted with the configured secret; the encryption key may have changed".to_owned()
            })?;
        serde_json::from_slice(&plaintext)
            .map(Some)
            .map_err(|e| e.to_string())
    }

    pub fn save<T: serde::Serialize>(&self, name: &str, value: &T) -> Result<(), String> {
        fs::create_dir_all(&self.root).map_err(|e| e.to_string())?;
        let cipher = Aes256Gcm::new_from_slice(&self.key).map_err(|e| e.to_string())?;
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let ciphertext = cipher
            .encrypt(
                &nonce,
                serde_json::to_vec(value)
                    .map_err(|e| e.to_string())?
                    .as_ref(),
            )
            .map_err(|_| "unable to encrypt state".to_owned())?;
        let mut bytes = nonce.to_vec();
        bytes.extend(ciphertext);
        let temp = self.root.join(format!(".{name}.tmp"));
        let path = self.root.join(format!("{name}.enc"));
        fs::write(&temp, bytes).map_err(|e| e.to_string())?;
        fs::rename(temp, path).map_err(|e| e.to_string())
    }
}

/// RIGA uses its own database URL so workspace-wide `DATABASE_URL` values for
/// other services (for example the trade repository) cannot redirect its store.
pub fn configured_database_url() -> Option<String> {
    std::env::var("RIGA_DATABASE_URL")
        .ok()
        .filter(|value| !value.trim().is_empty())
}

fn persistence_backend_for(url: Option<&str>, token_configured: bool) -> &'static str {
    match url {
        Some(url) if url.starts_with("sqlite:") => "sqlite",
        Some(url) if url.starts_with("postgres:") || url.starts_with("postgresql:") => "postgres",
        Some(_) => "unsupported",
        None if token_configured => "encrypted-file",
        None => "json-file",
    }
}

pub fn database_backend() -> &'static str {
    let token_configured = std::env::var("RIGA_TOKEN")
        .ok()
        .is_some_and(|value| !value.trim().is_empty());
    persistence_backend_for(configured_database_url().as_deref(), token_configured)
}

pub(crate) fn data_root() -> PathBuf {
    std::env::var_os("RIGA_DATA_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/share/riga"))
        })
        .unwrap_or_else(|| PathBuf::from(".riga-data"))
}

fn write_private_file(path: &std::path::Path, contents: &[u8]) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)?;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
        std::io::Write::write_all(&mut file, contents)
    }
    #[cfg(not(unix))]
    {
        fs::write(path, contents)
    }
}

/// Loads application state from the configured RIGA database, encrypted file store, or a local
/// JSON file when no encryption token has been configured yet.
pub async fn load_json<T: serde::de::DeserializeOwned>(name: &str) -> Result<Option<T>, String> {
    if let Some(url) = configured_database_url() {
        return load_database(&url, name).await;
    }
    if let Some(store) = SecureStore::from_env() {
        return store.load(name);
    }
    let path = data_root().join(format!("{name}.json"));
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|error| error.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

/// Saves application state to the configured RIGA database, encrypted file store, or a local
/// JSON file when no encryption token has been configured yet.
pub async fn save_json<T: serde::Serialize>(name: &str, value: &T) -> Result<(), String> {
    if let Some(url) = configured_database_url() {
        return save_database(&url, name, value).await;
    }
    if let Some(store) = SecureStore::from_env() {
        return store.save(name, value);
    }
    let root = data_root();
    fs::create_dir_all(&root).map_err(|error| error.to_string())?;
    let temp = root.join(format!(".{name}.tmp"));
    let path = root.join(format!("{name}.json"));
    let bytes = serde_json::to_vec_pretty(value).map_err(|error| error.to_string())?;
    write_private_file(&temp, &bytes).map_err(|error| error.to_string())?;
    fs::rename(temp, path).map_err(|error| error.to_string())
}

type ProviderSessionMappings =
    std::collections::HashMap<String, std::collections::HashMap<String, String>>;

fn provider_session_mappings_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// Look up the provider-specific conversation ID associated with one RIGA
/// session and one provider registration fingerprint.
pub(crate) async fn provider_session_id(
    riga_session_id: &str,
    provider_registration_id: &str,
) -> Result<Option<String>, String> {
    let _guard = provider_session_mappings_lock().lock().await;
    let mappings = load_json::<ProviderSessionMappings>("provider_sessions")
        .await?
        .unwrap_or_default();
    Ok(mappings
        .get(riga_session_id)
        .and_then(|providers| providers.get(provider_registration_id))
        .cloned())
}

/// Persist the upstream session ID returned by a remote Responses provider.
pub(crate) async fn save_provider_session_id(
    riga_session_id: &str,
    provider_registration_id: &str,
    provider_session_id: &str,
) -> Result<(), String> {
    let _guard = provider_session_mappings_lock().lock().await;
    let mut mappings = load_json::<ProviderSessionMappings>("provider_sessions")
        .await?
        .unwrap_or_default();
    mappings
        .entry(riga_session_id.to_owned())
        .or_default()
        .insert(
            provider_registration_id.to_owned(),
            provider_session_id.to_owned(),
        );
    save_json("provider_sessions", &mappings).await
}

/// Remove all provider-specific conversation IDs when their RIGA session is
/// deleted. The provider-side conversations themselves are not deleted.
pub(crate) async fn remove_provider_session_mappings(riga_session_id: &str) -> Result<(), String> {
    let _guard = provider_session_mappings_lock().lock().await;
    let Some(mut mappings) = load_json::<ProviderSessionMappings>("provider_sessions").await?
    else {
        return Ok(());
    };
    if mappings.remove(riga_session_id).is_some() {
        save_json("provider_sessions", &mappings).await?;
    }
    Ok(())
}

async fn load_database<T: serde::de::DeserializeOwned>(
    url: &str,
    name: &str,
) -> Result<Option<T>, String> {
    match database_backend() {
        "sqlite" => {
            let pool = sqlx::SqlitePool::connect(url)
                .await
                .map_err(|error| error.to_string())?;
            sqlx::query("CREATE TABLE IF NOT EXISTS riga_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL)")
                .execute(&pool)
                .await
                .map_err(|error| error.to_string())?;
            let row = sqlx::query("SELECT value FROM riga_settings WHERE name = ?")
                .bind(name)
                .fetch_optional(&pool)
                .await
                .map_err(|error| error.to_string())?;
            row.map(|value| {
                value
                    .try_get::<String, _>("value")
                    .map_err(|error| error.to_string())
            })
            .transpose()?
            .map(|value| serde_json::from_str(&value).map_err(|error| error.to_string()))
            .transpose()
        }
        "postgres" => {
            let pool = sqlx::PgPool::connect(url)
                .await
                .map_err(|error| error.to_string())?;
            sqlx::query("CREATE TABLE IF NOT EXISTS riga_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL)")
                .execute(&pool)
                .await
                .map_err(|error| error.to_string())?;
            let row = sqlx::query("SELECT value FROM riga_settings WHERE name = $1")
                .bind(name)
                .fetch_optional(&pool)
                .await
                .map_err(|error| error.to_string())?;
            row.map(|value| {
                value
                    .try_get::<String, _>("value")
                    .map_err(|error| error.to_string())
            })
            .transpose()?
            .map(|value| serde_json::from_str(&value).map_err(|error| error.to_string()))
            .transpose()
        }
        _ => Err("unsupported database URL scheme; use sqlite:, postgres:, or postgresql:".into()),
    }
}

async fn save_database<T: serde::Serialize>(
    url: &str,
    name: &str,
    value: &T,
) -> Result<(), String> {
    let serialized = serde_json::to_string(value).map_err(|error| error.to_string())?;
    match database_backend() {
        "sqlite" => {
            let pool = sqlx::SqlitePool::connect(url)
                .await
                .map_err(|error| error.to_string())?;
            sqlx::query("CREATE TABLE IF NOT EXISTS riga_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL)")
                .execute(&pool)
                .await
                .map_err(|error| error.to_string())?;
            sqlx::query("INSERT INTO riga_settings (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value")
                .bind(name)
                .bind(serialized)
                .execute(&pool)
                .await
                .map_err(|error| error.to_string())?;
        }
        "postgres" => {
            let pool = sqlx::PgPool::connect(url)
                .await
                .map_err(|error| error.to_string())?;
            sqlx::query("CREATE TABLE IF NOT EXISTS riga_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL)")
                .execute(&pool)
                .await
                .map_err(|error| error.to_string())?;
            sqlx::query("INSERT INTO riga_settings (name, value) VALUES ($1, $2) ON CONFLICT(name) DO UPDATE SET value = EXCLUDED.value")
                .bind(name)
                .bind(serialized)
                .execute(&pool)
                .await
                .map_err(|error| error.to_string())?;
        }
        _ => {
            return Err(
                "unsupported database URL scheme; use sqlite:, postgres:, or postgresql:".into(),
            );
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{SecureStore, persistence_backend_for, write_private_file};
    use tempfile::tempdir;

    #[test]
    fn backend_selection_uses_the_riga_database_url_shape() {
        assert_eq!(
            persistence_backend_for(Some("sqlite:///tmp/riga.sqlite?mode=rwc"), false),
            "sqlite"
        );
        assert_eq!(
            persistence_backend_for(Some("postgresql://localhost/riga"), false),
            "postgres"
        );
        assert_eq!(persistence_backend_for(None, true), "encrypted-file");
        assert_eq!(persistence_backend_for(None, false), "json-file");
        assert_eq!(
            persistence_backend_for(Some("mysql://localhost/riga"), false),
            "unsupported"
        );
    }

    #[cfg(unix)]
    #[test]
    fn plaintext_state_files_are_owner_only() {
        use std::os::unix::fs::PermissionsExt;

        let directory = tempdir().unwrap();
        let path = directory.path().join("state.json");
        write_private_file(&path, b"{}").unwrap();
        assert_eq!(
            std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    #[test]
    fn encrypted_round_trip_does_not_store_plaintext() {
        let directory = tempdir().unwrap();
        let store = SecureStore::new(directory.path().to_owned(), "test-token");
        store
            .save("test", &serde_json::json!({"secret":"value"}))
            .unwrap();
        let bytes = std::fs::read(directory.path().join("test.enc")).unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains("value"));
        assert_eq!(
            store.load::<serde_json::Value>("test").unwrap().unwrap()["secret"],
            "value"
        );
    }

    #[test]
    fn provider_session_mapping_round_trips_encrypted_by_riga_session_and_registration() {
        let directory = tempdir().unwrap();
        let store = SecureStore::new(directory.path().to_owned(), "test-token");
        let mappings = std::collections::HashMap::from([(
            "riga-session-1".to_owned(),
            std::collections::HashMap::from([(
                "provider_fingerprint".to_owned(),
                "opencode-session-9".to_owned(),
            )]),
        )]);
        store.save("provider_sessions", &mappings).unwrap();

        let bytes = std::fs::read(directory.path().join("provider_sessions.enc")).unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains("opencode-session-9"));
        let restored = store
            .load::<super::ProviderSessionMappings>("provider_sessions")
            .unwrap()
            .unwrap();
        assert_eq!(
            restored["riga-session-1"]["provider_fingerprint"],
            "opencode-session-9"
        );
    }
}
