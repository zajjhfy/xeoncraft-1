use crate::auth::AccountProfile;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

pub const MAX_CHANNEL_NAME_LENGTH: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ChannelKind {
    Text,
    Voice,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Channel {
    pub id: Uuid,
    pub slug: String,
    pub name: String,
    pub kind: ChannelKind,
    pub position: i32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct CreateChannelRequest {
    pub name: String,
    pub kind: ChannelKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct UpdateChannelRequest {
    #[ts(optional)]
    pub name: Option<String>,
    #[ts(optional)]
    pub position: Option<i32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ChannelReadState {
    pub channel_id: Uuid,
    pub last_read_seq: String,
    pub latest_seq: String,
    pub unread_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub first_unread_seq: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct MarkChannelReadRequest {
    pub last_read_seq: String,
}

#[derive(Debug, Serialize, Deserialize, TS)]
pub struct Bootstrap {
    pub user: AccountProfile,
    pub channels: Vec<Channel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub read_states: Option<Vec<ChannelReadState>>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json, to_value};

    #[test]
    fn channel_requests_match_contract_and_reject_extra_fields() {
        assert_eq!(
            to_value(CreateChannelRequest {
                name: "Игры".into(),
                kind: ChannelKind::Voice,
            })
            .unwrap(),
            json!({"name": "Игры", "kind": "voice"})
        );
        assert!(
            from_value::<CreateChannelRequest>(json!({
                "name": "Общий",
                "kind": "text",
                "position": 10
            }))
            .is_err()
        );
        assert_eq!(
            from_value::<UpdateChannelRequest>(json!({"name": "Новое имя", "position": 15}))
                .unwrap(),
            UpdateChannelRequest {
                name: Some("Новое имя".into()),
                position: Some(15),
            }
        );
        assert!(
            from_value::<UpdateChannelRequest>(json!({
                "name": "Ок",
                "kind": "voice"
            }))
            .is_err()
        );
        assert_eq!(
            to_value(ChannelReadState {
                channel_id: Uuid::nil(),
                last_read_seq: "4".into(),
                latest_seq: "4".into(),
                unread_count: 0,
                first_unread_seq: None,
            })
            .unwrap(),
            json!({
                "channel_id": "00000000-0000-0000-0000-000000000000",
                "last_read_seq": "4",
                "latest_seq": "4",
                "unread_count": 0
            })
        );
        assert_eq!(
            from_value::<MarkChannelReadRequest>(json!({"last_read_seq": "15"})).unwrap(),
            MarkChannelReadRequest {
                last_read_seq: "15".into()
            }
        );
        assert!(
            from_value::<MarkChannelReadRequest>(json!({
                "last_read_seq": "15",
                "extra": true
            }))
            .is_err()
        );
    }
}
