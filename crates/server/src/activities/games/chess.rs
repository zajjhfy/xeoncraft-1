use crate::activities::registry::{ActionOutcome, ActivityGame};
use crate::activities::{ActivityError, SeatLeaveOutcome};
use crate::utc_iso;
use protocol::activities::{
    ActivityAction, ActivityKind, ActivityPayload, ActivityPhase, ChessAction, ChessColor,
    ChessCreateConfig, ChessEndReason, ChessLastMove, ChessMoveRecord, ChessOutcome,
    ChessPromotion, ChessSidePreference, ChessState, ChessTimeControlPreset,
};
use shakmaty::{
    Chess, Color, EnPassantMode, Position, Role, Square, fen::Fen, san::SanPlus, uci::UciMove,
    zobrist::Zobrist64,
};
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};
use uuid::Uuid;

fn time_control_params(preset: ChessTimeControlPreset) -> Option<(u32, u32)> {
    match preset {
        ChessTimeControlPreset::Unlimited => None,
        ChessTimeControlPreset::Bullet1_0 => Some((60_000, 0)),
        ChessTimeControlPreset::Bullet2_1 => Some((120_000, 1_000)),
        ChessTimeControlPreset::Blitz3_0 => Some((180_000, 0)),
        ChessTimeControlPreset::Blitz3_2 => Some((180_000, 2_000)),
        ChessTimeControlPreset::Blitz5_0 => Some((300_000, 0)),
        ChessTimeControlPreset::Rapid10_0 => Some((600_000, 0)),
        ChessTimeControlPreset::Rapid15_10 => Some((900_000, 10_000)),
    }
}

fn time_control_label(preset: ChessTimeControlPreset) -> &'static str {
    match preset {
        ChessTimeControlPreset::Unlimited => "Без времени",
        ChessTimeControlPreset::Bullet1_0 => "Bullet 1+0",
        ChessTimeControlPreset::Bullet2_1 => "Bullet 2+1",
        ChessTimeControlPreset::Blitz3_0 => "Blitz 3+0",
        ChessTimeControlPreset::Blitz3_2 => "Blitz 3+2",
        ChessTimeControlPreset::Blitz5_0 => "Blitz 5+0",
        ChessTimeControlPreset::Rapid10_0 => "Rapid 10+0",
        ChessTimeControlPreset::Rapid15_10 => "Rapid 15+10",
    }
}

fn to_shakmaty_color(color: ChessColor) -> Color {
    match color {
        ChessColor::White => Color::White,
        ChessColor::Black => Color::Black,
    }
}

fn from_shakmaty_color(color: Color) -> ChessColor {
    match color {
        Color::White => ChessColor::White,
        Color::Black => ChessColor::Black,
    }
}

fn to_shakmaty_role(promotion: ChessPromotion) -> Role {
    match promotion {
        ChessPromotion::Queen => Role::Queen,
        ChessPromotion::Rook => Role::Rook,
        ChessPromotion::Bishop => Role::Bishop,
        ChessPromotion::Knight => Role::Knight,
    }
}

fn parse_square(value: &str) -> Result<Square, ActivityError> {
    value
        .parse::<Square>()
        .map_err(|_| ActivityError::InvalidRequest)
}

fn position_hash(pos: &Chess) -> Zobrist64 {
    pos.zobrist_hash(EnPassantMode::Legal)
}

fn position_fen(pos: &Chess) -> String {
    Fen::from_position(pos, EnPassantMode::Legal).to_string()
}

fn random_bool() -> bool {
    let mut byte = [0u8; 1];
    let _ = getrandom::fill(&mut byte);
    byte[0] & 1 == 1
}

#[derive(Clone)]
struct UndoSnapshot {
    pos: Chess,
    white_time_ms: Option<u32>,
    black_time_ms: Option<u32>,
    clock_running: bool,
}

pub(crate) struct ChessGame {
    phase: ActivityPhase,
    time_control: ChessTimeControlPreset,
    random_sides: bool,
    white_player_id: Option<Uuid>,
    black_player_id: Option<Uuid>,
    pos: Chess,
    initial_fen: String,
    moves: Vec<ChessMoveRecord>,
    undo_stack: Vec<UndoSnapshot>,
    position_counts: HashMap<Zobrist64, u32>,
    last_move: Option<ChessLastMove>,
    white_time_ms: Option<u32>,
    black_time_ms: Option<u32>,
    clock_running: bool,
    turn_started_instant: Option<Instant>,
    draw_offer_by: Option<ChessColor>,
    takeback_offer_by: Option<ChessColor>,
    rematch_requested_by: Vec<Uuid>,
    outcome: Option<ChessOutcome>,
}

impl ChessGame {
    pub(crate) fn new(creator_id: Uuid, config: Option<ChessCreateConfig>) -> Self {
        let cfg = config.unwrap_or_default();
        let time_control = cfg.time_control.unwrap_or_default();
        let side = cfg.side.unwrap_or_default();
        let (white_player_id, black_player_id, random_sides) = match side {
            ChessSidePreference::White => (Some(creator_id), None, false),
            ChessSidePreference::Black => (None, Some(creator_id), false),
            ChessSidePreference::Random => (Some(creator_id), None, true),
        };
        let initial_pos = Chess::default();
        let initial_fen = position_fen(&initial_pos);
        let initial_time = time_control_params(time_control).map(|(base, _)| base);
        let mut position_counts = HashMap::new();
        position_counts.insert(position_hash(&initial_pos), 1);
        Self {
            phase: ActivityPhase::Lobby,
            time_control,
            random_sides,
            white_player_id,
            black_player_id,
            pos: initial_pos,
            initial_fen,
            moves: Vec::new(),
            undo_stack: Vec::new(),
            position_counts,
            last_move: None,
            white_time_ms: initial_time,
            black_time_ms: initial_time,
            clock_running: false,
            turn_started_instant: None,
            draw_offer_by: None,
            takeback_offer_by: None,
            rematch_requested_by: Vec::new(),
            outcome: None,
        }
    }

