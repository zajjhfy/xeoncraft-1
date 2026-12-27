use protocol::activities::{
    ACTIVITY_DISCONNECT_GRACE_SECONDS, ActivityAction, ActivityActionRequest, ActivityCatalogEntry,
    ActivityCloseReason, ActivityJoinRole, ActivityKind, ActivityPayload, ActivityPhase,
    ActivitySeat, ActivityState, ActivitySummary, ChessAction, ChessColor, ChessCreateConfig,
    ChessEndReason, ChessLastMove, ChessMoveRecord, ChessOutcome, ChessPromotion,
    ChessSidePreference, ChessState, ChessTimeControlPreset, CreateActivityConfig,
    CreateActivityRequest, JoinActivityRequest, MAX_ACTIVITIES_PER_CHANNEL,
};
use protocol::admin::{
    AccessToken, AdminAction, AdminResult, AdminSnapshot, TokenKind, TokenStatus,
};
use protocol::auth::{
    AVATAR_SIZE, AccountProfile, AvatarUpdate, MAX_AVATAR_SOURCE_BYTES, MAX_BIO_LENGTH,
    MAX_DISPLAY_NAME_LENGTH, MAX_STATUS_LENGTH, MIN_AVATAR_DIMENSION, MemberSummary, RedeemRequest,
    Role, SessionGrant, UpdateProfileRequest, User,
};
use protocol::channels::{
    Bootstrap, Channel, ChannelKind, ChannelReadState, CreateChannelRequest,
    MAX_CHANNEL_NAME_LENGTH, MarkChannelReadRequest, UpdateChannelRequest,
};
use protocol::messages::{
    DEFAULT_SEARCH_LIMIT, MAX_CHANNEL_PINS, MAX_MESSAGE_BODY_BYTES, MAX_MESSAGE_IMAGE_BYTES,
    MAX_MESSAGE_IMAGES, MAX_MESSAGE_IMAGES_BYTES, MAX_MESSAGE_REACTIONS, MAX_SEARCH_FILTERS,
    MAX_SEARCH_LIMIT, MAX_SEARCH_OFFSET, MAX_SEARCH_QUERY_BYTES, Message, MessageImage,
    MessageKind, MessagePage, MessagePageQuery, MessageReaction, MessageReply, MessageSearchPage,
    MessageSearchQuery, MessageSearchSort, SendMessageRequest, SetMessageReactionRequest,
    UpdateMessageRequest,
};
use protocol::native::{
    AppIconId, AppIconPreference, AppIconShortcutRefresh, BackgroundInfo, CHECK_UPDATES_EVENT,
    ChatNotificationPayload, DesktopBootstrap, LEAVE_VOICE_EVENT, NativeError,
    NotificationAnimation, NotificationAvatarShape, NotificationCategory,
    NotificationChannelTarget, NotificationLayout, NotificationMode, NotificationMonitor,
    NotificationPosition, NotificationPresentation, NotificationTheme,
    OPEN_NOTIFICATION_CHANNEL_EVENT, ProbeResult, SCREEN_SHARE_NOTICE_EVENT,
    SCREEN_SHARE_PREVIEW_EVENT, ScreenShareNotice, ScreenSharePickerTheme, ScreenSharePreview,
    ScreenShareSelectionInfo, ServerProfile, SetupInfo, TOGGLE_DEAFEN_EVENT,
    TOGGLE_MICROPHONE_EVENT, TrayVoice, UPDATE_PROGRESS_EVENT, UpdateCheckResult, UpdateInfo,
    UpdateProgress, UpdateStage, VoiceShortcuts,
};
use protocol::realtime::{
    ActivityMode, ClientFrame, HEARTBEAT_SECONDS, PROTOCOL_CLOSED, PublicActivity, SESSION_CLOSED,
    ServerFrame, TYPING_TTL_MS,
};
use protocol::voice::{
    MAX_SCREEN_SHARE_PREVIEW_BYTES, MAX_SCREEN_SHARE_QUALITY_LENGTH, MAX_SCREEN_SHARE_TITLE_LENGTH,
    MAX_SCREEN_SHARE_WATCHING, VoiceDeafenRequest, VoiceParticipant, VoiceRoom,
    VoiceScreenMetaRequest, VoiceScreenShare, VoiceScreenWatchingRequest, VoiceSnapshot,
    VoiceToken,
};
use protocol::{ApiError, ErrorCode, ServerInfo};
use std::{env, fs, io, path::Path};
use ts_rs::TS;

