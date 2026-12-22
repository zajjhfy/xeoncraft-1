use crate::auth::{AccountProfile, MemberSummary};
use crate::channels::{Channel, ChannelReadState};
use crate::messages::Message;
use crate::voice::VoiceSnapshot;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use ts_rs::TS;
use uuid::Uuid;

pub const SESSION_CLOSED: u16 = 4401;
pub const PROTOCOL_CLOSED: u16 = 1002;
pub const HEARTBEAT_SECONDS: u64 = 15;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ActivityMode {
    #[default]
    Online,
    Invisible,
    DoNotDisturb,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum PublicActivity {
    Online,
    Away,
    DoNotDisturb,
}

#[derive(Serialize, Deserialize, TS)]
#[serde(tag = "type", deny_unknown_fields)]
pub enum ClientFrame {
    #[serde(rename = "auth")]
    Auth { token: String },
    #[serde(rename = "pong")]
    Pong { id: String },
    #[serde(rename = "presence.set_mode")]
    SetActivityMode { mode: ActivityMode },
    #[serde(rename = "presence.set_idle")]
    SetIdle { idle: bool },
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(tag = "type")]
pub enum ServerFrame {
    #[serde(rename = "ready")]
    Ready,
    #[serde(rename = "message.created")]
    MessageCreated { message: Message },
    #[serde(rename = "message.updated")]
    MessageUpdated { message: Message },
    #[serde(rename = "message.deleted")]
    MessageDeleted { channel_id: Uuid, message_id: Uuid },
    #[serde(rename = "channel.created")]
    ChannelCreated { channel: Channel },
    #[serde(rename = "channel.updated")]
    ChannelUpdated { channel: Channel },
    #[serde(rename = "channel.deleted")]
    ChannelDeleted { channel_id: Uuid },
    #[serde(rename = "read_state.updated")]
    ReadStateUpdated { read_state: ChannelReadState },
    #[serde(rename = "member.deleted")]
    MemberDeleted { user_id: Uuid },
    #[serde(rename = "member.updated")]
    MemberUpdated {
        member: MemberSummary,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        profile: Option<AccountProfile>,
    },
    #[serde(rename = "voice.snapshot")]
    VoiceSnapshot { snapshot: VoiceSnapshot },
    #[serde(rename = "presence.snapshot")]
    PresenceSnapshot {
        online_user_ids: Vec<Uuid>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        activity: Option<BTreeMap<Uuid, PublicActivity>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        own_mode: Option<ActivityMode>,
    },
    #[serde(rename = "ping")]
    Ping { id: String },
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json, to_value};

    #[test]
    fn frames_use_tagged_json_and_string_heartbeat_ids() {
        assert_eq!(
            to_value(ServerFrame::Ready).unwrap(),
            json!({"type": "ready"})
        );
        assert_eq!(
            to_value(ServerFrame::Ping { id: "1".into() }).unwrap(),
            json!({"type": "ping", "id": "1"})
        );
        assert_eq!(
            to_value(ServerFrame::PresenceSnapshot {
                online_user_ids: vec![Uuid::nil()],
                activity: None,
                own_mode: None,
            })
            .unwrap(),
            json!({"type": "presence.snapshot", "online_user_ids": ["00000000-0000-0000-0000-000000000000"]})
        );
        assert_eq!(
            to_value(ServerFrame::ChannelCreated {
                channel: Channel {
                    id: Uuid::nil(),
                    slug: "text-00000000000000000000000000000000".into(),
                    name: "Новости".into(),
                    kind: crate::channels::ChannelKind::Text,
                    position: 30,
                }
            })
            .unwrap(),
            json!({
                "type": "channel.created",
                "channel": {
                    "id": "00000000-0000-0000-0000-000000000000",
                    "slug": "text-00000000000000000000000000000000",
                    "name": "Новости",
                    "kind": "text",
                    "position": 30
                }
            })
        );
        assert_eq!(
            to_value(ServerFrame::ChannelUpdated {
                channel: Channel {
                    id: Uuid::nil(),
                    slug: "text-00000000000000000000000000000000".into(),
                    name: "Новое".into(),
                    kind: crate::channels::ChannelKind::Text,
                    position: 5,
                }
            })
            .unwrap(),
            json!({
                "type": "channel.updated",
                "channel": {
                    "id": "00000000-0000-0000-0000-000000000000",
                    "slug": "text-00000000000000000000000000000000",
                    "name": "Новое",
                    "kind": "text",
                    "position": 5
                }
            })
        );
        assert_eq!(
            to_value(ServerFrame::ChannelDeleted {
                channel_id: Uuid::nil()
            })
            .unwrap(),
            json!({
                "type": "channel.deleted",
                "channel_id": "00000000-0000-0000-0000-000000000000"
            })
        );
        assert_eq!(
            to_value(ServerFrame::ReadStateUpdated {
                read_state: ChannelReadState {
                    channel_id: Uuid::nil(),
                    last_read_seq: "10".into(),
                    latest_seq: "12".into(),
                    unread_count: 2,
                    first_unread_seq: Some("11".into()),
                }
            })
            .unwrap(),
            json!({
                "type": "read_state.updated",
                "read_state": {
                    "channel_id": "00000000-0000-0000-0000-000000000000",
                    "last_read_seq": "10",
                    "latest_seq": "12",
                    "unread_count": 2,
                    "first_unread_seq": "11"
                }
            })
        );
        assert_eq!(
            to_value(ServerFrame::MessageDeleted {
                channel_id: Uuid::nil(),
                message_id: Uuid::nil(),
            })
            .unwrap(),
            json!({
                "type": "message.deleted",
                "channel_id": "00000000-0000-0000-0000-000000000000",
                "message_id": "00000000-0000-0000-0000-000000000000"
            })
        );
        assert!(matches!(
            from_value::<ClientFrame>(json!({"type": "auth", "token": "test"})).unwrap(),
            ClientFrame::Auth { token } if token == "test"
        ));
        assert!(from_value::<ClientFrame>(json!({"type": "pong", "id": 1})).is_err());
        assert!(
            from_value::<ClientFrame>(json!({"type": "pong", "id": "1", "extra": true})).is_err()
        );
    }
}
