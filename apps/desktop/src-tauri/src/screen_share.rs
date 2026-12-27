mod audio;
mod monitor_capture;
mod picker;
mod preview;
mod video;

use livekit::{
    RoomOptions,
    options::{
        DegradationPreference, FecProtection, TrackPublishOptions, VideoCodec, VideoEncoding,
        VideoPreset,
    },
    prelude::{
        LocalAudioTrack, LocalTrack, LocalVideoTrack, Room, RoomEvent, TrackSid, TrackSource,
    },
    webrtc::{
        audio_source::native::NativeAudioSource,
        prelude::{
            I420Buffer, RtcAudioSource, RtcVideoSource, VideoBuffer, VideoFrame, VideoResolution,
            VideoRotation,
        },
        video_source::native::NativeVideoSource,
    },
};
use protocol::native::{
    SCREEN_SHARE_NOTICE_EVENT, ScreenShareNotice, ScreenSharePickerTheme, ScreenShareSelectionInfo,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, EventTarget, Manager, State, Webview};
use tokio::sync::watch;
use windows::{
    Foundation::Metadata::ApiInformation,
    Graphics::Capture::{GraphicsCaptureAccess, GraphicsCaptureAccessKind},
    Security::Authorization::AppCapabilityAccess::AppCapabilityAccessStatus,
    Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
    core::HSTRING,
};
use windows_capture::{
    capture::{CaptureControl, Context, GraphicsCaptureApiHandler},
    frame::Frame,
    graphics_capture_api::InternalCaptureControl,
    monitor::Monitor,
    settings::{
        ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
        MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
        TryIntoCaptureItemWithType,
    },
    window::Window,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{IsIconic, SW_RESTORE, ShowWindowAsync};

const CAPTURE_ERROR: &str = "Не удалось захватить выбранный источник.";
const MINIMIZED_CAPTURE_ERROR: &str =
    "Свёрнутое окно нельзя захватить — разверните его вручную и попробуйте снова.";
const CONNECTION_ERROR: &str = "Не удалось подключить демонстрацию к голосовому каналу.";
const BUSY: &str = "Демонстрация экрана уже запускается или завершается.";
const AUDIO_UNSUPPORTED_NOTICE: &str =
    "Захват звука не поддерживается в этой версии Windows — демонстрация идёт без звука.";
const AUDIO_START_FAILED_NOTICE: &str = "Не удалось захватить звук — демонстрация идёт без звука.";
const AUDIO_FILTER_UNAVAILABLE_NOTICE: &str =
    "Не удалось исключить звук Xeoncraft. Демонстрация идёт без звука.";
const AUDIO_STOPPED_NOTICE: &str = "Захват звука прервался — демонстрация продолжается без звука.";
// Capture callbacks near a frame boundary can arrive a little early.
const CAPTURE_JITTER: Duration = Duration::from_millis(2);
const RESTORE_WAIT: Duration = Duration::from_millis(300);
const RESTORE_POLL: Duration = Duration::from_millis(25);
const AUDIO_RETRY_DELAY: Duration = Duration::from_millis(300);
const AUDIO_MAX_RETRIES: u8 = 3;
const AUDIO_STABLE_WINDOW: Duration = Duration::from_secs(10);
type ScreenFrame = Option<Arc<I420Buffer>>;

async fn stopped(cancel: &mut watch::Receiver<bool>) {
    let _ = cancel.wait_for(|stopped| *stopped).await;
}

async fn stop_requested(
    cancel: &mut watch::Receiver<bool>,
    local_stop: &mut watch::Receiver<bool>,
) {
    tokio::select! {
        biased;
        () = stopped(cancel) => {}
        () = stopped(local_stop) => {}
    }
}

fn is_minimized_hwnd(hwnd: usize) -> bool {
    unsafe { IsIconic(hwnd as _) != 0 }
}

fn restore_window_async_hwnd(hwnd: usize) -> bool {
    unsafe { ShowWindowAsync(hwnd as _, SW_RESTORE) != 0 }
}

fn first_frame_error(still_minimized: bool) -> &'static str {
    if still_minimized {
        MINIMIZED_CAPTURE_ERROR
    } else {
        CAPTURE_ERROR
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum ScreenSharePreset {
    Fps15,
    #[default]
    Fps30,
    Fps60,
}

impl ScreenSharePreset {
    pub(super) const fn label(self) -> &'static str {
        match self {
            Self::Fps15 => "1080p · 15 fps",
            Self::Fps30 => "1080p · 30 fps",
            Self::Fps60 => "1080p · 60 fps",
        }
    }

    const fn fps(self) -> u32 {
        match self {
            Self::Fps15 => 15,
            Self::Fps30 => 30,
            Self::Fps60 => 60,
        }
    }

    const fn frame_interval(self) -> Duration {
        Duration::from_nanos(1_000_000_000 / self.fps() as u64)
    }

    const fn max_bitrate(self) -> u64 {
        match self {
            Self::Fps15 => 2_000_000,
            Self::Fps30 => 3_500_000,
            Self::Fps60 => 5_500_000,
        }
    }

    const fn degradation_preference(self) -> DegradationPreference {
        match self {
            Self::Fps15 => DegradationPreference::MaintainResolution,
            Self::Fps30 | Self::Fps60 => DegradationPreference::Balanced,
        }
    }

    fn lower_simulcast_layer(self, width: u32, height: u32) -> Option<VideoPreset> {
        if width.max(height) < 960 || width.min(height) < 480 {
            return None;
        }
        let low_w = ((width * 2 / 3) & !3).max(video::MIN_DIMENSION);
        let low_h = ((height * 2 / 3) & !3).max(video::MIN_DIMENSION);
        let bitrate = match self {
            Self::Fps15 => 700_000,
            Self::Fps30 | Self::Fps60 => 800_000,
        };
        Some(VideoPreset::new(low_w, low_h, bitrate, 15.0))
    }

    fn publish_options(self, width: u32, height: u32) -> TrackPublishOptions {
        let lower = self.lower_simulcast_layer(width, height);
        TrackPublishOptions {
            source: TrackSource::Screenshare,
            simulcast: lower.is_some(),
            simulcast_layers: lower.map(|layer| vec![layer]),
            video_codec: VideoCodec::VP8,
            fec: FecProtection::DISABLED,
            degradation_preference: Some(self.degradation_preference()),
            video_encoding: Some(VideoEncoding {
                max_bitrate: self.max_bitrate(),
                max_framerate: f64::from(self.fps()),
            }),
            ..Default::default()
        }
    }
}

#[derive(Clone, Copy)]
enum Source {
    Window { window: Window, pid: u32 },
    Monitor(Monitor),
}

#[derive(Clone)]
struct Selection {
    source: Source,
    preferences: PickerPreferences,
    title: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default)]
