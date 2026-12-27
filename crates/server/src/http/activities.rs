use super::{ApiFailure, AppState, bearer, require_user};
use crate::{activities::ActivityError, auth, channels};
use axum::{
    Json,
    body::Bytes,
    extract::{
        Path, State,
        rejection::{BytesRejection, JsonRejection, PathRejection},
    },
    http::{HeaderMap, StatusCode},
};
use protocol::{
    ErrorCode,
    activities::{
        ActivityActionRequest, ActivityState, ActivitySummary, CreateActivityRequest,
        JoinActivityRequest,
    },
    channels::ChannelKind,
};
use uuid::Uuid;

impl From<ActivityError> for ApiFailure {
    fn from(error: ActivityError) -> Self {
        match error {
            ActivityError::InvalidRequest => Self::invalid_request(),
            ActivityError::NotFound => {
                Self::new(StatusCode::NOT_FOUND, ErrorCode::ActivityNotFound)
            }
            ActivityError::Forbidden => {
                Self::new(StatusCode::FORBIDDEN, ErrorCode::ActivityForbidden)
            }
            ActivityError::Conflict => Self::new(StatusCode::CONFLICT, ErrorCode::ActivityConflict),
            ActivityError::Internal(error) => Self::internal(error),
        }
    }
}

async fn require_voice_member(
    state: &AppState,
    channel_id: Uuid,
    session_id: Uuid,
) -> Result<(), ApiFailure> {
    let voice = state.voice.as_ref().ok_or_else(ApiFailure::unavailable)?;
    let present = voice
        .is_session_in_voice_channel(channel_id, session_id)
        .await
        .map_err(|_| ApiFailure::unavailable())?;
    if !present {
        return Err(ApiFailure::new(
            StatusCode::CONFLICT,
            ErrorCode::ActivityConflict,
        ));
    }
    Ok(())
}

pub(super) async fn list(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<ActivitySummary>>, ApiFailure> {
    require_user(&state, &headers).await?;
    Ok(Json(state.activities.list()))
}

pub(super) async fn create(
    State(state): State<AppState>,
    path: Result<Path<Uuid>, PathRejection>,
    headers: HeaderMap,
    payload: Result<Json<CreateActivityRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<ActivityState>), ApiFailure> {
    let (session_id, user) = auth::active_session(&state.db.read_pool, bearer(&headers)?)
        .await
        .map_err(ApiFailure::internal)?
        .ok_or_else(ApiFailure::session_invalid)?;
    let Path(channel_id) = path.map_err(|_| ApiFailure::invalid_request())?;
    let Json(request) = payload.map_err(|_| ApiFailure::invalid_request())?;

    let channel = channels::list(&state.db.read_pool)
        .await
        .map_err(ApiFailure::internal)?
        .into_iter()
        .find(|channel| channel.id == channel_id)
        .ok_or_else(|| ApiFailure::new(StatusCode::NOT_FOUND, ErrorCode::ChannelNotFound))?;
    if channel.kind != ChannelKind::Voice {
        return Err(ApiFailure::new(
            StatusCode::FORBIDDEN,
            ErrorCode::ChannelNotVoice,
        ));
    }
    require_voice_member(&state, channel_id, session_id).await?;
    let created =
        state
            .activities
            .create(channel_id, session_id, user.id, request, &state.realtime)?;
    Ok((StatusCode::CREATED, Json(created)))
}

pub(super) async fn get(
    State(state): State<AppState>,
    path: Result<Path<Uuid>, PathRejection>,
    headers: HeaderMap,
) -> Result<Json<ActivityState>, ApiFailure> {
    let (session_id, user) = auth::active_session(&state.db.read_pool, bearer(&headers)?)
        .await
        .map_err(ApiFailure::internal)?
        .ok_or_else(ApiFailure::session_invalid)?;
    let Path(activity_id) = path.map_err(|_| ApiFailure::invalid_request())?;
    let channel_id = state
        .activities
        .channel_of(activity_id)
        .ok_or_else(|| ApiFailure::new(StatusCode::NOT_FOUND, ErrorCode::ActivityNotFound))?;
    require_voice_member(&state, channel_id, session_id).await?;
    let activity = state
        .activities
        .get(activity_id, session_id, user.id, &state.realtime)?;
    Ok(Json(activity))
}

pub(super) async fn join(
    State(state): State<AppState>,
    path: Result<Path<Uuid>, PathRejection>,
    headers: HeaderMap,
    bytes: Result<Bytes, BytesRejection>,
) -> Result<Json<ActivityState>, ApiFailure> {
    let (session_id, user) = auth::active_session(&state.db.read_pool, bearer(&headers)?)
        .await
        .map_err(ApiFailure::internal)?
        .ok_or_else(ApiFailure::session_invalid)?;
    let Path(activity_id) = path.map_err(|_| ApiFailure::invalid_request())?;
    let bytes = bytes.map_err(|_| ApiFailure::invalid_request())?;
    let request: JoinActivityRequest = if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        JoinActivityRequest::default()
    } else {
        serde_json::from_slice(&bytes).map_err(|_| ApiFailure::invalid_request())?
    };
    let channel_id = state
        .activities
        .channel_of(activity_id)
        .ok_or_else(|| ApiFailure::new(StatusCode::NOT_FOUND, ErrorCode::ActivityNotFound))?;
    require_voice_member(&state, channel_id, session_id).await?;
    let activity =
        state
            .activities
            .join(activity_id, session_id, user.id, request, &state.realtime)?;
    Ok(Json(activity))
}

