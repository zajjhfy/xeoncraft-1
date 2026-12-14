import { describe, expect, it } from "vitest";
import { MAX_MESSAGE_BODY_BYTES } from "../generated/protocol";
import type { Message } from "../generated/protocol";
import { canSendMessage, mergeMessages, messageAttempt, messageBytes, replaceLatest } from "./chat-model";

function message(seq: string, body = seq): Message {
  return {
    id: seq, channel_id: "text", client_message_id: seq, seq, body,
    author: { id: "reader", display_name: "Лена" }, created_at: "2026-12-13T10:00:00Z",
  };
}

describe("text channels", () => {
  it("counts UTF-8 bytes and rejects Unicode whitespace-only bodies", () => {
    const body = "🦀".repeat(MAX_MESSAGE_BODY_BYTES / 4);
    expect(messageBytes(body)).toBe(MAX_MESSAGE_BODY_BYTES);
    expect(canSendMessage(body, messageBytes(body))).toBe(true);
    expect(canSendMessage(body + "x", messageBytes(body + "x"))).toBe(false);
    expect(canSendMessage(" \u0085\u2003\t", messageBytes(" \u0085\u2003\t"))).toBe(false);
  });

  it("keeps a UUID for an exact retry and replaces it for edited text", () => {
    const initial = messageAttempt(" first ", null);
    expect(initial.client_message_id).toMatch(/^[a-f\d-]{36}$/);
    expect(messageAttempt(" first ", initial)).toBe(initial);
    expect(messageAttempt("first", initial).client_message_id).not.toBe(initial.client_message_id);
  });

  it("sorts and deduplicates messages beyond JavaScript's safe integer range", () => {
    const left = [message("9007199254740994"), message("9007199254740993")];
    const right = [message("9007199254740993"), message("9007199254740992")];
    expect(mergeMessages(left, right).map(({ seq }) => seq)).toEqual([
      "9007199254740992", "9007199254740993", "9007199254740994",
    ]);
  });

  it("preserves confirmed sends newer than an in-flight latest snapshot", () => {
    const result = replaceLatest([message("1"), message("9"), message("11")], {
      snapshot_seq: "10", next_before: "9", next_after: null, messages: [message("9"), message("10")],
    });
    expect(result.map(({ seq }) => seq)).toEqual(["9", "10", "11"]);
  });
});