    fn player_color(&self, user_id: Uuid) -> Option<ChessColor> {
        if self.white_player_id == Some(user_id) {
            Some(ChessColor::White)
        } else if self.black_player_id == Some(user_id) {
            Some(ChessColor::Black)
        } else {
            None
        }
    }

    fn set_color_player(&mut self, color: ChessColor, player: Option<Uuid>) {
        match color {
            ChessColor::White => self.white_player_id = player,
            ChessColor::Black => self.black_player_id = player,
        }
    }

    fn active_remaining_ms(&self, now: Instant) -> Option<u32> {
        let color = from_shakmaty_color(self.pos.turn());
        let base = match color {
            ChessColor::White => self.white_time_ms?,
            ChessColor::Black => self.black_time_ms?,
        };
        if !self.clock_running {
            return Some(base);
        }
        let elapsed = self.turn_started_instant.map_or(0, |started| {
            now.saturating_duration_since(started).as_millis()
        });
        let elapsed_u32 = u32::try_from(elapsed).unwrap_or(u32::MAX);
        Some(base.saturating_sub(elapsed_u32))
    }

    fn set_remaining_ms(&mut self, color: ChessColor, value: Option<u32>) {
        match color {
            ChessColor::White => self.white_time_ms = value,
            ChessColor::Black => self.black_time_ms = value,
        }
    }

    fn current_clocks(&self, now: Instant) -> (Option<u32>, Option<u32>) {
        if self.phase != ActivityPhase::Playing || !self.clock_running {
            return (self.white_time_ms, self.black_time_ms);
        }
        let turn = from_shakmaty_color(self.pos.turn());
        let remaining = self.active_remaining_ms(now);
        match turn {
            ChessColor::White => (remaining, self.black_time_ms),
            ChessColor::Black => (self.white_time_ms, remaining),
        }
    }

    fn reset_board(&mut self) {
        let initial_pos = Chess::default();
        self.initial_fen = position_fen(&initial_pos);
        self.pos = initial_pos;
        self.moves.clear();
        self.undo_stack.clear();
        self.position_counts.clear();
        self.position_counts.insert(position_hash(&self.pos), 1);
        self.last_move = None;
        let initial_time = time_control_params(self.time_control).map(|(base, _)| base);
        self.white_time_ms = initial_time;
        self.black_time_ms = initial_time;
        self.clock_running = false;
        self.turn_started_instant = None;
        self.draw_offer_by = None;
        self.takeback_offer_by = None;
        self.rematch_requested_by.clear();
        self.outcome = None;
    }

    fn finish_game(&mut self, outcome: ChessOutcome) {
        self.phase = ActivityPhase::Finished;
        self.clock_running = false;
        self.turn_started_instant = None;
        self.draw_offer_by = None;
        self.takeback_offer_by = None;
        self.rematch_requested_by.clear();
        self.outcome = Some(outcome);
    }

    fn start_playing(&mut self, swap_colors: bool) {
        if swap_colors {
            std::mem::swap(&mut self.white_player_id, &mut self.black_player_id);
        }
        self.reset_board();
        self.phase = ActivityPhase::Playing;
    }

    fn rebuild_position_counts(&mut self) {
        self.position_counts.clear();
        for snap in &self.undo_stack {
            *self
                .position_counts
                .entry(position_hash(&snap.pos))
                .or_insert(0) += 1;
        }
        *self
            .position_counts
            .entry(position_hash(&self.pos))
            .or_insert(0) += 1;
    }

    fn legal_moves_uci(&self) -> Vec<String> {
        if self.phase != ActivityPhase::Playing {
            return Vec::new();
        }
        self.pos
            .legal_moves()
            .into_iter()
            .map(|m| UciMove::from_standard(m).to_string())
            .collect()
    }