struct PickerPreferences {
    preset: ScreenSharePreset,
    sound: bool,
}

struct StoredPickerPreferences {
    path: PathBuf,
    current: PickerPreferences,
}

impl StoredPickerPreferences {
    fn load(path: PathBuf) -> Self {
        let current = fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Self { path, current }
    }

    fn remember(&mut self, preferences: PickerPreferences) {
        self.current = preferences;
        if crate::profile::save_json(&self.path, &preferences).is_err() {
            eprintln!("Не удалось сохранить настройки демонстрации экрана.");
        }
    }
}

pub(crate) struct Sharing {
    slot: Arc<Mutex<Option<Share>>>,
    preferences: Arc<Mutex<StoredPickerPreferences>>,
}

struct Share {
    id: String,
    cancel: watch::Sender<bool>,
    done: watch::Receiver<bool>,
    finished: watch::Sender<bool>,
    selection: Option<(Selection, CaptureMethod)>,
}

#[derive(Clone, Copy)]
enum CaptureMethod {
    GraphicsCapture(DrawBorderSettings),
    MonitorWithoutBorder,
}

fn clear(slot: &Mutex<Option<Share>>, id: &str) {
    let mut slot = slot.lock().unwrap_or_else(|error| error.into_inner());
    if slot.as_ref().is_some_and(|share| share.id == id) {
        let share = slot.take().expect("matching screen share");
        share.finished.send_replace(true);
    }
}

struct ActiveShare {
    slot: Arc<Mutex<Option<Share>>>,
    id: String,
}

impl Drop for ActiveShare {
    fn drop(&mut self) {
        clear(&self.slot, &self.id);
    }
}

#[tauri::command]
pub(crate) async fn pick_screen_share(
    id: String,
    theme: Option<ScreenSharePickerTheme>,
    webview: Webview,
    sharing: State<'_, Sharing>,
) -> Result<Option<ScreenShareSelectionInfo>, &'static str> {
    let owner = webview.window().hwnd().map_err(|_| CAPTURE_ERROR)?.0 as usize;
    let picker_theme = picker::PickerTheme::from_dto(theme);
    let mut cancel = {
        let mut slot = sharing.slot.lock().map_err(|_| BUSY)?;
        if slot.is_some() {
            return Err(BUSY);
        }
        let (cancel, cancelled) = watch::channel(false);
        let (finished, done) = watch::channel(false);
        *slot = Some(Share {
            id: id.clone(),
            cancel,
            done,
            finished,
            selection: None,
        });
        cancelled
    };
    let picker_cancel = cancel.clone();
    let preferences = sharing.preferences.clone();
    let selected = tauri::async_runtime::spawn_blocking(move || {
        let initial = preferences
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .current;
        let selection = picker::pick(owner, picker_cancel.clone(), picker_theme, initial)?;
        if let Some(selection) = &selection {
            let mut stored = preferences
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if !*picker_cancel.borrow() {
                stored.remember(selection.preferences);
            }
        }
        Ok(selection)
    })
    .await
    .map_err(|_| CAPTURE_ERROR)
    .and_then(|result| result);
    if let Ok(Some(selection)) = selected {
        let info = ScreenShareSelectionInfo {
            title: preview::sanitize_title(&selection.title),
            quality: selection.preferences.preset.label().to_owned(),
            has_audio: selection.preferences.sound,
        };
        // Ask before the WebView requests the short-lived LiveKit token.
        let method = capture_method(selection.source, &mut cancel).await;
        let mut slot = sharing.slot.lock().map_err(|_| BUSY)?;
        if let Some(share) = slot
            .as_mut()
            .filter(|share| share.id == id && !*share.cancel.borrow())
        {
            share.selection = Some((selection, method));
            return Ok(Some(info));
        }
        return Ok(None);
    }
    clear(&sharing.slot, &id);
    selected.map(|_| None)
}

async fn capture_method(source: Source, cancel: &mut watch::Receiver<bool>) -> CaptureMethod {
    let default = CaptureMethod::GraphicsCapture(DrawBorderSettings::Default);
    if *cancel.borrow() {
        return default;
    }

    let request = unsafe {
        if RoInitialize(RO_INIT_MULTITHREADED).is_err() {
            return default;
        }
        let border_property = ApiInformation::IsPropertyPresent(
            &HSTRING::from("Windows.Graphics.Capture.GraphicsCaptureSession"),
            &HSTRING::from("IsBorderRequired"),
        );
        if matches!(border_property, Ok(false)) {
            RoUninitialize();
            return match source {
                Source::Monitor(_) => CaptureMethod::MonitorWithoutBorder,
                Source::Window { .. } => default,
            };
        }
        let request =
            GraphicsCaptureAccess::RequestAccessAsync(GraphicsCaptureAccessKind::Borderless);
        RoUninitialize();
        request
    };
    let Ok(access) = request else {
        return default;
    };

    tokio::select! {
        biased;
        () = stopped(cancel) => {
            let _ = access.Cancel();
            default
        }
        status = async { access.clone().await } => {
            if matches!(status, Ok(AppCapabilityAccessStatus::Allowed)) {
                CaptureMethod::GraphicsCapture(DrawBorderSettings::WithoutBorder)
            } else {
                default
            }
        }
    }
}

