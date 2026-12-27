import {
  ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Eye, Flag, FlipVertical2, Handshake,
  Palette, RotateCcw, Trash2, Undo2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../../../components/ui/button";
import type { ChessColor, ChessPromotion } from "../../../../generated/protocol";
import { ServerAvatar } from "../../../server-avatar";
import type { ActivityComponentProps } from "../../types";
import { ChessBoard } from "./chess-board";
import type { PremoveState } from "./chess-board";
import { ChessLobby } from "./chess-lobby";
import { ChessPieceSvg } from "./chess-pieces";
import {
  CHESS_BOARD_THEMES, computeCapturedPieces, endReasonLabel, fenAtPly, formatChessClock,
  lastMoveAtPly, matchLegalUci, outcomeHeadline, pairMoves, readChessBoardTheme,
  saveChessBoardTheme, timeControlLabel,
} from "./chess-utils";
import type { ChessBoardTheme } from "./chess-utils";

function graceSecondsLeft(iso: string | undefined, estimatedServerNowMs: number): number | null {
  if (!iso) return null;
  const target = Date.parse(iso);
  if (!Number.isFinite(target)) return null;
  return Math.max(0, Math.ceil((target - estimatedServerNowMs) / 1000));
}

function promotionFromChar(ch: string | undefined): ChessPromotion | undefined {
  switch (ch) {
    case "q": return "queen";
    case "r": return "rook";
    case "b": return "bishop";
    case "n": return "knight";
    default: return undefined;
  }
}

export function ChessActivity({
  state,
  receivedAtMs,
  selfId,
  isAdmin,
  members,
  speakingUserIds,
  deafened,
  busy,
  error,
  sounds,
  onAction,
  onJoinSeat,
  onClose,
  onClearError,
}: ActivityComponentProps) {
  const chess = state.payload.data;
  const myColor: ChessColor | undefined = chess.white_player_id === selfId
    ? "white"
    : chess.black_player_id === selfId
      ? "black"
      : undefined;
  const isPlayer = myColor !== undefined;
  const isMyTurn = state.phase === "playing" && myColor !== undefined && chess.turn === myColor;

  const [flippedOverride, setFlippedOverride] = useState<boolean | null>(null);
  const flipped = flippedOverride ?? (myColor === "black");
  const [boardTheme, setBoardTheme] = useState<ChessBoardTheme>(() => readChessBoardTheme());
  const [viewPly, setViewPly] = useState<number | null>(null);
  const [premove, setPremove] = useState<PremoveState | null>(null);
  const [confirmResign, setConfirmResign] = useState(false);
  const [dismissedOutcomeRev, setDismissedOutcomeRev] = useState<number | null>(null);
  const [tickNow, setTickNow] = useState(() => receivedAtMs);
  const moveListRef = useRef<HTMLDivElement>(null);

  const serverBaseMs = useMemo(() => {
    const parsed = Date.parse(state.server_now);
    return Number.isFinite(parsed) ? parsed : receivedAtMs;
  }, [receivedAtMs, state.server_now]);

  const anyGrace = state.seats.some((seat) => Boolean(seat.disconnected_until));
  const shouldTick = (state.phase === "playing" && chess.clock_running) || anyGrace;

  useEffect(() => {
    if (!shouldTick) return;
    const interval = setInterval(() => setTickNow(Date.now()), 100);
    return () => clearInterval(interval);
  }, [shouldTick]);

  const elapsedSinceSnapshot = Math.max(0, tickNow - receivedAtMs);
  const estimatedServerNowMs = serverBaseMs + elapsedSinceSnapshot;

  const whiteClockMs = chess.white_time_ms === undefined
    ? undefined
    : (state.phase === "playing" && chess.clock_running && chess.turn === "white"
      ? Math.max(0, chess.white_time_ms - elapsedSinceSnapshot)
      : chess.white_time_ms);
  const blackClockMs = chess.black_time_ms === undefined
    ? undefined
    : (state.phase === "playing" && chess.clock_running && chess.turn === "black"
      ? Math.max(0, chess.black_time_ms - elapsedSinceSnapshot)
      : chess.black_time_ms);

  const isViewingHistory = viewPly !== null && viewPly < chess.moves.length;
  const activePly = isViewingHistory ? viewPly : chess.moves.length;
  const displayedFen = useMemo(
    () => (isViewingHistory ? fenAtPly(chess.initial_fen, chess.moves, activePly) : chess.fen),
    [activePly, chess.fen, chess.initial_fen, chess.moves, isViewingHistory],
  );
  const displayedLastMove = useMemo(
    () => (isViewingHistory ? lastMoveAtPly(chess.moves, activePly) : chess.last_move),
    [activePly, chess.last_move, chess.moves, isViewingHistory],
  );
  const captured = useMemo(() => computeCapturedPieces(displayedFen), [displayedFen]);
  const movePairs = useMemo(() => pairMoves(chess.moves), [chess.moves]);

  // Reset resign confirmation when phase leaves playing, and clear history view on rematch start.
  useEffect(() => {
    if (state.phase === "playing" && chess.moves.length === 0) {
      const timer = setTimeout(() => {
        setViewPly(null);
        setConfirmResign(false);
        setPremove(null);
      }, 0);
      return () => clearTimeout(timer);
    }
    if (state.phase === "playing") return;
    const timer = setTimeout(() => {
      setConfirmResign(false);
      setPremove(null);
    }, 0);
    return () => clearTimeout(timer);
  }, [chess.moves.length, state.phase]);

  // Auto-scroll move list when live moves arrive.
  useEffect(() => {
    if (!isViewingHistory && moveListRef.current) {
      moveListRef.current.scrollTop = moveListRef.current.scrollHeight;
    }
  }, [chess.moves.length, isViewingHistory]);

  // Keyboard navigation for SAN move history (Left/Right arrows).
  useEffect(() => {
    if (state.phase === "lobby" || chess.moves.length === 0) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        setViewPly((prev) => Math.max(0, (prev ?? chess.moves.length) - 1));
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        setViewPly((prev) => {
          if (prev === null) return null;
          const next = prev + 1;
          return next >= chess.moves.length ? null : next;
        });
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [chess.moves.length, state.phase]);

  // Auto-submit premove as soon as turn transitions back to the player.
  const premoveSentKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isMyTurn || !premove || busy || isViewingHistory) return;
    const key = `${state.revision}:${premove.from}${premove.to}${premove.promotion ?? ""}`;
    if (premoveSentKeyRef.current === key) return;
    premoveSentKeyRef.current = key;
    const matched = matchLegalUci(chess.legal_moves, premove.from, premove.to, premove.promotion);
    const clearTimer = setTimeout(() => setPremove(null), 0);
    if (matched) {
      const promo = promotionFromChar(matched[4]) ?? premove.promotion;
      void onAction({
        kind: "chess",
        action: { type: "make_move", from: matched.slice(0, 2), to: matched.slice(2, 4), promotion: promo },
      }, state.revision);
    }
    return () => clearTimeout(clearTimer);
  }, [busy, chess.legal_moves, isMyTurn, isViewingHistory, onAction, premove, state.revision]);

  // Sound effects on live state transitions (suppressed in deafen).
  const prevSoundStateRef = useRef<{
    activityId: string;
    phase: typeof state.phase;
    ply: number;
  } | null>(null);
  useEffect(() => {
    const prev = prevSoundStateRef.current;
    prevSoundStateRef.current = {
      activityId: state.id,
      phase: state.phase,
      ply: chess.moves.length,
    };
    if (!prev || prev.activityId !== state.id || deafened || !sounds) return;
    if (prev.phase !== "playing" && state.phase === "playing") {
      void sounds.play("chess_game_start");
      return;
    }
    if (prev.phase === "playing" && state.phase === "finished") {
      void sounds.play("chess_game_end");
      return;
    }
    if (state.phase === "playing" && chess.moves.length > prev.ply) {
      const last = chess.moves[chess.moves.length - 1];
      if (!last) return;
      if (last.san.includes("+") || last.san.includes("#")) {
        void sounds.play("chess_check");
      } else if (last.san.startsWith("O-O")) {
        void sounds.play("chess_castle");
      } else if (last.san.includes("x")) {
        void sounds.play("chess_capture");
      } else {
        void sounds.play("chess_move");
      }
    }
  }, [chess.moves, deafened, sounds, state.id, state.phase]);

  const handleMakeMove = useCallback((from: string, to: string, promotion?: ChessPromotion) => {
    setConfirmResign(false);
    setViewPly(null);
    void onAction({
      kind: "chess",
      action: { type: "make_move", from, to, promotion },
    }, state.revision);
  }, [onAction, state.revision]);

  const handleClearPremove = useCallback(() => setPremove(null), []);

  const changeTheme = (next: ChessBoardTheme) => {
    setBoardTheme(next);
    saveChessBoardTheme(next);
  };

  if (state.phase === "lobby") {
    return (
      <ChessLobby
        state={state}
        chess={chess}
        selfId={selfId}
        isAdmin={isAdmin}
        members={members}
        speakingUserIds={speakingUserIds}
        nowMs={estimatedServerNowMs}
        busy={busy}
        error={error}
        onSetTimeControl={(time_control) => {
          void onAction({ kind: "chess", action: { type: "set_time_control", time_control } });
        }}
        onSetSidePreference={(side) => {
          void onAction({ kind: "chess", action: { type: "set_side_preference", side } });
        }}
        onTakeSeat={(color) => {
          void onJoinSeat(color);
        }}
        onLeaveSeat={() => {
          void onAction({ kind: "chess", action: { type: "leave_seat" } });
        }}
        onSwapSides={() => {
          void onAction({ kind: "chess", action: { type: "swap_sides" } });
        }}
        onStartGame={() => {
          void onAction({ kind: "chess", action: { type: "start_game" } });
        }}
        onClose={() => {
          void onClose();
        }}
      />
    );
  }

  const topColor: ChessColor = flipped ? "white" : "black";
  const bottomColor: ChessColor = flipped ? "black" : "white";
  const canClose = isAdmin || (state.created_by === selfId && state.phase === "finished");
  const incomingDrawOffer = Boolean(
    state.phase === "playing" && myColor && chess.draw_offer_by && chess.draw_offer_by !== myColor,
  );
  const myDrawOfferPending = Boolean(
    state.phase === "playing" && myColor && chess.draw_offer_by === myColor,
  );
  const incomingTakebackOffer = Boolean(
    state.phase === "playing" && myColor && chess.takeback_offer_by && chess.takeback_offer_by !== myColor,
  );
  const myTakebackOfferPending = Boolean(
    state.phase === "playing" && myColor && chess.takeback_offer_by === myColor,
  );
  const canOfferTakeback = Boolean(
    state.phase === "playing" && myColor && chess.moves.length >= (myColor === "white" ? 1 : 2),
  );
  const myRematchRequested = Boolean(chess.rematch_requested_by.includes(selfId));
  const showOutcomeOverlay = state.phase === "finished" && chess.outcome && dismissedOutcomeRev !== state.revision;

  const resolveUser = (id: string) => members?.get(id) ?? { id, display_name: "Участник" };

  const renderPlayerCard = (color: ChessColor) => {
    const playerId = color === "white" ? chess.white_player_id : chess.black_player_id;
    const seat = playerId ? state.seats.find((s) => s.user_id === playerId) : undefined;
    const user = playerId ? resolveUser(playerId) : undefined;
    const graceSec = graceSecondsLeft(seat?.disconnected_until, estimatedServerNowMs);
    const speaking = Boolean(playerId && speakingUserIds.has(playerId));
    const clockMs = color === "white" ? whiteClockMs : blackClockMs;
    const isActiveClock = state.phase === "playing" && chess.turn === color && chess.clock_running;
    const isLowTime = clockMs !== undefined && clockMs < 20_000 && state.phase === "playing";
    const capturedPieces = color === "white" ? captured.byWhite : captured.byBlack;
    const lead = color === "white" ? captured.delta : -captured.delta;

    return (
      <div
        className="chess-player-card"
        data-color={color}
        data-active-turn={state.phase === "playing" && chess.turn === color ? "true" : undefined}
        data-speaking={speaking ? "true" : undefined}
      >
        <div className="chess-player-info">
          {user ? (
            <ServerAvatar user={user} />
          ) : (
            <span className="chess-color-chip is-large" data-color={color} aria-hidden="true" />
          )}
          <div className="chess-player-meta">
            <div className="chess-player-name-row">
              <span className="chess-color-chip" data-color={color} aria-hidden="true" />
              <strong className="truncate" title={user?.display_name ?? "Покинул игру"}>
                {user?.display_name ?? "Покинул игру"}
              </strong>
              {playerId === selfId && <span className="chess-badge">Вы</span>}
            </div>
            <div className="chess-captured-row">
              {capturedPieces.map((piece, idx) => (
                <span key={`${piece}-${idx}`} className="chess-captured-piece">
                  <ChessPieceSvg color={color === "white" ? "black" : "white"} type={piece} />
                </span>
              ))}
              {lead > 0 && <span className="chess-material-lead">+{lead}</span>}
              {graceSec !== null && (
                <span className="chess-grace-badge" role="status">
                  Отключился · {graceSec} с
                </span>
              )}
            </div>
          </div>
        </div>
        <div
          className="chess-clock"
          data-active={isActiveClock ? "true" : undefined}
          data-low={isLowTime ? "true" : undefined}
          aria-label={color === "white" ? "Часы белых" : "Часы чёрных"}
        >
          {formatChessClock(clockMs)}
        </div>
      </div>
    );
  };

  return (
    <div className="chess-layout">
      <div className="chess-board-column">
        {renderPlayerCard(topColor)}

        <div className="chess-board-stage">
          <ChessBoard
            fen={displayedFen}
            flipped={flipped}
            theme={boardTheme}
            interactive={state.phase === "playing" && isPlayer && !isViewingHistory}
            myColor={myColor}
            isMyTurn={isMyTurn}
            legalMoves={chess.legal_moves}
            lastMove={displayedLastMove}
            checkedKingSquare={!isViewingHistory ? chess.checked_king_square : undefined}
            premove={premove}
            onSetPremove={setPremove}
            onClearPremove={handleClearPremove}
            onMakeMove={handleMakeMove}
          />

          {showOutcomeOverlay && chess.outcome && (
            <div className="chess-outcome-overlay" role="dialog" aria-label="Результат партии">
              <div className="chess-outcome-card">
                <h3>{outcomeHeadline(chess.outcome)}</h3>
                <p>{endReasonLabel(chess.outcome.reason)}</p>
                <div className="chess-outcome-actions">
                  {isPlayer && state.seats.length === 2 && (
                    <Button
                      disabled={busy || myRematchRequested}
                      onClick={() => {
                        void onAction({ kind: "chess", action: { type: "request_rematch" } });
                      }}
                    >
                      <RotateCcw size={15} aria-hidden="true" />
                      {myRematchRequested ? "Ждём соперника…" : "Реванш (поменять стороны)"}
                    </Button>
                  )}
                  {isPlayer && (
                    <Button
                      variant="ghost"
                      disabled={busy}
                      onClick={() => {
                        void onAction({ kind: "chess", action: { type: "return_to_lobby" } });
                      }}
                    >
                      В лобби
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    onClick={() => setDismissedOutcomeRev(state.revision)}
                  >
                    Смотреть доску
                  </Button>
                </div>
              </div>
            </div>
          )}
        </div>

        {renderPlayerCard(bottomColor)}
      </div>

      <aside className="chess-sidebar" aria-label="Панель шахматной партии">
        <div className="chess-sidebar-header">
          <strong>{timeControlLabel(chess.time_control)}</strong>
          <span className="chess-phase-pill">
            {state.phase === "playing"
              ? (chess.turn === "white" ? "Ход белых" : "Ход чёрных")
              : "Завершена"}
          </span>
        </div>

        {state.phase === "playing" && chess.time_control !== "unlimited" && !chess.clock_running && (
          <p className="chess-hint" role="status">
            Часы запустятся после первых ходов обеих сторон.
          </p>
        )}

        {isViewingHistory && (
          <div className="chess-history-banner" role="status">
            <span>Просмотр хода {activePly} из {chess.moves.length}</span>
            <button
              type="button"
              className="chess-link-btn"
              onClick={() => setViewPly(null)}
            >
              К текущей позиции
            </button>
          </div>
        )}

        {incomingDrawOffer && (
          <div className="chess-offer-banner" role="alert">
            <span>Соперник предлагает ничью</span>
            <div className="chess-offer-actions">
              <Button disabled={busy} onClick={() => void onAction({ kind: "chess", action: { type: "respond_draw", accept: true } })}>
                Принять
              </Button>
              <Button variant="ghost" disabled={busy} onClick={() => void onAction({ kind: "chess", action: { type: "respond_draw", accept: false } })}>
                Отклонить
              </Button>
            </div>
          </div>
        )}

        {incomingTakebackOffer && (
          <div className="chess-offer-banner" role="alert">
            <span>Соперник просит отменить ход</span>
            <div className="chess-offer-actions">
              <Button disabled={busy} onClick={() => void onAction({ kind: "chess", action: { type: "respond_takeback", accept: true } })}>
                Принять
              </Button>
              <Button variant="ghost" disabled={busy} onClick={() => void onAction({ kind: "chess", action: { type: "respond_takeback", accept: false } })}>
                Отклонить
              </Button>
            </div>
          </div>
        )}

        {error && (
          <div className="chess-error-banner" role="alert">
            <span>{error}</span>
            <button type="button" className="chess-link-btn" onClick={onClearError}>Скрыть</button>
          </div>
        )}

        <div className="chess-moves-panel">
          <div ref={moveListRef} className="chess-moves-list" aria-label="История ходов">
            {movePairs.length === 0 ? (
              <p className="chess-moves-empty">Ходов пока нет</p>
            ) : (
              movePairs.map((pair) => (
                <div key={pair.moveNumber} className="chess-move-row">
                  <span className="chess-move-num">{pair.moveNumber}.</span>
                  {pair.white && (
                    <button
                      type="button"
                      className="chess-move-btn"
                      data-active={activePly === pair.white.ply ? "true" : undefined}
                      onClick={() => setViewPly(pair.white!.ply === chess.moves.length ? null : pair.white!.ply)}
                    >
                      {pair.white.san}
                    </button>
                  )}
                  {pair.black && (
                    <button
                      type="button"
                      className="chess-move-btn"
                      data-active={activePly === pair.black.ply ? "true" : undefined}
                      onClick={() => setViewPly(pair.black!.ply === chess.moves.length ? null : pair.black!.ply)}
                    >
                      {pair.black.san}
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
          <div className="chess-history-nav" role="group" aria-label="Навигация по истории">
            <button type="button" aria-label="В начало" disabled={activePly <= 0} onClick={() => setViewPly(0)}>
              <ChevronsLeft size={15} aria-hidden="true" />
            </button>
            <button type="button" aria-label="Предыдущий ход" disabled={activePly <= 0} onClick={() => setViewPly(Math.max(0, activePly - 1))}>
              <ChevronLeft size={15} aria-hidden="true" />
            </button>
            <button type="button" aria-label="Следующий ход" disabled={activePly >= chess.moves.length} onClick={() => setViewPly(activePly + 1 >= chess.moves.length ? null : activePly + 1)}>
              <ChevronRight size={15} aria-hidden="true" />
            </button>
            <button type="button" aria-label="К текущей позиции" disabled={!isViewingHistory} onClick={() => setViewPly(null)}>
              <ChevronsRight size={15} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="chess-controls">
          {state.phase === "playing" && isPlayer && (
            <div className="chess-action-row">
              <Button
                variant="ghost"
                disabled={busy || myDrawOfferPending}
                onClick={() => void onAction({ kind: "chess", action: { type: "offer_draw" } })}
              >
                <Handshake size={14} aria-hidden="true" />
                {myDrawOfferPending ? "Предложена" : "Ничья"}
              </Button>
              <Button
                variant="ghost"
                disabled={busy || !canOfferTakeback || myTakebackOfferPending}
                onClick={() => void onAction({ kind: "chess", action: { type: "offer_takeback" } })}
              >
                <Undo2 size={14} aria-hidden="true" />
                {myTakebackOfferPending ? "Ожидание" : "Отмена хода"}
              </Button>
              <Button
                variant="ghost"
                className={confirmResign ? "chess-resign-confirm" : undefined}
                disabled={busy}
                onClick={() => {
                  if (!confirmResign) {
                    setConfirmResign(true);
                    return;
                  }
                  setConfirmResign(false);
                  void onAction({ kind: "chess", action: { type: "resign" } });
                }}
              >
                <Flag size={14} aria-hidden="true" />
                {confirmResign ? "Точно сдаться?" : "Сдаться"}
              </Button>
            </div>
          )}

          {state.phase === "finished" && isPlayer && (
            <div className="chess-action-row">
              {state.seats.length === 2 && (
                <Button
                  disabled={busy || myRematchRequested}
                  onClick={() => void onAction({ kind: "chess", action: { type: "request_rematch" } })}
                >
                  <RotateCcw size={14} aria-hidden="true" />
                  {myRematchRequested ? "Ждём соперника…" : "Реванш"}
                </Button>
              )}
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => void onAction({ kind: "chess", action: { type: "return_to_lobby" } })}
              >
                В лобби
              </Button>
            </div>
          )}

          <div className="chess-utility-row">
            <Button
              variant="ghost"
              aria-label="Перевернуть доску"
              title="Перевернуть доску"
              onClick={() => setFlippedOverride((prev) => !(prev ?? (myColor === "black")))}
            >
              <FlipVertical2 size={14} aria-hidden="true" />Перевернуть
            </Button>
            <label className="chess-theme-select" title="Тема доски">
              <Palette size={14} aria-hidden="true" />
              <select
                aria-label="Тема доски"
                value={boardTheme}
                onChange={(event) => changeTheme(event.currentTarget.value as ChessBoardTheme)}
              >
                {CHESS_BOARD_THEMES.map((item) => (
                  <option key={item.id} value={item.id}>{item.label}</option>
                ))}
              </select>
            </label>
          </div>

          {canClose && (
            <Button variant="ghost" className="chess-close-btn" disabled={busy} onClick={() => void onClose()}>
              <Trash2 size={14} aria-hidden="true" />Закрыть активность
            </Button>
          )}
        </div>

        <div className="chess-spectators">
          <span className="chess-spectators-label">
            <Eye size={13} aria-hidden="true" />Зрители ({state.spectator_ids.length})
          </span>
          {state.spectator_ids.length > 0 && (
            <div className="chess-spectator-avatars">
              {state.spectator_ids.map((uid) => {
                const user = resolveUser(uid);
                return (
                  <span key={uid} className="chess-spectator-avatar" title={user.display_name}>
                    <ServerAvatar user={user} />
                  </span>
                );
              })}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
