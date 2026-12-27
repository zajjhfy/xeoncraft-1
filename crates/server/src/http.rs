use crate::{
    Database, activities::ActivityManager, auth, channels, config::Config, message_images,
    messages, profiles, read_states, realtime::Realtime, voice::Voice,
};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{
        ConnectInfo, DefaultBodyLimit, FromRequest, Path, Query, Request, State,
        rejection::{JsonRejection, PathRejection, QueryRejection},
        ws::WebSocketUpgrade,
    },
    http::{Extensions, HeaderMap, HeaderValue, Method, StatusCode, Uri, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post},
};
use protocol::{
    ApiError, ErrorCode, PROTOCOL_VERSION, ServerInfo,
    auth::{
        AccountProfile, MemberSummary, RedeemRequest, SessionGrant, UpdateProfileRequest, User,
    },
    channels::{
        Bootstrap, Channel, ChannelKind, ChannelReadState, CreateChannelRequest,
        MarkChannelReadRequest, UpdateChannelRequest,
    },
    messages::{
        MAX_MESSAGE_BODY_BYTES, Message, MessagePage, MessagePageQuery, MessageSearchPage,
        MessageSearchQuery, SendMessageRequest, SetMessageReactionRequest, UpdateMessageRequest,
    },
    voice::{
        MAX_SCREEN_SHARE_PREVIEW_BYTES, VoiceDeafenRequest, VoiceScreenMetaRequest,
        VoiceScreenWatchingRequest, VoiceToken,
    },
};
use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tower_http::{
    cors::{AllowOrigin, CorsLayer},
    set_header::SetResponseHeaderLayer,
};
use uuid::Uuid;

const REDEEM_WINDOW: Duration = Duration::from_secs(60);
const MAX_RATE_BUCKETS: usize = 4096;
const PROFILE_BODY_TIMEOUT: Duration = Duration::from_secs(30);
const SEND_MESSAGE_BODY_TIMEOUT: Duration = Duration::from_secs(120);

mod activities;
mod admin;
#[cfg(test)]
mod tests;

#[derive(Clone)]
struct AppState {
    db: Arc<Database>,
    allowed_origins: Arc<[HeaderValue]>,
    trusted_caddy_ip: IpAddr,
    limiter: Arc<RedeemLimiter>,
    realtime: Realtime,
    voice: Option<Voice>,
    activities: ActivityManager,
}

pub async fn router(db: Database, config: &Config) -> anyhow::Result<Router> {
    router_with_realtime(db, config, Realtime::default()).await
}

pub async fn router_with_voice(
    db: Database,
    config: &Config,
    voice: Voice,
) -> anyhow::Result<Router> {
    router_with_voice_and_activities(db, config, voice, ActivityManager::default()).await
}

pub(crate) async fn router_with_voice_and_activities(
    db: Database,
    config: &Config,
    voice: Voice,
    activities: ActivityManager,
) -> anyhow::Result<Router> {
    let realtime = Realtime::with_voice(voice.observe(db.read_pool.clone()));
    build_router(db, config, realtime, Some(voice), activities).await
}

async fn router_with_realtime(
    db: Database,
    config: &Config,
    realtime: Realtime,
) -> anyhow::Result<Router> {
    build_router(db, config, realtime, None, ActivityManager::default()).await
}

