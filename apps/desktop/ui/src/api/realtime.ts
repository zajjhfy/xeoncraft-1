import { HEARTBEAT_SECONDS, PROTOCOL_CLOSED, SESSION_CLOSED } from "../generated/protocol";
import type { ClientFrame, ServerFrame, ServerProfile, VoiceSnapshot } from "../generated/protocol";
import { isAccountProfile, isChannel, isMemberSummary, isMessage, isUser } from "./client";

type Status = "connecting" | "ready" | "reconnecting" | "protocol-error";
type Update = Extract<ServerFrame, {
  type: "ready" | "message.created" | "message.updated" | "message.deleted"
    | "channel.created" | "channel.updated" | "channel.deleted"
    | "member.updated" | "voice.snapshot";
}> | { type: "wake" };
const READY_TIMEOUT = 12_000;
const HEARTBEAT_TIMEOUT = (HEARTBEAT_SECONDS * 2 + 5) * 1000;

function isVoiceSnapshot(value: unknown): value is VoiceSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Partial<VoiceSnapshot>;
  return typeof snapshot.stale === "boolean"
    && (snapshot.observed_at === null
      ? snapshot.stale
      : typeof snapshot.observed_at === "string" && Number.isFinite(Date.parse(snapshot.observed_at)))
    && Array.isArray(snapshot.rooms) && snapshot.rooms.every((room) => room
      && typeof room.channel_id === "string" && Array.isArray(room.participants)
      && room.participants.every(isUser));
}

export function parseServerFrame(data: unknown): ServerFrame | undefined {
  if (typeof data !== "string") throw new Error("Expected text frame");
  const frame: unknown = JSON.parse(data);
  if (!frame || typeof frame !== "object" || !("type" in frame)
    || typeof frame.type !== "string" || frame.type.length === 0) {
    throw new Error("Invalid event envelope");
  }
  switch (frame.type) {
    case "ready":
      return { type: "ready" };
    case "message.created":
    case "message.updated":
      if ("message" in frame && isMessage(frame.message)) return { type: frame.type, message: frame.message };
      break;
    case "message.deleted":
      if ("channel_id" in frame && typeof frame.channel_id === "string" && frame.channel_id.length > 0
        && "message_id" in frame && typeof frame.message_id === "string" && frame.message_id.length > 0) {
        return { type: frame.type, channel_id: frame.channel_id, message_id: frame.message_id };
      }
      break;
    case "channel.created":
    case "channel.updated":
      if ("channel" in frame && isChannel(frame.channel)) return { type: frame.type, channel: frame.channel };
      break;
    case "channel.deleted":
      if ("channel_id" in frame && typeof frame.channel_id === "string" && frame.channel_id.length > 0) {
        return { type: frame.type, channel_id: frame.channel_id };
      }
      break;
    case "member.updated":
      if ("member" in frame && isMemberSummary(frame.member)) {
        if (!("profile" in frame)) return { type: frame.type, member: frame.member };
        if (isAccountProfile(frame.profile) && frame.profile.id === frame.member.id) {
          return { type: frame.type, member: frame.member, profile: frame.profile };
        }
      }
      break;
    case "voice.snapshot":
      if ("snapshot" in frame && isVoiceSnapshot(frame.snapshot)) {
        return { type: frame.type, snapshot: frame.snapshot };
      }
      break;
    case "presence.snapshot":
      if ("online_user_ids" in frame && Array.isArray(frame.online_user_ids)
        && frame.online_user_ids.every((id) => typeof id === "string" && id.length > 0)) {
        return { type: frame.type, online_user_ids: frame.online_user_ids };
      }
      break;
    case "ping":
      if ("id" in frame && typeof frame.id === "string" && frame.id.length > 0) {
        return { type: frame.type, id: frame.id };
      }
      break;
    default:
      return undefined;
  }
  throw new Error("Invalid event payload");
}

export class ChatConnection {
  private socket: WebSocket | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private deadline = 0;
  private retries = 0;
  private stopped = true;
  private status: Status = "connecting";
  private presence: ReadonlySet<string> | undefined;
  private readonly updates = new Set<(update: Update) => void>();
  private readonly statusListeners = new Set<() => void>();
  private readonly presenceListeners = new Set<() => void>();

