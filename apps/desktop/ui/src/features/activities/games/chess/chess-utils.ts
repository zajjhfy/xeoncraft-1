import type {
  ChessColor, ChessEndReason, ChessMoveRecord, ChessOutcome, ChessPromotion, ChessTimeControlPreset,
} from "../../../../generated/protocol";

export const CHESS_BOARD_THEME_STORAGE_KEY = "xeoncraft.activities.chess.boardTheme";
export type ChessBoardTheme = "xeoncraft" | "wood" | "slate";

export const CHESS_BOARD_THEMES: readonly { id: ChessBoardTheme; label: string }[] = [
  { id: "xeoncraft", label: "Тема Xeoncraft" },
  { id: "wood", label: "Классическое дерево" },
  { id: "slate", label: "Сланец" },
];

export const CHESS_TIME_CONTROLS: readonly {
  preset: ChessTimeControlPreset;
  label: string;
  shortLabel: string;
  category: string;
}[] = [
  { preset: "unlimited", label: "Без времени", shortLabel: "∞", category: "Свободно" },
  { preset: "bullet1_0", label: "Bullet 1+0", shortLabel: "1+0", category: "Bullet" },
  { preset: "bullet2_1", label: "Bullet 2+1", shortLabel: "2+1", category: "Bullet" },
  { preset: "blitz3_0", label: "Blitz 3+0", shortLabel: "3+0", category: "Blitz" },
  { preset: "blitz3_2", label: "Blitz 3+2", shortLabel: "3+2", category: "Blitz" },
  { preset: "blitz5_0", label: "Blitz 5+0", shortLabel: "5+0", category: "Blitz" },
  { preset: "rapid10_0", label: "Rapid 10+0", shortLabel: "10+0", category: "Rapid" },
  { preset: "rapid15_10", label: "Rapid 15+10", shortLabel: "15+10", category: "Rapid" },
];

export function timeControlLabel(preset: ChessTimeControlPreset): string {
  return CHESS_TIME_CONTROLS.find((item) => item.preset === preset)?.label ?? preset;
}

export function endReasonLabel(reason: ChessEndReason): string {
  switch (reason) {
    case "checkmate": return "Мат";
    case "stalemate": return "Пат";
    case "timeout": return "Время вышло";
    case "timeout_insufficient_material": return "Время вышло (недостаточно материала — ничья)";
    case "resignation": return "Сдача";
    case "draw_agreement": return "Ничья по соглашению";
    case "threefold_repetition": return "Троекратное повторение позиции";
    case "fifty_move_rule": return "Правило 50 ходов";
    case "insufficient_material": return "Недостаточно материала";
    case "disconnect_forfeit": return "Игрок покинул игру";
  }
}

export function outcomeHeadline(outcome: ChessOutcome): string {
  if (!outcome.winner) return "Ничья";
  return outcome.winner === "white" ? "Победа белых" : "Победа чёрных";
}

export function readChessBoardTheme(): ChessBoardTheme {
  try {
    if (typeof localStorage === "undefined") return "xeoncraft";
    const value = localStorage.getItem(CHESS_BOARD_THEME_STORAGE_KEY);
    if (value === "xeoncraft" || value === "wood" || value === "slate") return value;
    return "xeoncraft";
  } catch {
    return "xeoncraft";
  }
}

export function saveChessBoardTheme(theme: ChessBoardTheme): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(CHESS_BOARD_THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage errors cleanly.
  }
}