async fn build_router(
    db: Database,
    config: &Config,
    realtime: Realtime,
    voice: Option<Voice>,
    activities: ActivityManager,
) -> anyhow::Result<Router> {
    realtime.observe_profiles(db.read_pool.clone()).await?;
    realtime.observe_typing();
    realtime.set_activity_summaries(activities.list());
    activities.spawn_ticker(realtime.clone());
    if let Some(voice) = &voice {
        let mut presence_rx = voice.observe_presence();
        let manager = activities.clone();
        let rt = realtime.clone();
        tokio::spawn(async move {
            loop {
                if presence_rx.changed().await.is_err() {
                    break;
                }
                let update = presence_rx.borrow_and_update().clone();
                if let Some(update) = update {
                    manager.sync_voice_presence(update, &rt);
                }
            }
        });
    }
    let state = AppState {
        db: Arc::new(db),
        allowed_origins: config.allowed_origins.clone().into(),
        trusted_caddy_ip: config.trusted_caddy_ip,
        limiter: Arc::new(RedeemLimiter {
            max_attempts: config.redeem_attempts,
            buckets: Mutex::default(),
        }),
        realtime,
        voice,
        activities,
    };
    let application = Router::new()
        .route(
            "/api/v1/auth/redeem",
            post(redeem).layer(DefaultBodyLimit::max(profiles::MAX_PROFILE_BODY_BYTES)),
        )
        .route("/api/v1/auth/logout", post(logout))
        .route(
            "/api/v1/admin",
            get(admin::snapshot)
                .post(admin::apply)
                .layer(DefaultBodyLimit::max(16384)),
        )
        .route("/api/v1/bootstrap", get(bootstrap))
        .route(
            "/api/v1/profile",
            post(update_profile).layer(DefaultBodyLimit::max(profiles::MAX_PROFILE_BODY_BYTES)),
        )
        .route("/api/v1/users", get(list_members))
        .route("/api/v1/users/{id}", get(read_profile))
        .route("/api/v1/avatars/{id}", get(read_avatar))
        .route("/api/v1/message-images/{id}", get(read_message_image))
        .route("/api/v1/channels", get(list_channels).post(create_channel))
        .route("/api/v1/read-states", get(list_read_states))
        .route(
            "/api/v1/channels/{channel_id}",
            patch(update_channel).delete(delete_channel),
        )
        .route(
            "/api/v1/channels/{channel_id}/read",
            post(mark_channel_read),
        )
        .route("/api/v1/ws", get(upgrade_websocket))
        .route(
            "/api/v1/channels/{channel_id}/voice-token",
            post(voice_token),
        )
        .route(
            "/api/v1/channels/{channel_id}/screen-share-token",
            post(screen_share_token),
        )
        .route(
            "/api/v1/channels/{channel_id}/voice-deafen",
            post(set_voice_deafened).layer(DefaultBodyLimit::max(256)),
        )
        .route(
            "/api/v1/channels/{channel_id}/screen-share/meta",
            post(set_screen_share_meta).layer(DefaultBodyLimit::max(1024)),
        )
        .route(
            "/api/v1/channels/{channel_id}/screen-share/preview",
            post(set_screen_share_preview)
                .layer(DefaultBodyLimit::max(MAX_SCREEN_SHARE_PREVIEW_BYTES)),
        )
        .route(
            "/api/v1/channels/{channel_id}/screen-share/preview/{user_id}",
            get(get_screen_share_preview),
        )
        .route(
            "/api/v1/channels/{channel_id}/screen-share/watching",
            post(set_screen_share_watching).layer(DefaultBodyLimit::max(2048)),
        )
        .route("/api/v1/activities", get(activities::list))
        .route(
            "/api/v1/channels/{channel_id}/activities",
            post(activities::create).layer(DefaultBodyLimit::max(4096)),
        )
        .route(
            "/api/v1/activities/{activity_id}",
            get(activities::get).delete(activities::delete),
        )
        .route(
            "/api/v1/activities/{activity_id}/join",
            post(activities::join).layer(DefaultBodyLimit::max(1024)),
        )
        .route(
            "/api/v1/activities/{activity_id}/leave",
            post(activities::leave),
        )
        .route(
            "/api/v1/activities/{activity_id}/action",
            post(activities::action).layer(DefaultBodyLimit::max(4096)),
        )
        .route(
            "/api/v1/channels/{channel_id}/messages",
            get(list_messages).merge(
                post(send_message)
                    .layer(DefaultBodyLimit::max(message_images::MAX_SEND_BODY_BYTES)),
            ),
        )
        .route(
            "/api/v1/channels/{channel_id}/messages/{message_id}",
            delete(delete_message).merge(
                patch(update_message)
                    .layer(DefaultBodyLimit::max(MAX_MESSAGE_BODY_BYTES * 6 + 512)),
            ),
        )
        .route("/api/v1/channels/{channel_id}/pins", get(list_pins))
        .route("/api/v1/messages/search", get(search_messages))
        .route(
            "/api/v1/channels/{channel_id}/messages/{message_id}/pin",
            post(pin_message).delete(unpin_message),
        )
        .route(
            "/api/v1/channels/{channel_id}/messages/{message_id}/reactions",
            post(set_message_reaction),
        )
        .route_layer(middleware::from_fn_with_state(state.clone(), verify_origin));
    Ok(Router::new()
        .merge(application)
        .route("/api/v1/server", get(server_info))
        .route("/health/ready", get(ready))
        .route(
            "/internal/livekit/webhook",
            post(livekit_webhook).layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .layer(DefaultBodyLimit::max(4096))
        .layer(SetResponseHeaderLayer::overriding(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-store"),
        ))
        .layer(
            CorsLayer::new()
                .allow_origin(AllowOrigin::list(config.allowed_origins.clone()))
                .allow_methods([Method::GET, Method::POST, Method::PATCH, Method::DELETE])
                .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE])
                .expose_headers([header::RETRY_AFTER]),
        )
        .with_state(state))
}