#[tauri::command]
pub(crate) async fn stop_screen_share(
    id: String,
    sharing: State<'_, Sharing>,
) -> Result<(), &'static str> {
    let (selected, mut done) = {
        let slot = sharing.slot.lock().map_err(|_| BUSY)?;
        let Some(share) = slot.as_ref().filter(|share| share.id == id) else {
            return Ok(());
        };
        share.cancel.send_replace(true);
        (share.selection.is_some(), share.done.clone())
    };
    if selected {
        clear(&sharing.slot, &id);
    } else {
        let _ = done.wait_for(|done| *done).await;
    }
    Ok(())
}

impl Sharing {
    pub(crate) fn new(preferences_path: PathBuf) -> Self {
        Self {
            slot: Arc::new(Mutex::new(None)),
            preferences: Arc::new(Mutex::new(StoredPickerPreferences::load(preferences_path))),
        }
    }

    pub(crate) fn stop_all(&self) {
        let share = {
            let mut slot = self.slot.lock().unwrap_or_else(|error| error.into_inner());
            slot.take()
        };
        if let Some(share) = share {
            share.cancel.send_replace(true);
            share.finished.send_replace(true);
        }
    }

    pub(crate) async fn start(
        &self,
        id: String,
        origin: String,
        token: String,
        webview: Webview,
    ) -> Result<(), &'static str> {
        let ((selection, method), cancel) = {
            let mut slot = self.slot.lock().map_err(|_| BUSY)?;
            let Some(share) = slot
                .as_mut()
                .filter(|share| share.id == id && !*share.cancel.borrow())
            else {
                return Ok(());
            };
            (
                share.selection.take().ok_or(BUSY)?,
                share.cancel.subscribe(),
            )
        };
        let active = ActiveShare {
            slot: self.slot.clone(),
            id: id.clone(),
        };
        // Keep cleanup alive if the WebView that invoked this command is destroyed.
        tauri::async_runtime::spawn(async move {
            let _active = active;
            publish(selection, method, origin, token, id, webview, cancel).await
        })
        .await
        .map_err(|_| CAPTURE_ERROR)?
    }
}

fn emit_notice(app: &AppHandle, share_id: &str, message: &str, audio_stopped: bool) {
    let _ = app.emit_to(
        EventTarget::webview(crate::desktop::MAIN),
        SCREEN_SHARE_NOTICE_EVENT,
        ScreenShareNotice {
            id: share_id.to_owned(),
            message: message.to_owned(),
            audio_stopped: audio_stopped.then_some(true),
        },
    );
}

