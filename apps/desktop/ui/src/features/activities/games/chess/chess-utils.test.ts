import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildArrowGeometry, CHESS_BOARD_THEME_STORAGE_KEY, computeCapturedPieces, endReasonLabel,
  fenAtPly, formatChessClock, getPremoveTargets, lastMoveAtPly, matchLegalUci, outcomeHeadline,
  pairMoves, parseFenBoard, readChessBoardTheme, saveChessBoardTheme, toggleArrow,
  toggleSquareHighlight,
} from "./chess-utils";

const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

afterEach(() => vi.unstubAllGlobals());

describe("chess-utils", () => {
  it("parses FEN boards, captured pieces, and material advantage", () => {
    const start = parseFenBoard(START_FEN);
    expect(start.size).toBe(32);
    expect(start.get("e1")).toEqual({ color: "white", type: "k" });
    expect(start.get("d8")).toEqual({ color: "black", type: "q" });

    const cap = computeCapturedPieces("rnb1kbnr/pppppppp/8/8/8/8/PPPPPPP1/RNBQKBNR w KQkq - 0 1");
    expect(cap.byWhite).toEqual(["q"]);
    expect(cap.byBlack).toEqual(["p"]);
    expect(cap.delta).toBe(8);
  });

  it("generates Lichess-style pseudo-legal premove targets including castling and captures", () => {
    const pawnTargets = getPremoveTargets(START_FEN, "e2", "white");
    expect(pawnTargets.sort()).toEqual(["d3", "e3", "e4", "f3"]);

    const blackPawn = getPremoveTargets(START_FEN, "a7", "black");
    expect(blackPawn.sort()).toEqual(["a5", "a6", "b6"]);

    const knight = getPremoveTargets(START_FEN, "g1", "white");
    expect(knight.sort()).toEqual(["e2", "f3", "h3"]);

    const king = getPremoveTargets(START_FEN, "e1", "white");
    expect(king).toContain("g1");
    expect(king).toContain("c1");
    expect(king).toContain("e2");
    expect(king).toContain("d1");
    expect(king).toContain("f1");

    // Sliding pieces ignore blocking pieces for premove geometry.
    const rook = getPremoveTargets(START_FEN, "a1", "white");
    expect(rook).toContain("a8");
    expect(rook).toContain("h1");
    expect(rook).not.toContain("b2");

    // Wrong color yields empty.
    expect(getPremoveTargets(START_FEN, "e7", "white")).toEqual([]);
  });

  it("matches legal moves including auto-queen promotion fallback", () => {
    const moves = ["e2e4", "e7e8q", "e7e8r", "e7e8b", "e7e8n"];
    expect(matchLegalUci(moves, "e2", "e4")).toBe("e2e4");
    expect(matchLegalUci(moves, "e7", "e8")).toBe("e7e8q");
    expect(matchLegalUci(moves, "e7", "e8", "knight")).toBe("e7e8n");
    expect(matchLegalUci(moves, "a2", "a4")).toBeNull();
  });

  it("builds RMB square highlights and arrow geometries including knight L-arrows", () => {
    let marked = new Set<string>();
    marked = toggleSquareHighlight(marked, "e4");
    expect(marked.has("e4")).toBe(true);
    marked = toggleSquareHighlight(marked, "e4");
    expect(marked.has("e4")).toBe(false);

    let arrows = toggleArrow([], "e2", "e4");
    expect(arrows).toEqual([{ from: "e2", to: "e4" }]);
    arrows = toggleArrow(arrows, "e2", "e4");
    expect(arrows).toEqual([]);
    expect(toggleArrow([], "e2", "e2")).toEqual([]);

    const straight = buildArrowGeometry("e2", "e4", false);
    expect(straight?.kind).toBe("straight");
    const knight = buildArrowGeometry("g1", "f3", false);
    expect(knight?.kind).toBe("knight");
    expect(knight?.points.split(" ")).toHaveLength(3);
  });

  it("pairs SAN moves and looks up history FEN and last move per ply", () => {
    const moves = [
      { ply: 1, uci: "e2e4", san: "e4", fen_after: "fen1" },
      { ply: 2, uci: "e7e5", san: "e5", fen_after: "fen2" },
      { ply: 3, uci: "g1f3", san: "Nf3", fen_after: "fen3" },
    ];
    const pairs = pairMoves(moves);
    expect(pairs).toHaveLength(2);
    expect(pairs[0]).toMatchObject({ moveNumber: 1, white: { san: "e4" }, black: { san: "e5" } });
    expect(pairs[1]).toMatchObject({ moveNumber: 2, white: { san: "Nf3" }, black: undefined });

    expect(fenAtPly(START_FEN, moves, 0)).toBe(START_FEN);
    expect(fenAtPly(START_FEN, moves, 2)).toBe("fen2");
    expect(fenAtPly(START_FEN, moves, 99)).toBe("fen3");
    expect(lastMoveAtPly(moves, 0)).toBeUndefined();
    expect(lastMoveAtPly(moves, 3)).toEqual({ from: "g1", to: "f3" });
  });

  it("formats clocks with tenths under 20 seconds and persists board theme", () => {
    expect(formatChessClock(undefined)).toBe("∞");
    expect(formatChessClock(180_000)).toBe("3:00");
    expect(formatChessClock(19_450)).toBe("0:19.4");
    expect(formatChessClock(0)).toBe("0:00.0");

    expect(outcomeHeadline({ winner: "white", reason: "checkmate" })).toBe("Победа белых");
    expect(outcomeHeadline({ reason: "stalemate" })).toBe("Ничья");
    expect(endReasonLabel("disconnect_forfeit")).toBe("Игрок покинул игру");

    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    expect(readChessBoardTheme()).toBe("xeoncraft");
    saveChessBoardTheme("wood");
    expect(storage.get(CHESS_BOARD_THEME_STORAGE_KEY)).toBe("wood");
    expect(readChessBoardTheme()).toBe("wood");
    storage.set(CHESS_BOARD_THEME_STORAGE_KEY, "invalid");
    expect(readChessBoardTheme()).toBe("xeoncraft");
  });
});
