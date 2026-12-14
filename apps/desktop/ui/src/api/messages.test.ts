import { afterEach, expect, it, vi } from "vitest";
import type { Message } from "../generated/protocol";
import { readMessages, sendMessage } from "./client";

const profile = { origin: "https://host.example.ts.net", server_id: "installation" };
const message: Message = {
  id: "id", channel_id: "text", author: { id: "author", display_name: "Лена" },
  client_message_id: "message-id", seq: "9223372036854775807", body: " текст ",
  created_at: "2026-12-13T10:00:00Z",
};

afterEach(() => vi.unstubAllGlobals());

it("sends snapshot cursors and the bearer token through the selected endpoint", async () => {
  const fetch = vi.fn<(url: URL, options: RequestInit) => Promise<Response>>().mockResolvedValue(Response.json({
    messages: [message], snapshot_seq: message.seq, next_before: null, next_after: null,
  }));
  vi.stubGlobal("fetch", fetch);
  const page = await readMessages(profile, "session", "text", {
    after: "9223372036854775806", until: message.seq, limit: 1,
  });
  const [url, options] = fetch.mock.calls[0];
  expect(url.pathname).toBe("/api/v1/channels/text/messages");
  expect(url.searchParams.get("after")).toBe("9223372036854775806");
  expect(url.searchParams.get("until")).toBe(message.seq);
  expect(url.searchParams.get("limit")).toBe("1");
  expect(new Headers(options.headers).get("Authorization")).toBe("Bearer session");
  expect(options.credentials).toBe("omit");
  expect(page.messages[0].seq).toBe(message.seq);
});

it("uses the same body in a created request and a replay, and reports a conflict", async () => {
  const fetch = vi.fn<(_url: URL, _options: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(Response.json(message, { status: 201 }))
    .mockResolvedValueOnce(Response.json(message, { status: 200 }))
    .mockResolvedValueOnce(Response.json({ code: "MESSAGE_CONFLICT" }, { status: 409 }));
  vi.stubGlobal("fetch", fetch);
  const attempt = { client_message_id: message.client_message_id, body: message.body };
  await expect(sendMessage(profile, "session", "text", attempt)).resolves.toEqual(message);
  await expect(sendMessage(profile, "session", "text", attempt)).resolves.toEqual(message);
  expect(fetch.mock.calls.slice(0, 2).map(([, options]) => options.body)).toEqual([
    JSON.stringify(attempt), JSON.stringify(attempt),
  ]);
  await expect(sendMessage(profile, "session", "text", { ...attempt, body: "edited" }))
    .rejects.toMatchObject({ status: 409, code: "MESSAGE_CONFLICT" });
});

it("rejects a response that uses a number for the sequence", async () => {
  vi.stubGlobal("fetch", async () => Response.json({
    messages: [{ ...message, seq: 1 }], snapshot_seq: "1", next_before: null, next_after: null,
  }));
  await expect(readMessages(profile, "session", "text")).rejects.toThrow("некорректную страницу");
});