async fn livekit_webhook(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> StatusCode {
    let Some(voice) = state.voice else {
        return StatusCode::NOT_FOUND;
    };
    let token = single_header(&headers, header::AUTHORIZATION.as_str())
        .and_then(|value| value.to_str().ok());
    if token.is_some_and(|token| voice.handle_webhook(token, &body).is_ok()) {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::UNAUTHORIZED
    }
}

async fn verify_origin(State(state): State<AppState>, request: Request, next: Next) -> Response {
    if single_header(request.headers(), header::ORIGIN.as_str())
        .is_some_and(|origin| state.allowed_origins.contains(origin))
    {
        next.run(request).await
    } else {
        ApiFailure::new(StatusCode::FORBIDDEN, ErrorCode::OriginForbidden).into_response()
    }
}

async fn server_info(State(state): State<AppState>) -> Json<ServerInfo> {
    Json(ServerInfo {
        server_id: state.db.server_id,
        protocol_version: PROTOCOL_VERSION,
    })
}

async fn ready(State(state): State<AppState>) -> Result<StatusCode, ApiFailure> {
    sqlx::query("SELECT 1")
        .execute(&state.db.read_pool)
        .await
        .map_err(ApiFailure::internal)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn upgrade_websocket(
    State(state): State<AppState>,
    extensions: Extensions,
    headers: HeaderMap,
    uri: Uri,
    upgrade: WebSocketUpgrade,
) -> Result<Response, ApiFailure> {
    if uri.query().is_some() {
        return Err(ApiFailure::invalid_request());
    }
    let ip = extensions
        .get::<ConnectInfo<SocketAddr>>()
        .and_then(|ConnectInfo(addr)| client_ip(&headers, addr.ip(), state.trusted_caddy_ip));
    state
        .realtime
        .upgrade(
            upgrade,
            state.db.read_pool.clone(),
            state.db.pool.clone(),
            ip,
        )
        .ok_or_else(ApiFailure::unavailable)
}

async fn read_json_body<T: serde::de::DeserializeOwned>(
    request: Request,
    state: &AppState,
    limit: Duration,
) -> Result<T, ApiFailure> {
    match tokio::time::timeout(limit, Json::<T>::from_request(request, state)).await {
        Ok(Ok(Json(payload))) => Ok(payload),
        Ok(Err(_)) | Err(_) => Err(ApiFailure::invalid_request()),
    }
}

async fn redeem(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
) -> Result<Json<SessionGrant>, ApiFailure> {
    let ip = client_ip(request.headers(), peer.ip(), state.trusted_caddy_ip)
        .ok_or_else(ApiFailure::unavailable)?;
    state.limiter.check(ip)?;
    let request: RedeemRequest = read_json_body(request, &state, PROFILE_BODY_TIMEOUT).await?;
    let registration = matches!(request, RedeemRequest::Registration { .. });
    let grant = auth::redeem_with_pools(&state.db.read_pool, &state.db.pool, request)
        .await
        .map_err(|error| match error {
            auth::RedeemError::InvalidRequest => ApiFailure::invalid_request(),
            auth::RedeemError::InvalidCode => {
                ApiFailure::new(StatusCode::BAD_REQUEST, ErrorCode::CodeInvalid)
            }
            auth::RedeemError::NicknameTaken => {
                ApiFailure::new(StatusCode::CONFLICT, ErrorCode::NicknameTaken)
            }
            auth::RedeemError::InvalidAvatar => ApiFailure::invalid_avatar(),
            auth::RedeemError::Internal(error) => ApiFailure::internal(error),
        })?;
    if registration {
        state.realtime.profiles_changed();
    }
    Ok(Json(grant))
}

async fn bootstrap(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Bootstrap>, ApiFailure> {
    let identity = require_user(&state, &headers).await?;
    let user = profiles::get(&state.db.read_pool, identity.id)
        .await
        .map_err(ApiFailure::internal)?
        .ok_or_else(ApiFailure::session_invalid)?;
    let channels = channels::list(&state.db.read_pool)
        .await
        .map_err(ApiFailure::internal)?;
    let read_states = read_states::list(&state.db.read_pool, identity.id)
        .await
        .map_err(ApiFailure::internal)?;
    Ok(Json(Bootstrap {
        user,
        channels,
        read_states: Some(read_states),
    }))
}

async fn require_user(state: &AppState, headers: &HeaderMap) -> Result<User, ApiFailure> {
    auth::session_user(&state.db.read_pool, bearer(headers)?)
        .await
        .map_err(ApiFailure::internal)?
        .ok_or_else(ApiFailure::session_invalid)
}

async fn list_members(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<MemberSummary>>, ApiFailure> {
    require_user(&state, &headers).await?;
    Ok(Json(
        profiles::members(&state.db.read_pool)
            .await
            .map_err(ApiFailure::internal)?,
    ))
}

async fn read_profile(
    State(state): State<AppState>,
    headers: HeaderMap,
    path: Result<Path<Uuid>, PathRejection>,
) -> Result<Json<AccountProfile>, ApiFailure> {
    require_user(&state, &headers).await?;
    let Path(id) = path.map_err(|_| ApiFailure::invalid_request())?;
    let profile = profiles::get(&state.db.read_pool, id)
        .await
        .map_err(ApiFailure::internal)?
        .ok_or_else(|| ApiFailure::new(StatusCode::NOT_FOUND, ErrorCode::ProfileNotFound))?;
    Ok(Json(profile))
}

async fn update_profile(
    State(state): State<AppState>,
    request: Request,
) -> Result<Json<AccountProfile>, ApiFailure> {
    let token = bearer(request.headers())?.to_owned();
    require_user(&state, request.headers()).await?;
    let payload: UpdateProfileRequest =
        read_json_body(request, &state, PROFILE_BODY_TIMEOUT).await?;
    let update = profiles::ProfileUpdate::parse(payload)
        .await
        .map_err(|error| match error {
            profiles::InputError::InvalidText => ApiFailure::invalid_request(),
            profiles::InputError::InvalidAvatar => ApiFailure::invalid_avatar(),
            profiles::InputError::Internal(error) => ApiFailure::internal(error),
        })?;
    let profile = update
        .save(&state.db.pool, &token)
        .await
        .map_err(ApiFailure::internal)?
        .ok_or_else(ApiFailure::session_invalid)?;
    state.realtime.profiles_changed();
    Ok(Json(profile))
}

async fn read_avatar(
    State(state): State<AppState>,
    headers: HeaderMap,
    path: Result<Path<Uuid>, PathRejection>,
) -> Result<Response, ApiFailure> {
    require_user(&state, &headers).await?;
    let Path(id) = path.map_err(|_| ApiFailure::invalid_request())?;
    let png = profiles::avatar(&state.db.read_pool, id)
        .await
        .map_err(ApiFailure::internal)?
        .ok_or_else(|| ApiFailure::new(StatusCode::NOT_FOUND, ErrorCode::AvatarNotFound))?;
    Ok((
        [
            (header::CONTENT_TYPE, "image/png"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        png,
    )
        .into_response())
}

async fn list_channels(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<Channel>>, ApiFailure> {
    require_user(&state, &headers).await?;
    Ok(Json(
        channels::list(&state.db.read_pool)
            .await
            .map_err(ApiFailure::internal)?,
    ))
}

async fn list_read_states(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<ChannelReadState>>, ApiFailure> {
    let identity = require_user(&state, &headers).await?;
    Ok(Json(
        read_states::list(&state.db.read_pool, identity.id)
            .await
            .map_err(ApiFailure::internal)?,
    ))
}

async fn mark_channel_read(
    State(state): State<AppState>,
    path: Result<Path<Uuid>, PathRejection>,
    headers: HeaderMap,
    payload: Result<Json<MarkChannelReadRequest>, JsonRejection>,
) -> Result<Json<ChannelReadState>, ApiFailure> {
    let token = bearer(&headers)?;
    let Path(channel_id) = path.map_err(|_| ApiFailure::invalid_request())?;
    let Json(request) = payload.map_err(|_| ApiFailure::invalid_request())?;
    let outcome = read_states::mark_read(
        &state.db.read_pool,
        &state.db.pool,
        token,
        channel_id,
        request,
    )
    .await?;
    if outcome.changed {
        state
            .realtime
            .read_state_updated(outcome.user_id, outcome.read_state.clone());
    }
    Ok(Json(outcome.read_state))
}

async fn read_message_image(
    State(state): State<AppState>,
    headers: HeaderMap,
    path: Result<Path<Uuid>, PathRejection>,
) -> Result<Response, ApiFailure> {
    let token = bearer(&headers)?;
    let Path(id) = path.map_err(|_| ApiFailure::invalid_request())?;
    let (mime, contents) =
        message_images::read(&state.db.read_pool, &state.db.media_dir, token, id).await?;
    Ok((
        [
            (header::CONTENT_TYPE, mime.as_str()),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        contents,
    )
        .into_response())
}

async fn create_channel(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<CreateChannelRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<Channel>), ApiFailure> {
    let token = bearer(&headers)?;
    require_user(&state, &headers).await?;
    let Json(request) = payload.map_err(|_| ApiFailure::invalid_request())?;
    let channel = channels::create(&state.db.pool, token, request).await?;
    state.realtime.channel_created(channel.clone());
    Ok((StatusCode::CREATED, Json(channel)))
}

async fn update_channel(
    State(state): State<AppState>,
    path: Result<Path<Uuid>, PathRejection>,
    headers: HeaderMap,
    payload: Result<Json<UpdateChannelRequest>, JsonRejection>,
) -> Result<Json<Channel>, ApiFailure> {
    let token = bearer(&headers)?;
    require_user(&state, &headers).await?;
    let Path(channel_id) = path.map_err(|_| ApiFailure::invalid_request())?;
    let Json(request) = payload.map_err(|_| ApiFailure::invalid_request())?;
    let channel = channels::update(&state.db.pool, token, channel_id, request).await?;
    state.realtime.channel_updated(channel.clone());
    Ok(Json(channel))
}

async fn delete_channel(
    State(state): State<AppState>,
    path: Result<Path<Uuid>, PathRejection>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiFailure> {
    let token = bearer(&headers)?;
    require_user(&state, &headers).await?;
    let Path(channel_id) = path.map_err(|_| ApiFailure::invalid_request())?;
    let channel = channels::delete(&state.db.pool, &state.db.media_dir, token, channel_id).await?;
    state.realtime.channel_deleted(channel.id);
    if channel.kind == ChannelKind::Voice {
        state.activities.close_channel(channel.id, &state.realtime);
        if let Some(voice) = &state.voice {
            voice.close_room(channel.id);
        }
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn logout(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiFailure> {
    let token = bearer(&headers)?;
    let owner_id = auth::active_session(&state.db.read_pool, token)
        .await
        .map_err(ApiFailure::internal)?
        .map(|(_, user)| user.id);
    if let Some(session_id) = auth::logout_session(&state.db.pool, token)
        .await
        .map_err(ApiFailure::internal)?
    {
        state.realtime.revoked(vec![session_id]);
        state.activities.evict_session(session_id, &state.realtime);
        if let Some(user_id) = owner_id {
            let has_other_session = auth::sessions(&state.db.read_pool, user_id)
                .await
                .map(|rows| {
                    let now = crate::now_ms();
                    rows.iter()
                        .any(|r| r.revoked_at.is_none() && r.expires_at > now)
                })
                .unwrap_or(false);
            if !has_other_session {
                state.activities.evict_user(user_id, &state.realtime);
            }
        }
        if let Some(voice) = &state.voice {
            voice.evict_session(state.db.read_pool.clone(), session_id);
        }
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiFailure::session_invalid())
    }
}

async fn voice_token(
    State(state): State<AppState>,
    path: Result<Path<Uuid>, PathRejection>,
    headers: HeaderMap,
) -> Result<Json<VoiceToken>, ApiFailure> {
    let (channel_id, session, user) = require_voice_channel(&state, path, &headers).await?;
    let voice = state.voice.as_ref().ok_or_else(ApiFailure::unavailable)?;
    Ok(Json(
        voice
            .issue(channel_id, session, user.id, user.display_name)
            .map_err(ApiFailure::internal)?,
    ))
}

async fn set_voice_deafened(
    State(state): State<AppState>,
    path: Result<Path<Uuid>, PathRejection>,
    headers: HeaderMap,
    payload: Result<Json<VoiceDeafenRequest>, JsonRejection>,
) -> Result<StatusCode, ApiFailure> {
    let (channel_id, session, _) = require_voice_channel(&state, path, &headers).await?;
    let Json(payload) = payload.map_err(|_| ApiFailure::invalid_request())?;
    let voice = state.voice.as_ref().ok_or_else(ApiFailure::unavailable)?;
    voice
        .set_deafened(channel_id, session, payload.deafened)
        .await
        .map_err(|_| ApiFailure::unavailable())?;
    Ok(StatusCode::NO_CONTENT)
}

async fn screen_share_token(
    State(state): State<AppState>,
    path: Result<Path<Uuid>, PathRejection>,
    headers: HeaderMap,
) -> Result<Json<VoiceToken>, ApiFailure> {
    let (channel_id, session, user) = require_voice_channel(&state, path, &headers).await?;
    let voice = state.voice.as_ref().ok_or_else(ApiFailure::unavailable)?;
    let token = voice
        .issue_screen_share(channel_id, session, user.id, user.display_name)
        .await
        .map_err(|_| ApiFailure::unavailable())?
        .ok_or_else(|| ApiFailure::new(StatusCode::CONFLICT, ErrorCode::InvalidRequest))?;
    Ok(Json(token))
}

fn map_screen_state_error(error: crate::voice::ScreenStateError) -> ApiFailure {
    match error {
        crate::voice::ScreenStateError::InvalidRequest => ApiFailure::invalid_request(),
        crate::voice::ScreenStateError::NotInChannel => {
            ApiFailure::new(StatusCode::CONFLICT, ErrorCode::InvalidRequest)
        }
    }
}

async fn set_screen_share_meta(
    State(state): State<AppState>,
    path: Result<Path<Uuid>, PathRejection>,
    headers: HeaderMap,
    payload: Result<Json<VoiceScreenMetaRequest>, JsonRejection>,
) -> Result<StatusCode, ApiFailure> {
    let (channel_id, session, user) = require_voice_channel(&state, path, &headers).await?;
    let Json(payload) = payload.map_err(|_| ApiFailure::invalid_request())?;
    let voice = state.voice.as_ref().ok_or_else(ApiFailure::unavailable)?;
    voice
        .set_screen_meta(channel_id, session, user.id, payload)
        .await
        .map_err(|_| ApiFailure::unavailable())?
        .map_err(map_screen_state_error)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn set_screen_share_preview(
    State(state): State<AppState>,
    path: Result<Path<Uuid>, PathRejection>,
    headers: HeaderMap,
    bytes: Result<Bytes, axum::extract::rejection::BytesRejection>,
) -> Result<StatusCode, ApiFailure> {
    let (channel_id, session, user) = require_voice_channel(&state, path, &headers).await?;
    let content_type = single_header(&headers, header::CONTENT_TYPE.as_str())
        .and_then(|value| value.to_str().ok())
        .ok_or_else(ApiFailure::invalid_request)?
        .to_owned();
    let bytes = bytes.map_err(|_| ApiFailure::invalid_request())?;
    let voice = state.voice.as_ref().ok_or_else(ApiFailure::unavailable)?;
    voice
        .set_screen_preview(channel_id, session, user.id, content_type, bytes)
        .await
        .map_err(|_| ApiFailure::unavailable())?
        .map_err(map_screen_state_error)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn get_screen_share_preview(
    State(state): State<AppState>,
    path: Result<Path<(Uuid, Uuid)>, PathRejection>,
    headers: HeaderMap,
) -> Result<Response, ApiFailure> {
    let Path((channel_id, user_id)) = path.map_err(|_| ApiFailure::invalid_request())?;
    let _ = require_voice_channel(&state, Ok(Path(channel_id)), &headers).await?;
    let voice = state.voice.as_ref().ok_or_else(ApiFailure::unavailable)?;
    let frame = voice
        .get_screen_preview(channel_id, user_id)
        .ok_or_else(|| ApiFailure::new(StatusCode::NOT_FOUND, ErrorCode::PreviewNotFound))?;
    Ok((
        [
            (header::CONTENT_TYPE, frame.content_type),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        frame.bytes,
    )
        .into_response())
}

async fn set_screen_share_watching(
    State(state): State<AppState>,
    path: Result<Path<Uuid>, PathRejection>,
    headers: HeaderMap,
    payload: Result<Json<VoiceScreenWatchingRequest>, JsonRejection>,
) -> Result<StatusCode, ApiFailure> {
    let (channel_id, session, user) = require_voice_channel(&state, path, &headers).await?;
    let Json(payload) = payload.map_err(|_| ApiFailure::invalid_request())?;
    let voice = state.voice.as_ref().ok_or_else(ApiFailure::unavailable)?;
    voice
        .set_screen_watching(channel_id, session, user.id, payload)
        .await
        .map_err(|_| ApiFailure::unavailable())?
        .map_err(map_screen_state_error)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn require_voice_channel(
    state: &AppState,
    path: Result<Path<Uuid>, PathRejection>,
    headers: &HeaderMap,
) -> Result<(Uuid, Uuid, User), ApiFailure> {
    let (session, user) = auth::active_session(&state.db.read_pool, bearer(headers)?)
        .await
        .map_err(ApiFailure::internal)?
        .ok_or_else(ApiFailure::session_invalid)?;
    let Path(channel_id) = path.map_err(|_| ApiFailure::invalid_request())?;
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
    Ok((channel_id, session, user))
}

async fn list_messages(
    State(state): State<AppState>,
    path: Result<Path<Uuid>, PathRejection>,
    query: Result<Query<MessagePageQuery>, QueryRejection>,
    headers: HeaderMap,
) -> Result<Json<MessagePage>, ApiFailure> {
    let token = bearer(&headers)?;
    let Path(channel_id) = path.map_err(|_| ApiFailure::invalid_request())?;
    let Query(query) = query.map_err(|_| ApiFailure::invalid_request())?;
    Ok(Json(
        messages::page(&state.db.read_pool, token, channel_id, query).await?,
    ))
}

async fn search_messages(
    State(state): State<AppState>,
    query: Result<Query<MessageSearchQuery>, QueryRejection>,
    headers: HeaderMap,
) -> Result<Json<MessageSearchPage>, ApiFailure> {
    let token = bearer(&headers)?;
    let Query(query) = query.map_err(|_| ApiFailure::invalid_request())?;
    Ok(Json(
        messages::search(&state.db.read_pool, token, query).await?,
    ))
}

async fn send_message(
    State(state): State<AppState>,
    path: Result<Path<Uuid>, PathRejection>,
    request: Request,
) -> Result<(StatusCode, Json<Message>), ApiFailure> {
    let token = bearer(request.headers())?.to_owned();
    let Path(channel_id) = path.map_err(|_| ApiFailure::invalid_request())?;
    require_user(&state, request.headers()).await?;
    let payload: SendMessageRequest =
        read_json_body(request, &state, SEND_MESSAGE_BODY_TIMEOUT).await?;
    let result = match messages::send(
        &state.db.read_pool,
        &state.db.pool,
        &state.db.media_dir,
        &token,
        channel_id,
        payload,
    )
    .await?
    {
        messages::SendOutcome::Created {
            message,
            read_state,
        } => {
            let author_id = message.author.id;
            state.realtime.clear_typing_for_user(channel_id, author_id);
            state.realtime.message_created(message.clone());
            if let Some(read_state) = read_state {
                state.realtime.read_state_updated(author_id, read_state);
            }
            (StatusCode::CREATED, Json(message))
        }
        messages::SendOutcome::Existing(message) => (StatusCode::OK, Json(message)),
    };
    Ok(result)
}

async fn update_message(
    State(state): State<AppState>,
    path: Result<Path<(Uuid, Uuid)>, PathRejection>,
    request: Request,
) -> Result<Json<Message>, ApiFailure> {
    let token = bearer(request.headers())?.to_owned();
    let Path((channel_id, message_id)) = path.map_err(|_| ApiFailure::invalid_request())?;
    require_user(&state, request.headers()).await?;
    let payload: UpdateMessageRequest =
        read_json_body(request, &state, PROFILE_BODY_TIMEOUT).await?;
    let message =
        match messages::update(&state.db.pool, &token, channel_id, message_id, payload).await? {
            messages::UpdateOutcome::Updated(message) => {
                state.realtime.message_updated(message.clone());
                message
            }
            messages::UpdateOutcome::Unchanged(message) => message,
        };
    Ok(Json(message))
}

async fn delete_message(
    State(state): State<AppState>,
    path: Result<Path<(Uuid, Uuid)>, PathRejection>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiFailure> {
    let token = bearer(&headers)?;
    let Path((channel_id, message_id)) = path.map_err(|_| ApiFailure::invalid_request())?;
    messages::delete(
        &state.db.pool,
        &state.db.media_dir,
        token,
        channel_id,
        message_id,
    )
    .await?;
    state.realtime.message_deleted(channel_id, message_id);
    Ok(StatusCode::NO_CONTENT)
}

async fn set_message_reaction(
    State(state): State<AppState>,
    path: Result<Path<(Uuid, Uuid)>, PathRejection>,
    headers: HeaderMap,
    payload: Result<Json<SetMessageReactionRequest>, JsonRejection>,
) -> Result<Json<Message>, ApiFailure> {
    let token = bearer(&headers)?;
    let Path((channel_id, message_id)) = path.map_err(|_| ApiFailure::invalid_request())?;
    let Json(request) = payload.map_err(|_| ApiFailure::invalid_request())?;
    let message =
        match messages::set_reaction(&state.db.pool, token, channel_id, message_id, request).await?
        {
            messages::UpdateOutcome::Updated(message) => {
                state.realtime.message_updated(message.clone());
                message
            }
            messages::UpdateOutcome::Unchanged(message) => message,
        };
    Ok(Json(message))
}

async fn list_pins(
    State(state): State<AppState>,
    path: Result<Path<Uuid>, PathRejection>,
    headers: HeaderMap,
) -> Result<Json<Vec<Message>>, ApiFailure> {
    let token = bearer(&headers)?;
    let Path(channel_id) = path.map_err(|_| ApiFailure::invalid_request())?;
    Ok(Json(
        messages::pins(&state.db.read_pool, token, channel_id).await?,
    ))
}

async fn pin_message(
    State(state): State<AppState>,
    path: Result<Path<(Uuid, Uuid)>, PathRejection>,
    headers: HeaderMap,
) -> Result<Json<Message>, ApiFailure> {
    let token = bearer(&headers)?;
    let Path((channel_id, message_id)) = path.map_err(|_| ApiFailure::invalid_request())?;
    let messages::PinOutcome {
        message,
        notice,
        read_state,
    } = messages::pin(&state.db.pool, token, channel_id, message_id).await?;
    if let Some(notice) = notice {
        let actor_id = notice.author.id;
        state.realtime.message_updated(message.clone());
        state.realtime.message_created(notice);
        if let Some(read_state) = read_state {
            state.realtime.read_state_updated(actor_id, read_state);
        }
    }
    Ok(Json(message))
}

async fn unpin_message(
    State(state): State<AppState>,
    path: Result<Path<(Uuid, Uuid)>, PathRejection>,
    headers: HeaderMap,
) -> Result<Json<Message>, ApiFailure> {
    let token = bearer(&headers)?;
    let Path((channel_id, message_id)) = path.map_err(|_| ApiFailure::invalid_request())?;
    let message = match messages::unpin(&state.db.pool, token, channel_id, message_id).await? {
        messages::UpdateOutcome::Updated(message) => {
            state.realtime.message_updated(message.clone());
            message
        }
        messages::UpdateOutcome::Unchanged(message) => message,
    };
    Ok(Json(message))
}

fn single_header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a HeaderValue> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?;
    values.next().is_none().then_some(value)
}

fn bearer(headers: &HeaderMap) -> Result<&str, ApiFailure> {
    single_header(headers, header::AUTHORIZATION.as_str())
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .ok_or_else(ApiFailure::session_invalid)
}

fn client_ip(headers: &HeaderMap, socket_ip: IpAddr, trusted_ip: IpAddr) -> Option<IpAddr> {
    if socket_ip.to_canonical() != trusted_ip {
        return None;
    }
    single_header(headers, "x-real-ip")?
        .to_str()
        .ok()?
        .parse::<IpAddr>()
        .ok()
        .map(|ip| ip.to_canonical())
}

struct RedeemLimiter {
    max_attempts: usize,
    buckets: Mutex<HashMap<IpAddr, Bucket>>,
}

struct Bucket {
    until: Instant,
    attempts: usize,
}

impl RedeemLimiter {
    fn check(&self, ip: IpAddr) -> Result<(), ApiFailure> {
        let now = Instant::now();
        let mut buckets = self.buckets.lock().map_err(|_| ApiFailure::unavailable())?;
        if buckets.len() >= MAX_RATE_BUCKETS && !buckets.contains_key(&ip) {
            buckets.retain(|_, bucket| bucket.until > now);
            if buckets.len() >= MAX_RATE_BUCKETS {
                return Err(ApiFailure::unavailable());
            }
        }
        let fresh = || Bucket {
            until: now + REDEEM_WINDOW,
            attempts: 0,
        };
        let bucket = buckets.entry(ip).or_insert_with(fresh);
        if bucket.until <= now {
            *bucket = fresh();
        }
        if bucket.attempts >= self.max_attempts {
            let millis = (bucket.until - now).as_millis();
            return Err(ApiFailure::rate_limited(millis.div_ceil(1000).max(1) as u32));
        }
        bucket.attempts += 1;
        Ok(())
    }
}

struct ApiFailure {
    status: StatusCode,
    code: ErrorCode,
    retry_after: Option<u32>,
}

impl ApiFailure {
    fn new(status: StatusCode, code: ErrorCode) -> Self {
        Self {
            status,
            code,
            retry_after: None,
        }
    }

    fn invalid_request() -> Self {
        Self::new(StatusCode::BAD_REQUEST, ErrorCode::InvalidRequest)
    }

    fn rate_limited(retry_after: u32) -> Self {
        Self {
            retry_after: Some(retry_after),
            ..Self::new(StatusCode::TOO_MANY_REQUESTS, ErrorCode::RateLimited)
        }
    }

    fn invalid_avatar() -> Self {
        Self::new(StatusCode::BAD_REQUEST, ErrorCode::InvalidAvatar)
    }

    fn session_invalid() -> Self {
        Self::new(StatusCode::UNAUTHORIZED, ErrorCode::SessionInvalid)
    }

    fn unavailable() -> Self {
        Self::new(StatusCode::SERVICE_UNAVAILABLE, ErrorCode::Unavailable)
    }

    fn internal(error: impl std::fmt::Display) -> Self {
        tracing::error!(%error, "application operation failed");
        Self::unavailable()
    }
}

impl IntoResponse for ApiFailure {
    fn into_response(self) -> Response {
        let body = ApiError {
            code: self.code,
            retry_after: self.retry_after,
        };
        let mut result = (self.status, Json(body)).into_response();
        if let Some(seconds) = self.retry_after {
            result
                .headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from(seconds));
        }
        result
    }
}

impl From<channels::ChannelError> for ApiFailure {
    fn from(error: channels::ChannelError) -> Self {
        use channels::ChannelError;
        match error {
            ChannelError::InvalidRequest => Self::invalid_request(),
            ChannelError::InvalidSession => Self::session_invalid(),
            ChannelError::AdminRequired => {
                Self::new(StatusCode::FORBIDDEN, ErrorCode::AdminRequired)
            }
            ChannelError::ChannelNotFound => {
                Self::new(StatusCode::NOT_FOUND, ErrorCode::ChannelNotFound)
            }
            ChannelError::Internal(error) => Self::internal(error),
        }
    }
}

impl From<read_states::ReadStateError> for ApiFailure {
    fn from(error: read_states::ReadStateError) -> Self {
        use read_states::ReadStateError;
        match error {
            ReadStateError::InvalidRequest => Self::invalid_request(),
            ReadStateError::InvalidSession => Self::session_invalid(),
            ReadStateError::ChannelNotFound => {
                Self::new(StatusCode::NOT_FOUND, ErrorCode::ChannelNotFound)
            }
            ReadStateError::ChannelNotText => {
                Self::new(StatusCode::FORBIDDEN, ErrorCode::ChannelNotText)
            }
            ReadStateError::Internal(error) => Self::internal(error),
        }
    }
}

impl From<messages::MessageError> for ApiFailure {
    fn from(error: messages::MessageError) -> Self {
        use messages::MessageError;
        match error {
            MessageError::InvalidRequest => Self::invalid_request(),
            MessageError::InvalidSession => Self::session_invalid(),
            MessageError::ChannelNotFound => {
                Self::new(StatusCode::NOT_FOUND, ErrorCode::ChannelNotFound)
            }
            MessageError::ChannelNotText => {
                Self::new(StatusCode::FORBIDDEN, ErrorCode::ChannelNotText)
            }
            MessageError::MessageNotFound => {
                Self::new(StatusCode::NOT_FOUND, ErrorCode::MessageNotFound)
            }
            MessageError::Forbidden => {
                Self::new(StatusCode::FORBIDDEN, ErrorCode::MessageForbidden)
            }
            MessageError::Conflict => Self::new(StatusCode::CONFLICT, ErrorCode::MessageConflict),
            MessageError::RateLimited(seconds) => Self::rate_limited(seconds),
            MessageError::Internal(error) => Self::internal(error),
        }
    }
}
