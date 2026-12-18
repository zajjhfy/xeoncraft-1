import { useCallback, useEffect, useRef, useState } from "react";
import { HttpError, listReadStates, markChannelRead } from "../api/client";
import type { ChatConnection } from "../api/realtime";
import type { Channel, ChannelReadState, Message, ServerProfile } from "../generated/protocol";
import { useSession } from "./session";

const MARK_READ_COALESCE_MS = 350;
const DELETE_RECONCILE_MS = 150;

export type ChannelUnreadState = {
  channelId: string;
  lastReadSeq: bigint;
  latestSeq: bigint;
  unreadCount: number;
  firstUnreadSeq: bigint | null;
  liveUnreadSeqs: readonly bigint[];
};

type PendingEvent =
  | { type: "message"; message: Message; markImmediately: boolean }
  | { type: "read_state"; readState: ChannelReadState }
  | { type: "mark_local"; channelId: string; seq: bigint }
  | { type: "channel_created"; channel: Channel }
  | { type: "channel_deleted"; channelId: string };

export function formatUnreadCount(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  const whole = Math.floor(count);
  return whole > 99 ? "99+" : String(whole);
}

export function emptyReadState(channelId: string): ChannelUnreadState {
  return {
    channelId,
    lastReadSeq: 0n,
    latestSeq: 0n,
    unreadCount: 0,
    firstUnreadSeq: null,
    liveUnreadSeqs: [],
  };
}

export function fromProtocolReadState(dto: ChannelReadState): ChannelUnreadState {
  const lastReadSeq = BigInt(dto.last_read_seq);
  const latestSeq = BigInt(dto.latest_seq);
  const unreadCount = Math.max(0, dto.unread_count);
  const firstUnreadSeq = unreadCount > 0 && dto.first_unread_seq !== undefined
    ? BigInt(dto.first_unread_seq)
    : null;
  return {
    channelId: dto.channel_id,
    lastReadSeq,
    latestSeq,
    unreadCount,
    firstUnreadSeq,
    liveUnreadSeqs: [],
  };
}

export function createReadStateMap(
  channels: readonly Channel[],
  initial?: readonly ChannelReadState[],
): Map<string, ChannelUnreadState> {
  const states = new Map<string, ChannelUnreadState>();
  for (const channel of channels) {
    if (channel.kind === "text") {
      states.set(channel.id, emptyReadState(channel.id));
    }
  }
  if (initial) {
    for (const dto of initial) {
      states.set(dto.channel_id, fromProtocolReadState(dto));
    }
  }
  return states;
}

export function mergeServerReadState(
  current: ChannelUnreadState | undefined,
  dto: ChannelReadState,
): ChannelUnreadState {
  const incoming = fromProtocolReadState(dto);
  if (!current) return incoming;
  if (incoming.lastReadSeq < current.lastReadSeq) {
    return current;
  }
  const remainingLive = current.liveUnreadSeqs.filter(
    (seq) => seq > incoming.latestSeq && seq > incoming.lastReadSeq,
  );
  const unreadCount = incoming.unreadCount + remainingLive.length;
  const firstUnreadSeq = incoming.firstUnreadSeq ?? remainingLive[0] ?? null;
  const latestSeq = current.latestSeq > incoming.latestSeq ? current.latestSeq : incoming.latestSeq;
  return {
    channelId: incoming.channelId,
    lastReadSeq: incoming.lastReadSeq,
    latestSeq,
    unreadCount,
    firstUnreadSeq,
    liveUnreadSeqs: remainingLive,
  };
}

