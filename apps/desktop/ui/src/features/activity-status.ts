import type { ActivityMode, PublicActivity } from "../generated/protocol";

export type ActivityStatus = ActivityMode | PublicActivity | "offline";

export const activityLabels: Record<ActivityStatus, string> = {
  online: "В сети",
  offline: "Не в сети",
  invisible: "Невидимка",
  away: "Нет на месте",
  do_not_disturb: "Не беспокоить",
};
