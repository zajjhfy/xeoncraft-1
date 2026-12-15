use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

#[derive(Serialize, Deserialize, TS)]
#[serde(tag = "purpose", rename_all = "snake_case", deny_unknown_fields)]
pub enum RedeemRequest {
    Registration { code: String, display_name: String },
    DeviceLogin { code: String },
}

#[derive(Serialize, Deserialize, TS)]
pub struct SessionGrant {
    pub token: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct User {
    pub id: Uuid,
    pub display_name: String,
}
