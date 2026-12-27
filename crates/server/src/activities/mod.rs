pub(crate) mod games;
pub(crate) mod registry;
#[cfg(test)]
mod tests;

use crate::{now_ms, realtime::Realtime, utc_iso, voice::VoicePresenceUpdate};
use protocol::activities::{
    ACTIVITY_DISCONNECT_GRACE_SECONDS, ActivityAction, ActivityActionRequest, ActivityCatalogEntry,
    ActivityCloseReason, ActivityJoinRole, ActivityPhase, ActivitySeat, ActivityState,
    ActivitySummary, ChessAction, CreateActivityRequest, JoinActivityRequest,
    MAX_ACTIVITIES_PER_CHANNEL,
};
use registry::ActivityGame;
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::Notify;
use uuid::Uuid;

#[derive(Debug, thiserror::Error)]
pub(crate) enum ActivityError {
    #[error("invalid activity request")]
    InvalidRequest,
    #[error("activity not found")]
    NotFound,
    #[error("activity action forbidden")]
    Forbidden,
    #[error("activity state conflict")]
    Conflict,
    #[error(transparent)]
    Internal(#[from] anyhow::Error),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SeatLeaveOutcome {
    Vacated,
}

enum ActivityEvent {
    Updated {
        summary: ActivitySummary,
        state: Box<ActivityState>,
        detail_user_ids: HashSet<Uuid>,
    },
    Closed {
        activity_id: Uuid,
        channel_id: Uuid,
        reason: ActivityCloseReason,
    },
}

struct ActivitySession {
    id: Uuid,
    channel_id: Uuid,
    created_by: Uuid,
    created_at_ms: i64,
    revision: u64,
    spectator_ids: BTreeSet<Uuid>,
    disconnected_until: HashMap<Uuid, Instant>,
    game: Box<dyn ActivityGame>,
}

impl ActivitySession {
    fn seat_user_ids(&self) -> Vec<Uuid> {
        self.game
            .seat_entries()
            .into_iter()
            .map(|(_, uid)| uid)
            .collect()
    }

    fn is_seated(&self, user_id: Uuid) -> bool {
        self.game
            .seat_entries()
            .iter()
            .any(|(_, uid)| *uid == user_id)
    }

    fn is_empty(&self) -> bool {
        self.game.seat_entries().is_empty() && self.spectator_ids.is_empty()
    }

    fn ensure_valid_creator(&mut self) {
        let seated = self.seat_user_ids();
        if seated.contains(&self.created_by) || self.spectator_ids.contains(&self.created_by) {
            return;
        }
        if let Some(next) = seated
            .into_iter()
            .next()
            .or_else(|| self.spectator_ids.iter().copied().next())
        {
            self.created_by = next;
        }
    }

    fn to_summary(&self) -> Result<ActivitySummary, ActivityError> {
        Ok(ActivitySummary {
            id: self.id,
            channel_id: self.channel_id,
            kind: self.game.kind(),
            phase: self.game.phase(),
            created_by: self.created_by,
            created_at: utc_iso(self.created_at_ms).map_err(ActivityError::Internal)?,
            player_ids: self.seat_user_ids(),
            max_players: self.game.max_players(),
            spectator_count: self.spectator_ids.len() as u32,
            revision: self.revision,
            meta: self.game.summary_meta(),
        })
    }

    fn to_state(&self, now: Instant, now_wall_ms: i64) -> Result<ActivityState, ActivityError> {
        let seats = self
            .game
            .seat_entries()
            .into_iter()
            .map(|(slot, user_id)| {
                let disconnected_until = self
                    .disconnected_until
                    .get(&user_id)
                    .map(|deadline| {
                        let remaining_ms = deadline.saturating_duration_since(now).as_millis();
                        let target_ms = now_wall_ms + i64::try_from(remaining_ms).unwrap_or(0);
                        utc_iso(target_ms)
                    })
                    .transpose()
                    .map_err(ActivityError::Internal)?;
                Ok(ActivitySeat {
                    slot,
                    user_id,
                    disconnected_until,
                })
            })
            .collect::<Result<Vec<_>, ActivityError>>()?;
        Ok(ActivityState {
            id: self.id,
            channel_id: self.channel_id,
            kind: self.game.kind(),
            phase: self.game.phase(),
            created_by: self.created_by,
            created_at: utc_iso(self.created_at_ms).map_err(ActivityError::Internal)?,
            revision: self.revision,
            server_now: utc_iso(now_wall_ms).map_err(ActivityError::Internal)?,
            seats,
            spectator_ids: self.spectator_ids.iter().copied().collect(),
            payload: self.game.payload(now, now_wall_ms),
        })
    }

