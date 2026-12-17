import { useCallback, useEffect, useRef, useState } from "react";
import { HttpError, listChannels } from "../api/client";
import type { ChatConnection } from "../api/realtime";
import type { Channel, ServerProfile } from "../generated/protocol";
import { useSession } from "./session";

type PendingChange = { op: "upsert"; channel: Channel } | { op: "delete"; id: string };

function compareChannels(left: Channel, right: Channel): number {
  if (left.position !== right.position) return left.position - right.position;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

export function mergeChannel(channels: readonly Channel[], channel: Channel): Channel[] {
  const byId = new Map(channels.map((entry) => [entry.id, entry]));
  byId.set(channel.id, channel);
  return [...byId.values()].sort(compareChannels);
}

export function removeChannel(channels: readonly Channel[], channelId: string): Channel[] {
  return channels.filter((entry) => entry.id !== channelId);
}

export function useChannelDirectory(
  initial: readonly Channel[],
  profile: ServerProfile,
  token: string,
  connection: ChatConnection,
) {
  const [channels, setChannels] = useState<Channel[]>(() => [...initial].sort(compareChannels));
  const expireSession = useSession((state) => state.expireSession);
  const inFlightRef = useRef<{ controller: AbortController; changes: PendingChange[] } | undefined>(undefined);

  const upsertChannel = useCallback((channel: Channel) => {
    inFlightRef.current?.changes.push({ op: "upsert", channel });
    setChannels((current) => mergeChannel(current, channel));
  }, []);

  const removeChannelById = useCallback((id: string) => {
    inFlightRef.current?.changes.push({ op: "delete", id });
    setChannels((current) => removeChannel(current, id));
  }, []);

  useEffect(() => {
    async function refresh() {
      inFlightRef.current?.controller.abort();
      const request = { controller: new AbortController(), changes: [] as PendingChange[] };
      inFlightRef.current = request;
      try {
        const fetched = await listChannels(profile, token, request.controller.signal);
        if (request.controller.signal.aborted) return;
        let merged = [...fetched].sort(compareChannels);
        for (const change of request.changes) {
          merged = change.op === "upsert" ? mergeChannel(merged, change.channel) : removeChannel(merged, change.id);
        }
        setChannels(merged);
      } catch (failure) {
        if (request.controller.signal.aborted) return;
        if (failure instanceof HttpError && failure.status === 401) void expireSession(token);
      } finally {
        if (inFlightRef.current === request) inFlightRef.current = undefined;
      }
    }

    const unsubscribe = connection.subscribe((update) => {
      if (update.type === "channel.created" || update.type === "channel.updated") {
        upsertChannel(update.channel);
      } else if (update.type === "channel.deleted") {
        removeChannelById(update.channel_id);
      } else if (update.type === "ready") {
        void refresh();
      }
    });
    return () => {
      unsubscribe();
      inFlightRef.current?.controller.abort();
      inFlightRef.current = undefined;
    };
  }, [connection, expireSession, profile, removeChannelById, token, upsertChannel]);

  return { channels, upsertChannel, removeChannelById };
}
