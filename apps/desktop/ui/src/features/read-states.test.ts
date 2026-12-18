import { describe, expect, it } from "vitest";
import type { Channel, ChannelReadState, Message } from "../generated/protocol";
import {
  applyLiveMessageToReadState,
  applyOptimisticMarkRead,
  createReadStateMap,
  formatUnreadCount,
  mergeFetchedReadStates,
  mergeServerReadState,
} from "./read-states";

const textChannel: Channel = {
  id: "ch-text",
  slug: "general",
  name: "Общий",
  kind: "text",
  position: 10,
};

const voiceChannel: Channel = {
  id: "ch-voice",
  slug: "voice",
  name: "Голос",
  kind: "voice",
  position: 20,
};

function makeMessage(seq: number, authorId = "other", kind?: Message["kind"]): Message {
  return {
    id: `msg-${seq}`,
    channel_id: textChannel.id,
    author: { id: authorId, display_name: authorId === "self" ? "Я" : "Собеседник" },
    client_message_id: `client-${seq}`,
    seq: String(seq),
    body: `Сообщение ${seq}`,
    created_at: "2026-12-18T00:00:00Z",
    kind,
  };
}

describe("read-states model", () => {
  it("formats unread counts from 1 to 99 and caps higher counts as 99+", () => {
    expect(formatUnreadCount(-5)).toBeNull();
    expect(formatUnreadCount(0)).toBeNull();
    expect(formatUnreadCount(1)).toBe("1");
    expect(formatUnreadCount(42)).toBe("42");
    expect(formatUnreadCount(99)).toBe("99");
    expect(formatUnreadCount(100)).toBe("99+");
    expect(formatUnreadCount(1234)).toBe("99+");
  });

  it("initializes text channels and applies live messages accurately", () => {
    const initial = createReadStateMap([textChannel, voiceChannel]);
    expect(initial.has(textChannel.id)).toBe(true);
    expect(initial.has(voiceChannel.id)).toBe(false);

    let state = initial.get(textChannel.id);
    // Other user's message increments unread count and records firstUnreadSeq.
    state = applyLiveMessageToReadState(state, makeMessage(1, "other"), "self", false);
    expect(state).toMatchObject({
      lastReadSeq: 0n,
      latestSeq: 1n,
      unreadCount: 1,
      firstUnreadSeq: 1n,
    });

    // Duplicate seq is ignored.
    state = applyLiveMessageToReadState(state, makeMessage(1, "other"), "self", false);
    expect(state.unreadCount).toBe(1);

    // Pin notice advances latestSeq without incrementing unread count.
    state = applyLiveMessageToReadState(state, makeMessage(2, "other", "pin_notice"), "self", false);
    expect(state).toMatchObject({
      lastReadSeq: 0n,
      latestSeq: 2n,
      unreadCount: 1,
      firstUnreadSeq: 1n,
    });

    // Another user message increments to 2 while preserving firstUnreadSeq.
    state = applyLiveMessageToReadState(state, makeMessage(3, "other"), "self", false);
    expect(state).toMatchObject({
      lastReadSeq: 0n,
      latestSeq: 3n,
      unreadCount: 2,
      firstUnreadSeq: 1n,
    });

    // Own message advances lastReadSeq and clears unread count.
    state = applyLiveMessageToReadState(state, makeMessage(4, "self"), "self", false);
    expect(state).toMatchObject({
      lastReadSeq: 4n,
      latestSeq: 4n,
      unreadCount: 0,
      firstUnreadSeq: null,
    });

    // Live message while actively reading at bottom marks immediately without flashing unread.
    state = applyLiveMessageToReadState(state, makeMessage(5, "other"), "self", true);
    expect(state).toMatchObject({
      lastReadSeq: 5n,
      latestSeq: 5n,
      unreadCount: 0,
      firstUnreadSeq: null,
    });
  });

  it("merges server snapshots monotonically and preserves concurrent live unread messages", () => {
    const serverSnapshot: ChannelReadState = {
      channel_id: textChannel.id,
      last_read_seq: "10",
      latest_seq: "12",
      unread_count: 2,
      first_unread_seq: "11",
    };
    let state = mergeServerReadState(undefined, serverSnapshot);
    state = applyLiveMessageToReadState(state, makeMessage(13, "other"), "self", false);
    expect(state).toMatchObject({ unreadCount: 3, firstUnreadSeq: 11n, latestSeq: 13n });

    // Stale server update with older last_read_seq cannot rewind local optimistic mark-read.
    const optimistic = applyOptimisticMarkRead(state, textChannel.id, 13n);
    expect(optimistic).toMatchObject({ lastReadSeq: 13n, unreadCount: 0, firstUnreadSeq: null });
    const afterStale = mergeServerReadState(optimistic, serverSnapshot);
    expect(afterStale.lastReadSeq).toBe(13n);
    expect(afterStale.unreadCount).toBe(0);

    // Server mark-read up to 12 while live seq 13 arrived keeps seq 13 unread.
    const afterPartialServer = mergeServerReadState(state, {
      channel_id: textChannel.id,
      last_read_seq: "12",
      latest_seq: "12",
      unread_count: 0,
    });
    expect(afterPartialServer).toMatchObject({
      lastReadSeq: 12n,
      latestSeq: 13n,
      unreadCount: 1,
      firstUnreadSeq: 13n,
    });
  });

  it("reconciles fetched read states with in-flight WebSocket events without double-counting", () => {
    const current = createReadStateMap([textChannel]);
    const fetched: ChannelReadState[] = [
      {
        channel_id: textChannel.id,
        last_read_seq: "5",
        latest_seq: "7",
        unread_count: 2,
        first_unread_seq: "6",
      },
    ];
    const merged = mergeFetchedReadStates(
      current,
      fetched,
      [
        // Already included in fetched (seq 7 <= latest_seq 7) -> must not double count.
        { type: "message", message: makeMessage(7, "other"), markImmediately: false },
        // Arrived after snapshot (seq 8 > 7) -> must count.
        { type: "message", message: makeMessage(8, "other"), markImmediately: false },
      ],
      "self",
    );
    expect(merged.get(textChannel.id)).toMatchObject({
      lastReadSeq: 5n,
      latestSeq: 8n,
      unreadCount: 3,
      firstUnreadSeq: 6n,
    });
  });
});
