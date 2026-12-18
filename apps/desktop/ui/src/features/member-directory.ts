import { useCallback, useEffect, useRef, useState } from "react";
import { HttpError, listMembers } from "../api/client";
import type { ChatConnection } from "../api/realtime";
import type { MemberSummary, ServerProfile } from "../generated/protocol";
import { useSession } from "./session";

const REFRESH_INTERVAL = 30_000;

export function useMemberDirectory(profile: ServerProfile, token: string, connection: ChatConnection) {
  const [members, setMembers] = useState<ReadonlyMap<string, MemberSummary>>();
  const [loadFailed, setLoadFailed] = useState(false);
  const expireSession = useSession((state) => state.expireSession);
  const inFlightRef = useRef<{ controller: AbortController; updates: Map<string, MemberSummary> } | undefined>(undefined);

  const upsertMember = useCallback((member: MemberSummary) => {
    inFlightRef.current?.updates.set(member.id, member);
    setMembers((current) => current && new Map(current).set(member.id, member));
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function refresh() {
      clearTimeout(timer);
      inFlightRef.current?.controller.abort();
      const request = { controller: new AbortController(), updates: new Map<string, MemberSummary>() };
      inFlightRef.current = request;
      try {
        const roster = await listMembers(profile, token, request.controller.signal);
        if (request.controller.signal.aborted) return;
        const directory = new Map(roster.map((member) => [member.id, member]));
        // A roster request may have read before an update arrived on the socket.
        for (const [id, member] of request.updates) directory.set(id, member);
        setMembers(directory);
        setLoadFailed(false);
      } catch (failure) {
        if (request.controller.signal.aborted) return;
        if (failure instanceof HttpError && failure.status === 401) {
          void expireSession(token);
          return;
        }
        setLoadFailed(true);
      } finally {
        if (inFlightRef.current === request) inFlightRef.current = undefined;
      }
      timer = setTimeout(refresh, REFRESH_INTERVAL);
    }

    const unsubscribe = connection.subscribe((update) => {
      if (update.type === "member.updated") {
        upsertMember(update.member);
      } else if (update.type === "ready") {
        void refresh();
      }
    });
    void refresh();
    return () => {
      unsubscribe();
      inFlightRef.current?.controller.abort();
      inFlightRef.current = undefined;
      clearTimeout(timer);
    };
  }, [connection, expireSession, profile, token, upsertMember]);

  return { members, loadFailed, upsertMember };
}