async fn publish(
    selection: Selection,
    method: CaptureMethod,
    origin: String,
    token: String,
    share_id: String,
    webview: Webview,
    mut cancel: watch::Receiver<bool>,
) -> Result<(), &'static str> {
    let app = webview.app_handle().clone();
    let audio_target = if selection.preferences.sound {
        tokio::select! {
            biased;
            () = stopped(&mut cancel) => return Ok(()),
            target = audio::Target::from_source(selection.source, &webview) => target,
        }
    } else {
        None
    };
    let audio_filter_unavailable = selection.preferences.sound
        && matches!(selection.source, Source::Monitor(_))
        && audio_target.is_none();
    drop(webview);
    let window_hwnd = match selection.source {
        Source::Window { window, pid } => {
            if window.process_id().ok() != Some(pid) {
                return Err(CAPTURE_ERROR);
            }
            Some(window.as_raw_hwnd() as usize)
        }
        Source::Monitor(_) => None,
    };
    if let Some(hwnd) = window_hwnd
        && is_minimized_hwnd(hwnd)
    {
        let _ = restore_window_async_hwnd(hwnd);
        let deadline = Instant::now() + RESTORE_WAIT;
        while is_minimized_hwnd(hwnd) && Instant::now() < deadline {
            tokio::select! {
                biased;
                () = stopped(&mut cancel) => return Ok(()),
                () = tokio::time::sleep(RESTORE_POLL) => {}
            }
        }
    }
    let (screen, mut frames) = watch::channel(None);
    let source = selection.source;
    let frame_interval = selection.preferences.preset.frame_interval();
    let capture = tauri::async_runtime::spawn_blocking(move || -> Result<_, &'static str> {
        if let (CaptureMethod::MonitorWithoutBorder, Source::Monitor(monitor)) = (method, source)
            && let Ok(capture) =
                monitor_capture::Capture::start(monitor, frame_interval, screen.clone())
        {
            return Ok(RunningCapture::Monitor(capture));
        }
        let border = match method {
            CaptureMethod::GraphicsCapture(border) => border,
            CaptureMethod::MonitorWithoutBorder => DrawBorderSettings::Default,
        };
        let color_info = match source {
            Source::Window { window, .. } => {
                video::display_color_info_for_window(window.as_raw_hwnd() as usize)
            }
            Source::Monitor(monitor) => {
                video::display_color_info_for_monitor(monitor.as_raw_hmonitor() as usize)
            }
        };
        let color_format = if color_info.hdr_enabled {
            ColorFormat::Rgba16F
        } else {
            ColorFormat::Bgra8
        };
        let flags = CaptureFlags {
            output: screen,
            frame_interval,
            color_info,
        };
        let capture = match source {
            Source::Window { window, pid } if window.process_id().ok() == Some(pid) => {
                begin_capture(window, border, color_format, flags)
            }
            Source::Window { .. } => Err(CAPTURE_ERROR),
            Source::Monitor(monitor) => begin_capture(monitor, border, color_format, flags),
        }?;
        Ok(RunningCapture::GraphicsCapture(capture))
    })
    .await
    .map_err(|_| CAPTURE_ERROR)?
    .map_err(|_| {
        let still_minimized = window_hwnd.is_some_and(is_minimized_hwnd);
        first_frame_error(still_minimized)
    })?;

    let mut options = RoomOptions::default();
    options.auto_subscribe = false;
    options.dynacast = true;
    options.single_peer_connection = false;
    options.join_retries = 0;
    options.flex_fec = false;
    options.connect_timeout = Duration::from_secs(8);
    let endpoint = format!("{origin}/rtc-native");
    let result = async {
        let first_buffer = tokio::select! {
            biased;
            () = stopped(&mut cancel) => return Ok(()),
            first = tokio::time::timeout(Duration::from_secs(4), wait_for_first_frame(&mut frames)) => {
                match first {
                    Ok(Some(buffer)) => buffer,
                    _ => {
                        let still_minimized = window_hwnd.is_some_and(is_minimized_hwnd);
                        return Err(first_frame_error(still_minimized));
                    }
                }
            }
        };
        let (first_w, first_h) = (first_buffer.width(), first_buffer.height());
        let video_source = NativeVideoSource::new(
            VideoResolution {
                width: first_w,
                height: first_h,
            },
            true,
        );
        // Push the first real frame immediately so the SDK's initial black keepalive exits unused.
        video_source.capture_frame(&VideoFrame::new(
            VideoRotation::VideoRotation0,
            first_buffer.as_ref(),
        ));
        let video = LocalVideoTrack::create_video_track(
            "screen",
            RtcVideoSource::Native(video_source.clone()),
        );
        let (room, mut events) = tokio::select! {
            biased;
            () = stopped(&mut cancel) => return Ok(()),
            result = Room::connect(&endpoint, &token, options) => result.map_err(|_| CONNECTION_ERROR)?,
        };
        let opts = selection.preferences.preset.publish_options(first_w, first_h);
        let local = room.local_participant();
        let result = tokio::select! {
            biased;
            () = stopped(&mut cancel) => Ok(()),
            result = tokio::time::timeout(
                Duration::from_secs(8), local.publish_track(LocalTrack::Video(video), opts),
            ) => {
                match result {
                    Ok(Ok(_)) => {
                        if audio_filter_unavailable {
                            emit_notice(&app, &share_id, AUDIO_FILTER_UNAVAILABLE_NOTICE, true);
                        }
                        let (preview_stop_tx, preview_stop_rx) = watch::channel(false);
                        let preview_task = tokio::spawn(preview::run_preview_loop(
                            app.clone(),
                            share_id.clone(),
                            first_buffer.clone(),
                            frames.clone(),
                            cancel.clone(),
                            preview_stop_rx,
                        ));
                        let audio = audio_target.map(|target| {
                            let (stop_tx, stop_rx) = watch::channel(false);
                            let local = local.clone();
                            let cancel = cancel.clone();
                            let app = app.clone();
                            let share_id = share_id.clone();
                            let task = tokio::spawn(async move {
                                let backend = LiveKitAudioBackend {
                                    local,
                                    target,
                                    source: audio::new_source(),
                                    app,
                                    share_id,
                                };
                                run_audio_supervisor(
                                    backend,
                                    cancel,
                                    stop_rx,
                                    AUDIO_RETRY_DELAY,
                                    AUDIO_STABLE_WINDOW,
                                )
                                .await;
                            });
                            (stop_tx, task)
                        });
                        let result = forward_frames(&capture, video_source, frames, &mut events, &mut cancel).await;
                        preview_stop_tx.send_replace(true);
                        let mut preview_task = preview_task;
                        if tokio::time::timeout(Duration::from_millis(500), &mut preview_task)
                            .await
                            .is_err()
                        {
                            preview_task.abort();
                            drop(preview_task.await);
                        }
                        if let Some((stop_tx, mut task)) = audio {
                            stop_tx.send_replace(true);
                            if tokio::time::timeout(Duration::from_millis(500), &mut task)
                                .await
                                .is_err()
                            {
                                task.abort();
                                drop(task.await);
                            }
                        }
                        result
                    },
                    _ => Err(CONNECTION_ERROR),
                }
            }
        };
        let _ = tokio::time::timeout(Duration::from_secs(3), room.close()).await;
        result
    }.await;
    let _ = tauri::async_runtime::spawn_blocking(move || capture.stop()).await;
    result
}

trait AudioBackend {
    type Capture;
    type Sid: Clone;

    async fn start_capture(&mut self) -> Result<Self::Capture, audio::AudioError>;
    async fn publish(&mut self) -> Option<Self::Sid>;
    async fn unpublish(&mut self, sid: &Self::Sid);
    async fn wait_stopped(&mut self, capture: &mut Self::Capture) -> audio::AudioError;
    fn notify(&mut self, message: &'static str);
}

struct LiveKitAudioBackend {
    local: livekit::participant::LocalParticipant,
    target: audio::Target,
    source: NativeAudioSource,
    app: AppHandle,
    share_id: String,
}

impl AudioBackend for LiveKitAudioBackend {
    type Capture = audio::Capture;
    type Sid = TrackSid;

    async fn start_capture(&mut self) -> Result<Self::Capture, audio::AudioError> {
        audio::Capture::start(self.target.clone(), self.source.clone()).await
    }

    async fn publish(&mut self) -> Option<Self::Sid> {
        let track = LocalAudioTrack::create_audio_track(
            "screen-audio",
            RtcAudioSource::Native(self.source.clone()),
        );
        let options = TrackPublishOptions {
            source: TrackSource::ScreenshareAudio,
            ..Default::default()
        };
        tokio::time::timeout(
            Duration::from_secs(3),
            self.local.publish_track(LocalTrack::Audio(track), options),
        )
        .await
        .ok()?
        .ok()
        .map(|publication| publication.sid())
    }

