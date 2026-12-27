pub mod activities;
pub mod admin;
pub mod auth;
pub mod channels;
pub mod messages;
pub mod native;
pub mod realtime;
pub mod voice;

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

pub const PROTOCOL_VERSION: u16 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ServerInfo {
    pub server_id: Uuid,
    pub protocol_version: u16,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    InvalidRequest,
    CodeInvalid,
    NicknameTaken,
    InvalidAvatar,
    ProfileNotFound,
    AvatarNotFound,
    PreviewNotFound,
    SessionInvalid,
    AdminRequired,
    FounderRequired,
    ProtectedAccount,
    TokenNotFound,
    OriginForbidden,
    ChannelNotFound,
    ChannelNotText,
    ChannelNotVoice,
    MessageNotFound,
    MessageForbidden,
    MessageConflict,
    ActivityNotFound,
    ActivityForbidden,
    ActivityConflict,
    RateLimited,
    Unavailable,
}

#[derive(Debug, Serialize, Deserialize, TS)]
pub struct ApiError {
    pub code: ErrorCode,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub retry_after: Option<u32>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::RedeemRequest;
    use serde_json::{from_value, json, to_value};

    #[test]
    fn wire_shapes_match_the_contract() {
        let info = ServerInfo {
            server_id: Uuid::nil(),
            protocol_version: PROTOCOL_VERSION,
        };
        assert_eq!(
            to_value(info).unwrap(),
            json!({"server_id": "00000000-0000-0000-0000-000000000000", "protocol_version": 1})
        );
        assert!(
            from_value::<ServerInfo>(json!({
                "server_id": "00000000-0000-0000-0000-000000000000",
                "protocol_version": 1,
                "unexpected": true
            }))
            .is_err()
        );
        assert_eq!(
            to_value(RedeemRequest::DeviceLogin {
                code: "example".into()
            })
            .unwrap(),
            json!({"purpose": "device_login", "code": "example"})
        );
        assert_eq!(
            to_value(ApiError {
                code: ErrorCode::CodeInvalid,
                retry_after: None,
            })
            .unwrap(),
            json!({"code": "CODE_INVALID"})
        );
    }
}
