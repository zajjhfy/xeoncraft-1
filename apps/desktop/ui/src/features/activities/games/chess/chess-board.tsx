import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import type { ChessColor, ChessPromotion } from "../../../../generated/protocol";
import { ChessPieceSvg } from "./chess-pieces";
import {
  buildArrowGeometry, FILES, findLegalTargets, getPremoveTargets, gridCoordsToSquare, isLightSquare,
  isPromotionMove, parseFenBoard, squareName, squareToGridCoords, toggleArrow, toggleSquareHighlight,
} from "./chess-utils";
import type { BoardArrow, ChessBoardTheme } from "./chess-utils";

const PROMOTION_CHOICES: readonly { role: ChessPromotion; piece: "q" | "r" | "b" | "n"; label: string }[] = [
  { role: "queen", piece: "q", label: "Ферзь" },
  { role: "rook", piece: "r", label: "Ладья" },
  { role: "bishop", piece: "b", label: "Слон" },
  { role: "knight", piece: "n", label: "Конь" },
];

export type PremoveState = {
  from: string;
  to: string;
  promotion?: ChessPromotion;
};

type DragState = {
  pointerId: number;
  from: string;
  pieceColor: ChessColor;
  pieceType: "p" | "n" | "b" | "r" | "q" | "k";
  startX: number;
  startY: number;
  clientX: number;
  clientY: number;
  boardLeft: number;
  boardTop: number;
  boardWidth: number;
  boardHeight: number;
  moved: boolean;
};

type PendingPromotion = {
  from: string;
  to: string;
  isPremove: boolean;
};