export function applyLiveMessageToReadState(
  current: ChannelUnreadState | undefined,
  message: Message,
  selfId: string,
  markImmediately: boolean,
): ChannelUnreadState {
  const state = current ?? emptyReadState(message.channel_id);
  const seq = BigInt(message.seq);
  if (seq <= state.latestSeq) return state;
  const latestSeq = seq;
  if (message.author.id === selfId || markImmediately) {
    const lastReadSeq = seq > state.lastReadSeq ? seq : state.lastReadSeq;
    return {
      channelId: state.channelId,
      lastReadSeq,
      latestSeq,
      unreadCount: 0,
      firstUnreadSeq: null,
      liveUnreadSeqs: [],
    };
  }
  if (message.kind === "pin_notice" || seq <= state.lastReadSeq) {
    return { ...state, latestSeq };
  }
  const liveUnreadSeqs = [...state.liveUnreadSeqs, seq];
  return {
    channelId: state.channelId,
    lastReadSeq: state.lastReadSeq,
    latestSeq,
    unreadCount: state.unreadCount + 1,
    firstUnreadSeq: state.firstUnreadSeq ?? seq,
    liveUnreadSeqs,
  };
}

export function applyOptimisticMarkRead(
  current: ChannelUnreadState | undefined,
  channelId: string,
  seq: bigint,
): ChannelUnreadState {
  const state = current ?? emptyReadState(channelId);
  const lastReadSeq = seq > state.lastReadSeq ? seq : state.lastReadSeq;
  const latestSeq = lastReadSeq > state.latestSeq ? lastReadSeq : state.latestSeq;
  if (lastReadSeq >= latestSeq) {
    return {
      channelId,
      lastReadSeq,
      latestSeq,
      unreadCount: 0,
      firstUnreadSeq: null,
      liveUnreadSeqs: [],
    };
  }
  const remainingLive = state.liveUnreadSeqs.filter((value) => value > lastReadSeq);
  const dropped = state.liveUnreadSeqs.length - remainingLive.length;
  const unreadCount = Math.max(0, state.unreadCount - dropped);
  const firstUnreadSeq = state.firstUnreadSeq !== null && state.firstUnreadSeq > lastReadSeq
    ? state.firstUnreadSeq
    : remainingLive[0] ?? null;
  return {
    channelId,
    lastReadSeq,
    latestSeq,
    unreadCount,
    firstUnreadSeq,
    liveUnreadSeqs: remainingLive,
  };
}

function applyPendingEvent(
  states: Map<string, ChannelUnreadState>,
  event: PendingEvent,
  selfId: string,
) {
  switch (event.type) {
    case "message": {
      const next = applyLiveMessageToReadState(
        states.get(event.message.channel_id),
        event.message,
        selfId,
        event.markImmediately,
      );
      states.set(next.channelId, next);
      break;
    }
    case "read_state": {
      const next = mergeServerReadState(states.get(event.readState.channel_id), event.readState);
      states.set(next.channelId, next);
      break;
    }
    case "mark_local": {
      const next = applyOptimisticMarkRead(states.get(event.channelId), event.channelId, event.seq);
      states.set(event.channelId, next);
      break;
    }
    case "channel_created": {
      if (event.channel.kind === "text" && !states.has(event.channel.id)) {
        states.set(event.channel.id, emptyReadState(event.channel.id));
      }
      break;
    }
    case "channel_deleted": {
      states.delete(event.channelId);
      break;
    }
  }
}

export function mergeFetchedReadStates(
  current: ReadonlyMap<string, ChannelUnreadState>,
  fetched: readonly ChannelReadState[],
  pendingEvents: readonly PendingEvent[],
  selfId: string,
): Map<string, ChannelUnreadState> {
  const next = new Map<string, ChannelUnreadState>();
  for (const dto of fetched) {
    next.set(dto.channel_id, mergeServerReadState(current.get(dto.channel_id), dto));
  }
  for (const event of pendingEvents) {
    applyPendingEvent(next, event, selfId);
  }
  return next;
}