    fn disconnected_set(&self) -> HashSet<Uuid> {
        self.disconnected_until.keys().copied().collect()
    }

    fn next_deadline(&self) -> Option<Instant> {
        let grace_deadline = self.disconnected_until.values().copied().min();
        let game_deadline = self.game.next_deadline();
        match (grace_deadline, game_deadline) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        }
    }
}

#[derive(Default)]
struct ActivityStore {
    sessions: HashMap<Uuid, ActivitySession>,
    /// channel_id -> user_id -> active valid voice session IDs
    voice_presence: HashMap<Uuid, HashMap<Uuid, HashSet<Uuid>>>,
}

impl ActivityStore {
    fn mark_present(&mut self, channel_id: Uuid, user_id: Uuid, session_id: Uuid) {
        self.voice_presence
            .entry(channel_id)
            .or_default()
            .entry(user_id)
            .or_default()
            .insert(session_id);
        for session in self.sessions.values_mut() {
            if session.channel_id == channel_id {
                session.disconnected_until.remove(&user_id);
            }
        }
    }

    fn channel_activity_count(&self, channel_id: Uuid) -> usize {
        self.sessions
            .values()
            .filter(|session| session.channel_id == channel_id)
            .count()
    }

    fn user_seated_elsewhere(&self, user_id: Uuid, except_activity_id: Option<Uuid>) -> bool {
        self.sessions
            .values()
            .filter(|session| Some(session.id) != except_activity_id)
            .any(|session| session.is_seated(user_id))
    }

    fn detail_user_ids(&self, session: &ActivitySession) -> HashSet<Uuid> {
        let mut users = HashSet::new();
        for user_id in session.seat_user_ids() {
            users.insert(user_id);
        }
        for &user_id in &session.spectator_ids {
            users.insert(user_id);
        }
        if let Some(in_channel) = self.voice_presence.get(&session.channel_id) {
            for &user_id in in_channel.keys() {
                users.insert(user_id);
            }
        }
        users
    }

    fn summaries(&self) -> Vec<ActivitySummary> {
        let mut ordered: Vec<&ActivitySession> = self.sessions.values().collect();
        ordered.sort_by_key(|session| (session.created_at_ms, session.id));
        ordered
            .into_iter()
            .filter_map(|session| session.to_summary().ok())
            .collect()
    }

    fn next_deadline(&self) -> Option<Instant> {
        self.sessions
            .values()
            .filter_map(ActivitySession::next_deadline)
            .min()
    }

    fn push_updated(
        &self,
        activity_id: Uuid,
        now: Instant,
        now_wall_ms: i64,
        events: &mut Vec<ActivityEvent>,
    ) -> Result<ActivityState, ActivityError> {
        let session = self
            .sessions
            .get(&activity_id)
            .ok_or(ActivityError::NotFound)?;
        let summary = session.to_summary()?;
        let state = session.to_state(now, now_wall_ms)?;
        let detail_user_ids = self.detail_user_ids(session);
        events.push(ActivityEvent::Updated {
            summary,
            state: Box::new(state.clone()),
            detail_user_ids,
        });
        Ok(state)
    }

    fn apply_immediate_removal(
        &mut self,
        activity_id: Uuid,
        user_id: Uuid,
        now: Instant,
    ) -> Option<ActivityCloseReason> {
        let session = self.sessions.get_mut(&activity_id)?;
        let mut changed = session.spectator_ids.remove(&user_id);
        if session.disconnected_until.remove(&user_id).is_some() {
            changed = true;
        }
        if session.game.on_player_disconnected_forfeit(user_id, now) {
            changed = true;
        }
        if !changed {
            return None;
        }
        session.revision = session.revision.saturating_add(1);
        session.ensure_valid_creator();
        if session.is_empty() {
            return Some(ActivityCloseReason::Empty);
        }
        None
    }

