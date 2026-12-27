import { Crown } from "lucide-react";
import type { ActivityKind, ActivitySummary } from "../../generated/protocol";
import { ChessActivity } from "./games/chess/chess-activity";
import type { ActivityDefinition } from "./types";

export const ACTIVITY_REGISTRY: Record<ActivityKind, ActivityDefinition> = {
  chess: {
    kind: "chess",
    name: "Шахматы",
    shortDescription: "Классические шахматы 1 на 1 с часами, премувами, отменой хода и зрителями.",
    minPlayers: 2,
    maxPlayers: 2,
    Icon: Crown,
    Component: ChessActivity,
    defaultConfig: () => ({
      kind: "chess",
      config: { time_control: "blitz3_0", side: "white" },
    }),
    phaseLabel: (summary: ActivitySummary) => {
      switch (summary.phase) {
        case "lobby": return `Лобби · ${summary.player_ids.length}/${summary.max_players}`;
        case "playing": return "Идёт партия";
        case "finished": return "Завершена";
      }
    },
  },
};

export const ACTIVITY_LIST: readonly ActivityDefinition[] = Object.values(ACTIVITY_REGISTRY);

export function activityPhaseText(summary: ActivitySummary): string {
  const def = ACTIVITY_REGISTRY[summary.kind];
  if (def.phaseLabel) return def.phaseLabel(summary);
  switch (summary.phase) {
    case "lobby": return `Лобби · ${summary.player_ids.length}/${summary.max_players}`;
    case "playing": return "В игре";
    case "finished": return "Завершена";
  }
}
