import { describe, expect, it } from "vitest";
import { MAX_MESSAGE_BODY_BYTES } from "../generated/protocol";
import type { Message } from "../generated/protocol";
import { applyMessageChange, canSendMessage, continuesMessageGroup, mergeMessages, messageAttempt, messageBytes } from "./chat-model";

function message(seq: string, body = seq): Message {
  return {
    id: seq, channel_id: "text", client_message_id: seq, seq, body,
    author: { id: "reader", display_name: "Лена" }, created_at: "2026-12-13T10:00:00Z",
  };
}

describe("text channels", () => {
  it("groups only consecutive messages by the same author less than ten minutes apart", () => {
    const previous = message("1");
    const next = { ...message("2"), created_at: "2026-12-13T10:09:59.999Z" };
    expect(continuesMessageGroup(next, previous)).toBe(true);
    expect(continuesMessageGroup(next, undefined)).toBe(false);
    expect(continuesMessageGroup(next, { ...previous, author: { ...previous.author, id: "another" } })).toBe(false);
    expect(continuesMessageGroup(next, { ...previous, kind: "pin_notice" })).toBe(false);
    expect(continuesMessageGroup({ ...next, created_at: "2026-12-13T10:10:00Z" }, previous)).toBe(false);
    expect(continuesMessageGroup({ ...next, reply_to: { id: "1", status: "deleted" } }, previous)).toBe(false);
  });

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

  it("allows an image-only message and compares the order of attachments for retries", () => {
    expect(canSendMessage("", 0, true)).toBe(true);
    const first = messageAttempt("", null, undefined, ["first", "second"]);
    expect(messageAttempt("", first, undefined, ["first", "second"])).toBe(first);
    expect(messageAttempt("", first, undefined, ["second", "first"]).client_message_id).not.toBe(first.client_message_id);
  });

  it("does not roll back reactions on a delayed message update or page", () => {
    const older = { ...message("1"), revision: "1" };
    const newer = { ...message("1"), revision: "2", reactions: [{ emoji: "👍", user_ids: ["reader"] }] };
    expect(applyMessageChange([newer], { message: older })).toEqual([newer]);
    expect(mergeMessages([newer], [older])).toEqual([newer]);
  });
});
