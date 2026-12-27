import { afterEach, describe, expect, it, vi } from "vitest";
import {
  adminAction, adminSnapshot, bootstrap, createChannel, deleteChannel, HttpError, listChannels, listReadStates,
  markChannelRead, publishScreenShareMeta, publishScreenSharePreview, publishScreenShareWatching,
  readScreenSharePreview, redeem, searchMessages, updateChannel,
} from "./client";

const profile = {
  origin: "https://host.example.ts.net",
  server_id: "8a5e60bd-9ad9-4521-ae8a-b2caba17490e",
};

afterEach(() => vi.unstubAllGlobals());

describe("message search", () => {
  const message = {
    id: "m-1", channel_id: "ch-1", author: { id: "u-1", display_name: "Лена" },
    client_message_id: "draft-1", seq: "1", body: "Привет", created_at: "2026-12-27T00:00:00Z",
  };
  const page = { messages: [message], total_count: 2, has_more: true, next_offset: 1 };

  it("encodes search parameters, sends the bearer token and forwards cancellation", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(page));
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    await expect(searchMessages(profile, "secret", {
      q: "Прив & я", channel_ids: "ch-1,ch-2", author_ids: "u-1,u-2", sort: "relevant", limit: 1, offset: 0,
    }, controller.signal)).resolves.toEqual(page);
    const [url, options] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe("/api/v1/messages/search");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      q: "Прив & я", channel_ids: "ch-1,ch-2", author_ids: "u-1,u-2", sort: "relevant", limit: "1", offset: "0",
    });
    expect(new Headers(options.headers).get("Authorization")).toBe("Bearer secret");
    controller.abort();
    expect(options.signal?.aborted).toBe(true);
  });

  it("rejects malformed rows and pagination and reports expiry", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ ...page, messages: [{ ...message, seq: 1 }] }))
      .mockResolvedValueOnce(Response.json({ ...page, messages: [{ ...message, kind: "pin_notice" }] }))
      .mockResolvedValueOnce(Response.json({ ...page, total_count: "2" }))
      .mockResolvedValueOnce(Response.json({ ...page, has_more: false, next_offset: null }))
      .mockResolvedValueOnce(Response.json({ ...page, next_offset: 2 }))
      .mockResolvedValueOnce(Response.json({ code: "SESSION_INVALID" }, { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    const query = { q: "прив", limit: 1 };
    for (let index = 0; index < 5; index++) {
      await expect(searchMessages(profile, "secret", query)).rejects.toThrow("некорректную страницу");
    }
    await expect(searchMessages(profile, "secret", query)).rejects.toMatchObject({ status: 401, code: "SESSION_INVALID" });
  });
});

