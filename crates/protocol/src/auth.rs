use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

#[derive(Serialize, Deserialize, TS)]
#[serde(tag = "purpose", rename_all = "snake_case", deny_unknown_fields)]
pub enum RedeemRequest {
    Registration {
        code: String,
        nickname: String,
        #[ts(optional)]
        display_name: Option<String>,
        #[ts(optional)]
        status: Option<String>,
        #[ts(optional)]
        bio: Option<String>,
        #[ts(optional)]
        avatar_png: Option<String>,
    },
    DeviceLogin {
        code: String,
    },
}

pub const AVATAR_SIZE: u32 = 512;
pub const MIN_AVATAR_DIMENSION: u32 = 128;
pub const MAX_AVATAR_SOURCE_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_DISPLAY_NAME_LENGTH: usize = 32;
pub const MAX_STATUS_LENGTH: usize = 80;
pub const MAX_BIO_LENGTH: usize = 500;

#[derive(Serialize, Deserialize, TS)]
pub struct SessionGrant {
    pub token: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct User {
    pub id: Uuid,
    pub display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub avatar_id: Option<Uuid>,
}

#[derive(Debug, Serialize, Deserialize, TS)]
pub struct MemberSummary {
    #[serde(flatten)]
    pub user: User,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub nickname: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub status: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Founder,
    Admin,
    Member,
}

impl Role {
    pub fn is_admin(self) -> bool {
        matches!(self, Self::Founder | Self::Admin)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Founder => "founder",
            Self::Admin => "admin",
            Self::Member => "member",
        }
    }
}

impl std::str::FromStr for Role {
    type Err = &'static str;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "founder" => Ok(Self::Founder),
            "admin" => Ok(Self::Admin),
            "member" => Ok(Self::Member),
            _ => Err("expected founder, admin or member"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AccountProfile {
    #[serde(flatten)]
    pub user: User,
    pub nickname: String,
    pub role: Role,
    pub status: Option<String>,
    pub bio: Option<String>,
}

impl From<&AccountProfile> for MemberSummary {
    fn from(profile: &AccountProfile) -> Self {
        Self {
            user: profile.user.clone(),
            nickname: Some(profile.nickname.clone()),
            status: profile.status.clone(),
        }
    }
}

#[derive(Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct UpdateProfileRequest {
    #[ts(optional)]
    pub display_name: Option<String>,
    #[ts(optional)]
    pub status: Option<String>,
    #[ts(optional)]
    pub bio: Option<String>,
    #[ts(optional)]
    pub avatar: Option<AvatarUpdate>,
}

#[derive(Serialize, Deserialize, TS)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum AvatarUpdate {
    Remove,
    Replace { png: String },
}
