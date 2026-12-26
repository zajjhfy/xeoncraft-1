mod livekit;
#[cfg(test)]
mod tests;

use crate::{auth, channels, now_ms, utc_iso};
use anyhow::{Context, Result, ensure};
use livekit::{LiveKit, screen_identity};
use protocol::{
    channels::ChannelKind,
    voice::{VoiceParticipant, VoiceRoom, VoiceSnapshot, VoiceToken},
};
use sqlx::SqlitePool;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    env,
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

#[derive(Clone)]
pub struct Voice {
    livekit: LiveKit,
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
        Ok(Self {
            livekit: LiveKit::new(url, key, secret)?,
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

    pub(crate) fn close_room(&self, channel: Uuid) {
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

    pub(crate) fn evict_session(&self, pool: SqlitePool, session: Uuid) {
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
        tokio::spawn(async move {
            let mut timer = interval(POLL_INTERVAL);
            timer.set_missed_tick_behavior(MissedTickBehavior::Delay);
            let mut last_available = None;
            let mut orphaned_since = HashMap::new();
            loop {
                tokio::select! {
                    () = output.closed() => break,
                    _ = timer.tick() => {}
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
        let mut current_orphans = HashSet::new();
        let rooms = channels
            .into_iter()
            .map(|channel_id| {
                let mut participants = BTreeMap::<_, VoiceParticipant>::new();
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
                    if let Some(user) = users.get(&session.id) {
                        let screen_sharing =
                            session.screen_sharing || sharing_sessions.contains(&session.id);
                        participants
                            .entry(user.id)
                            .and_modify(|participant| {
                                participant.microphone_muted &= session.microphone_muted;
                                participant.deafened &= session.deafened;
                                participant.screen_sharing |= screen_sharing;
                            })
                            .or_insert_with(|| VoiceParticipant {
                                user: user.clone(),
                                microphone_muted: session.microphone_muted,
                                deafened: session.deafened,
                                screen_sharing,
                            });
                    } else {
                        evictions.push((channel_id, session.id.to_string()));
                    }
                }
                VoiceRoom {
                    channel_id,
                    participants: participants.into_values().collect(),
                }
            })
            .collect();
        orphaned_since.retain(|key, _| current_orphans.contains(key));
        for (channel_id, session_id) in evictions {
            self.evict_participant(channel_id, session_id);
        }
        Ok(VoiceSnapshot {
            rooms,
            observed_at: Some(utc_iso(now_ms())?),
            stale: false,
        })
    }
}
