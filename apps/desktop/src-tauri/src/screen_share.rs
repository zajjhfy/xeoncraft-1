mod audio;
mod picker;

use livekit::{
    RoomOptions,
    options::{DegradationPreference, TrackPublishOptions, VideoCodec, VideoEncoding},
    prelude::{LocalAudioTrack, LocalTrack, LocalVideoTrack, Room, RoomEvent, TrackSource},
    webrtc::{
        native::yuv_helper::argb_to_i420,
        prelude::{
            I420Buffer, RtcAudioSource, RtcVideoSource, VideoFrame, VideoResolution, VideoRotation,
        },
        video_source::native::NativeVideoSource,
    },
};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{State, Webview};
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

const CAPTURE_ERROR: &str = "Не удалось захватить выбранный источник.";
const CONNECTION_ERROR: &str = "Не удалось подключить демонстрацию к голосовому каналу.";
const BUSY: &str = "Демонстрация экрана уже запускается или завершается.";
const FRAME_INTERVAL: Duration = Duration::from_nanos(1_000_000_000 / 30);
// Capture callbacks near a frame boundary can arrive a little early.
const CAPTURE_JITTER: Duration = Duration::from_millis(2);
type ScreenFrame = Option<Arc<I420Buffer>>;

async fn stopped(cancel: &mut watch::Receiver<bool>) {
    let _ = cancel.wait_for(|stopped| *stopped).await;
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
    pub(crate) async fn start(
        &self,
        id: String,
        origin: String,
        token: String,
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
            id,
        };
        // Keep cleanup alive if the WebView that invoked this command is destroyed.
        tauri::async_runtime::spawn(async move {
            let _active = active;
            publish(selection, border, origin, token, cancel).await
        })
        .await
        .map_err(|_| CAPTURE_ERROR)?
    }
}

async fn publish(
    selection: Selection,
    border: DrawBorderSettings,
    origin: String,
    token: String,
    mut cancel: watch::Receiver<bool>,
) -> Result<(), &'static str> {
    let audio_target = if selection.sound {
        audio::Target::from_source(selection.source)
    } else {
        None
    };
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
    let capture = tauri::async_runtime::spawn_blocking(move || match selection.source {
        Source::Window { window, pid } if window.process_id().ok() == Some(pid) => {
            begin_capture(window, border, screen)
        }
        Source::Window { .. } => Err(CAPTURE_ERROR),
        Source::Monitor(monitor) => begin_capture(monitor, border, screen),
    })
    .await
    .map_err(|_| CAPTURE_ERROR)??;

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
                    return Err(CAPTURE_ERROR);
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
                        let audio = audio_target.map(|target| tokio::spawn(async move {
                            publish_audio(&local, target).await
                        }));
                        let result = forward_frames(&capture, video_source, frames, &mut events, &mut cancel).await;
                        if let Some(audio) = audio {
                            audio.abort();
                            drop(audio.await);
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

async fn publish_audio(
    local: &livekit::participant::LocalParticipant,
    target: audio::Target,
) -> Option<audio::Capture> {
    let audio = audio::Capture::start(target).await?;
    let track = LocalAudioTrack::create_audio_track(
        "screen-audio",
        RtcAudioSource::Native(audio.output.clone()),
    );
    let options = TrackPublishOptions {
        source: TrackSource::ScreenshareAudio,
        ..Default::default()
    };
    tokio::time::timeout(
        Duration::from_secs(3),
        local.publish_track(LocalTrack::Audio(track), options),
    )
    .await
    .ok()?
    .ok()?;
    Some(audio)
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
