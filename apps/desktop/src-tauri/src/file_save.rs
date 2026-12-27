use crate::profile;
use protocol::{messages::MAX_MESSAGE_IMAGE_BYTES, native::NativeError};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};
use tauri::{
    Manager, Window,
    ipc::{InvokeBody, Request},
};
use tauri_plugin_dialog::{DialogExt, FileDialogBuilder};

const MAX_THEME_JSON_BYTES: usize = 64 * 1024;

#[tauri::command]
pub(crate) async fn save_chat_image(
    window: Window,
    request: Request<'_>,
) -> Result<bool, NativeError> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err(NativeError::LocalSettings);
    };
    if bytes.is_empty() || bytes.len() > MAX_MESSAGE_IMAGE_BYTES {
        return Err(NativeError::LocalSettings);
    }
    let id = request
        .headers()
        .get("x-image-id")
        .and_then(|value| value.to_str().ok())
        .filter(|id| {
            !id.is_empty()
                && id.len() <= 64
                && id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
        .ok_or(NativeError::LocalSettings)?;
    let extension = match request
        .headers()
        .get("x-image-type")
        .and_then(|value| value.to_str().ok())
    {
        Some("image/png") => "png",
        Some("image/jpeg") => "jpg",
        Some("image/gif") => "gif",
        Some("image/webp") => "webp",
        _ => return Err(NativeError::LocalSettings),
    };
    let dialog = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Сохранить изображение")
        .set_file_name(format!("xeoncraft-{id}.{extension}"))
        .add_filter("Изображение", &[extension]);
    save_file(
        &window,
        dialog,
        "image-download-directory.json",
        bytes.clone(),
    )
    .await
}

#[tauri::command]
pub(crate) async fn save_theme_json(
    window: Window,
    request: Request<'_>,
) -> Result<bool, NativeError> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err(NativeError::LocalSettings);
    };
    if bytes.len() > MAX_THEME_JSON_BYTES
        || !serde_json::from_slice::<serde_json::Value>(bytes).is_ok_and(|json| json.is_object())
    {
        return Err(NativeError::LocalSettings);
    }
    let dialog = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Сохранить тему Xeoncraft")
        .set_file_name("xeoncraft-theme.json")
        .add_filter("Тема JSON", &["json"]);
    save_file(
        &window,
        dialog,
        "theme-export-directory.json",
        bytes.clone(),
    )
    .await
}

async fn save_file(
    window: &Window,
    mut dialog: FileDialogBuilder<tauri::Wry>,
    preference_name: &str,
    bytes: Vec<u8>,
) -> Result<bool, NativeError> {
    let preference = window
        .path()
        .app_config_dir()
        .map_err(|_| NativeError::LocalSettings)?
        .join(preference_name);
    if let Some(directory) = initial_directory(&preference, window.path().download_dir().ok()) {
        dialog = dialog.set_directory(directory);
    }
    let (selected, result) = tokio::sync::oneshot::channel();
    dialog.save_file(move |path| {
        let _ = selected.send(path);
    });
    let Some(destination) = result.await.map_err(|_| NativeError::Window)? else {
        return Ok(false);
    };
    let destination = destination
        .into_path()
        .map_err(|_| NativeError::LocalSettings)?;

    tauri::async_runtime::spawn_blocking(move || write_file(&destination, &preference, &bytes))
        .await
        .map_err(|_| NativeError::LocalSettings)??;
    Ok(true)
}

fn initial_directory(preference: &Path, fallback: Option<PathBuf>) -> Option<PathBuf> {
    let accessible = |path: &PathBuf| path.is_absolute() && fs::read_dir(path).is_ok();
    fs::read(preference)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<PathBuf>(&bytes).ok())
        .filter(accessible)
        .or_else(|| fallback.filter(accessible))
}

fn write_file(destination: &Path, preference: &Path, bytes: &[u8]) -> Result<(), NativeError> {
    let folder = destination.parent().ok_or(NativeError::LocalSettings)?;
    let mut temporary =
        tempfile::NamedTempFile::new_in(folder).map_err(|_| NativeError::LocalSettings)?;
    temporary
        .write_all(bytes)
        .map_err(|_| NativeError::LocalSettings)?;
    temporary
        .as_file()
        .sync_all()
        .map_err(|_| NativeError::LocalSettings)?;
    temporary
        .persist(destination)
        .map_err(|_| NativeError::LocalSettings)?;
    if profile::save_json(preference, &folder).is_err() {
        eprintln!("Не удалось запомнить папку сохранения файла.");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remembers_only_the_folder_of_a_successful_save() {
        let temporary = tempfile::tempdir().unwrap();
        let preference = temporary.path().join("preference.json");
        let destination = temporary.path().join("image.png");
        write_file(&destination, &preference, b"image bytes").unwrap();
        assert_eq!(fs::read(destination).unwrap(), b"image bytes");
        let saved = fs::read(&preference).unwrap();
        assert_eq!(
            serde_json::from_slice::<PathBuf>(&saved).unwrap(),
            temporary.path()
        );
        assert!(
            write_file(
                &temporary.path().join("missing/image.png"),
                &preference,
                b"other"
            )
            .is_err()
        );
        assert_eq!(fs::read(preference).unwrap(), saved);
    }

    #[test]
    fn reopens_the_saved_folder_or_falls_back_when_it_is_removed() {
        let temporary = tempfile::tempdir().unwrap();
        let destination_folder = temporary.path().join("themes");
        let fallback = temporary.path().to_path_buf();
        let preference = temporary.path().join("theme-export-directory.json");
        fs::create_dir(&destination_folder).unwrap();
        profile::save_json(&preference, &destination_folder).unwrap();
        assert_eq!(
            initial_directory(&preference, Some(fallback.clone())),
            Some(destination_folder.clone())
        );
        fs::remove_dir(destination_folder).unwrap();
        assert_eq!(
            initial_directory(&preference, Some(fallback.clone())),
            Some(fallback)
        );
    }
}
