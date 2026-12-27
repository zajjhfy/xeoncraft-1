import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatConnection, parseServerFrame } from "./realtime";

class TestSocket {
  static instances: TestSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  send = vi.fn();
  close = vi.fn();

  constructor(readonly url: URL) {
    TestSocket.instances.push(this);
  }

  receive(value: unknown) {
    this.onmessage?.({ data: JSON.stringify(value) });
  }
}

const profile = { origin: "https://server.example:9443", server_id: "server" };
let stop: (() => void) | undefined;

function start(readIdle = async () => false) {
  const expire = vi.fn(async () => {});
  const connection = new ChatConnection(profile, "secret", expire, readIdle);
  const updates = vi.fn();
  connection.subscribe(updates);
  stop = connection.start();
  return { connection, socket: TestSocket.instances[0], expire, updates };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  TestSocket.instances = [];
  vi.stubGlobal("WebSocket", TestSocket);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
});

afterEach(() => {
  stop?.();
  stop = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("application WebSocket", () => {
  it("authenticates with the first application frame and echoes heartbeat IDs", () => {
    const { connection, socket, updates } = start();
    expect(socket.url.toString()).toBe("wss://server.example:9443/api/v1/ws");
    socket.onopen?.();
    expect(socket.send).toHaveBeenNthCalledWith(1, '{"type":"auth","token":"secret"}');
    socket.receive({ type: "ready" });
    socket.receive({ type: "ping", id: "1" });
    expect(socket.send).toHaveBeenNthCalledWith(2, '{"type":"pong","id":"1"}');
    expect(connection.getStatus()).toBe("ready");
    expect(updates).toHaveBeenCalledWith({ type: "ready" });
  });

  it("ignores future types and distinguishes malformed known frames from disconnection", () => {
    const { connection, socket } = start();
    socket.receive({ type: "ready" });
    socket.receive({ type: "future.event" });
    expect(connection.getStatus()).toBe("ready");
    socket.receive({ type: "message.created", message: { seq: 1 } });
    expect(connection.getStatus()).toBe("protocol-error");
    expect(socket.close).toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(TestSocket.instances).toHaveLength(1);
    expect(() => parseServerFrame('{"type":"ping","id":9}')).toThrow();
    expect(() => parseServerFrame("{}")).toThrow();
    expect(() => parseServerFrame(new Uint8Array(1))).toThrow();
  });

  it("reconnects after overload with backoff and emits readiness again", () => {
    const { connection, socket, updates } = start();
    socket.receive({ type: "ready" });
    socket.onclose?.({ code: 1013 });
    expect(connection.getStatus()).toBe("reconnecting");
    vi.advanceTimersByTime(374);
    expect(TestSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    TestSocket.instances[1].onclose?.({ code: 1006 });
    vi.advanceTimersByTime(749);
    expect(TestSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    TestSocket.instances[2].receive({ type: "ready" });
    expect(updates).toHaveBeenCalledTimes(2);
    expect(connection.getStatus()).toBe("ready");
  });

  it("accepts a stale voice snapshot independently of chat readiness", () => {
    const { connection, socket, updates } = start();
    socket.receive({ type: "ready" });
    const snapshot = { rooms: [], stale: true, observed_at: null };
    socket.receive({ type: "voice.snapshot", snapshot });
    expect(updates).toHaveBeenLastCalledWith({ type: "voice.snapshot", snapshot });
    expect(connection.getStatus()).toBe("ready");
    expect(() => parseServerFrame(JSON.stringify({
      type: "voice.snapshot", snapshot: { ...snapshot, stale: false },
    }))).toThrow();
    const withScreen = {
      rooms: [{
        channel_id: "voice-1",
        participants: [{
          id: "u-1", display_name: "Лена", microphone_muted: false, deafened: false, screen_sharing: true,
          screen_share: {
            title: "VS Code", quality: "1080p · 30 fps", has_audio: true, preview_version: 2, viewer_ids: ["u-2"],
          },
        }],
      }],
      stale: false,
      observed_at: "2026-12-26T12:00:00Z",
    };
    expect(parseServerFrame(JSON.stringify({ type: "voice.snapshot", snapshot: withScreen })))
      .toEqual({ type: "voice.snapshot", snapshot: withScreen });
    expect(() => parseServerFrame(JSON.stringify({
      type: "voice.snapshot",
      snapshot: {
        ...withScreen,
        rooms: [{
          channel_id: "voice-1",
          participants: [{
            id: "u-1", display_name: "Лена", microphone_muted: false, deafened: false, screen_sharing: true,
            screen_share: { has_audio: true, preview_version: -1, viewer_ids: [] },
          }],
        }],
      },
    }))).toThrow();
  });

  it("replaces the online roster with each snapshot and clears it on disconnect", () => {
    const { connection, socket } = start();
    const changed = vi.fn();
    connection.subscribePresence(changed);
    socket.receive({ type: "ready" });
    expect(connection.getPresence()).toBeUndefined();
    socket.receive({ type: "presence.snapshot", online_user_ids: ["reader", "writer"] });
    expect(connection.getPresence()?.activity).toEqual(new Map([["reader", "online"], ["writer", "online"]]));
    socket.receive({ type: "presence.snapshot", online_user_ids: ["reader"] });
    expect(connection.getPresence()?.activity).toEqual(new Map([["reader", "online"]]));
    connection.setActivityMode("invisible");
    expect(socket.send).not.toHaveBeenCalled();
    socket.onclose?.({ code: 1006 });
    expect(connection.getPresence()).toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(3);
    expect(() => parseServerFrame('{"type":"presence.snapshot","online_user_ids":[42]}')).toThrow();
  });

  it("reports idle changes only on supporting servers and sends a fresh reading after reconnect", async () => {
    const readIdle = vi.fn(async () => true);
    const { connection, socket } = start(readIdle);
    const snapshot = {
      type: "presence.snapshot", online_user_ids: ["reader"], activity: { reader: "away" }, own_mode: "invisible",
    };
    socket.receive({ type: "ready" });
    socket.receive(snapshot);
    await vi.advanceTimersByTimeAsync(0);
    expect(connection.getPresence()).toEqual({ activity: new Map([["reader", "away"]]), ownMode: "invisible" });
    expect(socket.send).toHaveBeenLastCalledWith('{"type":"presence.set_idle","idle":true}');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(socket.send).toHaveBeenCalledTimes(1);
    readIdle.mockResolvedValue(false);
    socket.receive({ type: "ping", id: "1" });
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.send).toHaveBeenLastCalledWith('{"type":"presence.set_idle","idle":false}');
    connection.setActivityMode("do_not_disturb");
    expect(socket.send).toHaveBeenLastCalledWith('{"type":"presence.set_mode","mode":"do_not_disturb"}');
    socket.onclose?.({ code: 1006 });
    vi.advanceTimersByTime(375);
    const next = TestSocket.instances[1];
    next.receive({ type: "ready" });
    next.receive(snapshot);
    await vi.advanceTimersByTimeAsync(0);
    expect(next.send).toHaveBeenCalledExactlyOnceWith('{"type":"presence.set_idle","idle":false}');
    expect(() => parseServerFrame(JSON.stringify({
      ...snapshot, activity: { reader: "invisible" },
    }))).toThrow();
  });

  it("emits member updates including removal of an optional status", () => {
    const { socket, updates } = start();
    socket.receive({ type: "ready" });
    const member = { id: "reader", display_name: "Лена" };
    const changed = { type: "member.updated", member: { ...member, status: "На связи" } };
    const cleared = { type: "member.updated", member };
    socket.receive(changed);
    socket.receive(cleared);
    expect(updates).toHaveBeenNthCalledWith(2, changed);
    expect(updates).toHaveBeenNthCalledWith(3, cleared);
    expect(() => parseServerFrame(JSON.stringify({
      type: "member.updated", member: { ...member, status: false },
    }))).toThrow();
    const profile = { ...member, nickname: "lena", bio: "Описание", role: "admin", status: null };
    socket.receive({ ...cleared, profile });
    expect(updates).toHaveBeenLastCalledWith({ ...cleared, profile });
    expect(() => parseServerFrame(JSON.stringify({ ...cleared, profile: { ...profile, id: "other" } }))).toThrow();
  });

  it("emits channel CRUD updates and rejects malformed channel payloads", () => {
    const { socket, updates } = start();
    socket.receive({ type: "ready" });
    const channel = { id: "ch-1", slug: "voice-1", name: "Игровая", kind: "voice", position: 30 };
    const updated = { ...channel, name: "Игровая 2", position: 5 };
    socket.receive({ type: "channel.created", channel });
    expect(updates).toHaveBeenLastCalledWith({ type: "channel.created", channel });
    socket.receive({ type: "channel.updated", channel: updated });
    expect(updates).toHaveBeenLastCalledWith({ type: "channel.updated", channel: updated });
    socket.receive({ type: "channel.deleted", channel_id: "ch-1" });
    expect(updates).toHaveBeenLastCalledWith({ type: "channel.deleted", channel_id: "ch-1" });
    expect(() => parseServerFrame(JSON.stringify({
      type: "channel.created", channel: { ...channel, kind: "stage" },
    }))).toThrow();
    expect(() => parseServerFrame(JSON.stringify({
      type: "channel.updated", channel: { ...channel, position: 1.5 },
    }))).toThrow();
    expect(() => parseServerFrame(JSON.stringify({
      type: "channel.deleted", channel_id: "",
    }))).toThrow();
  });

  it("emits read_state.updated events and rejects malformed read states", () => {
    const { socket, updates } = start();
    socket.receive({ type: "ready" });
    const read_state = {
      channel_id: "ch-1", last_read_seq: "5", latest_seq: "8", unread_count: 3, first_unread_seq: "6",
    };
    socket.receive({ type: "read_state.updated", read_state });
    expect(updates).toHaveBeenLastCalledWith({ type: "read_state.updated", read_state });
    expect(() => parseServerFrame(JSON.stringify({
      type: "read_state.updated", read_state: { ...read_state, unread_count: -1 },
    }))).toThrow();
    expect(() => parseServerFrame(JSON.stringify({
      type: "read_state.updated", read_state: { ...read_state, first_unread_seq: "0" },
    }))).toThrow();
  });

  it("rechecks the active channel and reconnects a stale socket after sleep", () => {
    const { connection, socket, updates } = start();
    socket.receive({ type: "ready" });
    vi.setSystemTime(Date.now() + 40_000);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(updates).toHaveBeenCalledWith({ type: "wake" });
    expect(connection.getStatus()).toBe("reconnecting");
    expect(socket.close).toHaveBeenCalled();
  });

  it("does not emit wake on focus or visibilitychange while the socket is healthy, but emits wake while reconnecting", () => {
    const { connection, socket, updates } = start();
    socket.receive({ type: "ready" });
    updates.mockClear();

    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(updates).not.toHaveBeenCalled();
    expect(connection.getStatus()).toBe("ready");

    socket.onclose?.({ code: 1006 });
    expect(connection.getStatus()).toBe("reconnecting");
    window.dispatchEvent(new Event("focus"));
    expect(updates).toHaveBeenCalledExactlyOnceWith({ type: "wake" });
  });

  it("retries after a missed heartbeat and cancels retries when the session closes locally", () => {
    const { connection, socket } = start();
    socket.receive({ type: "ready" });
    vi.advanceTimersByTime(35_000);
    expect(connection.getStatus()).toBe("reconnecting");
    stop?.();
    vi.advanceTimersByTime(60_000);
    expect(TestSocket.instances).toHaveLength(1);
  });

  it("expires the local session on close 4401 without reconnecting", () => {
    const { socket, expire } = start();
    socket.onclose?.({ code: 4401 });
    expect(expire).toHaveBeenCalledExactlyOnceWith("secret");
    vi.advanceTimersByTime(60_000);
    expect(TestSocket.instances).toHaveLength(1);
  });

  it("parses typing frames, sends only when ready, and notifies detach listeners", () => {
    const { connection, socket, updates } = start();
    const detached = vi.fn();
    connection.subscribeDetach(detached);

    expect(connection.sendTypingStart("ch-1")).toBe(false);
    expect(connection.sendTypingStop("ch-1")).toBe(false);
    expect(socket.send).not.toHaveBeenCalled();

    socket.onopen?.();
    expect(connection.sendTypingStart("ch-1")).toBe(false);
    socket.receive({ type: "ready" });
    expect(connection.sendTypingStart("ch-1")).toBe(true);
    expect(socket.send).toHaveBeenLastCalledWith('{"type":"typing.start","channel_id":"ch-1"}');
    expect(connection.sendTypingStop("ch-1")).toBe(true);
    expect(socket.send).toHaveBeenLastCalledWith('{"type":"typing.stop","channel_id":"ch-1"}');

    const started = { type: "typing.started", channel_id: "ch-1", user_id: "u-1", expires_in_ms: 6000 };
    const stopped = { type: "typing.stopped", channel_id: "ch-1", user_id: "u-1" };
    socket.receive({ ...started, extra: "ignored" });
    expect(updates).toHaveBeenLastCalledWith(started);
    socket.receive({ ...stopped, extra: "ignored" });
    expect(updates).toHaveBeenLastCalledWith(stopped);

    expect(() => parseServerFrame(JSON.stringify({ ...started, expires_in_ms: 0 }))).toThrow();
    expect(() => parseServerFrame(JSON.stringify({ ...started, expires_in_ms: 1.5 }))).toThrow();
    expect(() => parseServerFrame(JSON.stringify({ ...started, channel_id: "" }))).toThrow();
    expect(() => parseServerFrame(JSON.stringify({ ...started, user_id: 123 }))).toThrow();
    expect(() => parseServerFrame(JSON.stringify({ ...stopped, user_id: "" }))).toThrow();

    socket.onclose?.({ code: 1006 });
    expect(detached).toHaveBeenCalledTimes(1);
    expect(connection.sendTypingStart("ch-1")).toBe(false);

    vi.advanceTimersByTime(375);
    const next = TestSocket.instances[1];
    next.receive({ type: "ready" });
    next.receive({ type: "typing.started", channel_id: "ch-1", user_id: "u-1", expires_in_ms: 0 });
    expect(connection.getStatus()).toBe("protocol-error");
    expect(detached).toHaveBeenCalledTimes(2);
  });

  it("parses activity.snapshot, activity.updated, and activity.closed frames strictly", () => {
    const summary = {
      id: "act-1",
      channel_id: "voice-1",
      kind: "chess",
      phase: "lobby",
      created_by: "u-1",
      created_at: "2026-12-28T00:00:00Z",
      player_ids: ["u-1"],
      max_players: 2,
      spectator_count: 0,
      revision: 1,
      meta: "Blitz 3+0",
    };
    const state = {
      id: "act-1",
      channel_id: "voice-1",
      kind: "chess",
      phase: "lobby",
      created_by: "u-1",
      created_at: "2026-12-28T00:00:00Z",
      revision: 1,
      server_now: "2026-12-28T00:00:00Z",
      seats: [{ slot: "white", user_id: "u-1" }],
      spectator_ids: [],
      payload: { kind: "chess", data: {} },
    };

    expect(parseServerFrame(JSON.stringify({ type: "activity.snapshot", activities: [summary] })))
      .toEqual({ type: "activity.snapshot", activities: [summary] });
    expect(parseServerFrame(JSON.stringify({ type: "activity.updated", summary })))
      .toEqual({ type: "activity.updated", summary });
    expect(parseServerFrame(JSON.stringify({ type: "activity.updated", summary, state })))
      .toEqual({ type: "activity.updated", summary, state });
    expect(parseServerFrame(JSON.stringify({
      type: "activity.closed",
      activity_id: "act-1",
      channel_id: "voice-1",
      reason: "channel_deleted",
    }))).toEqual({
      type: "activity.closed",
      activity_id: "act-1",
      channel_id: "voice-1",
      reason: "channel_deleted",
    });

    expect(() => parseServerFrame(JSON.stringify({
      type: "activity.updated",
      summary,
      state: { ...state, id: "mismatch" },
    }))).toThrow();
    expect(() => parseServerFrame(JSON.stringify({
      type: "activity.closed",
      activity_id: "act-1",
      channel_id: "voice-1",
      reason: "invalid",
    }))).toThrow();
  });
});