fn declaration<T: TS>() -> String {
    format!("export {}", T::decl())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let check = match env::args().skip(1).collect::<Vec<_>>().as_slice() {
        [] => false,
        [arg] if arg == "--check" => true,
        _ => return Err("usage: export-ts [--check]".into()),
    };

    let directory =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../apps/desktop/ui/src/generated/protocol");
    let output = directory.join("index.ts");
    let declarations = [
        declaration::<ServerInfo>(),
        declaration::<ErrorCode>(),
        declaration::<ApiError>(),
        declaration::<RedeemRequest>(),
        declaration::<SessionGrant>(),
        declaration::<User>(),
        declaration::<MemberSummary>(),
        declaration::<Role>(),
        declaration::<AdminSnapshot>(),
        declaration::<TokenKind>(),
        declaration::<TokenStatus>(),
        declaration::<AccessToken>(),
        declaration::<AdminAction>(),
        declaration::<AdminResult>(),
        declaration::<AccountProfile>(),
        declaration::<AvatarUpdate>(),
        declaration::<UpdateProfileRequest>(),
        format!("export const AVATAR_SIZE = {AVATAR_SIZE};"),
        format!("export const MIN_AVATAR_DIMENSION = {MIN_AVATAR_DIMENSION};"),
        format!("export const MAX_AVATAR_SOURCE_BYTES = {MAX_AVATAR_SOURCE_BYTES};"),
        format!("export const MAX_DISPLAY_NAME_LENGTH = {MAX_DISPLAY_NAME_LENGTH};"),
        format!("export const MAX_STATUS_LENGTH = {MAX_STATUS_LENGTH};"),
        format!("export const MAX_BIO_LENGTH = {MAX_BIO_LENGTH};"),
        format!("export const MAX_CHANNEL_NAME_LENGTH = {MAX_CHANNEL_NAME_LENGTH};"),
        declaration::<ChannelKind>(),
        declaration::<Channel>(),
        declaration::<CreateChannelRequest>(),
        declaration::<UpdateChannelRequest>(),
        declaration::<ChannelReadState>(),
        declaration::<MarkChannelReadRequest>(),
        declaration::<Bootstrap>(),
        format!("export const MAX_MESSAGE_BODY_BYTES = {MAX_MESSAGE_BODY_BYTES};"),
        format!("export const MAX_MESSAGE_IMAGES = {MAX_MESSAGE_IMAGES};"),
        format!("export const MAX_MESSAGE_IMAGE_BYTES = {MAX_MESSAGE_IMAGE_BYTES};"),
        format!("export const MAX_MESSAGE_IMAGES_BYTES = {MAX_MESSAGE_IMAGES_BYTES};"),
        format!("export const MAX_MESSAGE_REACTIONS = {MAX_MESSAGE_REACTIONS};"),
        format!("export const MAX_CHANNEL_PINS = {MAX_CHANNEL_PINS};"),
        declaration::<MessagePageQuery>(),
        declaration::<SendMessageRequest>(),
        declaration::<UpdateMessageRequest>(),
        declaration::<SetMessageReactionRequest>(),
        declaration::<MessageImage>(),
        declaration::<MessageReaction>(),
        declaration::<MessageReply>(),
        declaration::<MessageKind>(),
        declaration::<Message>(),
        declaration::<MessagePage>(),
        format!("export const DEFAULT_SEARCH_LIMIT = {DEFAULT_SEARCH_LIMIT};"),
        format!("export const MAX_SEARCH_LIMIT = {MAX_SEARCH_LIMIT};"),
        format!("export const MAX_SEARCH_QUERY_BYTES = {MAX_SEARCH_QUERY_BYTES};"),
        format!("export const MAX_SEARCH_FILTERS = {MAX_SEARCH_FILTERS};"),
        format!("export const MAX_SEARCH_OFFSET = {MAX_SEARCH_OFFSET};"),
        declaration::<MessageSearchSort>(),
        declaration::<MessageSearchQuery>(),
        declaration::<MessageSearchPage>(),
        format!("export const MAX_SCREEN_SHARE_TITLE_LENGTH = {MAX_SCREEN_SHARE_TITLE_LENGTH};"),
        format!(
            "export const MAX_SCREEN_SHARE_QUALITY_LENGTH = {MAX_SCREEN_SHARE_QUALITY_LENGTH};"
        ),
        format!("export const MAX_SCREEN_SHARE_PREVIEW_BYTES = {MAX_SCREEN_SHARE_PREVIEW_BYTES};"),
        format!("export const MAX_SCREEN_SHARE_WATCHING = {MAX_SCREEN_SHARE_WATCHING};"),
        declaration::<VoiceToken>(),
        declaration::<VoiceDeafenRequest>(),
        declaration::<VoiceScreenShare>(),
        declaration::<VoiceScreenMetaRequest>(),
        declaration::<VoiceScreenWatchingRequest>(),
        declaration::<VoiceParticipant>(),
        declaration::<VoiceRoom>(),
        declaration::<VoiceSnapshot>(),
        format!("export const MAX_ACTIVITIES_PER_CHANNEL = {MAX_ACTIVITIES_PER_CHANNEL};"),
        format!(
            "export const ACTIVITY_DISCONNECT_GRACE_SECONDS = {ACTIVITY_DISCONNECT_GRACE_SECONDS};"
        ),
        declaration::<ActivityKind>(),
        declaration::<ActivityCatalogEntry>(),
        declaration::<ActivityPhase>(),
        declaration::<ActivityCloseReason>(),
        declaration::<ActivitySeat>(),
        declaration::<ActivitySummary>(),
        declaration::<ActivityState>(),
        declaration::<ActivityPayload>(),
        declaration::<CreateActivityConfig>(),
        declaration::<ChessCreateConfig>(),
        declaration::<CreateActivityRequest>(),
        declaration::<ActivityJoinRole>(),
        declaration::<JoinActivityRequest>(),
        declaration::<ActivityAction>(),
        declaration::<ActivityActionRequest>(),
        declaration::<ChessColor>(),
        declaration::<ChessSidePreference>(),
        declaration::<ChessTimeControlPreset>(),
        declaration::<ChessPromotion>(),
        declaration::<ChessEndReason>(),
        declaration::<ChessOutcome>(),
        declaration::<ChessLastMove>(),
        declaration::<ChessMoveRecord>(),
        declaration::<ChessState>(),
        declaration::<ChessAction>(),
        format!("export const HEARTBEAT_SECONDS = {HEARTBEAT_SECONDS};"),
        format!("export const TYPING_TTL_MS = {TYPING_TTL_MS};"),
        format!("export const SESSION_CLOSED = {SESSION_CLOSED};"),
        format!("export const PROTOCOL_CLOSED = {PROTOCOL_CLOSED};"),
        declaration::<ActivityMode>(),
        declaration::<PublicActivity>(),
        declaration::<ClientFrame>(),
        declaration::<ServerFrame>(),
        declaration::<ServerProfile>(),
        declaration::<ProbeResult>(),
        declaration::<NativeError>(),
        declaration::<SetupInfo>(),
        declaration::<DesktopBootstrap>(),
        format!("export const TOGGLE_MICROPHONE_EVENT = {TOGGLE_MICROPHONE_EVENT:?};"),
        format!("export const TOGGLE_DEAFEN_EVENT = {TOGGLE_DEAFEN_EVENT:?};"),
        format!("export const LEAVE_VOICE_EVENT = {LEAVE_VOICE_EVENT:?};"),
        format!("export const CHECK_UPDATES_EVENT = {CHECK_UPDATES_EVENT:?};"),
        format!("export const UPDATE_PROGRESS_EVENT = {UPDATE_PROGRESS_EVENT:?};"),
        declaration::<VoiceShortcuts>(),
        declaration::<BackgroundInfo>(),
        declaration::<TrayVoice>(),
        declaration::<UpdateInfo>(),
        declaration::<UpdateCheckResult>(),
        declaration::<UpdateStage>(),
        declaration::<UpdateProgress>(),
        format!("export const SCREEN_SHARE_NOTICE_EVENT = {SCREEN_SHARE_NOTICE_EVENT:?};"),
        format!("export const SCREEN_SHARE_PREVIEW_EVENT = {SCREEN_SHARE_PREVIEW_EVENT:?};"),
        format!(
            "export const OPEN_NOTIFICATION_CHANNEL_EVENT = {OPEN_NOTIFICATION_CHANNEL_EVENT:?};"
        ),
        declaration::<ScreenShareNotice>(),
        declaration::<ScreenShareSelectionInfo>(),
        declaration::<ScreenSharePreview>(),
        declaration::<ScreenSharePickerTheme>(),
        declaration::<NotificationChannelTarget>(),
        declaration::<NotificationMode>(),
        declaration::<NotificationCategory>(),
        declaration::<NotificationPosition>(),
        declaration::<NotificationMonitor>(),
        declaration::<NotificationLayout>(),
        declaration::<NotificationAnimation>(),
        declaration::<NotificationAvatarShape>(),
        declaration::<NotificationTheme>(),
        declaration::<NotificationPresentation>(),
        declaration::<ChatNotificationPayload>(),
        declaration::<AppIconId>(),
        declaration::<AppIconPreference>(),
        declaration::<AppIconShortcutRefresh>(),
    ];
    let expected = format!(
        "// Generated by export-ts.\n\n{}\n",
        declarations.join("\n\n")
    );
    if check {
        let mut files = fs::read_dir(&directory)?;
        let first = files.next().transpose()?;
        if first.as_ref().map(|entry| entry.path()).as_ref() != Some(&output)
            || files.next().is_some()
            || fs::read(&output)? != expected.as_bytes()
        {
            return Err(
                io::Error::other("generated protocol differs from Rust; run export-ts").into(),
            );
        }
    } else {
        fs::create_dir_all(&directory)?;
        fs::write(&output, expected)?;
    }
    Ok(())
}