export function formatChessClock(ms: number | undefined): string {
  if (ms === undefined) return "∞";
  const clamped = Math.max(0, Math.floor(ms));
  if (clamped < 20_000) {
    const totalTenths = Math.floor(clamped / 100);
    const tenths = totalTenths % 10;
    const totalSeconds = Math.floor(totalTenths / 10);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${String(seconds).padStart(2, "0")}.${tenths}`;
  }
  const totalSeconds = Math.ceil(clamped / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export type PieceType = "p" | "n" | "b" | "r" | "q" | "k";
export type BoardPiece = {
  color: ChessColor;
  type: PieceType;
};

export const FILES = ["a", "b", "c", "d", "e", "f", "g", "h"] as const;

export function squareName(file: number, rank: number): string {
  return `${FILES[file]}${rank + 1}`;
}

export function parseSquare(square: string): { file: number; rank: number } | null {
  if (square.length !== 2) return null;
  const file = square.charCodeAt(0) - 97;
  const rank = square.charCodeAt(1) - 49;
  if (file < 0 || file > 7 || rank < 0 || rank > 7) return null;
  return { file, rank };
}

export function isLightSquare(file: number, rank: number): boolean {
  return (file + rank) % 2 === 1;
}

export function squareToGridCoords(square: string, flipped: boolean): { col: number; row: number } | null {
  const parsed = parseSquare(square);
  if (!parsed) return null;
  return flipped
    ? { col: 7 - parsed.file, row: parsed.rank }
    : { col: parsed.file, row: 7 - parsed.rank };
}

export function gridCoordsToSquare(col: number, row: number, flipped: boolean): string | null {
  if (col < 0 || col > 7 || row < 0 || row > 7) return null;
  const file = flipped ? 7 - col : col;
  const rank = flipped ? row : 7 - row;
  return squareName(file, rank);
}

export function parseFenBoard(fen: string): Map<string, BoardPiece> {
  const board = new Map<string, BoardPiece>();
  const placement = fen.split(" ", 1)[0] ?? "";
  const rows = placement.split("/");
  if (rows.length !== 8) return board;
  for (let rowIdx = 0; rowIdx < 8; rowIdx++) {
    const rank = 7 - rowIdx;
    let file = 0;
    for (const ch of rows[rowIdx]) {
      if (ch >= "1" && ch <= "8") {
        file += ch.charCodeAt(0) - 48;
      } else {
        const lower = ch.toLowerCase();
        if (lower === "p" || lower === "n" || lower === "b" || lower === "r" || lower === "q" || lower === "k") {
          if (file < 8) {
            board.set(squareName(file, rank), {
              color: ch === lower ? "black" : "white",
              type: lower,
            });
          }
          file += 1;
        }
      }
    }
  }
  return board;
}

const PIECE_VALUES: Readonly<Record<PieceType, number>> = {
  p: 1,
  n: 3,
  b: 3,
  r: 5,
  q: 9,
  k: 0,
};

const STARTING_COUNTS: Readonly<Record<Exclude<PieceType, "k">, number>> = {
  q: 1,
  r: 2,
  b: 2,
  n: 2,
  p: 8,
};

const CAPTURE_ORDER: readonly Exclude<PieceType, "k">[] = ["q", "r", "b", "n", "p"];

export type CapturedSummary = {
  byWhite: Exclude<PieceType, "k">[];
  byBlack: Exclude<PieceType, "k">[];
  /** Positive means white is ahead in material; negative means black is ahead. */
  delta: number;
};

export function computeCapturedPieces(fen: string): CapturedSummary {
  const board = parseFenBoard(fen);
  const counts: Record<ChessColor, Record<PieceType, number>> = {
    white: { p: 0, n: 0, b: 0, r: 0, q: 0, k: 0 },
    black: { p: 0, n: 0, b: 0, r: 0, q: 0, k: 0 },
  };
  let whiteMaterial = 0;
  let blackMaterial = 0;
  for (const piece of board.values()) {
    counts[piece.color][piece.type] += 1;
    if (piece.color === "white") whiteMaterial += PIECE_VALUES[piece.type];
    else blackMaterial += PIECE_VALUES[piece.type];
  }
  const byWhite: Exclude<PieceType, "k">[] = [];
  const byBlack: Exclude<PieceType, "k">[] = [];
  for (const type of CAPTURE_ORDER) {
    const missingBlack = Math.max(0, STARTING_COUNTS[type] - counts.black[type]);
    for (let i = 0; i < missingBlack; i++) byWhite.push(type);
    const missingWhite = Math.max(0, STARTING_COUNTS[type] - counts.white[type]);
    for (let i = 0; i < missingWhite; i++) byBlack.push(type);
  }
  return { byWhite, byBlack, delta: whiteMaterial - blackMaterial };
}

export function isPromotionMove(legalMoves: readonly string[], from: string, to: string): boolean {
  const prefix = `${from}${to}`;
  return legalMoves.some((uci) => uci.length === 5 && uci.startsWith(prefix));
}

export function findLegalTargets(legalMoves: readonly string[], from: string): string[] {
  const seen = new Set<string>();
  for (const uci of legalMoves) {
    if (uci.startsWith(from) && uci.length >= 4) {
      seen.add(uci.slice(2, 4));
    }
  }
  return [...seen];
}

export function promotionSuffix(promotion: ChessPromotion): string {
  switch (promotion) {
    case "queen": return "q";
    case "rook": return "r";
    case "bishop": return "b";
    case "knight": return "n";
  }
}

export function matchLegalUci(
  legalMoves: readonly string[],
  from: string,
  to: string,
  promotion?: ChessPromotion,
): string | null {
  const exact = promotion ? `${from}${to}${promotionSuffix(promotion)}` : `${from}${to}`;
  if (legalMoves.includes(exact)) return exact;
  if (!promotion) {
    const queenPromo = `${from}${to}q`;
    if (legalMoves.includes(queenPromo)) return queenPromo;
  }
  return null;
}

/**
 * Lichess-style pseudo-legal premove geometry: allows moves that are geometrically valid
 * for the player's own piece regardless of pins, intervening pieces for sliding rays,
 * or occupancy of capture squares (so a premove can anticipate recapturing).
 */
export function getPremoveTargets(fen: string, fromSquare: string, myColor: ChessColor): string[] {
  const board = parseFenBoard(fen);
  const piece = board.get(fromSquare);
  if (!piece || piece.color !== myColor) return [];
  const origin = parseSquare(fromSquare);
  if (!origin) return [];
  const targets = new Set<string>();
  const add = (f: number, r: number) => {
    if (f >= 0 && f <= 7 && r >= 0 && r <= 7 && (f !== origin.file || r !== origin.rank)) {
      targets.add(squareName(f, r));
    }
  };

  switch (piece.type) {
    case "p": {
      const dir = myColor === "white" ? 1 : -1;
      const startRank = myColor === "white" ? 1 : 6;
      add(origin.file, origin.rank + dir);
      if (origin.rank === startRank) add(origin.file, origin.rank + dir * 2);
      add(origin.file - 1, origin.rank + dir);
      add(origin.file + 1, origin.rank + dir);
      break;
    }
    case "n": {
      const jumps = [
        [-2, -1], [-2, 1], [-1, -2], [-1, 2],
        [1, -2], [1, 2], [2, -1], [2, 1],
      ];
      for (const [df, dr] of jumps) add(origin.file + df, origin.rank + dr);
      break;
    }
    case "b": {
      for (let d = 1; d < 8; d++) {
        add(origin.file + d, origin.rank + d);
        add(origin.file + d, origin.rank - d);
        add(origin.file - d, origin.rank + d);
        add(origin.file - d, origin.rank - d);
      }
      break;
    }
    case "r": {
      for (let i = 0; i < 8; i++) {
        add(origin.file, i);
        add(i, origin.rank);
      }
      break;
    }
    case "q": {
      for (let i = 0; i < 8; i++) {
        add(origin.file, i);
        add(i, origin.rank);
      }
      for (let d = 1; d < 8; d++) {
        add(origin.file + d, origin.rank + d);
        add(origin.file + d, origin.rank - d);
        add(origin.file - d, origin.rank + d);
        add(origin.file - d, origin.rank - d);
      }
      break;
    }
    case "k": {
      for (let df = -1; df <= 1; df++) {
        for (let dr = -1; dr <= 1; dr++) {
          if (df !== 0 || dr !== 0) add(origin.file + df, origin.rank + dr);
        }
      }
      const homeRank = myColor === "white" ? 0 : 7;
      if (origin.file === 4 && origin.rank === homeRank) {
        add(6, homeRank);
        add(2, homeRank);
      }
      break;
    }
  }
  return [...targets];
}

export type MovePair = {
  moveNumber: number;
  white?: ChessMoveRecord;
  black?: ChessMoveRecord;
};

export function pairMoves(moves: readonly ChessMoveRecord[]): MovePair[] {
  const pairs: MovePair[] = [];
  for (let i = 0; i < moves.length; i += 2) {
    pairs.push({
      moveNumber: Math.floor(i / 2) + 1,
      white: moves[i],
      black: moves[i + 1],
    });
  }
  return pairs;
}

export function fenAtPly(initialFen: string, moves: readonly ChessMoveRecord[], plyIndex: number): string {
  if (plyIndex <= 0) return initialFen;
  const clamped = Math.min(plyIndex, moves.length);
  return moves[clamped - 1]?.fen_after ?? initialFen;
}

export function lastMoveAtPly(
  moves: readonly ChessMoveRecord[],
  plyIndex: number,
): { from: string; to: string } | undefined {
  if (plyIndex <= 0) return undefined;
  const record = moves[Math.min(plyIndex, moves.length) - 1];
  if (!record || record.uci.length < 4) return undefined;
  return { from: record.uci.slice(0, 2), to: record.uci.slice(2, 4) };
}

export type BoardArrow = { from: string; to: string };

export function toggleSquareHighlight(current: ReadonlySet<string>, square: string): Set<string> {
  const next = new Set(current);
  if (next.has(square)) next.delete(square);
  else next.add(square);
  return next;
}

export function toggleArrow(current: readonly BoardArrow[], from: string, to: string): BoardArrow[] {
  if (from === to) return [...current];
  const index = current.findIndex((arrow) => arrow.from === from && arrow.to === to);
  if (index >= 0) {
    return current.filter((_, idx) => idx !== index);
  }
  return [...current, { from, to }];
}

export function isKnightVector(from: string, to: string): boolean {
  const a = parseSquare(from);
  const b = parseSquare(to);
  if (!a || !b) return false;
  const df = Math.abs(b.file - a.file);
  const dr = Math.abs(b.rank - a.rank);
  return (df === 1 && dr === 2) || (df === 2 && dr === 1);
}

export type ArrowGeometry = {
  kind: "straight" | "knight";
  points: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
};

/** Computes SVG path points in an 8×8 viewBox coordinate space (each square is 1×1). */
export function buildArrowGeometry(from: string, to: string, flipped: boolean): ArrowGeometry | null {
  const start = squareToGridCoords(from, flipped);
  const end = squareToGridCoords(to, flipped);
  if (!start || !end) return null;
  const sx = start.col + 0.5;
  const sy = start.row + 0.5;
  const ex = end.col + 0.5;
  const ey = end.row + 0.5;
  const dx = ex - sx;
  const dy = ey - sy;
  const trim = 0.24;

  if (isKnightVector(from, to)) {
    const absDx = Math.abs(dx);
    const absDy = Math.abs(dy);
    // Go along the longer axis first, then turn 90 degrees.
    const elbowX = absDx > absDy ? ex : sx;
    const elbowY = absDx > absDy ? sy : ey;
    const segDx = ex - elbowX;
    const segDy = ey - elbowY;
    const segLen = Math.hypot(segDx, segDy) || 1;
    const tipX = ex - (segDx / segLen) * trim;
    const tipY = ey - (segDy / segLen) * trim;
    return {
      kind: "knight",
      points: `${sx},${sy} ${elbowX},${elbowY} ${tipX},${tipY}`,
      x1: elbowX,
      y1: elbowY,
      x2: tipX,
      y2: tipY,
    };
  }

  const len = Math.hypot(dx, dy) || 1;
  const tipX = ex - (dx / len) * trim;
  const tipY = ey - (dy / len) * trim;
  return {
    kind: "straight",
    points: `${sx},${sy} ${tipX},${tipY}`,
    x1: sx,
    y1: sy,
    x2: tipX,
    y2: tipY,
  };
}
