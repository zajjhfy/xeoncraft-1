use axum::body::Bytes;
use image::{ImageDecoder, ImageFormat, ImageReader, Limits};
use protocol::voice::{
    MAX_SCREEN_SHARE_PREVIEW_BYTES, MAX_SCREEN_SHARE_QUALITY_LENGTH, MAX_SCREEN_SHARE_TITLE_LENGTH,
    MAX_SCREEN_SHARE_WATCHING, VoiceScreenMetaRequest, VoiceScreenShare,
    VoiceScreenWatchingRequest,
};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    io::Cursor,
    sync::{Arc, RwLock},
    time::{Duration, Instant},
};
use uuid::Uuid;

const STARTUP_META_GRACE: Duration = Duration::from_secs(10);
const MAX_PREVIEW_DIMENSION: u32 = 640;
const MAX_PREVIEW_ALLOC: u64 = 4 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ScreenStateError {
    InvalidRequest,
    NotInChannel,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ScreenMeta {
    pub title: Option<String>,
    pub quality: Option<String>,
    pub has_audio: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct PreviewFrame {
    pub content_type: &'static str,
    pub bytes: Bytes,
    pub version: u64,
}

struct SessionStreamState {
    user_id: Uuid,
    meta: Option<ScreenMeta>,
    preview: Option<PreviewFrame>,
    was_sharing: bool,
    updated_at: Instant,
}

struct ScreenStateInner {
    next_preview_version: u64,
    streams: HashMap<(Uuid, Uuid), SessionStreamState>,
    watching: HashMap<(Uuid, Uuid), (Uuid, HashSet<Uuid>)>,
}

impl Default for ScreenStateInner {
    fn default() -> Self {
        Self {
            next_preview_version: 1,
            streams: HashMap::new(),
            watching: HashMap::new(),
        }
    }
}

#[derive(Clone, Default)]
pub(super) struct ScreenState(Arc<RwLock<ScreenStateInner>>);

pub(super) fn validate_meta(
    request: VoiceScreenMetaRequest,
) -> Result<ScreenMeta, ScreenStateError> {
    let title = sanitize_field(request.title, MAX_SCREEN_SHARE_TITLE_LENGTH)?;
    let quality = sanitize_field(request.quality, MAX_SCREEN_SHARE_QUALITY_LENGTH)?;
    Ok(ScreenMeta {
        title,
        quality,
        has_audio: request.has_audio,
    })
}

fn sanitize_field(
    value: Option<String>,
    max_chars: usize,
) -> Result<Option<String>, ScreenStateError> {
    let Some(raw) = value else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().any(char::is_control) || trimmed.chars().count() > max_chars {
        return Err(ScreenStateError::InvalidRequest);
    }
    Ok(Some(trimmed.to_owned()))
}

pub(super) fn validate_watching(
    request: VoiceScreenWatchingRequest,
) -> Result<HashSet<Uuid>, ScreenStateError> {
    if request.streamer_user_ids.len() > MAX_SCREEN_SHARE_WATCHING {
        return Err(ScreenStateError::InvalidRequest);
    }
    Ok(request.streamer_user_ids.into_iter().collect())
}

pub(super) fn parse_preview_content_type(header_value: &str) -> Option<&'static str> {
    let media_type = header_value.split(';').next()?.trim();
    if media_type.eq_ignore_ascii_case("image/jpeg") {
        Some("image/jpeg")
    } else if media_type.eq_ignore_ascii_case("image/webp") {
        Some("image/webp")
    } else {
        None
    }
}

pub(super) fn validate_preview(
    content_type: &str,
    bytes: Bytes,
) -> Result<(&'static str, Bytes), ScreenStateError> {
    let normalized =
        parse_preview_content_type(content_type).ok_or(ScreenStateError::InvalidRequest)?;
    if bytes.is_empty() || bytes.len() > MAX_SCREEN_SHARE_PREVIEW_BYTES {
        return Err(ScreenStateError::InvalidRequest);
    }
    let expected_format = match normalized {
        "image/jpeg" => {
            if bytes.len() < 3 || bytes[0..3] != [0xFF, 0xD8, 0xFF] {
                return Err(ScreenStateError::InvalidRequest);
            }
            ImageFormat::Jpeg
        }
        "image/webp" => {
            if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
                return Err(ScreenStateError::InvalidRequest);
            }
            ImageFormat::WebP
        }
        _ => return Err(ScreenStateError::InvalidRequest),
    };
    let guessed = image::guess_format(&bytes).map_err(|_| ScreenStateError::InvalidRequest)?;
    if guessed != expected_format {
        return Err(ScreenStateError::InvalidRequest);
    }
    let mut reader = ImageReader::with_format(Cursor::new(&bytes), expected_format);
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_PREVIEW_DIMENSION);
    limits.max_image_height = Some(MAX_PREVIEW_DIMENSION);
    limits.max_alloc = Some(MAX_PREVIEW_ALLOC);
    reader.limits(limits);
    let decoder = reader
        .into_decoder()
        .map_err(|_| ScreenStateError::InvalidRequest)?;
    let (width, height) = decoder.dimensions();
    if width == 0
        || height == 0
        || width > MAX_PREVIEW_DIMENSION
        || height > MAX_PREVIEW_DIMENSION
        || decoder.total_bytes() > MAX_PREVIEW_ALLOC
    {
        return Err(ScreenStateError::InvalidRequest);
    }
    image::DynamicImage::from_decoder(decoder).map_err(|_| ScreenStateError::InvalidRequest)?;
    Ok((normalized, bytes))
}