    async fn unpublish(&mut self, sid: &Self::Sid) {
        let _ = tokio::time::timeout(Duration::from_secs(3), self.local.unpublish_track(sid)).await;
    }

    async fn wait_stopped(&mut self, capture: &mut Self::Capture) -> audio::AudioError {
        capture.wait_stopped().await
    }

    fn notify(&mut self, message: &'static str) {
        emit_notice(&self.app, &self.share_id, message, true);
    }
}

async fn start_capture_with_retry<B: AudioBackend>(
    backend: &mut B,
    cancel: &mut watch::Receiver<bool>,
    local_stop: &mut watch::Receiver<bool>,
    retries: &mut u8,
    retry_delay: Duration,
    initial: bool,
) -> Option<Result<B::Capture, audio::AudioError>> {
    loop {
        if *cancel.borrow() || *local_stop.borrow() {
            return None;
        }
        let result = tokio::select! {
            biased;
            () = stop_requested(cancel, local_stop) => return None,
            result = backend.start_capture() => result,
        };
        match result {
            Ok(capture) => return Some(Ok(capture)),
            Err(audio::AudioError::DeviceInvalidated) if *retries < AUDIO_MAX_RETRIES => {
                *retries += 1;
                tokio::select! {
                    biased;
                    () = stop_requested(cancel, local_stop) => return None,
                    () = tokio::time::sleep(retry_delay) => {}
                }
            }
            Err(error) => {
                if initial {
                    let message = if error == audio::AudioError::Unsupported {
                        AUDIO_UNSUPPORTED_NOTICE
                    } else {
                        AUDIO_START_FAILED_NOTICE
                    };
                    backend.notify(message);
                }
                return Some(Err(error));
            }
        }
    }
}

async fn run_audio_supervisor<B: AudioBackend>(
    mut backend: B,
    mut cancel: watch::Receiver<bool>,
    mut local_stop: watch::Receiver<bool>,
    retry_delay: Duration,
    stable_window: Duration,
) {
    let mut retries = 0;
    let Some(Ok(mut capture)) = start_capture_with_retry(
        &mut backend,
        &mut cancel,
        &mut local_stop,
        &mut retries,
        retry_delay,
        true,
    )
    .await
    else {
        return;
    };
    let sid = tokio::select! {
        biased;
        () = stop_requested(&mut cancel, &mut local_stop) => return,
        sid = backend.publish() => sid,
    };
    let Some(sid) = sid else {
        drop(capture);
        backend.notify(AUDIO_START_FAILED_NOTICE);
        return;
    };
    let mut started_at = Instant::now();
    loop {
        let reason = tokio::select! {
            biased;
            () = stop_requested(&mut cancel, &mut local_stop) => return,
            reason = backend.wait_stopped(&mut capture) => reason,
        };
        drop(capture);
        if reason != audio::AudioError::DeviceInvalidated {
            backend.unpublish(&sid).await;
            backend.notify(AUDIO_STOPPED_NOTICE);
            return;
        }
        if started_at.elapsed() >= stable_window {
            retries = 0;
        }
        if retries >= AUDIO_MAX_RETRIES {
            backend.unpublish(&sid).await;
            backend.notify(AUDIO_STOPPED_NOTICE);
            return;
        }
        retries += 1;
        tokio::select! {
            biased;
            () = stop_requested(&mut cancel, &mut local_stop) => return,
            () = tokio::time::sleep(retry_delay) => {}
        }
        match start_capture_with_retry(
            &mut backend,
            &mut cancel,
            &mut local_stop,
            &mut retries,
            retry_delay,
            false,
        )
        .await
        {
            Some(Ok(next)) => {
                capture = next;
                started_at = Instant::now();
            }
            Some(Err(_)) => {
                backend.unpublish(&sid).await;
                backend.notify(AUDIO_STOPPED_NOTICE);
                return;
            }
            None => return,
        }
    }
}

async fn wait_for_first_frame(frames: &mut watch::Receiver<ScreenFrame>) -> ScreenFrame {
    frames
        .wait_for(Option::is_some)
        .await
        .ok()
        .and_then(|buffer| buffer.clone())
}

async fn forward_frames(
    capture: &RunningCapture,
    output: NativeVideoSource,
    mut frames: watch::Receiver<ScreenFrame>,
    events: &mut tokio::sync::mpsc::UnboundedReceiver<RoomEvent>,
    cancel: &mut watch::Receiver<bool>,
) -> Result<(), &'static str> {
    let mut keepalive = tokio::time::interval(Duration::from_millis(500));
    if let Some(buffer) = frames.borrow_and_update().clone() {
        output.capture_frame(&VideoFrame::new(
            VideoRotation::VideoRotation0,
            buffer.as_ref(),
        ));
        keepalive.reset();
    }
    loop {
        tokio::select! {
            biased;
            () = stopped(cancel) => return Ok(()),
            event = events.recv() => {
                if matches!(event, None | Some(RoomEvent::Disconnected { .. })) {
                    return Err(CONNECTION_ERROR);
                }
                continue;
            }
            changed = frames.changed() => {
                if changed.is_err() {
                    return Ok(());
                }
            }
            _ = keepalive.tick() => {}
        }
        if capture.is_finished() {
            return Ok(());
        }
        // Forward new frames as they arrive. A second frame timer here can miss
        // a frame when the capture callback and timer drift out of phase.
        // Repeat the cached image only when the source becomes static.
        let buffer = frames.borrow_and_update().clone();
        if let Some(buffer) = buffer {
            output.capture_frame(&VideoFrame::new(
                VideoRotation::VideoRotation0,
                buffer.as_ref(),
            ));
        }
        keepalive.reset();
    }
}

