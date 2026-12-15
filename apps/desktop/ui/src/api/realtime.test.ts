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

function start() {
  const expire = vi.fn(async () => {});
  const connection = new ChatConnection(profile, "secret", expire);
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
});
