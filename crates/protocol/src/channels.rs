use crate::auth::AccountProfile;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ChannelKind {
    Text,
    Voice,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Channel {
    pub id: Uuid,
    pub slug: String,
    pub name: String,
    pub kind: ChannelKind,
    pub position: i32,
}

#[derive(Debug, Serialize, Deserialize, TS)]
pub struct Bootstrap {
    pub user: AccountProfile,
    pub channels: Vec<Channel>,
}
