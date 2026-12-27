import { Eye, LayoutGrid, LogOut, Maximize2, Minimize2 } from "lucide-react";
import { Button } from "../../components/ui/button";
import type { ActivitySummary } from "../../generated/protocol";
import { ACTIVITY_REGISTRY, activityPhaseText } from "./registry";
import type { ActivityComponentProps } from "./types";

export function ActivityStage({
  summary,
  props,
  isFullscreen,
  onToggleFullscreen,
  onMinimize,
  onLeave,
}: {
  summary: ActivitySummary;
  props?: ActivityComponentProps;
  isFullscreen: boolean;
  onToggleFullscreen: () => void;
  onMinimize: () => void;
  onLeave: () => void;
}) {
  const def = ACTIVITY_REGISTRY[summary.kind];
  const Icon = def.Icon;
  const Component = def.Component;

  return (
    <div
      className="voice-stage activity-stage"
      data-fullscreen={isFullscreen ? "true" : undefined}
    >
      <div className="activity-stage-bar">
        <div className="activity-stage-meta">
          <span className="activity-stage-icon"><Icon size={16} aria-hidden="true" /></span>
          <strong className="truncate">{def.name}</strong>
          <span className="activity-stage-phase">{activityPhaseText(summary)}</span>
          <span className="activity-count-pill" title="Зрители">
            <Eye size={12} aria-hidden="true" />{summary.spectator_count}
          </span>
        </div>
        <div className="voice-stage-actions">
          <Button
            variant="ghost"
            className="voice-stage-stop"
            onClick={onLeave}
            aria-label="Покинуть активность"
            title="Покинуть активность"
          >
            <LogOut size={14} aria-hidden="true" />Покинуть
          </Button>
          <button
            type="button"
            className="voice-stage-icon-btn"
            aria-label="Свернуть в сетку участников"
            title="Свернуть в сетку"
            onClick={onMinimize}
          >
            <LayoutGrid size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="voice-stage-icon-btn"
            aria-label={isFullscreen ? "Выйти из полноэкранного режима" : "Открыть на весь экран"}
            title={isFullscreen ? "Выйти из полноэкранного режима" : "На весь экран"}
            onClick={onToggleFullscreen}
          >
            {isFullscreen
              ? <Minimize2 size={16} aria-hidden="true" />
              : <Maximize2 size={16} aria-hidden="true" />}
          </button>
        </div>
      </div>

      <div className="activity-stage-body">
        {props ? (
          <Component {...props} />
        ) : (
          <div className="activity-stage-loading" role="status">
            Подключаемся к активности…
          </div>
        )}
      </div>
    </div>
  );
}
