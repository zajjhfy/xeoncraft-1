mod livekit;
mod screen_state;
#[cfg(test)]
mod tests;

use crate::{auth, channels, now_ms, utc_iso};
use anyhow::{Context, Result, ensure};
use axum::body::Bytes;
use livekit::{LiveKit, VoiceSession, screen_identity};
use protocol::{
    auth::User,
    channels::ChannelKind,
    voice::{
        VoiceParticipant, VoiceRoom, VoiceScreenMetaRequest, VoiceScreenWatchingRequest,
        VoiceSnapshot, VoiceToken,
    },
};
use screen_state::ScreenState;
pub(crate) use screen_state::{PreviewFrame, ScreenStateError};
use sqlx::SqlitePool;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    env,
    sync::{Arc, RwLock},
    time::{Duration, Instant},
};
use tokio::{
    sync::watch,
    time::{MissedTickBehavior, interval, timeout},
};
use uuid::Uuid;

const TOKEN_TTL: i64 = 120;
const POLL_INTERVAL: Duration = Duration::from_secs(3);
const POLL_TIMEOUT: Duration = Duration::from_secs(5);
const ORPHANED_SCREEN_GRACE: Duration = Duration::from_secs(12);

#[derive(Clone, Default)]
pub(crate) struct VoicePresenceUpdate {
    /// channel_id -> user_id -> active valid voice session IDs
    pub channel_users: HashMap<Uuid, HashMap<Uuid, HashSet<Uuid>>>,
    /// (channel_id, session_id) evicted because session was revoked/expired/deleted in SQLite
    pub evicted_sessions: HashSet<(Uuid, Uuid)>,
}

struct CachedPresence {
    channels: Vec<Uuid>,
    connected: HashMap<Uuid, Vec<VoiceSession>>,
    users: HashMap<Uuid, User>,
    observed_at: String,
    valid_voice_sessions: HashSet<(Uuid, Uuid)>,
}

#[derive(Clone)]
pub struct Voice {
    livekit: LiveKit,
    screen_state: ScreenState,
    state_changed: watch::Sender<u64>,
    presence_changed: watch::Sender<()>,
    presence_updates: watch::Sender<Option<VoicePresenceUpdate>>,
    cached_presence: Arc<RwLock<Option<CachedPresence>>>,
}

impl Voice {
    pub fn from_env() -> Result<Option<Self>> {
        let key = env::var("LIVEKIT_API_KEY").ok();
        let secret = env::var("LIVEKIT_API_SECRET").ok();
        match (key, secret) {
            (None, None) => Ok(None),
            (Some(key), Some(secret)) => {
                let url = env::var("LIVEKIT_ROOM_SERVICE_URL")
                    .unwrap_or_else(|_| "http://livekit:7880".into());
                Ok(Some(Self::new(&url, key, secret)?))
            }
            _ => anyhow::bail!("set both LIVEKIT_API_KEY and LIVEKIT_API_SECRET"),
        }
    }

    pub(crate) async fn set_deafened(
        &self,
        channel: Uuid,
        session: Uuid,
        deafened: bool,
    ) -> Result<()> {
        self.livekit.set_deafened(channel, session, deafened).await
    }

    pub(crate) fn new(url: &str, key: String, secret: String) -> Result<Self> {
        ensure!(
            !key.trim().is_empty() && secret.len() >= 32,
            "invalid LiveKit credentials"
        );
        let (state_changed, _) = watch::channel(0_u64);
        let (presence_changed, _) = watch::channel(());
        let (presence_updates, _) = watch::channel(None);
        Ok(Self {
            livekit: LiveKit::new(url, key, secret)?,
            screen_state: ScreenState::default(),
            state_changed,
            presence_changed,
            presence_updates,
            cached_presence: Arc::new(RwLock::new(None)),
        })
    }

    pub(crate) fn issue(
        &self,
        channel: Uuid,
        session: Uuid,
        user: Uuid,
        name: String,
    ) -> Result<VoiceToken> {
        let now = now_ms() / 1000;
        Ok(VoiceToken {
            token: self
                .livekit
                .join(channel, session, user, name, now, TOKEN_TTL),
            expires_at: utc_iso((now + TOKEN_TTL) * 1000)?,
        })
    }

