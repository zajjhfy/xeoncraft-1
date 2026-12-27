import { HEARTBEAT_SECONDS, PROTOCOL_CLOSED, SESSION_CLOSED } from "../generated/protocol";
import type {
  ActivityCloseReason, ActivityMode, ClientFrame, PublicActivity, ServerFrame, ServerProfile, VoiceScreenShare, VoiceSnapshot,
} from "../generated/protocol";
import { systemIdle } from "../native/desktop";
import {
  isAccountProfile, isActivityState, isActivitySummary, isChannel, isChannelReadState, isMemberSummary, isMessage, isUser,
} from "./client";

type Status = "connecting" | "ready" | "reconnecting" | "protocol-error";
type Update = Extract<ServerFrame, {
  type: "ready" | "message.created" | "message.updated" | "message.deleted"
    | "channel.created" | "channel.updated" | "channel.deleted"
    | "read_state.updated" | "member.updated" | "member.deleted" | "voice.snapshot"
    | "activity.snapshot" | "activity.updated" | "activity.closed"
    | "typing.started" | "typing.stopped";
}> | { type: "wake" };
const READY_TIMEOUT = 12_000;
const HEARTBEAT_TIMEOUT = (HEARTBEAT_SECONDS * 2 + 5) * 1000;
const IDLE_POLL_INTERVAL = 5_000;

type Presence = {
  activity: ReadonlyMap<string, PublicActivity>;
  ownMode?: ActivityMode;
};

function isPublicActivity(value: unknown): value is PublicActivity {
  return value === "online" || value === "away" || value === "do_not_disturb";
}

function isActivityMode(value: unknown): value is ActivityMode {
  return value === "online" || value === "invisible" || value === "do_not_disturb";
}

function isVoiceScreenShare(value: unknown): value is VoiceScreenShare {
  if (!value || typeof value !== "object") return false;
  const share = value as Partial<VoiceScreenShare>;
  return (share.title === undefined || typeof share.title === "string")
    && (share.quality === undefined || typeof share.quality === "string")
    && typeof share.has_audio === "boolean"
    && typeof share.preview_version === "number"
    && Number.isSafeInteger(share.preview_version)
    && share.preview_version >= 0
    && Array.isArray(share.viewer_ids)
    && share.viewer_ids.every((id) => typeof id === "string" && id.length > 0);
}

function isVoiceParticipant(value: unknown): boolean {
  if (!isUser(value)) return false;
  const participant = value as { screen_share?: unknown };
  return participant.screen_share === undefined || isVoiceScreenShare(participant.screen_share);
}

function isActivityCloseReason(value: unknown): value is ActivityCloseReason {
  return value === "closed_by_user" || value === "empty" || value === "channel_deleted";
}

