use crate::auth::User;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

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
pub struct VoiceParticipant {
    #[serde(flatten)]
    pub user: User,
    #[serde(default)]
    pub microphone_muted: bool,
    #[serde(default)]
    pub deafened: bool,
    #[serde(default)]
    pub screen_sharing: bool,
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
