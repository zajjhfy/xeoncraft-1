use crate::auth::User;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

pub const MAX_SCREEN_SHARE_TITLE_LENGTH: usize = 120;
pub const MAX_SCREEN_SHARE_QUALITY_LENGTH: usize = 32;
pub const MAX_SCREEN_SHARE_PREVIEW_BYTES: usize = 96 * 1024;
pub const MAX_SCREEN_SHARE_WATCHING: usize = 64;

#[derive(Debug, Serialize, Deserialize, TS)]
pub struct VoiceToken {
    pub token: String,
    pub expires_at: String,
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct VoiceDeafenRequest {
    pub deafened: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct VoiceScreenShare {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub quality: Option<String>,
    #[serde(default)]
    pub has_audio: bool,
    #[serde(default)]
    #[ts(type = "number")]
    pub preview_version: u64,
    #[serde(default)]
    pub viewer_ids: Vec<Uuid>,
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct VoiceScreenMetaRequest {
    #[serde(default)]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub quality: Option<String>,
    pub has_audio: bool,
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct VoiceScreenWatchingRequest {
    pub streamer_user_ids: Vec<Uuid>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct VoiceParticipant {
    #[serde(flatten)]
    pub user: User,
    #[serde(default)]
    pub microphone_muted: bool,
    #[serde(default)]
    pub deafened: bool,
    #[serde(default)]
    pub screen_sharing: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub screen_share: Option<VoiceScreenShare>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct VoiceRoom {
    pub channel_id: Uuid,
    pub participants: Vec<VoiceParticipant>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct VoiceSnapshot {
    pub rooms: Vec<VoiceRoom>,
    pub observed_at: Option<String>,
    pub stale: bool,
}

impl VoiceSnapshot {
    pub fn unavailable() -> Self {
        Self {
            rooms: Vec::new(),
            observed_at: None,
            stale: true,
        }
    }
}
