use crate::auth::{AccountProfile, Role};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

#[derive(Serialize, Deserialize, TS)]
pub struct AdminSnapshot {
    pub users: Vec<AccountProfile>,
    pub connected: Vec<Uuid>,
    pub tokens: Vec<AccessToken>,
}

#[derive(Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TokenKind {
    Registration,
    DeviceLogin,
    Session,
}

#[derive(Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TokenStatus {
    Active,
    Revoked,
    Expired,
    Used,
}

#[derive(Serialize, Deserialize, TS)]
pub struct AccessToken {
    pub id: Uuid,
    pub kind: TokenKind,
    pub user_id: Option<Uuid>,
    pub created_by: Option<Uuid>,
    pub created_at: String,
    pub expires_at: String,
    pub status: TokenStatus,
    pub use_count: u32,
    pub max_uses: u32,
}

#[derive(Serialize, Deserialize, TS)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum AdminAction {
    CreateUser {
        nickname: String,
        display_name: String,
        status: String,
        bio: String,
        role: Role,
    },
    EditUser {
        user_id: Uuid,
        display_name: String,
        status: String,
        bio: String,
    },
    SetRole {
        user_id: Uuid,
        role: Role,
    },
    Disconnect {
        user_id: Uuid,
    },
    DeleteUser {
        user_id: Uuid,
    },
    Invite {
        uses: u32,
        ttl_minutes: u32,
    },
    LoginCode {
        user_id: Uuid,
        ttl_minutes: u32,
    },
    RevokeCode {
        id: Uuid,
    },
    RevokeSession {
        id: Uuid,
    },
}

#[derive(Serialize, Deserialize, TS)]
pub struct AdminResult {
    pub secret: Option<String>,
}
