use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

pub const MAX_ACTIVITIES_PER_CHANNEL: usize = 8;
pub const ACTIVITY_DISCONNECT_GRACE_SECONDS: u32 = 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ActivityKind {
    Chess,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ActivityCatalogEntry {
    pub kind: ActivityKind,
    pub name: String,
    pub description: String,
    pub min_players: u32,
    pub max_players: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ActivityPhase {
    Lobby,
    Playing,
    Finished,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ActivityCloseReason {
    ClosedByUser,
    Empty,
    ChannelDeleted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ActivitySeat {
    pub slot: String,
    pub user_id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub disconnected_until: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ActivitySummary {
    pub id: Uuid,
    pub channel_id: Uuid,
    pub kind: ActivityKind,
    pub phase: ActivityPhase,
    pub created_by: Uuid,
    pub created_at: String,
    pub player_ids: Vec<Uuid>,
    pub max_players: u32,
    pub spectator_count: u32,
    #[ts(type = "number")]
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub meta: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ActivityState {
    pub id: Uuid,
    pub channel_id: Uuid,
    pub kind: ActivityKind,
    pub phase: ActivityPhase,
    pub created_by: Uuid,
    pub created_at: String,
    #[ts(type = "number")]
    pub revision: u64,
    pub server_now: String,
    pub seats: Vec<ActivitySeat>,
    pub spectator_ids: Vec<Uuid>,
    pub payload: ActivityPayload,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", content = "data", rename_all = "snake_case")]
pub enum ActivityPayload {
    Chess(ChessState),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", content = "config", rename_all = "snake_case")]
pub enum CreateActivityConfig {
    Chess(ChessCreateConfig),
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ChessCreateConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub time_control: Option<ChessTimeControlPreset>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub side: Option<ChessSidePreference>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct CreateActivityRequest {
    pub kind: ActivityKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub config: Option<CreateActivityConfig>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ActivityJoinRole {
    Spectator,
    Player,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct JoinActivityRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub role: Option<ActivityJoinRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub slot: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", content = "action", rename_all = "snake_case")]
pub enum ActivityAction {
    Chess(ChessAction),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ActivityActionRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[ts(type = "number")]
    pub expected_revision: Option<u64>,
    pub action: ActivityAction,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ChessColor {
    White,
    Black,
}

impl ChessColor {
    pub fn opposite(self) -> Self {
        match self {
            Self::White => Self::Black,
            Self::Black => Self::White,
        }
    }

    pub fn as_slot(self) -> &'static str {
        match self {
            Self::White => "white",
            Self::Black => "black",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ChessSidePreference {
    #[default]
    White,
    Black,
    Random,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ChessTimeControlPreset {
    Unlimited,
    Bullet1_0,
    Bullet2_1,
    #[default]
    Blitz3_0,
    Blitz3_2,
    Blitz5_0,
    Rapid10_0,
    Rapid15_10,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ChessPromotion {
    Queen,
    Rook,
    Bishop,
    Knight,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ChessEndReason {
    Checkmate,
    Stalemate,
    Timeout,
    TimeoutInsufficientMaterial,
    Resignation,
    DrawAgreement,
    ThreefoldRepetition,
    FiftyMoveRule,
    InsufficientMaterial,
    DisconnectForfeit,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ChessOutcome {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub winner: Option<ChessColor>,
    pub reason: ChessEndReason,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ChessLastMove {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ChessMoveRecord {
    pub ply: u32,
    pub uci: String,
    pub san: String,
    pub fen_after: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub white_time_ms: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub black_time_ms: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ChessState {
    pub time_control: ChessTimeControlPreset,
    pub random_sides: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub white_player_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub black_player_id: Option<Uuid>,
    pub fen: String,
    pub initial_fen: String,
    pub turn: ChessColor,
    pub in_check: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub checked_king_square: Option<String>,
    pub legal_moves: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_move: Option<ChessLastMove>,
    pub moves: Vec<ChessMoveRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub white_time_ms: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub black_time_ms: Option<u32>,
    pub clock_running: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub turn_started_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub draw_offer_by: Option<ChessColor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub takeback_offer_by: Option<ChessColor>,
    pub rematch_requested_by: Vec<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub outcome: Option<ChessOutcome>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum ChessAction {
    SetTimeControl {
        time_control: ChessTimeControlPreset,
    },
    SetSidePreference {
        side: ChessSidePreference,
    },
    TakeSeat {
        color: ChessColor,
    },
    LeaveSeat {},
    SwapSides {},
    StartGame {},
    MakeMove {
        from: String,
        to: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        promotion: Option<ChessPromotion>,
    },
    Resign {},
    OfferDraw {},
    RespondDraw {
        accept: bool,
    },
    OfferTakeback {},
    RespondTakeback {
        accept: bool,
    },
    RequestRematch {},
    ReturnToLobby {},
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json, to_value};

    #[test]
    fn activity_request_and_action_round_trip_and_reject_unknown_fields() {
        let create = CreateActivityRequest {
            kind: ActivityKind::Chess,
            config: Some(CreateActivityConfig::Chess(ChessCreateConfig {
                time_control: Some(ChessTimeControlPreset::Blitz3_2),
                side: Some(ChessSidePreference::Random),
            })),
        };
        let create_json = to_value(&create).unwrap();
        assert_eq!(
            create_json,
            json!({
                "kind": "chess",
                "config": {
                    "kind": "chess",
                    "config": {
                        "time_control": "blitz3_2",
                        "side": "random"
                    }
                }
            })
        );
        assert_eq!(
            from_value::<CreateActivityRequest>(create_json).unwrap(),
            create
        );
        assert!(
            from_value::<CreateActivityRequest>(json!({
                "kind": "chess",
                "extra": true
            }))
            .is_err()
        );

        let join = JoinActivityRequest {
            role: Some(ActivityJoinRole::Player),
            slot: Some("white".into()),
        };
        assert_eq!(
            to_value(&join).unwrap(),
            json!({"role": "player", "slot": "white"})
        );
        assert!(from_value::<JoinActivityRequest>(json!({"role": "player", "bad": 1})).is_err());

        let action = ActivityActionRequest {
            expected_revision: Some(4),
            action: ActivityAction::Chess(ChessAction::MakeMove {
                from: "e7".into(),
                to: "e8".into(),
                promotion: Some(ChessPromotion::Queen),
            }),
        };
        let action_json = to_value(&action).unwrap();
        assert_eq!(
            action_json,
            json!({
                "expected_revision": 4,
                "action": {
                    "kind": "chess",
                    "action": {
                        "type": "make_move",
                        "from": "e7",
                        "to": "e8",
                        "promotion": "queen"
                    }
                }
            })
        );
        assert_eq!(
            from_value::<ActivityActionRequest>(action_json).unwrap(),
            action
        );
        assert!(
            from_value::<ChessAction>(
                json!({"type": "make_move", "from": "e2", "to": "e4", "extra": 1})
            )
            .is_err()
        );
        assert!(from_value::<ChessAction>(json!({"type": "resign", "extra": true})).is_err());
        assert!(
            from_value::<ActivityActionRequest>(json!({
                "action": {"kind": "chess", "action": {"type": "start_game"}},
                "extra": true
            }))
            .is_err()
        );
    }

    #[test]
    fn activity_state_and_summary_serialize_cleanly() {
        let id = Uuid::new_v4();
        let channel_id = Uuid::new_v4();
        let creator = Uuid::new_v4();
        let summary = ActivitySummary {
            id,
            channel_id,
            kind: ActivityKind::Chess,
            phase: ActivityPhase::Lobby,
            created_by: creator,
            created_at: "2026-12-28T00:00:00Z".into(),
            player_ids: vec![creator],
            max_players: 2,
            spectator_count: 1,
            revision: 1,
            meta: Some("Blitz 3+0".into()),
        };
        let value = to_value(&summary).unwrap();
        assert_eq!(from_value::<ActivitySummary>(value).unwrap(), summary);

        let state = ActivityState {
            id,
            channel_id,
            kind: ActivityKind::Chess,
            phase: ActivityPhase::Playing,
            created_by: creator,
            created_at: "2026-12-28T00:00:00Z".into(),
            revision: 2,
            server_now: "2026-12-28T00:00:05Z".into(),
            seats: vec![ActivitySeat {
                slot: "white".into(),
                user_id: creator,
                disconnected_until: None,
            }],
            spectator_ids: vec![],
            payload: ActivityPayload::Chess(ChessState {
                time_control: ChessTimeControlPreset::Rapid10_0,
                random_sides: false,
                white_player_id: Some(creator),
                black_player_id: None,
                fen: "startpos".into(),
                initial_fen: "startpos".into(),
                turn: ChessColor::White,
                in_check: false,
                checked_king_square: None,
                legal_moves: vec!["e2e4".into()],
                last_move: None,
                moves: vec![],
                white_time_ms: Some(600_000),
                black_time_ms: Some(600_000),
                clock_running: false,
                turn_started_at: None,
                draw_offer_by: None,
                takeback_offer_by: None,
                rematch_requested_by: vec![],
                outcome: None,
            }),
        };
        let state_json = to_value(&state).unwrap();
        assert_eq!(from_value::<ActivityState>(state_json).unwrap(), state);
    }
}