    fn apply_make_move(
        &mut self,
        user_id: Uuid,
        from: &str,
        to: &str,
        promotion: Option<ChessPromotion>,
        now: Instant,
    ) -> Result<(), ActivityError> {
        if self.phase != ActivityPhase::Playing {
            return Err(ActivityError::Conflict);
        }
        let color = self.player_color(user_id).ok_or(ActivityError::Forbidden)?;
        if color != from_shakmaty_color(self.pos.turn()) {
            return Err(ActivityError::Forbidden);
        }
        if self.check_timers(now) {
            return Err(ActivityError::Conflict);
        }

        let from_sq = parse_square(from)?;
        let to_sq = parse_square(to)?;
        let uci = UciMove::Normal {
            from: from_sq,
            to: to_sq,
            promotion: promotion.map(to_shakmaty_role),
        };
        let mv = uci
            .to_move(&self.pos)
            .map_err(|_| ActivityError::InvalidRequest)?;

        let san = SanPlus::from_move(self.pos.clone(), mv).to_string();
        let uci_str = UciMove::from_standard(mv).to_string();

        // Snapshot before applying move so takeback restores exact state & clocks.
        let snapshot = UndoSnapshot {
            pos: self.pos.clone(),
            white_time_ms: self.white_time_ms,
            black_time_ms: self.black_time_ms,
            clock_running: self.clock_running,
        };

        let next_pos = self
            .pos
            .clone()
            .play(mv)
            .map_err(|_| ActivityError::InvalidRequest)?;

        // Update clocks: clocks start after both players finish move 1 (ply >= 2).
        if let Some((_, increment_ms)) = time_control_params(self.time_control) {
            if self.clock_running {
                let remaining = self.active_remaining_ms(now).unwrap_or(0);
                self.set_remaining_ms(color, Some(remaining.saturating_add(increment_ms)));
                self.turn_started_instant = Some(now);
            } else if self.moves.len() + 1 >= 2 {
                self.clock_running = true;
                self.turn_started_instant = Some(now);
            }
        }

        self.undo_stack.push(snapshot);
        self.pos = next_pos;
        let fen_after = position_fen(&self.pos);
        self.last_move = Some(ChessLastMove {
            from: from_sq.to_string(),
            to: to_sq.to_string(),
        });
        let ply = (self.moves.len() + 1) as u32;
        self.moves.push(ChessMoveRecord {
            ply,
            uci: uci_str,
            san,
            fen_after,
            white_time_ms: self.white_time_ms,
            black_time_ms: self.black_time_ms,
        });
        self.draw_offer_by = None;
        self.takeback_offer_by = None;

        let hash = position_hash(&self.pos);
        let count = {
            let entry = self.position_counts.entry(hash).or_insert(0);
            *entry += 1;
            *entry
        };

        if self.pos.is_checkmate() {
            self.finish_game(ChessOutcome {
                winner: Some(color),
                reason: ChessEndReason::Checkmate,
            });
        } else if self.pos.is_stalemate() {
            self.finish_game(ChessOutcome {
                winner: None,
                reason: ChessEndReason::Stalemate,
            });
        } else if self.pos.is_insufficient_material() {
            self.finish_game(ChessOutcome {
                winner: None,
                reason: ChessEndReason::InsufficientMaterial,
            });
        } else if count >= 3 {
            self.finish_game(ChessOutcome {
                winner: None,
                reason: ChessEndReason::ThreefoldRepetition,
            });
        } else if self.pos.halfmoves() >= 100 {
            self.finish_game(ChessOutcome {
                winner: None,
                reason: ChessEndReason::FiftyMoveRule,
            });
        }
        Ok(())
    }

    fn apply_takeback(&mut self, requester: ChessColor, now: Instant) {
        let turn = from_shakmaty_color(self.pos.turn());
        let plies_to_undo = if turn == requester { 2 } else { 1 };
        let target_len = self.moves.len().saturating_sub(plies_to_undo);
        let Some(snapshot) = self.undo_stack.get(target_len).cloned() else {
            return;
        };
        self.moves.truncate(target_len);
        self.undo_stack.truncate(target_len);
        self.pos = snapshot.pos;
        self.white_time_ms = snapshot.white_time_ms;
        self.black_time_ms = snapshot.black_time_ms;
        self.clock_running = snapshot.clock_running;
        self.turn_started_instant = self.clock_running.then_some(now);
        self.last_move = self.moves.last().and_then(|record| {
            if record.uci.len() >= 4 {
                Some(ChessLastMove {
                    from: record.uci[..2].to_owned(),
                    to: record.uci[2..4].to_owned(),
                })
            } else {
                None
            }
        });
        self.draw_offer_by = None;
        self.takeback_offer_by = None;
        self.rebuild_position_counts();
    }
}

impl ActivityGame for ChessGame {
    fn kind(&self) -> ActivityKind {
        ActivityKind::Chess
    }

    fn phase(&self) -> ActivityPhase {
        self.phase
    }

    fn max_players(&self) -> u32 {
        2
    }

    fn seat_entries(&self) -> Vec<(String, Uuid)> {
        let mut seats = Vec::with_capacity(2);
        if let Some(uid) = self.white_player_id {
            seats.push(("white".into(), uid));
        }
        if let Some(uid) = self.black_player_id {
            seats.push(("black".into(), uid));
        }
        seats
    }

    fn summary_meta(&self) -> Option<String> {
        let tc = time_control_label(self.time_control);
        match self.phase {
            ActivityPhase::Lobby => Some(tc.into()),
            ActivityPhase::Playing => {
                let move_num = self.moves.len() / 2 + 1;
                Some(format!("{tc} · ход {move_num}"))
            }
            ActivityPhase::Finished => Some(format!("{tc} · завершена")),
        }
    }

    fn can_claim_seat(&self, user_id: Uuid, slot: Option<&str>) -> Result<(), ActivityError> {
        if self.phase == ActivityPhase::Playing {
            return if self.player_color(user_id).is_some() {
                Ok(())
            } else {
                Err(ActivityError::Conflict)
            };
        }
        if let Some(color) = self.player_color(user_id) {
            if let Some(requested) = slot {
                let target = match requested {
                    "white" => ChessColor::White,
                    "black" => ChessColor::Black,
                    _ => return Err(ActivityError::InvalidRequest),
                };
                if target == color {
                    return Ok(());
                }
                let occupied = match target {
                    ChessColor::White => self.white_player_id,
                    ChessColor::Black => self.black_player_id,
                };
                return if occupied.is_none() {
                    Ok(())
                } else {
                    Err(ActivityError::Conflict)
                };
            }
            return Ok(());
        }
        match slot {
            None => {
                if self.white_player_id.is_none() || self.black_player_id.is_none() {
                    Ok(())
                } else {
                    Err(ActivityError::Conflict)
                }
            }
            Some("white") if self.white_player_id.is_none() => Ok(()),
            Some("black") if self.black_player_id.is_none() => Ok(()),
            Some("white" | "black") => Err(ActivityError::Conflict),
            Some(_) => Err(ActivityError::InvalidRequest),
        }
    }

