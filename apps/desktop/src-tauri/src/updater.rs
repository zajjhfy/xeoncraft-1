use crate::desktop::{MAIN, SETUP};
use protocol::native::{
    NativeError, UPDATE_PROGRESS_EVENT, UpdateCheckResult, UpdateInfo, UpdateProgress, UpdateStage,
};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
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
    installing: bool,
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
    {
        let guard = state.inner.lock().await;
        if guard.installing {
            return Err(NativeError::UpdateBusy);
        }
    }

    let current_version = app.package_info().version.to_string();
    let updater = app.updater().map_err(|_| NativeError::UpdateCheckFailed)?;
    let update = updater
        .check()
        .await
        .map_err(|_| NativeError::UpdateCheckFailed)?;

    let available = update.as_ref().map(|item| UpdateInfo {
        current_version: current_version.clone(),
        version: item.version.clone(),
        notes: normalize_notes(item.body.as_deref()),
        published_at: item.date.map(|date| date.to_string()),
    });

    let mut guard = state.inner.lock().await;
    if guard.installing {
        return Err(NativeError::UpdateBusy);
    }
    guard.available = update;

    Ok(UpdateCheckResult {
        current_version,
        available,
    })
}

#[tauri::command]
pub(crate) async fn install_update(
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> Result<(), NativeError> {
    let cached = {
        let mut guard = state.inner.lock().await;
        if guard.installing {
            return Err(NativeError::UpdateBusy);
        }
        guard.installing = true;
        guard.available.take()
    };

    let result = async {
        let update = match cached {
            Some(update) => update,
            None => {
                let updater = app.updater().map_err(|_| NativeError::UpdateCheckFailed)?;
                updater
                    .check()
                    .await
                    .map_err(|_| NativeError::UpdateCheckFailed)?
                    .ok_or(NativeError::UpdateNotAvailable)?
            }
        };

        emit_progress(
            &app,
            UpdateProgress {
                stage: UpdateStage::Downloading,
                downloaded_bytes: 0,
                total_bytes: None,
                percent: Some(0),
            },
        );

        let downloaded = Arc::new(AtomicU64::new(0));
        let total_seen = Arc::new(AtomicU64::new(0));
        let mut last_percent: Option<u8> = Some(0);
        let mut last_bytes: u64 = 0;

        let progress_app = app.clone();
        let downloaded_for_chunk = Arc::clone(&downloaded);
        let total_for_chunk = Arc::clone(&total_seen);

        let finish_app = app.clone();
        let downloaded_for_finish = Arc::clone(&downloaded);
        let total_for_finish = Arc::clone(&total_seen);

        update
            .download_and_install(
                move |chunk_length, content_length| {
                    let current = downloaded_for_chunk
                        .fetch_add(chunk_length as u64, Ordering::Relaxed)
                        .saturating_add(chunk_length as u64);
                    if let Some(total) = content_length {
                        total_for_chunk.store(total, Ordering::Relaxed);
                    }
                    let total = content_length.or_else(|| {
                        let stored = total_for_chunk.load(Ordering::Relaxed);
                        (stored > 0).then_some(stored)
                    });
                    let percent = progress_percent(current, total);
                    let percent_changed = percent.is_some() && percent != last_percent;
                    let bytes_advanced = current.saturating_sub(last_bytes) >= PROGRESS_BYTE_STEP;
                    if percent_changed || bytes_advanced {
                        last_percent = percent;
                        last_bytes = current;
                        emit_progress(
                            &progress_app,
                            UpdateProgress {
                                stage: UpdateStage::Downloading,
                                downloaded_bytes: current,
                                total_bytes: total,
                                percent,
                            },
                        );
                    }
                },
                move || {
                    let current = downloaded_for_finish.load(Ordering::Relaxed);
                    let stored_total = total_for_finish.load(Ordering::Relaxed);
                    let total = (stored_total > 0).then_some(stored_total);
                    emit_progress(
                        &finish_app,
                        UpdateProgress {
                            stage: UpdateStage::Installing,
                            downloaded_bytes: current,
                            total_bytes: total,
                            percent: Some(100),
                        },
                    );
                },
            )
            .await
            .map_err(|_| NativeError::UpdateInstallFailed)
    }
    .await;

    if let Err(error) = result {
        let mut guard = state.inner.lock().await;
        guard.installing = false;
        return Err(error);
    }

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
