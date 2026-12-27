use super::games::chess::ChessGame;
use super::{ActivityError, SeatLeaveOutcome};
use protocol::activities::{
    ActivityAction, ActivityCatalogEntry, ActivityKind, ActivityPayload, ActivityPhase,
    CreateActivityConfig,
};
use std::collections::HashSet;
use std::time::Instant;
use uuid::Uuid;

#[derive(Debug, Default)]
pub(crate) struct ActionOutcome {
    pub seated_user_added: Option<Uuid>,
    pub seated_user_removed: Option<Uuid>,
    pub moved_to_spectator: Option<Uuid>,
}

pub(crate) trait ActivityGame: Send {
    fn kind(&self) -> ActivityKind;
    fn phase(&self) -> ActivityPhase;
    fn max_players(&self) -> u32;
    fn seat_entries(&self) -> Vec<(String, Uuid)>;
    fn summary_meta(&self) -> Option<String>;
    fn can_claim_seat(&self, user_id: Uuid, slot: Option<&str>) -> Result<(), ActivityError>;
    fn claim_seat(
        &mut self,
        user_id: Uuid,
        slot: Option<&str>,
        now: Instant,
    ) -> Result<bool, ActivityError>;
    fn leave_seat(
        &mut self,
        user_id: Uuid,
        now: Instant,
    ) -> Result<SeatLeaveOutcome, ActivityError>;
    fn on_player_disconnected_forfeit(&mut self, user_id: Uuid, now: Instant) -> bool;
    fn apply_action(
        &mut self,
        user_id: Uuid,
        action: ActivityAction,
        disconnected: &HashSet<Uuid>,
        now: Instant,
    ) -> Result<ActionOutcome, ActivityError>;
    fn check_timers(&mut self, now: Instant) -> bool;
    fn next_deadline(&self) -> Option<Instant>;
    fn payload(&self, now: Instant, now_wall_ms: i64) -> ActivityPayload;
}

pub(crate) fn catalog() -> Vec<ActivityCatalogEntry> {
    vec![ActivityCatalogEntry {
        kind: ActivityKind::Chess,
        name: "Шахматы".into(),
        description: "Классические шахматы 1 на 1 с часами, премувами и просмотром для зрителей."
            .into(),
        min_players: 2,
        max_players: 2,
    }]
}

pub(crate) fn create_game(
    kind: ActivityKind,
    creator_id: Uuid,
    config: Option<CreateActivityConfig>,
    _now: Instant,
) -> Result<Box<dyn ActivityGame>, ActivityError> {
    match kind {
        ActivityKind::Chess => {
            let chess_config = config.map(|CreateActivityConfig::Chess(cfg)| cfg);
            Ok(Box::new(ChessGame::new(creator_id, chess_config)))
        }
    }
}