    fn notify_state_changed(&self) {
        self.state_changed
            .send_modify(|version| *version = version.wrapping_add(1));
    }

    #[cfg(test)]
    pub(crate) fn handle_webhook_for_test(&self) {
        self.presence_changed.send_replace(());
    }

    pub(crate) fn handle_webhook(&self, token: &str, body: &[u8]) -> Result<()> {
        if self.livekit.is_presence_event(token, body)? {
            self.presence_changed.send_replace(());
        }
        Ok(())
    }

    pub(crate) fn close_room(&self, channel: Uuid) {
        if self.screen_state.remove_channel(channel) {
            self.notify_state_changed();
        }
        let livekit = self.livekit.clone();
        tokio::spawn(async move {
            if let Err(error) = livekit.delete_room(channel).await {
                tracing::debug!(%channel, %error, "could not delete LiveKit room for removed voice channel");
            }
        });
    }

    pub(crate) async fn issue_screen_share(
        &self,
        channel: Uuid,
        session: Uuid,
        user: Uuid,
        name: String,
    ) -> Result<Option<VoiceToken>> {
        if !self.livekit.has_voice_participant(channel, session).await? {
            return Ok(None);
        }
        let now = now_ms() / 1000;
        Ok(Some(VoiceToken {
            token: self
                .livekit
                .join_screen(channel, session, user, name, now, TOKEN_TTL),
            expires_at: utc_iso((now + TOKEN_TTL) * 1000)?,
        }))
    }

    pub(crate) fn observe_presence(&self) -> watch::Receiver<Option<VoicePresenceUpdate>> {
        self.presence_updates.subscribe()
    }

    pub(crate) async fn is_session_in_voice_channel(
        &self,
        channel: Uuid,
        session: Uuid,
    ) -> Result<bool> {
        self.is_session_in_channel(channel, session).await
    }

    #[allow(dead_code)]
    pub(crate) fn users_in_channel(&self, channel: Uuid) -> HashSet<Uuid> {
        let guard = self
            .cached_presence
            .read()
            .unwrap_or_else(|e| e.into_inner());
        let Some(presence) = guard.as_ref() else {
            return HashSet::new();
        };
        presence
            .valid_voice_sessions
            .iter()
            .filter(|(ch, _)| *ch == channel)
            .filter_map(|(_, sid)| presence.users.get(sid).map(|u| u.id))
            .collect()
    }

    async fn is_session_in_channel(&self, channel: Uuid, session: Uuid) -> Result<bool> {
        let cached = self
            .cached_presence
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .is_some_and(|presence| presence.valid_voice_sessions.contains(&(channel, session)));
        if cached {
            return Ok(true);
        }
        self.livekit.has_voice_participant(channel, session).await
    }

    pub(crate) async fn set_screen_meta(
        &self,
        channel: Uuid,
        session: Uuid,
        user: Uuid,
        request: VoiceScreenMetaRequest,
    ) -> Result<Result<(), ScreenStateError>> {
        let meta = match screen_state::validate_meta(request) {
            Ok(meta) => meta,
            Err(error) => return Ok(Err(error)),
        };
        if !self.is_session_in_channel(channel, session).await? {
            return Ok(Err(ScreenStateError::NotInChannel));
        }
        self.screen_state
            .set_meta(channel, session, user, meta, Instant::now());
        self.notify_state_changed();
        Ok(Ok(()))
    }

    pub(crate) async fn set_screen_preview(
        &self,
        channel: Uuid,
        session: Uuid,
        user: Uuid,
        content_type: String,
        bytes: Bytes,
    ) -> Result<Result<(), ScreenStateError>> {
        let validated = tokio::task::spawn_blocking(move || {
            screen_state::validate_preview(&content_type, bytes)
        })
        .await
        .context("validate screen preview")?;
        let (mime, validated_bytes) = match validated {
            Ok(pair) => pair,
            Err(error) => return Ok(Err(error)),
        };
        if !self.is_session_in_channel(channel, session).await? {
            return Ok(Err(ScreenStateError::NotInChannel));
        }
        self.screen_state.set_preview(
            channel,
            session,
            user,
            mime,
            validated_bytes,
            Instant::now(),
        );
        self.notify_state_changed();
        Ok(Ok(()))
    }

