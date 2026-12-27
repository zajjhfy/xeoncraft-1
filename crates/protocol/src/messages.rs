use crate::auth::User;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

pub const MAX_MESSAGE_BODY_BYTES: usize = 4000;
pub const MAX_MESSAGE_IMAGES: usize = 10;
pub const MAX_MESSAGE_IMAGE_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_MESSAGE_IMAGES_BYTES: usize = 24 * 1024 * 1024;
pub const MAX_MESSAGE_REACTIONS: usize = 20;
pub const MAX_CHANNEL_PINS: usize = 50;
pub const DEFAULT_SEARCH_LIMIT: u16 = 25;
pub const MAX_SEARCH_LIMIT: u16 = 50;
pub const MAX_SEARCH_QUERY_BYTES: usize = 256;
pub const MAX_SEARCH_FILTERS: usize = 20;
pub const MAX_SEARCH_OFFSET: u32 = 100_000;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum MessageSearchSort {
    #[default]
    Newest,
    Oldest,
    Relevant,
}

#[derive(Debug, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct MessageSearchQuery {
    #[ts(optional)]
    pub q: Option<String>,
    #[ts(optional)]
    pub channel_ids: Option<String>,
    #[ts(optional)]
    pub author_ids: Option<String>,
    #[ts(optional)]
    pub sort: Option<MessageSearchSort>,
    #[ts(optional)]
    pub limit: Option<u16>,
    #[ts(optional)]
    pub offset: Option<u32>,
}

#[derive(Debug, Serialize, Deserialize, TS)]
pub struct MessageSearchPage {
    pub messages: Vec<Message>,
    pub total_count: u32,
    pub has_more: bool,
    pub next_offset: Option<u32>,
}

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reply_to_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub images: Option<Vec<String>>,
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct UpdateMessageRequest {
    pub body: String,
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct SetMessageReactionRequest {
    pub emoji: String,
    pub active: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct MessageImage {
    pub id: Uuid,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct MessageReaction {
    pub emoji: String,
    pub user_ids: Vec<Uuid>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum MessageReply {
    Available {
        id: Uuid,
        author: User,
        body: String,
    },
    Deleted {
        id: Uuid,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum MessageKind {
    PinNotice,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Message {
    pub id: Uuid,
    pub channel_id: Uuid,
    pub author: User,
    pub client_message_id: Uuid,
    pub seq: String,
    pub body: String,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub kind: Option<MessageKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub edited_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pinned_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pinned_by: Option<User>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reply_to: Option<MessageReply>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub images: Option<Vec<MessageImage>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reactions: Option<Vec<MessageReaction>>,
}

#[derive(Debug, Serialize, Deserialize, TS)]
pub struct MessagePage {
    pub messages: Vec<Message>,
    pub snapshot_seq: String,
    pub next_before: Option<String>,
    pub next_after: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub history_version: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json, to_value};

    #[test]
    fn message_wire_shapes_match_the_contract() {
        let user = User {
            id: Uuid::nil(),
            display_name: "Лена".into(),
            avatar_id: None,
        };
        let plain = Message {
            id: Uuid::nil(),
            channel_id: Uuid::nil(),
            author: user.clone(),
            client_message_id: Uuid::nil(),
            seq: "1".into(),
            body: "Привет".into(),
            created_at: "2026-12-17T00:00:00Z".into(),
            kind: None,
            edited_at: None,
            pinned_at: None,
            pinned_by: None,
            reply_to: None,
            revision: None,
            images: None,
            reactions: None,
        };
        assert_eq!(
            to_value(&plain).unwrap(),
            json!({
                "id": "00000000-0000-0000-0000-000000000000",
                "channel_id": "00000000-0000-0000-0000-000000000000",
                "author": { "id": "00000000-0000-0000-0000-000000000000", "display_name": "Лена" },
                "client_message_id": "00000000-0000-0000-0000-000000000000",
                "seq": "1",
                "body": "Привет",
                "created_at": "2026-12-17T00:00:00Z"
            })
        );
        let deleted_reply = Message {
            edited_at: Some("2026-12-17T00:01:00Z".into()),
            pinned_at: Some("2026-12-17T00:02:00Z".into()),
            pinned_by: Some(user),
            reply_to: Some(MessageReply::Deleted { id: Uuid::nil() }),
            ..plain
        };
        assert_eq!(
            to_value(&deleted_reply).unwrap()["reply_to"],
            json!({ "status": "deleted", "id": "00000000-0000-0000-0000-000000000000" })
        );
        assert!(
            from_value::<UpdateMessageRequest>(json!({ "body": "ok", "extra": true })).is_err()
        );
        let send: SendMessageRequest = from_value(json!({
            "client_message_id": "00000000-0000-0000-0000-000000000000",
            "body": "ok"
        }))
        .unwrap();
        assert_eq!(send.reply_to_id, None);
    }
}
