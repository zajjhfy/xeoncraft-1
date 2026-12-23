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
use tauri_plugin_dialog::DialogExt;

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
    let bytes = bytes.clone();
    let preference = window
        .path()
        .app_config_dir()
        .map_err(|_| NativeError::LocalSettings)?
        .join("image-download-directory.json");
    let mut dialog = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Сохранить изображение")
        .set_file_name(format!("xeoncraft-{id}.{extension}"))
        .add_filter("Изображение", &[extension]);
    let start = fs::read(&preference)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<PathBuf>(&bytes).ok())
        .filter(|path| path.is_absolute() && path.is_dir())
        .or_else(|| {
            window
                .path()
                .download_dir()
                .ok()
                .filter(|path| path.is_dir())
        });
    if let Some(directory) = start {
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

    tauri::async_runtime::spawn_blocking(move || write_image(&destination, &preference, &bytes))
        .await
        .map_err(|_| NativeError::LocalSettings)??;
    Ok(true)
}

fn write_image(destination: &Path, preference: &Path, bytes: &[u8]) -> Result<(), NativeError> {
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
        eprintln!("Не удалось сохранить папку загрузки изображений.");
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
        write_image(&destination, &preference, b"image bytes").unwrap();
        assert_eq!(fs::read(destination).unwrap(), b"image bytes");
        let saved = fs::read(&preference).unwrap();
        assert_eq!(
            serde_json::from_slice::<PathBuf>(&saved).unwrap(),
            temporary.path()
        );
        assert!(
            write_image(
                &temporary.path().join("missing/image.png"),
                &preference,
                b"other"
            )
            .is_err()
        );
        assert_eq!(fs::read(preference).unwrap(), saved);
    }
}
