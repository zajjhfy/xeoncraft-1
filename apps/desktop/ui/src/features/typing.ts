import { useEffect, useState } from "react";
import type { ChatConnection } from "../api/realtime";
import { TYPING_TTL_MS } from "../generated/protocol";
import type { MemberSummary } from "../generated/protocol";

export const TYPING_THROTTLE_MS = 3_000;
export const TYPING_FALLBACK_TTL_MS = TYPING_TTL_MS;

const EMPTY_USERS: readonly string[] = [];

export type TypingSegment = { text: string; strong?: boolean };

export function formatTypingUsers(
  userIds: readonly string[],
  members?: ReadonlyMap<string, MemberSummary>,
  selfId?: string,
): TypingSegment[] | null {
  const seen = new Set<string>();
  const visible: string[] = [];
  for (const id of userIds) {
    if (!id || id === selfId || seen.has(id)) continue;
    seen.add(id);
    visible.push(id);
  }
  if (visible.length === 0) return null;
  if (visible.length >= 4) {
    return [{ text: "Несколько участников печатают…" }];
  }
  const names = visible.map((id) => members?.get(id)?.display_name.trim() || "Участник");
  if (names.length === 1) {
    return [{ text: names[0], strong: true }, { text: " печатает…" }];
  }
  if (names.length === 2) {
    return [
      { text: names[0], strong: true },
      { text: " и " },
      { text: names[1], strong: true },
      { text: " печатают…" },
    ];
  }
  return [
    { text: names[0], strong: true },
    { text: ", " },
    { text: names[1], strong: true },
    { text: " и " },
    { text: names[2], strong: true },
    { text: " печатают…" },
  ];
}

export class TypingTracker {
  private readonly channels = new Map<string, Map<string, number>>();
  private readonly snapshots = new Map<string, readonly string[]>();
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly selfId?: string,
    private readonly now = () => Date.now(),
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getChannelUsers(channelId: string): readonly string[] {
    return this.snapshots.get(channelId) ?? EMPTY_USERS;
  }

  start(channelId: string, userId: string, expiresInMs = TYPING_FALLBACK_TTL_MS) {
    if (!channelId || !userId || userId === this.selfId) return;
    const now = this.now();
    const ttl = Number.isFinite(expiresInMs) && expiresInMs > 0
      ? Math.min(expiresInMs, TYPING_FALLBACK_TTL_MS)
      : TYPING_FALLBACK_TTL_MS;
    const expiresAt = now + ttl;
    const changed = this.pruneExpired(now);

    let users = this.channels.get(channelId);
    let listChanged = changed;
    if (!users) {
      users = new Map();
      this.channels.set(channelId, users);
    }
    const existed = users.has(userId);
    users.set(userId, expiresAt);
    if (!existed) {
      this.snapshots.set(channelId, Array.from(users.keys()));
      listChanged = true;
    }

    this.scheduleNext(now);
    if (listChanged) this.emit();
  }

  stop(channelId: string, userId: string) {
    if (!channelId || !userId) return;
    const now = this.now();
    let changed = this.pruneExpired(now);
    const users = this.channels.get(channelId);
    if (users?.delete(userId)) {
      if (users.size === 0) {
        this.channels.delete(channelId);
        this.snapshots.delete(channelId);
      } else {
        this.snapshots.set(channelId, Array.from(users.keys()));
      }
      changed = true;
    }
    this.scheduleNext(now);
    if (changed) this.emit();
  }

  clearChannel(channelId: string) {
    const now = this.now();
    let changed = this.pruneExpired(now);
    if (this.channels.delete(channelId)) {
      this.snapshots.delete(channelId);
      changed = true;
    }
    this.scheduleNext(now);
    if (changed) this.emit();
  }

  clearUser(userId: string) {
    if (!userId) return;
    const now = this.now();
    let changed = this.pruneExpired(now);
    for (const [channelId, users] of this.channels) {
      if (!users.delete(userId)) continue;
      if (users.size === 0) {
        this.channels.delete(channelId);
        this.snapshots.delete(channelId);
      } else {
        this.snapshots.set(channelId, Array.from(users.keys()));
      }
      changed = true;
    }
    this.scheduleNext(now);
    if (changed) this.emit();
  }

  clearAll() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.channels.size === 0) return;
    this.channels.clear();
    this.snapshots.clear();
    this.emit();
  }

  dispose() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.listeners.clear();
  }

  private pruneExpired(now: number): boolean {
    let changed = false;
    for (const [channelId, users] of this.channels) {
      let channelChanged = false;
      for (const [userId, expiresAt] of users) {
        if (expiresAt <= now) {
          users.delete(userId);
          channelChanged = true;
        }
      }
      if (!channelChanged) continue;
      changed = true;
      if (users.size === 0) {
        this.channels.delete(channelId);
        this.snapshots.delete(channelId);
      } else {
        this.snapshots.set(channelId, Array.from(users.keys()));
      }
    }
    return changed;
  }

  private scheduleNext(now: number) {
    clearTimeout(this.timer);
    this.timer = undefined;
    let earliest = Infinity;
    for (const users of this.channels.values()) {
      for (const expiresAt of users.values()) {
        if (expiresAt < earliest) earliest = expiresAt;
      }
    }
    if (!Number.isFinite(earliest)) return;
    const delay = Math.max(0, earliest - now);
    this.timer = setTimeout(() => {
      const current = this.now();
      const changed = this.pruneExpired(current);
      this.scheduleNext(current);
      if (changed) this.emit();
    }, delay);
  }

  private emit() {
    for (const listener of this.listeners) listener();
  }
}

export class TypingSender {
  private active = false;
  private lastSentAt = -Infinity;

  constructor(
    private readonly channelId: string,
    private readonly sendStart: (channelId: string) => boolean,
    private readonly sendStop: (channelId: string) => void,
    private readonly throttleMs = TYPING_THROTTLE_MS,
    private readonly now = () => Date.now(),
  ) {}

  notifyInput(hasText: boolean) {
    if (!hasText) {
      this.stop();
      return;
    }
    const now = this.now();
    if (!this.active || now - this.lastSentAt >= this.throttleMs) {
      if (this.sendStart(this.channelId)) {
        this.active = true;
        this.lastSentAt = now;
      }
    }
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    this.lastSentAt = -Infinity;
    this.sendStop(this.channelId);
  }

  reset() {
    this.active = false;
    this.lastSentAt = -Infinity;
  }
}

export function useTypingTracker(connection: ChatConnection, selfId: string): TypingTracker {
  const [tracker] = useState(() => new TypingTracker(selfId));
  useEffect(() => {
    const unsubscribeUpdates = connection.subscribe((update) => {
      switch (update.type) {
        case "ready":
          tracker.clearAll();
          break;
        case "typing.started":
          tracker.start(update.channel_id, update.user_id, update.expires_in_ms);
          break;
        case "typing.stopped":
          tracker.stop(update.channel_id, update.user_id);
          break;
        case "message.created":
          if (update.message.kind !== "pin_notice") {
            tracker.stop(update.message.channel_id, update.message.author.id);
          }
          break;
        case "channel.deleted":
          tracker.clearChannel(update.channel_id);
          break;
        case "member.deleted":
          tracker.clearUser(update.user_id);
          break;
      }
    });
    const unsubscribeDetach = connection.subscribeDetach(() => {
      tracker.clearAll();
    });
    return () => {
      unsubscribeUpdates();
      unsubscribeDetach();
      tracker.dispose();
    };
  }, [connection, tracker]);
  return tracker;
}