impl ScreenState {
    pub(super) fn set_meta(
        &self,
        channel_id: Uuid,
        session_id: Uuid,
        user_id: Uuid,
        meta: ScreenMeta,
        now: Instant,
    ) {
        let mut inner = self.0.write().unwrap_or_else(|e| e.into_inner());
        inner
            .streams
            .entry((channel_id, session_id))
            .and_modify(|state| {
                state.user_id = user_id;
                state.meta = Some(meta.clone());
                state.updated_at = now;
            })
            .or_insert_with(|| SessionStreamState {
                user_id,
                meta: Some(meta),
                preview: None,
                was_sharing: false,
                updated_at: now,
            });
    }

    pub(super) fn set_preview(
        &self,
        channel_id: Uuid,
        session_id: Uuid,
        user_id: Uuid,
        content_type: &'static str,
        bytes: Bytes,
        now: Instant,
    ) -> u64 {
        let mut inner = self.0.write().unwrap_or_else(|e| e.into_inner());
        let version = inner.next_preview_version;
        inner.next_preview_version = inner.next_preview_version.saturating_add(1);
        let frame = PreviewFrame {
            content_type,
            bytes,
            version,
        };
        inner
            .streams
            .entry((channel_id, session_id))
            .and_modify(|state| {
                state.user_id = user_id;
                state.preview = Some(frame.clone());
                state.updated_at = now;
            })
            .or_insert_with(|| SessionStreamState {
                user_id,
                meta: None,
                preview: Some(frame),
                was_sharing: false,
                updated_at: now,
            });
        version
    }

    pub(super) fn get_preview(&self, channel_id: Uuid, user_id: Uuid) -> Option<PreviewFrame> {
        let inner = self.0.read().unwrap_or_else(|e| e.into_inner());
        inner
            .streams
            .iter()
            .filter(|((ch, _), state)| *ch == channel_id && state.user_id == user_id)
            .filter_map(|(_, state)| state.preview.as_ref())
            .max_by_key(|frame| frame.version)
            .cloned()
    }

    pub(super) fn set_watching(
        &self,
        channel_id: Uuid,
        session_id: Uuid,
        user_id: Uuid,
        mut streamer_ids: HashSet<Uuid>,
    ) {
        streamer_ids.remove(&user_id);
        let mut inner = self.0.write().unwrap_or_else(|e| e.into_inner());
        let key = (channel_id, session_id);
        if streamer_ids.is_empty() {
            inner.watching.remove(&key);
        } else {
            inner.watching.insert(key, (user_id, streamer_ids));
        }
    }