  constructor(
    private readonly profile: ServerProfile,
    private readonly token: string,
    private readonly expire: (token: string) => Promise<void>,
  ) {}

  getStatus = () => this.status;

  subscribeStatus = (listener: () => void) => {
    this.statusListeners.add(listener);
    return () => { this.statusListeners.delete(listener); };
  };

  getPresence = () => this.presence;

  subscribePresence = (listener: () => void) => {
    this.presenceListeners.add(listener);
    return () => { this.presenceListeners.delete(listener); };
  };

  subscribe(listener: (update: Update) => void) {
    this.updates.add(listener);
    return () => { this.updates.delete(listener); };
  }

  start() {
    this.stopped = false;
    this.retries = 0;
    this.setStatus("connecting");
    this.connect();
    window.addEventListener("online", this.wake);
    window.addEventListener("focus", this.wake);
    document.addEventListener("visibilitychange", this.onVisibility);
    return () => {
      this.stopped = true;
      this.detach();
      window.removeEventListener("online", this.wake);
      window.removeEventListener("focus", this.wake);
      document.removeEventListener("visibilitychange", this.onVisibility);
    };
  }

  private connect() {
    const url = new URL("/api/v1/ws", this.profile.origin);
    url.protocol = "wss:";
    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch {
      this.retry();
      return;
    }
    this.socket = socket;
    this.watch(READY_TIMEOUT);
    socket.onopen = () => {
      if (this.socket === socket) this.send(socket, { type: "auth", token: this.token });
    };
    socket.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (this.socket !== socket) return;
      let frame: ServerFrame | undefined;
      try {
        frame = parseServerFrame(data);
      } catch {
        this.protocolError();
        return;
      }
      if (!frame) return;
      if (frame.type === "ready" && this.status !== "ready") {
        this.setStatus("ready");
        this.watch(HEARTBEAT_TIMEOUT);
        this.emit(frame);
      } else if (frame.type === "ready" || this.status !== "ready") {
        this.protocolError();
      } else if (frame.type === "ping") {
        this.retries = 0;
        this.watch(HEARTBEAT_TIMEOUT);
        this.send(socket, { type: "pong", id: frame.id });
      } else if (frame.type === "presence.snapshot") {
        this.setPresence(new Set(frame.online_user_ids));
      } else {
        this.emit(frame);
      }
    };
    socket.onclose = ({ code }) => {
      if (this.socket !== socket) return;
      if (code === SESSION_CLOSED) {
        this.stopped = true;
        this.detach();
        void this.expire(this.token);
      } else if (code === PROTOCOL_CLOSED) {
        this.protocolError();
      } else {
        this.retry();
      }
    };
  }

  private send(socket: WebSocket, frame: ClientFrame) {
    try {
      socket.send(JSON.stringify(frame));
    } catch {
      this.retry();
    }
  }

  private watch(milliseconds: number) {
    clearTimeout(this.timer);
    this.deadline = Date.now() + milliseconds;
    this.timer = setTimeout(() => this.retry(), milliseconds);
  }

  private retry() {
    this.detach();
    if (this.stopped) return;
    this.setStatus("reconnecting");
    const ceiling = Math.min(20_000, 500 * 2 ** Math.min(this.retries++, 6));
    this.timer = setTimeout(() => this.connect(), ceiling * (0.5 + Math.random() / 2));
  }

  private protocolError() {
    this.detach();
    this.setStatus("protocol-error");
  }

  private detach() {
    clearTimeout(this.timer);
    this.deadline = 0;
    const socket = this.socket;
    this.socket = undefined;
    this.setPresence(undefined);
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = null;
      socket.close();
    }
  }

  private onVisibility = () => {
    if (document.visibilityState === "visible") this.wake();
  };

  private wake = () => {
    if (this.stopped || this.status === "protocol-error") return;
    if (this.socket && Date.now() >= this.deadline) this.retry();
    this.emit({ type: "wake" });
  };

  private emit(update: Update) {
    for (const listener of this.updates) listener(update);
  }

  private setStatus(status: Status) {
    if (this.status === status) return;
    this.status = status;
    for (const listener of this.statusListeners) listener();
  }

  private setPresence(presence: ReadonlySet<string> | undefined) {
    if (this.presence === presence) return;
    this.presence = presence;
    for (const listener of this.presenceListeners) listener();
  }
}