    fn clear_user_grace_if_present(
        &mut self,
        channel_id: Uuid,
        user_id: Uuid,
        now: Instant,
        now_wall_ms: i64,
        events: &mut Vec<ActivityEvent>,
    ) {
        let ids: Vec<Uuid> = self
            .sessions
            .values()
            .filter(|s| s.channel_id == channel_id && s.disconnected_until.contains_key(&user_id))
            .map(|s| s.id)
            .collect();
        for id in ids {
            if let Some(session) = self.sessions.get_mut(&id) {
                session.disconnected_until.remove(&user_id);
                session.revision = session.revision.saturating_add(1);
            }
            let _ = self.push_updated(id, now, now_wall_ms, events);
        }
    }
}

#[derive(Clone)]
pub(crate) struct ActivityManager {
    store: Arc<Mutex<ActivityStore>>,
    wake: Arc<Notify>,
    grace_duration: Duration,
}

impl Default for ActivityManager {
    fn default() -> Self {
        Self::new(Duration::from_secs(u64::from(
            ACTIVITY_DISCONNECT_GRACE_SECONDS,
        )))
    }
}

impl ActivityManager {
    pub(crate) fn new(grace_duration: Duration) -> Self {
        Self {
            store: Arc::new(Mutex::new(ActivityStore::default())),
            wake: Arc::new(Notify::new()),
            grace_duration,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_grace(grace_duration: Duration) -> Self {
        Self::new(grace_duration)
    }

    #[allow(dead_code)]
    pub(crate) fn catalog(&self) -> Vec<ActivityCatalogEntry> {
        registry::catalog()
    }

    pub(crate) fn list(&self) -> Vec<ActivitySummary> {
        let store = self.store.lock().unwrap_or_else(|e| e.into_inner());
        store.summaries()
    }

    pub(crate) fn channel_of(&self, activity_id: Uuid) -> Option<Uuid> {
        let store = self.store.lock().unwrap_or_else(|e| e.into_inner());
        store
            .sessions
            .get(&activity_id)
            .map(|session| session.channel_id)
    }

    pub(crate) fn create(
        &self,
        channel_id: Uuid,
        session_id: Uuid,
        user_id: Uuid,
        request: CreateActivityRequest,
        realtime: &Realtime,
    ) -> Result<ActivityState, ActivityError> {
        let now = Instant::now();
        let now_wall_ms = now_ms();
        let mut events = Vec::new();
        let (state, summaries) = {
            let mut store = self.store.lock().unwrap_or_else(|e| e.into_inner());
            store.clear_user_grace_if_present(channel_id, user_id, now, now_wall_ms, &mut events);
            store.mark_present(channel_id, user_id, session_id);
            if store.channel_activity_count(channel_id) >= MAX_ACTIVITIES_PER_CHANNEL {
                let summaries = store.summaries();
                drop(store);
                if !events.is_empty() {
                    self.publish(realtime, summaries, events);
                }
                return Err(ActivityError::Conflict);
            }
            if store.user_seated_elsewhere(user_id, None) {
                let summaries = store.summaries();
                drop(store);
                if !events.is_empty() {
                    self.publish(realtime, summaries, events);
                }
                return Err(ActivityError::Conflict);
            }
            let game = registry::create_game(request.kind, user_id, request.config, now)?;
            let id = Uuid::new_v4();
            let session = ActivitySession {
                id,
                channel_id,
                created_by: user_id,
                created_at_ms: now_wall_ms,
                revision: 1,
                spectator_ids: BTreeSet::new(),
                disconnected_until: HashMap::new(),
                game,
            };
            store.sessions.insert(id, session);
            let state = store.push_updated(id, now, now_wall_ms, &mut events)?;
            let summaries = store.summaries();
            (state, summaries)
        };
        self.publish(realtime, summaries, events);
        Ok(state)
    }

    pub(crate) fn get(
        &self,
        activity_id: Uuid,
        session_id: Uuid,
        user_id: Uuid,
        realtime: &Realtime,
    ) -> Result<ActivityState, ActivityError> {
        let now = Instant::now();
        let now_wall_ms = now_ms();
        let mut events = Vec::new();
        let (state, summaries, should_publish) = {
            let mut store = self.store.lock().unwrap_or_else(|e| e.into_inner());
            let mut dirty = false;
            if let Some(channel_id) = store.sessions.get(&activity_id).map(|s| s.channel_id) {
                let had_grace = store
                    .sessions
                    .get(&activity_id)
                    .is_some_and(|s| s.disconnected_until.contains_key(&user_id));
                store.mark_present(channel_id, user_id, session_id);
                if had_grace {
                    if let Some(session) = store.sessions.get_mut(&activity_id) {
                        session.revision = session.revision.saturating_add(1);
                    }
                    dirty = true;
                }
            } else {
                return Err(ActivityError::NotFound);
            }
            let timer_changed = store
                .sessions
                .get_mut(&activity_id)
                .is_some_and(|s| s.game.check_timers(now));
            if timer_changed {
                if let Some(session) = store.sessions.get_mut(&activity_id) {
                    session.revision = session.revision.saturating_add(1);
                }
                dirty = true;
            }
            let state = if dirty {
                store.push_updated(activity_id, now, now_wall_ms, &mut events)?
            } else {
                store
                    .sessions
                    .get(&activity_id)
                    .ok_or(ActivityError::NotFound)?
                    .to_state(now, now_wall_ms)?
            };
            let summaries = store.summaries();
            (state, summaries, dirty)
        };
        if should_publish {
            self.publish(realtime, summaries, events);
        }
        Ok(state)
    }

    pub(crate) fn join(
        &self,
        activity_id: Uuid,
        session_id: Uuid,
        user_id: Uuid,
        request: JoinActivityRequest,
        realtime: &Realtime,
    ) -> Result<ActivityState, ActivityError> {
        let now = Instant::now();
        let now_wall_ms = now_ms();
        let mut events = Vec::new();
        let (state, summaries, changed) = {
            let mut store = self.store.lock().unwrap_or_else(|e| e.into_inner());
            let channel_id = store
                .sessions
                .get(&activity_id)
                .ok_or(ActivityError::NotFound)?
                .channel_id;
            let had_grace = store
                .sessions
                .get(&activity_id)
                .is_some_and(|s| s.disconnected_until.contains_key(&user_id));
            store.clear_user_grace_if_present(channel_id, user_id, now, now_wall_ms, &mut events);
            store.mark_present(channel_id, user_id, session_id);
            let mut changed = had_grace;
            let timer_changed = store
                .sessions
                .get_mut(&activity_id)
                .is_some_and(|s| s.game.check_timers(now));
            if timer_changed {
                changed = true;
            }

            let wants_player =
                matches!(request.role, Some(ActivityJoinRole::Player)) || request.slot.is_some();
            if wants_player {
                if store.user_seated_elsewhere(user_id, Some(activity_id)) {
                    if changed {
                        if let Some(session) = store.sessions.get_mut(&activity_id) {
                            session.revision = session.revision.saturating_add(1);
                        }
                        let _ = store.push_updated(activity_id, now, now_wall_ms, &mut events);
                    }
                    let summaries = store.summaries();
                    drop(store);
                    if !events.is_empty() {
                        self.publish(realtime, summaries, events);
                    }
                    return Err(ActivityError::Conflict);
                }
                let session = store
                    .sessions
                    .get_mut(&activity_id)
                    .ok_or(ActivityError::NotFound)?;
                let seat_changed =
                    session
                        .game
                        .claim_seat(user_id, request.slot.as_deref(), now)?;
                if seat_changed {
                    session.spectator_ids.remove(&user_id);
                    changed = true;
                }
            } else {
                let session = store
                    .sessions
                    .get_mut(&activity_id)
                    .ok_or(ActivityError::NotFound)?;
                if !session.is_seated(user_id) && session.spectator_ids.insert(user_id) {
                    changed = true;
                }
            }

            let state = if changed {
                if let Some(session) = store.sessions.get_mut(&activity_id) {
                    session.revision = session.revision.saturating_add(1);
                }
                store.push_updated(activity_id, now, now_wall_ms, &mut events)?
            } else {
                store
                    .sessions
                    .get(&activity_id)
                    .ok_or(ActivityError::NotFound)?
                    .to_state(now, now_wall_ms)?
            };
            let summaries = store.summaries();
            (state, summaries, !events.is_empty())
        };
        if changed {
            self.publish(realtime, summaries, events);
        }
        Ok(state)
    }

    pub(crate) fn leave(
        &self,
        activity_id: Uuid,
        user_id: Uuid,
        realtime: &Realtime,
    ) -> Result<(), ActivityError> {
        let now = Instant::now();
        let now_wall_ms = now_ms();
        let mut events = Vec::new();
        let summaries = {
            let mut store = self.store.lock().unwrap_or_else(|e| e.into_inner());
            let session = store
                .sessions
                .get_mut(&activity_id)
                .ok_or(ActivityError::NotFound)?;
            let mut changed = session.spectator_ids.remove(&user_id);
            if session.disconnected_until.remove(&user_id).is_some() {
                changed = true;
            }
            if session.is_seated(user_id) {
                let _ = session.game.leave_seat(user_id, now)?;
                changed = true;
            }
            if !changed {
                return Ok(());
            }
            session.revision = session.revision.saturating_add(1);
            session.ensure_valid_creator();
            let close = session.is_empty();
            let channel_id = session.channel_id;
            if close {
                store.sessions.remove(&activity_id);
                events.push(ActivityEvent::Closed {
                    activity_id,
                    channel_id,
                    reason: ActivityCloseReason::Empty,
                });
            } else {
                let _ = store.push_updated(activity_id, now, now_wall_ms, &mut events)?;
            }
            store.summaries()
        };
        self.publish(realtime, summaries, events);
        Ok(())
    }

    pub(crate) fn action(
        &self,
        activity_id: Uuid,
        session_id: Uuid,
        user_id: Uuid,
        request: ActivityActionRequest,
        realtime: &Realtime,
    ) -> Result<ActivityState, ActivityError> {
        let now = Instant::now();
        let now_wall_ms = now_ms();
        let mut events = Vec::new();
        let result: Result<(ActivityState, Vec<ActivitySummary>), ActivityError> = {
            let mut store = self.store.lock().unwrap_or_else(|e| e.into_inner());
            let channel_id = store
                .sessions
                .get(&activity_id)
                .ok_or(ActivityError::NotFound)?
                .channel_id;
            store.clear_user_grace_if_present(channel_id, user_id, now, now_wall_ms, &mut events);
            store.mark_present(channel_id, user_id, session_id);

            let timer_changed = store
                .sessions
                .get_mut(&activity_id)
                .is_some_and(|s| s.game.check_timers(now));
            if timer_changed {
                if let Some(session) = store.sessions.get_mut(&activity_id) {
                    session.revision = session.revision.saturating_add(1);
                }
                let _ = store.push_updated(activity_id, now, now_wall_ms, &mut events);
            }

            let session = store
                .sessions
                .get(&activity_id)
                .ok_or(ActivityError::NotFound)?;
            if let Some(expected) = request.expected_revision
                && session.revision != expected
            {
                let summaries = store.summaries();
                drop(store);
                if !events.is_empty() {
                    self.publish(realtime, summaries, events);
                }
                return Err(ActivityError::Conflict);
            }

            if matches!(
                &request.action,
                ActivityAction::Chess(ChessAction::TakeSeat { .. })
            ) && store.user_seated_elsewhere(user_id, Some(activity_id))
            {
                let summaries = store.summaries();
                drop(store);
                if !events.is_empty() {
                    self.publish(realtime, summaries, events);
                }
                return Err(ActivityError::Conflict);
            }

            let disconnected = session.disconnected_set();
            let session = store
                .sessions
                .get_mut(&activity_id)
                .ok_or(ActivityError::NotFound)?;
            let outcome =
                match session
                    .game
                    .apply_action(user_id, request.action, &disconnected, now)
                {
                    Ok(outcome) => outcome,
                    Err(err) => {
                        let summaries = store.summaries();
                        drop(store);
                        if !events.is_empty() {
                            self.publish(realtime, summaries, events);
                        }
                        return Err(err);
                    }
                };
            if let Some(added) = outcome.seated_user_added {
                session.spectator_ids.remove(&added);
            }
            if let Some(removed) = outcome.seated_user_removed {
                session.disconnected_until.remove(&removed);
            }
            if let Some(spectator) = outcome.moved_to_spectator {
                session.spectator_ids.insert(spectator);
            }
            session.revision = session.revision.saturating_add(1);
            session.ensure_valid_creator();
            let state = store.push_updated(activity_id, now, now_wall_ms, &mut events)?;
            let summaries = store.summaries();
            Ok((state, summaries))
        };
        let (state, summaries) = result?;
        self.publish(realtime, summaries, events);
        Ok(state)
    }

    pub(crate) fn delete(
        &self,
        activity_id: Uuid,
        user_id: Uuid,
        is_admin: bool,
        realtime: &Realtime,
    ) -> Result<(), ActivityError> {
        let mut events = Vec::new();
        let summaries = {
            let mut store = self.store.lock().unwrap_or_else(|e| e.into_inner());
            let session = store
                .sessions
                .get(&activity_id)
                .ok_or(ActivityError::NotFound)?;
            let allowed = is_admin
                || (session.created_by == user_id
                    && session.game.phase() != ActivityPhase::Playing);
            if !allowed {
                return Err(ActivityError::Forbidden);
            }
            let channel_id = session.channel_id;
            store.sessions.remove(&activity_id);
            events.push(ActivityEvent::Closed {
                activity_id,
                channel_id,
                reason: ActivityCloseReason::ClosedByUser,
            });
            store.summaries()
        };
        self.publish(realtime, summaries, events);
        Ok(())
    }

    pub(crate) fn close_channel(&self, channel_id: Uuid, realtime: &Realtime) {
        let mut events = Vec::new();
        let summaries = {
            let mut store = self.store.lock().unwrap_or_else(|e| e.into_inner());
            store.voice_presence.remove(&channel_id);
            let ids: Vec<Uuid> = store
                .sessions
                .values()
                .filter(|s| s.channel_id == channel_id)
                .map(|s| s.id)
                .collect();
            for id in ids {
                store.sessions.remove(&id);
                events.push(ActivityEvent::Closed {
                    activity_id: id,
                    channel_id,
                    reason: ActivityCloseReason::ChannelDeleted,
                });
            }
            if events.is_empty() {
                return;
            }
            store.summaries()
        };
        self.publish(realtime, summaries, events);
    }

    pub(crate) fn sync_voice_presence(&self, update: VoicePresenceUpdate, realtime: &Realtime) {
        let now = Instant::now();
        let now_wall_ms = now_ms();
        let mut events = Vec::new();
        let summaries = {
            let mut store = self.store.lock().unwrap_or_else(|e| e.into_inner());
            let previous_presence =
                std::mem::replace(&mut store.voice_presence, update.channel_users);

            let evicted_users: HashSet<(Uuid, Uuid)> = update
                .evicted_sessions
                .iter()
                .filter_map(|(channel_id, session_id)| {
                    let prev_users = previous_presence.get(channel_id)?;
                    let (user_id, _) = prev_users
                        .iter()
                        .find(|(_, sessions)| sessions.contains(session_id))?;
                    Some((*channel_id, *user_id))
                })
                .collect();

            let activity_ids: Vec<Uuid> = store.sessions.keys().copied().collect();
            for activity_id in activity_ids {
                let Some(channel_id) = store.sessions.get(&activity_id).map(|s| s.channel_id)
                else {
                    continue;
                };
                let present_users: HashSet<Uuid> = store
                    .voice_presence
                    .get(&channel_id)
                    .map(|m| {
                        m.iter()
                            .filter(|(_, sessions)| !sessions.is_empty())
                            .map(|(&uid, _)| uid)
                            .collect()
                    })
                    .unwrap_or_default();

                let mut changed = false;
                let mut close_reason = None;

                // First handle immediate 0s eviction for users whose last valid session was revoked/expired.
                let to_evict: Vec<Uuid> = {
                    let Some(session) = store.sessions.get(&activity_id) else {
                        continue;
                    };
                    let mut users = HashSet::new();
                    for uid in session.seat_user_ids() {
                        if !present_users.contains(&uid)
                            && evicted_users.contains(&(channel_id, uid))
                        {
                            users.insert(uid);
                        }
                    }
                    for &uid in &session.spectator_ids {
                        if !present_users.contains(&uid) {
                            users.insert(uid);
                        }
                    }
                    users.into_iter().collect()
                };
                for uid in to_evict {
                    changed = true;
                    if let Some(reason) = store.apply_immediate_removal(activity_id, uid, now) {
                        close_reason = Some(reason);
                    }
                }

                if let Some(reason) = close_reason {
                    store.sessions.remove(&activity_id);
                    events.push(ActivityEvent::Closed {
                        activity_id,
                        channel_id,
                        reason,
                    });
                    continue;
                }

                // Update grace timers for seated players.
                let grace_deadline = now + self.grace_duration;
                if let Some(session) = store.sessions.get_mut(&activity_id) {
                    let seated = session.seat_user_ids();
                    for uid in &seated {
                        if present_users.contains(uid) {
                            if session.disconnected_until.remove(uid).is_some() {
                                changed = true;
                            }
                        } else if !session.disconnected_until.contains_key(uid) {
                            session.disconnected_until.insert(*uid, grace_deadline);
                            changed = true;
                        }
                    }
                    let seated_set: HashSet<Uuid> = seated.into_iter().collect();
                    let stale_grace: Vec<Uuid> = session
                        .disconnected_until
                        .keys()
                        .copied()
                        .filter(|uid| !seated_set.contains(uid))
                        .collect();
                    for uid in stale_grace {
                        session.disconnected_until.remove(&uid);
                        changed = true;
                    }
                    // Also remove any spectator who left voice (defensive).
                    let before_specs = session.spectator_ids.len();
                    session
                        .spectator_ids
                        .retain(|uid| present_users.contains(uid));
                    if session.spectator_ids.len() != before_specs {
                        changed = true;
                    }
                    if session.game.check_timers(now) {
                        changed = true;
                    }
                    if changed {
                        session.revision = session.revision.saturating_add(1);
                        session.ensure_valid_creator();
                    }
                    if session.is_empty() {
                        close_reason = Some(ActivityCloseReason::Empty);
                    }
                }

                if let Some(reason) = close_reason {
                    store.sessions.remove(&activity_id);
                    events.push(ActivityEvent::Closed {
                        activity_id,
                        channel_id,
                        reason,
                    });
                } else if changed {
                    let _ = store.push_updated(activity_id, now, now_wall_ms, &mut events);
                }
            }
            if events.is_empty() {
                return;
            }
            store.summaries()
        };
        self.publish(realtime, summaries, events);
    }

    pub(crate) fn evict_session(&self, session_id: Uuid, realtime: &Realtime) {
        let now = Instant::now();
        let now_wall_ms = now_ms();
        let mut events = Vec::new();
        let summaries = {
            let mut store = self.store.lock().unwrap_or_else(|e| e.into_inner());
            let mut affected_users: Vec<(Uuid, Uuid)> = Vec::new();
            for (&channel_id, users) in &mut store.voice_presence {
                let mut emptied = Vec::new();
                for (&user_id, sessions) in users.iter_mut() {
                    if sessions.remove(&session_id) && sessions.is_empty() {
                        emptied.push(user_id);
                    }
                }
                for user_id in emptied {
                    users.remove(&user_id);
                    affected_users.push((channel_id, user_id));
                }
            }
            if affected_users.is_empty() {
                return;
            }
            for (channel_id, user_id) in affected_users {
                let ids: Vec<Uuid> = store
                    .sessions
                    .values()
                    .filter(|s| s.channel_id == channel_id)
                    .map(|s| s.id)
                    .collect();
                for activity_id in ids {
                    let prev_rev = store.sessions.get(&activity_id).map(|s| s.revision);
                    if let Some(reason) = store.apply_immediate_removal(activity_id, user_id, now) {
                        store.sessions.remove(&activity_id);
                        events.push(ActivityEvent::Closed {
                            activity_id,
                            channel_id,
                            reason,
                        });
                    } else if store.sessions.get(&activity_id).map(|s| s.revision) != prev_rev {
                        let _ = store.push_updated(activity_id, now, now_wall_ms, &mut events);
                    }
                }
            }
            if events.is_empty() {
                return;
            }
            store.summaries()
        };
        self.publish(realtime, summaries, events);
    }

    pub(crate) fn evict_user(&self, user_id: Uuid, realtime: &Realtime) {
        let now = Instant::now();
        let now_wall_ms = now_ms();
        let mut events = Vec::new();
        let summaries = {
            let mut store = self.store.lock().unwrap_or_else(|e| e.into_inner());
            for users in store.voice_presence.values_mut() {
                users.remove(&user_id);
            }
            let ids: Vec<(Uuid, Uuid)> = store
                .sessions
                .values()
                .map(|s| (s.id, s.channel_id))
                .collect();
            for (activity_id, channel_id) in ids {
                let prev_rev = store.sessions.get(&activity_id).map(|s| s.revision);
                if let Some(reason) = store.apply_immediate_removal(activity_id, user_id, now) {
                    store.sessions.remove(&activity_id);
                    events.push(ActivityEvent::Closed {
                        activity_id,
                        channel_id,
                        reason,
                    });
                } else if store.sessions.get(&activity_id).map(|s| s.revision) != prev_rev {
                    let _ = store.push_updated(activity_id, now, now_wall_ms, &mut events);
                }
            }
            if events.is_empty() {
                return;
            }
            store.summaries()
        };
        self.publish(realtime, summaries, events);
    }

    pub(crate) fn process_deadlines(&self, realtime: &Realtime) {
        let now = Instant::now();
        let now_wall_ms = now_ms();
        let mut events = Vec::new();
        let summaries = {
            let mut store = self.store.lock().unwrap_or_else(|e| e.into_inner());
            let ids: Vec<(Uuid, Uuid)> = store
                .sessions
                .values()
                .map(|s| (s.id, s.channel_id))
                .collect();
            for (activity_id, channel_id) in ids {
                let mut changed = false;
                let mut close_reason = None;
                let expired_users: Vec<Uuid> = store
                    .sessions
                    .get(&activity_id)
                    .map(|s| {
                        s.disconnected_until
                            .iter()
                            .filter(|(_, deadline)| **deadline <= now)
                            .map(|(&uid, _)| uid)
                            .collect()
                    })
                    .unwrap_or_default();
                for uid in expired_users {
                    changed = true;
                    if let Some(session) = store.sessions.get_mut(&activity_id) {
                        session.disconnected_until.remove(&uid);
                        let _ = session.game.on_player_disconnected_forfeit(uid, now);
                        session.ensure_valid_creator();
                        if session.is_empty() {
                            close_reason = Some(ActivityCloseReason::Empty);
                        }
                    }
                }
                if close_reason.is_none()
                    && let Some(session) = store.sessions.get_mut(&activity_id)
                {
                    if session.game.check_timers(now) {
                        changed = true;
                    }
                    if changed {
                        session.revision = session.revision.saturating_add(1);
                    }
                }
                if let Some(reason) = close_reason {
                    store.sessions.remove(&activity_id);
                    events.push(ActivityEvent::Closed {
                        activity_id,
                        channel_id,
                        reason,
                    });
                } else if changed {
                    let _ = store.push_updated(activity_id, now, now_wall_ms, &mut events);
                }
            }
            if events.is_empty() {
                return;
            }
            store.summaries()
        };
        self.publish(realtime, summaries, events);
    }

    pub(crate) fn spawn_ticker(&self, realtime: Realtime) {
        let manager = self.clone();
        tokio::spawn(async move {
            loop {
                let next_deadline = {
                    let store = manager.store.lock().unwrap_or_else(|e| e.into_inner());
                    store.next_deadline()
                };
                match next_deadline {
                    None => {
                        manager.wake.notified().await;
                    }
                    Some(deadline) => {
                        let deadline = tokio::time::Instant::from_std(deadline);
                        tokio::select! {
                            _ = tokio::time::sleep_until(deadline) => {
                                manager.process_deadlines(&realtime);
                            }
                            _ = manager.wake.notified() => {}
                        }
                    }
                }
            }
        });
    }

    fn publish(
        &self,
        realtime: &Realtime,
        summaries: Vec<ActivitySummary>,
        events: Vec<ActivityEvent>,
    ) {
        realtime.set_activity_summaries(summaries);
        self.wake.notify_one();
        for event in events {
            match event {
                ActivityEvent::Updated {
                    summary,
                    state,
                    detail_user_ids,
                } => realtime.activity_updated(summary, *state, detail_user_ids),
                ActivityEvent::Closed {
                    activity_id,
                    channel_id,
                    reason,
                } => realtime.activity_closed(activity_id, channel_id, reason),
            }
        }
    }
}