    fn claim_seat(
        &mut self,
        user_id: Uuid,
        slot: Option<&str>,
        _now: Instant,
    ) -> Result<bool, ActivityError> {
        self.can_claim_seat(user_id, slot)?;
        if self.phase == ActivityPhase::Playing {
            return Ok(false);
        }
        let existing = self.player_color(user_id);
        let target = match slot {
            Some("white") => ChessColor::White,
            Some("black") => ChessColor::Black,
            Some(_) => return Err(ActivityError::InvalidRequest),
            None => {
                if let Some(color) = existing {
                    color
                } else if self.white_player_id.is_none() {
                    ChessColor::White
                } else if self.black_player_id.is_none() {
                    ChessColor::Black
                } else {
                    return Err(ActivityError::Conflict);
                }
            }
        };
        if existing == Some(target) {
            return Ok(false);
        }
        if let Some(prev) = existing {
            self.set_color_player(prev, None);
        }
        self.set_color_player(target, Some(user_id));
        if self.phase == ActivityPhase::Finished {
            self.rematch_requested_by.clear();
        }
        Ok(true)
    }

    fn leave_seat(
        &mut self,
        user_id: Uuid,
        _now: Instant,
    ) -> Result<SeatLeaveOutcome, ActivityError> {
        let color = self.player_color(user_id).ok_or(ActivityError::NotFound)?;
        if self.phase == ActivityPhase::Playing {
            self.finish_game(ChessOutcome {
                winner: Some(color.opposite()),
                reason: ChessEndReason::Resignation,
            });
        } else {
            self.rematch_requested_by.clear();
        }
        self.set_color_player(color, None);
        Ok(SeatLeaveOutcome::Vacated)
    }

    fn on_player_disconnected_forfeit(&mut self, user_id: Uuid, _now: Instant) -> bool {
        let Some(color) = self.player_color(user_id) else {
            return false;
        };
        if self.phase == ActivityPhase::Playing {
            self.finish_game(ChessOutcome {
                winner: Some(color.opposite()),
                reason: ChessEndReason::DisconnectForfeit,
            });
        } else {
            self.rematch_requested_by.clear();
        }
        self.set_color_player(color, None);
        true
    }

    fn apply_action(
        &mut self,
        user_id: Uuid,
        action: ActivityAction,
        disconnected: &HashSet<Uuid>,
        now: Instant,
    ) -> Result<ActionOutcome, ActivityError> {
        let ActivityAction::Chess(action) = action;
        let mut outcome = ActionOutcome::default();
        match action {
            ChessAction::SetTimeControl { time_control } => {
                if self.phase != ActivityPhase::Lobby {
                    return Err(ActivityError::Conflict);
                }
                if self.player_color(user_id).is_none() {
                    return Err(ActivityError::Forbidden);
                }
                self.time_control = time_control;
                let initial_time = time_control_params(time_control).map(|(base, _)| base);
                self.white_time_ms = initial_time;
                self.black_time_ms = initial_time;
            }
            ChessAction::SetSidePreference { side } => {
                if self.phase != ActivityPhase::Lobby {
                    return Err(ActivityError::Conflict);
                }
                let current = self.player_color(user_id).ok_or(ActivityError::Forbidden)?;
                match side {
                    ChessSidePreference::Random => {
                        self.random_sides = true;
                    }
                    ChessSidePreference::White => {
                        self.random_sides = false;
                        if current != ChessColor::White {
                            std::mem::swap(&mut self.white_player_id, &mut self.black_player_id);
                        }
                    }
                    ChessSidePreference::Black => {
                        self.random_sides = false;
                        if current != ChessColor::Black {
                            std::mem::swap(&mut self.white_player_id, &mut self.black_player_id);
                        }
                    }
                }
            }
            ChessAction::TakeSeat { color } => {
                if self.phase == ActivityPhase::Playing {
                    return Err(ActivityError::Conflict);
                }
                let changed = self.claim_seat(user_id, Some(color.as_slot()), now)?;
                if !changed {
                    return Err(ActivityError::Conflict);
                }
                self.random_sides = false;
                outcome.seated_user_added = Some(user_id);
            }
            ChessAction::LeaveSeat {} => {
                if self.phase != ActivityPhase::Lobby && self.phase != ActivityPhase::Finished {
                    return Err(ActivityError::Conflict);
                }
                let color = self.player_color(user_id).ok_or(ActivityError::Forbidden)?;
                self.set_color_player(color, None);
                self.rematch_requested_by.clear();
                outcome.seated_user_removed = Some(user_id);
                outcome.moved_to_spectator = Some(user_id);
            }
            ChessAction::SwapSides {} => {
                if self.phase != ActivityPhase::Lobby {
                    return Err(ActivityError::Conflict);
                }
                if self.player_color(user_id).is_none() {
                    return Err(ActivityError::Forbidden);
                }
                std::mem::swap(&mut self.white_player_id, &mut self.black_player_id);
                self.random_sides = false;
            }
            ChessAction::StartGame {} => {
                if self.phase != ActivityPhase::Lobby {
                    return Err(ActivityError::Conflict);
                }
                if self.player_color(user_id).is_none() {
                    return Err(ActivityError::Forbidden);
                }
                let (Some(white), Some(black)) = (self.white_player_id, self.black_player_id)
                else {
                    return Err(ActivityError::Conflict);
                };
                if disconnected.contains(&white) || disconnected.contains(&black) {
                    return Err(ActivityError::Conflict);
                }
                let swap = self.random_sides && random_bool();
                self.start_playing(swap);
            }
            ChessAction::MakeMove {
                from,
                to,
                promotion,
            } => {
                self.apply_make_move(user_id, &from, &to, promotion, now)?;
            }
            ChessAction::Resign {} => {
                if self.phase != ActivityPhase::Playing {
                    return Err(ActivityError::Conflict);
                }
                let color = self.player_color(user_id).ok_or(ActivityError::Forbidden)?;
                self.finish_game(ChessOutcome {
                    winner: Some(color.opposite()),
                    reason: ChessEndReason::Resignation,
                });
            }
            ChessAction::OfferDraw {} => {
                if self.phase != ActivityPhase::Playing {
                    return Err(ActivityError::Conflict);
                }
                let color = self.player_color(user_id).ok_or(ActivityError::Forbidden)?;
                if self.draw_offer_by == Some(color.opposite()) {
                    self.finish_game(ChessOutcome {
                        winner: None,
                        reason: ChessEndReason::DrawAgreement,
                    });
                } else {
                    self.draw_offer_by = Some(color);
                }
            }
            ChessAction::RespondDraw { accept } => {
                if self.phase != ActivityPhase::Playing {
                    return Err(ActivityError::Conflict);
                }
                let color = self.player_color(user_id).ok_or(ActivityError::Forbidden)?;
                if self.draw_offer_by != Some(color.opposite()) {
                    return Err(ActivityError::Conflict);
                }
                if accept {
                    self.finish_game(ChessOutcome {
                        winner: None,
                        reason: ChessEndReason::DrawAgreement,
                    });
                } else {
                    self.draw_offer_by = None;
                }
            }
            ChessAction::OfferTakeback {} => {
                if self.phase != ActivityPhase::Playing {
                    return Err(ActivityError::Conflict);
                }
                let color = self.player_color(user_id).ok_or(ActivityError::Forbidden)?;
                let min_plies = match color {
                    ChessColor::White => 1,
                    ChessColor::Black => 2,
                };
                if self.moves.len() < min_plies {
                    return Err(ActivityError::Conflict);
                }
                self.takeback_offer_by = Some(color);
            }
            ChessAction::RespondTakeback { accept } => {
                if self.phase != ActivityPhase::Playing {
                    return Err(ActivityError::Conflict);
                }
                let color = self.player_color(user_id).ok_or(ActivityError::Forbidden)?;
                let Some(requester) = self.takeback_offer_by else {
                    return Err(ActivityError::Conflict);
                };
                if requester != color.opposite() {
                    return Err(ActivityError::Conflict);
                }
                if accept {
                    self.apply_takeback(requester, now);
                } else {
                    self.takeback_offer_by = None;
                }
            }
            ChessAction::RequestRematch {} => {
                if self.phase != ActivityPhase::Finished {
                    return Err(ActivityError::Conflict);
                }
                if self.player_color(user_id).is_none() {
                    return Err(ActivityError::Forbidden);
                }
                let (Some(white), Some(black)) = (self.white_player_id, self.black_player_id)
                else {
                    return Err(ActivityError::Conflict);
                };
                if disconnected.contains(&white) || disconnected.contains(&black) {
                    return Err(ActivityError::Conflict);
                }
                if !self.rematch_requested_by.contains(&user_id) {
                    self.rematch_requested_by.push(user_id);
                }
                if self.rematch_requested_by.contains(&white)
                    && self.rematch_requested_by.contains(&black)
                {
                    self.start_playing(true);
                }
            }
            ChessAction::ReturnToLobby {} => {
                if self.phase != ActivityPhase::Finished {
                    return Err(ActivityError::Conflict);
                }
                if self.player_color(user_id).is_none() {
                    return Err(ActivityError::Forbidden);
                }
                self.reset_board();
                self.phase = ActivityPhase::Lobby;
            }
        }
        Ok(outcome)
    }

