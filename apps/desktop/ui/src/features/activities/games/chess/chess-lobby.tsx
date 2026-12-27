import { ArrowLeftRight, Clock, Crown, Eye, Play, Shuffle, Trash2, UserPlus } from "lucide-react";
import { Button } from "../../../../components/ui/button";
import type {
  ActivityState, ChessColor, ChessSidePreference, ChessState, ChessTimeControlPreset, MemberSummary,
} from "../../../../generated/protocol";
import { ServerAvatar } from "../../../server-avatar";
import { CHESS_TIME_CONTROLS, timeControlLabel } from "./chess-utils";

function remainingGraceSeconds(iso: string | undefined, nowMs: number): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  const diff = Math.max(0, Math.ceil((parsed - nowMs) / 1000));
  return diff;
}

export function ChessLobby({
  state,
  chess,
  selfId,
  isAdmin,
  members,
  speakingUserIds,
  nowMs,
  busy,
  error,
  onSetTimeControl,
  onSetSidePreference,
  onTakeSeat,
  onLeaveSeat,
  onSwapSides,
  onStartGame,
  onClose,
}: {
  state: ActivityState;
  chess: ChessState;
  selfId: string;
  isAdmin: boolean;
  members?: ReadonlyMap<string, MemberSummary>;
  speakingUserIds: ReadonlySet<string>;
  nowMs: number;
  busy: boolean;
  error?: string;
  onSetTimeControl: (preset: ChessTimeControlPreset) => void;
  onSetSidePreference: (side: ChessSidePreference) => void;
  onTakeSeat: (color: ChessColor) => void;
  onLeaveSeat: () => void;
  onSwapSides: () => void;
  onStartGame: () => void;
  onClose: () => void;
}) {
  const myColor: ChessColor | undefined = chess.white_player_id === selfId
    ? "white"
    : chess.black_player_id === selfId
      ? "black"
      : undefined;
  const isSeated = myColor !== undefined;
  const bothSeated = Boolean(chess.white_player_id && chess.black_player_id);
  const anyDisconnected = state.seats.some((seat) => Boolean(seat.disconnected_until));
  const canStart = isSeated && bothSeated && !anyDisconnected && !busy;
  const canClose = isAdmin || state.created_by === selfId;

  const sidePref: ChessSidePreference = chess.random_sides
    ? "random"
    : (myColor ?? "white");

  const resolveUser = (id: string) => members?.get(id) ?? { id, display_name: "Участник" };

  const renderSeat = (color: ChessColor) => {
    const occupantId = color === "white" ? chess.white_player_id : chess.black_player_id;
    const seat = occupantId ? state.seats.find((s) => s.user_id === occupantId) : undefined;
    const user = occupantId ? resolveUser(occupantId) : undefined;
    const graceSec = remainingGraceSeconds(seat?.disconnected_until, nowMs);
    const speaking = Boolean(occupantId && speakingUserIds.has(occupantId));
    const isMine = occupantId === selfId;

    return (
      <div
        className="chess-lobby-seat"
        data-color={color}
        data-occupied={occupantId ? "true" : undefined}
        data-speaking={speaking ? "true" : undefined}
      >
        <div className="chess-lobby-seat-header">
          <span className="chess-color-chip" data-color={color} />
          <strong>{chess.random_sides ? "Место (случайный цвет)" : (color === "white" ? "Белые" : "Чёрные")}</strong>
          {isMine && <span className="chess-badge">Вы</span>}
        </div>
        {user ? (
          <div className="chess-lobby-player">
            <ServerAvatar user={user} />
            <div className="chess-lobby-player-meta">
              <span className="truncate" title={user.display_name}>{user.display_name}</span>
              {graceSec !== null && (
                <span className="chess-grace-badge" role="status">
                  Отключился · {graceSec} с
                </span>
              )}
            </div>
            {isMine && (
              <Button variant="ghost" className="chess-seat-btn" disabled={busy} onClick={onLeaveSeat}>
                <Eye size={14} aria-hidden="true" />В зрители
              </Button>
            )}
          </div>
        ) : (
          <div className="chess-lobby-empty-seat">
            <span>Свободно</span>
            <Button className="chess-seat-btn" disabled={busy} onClick={() => onTakeSeat(color)}>
              <UserPlus size={14} aria-hidden="true" />Сесть
            </Button>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="chess-lobby">
      <div className="chess-lobby-card">
        <header className="chess-lobby-header">
          <div className="chess-lobby-title">
            <Crown size={20} aria-hidden="true" />
            <div>
              <h2>Шахматы — лобби</h2>
              <p>Контроль: {timeControlLabel(chess.time_control)}</p>
            </div>
          </div>
          {canClose && (
            <Button variant="ghost" className="chess-close-btn" disabled={busy} onClick={onClose}>
              <Trash2 size={14} aria-hidden="true" />Закрыть
            </Button>
          )}
        </header>

        <div className="chess-lobby-seats">
          {renderSeat("white")}
          <button
            type="button"
            className="chess-swap-btn"
            title="Поменяться сторонами"
            aria-label="Поменяться сторонами"
            disabled={!isSeated || busy}
            onClick={onSwapSides}
          >
            <ArrowLeftRight size={16} aria-hidden="true" />
          </button>
          {renderSeat("black")}
        </div>

        <div className="chess-lobby-section">
          <h3><Shuffle size={14} aria-hidden="true" />Выбор стороны</h3>
          <div className="chess-option-row" role="group" aria-label="Выбор стороны">
            {([
              { id: "white", label: "Белые" },
              { id: "random", label: "Случайно" },
              { id: "black", label: "Чёрные" },
            ] as const).map((option) => (
              <Button
                key={option.id}
                variant="ghost"
                aria-pressed={sidePref === option.id}
                disabled={!isSeated || busy}
                onClick={() => onSetSidePreference(option.id)}
              >
                {option.label}
              </Button>
            ))}
          </div>
        </div>

        <div className="chess-lobby-section">
          <h3><Clock size={14} aria-hidden="true" />Контроль времени</h3>
          <div className="chess-time-grid" role="group" aria-label="Контроль времени">
            {CHESS_TIME_CONTROLS.map((tc) => (
              <button
                key={tc.preset}
                type="button"
                className="chess-time-chip"
                data-active={chess.time_control === tc.preset ? "true" : undefined}
                aria-pressed={chess.time_control === tc.preset}
                disabled={!isSeated || busy}
                onClick={() => onSetTimeControl(tc.preset)}
              >
                <strong>{tc.shortLabel}</strong>
                <span>{tc.category}</span>
              </button>
            ))}
          </div>
        </div>

        {state.spectator_ids.length > 0 && (
          <div className="chess-lobby-spectators">
            <span className="chess-spectators-label">
              <Eye size={13} aria-hidden="true" />Зрители ({state.spectator_ids.length})
            </span>
            <div className="chess-spectator-avatars">
              {state.spectator_ids.map((uid) => {
                const user = resolveUser(uid);
                return (
                  <span key={uid} title={user.display_name} className="chess-spectator-avatar">
                    <ServerAvatar user={user} />
                  </span>
                );
              })}
            </div>
          </div>
        )}

        {error && <p className="error" role="alert">{error}</p>}

        <div className="chess-lobby-footer">
          <Button className="w-full" disabled={!canStart} onClick={onStartGame}>
            <Play size={16} aria-hidden="true" />
            {bothSeated
              ? anyDisconnected
                ? "Ждём возвращения игрока…"
                : "Начать партию"
              : "Ждём второго игрока…"}
          </Button>
        </div>
      </div>
    </div>
  );
}
