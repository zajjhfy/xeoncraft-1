use protocol::native::{NativeError, ServerProfile};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Write},
    path::Path,
};

const CREDENTIAL_SERVICE: &str = "app.xeoncraft.desktop";

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SavedProfile {
    pub server: ServerProfile,
    pub restore_session: bool,
}

pub fn load(path: &Path) -> Result<Option<SavedProfile>, NativeError> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(NativeError::LocalSettings),
    };
    let saved: SavedProfile =
        serde_json::from_slice(&bytes).map_err(|_| NativeError::LocalSettings)?;
    let canonical = crate::probe::canonical_origin(&saved.server.origin)
        .map_err(|_| NativeError::LocalSettings)?;
    if canonical != saved.server.origin || saved.server.server_id.is_nil() {
        return Err(NativeError::LocalSettings);
    }
    Ok(Some(saved))
}

pub fn save(path: &Path, profile: &SavedProfile) -> Result<(), NativeError> {
    save_json(path, profile)
}

pub(crate) fn save_json(path: &Path, value: &impl Serialize) -> Result<(), NativeError> {
    let write = || -> io::Result<()> {
        let parent = path
            .parent()
            .ok_or_else(|| io::Error::other("missing settings directory"))?;
        fs::create_dir_all(parent)?;
        let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
        serde_json::to_writer(temporary.as_file_mut(), value)?;
        temporary.write_all(b"\n")?;
        temporary.as_file().sync_all()?;
        temporary.persist(path).map_err(|error| error.error)?;
        Ok(())
    };
    write().map_err(|_| NativeError::LocalSettings)
}

fn credential(profile: &ServerProfile) -> Result<keyring::Entry, keyring::Error> {
    keyring::Entry::new(
        CREDENTIAL_SERVICE,
        &format!("{} {}", profile.origin, profile.server_id),
    )
}

pub fn session(profile: &ServerProfile) -> Result<Option<String>, NativeError> {
    match credential(profile).and_then(|entry| entry.get_password()) {
        Ok(token) => Ok(Some(token)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err(NativeError::CredentialStore),
    }
}

pub fn remember(profile: &ServerProfile, token: &str) -> Result<(), NativeError> {
    if token.len() != 43
        || !token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(NativeError::InvalidResponse);
    }
    credential(profile)
        .and_then(|entry| entry.set_password(token))
        .map_err(|_| NativeError::CredentialStore)
}

pub fn forget(profile: &ServerProfile) -> Result<(), NativeError> {
    match credential(profile).and_then(|entry| entry.delete_credential()) {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err(NativeError::CredentialStore),
    }
}
