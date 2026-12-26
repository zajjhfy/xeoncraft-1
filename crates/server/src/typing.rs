use protocol::realtime::{ServerFrame, TYPING_TTL_MS};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::Notify;
use uuid::Uuid;

const DEFAULT_TTL: Duration = Duration::from_millis(TYPING_TTL_MS as u64);
const DEFAULT_REFRESH_COOLDOWN: Duration = Duration::from_secs(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TypingEvent {
    Started {
        channel_id: Uuid,
        user_id: Uuid,
        expires_in_ms: u32,
    },
    Stopped {
        channel_id: Uuid,
        user_id: Uuid,
    },
}

#[derive(Clone, Copy)]
struct SessionEntry {
    channel_id: Uuid,
    user_id: Uuid,
    expires_at: Instant,
    last_broadcast_at: Instant,
}

#[derive(Clone, Copy)]
struct ActiveUser {
    first_started_at: Instant,
    last_broadcast_at: Instant,
}

#[derive(Default)]
struct State {
    sessions: HashMap<Uuid, SessionEntry>,
    active_users: HashMap<(Uuid, Uuid), ActiveUser>,
}

struct TypingInner {
    state: Mutex<State>,
    notify: Notify,
    ttl: Duration,
    refresh_cooldown: Duration,
}

#[derive(Clone)]
pub(crate) struct Typing {
    inner: Arc<TypingInner>,
}

impl Default for Typing {
    fn default() -> Self {
        Self::new(DEFAULT_TTL, DEFAULT_REFRESH_COOLDOWN)
    }
}

impl Typing {
    fn new(ttl: Duration, refresh_cooldown: Duration) -> Self {
        Self {
            inner: Arc::new(TypingInner {
                state: Mutex::default(),
                notify: Notify::new(),
                ttl,
                refresh_cooldown,
            }),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_ttl(ttl: Duration) -> Self {
        let cooldown = if ttl < DEFAULT_REFRESH_COOLDOWN {
            Duration::ZERO
        } else {
            DEFAULT_REFRESH_COOLDOWN
        };
        Self::new(ttl, cooldown)
    }

    fn ttl_ms(&self) -> u32 {
        self.inner.ttl.as_millis().clamp(1, u32::MAX as u128) as u32
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.inner.state.lock().expect("typing state lock poisoned")
    }

    pub(crate) fn notify(&self) -> &Notify {
        &self.inner.notify
    }

    pub(crate) fn should_ignore_refresh(&self, session_id: Uuid, channel_id: Uuid) -> bool {
        let now = Instant::now();
        let state = self.lock();
        matches!(
            state.sessions.get(&session_id),
            Some(entry)
                if entry.channel_id == channel_id
                    && entry.expires_at > now
                    && now.saturating_duration_since(entry.last_broadcast_at)
                        < self.inner.refresh_cooldown
        )
    }

    pub(crate) fn start(
        &self,
        session_id: Uuid,
        user_id: Uuid,
        channel_id: Uuid,
    ) -> Vec<TypingEvent> {
        let now = Instant::now();
        let events = {
            let mut state = self.lock();
            let mut events = expire_locked(&mut state, now);

            if let Some(existing) = state.sessions.get_mut(&session_id)
                && existing.channel_id == channel_id
            {
                if now.saturating_duration_since(existing.last_broadcast_at)
                    < self.inner.refresh_cooldown
                {
                    return events;
                }
                existing.expires_at = now + self.inner.ttl;
                existing.last_broadcast_at = now;
                if let Some(active) = state.active_users.get_mut(&(channel_id, user_id))
                    && now.saturating_duration_since(active.last_broadcast_at)
                        >= self.inner.refresh_cooldown
                {
                    active.last_broadcast_at = now;
                    events.push(TypingEvent::Started {
                        channel_id,
                        user_id,
                        expires_in_ms: self.ttl_ms(),
                    });
                }
            } else {
                if let Some(previous) = state.sessions.remove(&session_id)
                    && !has_active_session(&state, previous.channel_id, previous.user_id)
                    && state
                        .active_users
                        .remove(&(previous.channel_id, previous.user_id))
                        .is_some()
                {
                    events.push(TypingEvent::Stopped {
                        channel_id: previous.channel_id,
                        user_id: previous.user_id,
                    });
                }

                state.sessions.insert(
                    session_id,
                    SessionEntry {
                        channel_id,
                        user_id,
                        expires_at: now + self.inner.ttl,
                        last_broadcast_at: now,
                    },
                );

                if let Some(active) = state.active_users.get_mut(&(channel_id, user_id)) {
                    if now.saturating_duration_since(active.last_broadcast_at)
                        >= self.inner.refresh_cooldown
                    {
                        active.last_broadcast_at = now;
                        events.push(TypingEvent::Started {
                            channel_id,
                            user_id,
                            expires_in_ms: self.ttl_ms(),
                        });
                    }
                } else {
                    state.active_users.insert(
                        (channel_id, user_id),
                        ActiveUser {
                            first_started_at: now,
                            last_broadcast_at: now,
                        },
                    );
                    events.push(TypingEvent::Started {
                        channel_id,
                        user_id,
                        expires_in_ms: self.ttl_ms(),
                    });
                }
            }

            events
        };

        self.inner.notify.notify_one();
        events
    }

    pub(crate) fn stop(&self, session_id: Uuid, channel_id: Uuid) -> Vec<TypingEvent> {
        let now = Instant::now();
        let mut state = self.lock();
        let mut events = expire_locked(&mut state, now);

        let matches = matches!(
            state.sessions.get(&session_id),
            Some(entry) if entry.channel_id == channel_id
        );
        if matches
            && let Some(entry) = state.sessions.remove(&session_id)
            && !has_active_session(&state, entry.channel_id, entry.user_id)
            && state
                .active_users
                .remove(&(entry.channel_id, entry.user_id))
                .is_some()
        {
            events.push(TypingEvent::Stopped {
                channel_id: entry.channel_id,
                user_id: entry.user_id,
            });
        }
        events
    }

    pub(crate) fn clear_session(&self, session_id: Uuid) -> Vec<TypingEvent> {
        let now = Instant::now();
        let mut state = self.lock();
        let mut events = expire_locked(&mut state, now);

        if let Some(entry) = state.sessions.remove(&session_id)
            && !has_active_session(&state, entry.channel_id, entry.user_id)
            && state
                .active_users
                .remove(&(entry.channel_id, entry.user_id))
                .is_some()
        {
            events.push(TypingEvent::Stopped {
                channel_id: entry.channel_id,
                user_id: entry.user_id,
            });
        }
        events
    }

    pub(crate) fn clear_user_in_channel(
        &self,
        channel_id: Uuid,
        user_id: Uuid,
    ) -> Vec<TypingEvent> {
        let now = Instant::now();
        let mut state = self.lock();
        let mut events = expire_locked(&mut state, now);

        state
            .sessions
            .retain(|_, entry| !(entry.channel_id == channel_id && entry.user_id == user_id));
        if state.active_users.remove(&(channel_id, user_id)).is_some() {
            events.push(TypingEvent::Stopped {
                channel_id,
                user_id,
            });
        }
        events
    }

    pub(crate) fn clear_channel(&self, channel_id: Uuid) -> Vec<TypingEvent> {
        let now = Instant::now();
        let mut state = self.lock();
        let mut events = expire_locked(&mut state, now);

        state
            .sessions
            .retain(|_, entry| entry.channel_id != channel_id);
        let mut removed: Vec<(Instant, Uuid)> = state
            .active_users
            .iter()
            .filter_map(|((ch, uid), active)| {
                (*ch == channel_id).then_some((active.first_started_at, *uid))
            })
            .collect();
        removed.sort_by_key(|(started_at, uid)| (*started_at, *uid));
        for (_, user_id) in removed {
            state.active_users.remove(&(channel_id, user_id));
            events.push(TypingEvent::Stopped {
                channel_id,
                user_id,
            });
        }
        events
    }

    pub(crate) fn clear_user(&self, user_id: Uuid) -> Vec<TypingEvent> {
        let now = Instant::now();
        let mut state = self.lock();
        let mut events = expire_locked(&mut state, now);

        state.sessions.retain(|_, entry| entry.user_id != user_id);
        let mut removed: Vec<(Instant, Uuid)> = state
            .active_users
            .iter()
            .filter_map(|((ch, uid), active)| {
                (*uid == user_id).then_some((active.first_started_at, *ch))
            })
            .collect();
        removed.sort_by_key(|(started_at, ch)| (*started_at, *ch));
        for (_, channel_id) in removed {
            state.active_users.remove(&(channel_id, user_id));
            events.push(TypingEvent::Stopped {
                channel_id,
                user_id,
            });
        }
        events
    }

    pub(crate) fn active_frames_for(&self, viewer_user_id: Uuid) -> Vec<ServerFrame> {
        let now = Instant::now();
        let max_ttl = self.ttl_ms();
        let mut state = self.lock();
        let _ = expire_locked(&mut state, now);

        let mut max_expiry_by_key: HashMap<(Uuid, Uuid), Instant> = HashMap::new();
        for entry in state.sessions.values() {
            if entry.user_id == viewer_user_id || entry.expires_at <= now {
                continue;
            }
            max_expiry_by_key
                .entry((entry.channel_id, entry.user_id))
                .and_modify(|expires_at| {
                    if entry.expires_at > *expires_at {
                        *expires_at = entry.expires_at;
                    }
                })
                .or_insert(entry.expires_at);
        }

        let mut entries: Vec<(Instant, Uuid, Uuid, Instant)> = max_expiry_by_key
            .into_iter()
            .filter_map(|((channel_id, user_id), expires_at)| {
                let active = state.active_users.get(&(channel_id, user_id))?;
                Some((active.first_started_at, channel_id, user_id, expires_at))
            })
            .collect();
        entries.sort_by_key(|(started_at, channel_id, user_id, _)| {
            (*started_at, *channel_id, *user_id)
        });
        entries
            .into_iter()
            .map(|(_, channel_id, user_id, expires_at)| {
                let expires_in_ms = expires_at
                    .saturating_duration_since(now)
                    .as_millis()
                    .clamp(1, max_ttl as u128) as u32;
                ServerFrame::TypingStarted {
                    channel_id,
                    user_id,
                    expires_in_ms,
                }
            })
            .collect()
    }

    pub(crate) fn next_expiry(&self) -> Option<Instant> {
        let state = self.lock();
        state.sessions.values().map(|entry| entry.expires_at).min()
    }

    pub(crate) fn expire_now(&self) -> Vec<TypingEvent> {
        let now = Instant::now();
        let mut state = self.lock();
        expire_locked(&mut state, now)
    }

    #[cfg(test)]
    pub(crate) fn session_count(&self, channel_id: Uuid, user_id: Uuid) -> usize {
        let state = self.lock();
        state
            .sessions
            .values()
            .filter(|entry| entry.channel_id == channel_id && entry.user_id == user_id)
            .count()
    }
}

fn has_active_session(state: &State, channel_id: Uuid, user_id: Uuid) -> bool {
    state
        .sessions
        .values()
        .any(|entry| entry.channel_id == channel_id && entry.user_id == user_id)
}

fn expire_locked(state: &mut State, now: Instant) -> Vec<TypingEvent> {
    let mut possibly_stopped = Vec::new();
    state.sessions.retain(|_, entry| {
        if entry.expires_at <= now {
            possibly_stopped.push((entry.channel_id, entry.user_id));
            false
        } else {
            true
        }
    });
    if possibly_stopped.is_empty() {
        return Vec::new();
    }
    let mut stopped: Vec<(Instant, Uuid, Uuid)> = Vec::new();
    for (channel_id, user_id) in possibly_stopped {
        if !has_active_session(state, channel_id, user_id)
            && let Some(active) = state.active_users.remove(&(channel_id, user_id))
        {
            stopped.push((active.first_started_at, channel_id, user_id));
        }
    }
    stopped.sort_by_key(|(started_at, channel_id, user_id)| (*started_at, *channel_id, *user_id));
    stopped
        .into_iter()
        .map(|(_, channel_id, user_id)| TypingEvent::Stopped {
            channel_id,
            user_id,
        })
        .collect()
}
