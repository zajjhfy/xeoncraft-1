mod audio;
mod picker;

use livekit::{
    RoomOptions,
    options::{DegradationPreference, TrackPublishOptions, VideoCodec, VideoEncoding},
    prelude::{
        LocalAudioTrack, LocalTrack, LocalVideoTrack, Room, RoomEvent, TrackSid, TrackSource,
    },
    webrtc::{
        audio_source::native::NativeAudioSource,
        native::yuv_helper::argb_to_i420,
        prelude::{
            I420Buffer, RtcAudioSource, RtcVideoSource, VideoFrame, VideoResolution, VideoRotation,
        },
        video_source::native::NativeVideoSource,
    },
};
use protocol::native::{SCREEN_SHARE_NOTICE_EVENT, ScreenShareNotice};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, EventTarget, State, Webview};
use tokio::sync::watch;
use windows::{
    Graphics::Capture::{GraphicsCaptureAccess, GraphicsCaptureAccessKind},
    Security::Authorization::AppCapabilityAccess::AppCapabilityAccessStatus,
    Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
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
const AUDIO_STOPPED_NOTICE: &str = "Захват звука прервался — демонстрация продолжается без звука.";
const FRAME_INTERVAL: Duration = Duration::from_nanos(1_000_000_000 / 30);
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

#[derive(Clone, Copy)]
enum Source {
    Window { window: Window, pid: u32 },
    Monitor(Monitor),
}

#[derive(Clone, Copy)]
struct Selection {
    source: Source,
    sound: bool,
}

#[derive(Default)]
pub(crate) struct Sharing(Arc<Mutex<Option<Share>>>);

struct Share {
    id: String,
    cancel: watch::Sender<bool>,
    done: watch::Receiver<bool>,
    finished: watch::Sender<bool>,
    selection: Option<(Selection, DrawBorderSettings)>,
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
    webview: Webview,
    sharing: State<'_, Sharing>,
) -> Result<bool, &'static str> {
    let owner = webview.window().hwnd().map_err(|_| CAPTURE_ERROR)?.0 as usize;
    let mut cancel = {
        let mut slot = sharing.0.lock().map_err(|_| BUSY)?;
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
    let selected = tauri::async_runtime::spawn_blocking(move || picker::pick(owner, picker_cancel))
        .await
        .map_err(|_| CAPTURE_ERROR)
        .and_then(|result| result);
    if let Ok(Some(selection)) = selected {
        // Ask before the WebView requests the short-lived LiveKit token.
        let border = capture_border(&mut cancel).await;
        let mut slot = sharing.0.lock().map_err(|_| BUSY)?;
        if let Some(share) = slot
            .as_mut()
            .filter(|share| share.id == id && !*share.cancel.borrow())
        {
            share.selection = Some((selection, border));
            return Ok(true);
        }
    }
    clear(&sharing.0, &id);
    selected.map(|_| false)
}

async fn capture_border(cancel: &mut watch::Receiver<bool>) -> DrawBorderSettings {
    if *cancel.borrow() {
        return DrawBorderSettings::Default;
    }

    let request = unsafe {
        if RoInitialize(RO_INIT_MULTITHREADED).is_err() {
            return DrawBorderSettings::Default;
        }
        let request =
            GraphicsCaptureAccess::RequestAccessAsync(GraphicsCaptureAccessKind::Borderless);
        RoUninitialize();
        request
    };
    let Ok(access) = request else {
        return DrawBorderSettings::Default;
    };

    tokio::select! {
        biased;
        () = stopped(cancel) => {
            let _ = access.Cancel();
            DrawBorderSettings::Default
        }
        status = async { access.clone().await } => {
            if matches!(status, Ok(AppCapabilityAccessStatus::Allowed)) {
                DrawBorderSettings::WithoutBorder
            } else {
                DrawBorderSettings::Default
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
        let slot = sharing.0.lock().map_err(|_| BUSY)?;
        let Some(share) = slot.as_ref().filter(|share| share.id == id) else {
            return Ok(());
        };
        share.cancel.send_replace(true);
        (share.selection.is_some(), share.done.clone())
    };
    if selected {
        clear(&sharing.0, &id);
    } else {
        let _ = done.wait_for(|done| *done).await;
    }
    Ok(())
}

impl Sharing {
    pub(crate) fn stop_all(&self) {
        let share = {
            let mut slot = self.0.lock().unwrap_or_else(|error| error.into_inner());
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
        app: AppHandle,
    ) -> Result<(), &'static str> {
        let ((selection, border), cancel) = {
            let mut slot = self.0.lock().map_err(|_| BUSY)?;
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
            slot: self.0.clone(),
            id: id.clone(),
        };
        // Keep cleanup alive if the WebView that invoked this command is destroyed.
        tauri::async_runtime::spawn(async move {
            let _active = active;
            publish(selection, border, origin, token, id, app, cancel).await
        })
        .await
        .map_err(|_| CAPTURE_ERROR)?
    }
}

fn emit_notice(app: &AppHandle, share_id: &str, message: &str) {
    let _ = app.emit_to(
        EventTarget::webview(crate::desktop::MAIN),
        SCREEN_SHARE_NOTICE_EVENT,
        ScreenShareNotice {
            id: share_id.to_owned(),
            message: message.to_owned(),
        },
    );
}

async fn publish(
    selection: Selection,
    border: DrawBorderSettings,
    origin: String,
    token: String,
    share_id: String,
    app: AppHandle,
    mut cancel: watch::Receiver<bool>,
) -> Result<(), &'static str> {
    let audio_target = if selection.sound {
        audio::Target::from_source(selection.source)
    } else {
        None
    };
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
    let video_source = NativeVideoSource::new(
        VideoResolution {
            width: 1920,
            height: 1080,
        },
        true,
    );
    let video =
        LocalVideoTrack::create_video_track("screen", RtcVideoSource::Native(video_source.clone()));
    let (screen, mut frames) = watch::channel(None);
    let source = selection.source;
    let capture = tauri::async_runtime::spawn_blocking(move || match source {
        Source::Window { window, pid } if window.process_id().ok() == Some(pid) => {
            begin_capture(window, border, screen)
        }
        Source::Window { .. } => Err(CAPTURE_ERROR),
        Source::Monitor(monitor) => begin_capture(monitor, border, screen),
    })
    .await
    .map_err(|_| CAPTURE_ERROR)?
    .map_err(|_| {
        let still_minimized = window_hwnd.is_some_and(is_minimized_hwnd);
        first_frame_error(still_minimized)
    })?;

    let mut options = RoomOptions::default();
    options.auto_subscribe = false;
    options.single_peer_connection = false;
    options.join_retries = 0;
    options.flex_fec = false;
    options.connect_timeout = Duration::from_secs(8);
    let endpoint = format!("{origin}/rtc-native");
    let result = async {
        tokio::select! {
            biased;
            () = stopped(&mut cancel) => return Ok(()),
            first = tokio::time::timeout(Duration::from_secs(4), wait_for_first_frame(&mut frames)) => {
                if !matches!(first, Ok(true)) {
                    let still_minimized = window_hwnd.is_some_and(is_minimized_hwnd);
                    return Err(first_frame_error(still_minimized));
                }
            }
        }
        let (room, mut events) = tokio::select! {
            biased;
            () = stopped(&mut cancel) => return Ok(()),
            result = Room::connect(&endpoint, &token, options) => result.map_err(|_| CONNECTION_ERROR)?,
        };
        let opts = TrackPublishOptions {
            source: TrackSource::Screenshare,
            simulcast: false,
            video_codec: VideoCodec::VP8,
            degradation_preference: Some(DegradationPreference::MaintainResolution),
            video_encoding: Some(VideoEncoding { max_bitrate: 3_500_000, max_framerate: 30.0 }),
            ..Default::default()
        };
        let local = room.local_participant();
        let result = tokio::select! {
            biased;
            () = stopped(&mut cancel) => Ok(()),
            result = tokio::time::timeout(
                Duration::from_secs(8), local.publish_track(LocalTrack::Video(video), opts),
            ) => {
                match result {
                    Ok(Ok(_)) => {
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
        audio::Capture::start(self.target, self.source.clone()).await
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
        emit_notice(&self.app, &self.share_id, message);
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

async fn wait_for_first_frame(frames: &mut watch::Receiver<ScreenFrame>) -> bool {
    frames.wait_for(Option::is_some).await.is_ok()
}

async fn forward_frames(
    capture: &CaptureControl<Capture, &'static str>,
    output: NativeVideoSource,
    mut frames: watch::Receiver<ScreenFrame>,
    events: &mut tokio::sync::mpsc::UnboundedReceiver<RoomEvent>,
    cancel: &mut watch::Receiver<bool>,
) -> Result<(), &'static str> {
    let mut keepalive = tokio::time::interval(Duration::from_millis(500));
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
        // Forward new frames as they arrive. A second 30 Hz timer here can miss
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

fn begin_capture(
    source: impl TryIntoCaptureItemWithType + Send + 'static,
    border: DrawBorderSettings,
    output: watch::Sender<ScreenFrame>,
) -> Result<CaptureControl<Capture, &'static str>, &'static str> {
    Capture::start_free_threaded(Settings::new(
        source,
        CursorCaptureSettings::Default,
        border,
        SecondaryWindowSettings::Default,
        MinimumUpdateIntervalSettings::Default,
        DirtyRegionSettings::Default,
        ColorFormat::Bgra8,
        output,
    ))
    .map_err(|_| CAPTURE_ERROR)
}

struct Capture {
    output: watch::Sender<ScreenFrame>,
    next_frame: Instant,
}

impl GraphicsCaptureApiHandler for Capture {
    type Flags = watch::Sender<ScreenFrame>;
    type Error = &'static str;

    fn new(ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
        Ok(Self {
            output: ctx.flags,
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
        self.next_frame = (self.next_frame + FRAME_INTERVAL).max(now);
        let (width, height) = (frame.width(), frame.height());
        if width < 2 || height < 2 {
            return Ok(());
        }
        let mut pixels = frame.buffer().map_err(|_| CAPTURE_ERROR)?;
        let pitch = pixels.row_pitch();
        let mut yuv = I420Buffer::new(width, height);
        let (stride_y, stride_u, stride_v) = yuv.strides();
        let (y, u, v) = yuv.data_mut();
        // libyuv's ARGB naming refers to register order. BGRA bytes are ARGB on Windows.
        argb_to_i420(
            pixels.as_raw_buffer(),
            pitch,
            y,
            stride_y,
            u,
            stride_u,
            v,
            stride_v,
            width as i32,
            height as i32,
        );
        if width > 1920 || height > 1080 {
            let scale = (1920.0 / f64::from(width)).min(1080.0 / f64::from(height));
            yuv = yuv.scale(
                ((f64::from(width) * scale) as i32 & !1).max(2),
                ((f64::from(height) * scale) as i32 & !1).max(2),
            );
        }
        self.output.send_replace(Some(Arc::new(yuv)));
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
        *sharing.0.lock().unwrap() = Some(Share {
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
        let sharing = Sharing::default();
        let (cancelled_old, done_old) = insert_share(&sharing, "old");
        let old_guard = ActiveShare {
            slot: sharing.0.clone(),
            id: "old".to_owned(),
        };

        sharing.stop_all();
        assert!(sharing.0.lock().unwrap().is_none());
        assert!(*cancelled_old.borrow());
        assert!(*done_old.borrow());

        let (cancelled_new, done_new) = insert_share(&sharing, "new");
        drop(old_guard);
        assert!(sharing.0.lock().unwrap().is_some());
        assert!(!*cancelled_new.borrow());
        assert!(!*done_new.borrow());
    }

    #[test]
    fn first_frame_error_distinguishes_minimized_windows() {
        assert_eq!(first_frame_error(true), MINIMIZED_CAPTURE_ERROR);
        assert_eq!(first_frame_error(false), CAPTURE_ERROR);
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