enum RunningCapture {
    GraphicsCapture(CaptureControl<Capture, &'static str>),
    Monitor(monitor_capture::Capture),
}

impl RunningCapture {
    fn is_finished(&self) -> bool {
        match self {
            Self::GraphicsCapture(capture) => capture.is_finished(),
            Self::Monitor(capture) => capture.is_finished(),
        }
    }

    fn stop(self) {
        match self {
            Self::GraphicsCapture(capture) => {
                let _ = capture.stop();
            }
            Self::Monitor(capture) => capture.stop(),
        }
    }
}

struct CaptureFlags {
    output: watch::Sender<ScreenFrame>,
    frame_interval: Duration,
    color_info: video::DisplayColorInfo,
}

fn begin_capture(
    source: impl TryIntoCaptureItemWithType + Send + 'static,
    border: DrawBorderSettings,
    color_format: ColorFormat,
    flags: CaptureFlags,
) -> Result<CaptureControl<Capture, &'static str>, &'static str> {
    Capture::start_free_threaded(Settings::new(
        source,
        CursorCaptureSettings::Default,
        border,
        SecondaryWindowSettings::Default,
        // Keep Default so WGC delivers at native compositor cadence (60+ Hz) without
        // MinimumUpdateIntervalUnsupported on older Windows 10 builds.
        MinimumUpdateIntervalSettings::Default,
        DirtyRegionSettings::Default,
        color_format,
        flags,
    ))
    .map_err(|_| CAPTURE_ERROR)
}

struct Capture {
    processor: video::FrameProcessor,
    output: watch::Sender<ScreenFrame>,
    frame_interval: Duration,
    next_frame: Instant,
}

impl GraphicsCaptureApiHandler for Capture {
    type Flags = CaptureFlags;
    type Error = &'static str;

    fn new(ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
        let processor = video::FrameProcessor::from_capture_context(
            &ctx.device,
            &ctx.device_context,
            ctx.flags.color_info,
        )?;
        Ok(Self {
            processor,
            output: ctx.flags.output,
            frame_interval: ctx.flags.frame_interval,
            next_frame: Instant::now(),
        })
    }

