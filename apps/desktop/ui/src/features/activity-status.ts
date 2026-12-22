import type { ActivityMode, PublicActivity } from "../generated/protocol";

export type ActivityStatus = ActivityMode | PublicActivity | "offline";

export const selectableActivityModes: readonly ActivityMode[] = ["online", "do_not_disturb", "invisible"];

export const activityLabels: Record<ActivityStatus, string> = {
  online: "В сети",
  offline: "Не в сети",
  invisible: "Невидимка",
  away: "Нет на месте",
  do_not_disturb: "Не беспокоить",
};

export type MemberActivityLabel = {
  text: string;
  activity?: Extract<ActivityStatus, "away">;
};

export function visibleSelfStatus(status: string | null | undefined, activity: ActivityStatus): string | undefined {
  if (activity === "invisible") return undefined;
  if (!status || !status.trim()) return undefined;
  return status;
}

export function visibleMemberActivityLabel(
  activity: ActivityStatus | undefined,
  status: string | null | undefined,
): MemberActivityLabel | undefined {
  if (activity === "away") return { activity, text: activityLabels.away };
  if (activity === "online" && !visibleSelfStatus(status, activity)) {
    return { text: activityLabels.online };
  }
  return undefined;
}