    pub(crate) fn get_screen_preview(&self, channel: Uuid, user_id: Uuid) -> Option<PreviewFrame> {
        self.screen_state.get_preview(channel, user_id)
    }

    pub(crate) async fn set_screen_watching(
        &self,
        channel: Uuid,
        session: Uuid,
        user: Uuid,
        request: VoiceScreenWatchingRequest,
    ) -> Result<Result<(), ScreenStateError>> {
        let streamer_ids = match screen_state::validate_watching(request) {
            Ok(ids) => ids,
            Err(error) => return Ok(Err(error)),
        };
        if !self.is_session_in_channel(channel, session).await? {
            return Ok(Err(ScreenStateError::NotInChannel));
        }
        self.screen_state
            .set_watching(channel, session, user, streamer_ids);
        self.notify_state_changed();
        Ok(Ok(()))
    }

    pub(crate) fn evict_session(&self, pool: SqlitePool, session: Uuid) {
        if self.screen_state.remove_session(session) {
            self.notify_state_changed();
        }
        let livekit = self.livekit.clone();
        tokio::spawn(async move {
            let channels: Vec<_> = match channels::list(&pool).await {
                Ok(channels) => channels
                    .into_iter()
                    .filter(|channel| channel.kind == ChannelKind::Voice)
                    .map(|channel| channel.id)
                    .collect(),
                Err(error) => {
                    tracing::debug!(%session, %error, "could not list voice channels to evict logged-out session");
                    return;
                }
            };
            let rooms = match livekit.rooms_with_participant(&channels, session).await {
                Ok(rooms) => rooms,
                Err(error) => {
                    tracing::debug!(%session, %error, "could not inspect LiveKit rooms to evict logged-out session");
                    return;
                }
            };
            for channel in rooms {
                for identity in [screen_identity(session), session.to_string()] {
                    if let Err(error) = livekit.remove_participant(channel, &identity).await {
                        tracing::debug!(%channel, %session, %error, "could not remove logged-out participant from LiveKit room");
                    }
                }
            }
        });
    }

    fn evict_participant(&self, channel: Uuid, identity: String) {
        let livekit = self.livekit.clone();
        tokio::spawn(async move {
            if let Err(error) = livekit.remove_participant(channel, &identity).await {
                tracing::debug!(%channel, %identity, %error, "could not remove inactive session from LiveKit room");
            }
        });
    }

    pub(crate) fn observe(&self, pool: SqlitePool) -> watch::Receiver<VoiceSnapshot> {
        let (output, snapshots) = watch::channel(VoiceSnapshot::unavailable());
        let voice = self.clone();
        let mut state_rx = voice.state_changed.subscribe();
        let mut presence_rx = voice.presence_changed.subscribe();
        tokio::spawn(async move {
            let mut timer = interval(POLL_INTERVAL);
            timer.set_missed_tick_behavior(MissedTickBehavior::Delay);
            let mut last_available = None;
            let mut orphaned_since = HashMap::new();
            loop {
                let is_state_only = tokio::select! {
                    () = output.closed() => break,
                    _ = timer.tick() => false,
                    _ = presence_rx.changed() => false,
                    changed = state_rx.changed() => {
                        if changed.is_err() {
                            break;
                        }
                        true
                    }
                };
                if is_state_only {
                    let recomputed = voice.recompute_from_cache();
                    if let Some(snapshot) = recomputed {
                        output.send_if_modified(|previous| {
                            if previous.stale {
                                return false;
                            }
                            let changed = previous.rooms != snapshot.rooms;
                            if changed {
                                *previous = snapshot;
                            }
                            changed
                        });
                    }
                    continue;
                }
                let result = timeout(
                    POLL_TIMEOUT,
                    voice.snapshot_at(&pool, &mut orphaned_since, Instant::now()),
                )
                .await;
                let available = matches!(&result, Ok(Ok(_)));
                if last_available != Some(available) {
                    if available {
                        tracing::info!("voice presence available");
                    } else {
                        tracing::warn!("voice presence unavailable");
                    }
                    last_available = Some(available);
                }
                output.send_if_modified(|previous| match result {
                    Ok(Ok(snapshot)) => {
                        let changed = previous.stale || previous.rooms != snapshot.rooms;
                        *previous = snapshot;
                        changed
                    }
                    _ if !previous.stale => {
                        previous.stale = true;
                        true
                    }
                    _ => false,
                });
            }
        });
        snapshots
    }

