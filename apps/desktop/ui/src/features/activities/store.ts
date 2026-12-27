import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createActivity, deleteActivity, getActivity, HttpError, joinActivity, leaveActivity, listActivities,
  sendActivityAction,
} from "../../api/client";
import type { ChatConnection } from "../../api/realtime";
import type {
  ActivityAction, ActivityJoinRole, ActivityKind, ActivityState, ActivitySummary, CreateActivityConfig,
  ServerProfile,
} from "../../generated/protocol";
import type { ActivityStateSnapshot, PendingActivityOpen } from "./types";

export function applyActivitySnapshot(
  currentStates: ReadonlyMap<string, ActivityStateSnapshot>,
  activities: readonly ActivitySummary[],
): {
  summaries: Map<string, ActivitySummary>;
  states: Map<string, ActivityStateSnapshot>;
} {
  const summaries = new Map<string, ActivitySummary>();
  for (const item of activities) summaries.set(item.id, item);
  const states = new Map<string, ActivityStateSnapshot>();
  for (const [id, snapshot] of currentStates) {
    if (summaries.has(id)) states.set(id, snapshot);
  }
  return { summaries, states };
}

export function applyActivityUpdated(
  summaries: ReadonlyMap<string, ActivitySummary>,
  states: ReadonlyMap<string, ActivityStateSnapshot>,
  summary: ActivitySummary,
  state: ActivityState | undefined,
  receivedAtMs: number,
): {
  summaries: Map<string, ActivitySummary>;
  states: Map<string, ActivityStateSnapshot>;
} {
  const existingSummary = summaries.get(summary.id);
  const nextSummaries = new Map(summaries);
  if (!existingSummary || summary.revision >= existingSummary.revision) {
    nextSummaries.set(summary.id, summary);
  }

  let nextStates = states instanceof Map ? states : new Map(states);
  if (state) {
    const existingState = states.get(state.id);
    if (!existingState || state.revision >= existingState.state.revision) {
      nextStates = new Map(states);
      nextStates.set(state.id, { state, receivedAtMs });
    }
  }
  return { summaries: nextSummaries, states: nextStates };
}

export function applyActivityClosed(
  summaries: ReadonlyMap<string, ActivitySummary>,
  states: ReadonlyMap<string, ActivityStateSnapshot>,
  activityId: string,
): {
  summaries: Map<string, ActivitySummary>;
  states: Map<string, ActivityStateSnapshot>;
} {
  if (!summaries.has(activityId) && !states.has(activityId)) {
    return {
      summaries: new Map(summaries),
      states: new Map(states),
    };
  }
  const nextSummaries = new Map(summaries);
  nextSummaries.delete(activityId);
  const nextStates = new Map(states);
  nextStates.delete(activityId);
  return { summaries: nextSummaries, states: nextStates };
}

export type PendingActivityOpenResolution =
  | { type: "wait"; sawChannel?: boolean }
  | { type: "cancel" }
  | { type: "open"; activityId: string };

export function resolvePendingActivityOpen(
  pending: PendingActivityOpen,
  callView: {
    phase: "idle" | "joining" | "connected" | "reconnecting" | "leaving";
    channelId?: string;
    error?: string;
  },
  summaries: ReadonlyMap<string, ActivitySummary>,
): PendingActivityOpenResolution {
  const summary = summaries.get(pending.activityId);
  if (!summary || summary.channel_id !== pending.channelId) {
    return { type: "cancel" };
  }
  if (callView.error && callView.channelId === pending.channelId && callView.phase === "idle") {
    return { type: "cancel" };
  }
  if (!pending.sawChannel) {
    if (callView.channelId !== pending.channelId) {
      return { type: "wait" };
    }
    if (callView.phase === "connected") {
      return { type: "open", activityId: pending.activityId };
    }
    if (callView.phase === "joining" || callView.phase === "reconnecting") {
      return { type: "wait", sawChannel: true };
    }
    return { type: "wait" };
  }
  if (callView.channelId !== pending.channelId || callView.phase === "idle" || callView.phase === "leaving") {
    return { type: "cancel" };
  }
  if (callView.phase === "connected") {
    return { type: "open", activityId: pending.activityId };
  }
  return { type: "wait" };
}

function summarizeFromState(state: ActivityState): ActivitySummary {
  const playerIds = state.seats.map((seat) => seat.user_id);
  const maxPlayers = state.kind === "chess" ? 2 : Math.max(2, playerIds.length);
  return {
    id: state.id,
    channel_id: state.channel_id,
    kind: state.kind,
    phase: state.phase,
    created_by: state.created_by,
    created_at: state.created_at,
    player_ids: playerIds,
    max_players: maxPlayers,
    spectator_count: state.spectator_ids.length,
    revision: state.revision,
  };
}