    fn on_frame_arrived(
        &mut self,
        frame: &mut Frame,
        _: InternalCaptureControl,
    ) -> Result<(), Self::Error> {
        let now = Instant::now();
        if now + CAPTURE_JITTER < self.next_frame {
            return Ok(());
        }
        self.next_frame = (self.next_frame + self.frame_interval).max(now);
        if frame.width() < video::MIN_DIMENSION || frame.height() < video::MIN_DIMENSION {
            return Ok(());
        }
        if let Some(yuv) = self.processor.process_frame(frame)? {
            self.output.send_replace(Some(Arc::new(yuv)));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use tokio::sync::oneshot;

    fn insert_share(sharing: &Sharing, id: &str) -> (watch::Receiver<bool>, watch::Receiver<bool>) {
        let (cancel, cancelled) = watch::channel(false);
        let (finished, done) = watch::channel(false);
        *sharing.slot.lock().unwrap() = Some(Share {
            id: id.to_owned(),
            cancel,
            done: done.clone(),
            finished,
            selection: None,
        });
        (cancelled, done)
    }

    #[test]
    fn stop_all_releases_slot_and_old_drop_does_not_clear_new_share() {
        let directory = tempfile::tempdir().unwrap();
        let sharing = Sharing::new(directory.path().join("screen-share-preferences.json"));
        let (cancelled_old, done_old) = insert_share(&sharing, "old");
        let old_guard = ActiveShare {
            slot: sharing.slot.clone(),
            id: "old".to_owned(),
        };

        sharing.stop_all();
        assert!(sharing.slot.lock().unwrap().is_none());
        assert!(*cancelled_old.borrow());
        assert!(*done_old.borrow());

        let (cancelled_new, done_new) = insert_share(&sharing, "new");
        drop(old_guard);
        assert!(sharing.slot.lock().unwrap().is_some());
        assert!(!*cancelled_new.borrow());
        assert!(!*done_new.borrow());
    }

    #[test]
    fn first_frame_error_distinguishes_minimized_windows() {
        assert_eq!(first_frame_error(true), MINIMIZED_CAPTURE_ERROR);
        assert_eq!(first_frame_error(false), CAPTURE_ERROR);
    }

    #[test]
    fn picker_preferences_restore_last_choice_and_default_if_missing_or_invalid() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("screen-share-preferences.json");
        let mut stored = StoredPickerPreferences::load(path.clone());
        let defaults = PickerPreferences {
            preset: ScreenSharePreset::Fps30,
            sound: false,
        };
        assert_eq!(stored.current, defaults);

        let selected = PickerPreferences {
            preset: ScreenSharePreset::Fps60,
            sound: true,
        };
        stored.remember(selected);
        assert_eq!(
            StoredPickerPreferences::load(path.clone()).current,
            selected
        );

        stored.remember(defaults);
        assert_eq!(
            StoredPickerPreferences::load(path.clone()).current,
            defaults
        );

        fs::write(&path, br#"{"preset":"fps_unknown","sound":true}"#).unwrap();
        assert_eq!(StoredPickerPreferences::load(path).current, defaults);
    }

    #[test]
    fn screen_share_presets_configure_fps_bitrate_degradation_and_simulcast_layers() {
        use livekit::options::compute_video_encodings;

        assert_eq!(ScreenSharePreset::default(), ScreenSharePreset::Fps30);
        assert_eq!(
            ScreenSharePreset::Fps15.frame_interval(),
            Duration::from_nanos(1_000_000_000 / 15)
        );
        assert_eq!(
            ScreenSharePreset::Fps30.frame_interval(),
            Duration::from_nanos(1_000_000_000 / 30)
        );
        assert_eq!(
            ScreenSharePreset::Fps60.frame_interval(),
            Duration::from_nanos(1_000_000_000 / 60)
        );

        let p15 = ScreenSharePreset::Fps15.publish_options(1920, 1080);
        assert_eq!(p15.video_codec, VideoCodec::VP8);
        assert_eq!(p15.fec, FecProtection::DISABLED);
        assert_eq!(
            p15.degradation_preference,
            Some(DegradationPreference::MaintainResolution)
        );
        assert_eq!(p15.video_encoding.as_ref().unwrap().max_bitrate, 2_000_000);
        assert_eq!(p15.video_encoding.as_ref().unwrap().max_framerate, 15.0);
        assert!(p15.simulcast);
        let enc15 = compute_video_encodings(1920, 1080, &p15);
        assert_eq!(enc15.len(), 2);
        assert_eq!(enc15[0].rid, "h");
        assert_eq!(enc15[0].max_bitrate, Some(2_000_000));
        assert_eq!(enc15[0].max_framerate, Some(15.0));
        assert_eq!(enc15[1].rid, "q");
        assert_eq!(enc15[1].max_bitrate, Some(700_000));
        assert_eq!(enc15[1].max_framerate, Some(15.0));

        let p30 = ScreenSharePreset::Fps30.publish_options(1920, 1080);
        assert_eq!(
            p30.degradation_preference,
            Some(DegradationPreference::Balanced)
        );
        assert_eq!(p30.video_encoding.as_ref().unwrap().max_bitrate, 3_500_000);
        assert_eq!(p30.video_encoding.as_ref().unwrap().max_framerate, 30.0);
        let enc30 = compute_video_encodings(1920, 1080, &p30);
        assert_eq!(enc30.len(), 2);
        assert_eq!(enc30[0].max_bitrate, Some(3_500_000));
        assert_eq!(enc30[0].max_framerate, Some(30.0));
        assert_eq!(enc30[1].max_bitrate, Some(800_000));
        assert_eq!(enc30[1].max_framerate, Some(15.0));
        assert_eq!(enc30[1].scale_resolution_down_by, Some(1.5));

        let p60 = ScreenSharePreset::Fps60.publish_options(1920, 1080);
        assert_eq!(
            p60.degradation_preference,
            Some(DegradationPreference::Balanced)
        );
        assert_eq!(p60.video_encoding.as_ref().unwrap().max_bitrate, 5_500_000);
        assert_eq!(p60.video_encoding.as_ref().unwrap().max_framerate, 60.0);
        let enc60 = compute_video_encodings(1920, 1080, &p60);
        assert_eq!(enc60.len(), 2);
        assert_eq!(enc60[0].max_bitrate, Some(5_500_000));
        assert_eq!(enc60[0].max_framerate, Some(60.0));
        assert_eq!(enc60[1].max_bitrate, Some(800_000));
        assert_eq!(enc60[1].max_framerate, Some(15.0));

        // Non-16:9 sources keep proportional 4-px aligned lower layers.
        for (w, h, exp_low_w, exp_low_h) in [
            (1920, 804, 1280, 536),
            (1440, 1080, 960, 720),
            (608, 1080, 404, 720),
        ] {
            let layer = ScreenSharePreset::Fps30
                .lower_simulcast_layer(w, h)
                .expect("expected simulcast layer");
            assert_eq!((layer.width, layer.height), (exp_low_w, exp_low_h));
            assert_eq!(layer.width % 4, 0);
            assert_eq!(layer.height % 4, 0);
            let opts = ScreenSharePreset::Fps30.publish_options(w, h);
            let enc = compute_video_encodings(w, h, &opts);
            assert_eq!(enc.len(), 2);
        }

        // Small windows publish a single layer with simulcast disabled.
        for (w, h) in [(800, 600), (640, 360), (476, 1080)] {
            let opts = ScreenSharePreset::Fps30.publish_options(w, h);
            assert!(!opts.simulcast);
            assert!(opts.simulcast_layers.is_none());
            let enc = compute_video_encodings(w, h, &opts);
            assert_eq!(enc.len(), 1);
        }
    }

    #[test]
    #[ignore = "inspects livekit encoder factory codecs on Windows"]
    fn report_windows_video_encoder_codecs() {
        use livekit::options::VideoEncoderBackend;
        use livekit::webrtc::peer_connection_factory::PeerConnectionFactory;
        let factory = PeerConnectionFactory::default();
        for (name, backend) in [
            ("auto", VideoEncoderBackend::Auto),
            ("hardware", VideoEncoderBackend::Hardware),
            ("software", VideoEncoderBackend::Software),
            ("nvenc", VideoEncoderBackend::Nvenc),
            ("pre_encoded", VideoEncoderBackend::PreEncoded),
        ] {
            let codecs = factory.video_encoder_codecs(backend);
            println!("ENCODERS {name}: {codecs:?}");
        }
    }

    struct FakeAudioState {
        starts: VecDeque<Result<oneshot::Receiver<audio::AudioError>, audio::AudioError>>,
        publish_sid: Option<&'static str>,
        published: usize,
        unpublished: Vec<&'static str>,
        notices: Vec<&'static str>,
    }

    struct FakeAudioBackend(Arc<Mutex<FakeAudioState>>);

    impl AudioBackend for FakeAudioBackend {
        type Capture = oneshot::Receiver<audio::AudioError>;
        type Sid = &'static str;

        async fn start_capture(&mut self) -> Result<Self::Capture, audio::AudioError> {
            self.0
                .lock()
                .unwrap()
                .starts
                .pop_front()
                .unwrap_or(Err(audio::AudioError::Failed))
        }

        async fn publish(&mut self) -> Option<Self::Sid> {
            let mut state = self.0.lock().unwrap();
            state.published += 1;
            state.publish_sid
        }

        async fn unpublish(&mut self, sid: &Self::Sid) {
            self.0.lock().unwrap().unpublished.push(sid);
        }

        async fn wait_stopped(&mut self, capture: &mut Self::Capture) -> audio::AudioError {
            capture.await.unwrap_or(audio::AudioError::Failed)
        }

        fn notify(&mut self, message: &'static str) {
            self.0.lock().unwrap().notices.push(message);
        }
    }

    #[tokio::test]
    async fn audio_supervisor_notifies_on_unsupported_without_publishing() {
        let state = Arc::new(Mutex::new(FakeAudioState {
            starts: VecDeque::from([Err(audio::AudioError::Unsupported)]),
            publish_sid: Some("TR_audio"),
            published: 0,
            unpublished: Vec::new(),
            notices: Vec::new(),
        }));
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let (_stop_tx, stop_rx) = watch::channel(false);
        run_audio_supervisor(
            FakeAudioBackend(state.clone()),
            cancel_rx,
            stop_rx,
            Duration::from_millis(1),
            AUDIO_STABLE_WINDOW,
        )
        .await;
        let state = state.lock().unwrap();
        assert_eq!(state.published, 0);
        assert!(state.unpublished.is_empty());
        assert_eq!(state.notices, vec![AUDIO_UNSUPPORTED_NOTICE]);
    }

    #[tokio::test]
    async fn audio_supervisor_unpublishes_and_notifies_on_fatal_runtime_error() {
        let (end_tx, end_rx) = oneshot::channel();
        let state = Arc::new(Mutex::new(FakeAudioState {
            starts: VecDeque::from([Ok(end_rx)]),
            publish_sid: Some("TR_audio_fatal"),
            published: 0,
            unpublished: Vec::new(),
            notices: Vec::new(),
        }));
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let (_stop_tx, stop_rx) = watch::channel(false);
        let task = tokio::spawn(run_audio_supervisor(
            FakeAudioBackend(state.clone()),
            cancel_rx,
            stop_rx,
            Duration::from_millis(1),
            AUDIO_STABLE_WINDOW,
        ));
        end_tx.send(audio::AudioError::Failed).unwrap();
        task.await.unwrap();
        let state = state.lock().unwrap();
        assert_eq!(state.published, 1);
        assert_eq!(state.unpublished, vec!["TR_audio_fatal"]);
        assert_eq!(state.notices, vec![AUDIO_STOPPED_NOTICE]);
    }

    #[tokio::test]
    async fn audio_supervisor_recovers_on_device_invalidated_without_unpublishing() {
        let (end1_tx, end1_rx) = oneshot::channel();
        let (_end2_tx, end2_rx) = oneshot::channel();
        let state = Arc::new(Mutex::new(FakeAudioState {
            starts: VecDeque::from([Ok(end1_rx), Ok(end2_rx)]),
            publish_sid: Some("TR_audio_recover"),
            published: 0,
            unpublished: Vec::new(),
            notices: Vec::new(),
        }));
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let (stop_tx, stop_rx) = watch::channel(false);
        let task = tokio::spawn(run_audio_supervisor(
            FakeAudioBackend(state.clone()),
            cancel_rx,
            stop_rx,
            Duration::from_millis(1),
            AUDIO_STABLE_WINDOW,
        ));
        end1_tx.send(audio::AudioError::DeviceInvalidated).unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        {
            let state = state.lock().unwrap();
            assert!(state.starts.is_empty());
            assert!(state.unpublished.is_empty());
            assert!(state.notices.is_empty());
        }
        stop_tx.send_replace(true);
        task.await.unwrap();
        let state = state.lock().unwrap();
        assert_eq!(state.published, 1);
        assert!(state.unpublished.is_empty());
        assert!(state.notices.is_empty());
    }

    #[tokio::test]
    async fn audio_supervisor_unpublishes_after_device_invalidated_retries_exhausted() {
        let (end1_tx, end1_rx) = oneshot::channel();
        let state = Arc::new(Mutex::new(FakeAudioState {
            starts: VecDeque::from([
                Ok(end1_rx),
                Err(audio::AudioError::DeviceInvalidated),
                Err(audio::AudioError::DeviceInvalidated),
                Err(audio::AudioError::DeviceInvalidated),
            ]),
            publish_sid: Some("TR_audio_exhausted"),
            published: 0,
            unpublished: Vec::new(),
            notices: Vec::new(),
        }));
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let (_stop_tx, stop_rx) = watch::channel(false);
        let task = tokio::spawn(run_audio_supervisor(
            FakeAudioBackend(state.clone()),
            cancel_rx,
            stop_rx,
            Duration::from_millis(1),
            AUDIO_STABLE_WINDOW,
        ));
        end1_tx.send(audio::AudioError::DeviceInvalidated).unwrap();
        task.await.unwrap();
        let state = state.lock().unwrap();
        assert_eq!(state.published, 1);
        assert_eq!(state.unpublished, vec!["TR_audio_exhausted"]);
        assert_eq!(state.notices, vec![AUDIO_STOPPED_NOTICE]);
    }

    #[tokio::test]
    async fn audio_supervisor_cancels_cleanly_without_unpublishing_or_notice() {
        let (_end_tx, end_rx) = oneshot::channel();
        let state = Arc::new(Mutex::new(FakeAudioState {
            starts: VecDeque::from([Ok(end_rx)]),
            publish_sid: Some("TR_audio_cancel"),
            published: 0,
            unpublished: Vec::new(),
            notices: Vec::new(),
        }));
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let (_stop_tx, stop_rx) = watch::channel(false);
        let task = tokio::spawn(run_audio_supervisor(
            FakeAudioBackend(state.clone()),
            cancel_rx,
            stop_rx,
            Duration::from_millis(1),
            AUDIO_STABLE_WINDOW,
        ));
        tokio::time::sleep(Duration::from_millis(10)).await;
        cancel_tx.send_replace(true);
        task.await.unwrap();
        let state = state.lock().unwrap();
        assert_eq!(state.published, 1);
        assert!(state.unpublished.is_empty());
        assert!(state.notices.is_empty());
    }
}