    pub(super) fn remove_session(&self, session_id: Uuid) -> bool {
        let mut inner = self.0.write().unwrap_or_else(|e| e.into_inner());
        let before_streams = inner.streams.len();
        let before_watching = inner.watching.len();
        inner.streams.retain(|(_, sid), _| *sid != session_id);
        inner.watching.retain(|(_, sid), _| *sid != session_id);
        inner.streams.len() != before_streams || inner.watching.len() != before_watching
    }

    pub(super) fn remove_channel(&self, channel_id: Uuid) -> bool {
        let mut inner = self.0.write().unwrap_or_else(|e| e.into_inner());
        let before_streams = inner.streams.len();
        let before_watching = inner.watching.len();
        inner.streams.retain(|(ch, _), _| *ch != channel_id);
        inner.watching.retain(|(ch, _), _| *ch != channel_id);
        inner.streams.len() != before_streams || inner.watching.len() != before_watching
    }

    pub(super) fn reconcile(
        &self,
        valid_voice_sessions: &HashSet<(Uuid, Uuid)>,
        sharing_sessions: &HashSet<(Uuid, Uuid)>,
        orphan_screen_sessions: &HashSet<(Uuid, Uuid)>,
        now: Instant,
    ) {
        let mut inner = self.0.write().unwrap_or_else(|e| e.into_inner());
        inner
            .watching
            .retain(|key, _| valid_voice_sessions.contains(key));
        inner.streams.retain(|key, state| {
            if sharing_sessions.contains(key) {
                state.was_sharing = true;
                true
            } else if orphan_screen_sessions.contains(key) {
                true
            } else {
                valid_voice_sessions.contains(key)
                    && !state.was_sharing
                    && now.saturating_duration_since(state.updated_at) < STARTUP_META_GRACE
            }
        });
    }

    pub(super) fn build_screen_share(
        &self,
        channel_id: Uuid,
        streamer_user_id: Uuid,
        sharing_session_ids: &[Uuid],
        lk_has_audio: bool,
        valid_voice_sessions: &HashSet<(Uuid, Uuid)>,
    ) -> VoiceScreenShare {
        let inner = self.0.read().unwrap_or_else(|e| e.into_inner());
        let mut best_meta: Option<(Instant, u64, &ScreenMeta)> = None;
        let mut preview_version = 0_u64;
        for sid in sharing_session_ids {
            let Some(state) = inner.streams.get(&(channel_id, *sid)) else {
                continue;
            };
            let version = state.preview.as_ref().map_or(0, |frame| frame.version);
            preview_version = preview_version.max(version);
            if let Some(meta) = &state.meta {
                let replace = match best_meta {
                    None => true,
                    Some((prev_time, prev_version, _)) => {
                        (state.updated_at, version) > (prev_time, prev_version)
                    }
                };
                if replace {
                    best_meta = Some((state.updated_at, version, meta));
                }
            }
        }
        let chosen_meta = best_meta.map(|(_, _, meta)| meta);
        let viewer_ids: Vec<Uuid> = inner
            .watching
            .iter()
            .filter_map(|(key, (viewer_user_id, watched))| {
                (key.0 == channel_id
                    && *viewer_user_id != streamer_user_id
                    && valid_voice_sessions.contains(key)
                    && watched.contains(&streamer_user_id))
                .then_some(*viewer_user_id)
            })
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();

        VoiceScreenShare {
            title: chosen_meta.and_then(|meta| meta.title.clone()),
            quality: chosen_meta.and_then(|meta| meta.quality.clone()),
            has_audio: lk_has_audio || chosen_meta.is_some_and(|meta| meta.has_audio),
            preview_version,
            viewer_ids,
        }
    }
}