function activityErrorMessage(failure: unknown): string {
  if (failure instanceof HttpError) {
    switch (failure.code) {
      case "ACTIVITY_NOT_FOUND":
        return "Активность уже закрыта.";
      case "ACTIVITY_FORBIDDEN":
        return "Недостаточно прав для этого действия.";
      case "ACTIVITY_CONFLICT":
        return "Действие недоступно в текущем состоянии. Попробуйте ещё раз.";
      case "CHANNEL_NOT_VOICE":
        return "Активности доступны только в голосовых каналах.";
      case "INVALID_REQUEST":
        return "Некорректный запрос к активности.";
      case "UNAVAILABLE":
        return "Голосовой сервер временно недоступен.";
      default:
        break;
    }
  }
  return "Не удалось выполнить действие. Проверьте соединение и повторите.";
}

export function useActivities(
  connection: ChatConnection,
  profile: ServerProfile,
  token: string,
  selfId: string,
  expireSession: (token: string) => Promise<void>,
) {
  const [summaries, setSummaries] = useState<Map<string, ActivitySummary>>(() => new Map());
  const [states, setStates] = useState<Map<string, ActivityStateSnapshot>>(() => new Map());
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string>();
  const statesRef = useRef(states);
  const summariesRef = useRef(summaries);
  useEffect(() => {
    statesRef.current = states;
  }, [states]);
  useEffect(() => {
    summariesRef.current = summaries;
  }, [summaries]);

  const setBusy = useCallback((id: string, active: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (active) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const handleFailure = useCallback((failure: unknown) => {
    if (failure instanceof HttpError && failure.status === 401) {
      void expireSession(token);
      return;
    }
    setError(activityErrorMessage(failure));
  }, [expireSession, token]);

  const upsertState = useCallback((state: ActivityState) => {
    const receivedAtMs = Date.now();
    setStates((prev) => {
      const existing = prev.get(state.id);
      if (existing && state.revision < existing.state.revision) return prev;
      const next = new Map(prev);
      next.set(state.id, { state, receivedAtMs });
      return next;
    });
    setSummaries((prev) => {
      const existing = prev.get(state.id);
      if (existing && state.revision < existing.revision) return prev;
      const next = new Map(prev);
      const fallback = summarizeFromState(state);
      next.set(state.id, { ...fallback, meta: existing?.meta });
      return next;
    });
  }, []);

  const syncFromServer = useCallback((signal?: AbortSignal) => {
    void listActivities(profile, token, signal).then(
      (list) => {
        if (signal?.aborted) return;
        const next = applyActivitySnapshot(statesRef.current, list);
        setSummaries(next.summaries);
        setStates(next.states);
        for (const id of next.states.keys()) {
          void getActivity(profile, token, id, signal).then(
            (state) => { if (!signal?.aborted) upsertState(state); },
            (failure: unknown) => {
              if (signal?.aborted) return;
              if (failure instanceof HttpError && (failure.status === 404 || failure.status === 409)) {
                setStates((prev) => {
                  const copy = new Map(prev);
                  copy.delete(id);
                  return copy;
                });
              }
            },
          );
        }
      },
      (failure: unknown) => {
        if (!signal?.aborted && failure instanceof HttpError && failure.status === 401) {
          void expireSession(token);
        }
      },
    );
  }, [expireSession, profile, token, upsertState]);

  useEffect(() => {
    let abort: AbortController | undefined;
    const unsubscribe = connection.subscribe((update) => {
      if (update.type === "ready") {
        abort?.abort();
        abort = new AbortController();
        syncFromServer(abort.signal);
      } else if (update.type === "activity.snapshot") {
        const next = applyActivitySnapshot(statesRef.current, update.activities);
        setSummaries(next.summaries);
        setStates(next.states);
      } else if (update.type === "activity.updated") {
        const receivedAtMs = Date.now();
        const applied = applyActivityUpdated(
          summariesRef.current,
          statesRef.current,
          update.summary,
          update.state,
          receivedAtMs,
        );
        setSummaries(applied.summaries);
        setStates(applied.states);
      } else if (update.type === "activity.closed") {
        const applied = applyActivityClosed(summariesRef.current, statesRef.current, update.activity_id);
        setSummaries(applied.summaries);
        setStates(applied.states);
      }
    });
    return () => {
      unsubscribe();
      abort?.abort();
    };
  }, [connection, syncFromServer]);

  const create = useCallback(async (
    channelId: string,
    kind: ActivityKind,
    config?: CreateActivityConfig,
  ): Promise<ActivityState | null> => {
    setCreating(true);
    setError(undefined);
    try {
      const state = await createActivity(profile, token, channelId, { kind, config });
      upsertState(state);
      return state;
    } catch (failure) {
      handleFailure(failure);
      return null;
    } finally {
      setCreating(false);
    }
  }, [handleFailure, profile, token, upsertState]);

  const open = useCallback(async (activityId: string, role: ActivityJoinRole = "spectator"): Promise<ActivityState | null> => {
    setBusy(activityId, true);
    setError(undefined);
    try {
      const state = await joinActivity(profile, token, activityId, { role });
      upsertState(state);
      return state;
    } catch (failure) {
      handleFailure(failure);
      return null;
    } finally {
      setBusy(activityId, false);
    }
  }, [handleFailure, profile, setBusy, token, upsertState]);

  const joinSeat = useCallback(async (activityId: string, slot?: string): Promise<boolean> => {
    setBusy(activityId, true);
    setError(undefined);
    try {
      const state = await joinActivity(profile, token, activityId, { role: "player", slot });
      upsertState(state);
      return true;
    } catch (failure) {
      handleFailure(failure);
      return false;
    } finally {
      setBusy(activityId, false);
    }
  }, [handleFailure, profile, setBusy, token, upsertState]);

  const act = useCallback(async (
    activityId: string,
    action: ActivityAction,
    expectedRevision?: number,
  ): Promise<boolean> => {
    setBusy(activityId, true);
    setError(undefined);
    try {
      const state = await sendActivityAction(profile, token, activityId, {
        expected_revision: expectedRevision,
        action,
      });
      upsertState(state);
      return true;
    } catch (failure) {
      if (failure instanceof HttpError && failure.code === "ACTIVITY_CONFLICT") {
        // Refresh latest state silently on revision conflict.
        void getActivity(profile, token, activityId).then(upsertState, () => undefined);
      }
      handleFailure(failure);
      return false;
    } finally {
      setBusy(activityId, false);
    }
  }, [handleFailure, profile, setBusy, token, upsertState]);

  const leave = useCallback(async (activityId: string): Promise<void> => {
    setBusy(activityId, true);
    setError(undefined);
    try {
      await leaveActivity(profile, token, activityId);
      setStates((prev) => {
        if (!prev.has(activityId)) return prev;
        const next = new Map(prev);
        next.delete(activityId);
        return next;
      });
    } catch (failure) {
      handleFailure(failure);
    } finally {
      setBusy(activityId, false);
    }
  }, [handleFailure, profile, setBusy, token]);

  const close = useCallback(async (activityId: string): Promise<void> => {
    setBusy(activityId, true);
    setError(undefined);
    try {
      await deleteActivity(profile, token, activityId);
      setSummaries((prev) => {
        if (!prev.has(activityId)) return prev;
        const next = new Map(prev);
        next.delete(activityId);
        return next;
      });
      setStates((prev) => {
        if (!prev.has(activityId)) return prev;
        const next = new Map(prev);
        next.delete(activityId);
        return next;
      });
    } catch (failure) {
      handleFailure(failure);
    } finally {
      setBusy(activityId, false);
    }
  }, [handleFailure, profile, setBusy, token]);

  const clearError = useCallback(() => setError(undefined), []);

  const orderedSummaries = useMemo(
    () => [...summaries.values()].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)),
    [summaries],
  );

  const activitiesForChannel = useCallback(
    (channelId: string) => orderedSummaries.filter((entry) => entry.channel_id === channelId),
    [orderedSummaries],
  );

  const mySeatedActivity = useMemo(
    () => orderedSummaries.find((entry) => entry.player_ids.includes(selfId)),
    [orderedSummaries, selfId],
  );

  let myParticipatingSummary: ActivitySummary | undefined = mySeatedActivity;
  if (!myParticipatingSummary) {
    for (const [id, snap] of states) {
      if (snap.state.spectator_ids.includes(selfId) || snap.state.seats.some((s) => s.user_id === selfId)) {
        myParticipatingSummary = summaries.get(id);
        break;
      }
    }
  }

  return {
    summaries,
    orderedSummaries,
    states,
    busyIds,
    creating,
    error,
    clearError,
    create,
    open,
    joinSeat,
    act,
    leave,
    close,
    activitiesForChannel,
    mySeatedActivity,
    myParticipatingSummary,
  };
}

export type ActivitiesController = ReturnType<typeof useActivities>;
