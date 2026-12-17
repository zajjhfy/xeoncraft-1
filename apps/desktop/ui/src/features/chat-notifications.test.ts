import { describe, expect, it, vi } from "vitest";
import type { Message } from "../generated/protocol";
import { ChatNotifications } from "./chat-notifications";

function message(seq: number, author = "peer", channel = "text"): Message {
  return {
    id: String(seq), client_message_id: String(seq), channel_id: channel, seq: String(seq),
    author: { id: author, display_name: author }, body: "private", created_at: "2026-12-14T12:00:00Z",
  };
}

function fixture() {
  const notify = vi.fn<(channel: string, mention: boolean) => Promise<void>>().mockResolvedValue(undefined);
  const gate = new ChatNotifications({ id: "me", nickname: "lena_01" }, [
    { id: "text", slug: "general", name: "общий", kind: "text", position: 0 },
    { id: "other", slug: "other", name: "другой", kind: "text", position: 1 },
  ], notify);
  return { gate, notify };
}

describe("chat notifications", () => {
  it("only sends the channel label for a new live peer message and ignores duplicates", () => {
    const { gate, notify } = fixture();
    gate.observe(message(5), "live");
    gate.observe(message(5), "live");
    gate.observe(message(6, "me"), "live");
    gate.observe(message(5, "peer", "unlisted"), "live");
    expect(notify).toHaveBeenCalledExactlyOnceWith("общий", false);
  });

  it("ignores reconciled history and a delayed event already seen in REST", () => {
    const { gate, notify } = fixture();
    gate.observe(message(105), "history");
    gate.observe(message(104), "live");
    gate.observe(message(105), "live");
    expect(notify).not.toHaveBeenCalled();
    gate.observe(message(106), "live");
    gate.observe(message(105, "peer", "other"), "live");
    expect(notify.mock.calls).toEqual([["общий", false], ["другой", false]]);
  });

  it("delivers notifications for newly synced text channels and ignores voice channels", () => {
    const { gate, notify } = fixture();
    gate.syncChannels([
      { id: "text", slug: "general", name: "общий", kind: "text", position: 0 },
      { id: "fresh-text", slug: "text-fresh", name: "новости", kind: "text", position: 30 },
      { id: "fresh-voice", slug: "voice-fresh", name: "Игровая", kind: "voice", position: 40 },
    ]);
    gate.observe(message(1, "peer", "fresh-text"), "live");
    gate.observe(message(1, "peer", "fresh-voice"), "live");
    expect(notify).toHaveBeenCalledExactlyOnceWith("новости", false);
  });

  it("notifies once for an exact live mention even when a newer live message arrives first", () => {
    const { gate, notify } = fixture();
    const mention = { ...message(7), body: "Привет, @LENA_01! @lena_01" };
    gate.observe({ ...message(6), body: "@lena_01" }, "history");
    gate.observe({ ...message(6), body: "@lena_01" }, "live");
    gate.observe({ ...message(8), body: "@lena_01_extra and email@lena_01.net" }, "live");
    gate.observe(mention, "live");
    gate.observe(mention, "live");
    gate.observe({ ...message(9, "me"), body: "@lena_01" }, "live");
    gate.observe({ ...message(10), body: "@lena_01", kind: "pin_notice" }, "live");
    expect(notify.mock.calls).toEqual([["общий", false], ["общий", true]]);
  });

  it("keeps mentions in do not disturb and never replays muted messages", () => {
    const { gate, notify } = fixture();
    gate.observe(message(1), "live", true);
    gate.observe({ ...message(2), body: "Привет, @lena_01!" }, "live", true);
    gate.observe(message(1), "live");
    gate.observe(message(3), "live");
    expect(notify.mock.calls).toEqual([["общий", true], ["общий", false]]);
  });
});
