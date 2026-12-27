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
pub const OPEN_NOTIFICATION_CHANNEL_EVENT: &str = "xeoncraft://open-notification-channel";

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
    pub custom_notifications_available: bool,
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct NotificationChannelTarget {
    pub channel_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub message_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum NotificationMode {
    Custom,
    System,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum NotificationCategory {
    Message,
    Mention,
    Reply,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum NotificationPosition {
    BottomRight,
    BottomLeft,
    TopRight,
    TopLeft,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum NotificationMonitor {
    Primary,
    AppWindow,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum NotificationLayout {
    Standard,
    Compact,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum NotificationAnimation {
    Slide,
    Fade,
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum NotificationAvatarShape {
    Rounded,
    Circle,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct NotificationTheme {
    pub dark: bool,
    pub bg: String,
    pub surface: String,
    pub raised: String,
    pub border: String,
    pub accent: String,
    pub warning: String,
    pub ink: String,
    pub text: String,
    pub body: String,
    pub muted: String,
    pub dim: String,
    pub font_family: String,
    pub radius_card: u8,
    pub radius_control: u8,
    pub radius_badge: u8,
    pub avatar_shape: NotificationAvatarShape,
    pub layout: NotificationLayout,
    pub width: u16,
    pub opacity: u8,
    pub accent_bar: bool,
    pub highlight_mentions: bool,
    pub show_avatar: bool,
    pub show_progress: bool,
    pub animation: NotificationAnimation,
    pub reduced_motion: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct NotificationPresentation {
    pub mode: NotificationMode,
    pub position: NotificationPosition,
    pub monitor: NotificationMonitor,
    pub duration_ms: u32,
    pub max_visible: u8,
    pub theme: NotificationTheme,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ChatNotificationPayload {
    pub channel_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub message_id: Option<String>,
    pub channel_name: String,
    pub author_id: String,
    pub author_name: String,
    pub body: String,
    pub category: NotificationCategory,
    pub private_mode: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub image_count: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub avatar_png_base64: Option<String>,
    pub allow_when_focused: bool,
    pub force: bool,
    pub presentation: NotificationPresentation,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json, to_value};

    fn sample_theme() -> NotificationTheme {
        NotificationTheme {
            dark: true,
            bg: "#141916".into(),
            surface: "#1b241e".into(),
            raised: "#202a22".into(),
            border: "#2b352d".into(),
            accent: "#d0f789".into(),
            warning: "#e8bd6b".into(),
            ink: "#172112".into(),
            text: "#f2f5ef".into(),
            body: "#d4dfd4".into(),
            muted: "#a5b0a5".into(),
            dim: "#95a599".into(),
            font_family: "golos".into(),
            radius_card: 12,
            radius_control: 8,
            radius_badge: 6,
            avatar_shape: NotificationAvatarShape::Rounded,
            layout: NotificationLayout::Standard,
            width: 340,
            opacity: 95,
            accent_bar: true,
            highlight_mentions: true,
            show_avatar: true,
            show_progress: true,
            animation: NotificationAnimation::Slide,
            reduced_motion: false,
        }
    }

    #[test]
    fn notification_payload_round_trips_and_rejects_unknown_fields() {
        let payload = ChatNotificationPayload {
            channel_id: "ch-1".into(),
            message_id: Some("msg-1".into()),
            channel_name: "общий".into(),
            author_id: "u-1".into(),
            author_name: "Лена".into(),
            body: "Привет!".into(),
            category: NotificationCategory::Reply,
            private_mode: false,
            image_count: Some(2),
            avatar_png_base64: None,
            allow_when_focused: true,
            force: false,
            presentation: NotificationPresentation {
                mode: NotificationMode::Custom,
                position: NotificationPosition::BottomRight,
                monitor: NotificationMonitor::AppWindow,
                duration_ms: 5000,
                max_visible: 3,
                theme: sample_theme(),
            },
        };
        let encoded = to_value(&payload).unwrap();
        assert_eq!(encoded["category"], "reply");
        assert_eq!(encoded["presentation"]["mode"], "custom");
        assert_eq!(encoded["presentation"]["position"], "bottom_right");
        assert_eq!(encoded["presentation"]["monitor"], "app_window");
        assert_eq!(encoded["presentation"]["theme"]["layout"], "standard");
        assert_eq!(encoded["presentation"]["theme"]["animation"], "slide");
        assert_eq!(encoded["presentation"]["theme"]["avatar_shape"], "rounded");
        assert!(encoded.get("avatar_png_base64").is_none());

        let decoded: ChatNotificationPayload = from_value(encoded.clone()).unwrap();
        assert_eq!(decoded, payload);

        let mut extra = encoded;
        extra["unexpected"] = json!(true);
        assert!(from_value::<ChatNotificationPayload>(extra).is_err());
    }

    #[test]
    fn notification_channel_target_and_background_info_match_contract() {
        let target = NotificationChannelTarget {
            channel_id: "ch-42".into(),
            message_id: None,
        };
        let encoded = to_value(&target).unwrap();
        assert_eq!(encoded, json!({ "channel_id": "ch-42" }));
        assert_eq!(
            from_value::<NotificationChannelTarget>(encoded).unwrap(),
            target
        );
        assert!(
            from_value::<NotificationChannelTarget>(json!({
                "channel_id": "ch-42",
                "extra": 1
            }))
            .is_err()
        );

        let bg = BackgroundInfo {
            tray_available: true,
            close_to_tray: false,
            global_shortcuts_available: true,
            custom_notifications_available: true,
            mute_shortcut: Some("Ctrl+Shift+KeyM".into()),
            deafen_shortcut: None,
        };
        let bg_json = to_value(&bg).unwrap();
        assert_eq!(bg_json["custom_notifications_available"], true);
        let decoded: BackgroundInfo = from_value(bg_json).unwrap();
        assert!(decoded.custom_notifications_available);
    }
}
