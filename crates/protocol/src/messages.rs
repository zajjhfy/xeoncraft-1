use crate::auth::User;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

pub const MAX_MESSAGE_BODY_BYTES: usize = 4000;

#[derive(Debug, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct MessagePageQuery {
    #[ts(optional)]
    pub before: Option<String>,
    #[ts(optional)]
    pub after: Option<String>,
    #[ts(optional)]
    pub until: Option<String>,
    #[ts(optional)]
    pub limit: Option<u16>,
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct SendMessageRequest {
    pub client_message_id: Uuid,
    pub body: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Message {
    pub id: Uuid,
    pub channel_id: Uuid,
    pub author: User,
    pub client_message_id: Uuid,
    pub seq: String,
    pub body: String,
    pub created_at: String,
}

#[derive(Debug, Serialize, Deserialize, TS)]
pub struct MessagePage {
    pub messages: Vec<Message>,
    pub snapshot_seq: String,
    pub next_before: Option<String>,
    pub next_after: Option<String>,
}
