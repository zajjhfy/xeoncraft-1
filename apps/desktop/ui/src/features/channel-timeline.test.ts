import { describe, expect, it, vi } from "vitest";
import type { Message, MessagePage } from "../generated/protocol";
import { ChannelTimeline } from "./channel-timeline";

function message(seq: number): Message {
  const id = seq.toString();
  return {
    id, channel_id: "text", client_message_id: id, seq: id, body: id,
    author: { id: "reader", display_name: "Лена" }, created_at: "2026-12-13T10:00:00Z",
  };
}

function page(head: number, seqs: number[], nextAfter?: number): MessagePage {
  return {
    snapshot_seq: String(head), messages: seqs.map(message),
    next_after: nextAfter === undefined ? null : String(nextAfter), next_before: null,
  };
}

function fixture(capacity?: number) {
  const timeline = new ChannelTimeline(capacity);
  const signal = new AbortController().signal;
  const applied: string[] = [];
  const apply = (messages: Message[]) => { applied.push(...messages.map(({ seq }) => seq)); };
  return { timeline, signal, applied, apply };
}

describe("channel recovery", () => {
  it("only fetches newer messages when the saved history version still matches", async () => {
    const { timeline, signal, applied, apply } = fixture();
    timeline.restoreCursor("10");
    const read = vi.fn().mockResolvedValue({ ...page(11, [11]), history_version: "original" });
    await expect(timeline.syncHistory(read, apply, signal, {
      version: "original", verify: true, nextBefore: "5",
    })).resolves.toBe("original");
    expect(read).toHaveBeenCalledExactlyOnceWith({ after: "10", until: undefined });
    expect(applied).toEqual(["11"]);
  });

  it("replaces the cached range when an edit or delete occurred while disconnected", async () => {
    const { timeline, signal } = fixture();
    timeline.restoreCursor("10");
    const read = vi.fn()
      .mockResolvedValueOnce({ ...page(11, [11]), history_version: "edited" })
      .mockResolvedValueOnce({ ...page(11, [5, 6, 8, 10, 11]), history_version: "edited" });
    const apply = vi.fn();
    await expect(timeline.syncHistory(read, apply, signal, {
      version: "original", verify: true, nextBefore: "5",
    })).resolves.toBe("edited");
    expect(read).toHaveBeenNthCalledWith(2, { after: "4", until: undefined });
    expect(apply).toHaveBeenCalledExactlyOnceWith([5, 6, 8, 10, 11].map(message), undefined, "4");
  });

  it("does not trust a mixed-version response from consecutive pages", async () => {
    const { timeline, signal, apply } = fixture();
    timeline.restoreCursor("5");
    const read = vi.fn()
      .mockResolvedValueOnce({ ...page(10, [5, 6], 6), history_version: "first" })
      .mockResolvedValueOnce({ ...page(10, [9, 10]), history_version: "last" });
    await expect(timeline.syncHistory(read, apply, signal, { verify: true, nextBefore: "5" }))
      .resolves.toBeUndefined();
    expect(timeline.checkpoint).toBe("10");
  });

  it("requests a new initial page when the cached cursor is ahead of the server", async () => {
    const { timeline, signal } = fixture();
    timeline.restoreCursor("10");
    const initial = { ...page(7, [6, 7]), history_version: "restored" };
    const read = vi.fn().mockResolvedValueOnce(page(7, [])).mockResolvedValueOnce(initial);
    const apply = vi.fn();
    await expect(timeline.syncHistory(read, apply, signal, {
      version: "original", verify: true, nextBefore: "5",
    })).resolves.toBe("restored");
    expect(read).toHaveBeenNthCalledWith(2, {});
    expect(apply).toHaveBeenCalledExactlyOnceWith(initial.messages, initial, "0");
  });

  it("merges the initial snapshot with events received while it was loading", async () => {
    const { timeline, signal, applied, apply } = fixture();
    await timeline.reconcile(async () => {
      timeline.offer(message(11));
      timeline.offer(message(10));
      timeline.offer(message(11)); // Overlap between a live event and POST confirmation.
      return page(10, [9, 10]);
    }, apply, signal);
    apply(timeline.drain());
    expect(applied).toEqual(["9", "10", "11"]);
  });

  it("recovers a gap by pinning the first snapshot and retaining newer events", async () => {
    const { timeline, signal, applied, apply } = fixture();
    await timeline.reconcile(async () => page(1, [1]), apply, signal);
    timeline.offer(message(4));
    expect(timeline.drain()).toEqual([]);
    expect(timeline.hasGap).toBe(true);

    const read = vi.fn()
      .mockResolvedValueOnce(page(4, [2, 3], 3))
      .mockImplementationOnce(async () => {
        timeline.offer(message(5));
        return page(4, [4]);
      });
    await timeline.reconcile(read, apply, signal);
    expect(read).toHaveBeenNthCalledWith(1, { after: "1", until: undefined });
    expect(read).toHaveBeenNthCalledWith(2, { after: "3", until: "4" });
    apply(timeline.drain());
    expect(applied).toEqual(["1", "2", "3", "4", "5"]);
  });

  it("recovers the lost last event on a periodic check without receiving a newer event", async () => {
    const { timeline, signal, applied, apply } = fixture();
    await timeline.reconcile(async () => page(1, [1]), apply, signal);
    expect(timeline.hasGap).toBe(false);
    const read = vi.fn().mockResolvedValue(page(2, [2]));
    await timeline.reconcile(read, apply, signal);
    expect(read).toHaveBeenCalledWith({ after: "1", until: undefined });
    expect(applied).toEqual(["1", "2"]);
  });

  it("signals overflow and recovers discarded events from the continuous cursor", async () => {
    const { timeline, signal, applied, apply } = fixture(2);
    await timeline.reconcile(async () => page(1, [1]), apply, signal);
    expect(timeline.offer(message(2))).toBe(false);
    expect(timeline.offer(message(3))).toBe(false);
    expect(timeline.offer(message(4))).toBe(true);
    expect(timeline.drain()).toEqual([]);
    const read = vi.fn().mockResolvedValue(page(4, [2, 3, 4]));
    await timeline.reconcile(read, apply, signal);
    expect(read).toHaveBeenCalledWith({ after: "1", until: undefined });
    expect(applied).toEqual(["1", "2", "3", "4"]);
  });

  it("does not advance the cursor for an aborted activation or an invalid REST page", async () => {
    const { timeline, signal, applied, apply } = fixture();
    await timeline.reconcile(async () => page(1, [1]), apply, signal);
    const aborted = AbortSignal.abort();
    await expect(timeline.reconcile(async () => page(2, [2]), apply, aborted)).rejects.toThrow();
    await expect(timeline.reconcile(async () => page(3, [3, 2]), apply, signal)).rejects.toThrow(
      "Unordered history page",
    );
    expect(applied).toEqual(["1"]);
    const read = vi.fn().mockResolvedValue(page(3, [2, 3]));
    await timeline.reconcile(read, apply, signal);
    expect(read).toHaveBeenCalledWith({ after: "1", until: undefined });
    expect(applied).toEqual(["1", "2", "3"]);
  });

  it("crosses gaps left by deletes and rereads the loaded window after reconnecting", async () => {
    const { timeline, signal, applied, apply } = fixture();
    await timeline.reconcile(async () => page(3, [1]), apply, signal);
    timeline.offer(message(5));
    expect(timeline.drain()).toEqual([]);
    const read = vi.fn().mockResolvedValue(page(5, [1, 5]));
    await timeline.reconcile(read, apply, signal, "0");
    expect(read).toHaveBeenCalledWith({ after: "0", until: undefined });
    expect(applied).toEqual(["1", "1", "5"]);
    expect(timeline.hasGap).toBe(false);
  });

  it("keeps live deletes over REST results and removes deleted buffered messages", async () => {
    const { timeline } = fixture();
    timeline.offer(message(2));
    await timeline.trackChanges(async (changes) => {
      await Promise.resolve();
      timeline.change({ deletedId: "2" });
      expect(changes).toEqual([{ deletedId: "2" }]);
    });
    expect(timeline.hasGap).toBe(false);
  });
});
