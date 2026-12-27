import { Eye, Users } from "lucide-react";
import { Button } from "../../components/ui/button";
import type { ActivitySummary, MemberSummary } from "../../generated/protocol";
import { ServerAvatar } from "../server-avatar";
import { ACTIVITY_REGISTRY, activityPhaseText } from "./registry";

export function ActivityGridCard({
  summary,
  members,
  selfId,
  disabled,
  onOpen,
}: {
  summary: ActivitySummary;
  members?: ReadonlyMap<string, MemberSummary>;
  selfId: string;
  disabled: boolean;
  onOpen: () => void;
}) {
  const def = ACTIVITY_REGISTRY[summary.kind];
  const Icon = def.Icon;
  const isPlayer = summary.player_ids.includes(selfId);
  const actionLabel = isPlayer
    ? "Вернуться"
    : summary.phase === "lobby" && summary.player_ids.length < summary.max_players
      ? "Открыть / Играть"
      : "Смотреть";

  return (
    <div className="activity-grid-card" data-phase={summary.phase}>
      <button
        type="button"
        className="activity-grid-surface"
        disabled={disabled}
        onClick={onOpen}
        aria-label={`${def.name}: ${actionLabel}`}
      >
        <div className="activity-grid-hero">
          <span className="activity-grid-icon"><Icon size={28} aria-hidden="true" /></span>
          <div className="activity-grid-title">
            <strong>{def.name}</strong>
            <span>{activityPhaseText(summary)}</span>
          </div>
        </div>
        {summary.meta && <span className="activity-grid-meta">{summary.meta}</span>}
        <div className="activity-grid-players">
          {summary.player_ids.map((uid) => {
            const user = members?.get(uid) ?? { id: uid, display_name: "Участник" };
            return (
              <span key={uid} className="activity-grid-player" title={user.display_name}>
                <ServerAvatar user={user} />
                <span className="truncate">{user.display_name}</span>
              </span>
            );
          })}
          {summary.player_ids.length === 0 && (
            <span className="activity-grid-empty">Нет игроков</span>
          )}
        </div>
      </button>
      <div className="activity-grid-footer">
        <div className="activity-grid-counts">
          <span className="activity-count-pill" title="Игроки">
            <Users size={12} aria-hidden="true" />{summary.player_ids.length}/{summary.max_players}
          </span>
          <span className="activity-count-pill" title="Зрители">
            <Eye size={12} aria-hidden="true" />{summary.spectator_count}
          </span>
        </div>
        <Button variant="ghost" className="activity-grid-action" disabled={disabled} onClick={onOpen}>
          {actionLabel}
        </Button>
      </div>
    </div>
  );
}

export function ActivityMiniCard({
  summary,
  disabled,
  onOpen,
}: {
  summary: ActivitySummary;
  disabled: boolean;
  onOpen: () => void;
}) {
  const def = ACTIVITY_REGISTRY[summary.kind];
  const Icon = def.Icon;
  return (
    <button
      type="button"
      className="voice-stage-mini-stream activity-mini-card"
      disabled={disabled}
      onClick={onOpen}
      aria-label={`Открыть активность ${def.name}`}
    >
      <span className="activity-mini-icon"><Icon size={22} aria-hidden="true" /></span>
      <span className="voice-stage-mini-label">
        <span className="truncate">{def.name}</span>
        <span className="activity-mini-count">{summary.player_ids.length}/{summary.max_players}</span>
      </span>
    </button>
  );
}