    fn check_timers(&mut self, now: Instant) -> bool {
        if self.phase != ActivityPhase::Playing || !self.clock_running {
            return false;
        }
        let Some(remaining) = self.active_remaining_ms(now) else {
            return false;
        };
        if remaining > 0 {
            return false;
        }
        let active_color = from_shakmaty_color(self.pos.turn());
        self.set_remaining_ms(active_color, Some(0));
        let opponent = active_color.opposite();
        if self
            .pos
            .has_insufficient_material(to_shakmaty_color(opponent))
        {
            self.finish_game(ChessOutcome {
                winner: None,
                reason: ChessEndReason::TimeoutInsufficientMaterial,
            });
        } else {
            self.finish_game(ChessOutcome {
                winner: Some(opponent),
                reason: ChessEndReason::Timeout,
            });
        }
        true
    }

    fn next_deadline(&self) -> Option<Instant> {
        if self.phase != ActivityPhase::Playing || !self.clock_running {
            return None;
        }
        let started = self.turn_started_instant?;
        let base = match from_shakmaty_color(self.pos.turn()) {
            ChessColor::White => self.white_time_ms?,
            ChessColor::Black => self.black_time_ms?,
        };
        Some(started + Duration::from_millis(u64::from(base)))
    }

    fn payload(&self, now: Instant, now_wall_ms: i64) -> ActivityPayload {
        let turn = from_shakmaty_color(self.pos.turn());
        let in_check = self.pos.is_check();
        let checked_king_square = if in_check {
            self.pos
                .board()
                .king_of(self.pos.turn())
                .map(|sq| sq.to_string())
        } else {
            None
        };
        let (white_time_ms, black_time_ms) = self.current_clocks(now);
        let turn_started_at = if self.phase == ActivityPhase::Playing && self.clock_running {
            self.turn_started_instant
                .and_then(|_| utc_iso(now_wall_ms).ok())
        } else {
            None
        };
        ActivityPayload::Chess(ChessState {
            time_control: self.time_control,
            random_sides: self.random_sides,
            white_player_id: self.white_player_id,
            black_player_id: self.black_player_id,
            fen: position_fen(&self.pos),
            initial_fen: self.initial_fen.clone(),
            turn,
            in_check,
            checked_king_square,
            legal_moves: self.legal_moves_uci(),
            last_move: self.last_move.clone(),
            moves: self.moves.clone(),
            white_time_ms,
            black_time_ms,
            clock_running: self.clock_running,
            turn_started_at,
            draw_offer_by: self.draw_offer_by,
            takeback_offer_by: self.takeback_offer_by,
            rematch_requested_by: self.rematch_requested_by.clone(),
            outcome: self.outcome.clone(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use shakmaty::CastlingMode;

    fn started_game(time_control: ChessTimeControlPreset) -> (ChessGame, Uuid, Uuid) {
        let w = Uuid::new_v4();
        let b = Uuid::new_v4();
        let mut game = ChessGame::new(
            w,
            Some(ChessCreateConfig {
                time_control: Some(time_control),
                side: Some(ChessSidePreference::White),
            }),
        );
        let now = Instant::now();
        game.claim_seat(b, Some("black"), now).unwrap();
        game.apply_action(
            w,
            ActivityAction::Chess(ChessAction::StartGame {}),
            &HashSet::new(),
            now,
        )
        .unwrap();
        (game, w, b)
    }

    fn play_uci(game: &mut ChessGame, user: Uuid, uci: &str, now: Instant) {
        let from = uci[..2].to_owned();
        let to = uci[2..4].to_owned();
        let promotion = match uci.get(4..5) {
            Some("q") => Some(ChessPromotion::Queen),
            Some("r") => Some(ChessPromotion::Rook),
            Some("b") => Some(ChessPromotion::Bishop),
            Some("n") => Some(ChessPromotion::Knight),
            _ => None,
        };
        game.apply_action(
            user,
            ActivityAction::Chess(ChessAction::MakeMove {
                from,
                to,
                promotion,
            }),
            &HashSet::new(),
            now,
        )
        .unwrap();
    }

    fn chess_state(game: &ChessGame, now: Instant) -> ChessState {
        let ActivityPayload::Chess(state) = game.payload(now, 1_700_000_000_000);
        state
    }

    #[test]
    fn fools_mate_and_scholars_mate() {
        let (mut game, w, b) = started_game(ChessTimeControlPreset::Unlimited);
        let now = Instant::now();
        play_uci(&mut game, w, "f2f3", now);
        play_uci(&mut game, b, "e7e5", now);
        play_uci(&mut game, w, "g2g4", now);
        play_uci(&mut game, b, "d8h4", now);
        assert_eq!(game.phase(), ActivityPhase::Finished);
        let state = chess_state(&game, now);
        assert_eq!(
            state.outcome,
            Some(ChessOutcome {
                winner: Some(ChessColor::Black),
                reason: ChessEndReason::Checkmate,
            })
        );
        assert!(state.in_check);
        assert_eq!(state.checked_king_square.as_deref(), Some("e1"));
        assert!(state.legal_moves.is_empty());

        let (mut game, w, b) = started_game(ChessTimeControlPreset::Blitz3_0);
        play_uci(&mut game, w, "e2e4", now);
        play_uci(&mut game, b, "e7e5", now);
        play_uci(&mut game, w, "d1h5", now);
        play_uci(&mut game, b, "b8c6", now);
        play_uci(&mut game, w, "f1c4", now);
        play_uci(&mut game, b, "g8f6", now);
        play_uci(&mut game, w, "h5f7", now);
        assert_eq!(
            chess_state(&game, now).outcome,
            Some(ChessOutcome {
                winner: Some(ChessColor::White),
                reason: ChessEndReason::Checkmate,
            })
        );
        assert_eq!(game.moves.last().unwrap().san, "Qxf7#");
    }

    #[test]
    fn castling_and_en_passant_and_promotion_rules() {
        let (mut game, w, _b) = started_game(ChessTimeControlPreset::Unlimited);
        let now = Instant::now();
        // Verify castling and check block.
        let fen: Fen = "r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1".parse().unwrap();
        game.pos = fen.into_position(CastlingMode::Standard).unwrap();
        game.rebuild_position_counts();
        let legal = game.legal_moves_uci();
        assert!(legal.contains(&"e1g1".to_owned()));
        assert!(legal.contains(&"e1c1".to_owned()));
        play_uci(&mut game, w, "e1g1", now);
        assert_eq!(game.moves.last().unwrap().san, "O-O");

        // Verify castling through attacked square is rejected.
        let attacked: Fen = "4k3/8/8/8/8/8/4r3/R3K2R w KQ - 0 1".parse().unwrap();
        game.pos = attacked.into_position(CastlingMode::Standard).unwrap();
        game.phase = ActivityPhase::Playing;
        let legal = game.legal_moves_uci();
        assert!(!legal.contains(&"e1g1".to_owned()));
        assert!(!legal.contains(&"e1c1".to_owned()));

        // Verify en passant capture.
        let (mut ep_game, w, b) = started_game(ChessTimeControlPreset::Unlimited);
        play_uci(&mut ep_game, w, "e2e4", now);
        play_uci(&mut ep_game, b, "a7a6", now);
        play_uci(&mut ep_game, w, "e4e5", now);
        play_uci(&mut ep_game, b, "d7d5", now);
        assert!(ep_game.legal_moves_uci().contains(&"e5d6".to_owned()));
        play_uci(&mut ep_game, w, "e5d6", now);
        assert_eq!(ep_game.moves.last().unwrap().san, "exd6");
        assert!(ep_game.pos.board().piece_at(Square::D5).is_none());

        // Verify promotion (all 4 pieces).
        for (suffix, expected_role) in [
            ("q", Role::Queen),
            ("r", Role::Rook),
            ("b", Role::Bishop),
            ("n", Role::Knight),
        ] {
            let (mut promo_game, w, _b) = started_game(ChessTimeControlPreset::Unlimited);
            let pf: Fen = "7k/P7/8/8/8/8/8/7K w - - 0 1".parse().unwrap();
            promo_game.pos = pf.into_position(CastlingMode::Standard).unwrap();
            play_uci(&mut promo_game, w, &format!("a7a8{suffix}"), now);
            assert_eq!(
                promo_game.pos.board().piece_at(Square::A8).unwrap().role,
                expected_role
            );
        }
    }

    #[test]
    fn stalemate_insufficient_material_repetition_and_fifty_move() {
        let now = Instant::now();
        // Stalemate.
        let (mut sm, w, _b) = started_game(ChessTimeControlPreset::Unlimited);
        let fen: Fen = "7k/5Q2/8/8/8/8/8/6K1 w - - 0 1".parse().unwrap();
        sm.pos = fen.into_position(CastlingMode::Standard).unwrap();
        play_uci(&mut sm, w, "f7g6", now);
        // Not stalemate yet (Kh8-g8? wait Qg6 blocks g7,h7,g8! Wait: Kh8 has no legal moves!).
        assert_eq!(
            chess_state(&sm, now).outcome,
            Some(ChessOutcome {
                winner: None,
                reason: ChessEndReason::Stalemate,
            })
        );

        // Insufficient material (K+B vs K after capture).
        let (mut ins, w, _b) = started_game(ChessTimeControlPreset::Unlimited);
        let fen: Fen = "7k/8/8/8/8/3b4/4B3/6K1 w - - 0 1".parse().unwrap();
        ins.pos = fen.into_position(CastlingMode::Standard).unwrap();
        play_uci(&mut ins, w, "e2d3", now);
        assert_eq!(
            chess_state(&ins, now).outcome,
            Some(ChessOutcome {
                winner: None,
                reason: ChessEndReason::InsufficientMaterial,
            })
        );

        // Threefold repetition.
        let (mut rep, w, b) = started_game(ChessTimeControlPreset::Unlimited);
        play_uci(&mut rep, w, "g1f3", now);
        play_uci(&mut rep, b, "g8f6", now);
        play_uci(&mut rep, w, "f3g1", now);
        play_uci(&mut rep, b, "f6g8", now); // 2nd time
        assert_eq!(rep.phase(), ActivityPhase::Playing);
        play_uci(&mut rep, w, "g1f3", now);
        play_uci(&mut rep, b, "g8f6", now);
        play_uci(&mut rep, w, "f3g1", now);
        play_uci(&mut rep, b, "f6g8", now); // 3rd time
        assert_eq!(
            chess_state(&rep, now).outcome,
            Some(ChessOutcome {
                winner: None,
                reason: ChessEndReason::ThreefoldRepetition,
            })
        );

        // Fifty-move rule.
        let (mut fm, w, _b) = started_game(ChessTimeControlPreset::Unlimited);
        let fen: Fen = "4k3/8/8/8/8/8/8/R3K2R w - - 99 60".parse().unwrap();
        fm.pos = fen.into_position(CastlingMode::Standard).unwrap();
        play_uci(&mut fm, w, "a1a2", now);
        assert_eq!(
            chess_state(&fm, now).outcome,
            Some(ChessOutcome {
                winner: None,
                reason: ChessEndReason::FiftyMoveRule,
            })
        );
    }

    #[test]
    fn clocks_increment_timeout_and_insufficient_material_timeout() {
        let (mut game, w, b) = started_game(ChessTimeControlPreset::Bullet2_1);
        let t0 = Instant::now();
        // Before ply 2 clocks do not run.
        play_uci(&mut game, w, "e2e4", t0 + Duration::from_secs(10));
        assert!(!game.clock_running);
        assert_eq!(game.white_time_ms, Some(120_000));
        assert!(!game.check_timers(t0 + Duration::from_secs(300)));

        // Ply 2 starts the clock.
        let t1 = t0 + Duration::from_secs(15);
        play_uci(&mut game, b, "e7e5", t1);
        assert!(game.clock_running);
        assert_eq!(game.black_time_ms, Some(120_000));

        // White plays after 2 seconds -> -2000 + 1000 = 119000.
        let t2 = t1 + Duration::from_secs(2);
        play_uci(&mut game, w, "g1f3", t2);
        assert_eq!(game.white_time_ms, Some(119_000));

        // Black runs out of time.
        let t3 = t2 + Duration::from_secs(121);
        assert!(game.check_timers(t3));
        assert_eq!(
            chess_state(&game, t3).outcome,
            Some(ChessOutcome {
                winner: Some(ChessColor::White),
                reason: ChessEndReason::Timeout,
            })
        );
        assert_eq!(game.black_time_ms, Some(0));

        // Timeout with insufficient material for opponent (K+N vs K) -> draw.
        let (mut draw_flag, _w, b) = started_game(ChessTimeControlPreset::Bullet1_0);
        let fen: Fen = "4k3/8/8/8/8/8/4n3/4K3 w - - 0 1".parse().unwrap();
        draw_flag.pos = fen.into_position(CastlingMode::Standard).unwrap();
        draw_flag.moves.push(ChessMoveRecord {
            ply: 1,
            uci: "a2a3".into(),
            san: "a3".into(),
            fen_after: position_fen(&draw_flag.pos),
            white_time_ms: Some(1_000),
            black_time_ms: Some(10_000),
        });
        draw_flag.moves.push(ChessMoveRecord {
            ply: 2,
            uci: "a7a6".into(),
            san: "a6".into(),
            fen_after: position_fen(&draw_flag.pos),
            white_time_ms: Some(1_000),
            black_time_ms: Some(10_000),
        });
        draw_flag.white_time_ms = Some(100);
        draw_flag.black_time_ms = Some(10_000);
        draw_flag.clock_running = true;
        draw_flag.turn_started_instant = Some(t0);
        let _ = b;
        assert!(draw_flag.check_timers(t0 + Duration::from_secs(1)));
        assert_eq!(
            chess_state(&draw_flag, t0 + Duration::from_secs(1)).outcome,
            Some(ChessOutcome {
                winner: None,
                reason: ChessEndReason::TimeoutInsufficientMaterial,
            })
        );
    }

    #[test]
    fn draw_offer_takeback_resign_rematch_and_return_to_lobby() {
        let (mut game, w, b) = started_game(ChessTimeControlPreset::Blitz3_2);
        let t0 = Instant::now();
        // Takeback rejected with no moves played.
        assert!(
            game.apply_action(
                w,
                ActivityAction::Chess(ChessAction::OfferTakeback {}),
                &HashSet::new(),
                t0,
            )
            .is_err()
        );

        // White offers draw, then black plays a move -> draw offer auto-clears.
        play_uci(&mut game, w, "e2e4", t0);
        game.apply_action(
            w,
            ActivityAction::Chess(ChessAction::OfferDraw {}),
            &HashSet::new(),
            t0,
        )
        .unwrap();
        assert_eq!(game.draw_offer_by, Some(ChessColor::White));
        let t1 = t0 + Duration::from_secs(1);
        play_uci(&mut game, b, "e7e5", t1);
        assert_eq!(game.draw_offer_by, None);

        // White moves after 3 seconds -> white clock 179_000.
        let t2 = t1 + Duration::from_secs(3);
        play_uci(&mut game, w, "g1f3", t2);
        assert_eq!(game.white_time_ms, Some(179_000));

        // White requests takeback on black's turn -> undoes 1 ply (restores clock to 180_000).
        game.apply_action(
            w,
            ActivityAction::Chess(ChessAction::OfferTakeback {}),
            &HashSet::new(),
            t2,
        )
        .unwrap();
        game.apply_action(
            b,
            ActivityAction::Chess(ChessAction::RespondTakeback { accept: true }),
            &HashSet::new(),
            t2,
        )
        .unwrap();
        assert_eq!(game.moves.len(), 2);
        assert_eq!(game.white_time_ms, Some(180_000));
        assert_eq!(from_shakmaty_color(game.pos.turn()), ChessColor::White);

        // White plays two moves? No, play Nf3, Nc6, then White requests takeback on White's turn -> undoes 2 plies.
        play_uci(&mut game, w, "g1f3", t2);
        play_uci(&mut game, b, "b8c6", t2 + Duration::from_secs(1));
        game.apply_action(
            w,
            ActivityAction::Chess(ChessAction::OfferTakeback {}),
            &HashSet::new(),
            t2 + Duration::from_secs(1),
        )
        .unwrap();
        game.apply_action(
            b,
            ActivityAction::Chess(ChessAction::RespondTakeback { accept: true }),
            &HashSet::new(),
            t2 + Duration::from_secs(1),
        )
        .unwrap();
        assert_eq!(game.moves.len(), 2);
        assert_eq!(game.white_time_ms, Some(180_000));
        assert_eq!(from_shakmaty_color(game.pos.turn()), ChessColor::White);

        // Draw offer accepted.
        game.apply_action(
            b,
            ActivityAction::Chess(ChessAction::OfferDraw {}),
            &HashSet::new(),
            t2,
        )
        .unwrap();
        game.apply_action(
            w,
            ActivityAction::Chess(ChessAction::RespondDraw { accept: true }),
            &HashSet::new(),
            t2,
        )
        .unwrap();
        assert_eq!(
            chess_state(&game, t2).outcome,
            Some(ChessOutcome {
                winner: None,
                reason: ChessEndReason::DrawAgreement,
            })
        );

        // Rematch swaps colors.
        game.apply_action(
            w,
            ActivityAction::Chess(ChessAction::RequestRematch {}),
            &HashSet::new(),
            t2,
        )
        .unwrap();
        assert_eq!(game.phase(), ActivityPhase::Finished);
        game.apply_action(
            b,
            ActivityAction::Chess(ChessAction::RequestRematch {}),
            &HashSet::new(),
            t2,
        )
        .unwrap();
        assert_eq!(game.phase(), ActivityPhase::Playing);
        assert_eq!(game.white_player_id, Some(b));
        assert_eq!(game.black_player_id, Some(w));
        assert!(game.moves.is_empty());

        // Resign then return to lobby.
        game.apply_action(
            b,
            ActivityAction::Chess(ChessAction::Resign {}),
            &HashSet::new(),
            t2,
        )
        .unwrap();
        assert_eq!(
            chess_state(&game, t2).outcome,
            Some(ChessOutcome {
                winner: Some(ChessColor::Black),
                reason: ChessEndReason::Resignation,
            })
        );
        game.apply_action(
            w,
            ActivityAction::Chess(ChessAction::ReturnToLobby {}),
            &HashSet::new(),
            t2,
        )
        .unwrap();
        assert_eq!(game.phase(), ActivityPhase::Lobby);
        assert_eq!(game.white_player_id, Some(b));
        assert_eq!(game.black_player_id, Some(w));
    }

    #[test]
    fn disconnect_forfeit_and_lobby_vacate() {
        let (mut game, w, b) = started_game(ChessTimeControlPreset::Unlimited);
        let now = Instant::now();
        assert!(game.on_player_disconnected_forfeit(w, now));
        assert_eq!(game.phase(), ActivityPhase::Finished);
        assert_eq!(game.white_player_id, None);
        assert_eq!(
            chess_state(&game, now).outcome,
            Some(ChessOutcome {
                winner: Some(ChessColor::Black),
                reason: ChessEndReason::DisconnectForfeit,
            })
        );
        assert!(game.on_player_disconnected_forfeit(b, now));
        assert!(game.seat_entries().is_empty());
    }
}