export function ChessBoard({
  fen,
  flipped,
  theme,
  interactive,
  myColor,
  isMyTurn,
  legalMoves,
  lastMove,
  checkedKingSquare,
  premove,
  onSetPremove,
  onClearPremove,
  onMakeMove,
}: {
  fen: string;
  flipped: boolean;
  theme: ChessBoardTheme;
  interactive: boolean;
  myColor?: ChessColor;
  isMyTurn: boolean;
  legalMoves: readonly string[];
  lastMove?: { from: string; to: string };
  checkedKingSquare?: string;
  premove: PremoveState | null;
  onSetPremove: (next: PremoveState) => void;
  onClearPremove: () => void;
  onMakeMove: (from: string, to: string, promotion?: ChessPromotion) => void;
}) {
  const boardRef = useRef<HTMLDivElement>(null);
  const arrowMarkerId = useId();
  const [selected, setSelected] = useState<string | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [pendingPromo, setPendingPromo] = useState<PendingPromotion | null>(null);
  const [highlights, setHighlights] = useState<Set<string>>(() => new Set());
  const [arrows, setArrows] = useState<BoardArrow[]>([]);
  const rightDragStart = useRef<string | null>(null);

  const pieces = useMemo(() => parseFenBoard(fen), [fen]);

  // Clear stale selection if board becomes non-interactive or selected piece is gone.
  const effectiveSelected = useMemo(() => {
    if (!interactive || !myColor || !selected) return null;
    const piece = pieces.get(selected);
    return piece && piece.color === myColor ? selected : null;
  }, [interactive, myColor, pieces, selected]);

  const targetSquares = useMemo(() => {
    if (!effectiveSelected || !myColor) return new Set<string>();
    if (isMyTurn) return new Set(findLegalTargets(legalMoves, effectiveSelected));
    return new Set(getPremoveTargets(fen, effectiveSelected, myColor));
  }, [effectiveSelected, fen, isMyTurn, legalMoves, myColor]);

  useEffect(() => {
    if (!pendingPromo) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.stopPropagation();
        setPendingPromo(null);
      }
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [pendingPromo]);

  useEffect(() => {
    if (!interactive || !premove) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClearPremove();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [interactive, onClearPremove, premove]);

  const squareFromClientPoint = useCallback((clientX: number, clientY: number): string | null => {
    const el = boardRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const col = Math.floor(((clientX - rect.left) / rect.width) * 8);
    const row = Math.floor(((clientY - rect.top) / rect.height) * 8);
    return gridCoordsToSquare(col, row, flipped);
  }, [flipped]);

  const commitMoveAttempt = useCallback((from: string, to: string) => {
    if (!interactive || !myColor || from === to) return;
    const movingPiece = pieces.get(from);
    if (!movingPiece || movingPiece.color !== myColor) return;

    if (isMyTurn) {
      const legal = findLegalTargets(legalMoves, from);
      if (!legal.includes(to)) return;
      if (isPromotionMove(legalMoves, from, to)) {
        setPendingPromo({ from, to, isPremove: false });
        setSelected(null);
        return;
      }
      onMakeMove(from, to);
      setSelected(null);
    } else {
      const pseudo = getPremoveTargets(fen, from, myColor);
      if (!pseudo.includes(to)) return;
      const rank = to.charCodeAt(1) - 49;
      const promoRank = myColor === "white" ? 7 : 0;
      if (movingPiece.type === "p" && rank === promoRank) {
        setPendingPromo({ from, to, isPremove: true });
        setSelected(null);
        return;
      }
      onSetPremove({ from, to });
      setSelected(null);
    }
  }, [fen, interactive, isMyTurn, legalMoves, myColor, onMakeMove, onSetPremove, pieces]);

  const clearMarkup = useCallback(() => {
    setHighlights((prev) => (prev.size > 0 ? new Set() : prev));
    setArrows((prev) => (prev.length > 0 ? [] : prev));
  }, []);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const sq = squareFromClientPoint(event.clientX, event.clientY);
    if (event.button === 2) {
      event.preventDefault();
      rightDragStart.current = sq;
      if (premove) onClearPremove();
      return;
    }
    if (event.button !== 0) return;
    clearMarkup();
    setPendingPromo(null);

    if (!sq || !interactive || !myColor) {
      setSelected(null);
      return;
    }

    const piece = pieces.get(sq);
    if (effectiveSelected && targetSquares.has(sq) && sq !== effectiveSelected) {
      commitMoveAttempt(effectiveSelected, sq);
      return;
    }

    if (piece && piece.color === myColor) {
      const rect = event.currentTarget.getBoundingClientRect();
      event.currentTarget.setPointerCapture(event.pointerId);
      setSelected(sq);
      setDrag({
        pointerId: event.pointerId,
        from: sq,
        pieceColor: piece.color,
        pieceType: piece.type,
        startX: event.clientX,
        startY: event.clientY,
        clientX: event.clientX,
        clientY: event.clientY,
        boardLeft: rect.left,
        boardTop: rect.top,
        boardWidth: rect.width,
        boardHeight: rect.height,
        moved: false,
      });
    } else {
      setSelected(null);
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dist = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
    setDrag((prev) => (prev && prev.pointerId === event.pointerId
      ? { ...prev, clientX: event.clientX, clientY: event.clientY, moved: prev.moved || dist > 5 }
      : prev));
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const sq = squareFromClientPoint(event.clientX, event.clientY);
    if (event.button === 2) {
      const startSq = rightDragStart.current;
      rightDragStart.current = null;
      if (!startSq || !sq) return;
      if (startSq === sq) {
        setHighlights((prev) => toggleSquareHighlight(prev, sq));
      } else {
        setArrows((prev) => toggleArrow(prev, startSq, sq));
      }
      return;
    }
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    const currentDrag = drag;
    setDrag(null);
    if (currentDrag.moved && sq && sq !== currentDrag.from) {
      commitMoveAttempt(currentDrag.from, sq);
    }
  };

  const promoGrid = pendingPromo ? squareToGridCoords(pendingPromo.to, flipped) : null;

  return (
    <div
      className="chess-board-wrap"
      data-board-theme={theme}
      onContextMenu={(event) => event.preventDefault()}
    >
      <div
        ref={boardRef}
        className="chess-board"
        role="grid"
        aria-label="Шахматная доска"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => {
          setDrag(null);
          rightDragStart.current = null;
        }}
      >
        {Array.from({ length: 64 }, (_, idx) => {
          const row = Math.floor(idx / 8);
          const col = idx % 8;
          const file = flipped ? 7 - col : col;
          const rank = flipped ? row : 7 - row;
          const sq = squareName(file, rank);
          const light = isLightSquare(file, rank);
          const piece = pieces.get(sq);
          const isSelected = effectiveSelected === sq;
          const isTarget = targetSquares.has(sq);
          const isLast = lastMove?.from === sq || lastMove?.to === sq;
          const isCheck = checkedKingSquare === sq;
          const isPremoveSq = premove?.from === sq || premove?.to === sq;
          const isHighlighted = highlights.has(sq);
          const isDraggingOrigin = Boolean(drag?.moved && drag.from === sq);

          return (
            <div
              key={sq}
              className="chess-square"
              data-light={light ? "true" : "false"}
              data-square={sq}
              data-selected={isSelected ? "true" : undefined}
              data-last-move={isLast ? "true" : undefined}
              data-check={isCheck ? "true" : undefined}
              data-premove={isPremoveSq ? "true" : undefined}
              data-marked={isHighlighted ? "true" : undefined}
              data-capture-target={isTarget && piece ? "true" : undefined}
              role="gridcell"
              aria-label={sq}
            >
              {col === 0 && (
                <span className="chess-coord chess-coord-rank" aria-hidden="true">{rank + 1}</span>
              )}
              {row === 7 && (
                <span className="chess-coord chess-coord-file" aria-hidden="true">{FILES[file]}</span>
              )}
              {piece && !isDraggingOrigin && (
                <div className="chess-piece">
                  <ChessPieceSvg color={piece.color} type={piece.type} />
                </div>
              )}
              {isTarget && !piece && <span className="chess-move-dot" aria-hidden="true" />}
              {isTarget && piece && <span className="chess-capture-ring" aria-hidden="true" />}
            </div>
          );
        })}

        {arrows.length > 0 && (
          <svg
            className="chess-arrows-overlay"
            viewBox="0 0 8 8"
            aria-hidden="true"
          >
            <defs>
              <marker
                id={arrowMarkerId}
                viewBox="0 0 10 10"
                refX="5"
                refY="5"
                markerWidth="3.2"
                markerHeight="3.2"
                orient="auto-start-reverse"
              >
                <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="var(--chess-arrow, rgba(232, 189, 107, 0.86))" />
              </marker>
            </defs>
            {arrows.map((arrow) => {
              const geo = buildArrowGeometry(arrow.from, arrow.to, flipped);
              if (!geo) return null;
              return (
                <polyline
                  key={`${arrow.from}-${arrow.to}`}
                  points={geo.points}
                  fill="none"
                  stroke="var(--chess-arrow, rgba(232, 189, 107, 0.86))"
                  strokeWidth="0.16"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  markerEnd={`url(#${arrowMarkerId})`}
                />
              );
            })}
          </svg>
        )}

        {pendingPromo && promoGrid && myColor && (
          <div
            className="chess-promo-backdrop"
            onPointerDown={(event) => {
              event.stopPropagation();
              setPendingPromo(null);
            }}
          >
            <div
              className="chess-promo-picker"
              style={{
                left: `${promoGrid.col * 12.5}%`,
                top: promoGrid.row === 0 ? "0%" : undefined,
                bottom: promoGrid.row === 7 ? "0%" : undefined,
              }}
              role="menu"
              aria-label="Выбор фигуры для превращения"
              onPointerDown={(event) => event.stopPropagation()}
            >
              {PROMOTION_CHOICES.map((choice) => (
                <button
                  key={choice.role}
                  type="button"
                  className="chess-promo-option"
                  role="menuitem"
                  aria-label={choice.label}
                  title={choice.label}
                  onClick={() => {
                    const promo = pendingPromo;
                    setPendingPromo(null);
                    if (promo.isPremove) {
                      onSetPremove({ from: promo.from, to: promo.to, promotion: choice.role });
                    } else {
                      onMakeMove(promo.from, promo.to, choice.role);
                    }
                  }}
                >
                  <ChessPieceSvg color={myColor} type={choice.piece} />
                </button>
              ))}
            </div>
          </div>
        )}

        {drag?.moved && drag.boardWidth > 0 && (
          <div
            className="chess-drag-piece"
            style={{
              left: `${drag.clientX - drag.boardLeft}px`,
              top: `${drag.clientY - drag.boardTop}px`,
              width: `${drag.boardWidth / 8}px`,
              height: `${drag.boardHeight / 8}px`,
            }}
            aria-hidden="true"
          >
            <ChessPieceSvg color={drag.pieceColor} type={drag.pieceType} />
          </div>
        )}
      </div>
    </div>
  );
}