    fn recompute_from_cache(&self) -> Option<VoiceSnapshot> {
        let cache = self
            .cached_presence
            .read()
            .unwrap_or_else(|e| e.into_inner());
        let presence = cache.as_ref()?;
        let rooms = build_rooms(
            &presence.channels,
            &presence.connected,
            &presence.users,
            &presence.valid_voice_sessions,
            &self.screen_state,
        );
        Some(VoiceSnapshot {
            rooms,
            observed_at: Some(presence.observed_at.clone()),
            stale: false,
        })
    }

    #[cfg(test)]
    async fn snapshot(&self, pool: &SqlitePool) -> Result<VoiceSnapshot> {
        self.snapshot_at(pool, &mut HashMap::new(), Instant::now())
            .await
    }

    async fn snapshot_at(
        &self,
        pool: &SqlitePool,
        orphaned_since: &mut HashMap<(Uuid, Uuid), Instant>,
        now: Instant,
    ) -> Result<VoiceSnapshot> {
        let channels: Vec<_> = channels::list(pool)
            .await?
            .into_iter()
            .filter(|channel| channel.kind == ChannelKind::Voice)
            .map(|channel| channel.id)
            .collect();
        let connected = self
            .livekit
            .connected_sessions(&channels)
            .await
            .context("read LiveKit presence")?;
        let identities = connected
            .values()
            .flatten()
            .map(|session| session.id)
            .collect::<Vec<_>>();
        let users = auth::session_users(pool, &identities).await?;
        let mut evictions = Vec::new();
        let mut evicted_sessions = HashSet::new();
        let mut current_orphans = HashSet::new();
        let mut valid_voice_sessions = HashSet::new();
        let mut active_sharing_sessions = HashSet::new();
        for &channel_id in &channels {
            let sessions = connected
                .get(&channel_id)
                .map(Vec::as_slice)
                .unwrap_or_default();
            let voice_sessions: HashSet<_> = sessions
                .iter()
                .filter(|session| !session.screen_only)
                .map(|session| session.id)
                .collect();
            let mut sharing_sessions = HashSet::new();
            for screen in sessions.iter().filter(|session| session.screen_only) {
                if !users.contains_key(&screen.id) {
                    // Revoked, expired, or deleted sessions are evicted immediately (0s grace).
                    evictions.push((channel_id, screen_identity(screen.id)));
                } else if voice_sessions.contains(&screen.id) {
                    if screen.screen_sharing {
                        sharing_sessions.insert(screen.id);
                    }
                } else {
                    let key = (channel_id, screen.id);
                    current_orphans.insert(key);
                    let first_seen = *orphaned_since.entry(key).or_insert(now);
                    if now.saturating_duration_since(first_seen) >= ORPHANED_SCREEN_GRACE {
                        evictions.push((channel_id, screen_identity(screen.id)));
                    }
                }
            }
            for session in sessions.iter().filter(|session| !session.screen_only) {
                if users.contains_key(&session.id) {
                    valid_voice_sessions.insert((channel_id, session.id));
                    if session.screen_sharing || sharing_sessions.contains(&session.id) {
                        active_sharing_sessions.insert((channel_id, session.id));
                    }
                } else {
                    evicted_sessions.insert((channel_id, session.id));
                    evictions.push((channel_id, session.id.to_string()));
                }
            }
        }
        orphaned_since.retain(|key, _| current_orphans.contains(key));
        self.screen_state.reconcile(
            &valid_voice_sessions,
            &active_sharing_sessions,
            &current_orphans,
            now,
        );
        let observed_at = utc_iso(now_ms())?;
        let rooms = build_rooms(
            &channels,
            &connected,
            &users,
            &valid_voice_sessions,
            &self.screen_state,
        );
        let mut channel_users: HashMap<Uuid, HashMap<Uuid, HashSet<Uuid>>> = HashMap::new();
        for &(channel_id, session_id) in &valid_voice_sessions {
            if let Some(user) = users.get(&session_id) {
                channel_users
                    .entry(channel_id)
                    .or_default()
                    .entry(user.id)
                    .or_default()
                    .insert(session_id);
            }
        }
        *self
            .cached_presence
            .write()
            .unwrap_or_else(|e| e.into_inner()) = Some(CachedPresence {
            channels,
            connected,
            users,
            observed_at: observed_at.clone(),
            valid_voice_sessions,
        });
        self.presence_updates
            .send_replace(Some(VoicePresenceUpdate {
                channel_users,
                evicted_sessions,
            }));
        for (channel_id, session_id) in evictions {
            self.evict_participant(channel_id, session_id);
        }
        Ok(VoiceSnapshot {
            rooms,
            observed_at: Some(observed_at),
            stale: false,
        })
    }
}