describe("app API calls", () => {
  it("recognizes founder profiles and checks admin responses without caching codes", async () => {
    const users = [{ id: "owner", display_name: "Owner", nickname: "owner", role: "founder", bio: null, status: null }];
    const snapshot = { users, connected: ["owner"], tokens: [] };
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(snapshot))
      .mockResolvedValueOnce(Response.json({ secret: "A".repeat(43) }))
      .mockResolvedValueOnce(Response.json({ secret: "broken" }))
      .mockResolvedValueOnce(Response.json({ code: "PROTECTED_ACCOUNT" }, { status: 403 }));
    vi.stubGlobal("fetch", fetch);
    await expect(adminSnapshot(profile, "session")).resolves.toEqual(snapshot);
    const action = { action: "invite", uses: 2, ttl_minutes: 30 } as const;
    await expect(adminAction(profile, "session", action)).resolves.toEqual({ secret: "A".repeat(43) });
    expect(fetch).toHaveBeenNthCalledWith(2, new URL("/api/v1/admin", profile.origin),
      expect.objectContaining({ method: "POST", cache: "no-store", body: JSON.stringify(action) }));
    await expect(adminAction(profile, "session", action)).rejects.toThrow();
    await expect(adminAction(profile, "session", { action: "delete_user", user_id: "owner" }))
      .rejects.toMatchObject({ status: 403, code: "PROTECTED_ACCOUNT" });
  });

  it("sends a code only to the selected origin without cookies or redirects", async () => {
    const fetch = vi.fn(async () => Response.json({
      token: "A".repeat(43), expires_at: "2027-01-01T00:00:00Z",
    }));
    vi.stubGlobal("fetch", fetch);
    await redeem(profile, { code: "invitation", purpose: "registration", nickname: "lena", display_name: "Лена" });
    expect(fetch).toHaveBeenCalledWith(
      new URL("/api/v1/auth/redeem", profile.origin),
      expect.objectContaining({ credentials: "omit", redirect: "error", method: "POST" }),
    );
    const options = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(new Headers(options[1].headers).has("Authorization")).toBe(false);
  });

  it("exposes the server's 429 and wait time", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ code: "RATE_LIMITED" }, {
      status: 429, headers: { "Retry-After": "24" },
    }));
    await expect(redeem(profile, { code: "wrong", purpose: "device_login" }))
      .rejects.toMatchObject({ status: 429, code: "RATE_LIMITED", retryAfter: 24 });
  });

  it("reports an expired session", async () => {
    const fetch = vi.fn(async () => Response.json({ code: "SESSION_INVALID" }, { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    await expect(bootstrap(profile, "session-token")).rejects.toBeInstanceOf(HttpError);
    expect(fetch).toHaveBeenCalledWith(new URL("/api/v1/bootstrap", profile.origin), expect.any(Object));
    const options = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(new Headers(options[1].headers).get("Authorization")).toBe("Bearer session-token");
  });

  it("creates, lists, updates and deletes channels and surfaces errors", async () => {
    const channel = { id: "ch-1", slug: "text-1", name: "Новости", kind: "text", position: 30 };
    const renamed = { ...channel, name: "Анонсы", position: 5 };
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(channel, { status: 201 }))
      .mockResolvedValueOnce(Response.json([channel]))
      .mockResolvedValueOnce(Response.json(renamed))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ code: "ADMIN_REQUIRED" }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ code: "CHANNEL_NOT_FOUND" }, { status: 404 }));
    vi.stubGlobal("fetch", fetch);

    await expect(createChannel(profile, "admin-token", { name: "Новости", kind: "text" })).resolves.toEqual(channel);
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      new URL("/api/v1/channels", profile.origin),
      expect.objectContaining({ method: "POST", credentials: "omit", redirect: "error" }),
    );
    await expect(listChannels(profile, "admin-token", new AbortController().signal)).resolves.toEqual([channel]);
    await expect(updateChannel(profile, "admin-token", "ch-1", { name: "Анонсы", position: 5 })).resolves.toEqual(renamed);
    expect(fetch).toHaveBeenNthCalledWith(
      3,
      new URL("/api/v1/channels/ch-1", profile.origin),
      expect.objectContaining({ method: "PATCH", credentials: "omit", redirect: "error" }),
    );
    await expect(deleteChannel(profile, "admin-token", "ch-1")).resolves.toBeUndefined();
    expect(fetch).toHaveBeenNthCalledWith(
      4,
      new URL("/api/v1/channels/ch-1", profile.origin),
      expect.objectContaining({ method: "DELETE", credentials: "omit", redirect: "error" }),
    );
    await expect(createChannel(profile, "member-token", { name: "Голос", kind: "voice" }))
      .rejects.toMatchObject({ status: 403, code: "ADMIN_REQUIRED" });
    await expect(deleteChannel(profile, "admin-token", "missing"))
      .rejects.toMatchObject({ status: 404, code: "CHANNEL_NOT_FOUND" });
  });

  it("lists and updates channel read states", async () => {
    const readState = {
      channel_id: "ch-1", last_read_seq: "10", latest_seq: "10", unread_count: 0,
    };
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json([readState]))
      .mockResolvedValueOnce(Response.json(readState));
    vi.stubGlobal("fetch", fetch);

    await expect(listReadStates(profile, "member-token", new AbortController().signal)).resolves.toEqual([readState]);
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      new URL("/api/v1/read-states", profile.origin),
      expect.objectContaining({ method: "GET", credentials: "omit", redirect: "error" }),
    );
    await expect(markChannelRead(profile, "member-token", "ch-1", { last_read_seq: "10" })).resolves.toEqual(readState);
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      new URL("/api/v1/channels/ch-1/read", profile.origin),
      expect.objectContaining({ method: "POST", credentials: "omit", redirect: "error" }),
    );
  });

  it("publishes and reads screen share metadata, watching list, and previews", async () => {
    const previewBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const previewBlob = new Blob([previewBytes], { type: "image/jpeg" });
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(previewBytes, { status: 200, headers: { "Content-Type": "image/jpeg" } }))
      .mockResolvedValueOnce(new Response(previewBytes, { status: 200, headers: { "Content-Type": "image/png" } }));
    vi.stubGlobal("fetch", fetch);
    const signal = new AbortController().signal;

    await expect(publishScreenShareMeta(profile, "tok", "ch-1", {
      title: "VS Code", quality: "1080p · 30 fps", has_audio: true,
    }, signal)).resolves.toBeUndefined();
    await expect(publishScreenShareWatching(profile, "tok", "ch-1", {
      streamer_user_ids: ["u-1"],
    }, signal)).resolves.toBeUndefined();
    await expect(publishScreenSharePreview(profile, "tok", "ch-1", previewBlob, signal)).resolves.toBeUndefined();
    expect(fetch).toHaveBeenNthCalledWith(
      3,
      new URL("/api/v1/channels/ch-1/screen-share/preview", profile.origin),
      expect.objectContaining({ method: "POST", credentials: "omit", redirect: "error", cache: "no-store" }),
    );
    const fetched = await readScreenSharePreview(profile, "tok", "ch-1", "u-1", signal);
    expect(fetched.type).toBe("image/jpeg");
    expect(fetched.size).toBe(4);
    await expect(readScreenSharePreview(profile, "tok", "ch-1", "u-1", signal)).rejects.toThrow();
    await expect(publishScreenSharePreview(
      profile, "tok", "ch-1", new Blob([previewBytes], { type: "image/png" }), signal,
    )).rejects.toThrow();
  });
});
