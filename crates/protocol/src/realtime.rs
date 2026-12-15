use crate::messages::Message;
use crate::voice::VoiceSnapshot;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub const SESSION_CLOSED: u16 = 4401;
pub const PROTOCOL_CLOSED: u16 = 1002;
pub const HEARTBEAT_SECONDS: u64 = 15;

#[derive(Serialize, Deserialize, TS)]
#[serde(tag = "type", deny_unknown_fields)]
pub enum ClientFrame {
    #[serde(rename = "auth")]
    Auth { token: String },
    #[serde(rename = "pong")]
    Pong { id: String },
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(tag = "type")]
pub enum ServerFrame {
    #[serde(rename = "ready")]
    Ready,
    #[serde(rename = "message.created")]
    MessageCreated { message: Message },
    #[serde(rename = "voice.snapshot")]
    VoiceSnapshot { snapshot: VoiceSnapshot },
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
