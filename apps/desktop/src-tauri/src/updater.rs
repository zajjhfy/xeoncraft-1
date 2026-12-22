use crate::desktop::{MAIN, SETUP};
use protocol::native::{
    NativeError, UPDATE_PROGRESS_EVENT, UpdateCheckResult, UpdateInfo, UpdateProgress, UpdateStage,
};
use std::time::Duration;
use tauri::{AppHandle, Emitter, EventTarget, State};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Mutex;

const PROGRESS_BYTE_STEP: u64 = 128 * 1024;

#[derive(Default)]
pub(crate) struct UpdaterState {
    inner: Mutex<PendingUpdate>,
}

#[derive(Default)]
struct PendingUpdate {
    available: Option<Update>,
    bytes: Option<Vec<u8>>,
}

#[tauri::command]
pub(crate) fn app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
pub(crate) async fn check_update(
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> Result<UpdateCheckResult, NativeError> {
    // A single native cache survives transitions between setup and main.
    let mut pending = state.inner.lock().await;
    let current_version = app.package_info().version.to_string();
    let updater = app.updater().map_err(|_| NativeError::UpdateCheckFailed)?;
    match tokio::time::timeout(Duration::from_secs(30), updater.check()).await {
        Ok(Ok(update)) => {
            if pending.available.as_ref().map(|u| &u.version) != update.as_ref().map(|u| &u.version)
            {
                pending.bytes = None;
                pending.available = update;
            }
        }
        _ if pending.bytes.is_some() => {}
        _ => return Err(NativeError::UpdateCheckFailed),
    }
    let available = pending.available.as_ref().map(|item| UpdateInfo {
        current_version: current_version.clone(),
        version: item.version.clone(),
        notes: normalize_notes(item.body.as_deref()),
        published_at: item.date.map(|date| date.to_string()),
    });
    Ok(UpdateCheckResult {
        current_version,
        available,
        downloaded: pending.bytes.is_some(),
    })
}

impl PendingUpdate {
    fn version(&self, version: &str) -> Result<&Update, NativeError> {
        self.available
            .as_ref()
            .filter(|item| item.version == version)
            .ok_or(NativeError::UpdateNotAvailable)
    }
}

#[tauri::command]
pub(crate) async fn download_update(
    app: AppHandle,
    state: State<'_, UpdaterState>,
    version: String,
) -> Result<(), NativeError> {
    let mut pending = state.inner.lock().await;
    let update = pending.version(&version)?;
    if pending.bytes.is_some() {
        return Ok(());
    }

    let mut current = 0u64;
    let mut last_bytes = 0;
    let mut last_percent = None;
    let download = update.download(
        |length, total| {
            current = current.saturating_add(length as u64);
            let percent = progress_percent(current, total);
            if percent != last_percent || current - last_bytes >= PROGRESS_BYTE_STEP {
                last_percent = percent;
                last_bytes = current;
                emit_progress(
                    &app,
                    UpdateProgress {
                        stage: UpdateStage::Downloading,
                        downloaded_bytes: current,
                        total_bytes: total,
                        percent,
                    },
                );
            }
        },
        || {},
    );
    // download() verifies the signature before returning the installer.
    let bytes = tokio::time::timeout(Duration::from_secs(600), download)
        .await
        .map_err(|_| NativeError::UpdateInstallFailed)?
        .map_err(|_| NativeError::UpdateInstallFailed)?;
    pending.bytes = Some(bytes);
    Ok(())
}

#[tauri::command]
pub(crate) async fn install_update(
    app: AppHandle,
    state: State<'_, UpdaterState>,
    version: String,
) -> Result<(), NativeError> {
    let pending = state
        .inner
        .try_lock()
        .map_err(|_| NativeError::UpdateBusy)?;
    let update = pending.version(&version)?;
    let bytes = pending
        .bytes
        .as_ref()
        .ok_or(NativeError::UpdateNotAvailable)?;
    update
        .install(bytes)
        .map_err(|_| NativeError::UpdateInstallFailed)?;
    app.restart();
}

fn emit_progress(app: &AppHandle, progress: UpdateProgress) {
    for label in [MAIN, SETUP] {
        let _ = app.emit_to(
            EventTarget::webview(label),
            UPDATE_PROGRESS_EVENT,
            &progress,
        );
    }
}

fn normalize_notes(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

fn progress_percent(downloaded: u64, total: Option<u64>) -> Option<u8> {
    let total = total.filter(|&value| value > 0)?;
    let bounded = downloaded.min(total);
    let pct = bounded.saturating_mul(100) / total;
    u8::try_from(pct.min(100)).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_bounded_download_percentage() {
        assert_eq!(progress_percent(0, None), None);
        assert_eq!(progress_percent(50, Some(0)), None);
        assert_eq!(progress_percent(0, Some(1000)), Some(0));
        assert_eq!(progress_percent(500, Some(1000)), Some(50));
        assert_eq!(progress_percent(1500, Some(1000)), Some(100));
    }

    #[test]
    fn normalizes_blank_release_notes_to_none() {
        assert_eq!(normalize_notes(None), None);
        assert_eq!(normalize_notes(Some("   \n\t ")), None);
        assert_eq!(
            normalize_notes(Some("  Исправлены ошибки  \n")),
            Some("Исправлены ошибки".to_owned())
        );
    }
}
