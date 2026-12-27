use crate::{
    auth, channels,
    presence::Presence,
    profiles,
    typing::{Typing, TypingEvent},
};
use axum::{
    extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket, WebSocketUpgrade, close_code},
    response::Response,
};
use protocol::{
    activities::{ActivityCloseReason, ActivityState, ActivitySummary},
    auth::{AccountProfile, MemberSummary},
    channels::{Channel, ChannelReadState},
    messages::Message as ChatMessage,
    realtime::{ClientFrame, HEARTBEAT_SECONDS, PROTOCOL_CLOSED, SESSION_CLOSED, ServerFrame},
    voice::VoiceSnapshot,
};
use sqlx::SqlitePool;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    net::IpAddr,
    sync::{Arc, Mutex, RwLock},
    time::Duration,
};
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore, broadcast, watch},
    time::{Instant, MissedTickBehavior, interval_at, timeout},
};
use uuid::Uuid;

pub(crate) const MAX_PRE_AUTH_CONNECTIONS: usize = 16;
pub(crate) const MAX_PRE_AUTH_PER_IP: usize = 4;
const MAX_CONNECTIONS: usize = 256;
pub(crate) const EVENT_CAPACITY: usize = 128;
const MAX_INCOMING_BYTES: usize = 1024;
const AUTH_DEADLINE: Duration = Duration::from_secs(5);
const IO_DEADLINE: Duration = Duration::from_secs(3);
const HEARTBEAT: Duration = Duration::from_secs(HEARTBEAT_SECONDS);
const PROFILE_RECONCILE: Duration = Duration::from_secs(1);
const TYPING_RATE_BURST: u32 = 10;
const TYPING_RATE_REFILL: Duration = Duration::from_millis(500);

#[derive(Clone)]
enum RealtimeEvent {
    Broadcast(Utf8Bytes),
    Others {
        exclude_user_id: Uuid,
        payload: Utf8Bytes,
    },
    Revoked(Arc<[Uuid]>),
    User {
        user_id: Uuid,
        payload: Utf8Bytes,
    },
    ActivityUpdated {
        detail_user_ids: Arc<HashSet<Uuid>>,
        with_state: Utf8Bytes,
        summary_only: Utf8Bytes,
    },
}

struct PreAuthIpGuard {
    ip: IpAddr,
    counts: Arc<Mutex<HashMap<IpAddr, usize>>>,
}

impl Drop for PreAuthIpGuard {
    fn drop(&mut self) {
        if let Ok(mut counts) = self.counts.lock()
            && let Some(count) = counts.get_mut(&self.ip)
        {
            if *count <= 1 {
                counts.remove(&self.ip);
            } else {
                *count -= 1;
            }
        }
    }
}

#[derive(Clone)]
pub(crate) struct Realtime {
    events: broadcast::Sender<RealtimeEvent>,
    pre_auth: Arc<Semaphore>,
    pre_auth_by_ip: Arc<Mutex<HashMap<IpAddr, usize>>>,
    connections: Arc<Semaphore>,
    voice: Option<watch::Receiver<VoiceSnapshot>>,
    presence: Presence,
    typing: Typing,
    profile_changes: watch::Sender<()>,
    activities_snapshot: Arc<RwLock<Vec<ActivitySummary>>>,
}

impl Default for Realtime {
    fn default() -> Self {
        Self {
            events: broadcast::channel(EVENT_CAPACITY).0,
            pre_auth: Arc::new(Semaphore::new(MAX_PRE_AUTH_CONNECTIONS)),
            pre_auth_by_ip: Arc::new(Mutex::default()),
            connections: Arc::new(Semaphore::new(MAX_CONNECTIONS)),
            voice: None,
            presence: Presence::default(),
            typing: Typing::default(),
            profile_changes: watch::Sender::default(),
            activities_snapshot: Arc::new(RwLock::new(Vec::new())),
        }
    }
}

impl Realtime {
    pub(crate) fn with_voice(voice: watch::Receiver<VoiceSnapshot>) -> Self {
        Self {
            voice: Some(voice),
            ..Self::default()
        }
    }

    #[cfg(test)]
    pub(crate) fn with_typing_ttl(ttl: Duration) -> Self {
        Self {
            typing: Typing::with_ttl(ttl),
            ..Self::default()
        }
    }

    fn acquire_pre_auth_ip(&self, ip: IpAddr) -> Option<PreAuthIpGuard> {
        let mut counts = self.pre_auth_by_ip.lock().ok()?;
        let entry = counts.entry(ip).or_insert(0);
        if *entry >= MAX_PRE_AUTH_PER_IP {
            return None;
        }
        *entry += 1;
        Some(PreAuthIpGuard {
            ip,
            counts: self.pre_auth_by_ip.clone(),
        })
    }