function isVoiceSnapshot(value: unknown): value is VoiceSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Partial<VoiceSnapshot>;
  return typeof snapshot.stale === "boolean"
    && (snapshot.observed_at === null
      ? snapshot.stale
      : typeof snapshot.observed_at === "string" && Number.isFinite(Date.parse(snapshot.observed_at)))
    && Array.isArray(snapshot.rooms) && snapshot.rooms.every((room) => room
      && typeof room.channel_id === "string" && Array.isArray(room.participants)
      && room.participants.every(isVoiceParticipant));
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
    case "read_state.updated":
      if ("read_state" in frame && isChannelReadState(frame.read_state)) {
        return { type: frame.type, read_state: frame.read_state };
      }
      break;
    case "member.deleted":
      if ("user_id" in frame && typeof frame.user_id === "string" && frame.user_id) {
        return { type: frame.type, user_id: frame.user_id };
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
    case "activity.snapshot":
      if ("activities" in frame && Array.isArray(frame.activities) && frame.activities.every(isActivitySummary)) {
        return { type: frame.type, activities: frame.activities };
      }
      break;
    case "activity.updated":
      if ("summary" in frame && isActivitySummary(frame.summary)) {
        if (!("state" in frame) || frame.state === undefined) {
          return { type: frame.type, summary: frame.summary };
        }
        if (isActivityState(frame.state) && frame.state.id === frame.summary.id) {
          return { type: frame.type, summary: frame.summary, state: frame.state };
        }
      }
      break;
    case "activity.closed":
      if ("activity_id" in frame && typeof frame.activity_id === "string" && frame.activity_id.length > 0
        && "channel_id" in frame && typeof frame.channel_id === "string" && frame.channel_id.length > 0
        && "reason" in frame && isActivityCloseReason(frame.reason)) {
        return {
          type: frame.type,
          activity_id: frame.activity_id,
          channel_id: frame.channel_id,
          reason: frame.reason,
        };
      }
      break;
    case "presence.snapshot": {
      if (!("online_user_ids" in frame) || !Array.isArray(frame.online_user_ids)
        || !frame.online_user_ids.every((id) => typeof id === "string" && id.length > 0)) break;
      const snapshot: Extract<ServerFrame, { type: "presence.snapshot" }> = {
        type: frame.type, online_user_ids: frame.online_user_ids,
      };
      if ("activity" in frame) {
        if (!frame.activity || typeof frame.activity !== "object" || Array.isArray(frame.activity)) break;
        const entries = Object.entries(frame.activity);
        const legacyIds = new Set(frame.online_user_ids);
        if (entries.length !== legacyIds.size
          || entries.some(([id, status]) => !legacyIds.has(id) || !isPublicActivity(status))) break;
        snapshot.activity = Object.fromEntries(entries);
      }
      if ("own_mode" in frame) {
        if (!isActivityMode(frame.own_mode)) break;
        snapshot.own_mode = frame.own_mode;
      }
      return snapshot;
    }
    case "ping":
      if ("id" in frame && typeof frame.id === "string" && frame.id.length > 0) {
        return { type: frame.type, id: frame.id };
      }
      break;
    case "typing.started":
      if ("channel_id" in frame && typeof frame.channel_id === "string" && frame.channel_id.length > 0
        && "user_id" in frame && typeof frame.user_id === "string" && frame.user_id.length > 0
        && "expires_in_ms" in frame && typeof frame.expires_in_ms === "number"
        && Number.isSafeInteger(frame.expires_in_ms) && frame.expires_in_ms > 0) {
        return {
          type: frame.type,
          channel_id: frame.channel_id,
          user_id: frame.user_id,
          expires_in_ms: frame.expires_in_ms,
        };
      }
      break;
    case "typing.stopped":
      if ("channel_id" in frame && typeof frame.channel_id === "string" && frame.channel_id.length > 0
        && "user_id" in frame && typeof frame.user_id === "string" && frame.user_id.length > 0) {
        return { type: frame.type, channel_id: frame.channel_id, user_id: frame.user_id };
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
  private presence: Presence | undefined;
  private samplingSocket: WebSocket | undefined;
  private lastIdle: boolean | undefined;
  private readonly updates = new Set<(update: Update) => void>();
  private readonly detachListeners = new Set<() => void>();
  private readonly statusListeners = new Set<() => void>();
  private readonly presenceListeners = new Set<() => void>();

  constructor(
    private readonly profile: ServerProfile,
    private readonly token: string,
    private readonly expire: (token: string) => Promise<void>,
    private readonly readIdle = systemIdle,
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

  setActivityMode(mode: ActivityMode) {
    if (this.socket && this.presence?.ownMode) {
      this.send(this.socket, { type: "presence.set_mode", mode });
    }
  }

  sendTypingStart(channelId: string): boolean {
    if (!this.socket || this.status !== "ready") return false;
    this.send(this.socket, { type: "typing.start", channel_id: channelId });
    return true;
  }

  sendTypingStop(channelId: string): boolean {
    if (!this.socket || this.status !== "ready") return false;
    this.send(this.socket, { type: "typing.stop", channel_id: channelId });
    return true;
  }

  subscribeDetach(listener: () => void) {
    this.detachListeners.add(listener);
    return () => { this.detachListeners.delete(listener); };
  }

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
    const idleTimer = setInterval(this.checkIdle, IDLE_POLL_INTERVAL);
    return () => {
      clearInterval(idleTimer);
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
        this.checkIdle();
      } else if (frame.type === "presence.snapshot") {
        const firstSnapshot = !this.presence;
        this.setPresence({
          activity: new Map(frame.online_user_ids.map((id) => [id, frame.activity?.[id] ?? "online"])),
          ownMode: frame.own_mode,
        });
        if (firstSnapshot) this.checkIdle();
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
    this.lastIdle = undefined;
    this.samplingSocket = undefined;
    this.setPresence(undefined);
    for (const listener of this.detachListeners) listener();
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
    this.checkIdle();
    if (this.status !== "ready") {
      this.emit({ type: "wake" });
    }
  };

  private checkIdle = () => {
    const socket = this.socket;
    if (!socket || !this.presence?.ownMode || this.samplingSocket === socket) return;
    this.samplingSocket = socket;
    void this.readIdle().then((idle) => {
      if (this.socket !== socket || typeof idle !== "boolean" || idle === this.lastIdle) return;
      this.lastIdle = idle;
      this.send(socket, { type: "presence.set_idle", idle });
    }).catch(() => undefined).finally(() => {
      if (this.samplingSocket === socket) this.samplingSocket = undefined;
    });
  };

  private emit(update: Update) {
    for (const listener of this.updates) listener(update);
  }

  private setStatus(status: Status) {
    if (this.status === status) return;
    this.status = status;
    for (const listener of this.statusListeners) listener();
  }

  private setPresence(presence: Presence | undefined) {
    if (this.presence === presence) return;
    this.presence = presence;
    for (const listener of this.presenceListeners) listener();
  }
}
