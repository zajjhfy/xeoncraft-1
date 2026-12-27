use crate::ServerInfo;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

pub const TOGGLE_MICROPHONE_EVENT: &str = "xeoncraft://toggle-microphone";
pub const TOGGLE_DEAFEN_EVENT: &str = "xeoncraft://toggle-deafen";
pub const LEAVE_VOICE_EVENT: &str = "xeoncraft://leave-voice";
pub const CHECK_UPDATES_EVENT: &str = "xeoncraft://check-updates";
pub const UPDATE_PROGRESS_EVENT: &str = "xeoncraft://update-progress";
pub const SCREEN_SHARE_NOTICE_EVENT: &str = "xeoncraft://screen-share-notice";
pub const SCREEN_SHARE_PREVIEW_EVENT: &str = "xeoncraft://screen-share-preview";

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
    UpdateCheckFailed,
    UpdateNotAvailable,
    UpdateInstallFailed,
    UpdateBusy,
}

#[derive(Debug, Serialize, Deserialize, TS)]
pub struct SetupInfo {
    pub origin: Option<String>,
    pub main_origin: String,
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
    pub devtools_enabled: bool,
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
    pub close_to_tray: bool,
    pub global_shortcuts_available: bool,
    pub mute_shortcut: Option<String>,
    pub deafen_shortcut: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct TrayVoice {
    pub muted: bool,
    pub deafened: bool,
    #[serde(default)]
    pub speaking: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct UpdateInfo {
    pub current_version: String,
    pub version: String,
    pub notes: Option<String>,
    pub published_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub available: Option<UpdateInfo>,
    pub downloaded: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum UpdateStage {
    Downloading,
    Installing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct UpdateProgress {
    pub stage: UpdateStage,
    #[ts(type = "number")]
    pub downloaded_bytes: u64,
    #[ts(type = "number | null")]
    pub total_bytes: Option<u64>,
    pub percent: Option<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ScreenShareNotice {
    pub id: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub audio_stopped: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ScreenShareSelectionInfo {
    pub title: String,
    pub quality: String,
    pub has_audio: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ScreenSharePreview {
    pub id: String,
    pub mime: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ScreenSharePickerTheme {
    pub dark: bool,
    pub bg: String,
    pub bar: String,
    pub sidebar: String,
    pub surface: String,
    pub raised: String,
    pub border: String,
    pub selected: String,
    pub selected_border: String,
    pub accent: String,
    pub accent_hover: String,
    pub ink: String,
    pub text: String,
    pub body: String,
    pub muted: String,
    pub dim: String,
    pub radius_control: u8,
    pub radius_panel: u8,
    pub radius_card: u8,
    pub font_family: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum AppIconId {
    #[default]
    Forest,
    Contrast,
    Oled,
    Graphite,
    Midnight,
    Amber,
    LightForest,
    LightContrast,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "mode", rename_all = "kebab-case")]
pub enum AppIconPreference {
    Preset { id: AppIconId },
    Custom { bg: String, fg: String },
}

#[derive(Debug, Default, Serialize, Deserialize, TS)]
pub struct AppIconShortcutRefresh {
    pub updated: u32,
    pub failed: u32,
    pub taskbar_updated: bool,
}

impl Default for AppIconPreference {
    fn default() -> Self {
        Self::Preset {
            id: AppIconId::default(),
        }
    }
}