    pub(crate) fn upgrade(
        &self,
        upgrade: WebSocketUpgrade,
        read_pool: SqlitePool,
        write_pool: SqlitePool,
        client_ip: Option<IpAddr>,
    ) -> Option<Response> {
        let ip_guard = match client_ip {
            Some(ip) => Some(self.acquire_pre_auth_ip(ip)?),
            None => None,
        };
        let pre_auth_permit = self.pre_auth.clone().try_acquire_owned().ok()?;
        let connections = self.connections.clone();
        let events = self.events.clone();
        let voice = self.voice.clone();
        let presence = self.presence.clone();
        let typing = self.typing.clone();
        let activities_snapshot = self.activities_snapshot.clone();
        Some(
            upgrade
                .max_frame_size(MAX_INCOMING_BYTES)
                .max_message_size(MAX_INCOMING_BYTES)
                .write_buffer_size(0)
                .max_write_buffer_size(256 * 1024)
                .on_upgrade(move |socket| async move {
                    serve(
                        socket,
                        read_pool,
                        write_pool,
                        events,
                        voice,
                        presence,
                        typing,
                        activities_snapshot,
                        connections,
                        pre_auth_permit,
                        ip_guard,
                    )
                    .await;
                }),
        )
    }

    pub(crate) fn message_created(&self, message: ChatMessage) {
        self.publish(ServerFrame::MessageCreated { message });
    }

    pub(crate) fn message_updated(&self, message: ChatMessage) {
        self.publish(ServerFrame::MessageUpdated { message });
    }

    pub(crate) fn message_deleted(&self, channel_id: Uuid, message_id: Uuid) {
        self.publish(ServerFrame::MessageDeleted {
            channel_id,
            message_id,
        });
    }

    pub(crate) fn channel_created(&self, channel: Channel) {
        self.publish(ServerFrame::ChannelCreated { channel });
    }

    pub(crate) fn channel_updated(&self, channel: Channel) {
        self.publish(ServerFrame::ChannelUpdated { channel });
    }

    pub(crate) fn channel_deleted(&self, channel_id: Uuid) {
        publish_typing(&self.events, self.typing.clear_channel(channel_id));
        self.publish(ServerFrame::ChannelDeleted { channel_id });
    }

    pub(crate) fn clear_typing_for_user(&self, channel_id: Uuid, user_id: Uuid) {
        publish_typing(
            &self.events,
            self.typing.clear_user_in_channel(channel_id, user_id),
        );
    }

    #[cfg(test)]
    pub(crate) fn typing_session_count(&self, channel_id: Uuid, user_id: Uuid) -> usize {
        self.typing.session_count(channel_id, user_id)
    }