struct ParticipantAccumulator {
    participant: VoiceParticipant,
    sharing_sessions: Vec<Uuid>,
    screen_share_audio: bool,
}

fn build_rooms(
    channels: &[Uuid],
    connected: &HashMap<Uuid, Vec<VoiceSession>>,
    users: &HashMap<Uuid, User>,
    valid_voice_sessions: &HashSet<(Uuid, Uuid)>,
    screen_state: &ScreenState,
) -> Vec<VoiceRoom> {
    channels
        .iter()
        .map(|&channel_id| {
            let mut participants = BTreeMap::<Uuid, ParticipantAccumulator>::new();
            let sessions = connected
                .get(&channel_id)
                .map(Vec::as_slice)
                .unwrap_or_default();
            let voice_sessions: HashSet<_> = sessions
                .iter()
                .filter(|session| !session.screen_only)
                .map(|session| session.id)
                .collect();
            let mut sharing_sessions = HashSet::new();
            let mut screen_audio_sessions = HashSet::new();
            for screen in sessions.iter().filter(|session| session.screen_only) {
                if users.contains_key(&screen.id) && voice_sessions.contains(&screen.id) {
                    if screen.screen_sharing {
                        sharing_sessions.insert(screen.id);
                    }
                    if screen.screen_share_audio {
                        screen_audio_sessions.insert(screen.id);
                    }
                }
            }
            for session in sessions.iter().filter(|session| !session.screen_only) {
                let Some(user) = users.get(&session.id) else {
                    continue;
                };
                let screen_sharing =
                    session.screen_sharing || sharing_sessions.contains(&session.id);
                let has_screen_audio =
                    session.screen_share_audio || screen_audio_sessions.contains(&session.id);
                let acc = participants
                    .entry(user.id)
                    .and_modify(|acc| {
                        acc.participant.microphone_muted &= session.microphone_muted;
                        acc.participant.deafened &= session.deafened;
                        acc.participant.screen_sharing |= screen_sharing;
                        acc.screen_share_audio |= has_screen_audio;
                    })
                    .or_insert_with(|| ParticipantAccumulator {
                        participant: VoiceParticipant {
                            user: user.clone(),
                            microphone_muted: session.microphone_muted,
                            deafened: session.deafened,
                            screen_sharing,
                            screen_share: None,
                        },
                        sharing_sessions: Vec::new(),
                        screen_share_audio: has_screen_audio,
                    });
                if screen_sharing {
                    acc.sharing_sessions.push(session.id);
                }
            }
            let participants = participants
                .into_values()
                .map(|mut acc| {
                    if acc.participant.screen_sharing {
                        acc.participant.screen_share = Some(screen_state.build_screen_share(
                            channel_id,
                            acc.participant.user.id,
                            &acc.sharing_sessions,
                            acc.screen_share_audio,
                            valid_voice_sessions,
                        ));
                    }
                    acc.participant
                })
                .collect();
            VoiceRoom {
                channel_id,
                participants,
            }
        })
        .collect()
}