pub(super) async fn leave(
    State(state): State<AppState>,
    path: Result<Path<Uuid>, PathRejection>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiFailure> {
    let (_, user) = auth::active_session(&state.db.read_pool, bearer(&headers)?)
        .await
        .map_err(ApiFailure::internal)?
        .ok_or_else(ApiFailure::session_invalid)?;
    let Path(activity_id) = path.map_err(|_| ApiFailure::invalid_request())?;
    state
        .activities
        .leave(activity_id, user.id, &state.realtime)?;
    Ok(StatusCode::NO_CONTENT)
}

pub(super) async fn action(
    State(state): State<AppState>,
    path: Result<Path<Uuid>, PathRejection>,
    headers: HeaderMap,
    payload: Result<Json<ActivityActionRequest>, JsonRejection>,
) -> Result<Json<ActivityState>, ApiFailure> {
    let (session_id, user) = auth::active_session(&state.db.read_pool, bearer(&headers)?)
        .await
        .map_err(ApiFailure::internal)?
        .ok_or_else(ApiFailure::session_invalid)?;
    let Path(activity_id) = path.map_err(|_| ApiFailure::invalid_request())?;
    let Json(request) = payload.map_err(|_| ApiFailure::invalid_request())?;
    let channel_id = state
        .activities
        .channel_of(activity_id)
        .ok_or_else(|| ApiFailure::new(StatusCode::NOT_FOUND, ErrorCode::ActivityNotFound))?;
    require_voice_member(&state, channel_id, session_id).await?;
    let activity =
        state
            .activities
            .action(activity_id, session_id, user.id, request, &state.realtime)?;
    Ok(Json(activity))
}

pub(super) async fn delete(
    State(state): State<AppState>,
    path: Result<Path<Uuid>, PathRejection>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiFailure> {
    let (user, role) = auth::session_identity(&state.db.read_pool, bearer(&headers)?)
        .await
        .map_err(ApiFailure::internal)?
        .ok_or_else(ApiFailure::session_invalid)?;
    let Path(activity_id) = path.map_err(|_| ApiFailure::invalid_request())?;
    state
        .activities
        .delete(activity_id, user.id, role.is_admin(), &state.realtime)?;
    Ok(StatusCode::NO_CONTENT)
}