export function useReadStates(
  initialChannels: readonly Channel[],
  initialReadStates: readonly ChannelReadState[] | undefined,
  selfId: string,
  profile: ServerProfile,
  token: string,
  connection: ChatConnection,
  isChannelLiveReading: (channelId: string) => boolean,
) {
  const expireSession = useSession((state) => state.expireSession);
  const [readStates, setReadStates] = useState<ReadonlyMap<string, ChannelUnreadState>>(
    () => createReadStateMap(initialChannels, initialReadStates),
  );
  const readStatesRef = useRef(readStates);
  useEffect(() => {
    readStatesRef.current = readStates;
  }, [readStates]);

  const isLiveReadingRef = useRef(isChannelLiveReading);
  useEffect(() => {
    isLiveReadingRef.current = isChannelLiveReading;
  }, [isChannelLiveReading]);

  const inFlightFetchRef = useRef<{ controller: AbortController; events: PendingEvent[] } | undefined>(undefined);
  const deleteRefreshTimerRef = useRef<number | undefined>(undefined);
  const pendingWritesRef = useRef(new Map<string, { targetSeq: bigint; sentSeq: bigint; timer?: number; inFlight: boolean }>());
  const mountedRef = useRef(true);

  const flushChannelWrite = useCallback((channelId: string) => {
    const entry = pendingWritesRef.current.get(channelId);
    if (!entry || entry.inFlight) return;
    if (entry.timer !== undefined) {
      window.clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (entry.targetSeq <= entry.sentSeq) {
      pendingWritesRef.current.delete(channelId);
      return;
    }
    entry.inFlight = true;
    void (async () => {
      try {
        while (mountedRef.current) {
          const current = pendingWritesRef.current.get(channelId);
          if (!current || current.targetSeq <= current.sentSeq) {
            pendingWritesRef.current.delete(channelId);
            return;
          }
          const seqToSend = current.targetSeq;
          const saved = await markChannelRead(profile, token, channelId, { last_read_seq: seqToSend.toString() });
          if (!mountedRef.current) return;
          if (seqToSend > current.sentSeq) current.sentSeq = seqToSend;
          inFlightFetchRef.current?.events.push({ type: "read_state", readState: saved });
          setReadStates((previous) => {
            const next = new Map(previous);
            next.set(saved.channel_id, mergeServerReadState(previous.get(saved.channel_id), saved));
            return next;
          });
        }
      } catch (failure: unknown) {
        if (!mountedRef.current) return;
        if (failure instanceof HttpError) {
          if (failure.status === 401) {
            void expireSession(token);
            return;
          }
          if (failure.status === 400 || failure.status === 403 || failure.status === 404) {
            pendingWritesRef.current.delete(channelId);
          }
        }
      } finally {
        const current = pendingWritesRef.current.get(channelId);
        if (current) current.inFlight = false;
      }
    })();
  }, [expireSession, profile, token]);

  const scheduleChannelWrite = useCallback((channelId: string, seq: bigint, immediate = false) => {
    if (seq <= 0n) return;
    let entry = pendingWritesRef.current.get(channelId);
    if (!entry) {
      entry = { targetSeq: seq, sentSeq: 0n, inFlight: false };
      pendingWritesRef.current.set(channelId, entry);
    } else if (seq > entry.targetSeq) {
      entry.targetSeq = seq;
    }
    if (entry.inFlight) return;
    if (immediate) {
      flushChannelWrite(channelId);
    } else if (entry.timer === undefined) {
      entry.timer = window.setTimeout(() => {
        flushChannelWrite(channelId);
      }, MARK_READ_COALESCE_MS);
    }
  }, [flushChannelWrite]);

  const markRead = useCallback((channelId: string, seq: bigint, immediate = false) => {
    if (seq <= 0n) return;
    const current = readStatesRef.current.get(channelId);
    if (current && current.lastReadSeq >= seq && current.unreadCount === 0) return;
    inFlightFetchRef.current?.events.push({ type: "mark_local", channelId, seq });
    setReadStates((previous) => {
      const next = new Map(previous);
      next.set(channelId, applyOptimisticMarkRead(previous.get(channelId), channelId, seq));
      return next;
    });
    scheduleChannelWrite(channelId, seq, immediate);
  }, [scheduleChannelWrite]);

  const refresh = useCallback(async () => {
    inFlightFetchRef.current?.controller.abort();
    const request = { controller: new AbortController(), events: [] as PendingEvent[] };
    inFlightFetchRef.current = request;
    try {
      const fetched = await listReadStates(profile, token, request.controller.signal);
      if (request.controller.signal.aborted || !mountedRef.current) return;
      setReadStates((previous) => mergeFetchedReadStates(previous, fetched, request.events, selfId));
    } catch (failure) {
      if (request.controller.signal.aborted || !mountedRef.current) return;
      if (failure instanceof HttpError && failure.status === 401) {
        void expireSession(token);
      }
    } finally {
      if (inFlightFetchRef.current === request) inFlightFetchRef.current = undefined;
    }
  }, [expireSession, profile, selfId, token]);

  useEffect(() => {
    mountedRef.current = true;
    const pendingWrites = pendingWritesRef.current;

    const flushAllPendingWrites = () => {
      for (const channelId of pendingWrites.keys()) {
        flushChannelWrite(channelId);
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === "hidden") flushAllPendingWrites();
    };

    window.addEventListener("pagehide", flushAllPendingWrites);
    document.addEventListener("visibilitychange", handleVisibility);

    const unsubscribe = connection.subscribe((update) => {
      if (update.type === "ready" || update.type === "wake") {
        flushAllPendingWrites();
        void refresh();
      } else if (update.type === "message.created") {
        const message = update.message;
        const markImmediately = isLiveReadingRef.current(message.channel_id);
        inFlightFetchRef.current?.events.push({ type: "message", message, markImmediately });
        setReadStates((previous) => {
          const next = new Map(previous);
          next.set(
            message.channel_id,
            applyLiveMessageToReadState(previous.get(message.channel_id), message, selfId, markImmediately),
          );
          return next;
        });
        if (markImmediately && message.author.id !== selfId) {
          scheduleChannelWrite(message.channel_id, BigInt(message.seq), false);
        }
      } else if (update.type === "message.deleted") {
        const state = readStatesRef.current.get(update.channel_id);
        if (state && state.unreadCount > 0) {
          window.clearTimeout(deleteRefreshTimerRef.current);
          deleteRefreshTimerRef.current = window.setTimeout(() => {
            void refresh();
          }, DELETE_RECONCILE_MS);
        }
      } else if (update.type === "read_state.updated") {
        inFlightFetchRef.current?.events.push({ type: "read_state", readState: update.read_state });
        setReadStates((previous) => {
          const next = new Map(previous);
          next.set(
            update.read_state.channel_id,
            mergeServerReadState(previous.get(update.read_state.channel_id), update.read_state),
          );
          return next;
        });
      } else if (update.type === "channel.created") {
        inFlightFetchRef.current?.events.push({ type: "channel_created", channel: update.channel });
        if (update.channel.kind === "text") {
          setReadStates((previous) => {
            if (previous.has(update.channel.id)) return previous;
            const next = new Map(previous);
            next.set(update.channel.id, emptyReadState(update.channel.id));
            return next;
          });
        }
      } else if (update.type === "channel.deleted") {
        inFlightFetchRef.current?.events.push({ type: "channel_deleted", channelId: update.channel_id });
        const pending = pendingWrites.get(update.channel_id);
        if (pending?.timer !== undefined) window.clearTimeout(pending.timer);
        pendingWrites.delete(update.channel_id);
        setReadStates((previous) => {
          if (!previous.has(update.channel_id)) return previous;
          const next = new Map(previous);
          next.delete(update.channel_id);
          return next;
        });
      }
    });

    return () => {
      mountedRef.current = false;
      unsubscribe();
      window.removeEventListener("pagehide", flushAllPendingWrites);
      document.removeEventListener("visibilitychange", handleVisibility);
      window.clearTimeout(deleteRefreshTimerRef.current);
      inFlightFetchRef.current?.controller.abort();
      inFlightFetchRef.current = undefined;
      for (const entry of pendingWrites.values()) {
        if (entry.timer !== undefined) window.clearTimeout(entry.timer);
      }
      pendingWrites.clear();
    };
  }, [connection, flushChannelWrite, refresh, scheduleChannelWrite, selfId]);

  return { readStates, markRead };
}
