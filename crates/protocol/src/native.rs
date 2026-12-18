use crate::ServerInfo;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

pub const TOGGLE_MICROPHONE_EVENT: &str = "xeoncraft://toggle-microphone";
pub const TOGGLE_DEAFEN_EVENT: &str = "xeoncraft://toggle-deafen";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ServerProfile {
    pub origin: String,
    pub server_id: Uuid,
}

#[derive(Debug, Serialize, Deserialize, TS)]
pub struct ProbeResult {
    pub origin: String,
    pub info: ServerInfo,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum NativeError {
    InvalidUrl,
    Unreachable,
    InvalidResponse,
    IncompatibleVersion,
    ServerChanged,
    ConfirmationRequired,
    ProfileLocked,
    SessionActive,
    CredentialStore,
    LocalSettings,
    Window,
    Notification,
}

#[derive(Debug, Serialize, Deserialize, TS)]
pub struct SetupInfo {
    pub origin: Option<String>,
    pub test_origin: String,
    pub locked: bool,
    pub startup_error: Option<NativeError>,
    pub can_return: bool,
}

#[derive(Serialize, Deserialize, TS)]
pub struct DesktopBootstrap {
    pub profile: ServerProfile,
    pub token: Option<String>,
    pub storage_unavailable: bool,
    pub can_change_server: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct VoiceShortcuts {
    pub mute: Option<String>,
    pub deafen: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, TS)]
pub struct BackgroundInfo {
    pub tray_available: bool,
    pub global_shortcuts_available: bool,
    pub mute_shortcut: Option<String>,
    pub deafen_shortcut: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct TrayMicrophone {
    pub available: bool,
    pub muted: bool,
}
