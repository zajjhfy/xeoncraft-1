import { describe, expect, it } from "vitest";
import type { ActivityState, ActivitySummary } from "../../generated/protocol";
import {
  applyActivityClosed, applyActivitySnapshot, applyActivityUpdated, resolvePendingActivityOpen,
} from "./store";

const summary = (overrides: Partial<ActivitySummary> = {}): ActivitySummary => ({
  id: "act-1",
  channel_id: "ch-1",
  kind: "chess",
  phase: "lobby",
  created_by: "u-1",
  created_at: "2026-12-28T00:00:00Z",
  player_ids: ["u-1"],
  max_players: 2,
  spectator_count: 0,
  revision: 1,
  meta: "Blitz 3+0",
  ...overrides,
});

const fullState = (overrides: Partial<ActivityState> = {}): ActivityState => ({
  id: "act-1",
  channel_id: "ch-1",
  kind: "chess",
  phase: "lobby",
  created_by: "u-1",
  created_at: "2026-12-28T00:00:00Z",
  revision: 1,
  server_now: "2026-12-28T00:00:00Z",
  seats: [{ slot: "white", user_id: "u-1" }],
  spectator_ids: [],
  payload: {
    kind: "chess",
    data: {
      time_control: "blitz3_0",
      random_sides: false,
      white_player_id: "u-1",
      fen: "start",
      initial_fen: "start",
      turn: "white",
      in_check: false,
      legal_moves: [],
      moves: [],
      white_time_ms: 180_000,
      black_time_ms: 180_000,
      clock_running: false,
      rematch_requested_by: [],
    },
  },
  ...overrides,
});

describe("activities store reducers", () => {
  it("applies snapshot, enforces monotonic revisions on updates, and handles close", () => {
    const initial = applyActivitySnapshot(new Map(), [summary()]);
    expect(initial.summaries.size).toBe(1);

    const updated = applyActivityUpdated(
      initial.summaries,
      initial.states,
      summary({ revision: 3, phase: "playing" }),
      fullState({ revision: 3, phase: "playing" }),
      1000,
    );
    expect(updated.summaries.get("act-1")?.revision).toBe(3);
    expect(updated.states.get("act-1")?.state.phase).toBe("playing");

    // Stale revision is ignored.
    const stale = applyActivityUpdated(
      updated.summaries,
      updated.states,
      summary({ revision: 2, phase: "lobby" }),
      fullState({ revision: 2, phase: "lobby" }),
      2000,
    );
    expect(stale.summaries.get("act-1")?.revision).toBe(3);
    expect(stale.states.get("act-1")?.state.phase).toBe("playing");

    const closed = applyActivityClosed(stale.summaries, stale.states, "act-1");
    expect(closed.summaries.size).toBe(0);
    expect(closed.states.size).toBe(0);
  });

  it("resolves pending activity open across voice channel join flow", () => {
    const summaries = new Map([["act-1", summary()]]);
    const pending = { channelId: "ch-1", activityId: "act-1", sawChannel: false };

    expect(resolvePendingActivityOpen(pending, { phase: "idle", channelId: undefined }, summaries))
      .toEqual({ type: "wait" });
    expect(resolvePendingActivityOpen(pending, { phase: "joining", channelId: "ch-1" }, summaries))
      .toEqual({ type: "wait", sawChannel: true });
    expect(resolvePendingActivityOpen(pending, { phase: "connected", channelId: "ch-1" }, summaries))
      .toEqual({ type: "open", activityId: "act-1" });
    expect(resolvePendingActivityOpen({ ...pending, sawChannel: true }, { phase: "idle", channelId: "ch-1" }, summaries))
      .toEqual({ type: "cancel" });
    expect(resolvePendingActivityOpen(pending, { phase: "connected", channelId: "ch-1" }, new Map()))
      .toEqual({ type: "cancel" });
  });
});