    pub(crate) fn observe_typing(&self) {
        let mut shutdown = self.profile_changes.subscribe();
        let typing = self.typing.clone();
        let events = self.events.clone();
        tokio::spawn(async move {
            loop {
                match typing.next_expiry() {
                    None => {
                        tokio::select! {
                            _ = typing.notify().notified() => {}
                            result = shutdown.changed() => {
                                if result.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                    Some(deadline) => {
                        let deadline = tokio::time::Instant::from_std(deadline);
                        tokio::select! {
                            _ = tokio::time::sleep_until(deadline) => {
                                publish_typing(&events, typing.expire_now());
                            }
                            _ = typing.notify().notified() => {}
                            result = shutdown.changed() => {
                                if result.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        });
    }

    pub(crate) fn set_activity_summaries(&self, summaries: Vec<ActivitySummary>) {
        *self
            .activities_snapshot
            .write()
            .unwrap_or_else(|e| e.into_inner()) = summaries;
    }

    pub(crate) fn activity_updated(
        &self,
        summary: ActivitySummary,
        state: ActivityState,
        detail_user_ids: HashSet<Uuid>,
    ) {
        if self.events.receiver_count() > 0 {
            let summary_only = encode(&ServerFrame::ActivityUpdated {
                summary: summary.clone(),
                state: None,
            });
            let with_state = encode(&ServerFrame::ActivityUpdated {
                summary,
                state: Some(state),
            });
            let _ = self.events.send(RealtimeEvent::ActivityUpdated {
                detail_user_ids: Arc::new(detail_user_ids),
                with_state,
                summary_only,
            });
        }
    }

    pub(crate) fn activity_closed(
        &self,
        activity_id: Uuid,
        channel_id: Uuid,
        reason: ActivityCloseReason,
    ) {
        self.publish(ServerFrame::ActivityClosed {
            activity_id,
            channel_id,
            reason,
        });
    }

    pub(crate) fn read_state_updated(&self, user_id: Uuid, read_state: ChannelReadState) {
        if self.events.receiver_count() > 0 {
            let _ = self.events.send(RealtimeEvent::User {
                user_id,
                payload: encode(&ServerFrame::ReadStateUpdated { read_state }),
            });
        }
    }

    pub(crate) async fn observe_profiles(&self, pool: SqlitePool) -> anyhow::Result<()> {
        let mut changes = self.profile_changes.subscribe();
        let mut previous = profile_index(&pool).await?;
        let events = self.events.clone();
        let typing = self.typing.clone();
        tokio::spawn(async move {
            let mut reconcile = interval_at(Instant::now() + PROFILE_RECONCILE, PROFILE_RECONCILE);
            reconcile.set_missed_tick_behavior(MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    result = changes.changed() => {
                        if result.is_err() {
                            break;
                        }
                    }
                    _ = reconcile.tick() => {}
                }
                let current = match profile_index(&pool).await {
                    Ok(current) => current,
                    Err(error) => {
                        tracing::error!(%error, "could not reconcile member profiles");
                        continue;
                    }
                };
                for id in previous.keys().filter(|id| !current.contains_key(id)) {
                    let stopped = typing.clear_user(*id);
                    if events.receiver_count() > 0 {
                        publish_typing(&events, stopped);
                        let _ = events.send(RealtimeEvent::Broadcast(encode(
                            &ServerFrame::MemberDeleted { user_id: *id },
                        )));
                    }
                }
                if events.receiver_count() > 0 {
                    for (id, profile) in &current {
                        if previous.get(id) != Some(profile) {
                            let _ = events.send(RealtimeEvent::Broadcast(encode(
                                &ServerFrame::MemberUpdated {
                                    member: MemberSummary::from(profile),
                                    profile: Some(profile.clone()),
                                },
                            )));
                        }
                    }
                }
                previous = current;
            }
        });
        Ok(())
    }

    pub(crate) fn connected(&self) -> Vec<Uuid> {
        self.presence.connected()
    }

    pub(crate) fn revoked(&self, ids: Vec<Uuid>) {
        if !ids.is_empty() {
            let _ = self.events.send(RealtimeEvent::Revoked(ids.into()));
        }
    }

    pub(crate) fn profiles_changed(&self) {
        self.profile_changes.send_replace(());
    }

    fn publish(&self, frame: ServerFrame) {
        if self.events.receiver_count() > 0 {
            let _ = self.events.send(RealtimeEvent::Broadcast(encode(&frame)));
        }
    }
}

async fn profile_index(pool: &SqlitePool) -> anyhow::Result<BTreeMap<Uuid, AccountProfile>> {
    Ok(profiles::list(pool)
        .await?
        .into_iter()
        .map(|profile| (profile.user.id, profile))
        .collect())
}

struct TypingGuard {
    session_id: Uuid,
    user_id: Uuid,
    typing: Typing,
    events: broadcast::Sender<RealtimeEvent>,
}

impl TypingGuard {
    fn start(&self, channel_id: Uuid) {
        publish_typing(
            &self.events,
            self.typing.start(self.session_id, self.user_id, channel_id),
        );
    }

    fn stop(&self, channel_id: Uuid) {
        publish_typing(&self.events, self.typing.stop(self.session_id, channel_id));
    }
}

impl Drop for TypingGuard {
    fn drop(&mut self) {
        publish_typing(&self.events, self.typing.clear_session(self.session_id));
    }
}

struct TypingRateLimiter {
    tokens: u32,
    last_refill: Instant,
}

impl TypingRateLimiter {
    fn new() -> Self {
        Self {
            tokens: TYPING_RATE_BURST,
            last_refill: Instant::now(),
        }
    }

    fn allow(&mut self) -> bool {
        let now = Instant::now();
        let elapsed = now.duration_since(self.last_refill);
        let refilled = (elapsed.as_millis() / TYPING_RATE_REFILL.as_millis()) as u32;
        if refilled > 0 {
            self.tokens = (self.tokens + refilled).min(TYPING_RATE_BURST);
            self.last_refill += TYPING_RATE_REFILL * refilled;
        }
        if self.tokens == 0 {
            return false;
        }
        self.tokens -= 1;
        true
    }
}

fn publish_typing(events: &broadcast::Sender<RealtimeEvent>, typing_events: Vec<TypingEvent>) {
    if typing_events.is_empty() || events.receiver_count() == 0 {
        return;
    }
    for event in typing_events {
        let (exclude_user_id, frame) = match event {
            TypingEvent::Started {
                channel_id,
                user_id,
                expires_in_ms,
            } => (
                user_id,
                ServerFrame::TypingStarted {
                    channel_id,
                    user_id,
                    expires_in_ms,
                },
            ),
            TypingEvent::Stopped {
                channel_id,
                user_id,
            } => (
                user_id,
                ServerFrame::TypingStopped {
                    channel_id,
                    user_id,
                },
            ),
        };
        let _ = events.send(RealtimeEvent::Others {
            exclude_user_id,
            payload: encode(&frame),
        });
    }
}

#[allow(clippy::too_many_arguments)]
async fn serve(
    mut socket: WebSocket,
    read_pool: SqlitePool,
    write_pool: SqlitePool,
    events: broadcast::Sender<RealtimeEvent>,
    mut voice: Option<watch::Receiver<VoiceSnapshot>>,
    presence: Presence,
    typing: Typing,
    activities_snapshot: Arc<RwLock<Vec<ActivitySummary>>>,
    connections: Arc<Semaphore>,
    pre_auth_permit: OwnedSemaphorePermit,
    ip_guard: Option<PreAuthIpGuard>,
) {
    let token = match timeout(AUTH_DEADLINE, socket.recv()).await {
        Ok(Some(Ok(Message::Text(text)))) => match serde_json::from_str(&text) {
            Ok(ClientFrame::Auth { token }) => token,
            _ => return close(&mut socket, PROTOCOL_CLOSED).await,
        },
        Ok(Some(Ok(Message::Close(_))) | None) => return,
        _ => return close(&mut socket, PROTOCOL_CLOSED).await,
    };
    // Subscribe before checking the token so a racing revocation cannot be lost.
    let mut subscription = events.subscribe();
    let (session_id, user_id) = match check_session(&read_pool, &token).await {
        Ok(user_id) => user_id,
        Err(code) => return close(&mut socket, code).await,
    };
    let Ok(_auth_permit) = connections.try_acquire_owned() else {
        return close(&mut socket, close_code::AGAIN).await;
    };
    drop(pre_auth_permit);
    drop(ip_guard);

    let mut connection = match presence.connect(&read_pool, user_id).await {
        Ok(connection) => connection,
        Err(error) => {
            tracing::error!(%error, "could not load activity mode");
            return close(&mut socket, close_code::AGAIN).await;
        }
    };
    if !send(&mut socket, Message::Text(encode(&ServerFrame::Ready))).await {
        return;
    }
    let mut last_presence = connection.snapshot();
    if !send(&mut socket, Message::Text(encode(&last_presence.frame()))).await {
        return;
    }
    if let Some(voice) = &mut voice {
        let snapshot = voice.borrow_and_update().clone();
        if !send_voice(&mut socket, snapshot).await {
            return;
        }
    }
    let initial_activities = activities_snapshot
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if !send(
        &mut socket,
        Message::Text(encode(&ServerFrame::ActivitySnapshot {
            activities: initial_activities,
        })),
    )
    .await
    {
        return;
    }
    for frame in typing.active_frames_for(user_id) {
        if !send(&mut socket, Message::Text(encode(&frame))).await {
            return;
        }
    }
    let typing_guard = TypingGuard {
        session_id,
        user_id,
        typing,
        events,
    };
    let mut typing_limiter = TypingRateLimiter::new();
    let mut heartbeat = interval_at(Instant::now() + HEARTBEAT, HEARTBEAT);
    heartbeat.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut counter = 0_u64;
    let mut pending_pong = None;
    let code = loop {
        tokio::select! {
            biased;
            _ = heartbeat.tick() => {
                if let Err(code) = check_session(&read_pool, &token).await {
                    break code;
                }
                if pending_pong.is_some() {
                    break close_code::AWAY;
                }
                counter += 1;
                let id = counter.to_string();
                pending_pong = Some(id.clone());
                if !send(&mut socket, Message::Text(encode(&ServerFrame::Ping { id }))).await {
                    return;
                }
            }
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Text(text))) => match serde_json::from_str(&text) {
                    Ok(ClientFrame::Pong { id }) if pending_pong.as_ref() == Some(&id) => {
                        pending_pong = None;
                    }
                    Ok(ClientFrame::SetIdle { idle }) => connection.set_idle(idle),
                    Ok(ClientFrame::SetActivityMode { mode }) => {
                        if let Err(error) = connection.set_mode(&write_pool, mode).await {
                            tracing::error!(%error, "could not save activity mode");
                            break close_code::AGAIN;
                        }
                    }
                    Ok(ClientFrame::TypingStart { channel_id }) => {
                        if !typing_guard
                            .typing
                            .should_ignore_refresh(session_id, channel_id)
                            && typing_limiter.allow()
                        {
                            match timeout(
                                IO_DEADLINE,
                                channels::is_text_channel(&read_pool, channel_id),
                            )
                            .await
                            {
                                Ok(Ok(true)) => typing_guard.start(channel_id),
                                Ok(Ok(false)) => {}
                                Ok(Err(error)) => {
                                    tracing::warn!(%error, %channel_id, "could not validate typing channel");
                                }
                                Err(_) => {
                                    tracing::warn!(%channel_id, "timed out validating typing channel");
                                }
                            }
                        }
                    }
                    Ok(ClientFrame::TypingStop { channel_id }) => {
                        typing_guard.stop(channel_id);
                    }
                    _ => break PROTOCOL_CLOSED,
                },
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                Some(Ok(Message::Binary(_))) => break PROTOCOL_CLOSED,
                Some(Ok(Message::Close(_)) | Err(_)) | None => return,
            },
            _ = connection.changed() => {
                let snapshot = connection.snapshot();
                if snapshot != last_presence {
                    if !send(&mut socket, Message::Text(encode(&snapshot.frame()))).await {
                        return;
                    }
                    last_presence = snapshot;
                }
            }
            event = subscription.recv() => match event {
                Ok(RealtimeEvent::Revoked(ids)) => {
                    if ids.contains(&session_id) { break SESSION_CLOSED; }
                }
                Ok(RealtimeEvent::Broadcast(text)) => {
                    if !send(&mut socket, Message::Text(text)).await {
                        return;
                    }
                }
                Ok(RealtimeEvent::Others {
                    exclude_user_id,
                    payload,
                }) => {
                    if exclude_user_id != user_id && !send(&mut socket, Message::Text(payload)).await
                    {
                        return;
                    }
                }
                Ok(RealtimeEvent::User { user_id: target, payload }) => {
                    if target == user_id && !send(&mut socket, Message::Text(payload)).await {
                        return;
                    }
                }
                Ok(RealtimeEvent::ActivityUpdated {
                    detail_user_ids,
                    with_state,
                    summary_only,
                }) => {
                    let payload = if detail_user_ids.contains(&user_id) {
                        with_state
                    } else {
                        summary_only
                    };
                    if !send(&mut socket, Message::Text(payload)).await {
                        return;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => break close_code::AGAIN,
                Err(broadcast::error::RecvError::Closed) => return,
            },
            snapshot = next_snapshot(&mut voice) => {
                if let Some(snapshot) = snapshot {
                    if !send_voice(&mut socket, snapshot).await {
                        return;
                    }
                } else {
                    voice = None;
                }
            }
        }
    };
    drop(typing_guard);
    drop(connection);
    close(&mut socket, code).await;
}

async fn next_snapshot(
    voice: &mut Option<watch::Receiver<VoiceSnapshot>>,
) -> Option<VoiceSnapshot> {
    let Some(voice) = voice else {
        return std::future::pending().await;
    };
    voice.changed().await.ok()?;
    Some(voice.borrow_and_update().clone())
}

async fn send_voice(socket: &mut WebSocket, snapshot: VoiceSnapshot) -> bool {
    send(
        socket,
        Message::Text(encode(&ServerFrame::VoiceSnapshot { snapshot })),
    )
    .await
}

async fn check_session(pool: &SqlitePool, token: &str) -> Result<(Uuid, Uuid), u16> {
    match timeout(IO_DEADLINE, auth::active_session(pool, token)).await {
        Ok(Ok(Some((id, user)))) => Ok((id, user.id)),
        Ok(Ok(None)) => Err(SESSION_CLOSED),
        Ok(Err(error)) => {
            tracing::error!(%error, "websocket session check failed");
            Err(close_code::ERROR)
        }
        Err(_) => Err(close_code::AGAIN),
    }
}

fn encode(frame: &ServerFrame) -> Utf8Bytes {
    serde_json::to_string(frame)
        .expect("server frames contain only JSON-serializable fields")
        .into()
}

async fn send(socket: &mut WebSocket, message: Message) -> bool {
    matches!(timeout(IO_DEADLINE, socket.send(message)).await, Ok(Ok(())))
}

async fn close(socket: &mut WebSocket, code: u16) {
    send(
        socket,
        Message::Close(Some(CloseFrame {
            code,
            reason: "".into(),
        })),
    )
    .await;
}
