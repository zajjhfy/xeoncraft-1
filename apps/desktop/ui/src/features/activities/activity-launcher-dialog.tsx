import { Eye, Gamepad2, Play, Users, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { Button } from "../../components/ui/button";
import { MAX_ACTIVITIES_PER_CHANNEL } from "../../generated/protocol";
import type { ActivityKind, ActivitySummary } from "../../generated/protocol";
import { ACTIVITY_LIST, ACTIVITY_REGISTRY, activityPhaseText } from "./registry";

export function ActivityLauncherDialog({
  channelName,
  channelActivities,
  mySeatedActivity,
  creating,
  error,
  onClearError,
  onStart,
  onOpenExisting,
  close,
}: {
  channelName: string;
  channelActivities: readonly ActivitySummary[];
  mySeatedActivity?: ActivitySummary;
  creating: boolean;
  error?: string;
  onClearError: () => void;
  onStart: (kind: ActivityKind) => void;
  onOpenExisting: (activityId: string) => void;
  close: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el?.open) el?.showModal();
  }, []);

  const channelFull = channelActivities.length >= MAX_ACTIVITIES_PER_CHANNEL;
  const blockedByOwnGame = Boolean(mySeatedActivity);

  return (
    <dialog
      ref={dialogRef}
      className="dialog-card activity-launcher-dialog"
      aria-labelledby="activity-launcher-title"
      onClose={close}
      onCancel={(event) => {
        event.stopPropagation();
        if (creating) event.preventDefault();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") event.stopPropagation();
      }}
    >
      <header className="activity-launcher-header">
        <div className="activity-launcher-heading">
          <div className="dialog-icon"><Gamepad2 size={18} aria-hidden="true" /></div>
          <div>
            <h1 id="activity-launcher-title">Активности</h1>
            <p className="field-hint">Голосовой канал «{channelName}»</p>
          </div>
        </div>
        <Button
          variant="ghost"
          className="profile-close"
          aria-label="Закрыть"
          disabled={creating}
          onClick={() => dialogRef.current?.close()}
        >
          <X size={18} aria-hidden="true" />
        </Button>
      </header>

      <div className="activity-launcher-body">
        {error && (
          <div className="notice activity-launcher-alert" role="alert">
            <span>{error}</span>
            <button type="button" className="chess-link-btn" onClick={onClearError}>Скрыть</button>
          </div>
        )}

        {channelActivities.length > 0 && (
          <section className="activity-launcher-section" aria-label="Активные в этом канале">
            <h2>Активные в канале ({channelActivities.length}/{MAX_ACTIVITIES_PER_CHANNEL})</h2>
            <ul className="activity-launcher-existing">
              {channelActivities.map((item) => {
                const def = ACTIVITY_REGISTRY[item.kind];
                const Icon = def.Icon;
                return (
                  <li key={item.id} className="activity-launcher-existing-item">
                    <div className="activity-launcher-existing-meta">
                      <Icon size={16} aria-hidden="true" />
                      <div>
                        <strong>{def.name}</strong>
                        <span>
                          {activityPhaseText(item)}
                          {item.meta ? ` · ${item.meta}` : ""}
                        </span>
                      </div>
                    </div>
                    <div className="activity-launcher-existing-actions">
                      <span className="activity-count-pill" title="Игроки">
                        <Users size={12} aria-hidden="true" />{item.player_ids.length}/{item.max_players}
                      </span>
                      <span className="activity-count-pill" title="Зрители">
                        <Eye size={12} aria-hidden="true" />{item.spectator_count}
                      </span>
                      <Button
                        variant="ghost"
                        onClick={() => {
                          onOpenExisting(item.id);
                          dialogRef.current?.close();
                        }}
                      >
                        Открыть
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        <section className="activity-launcher-section" aria-label="Запустить новую активность">
          <h2>Запустить новую</h2>
          {blockedByOwnGame && mySeatedActivity && (
            <p className="field-hint">
              Вы уже участвуете как игрок в активности «{ACTIVITY_REGISTRY[mySeatedActivity.kind].name}».
              Выйдите из неё, чтобы создать новую.
            </p>
          )}
          {channelFull && (
            <p className="field-hint">
              Достигнут лимит активностей в этом канале ({MAX_ACTIVITIES_PER_CHANNEL}).
            </p>
          )}
          <div className="activity-catalog-grid">
            {ACTIVITY_LIST.map((def) => {
              const Icon = def.Icon;
              return (
                <div key={def.kind} className="activity-catalog-card">
                  <div className="activity-catalog-icon">
                    <Icon size={24} aria-hidden="true" />
                  </div>
                  <div className="activity-catalog-info">
                    <strong>{def.name}</strong>
                    <p>{def.shortDescription}</p>
                    <span className="activity-catalog-players">
                      <Users size={12} aria-hidden="true" />{def.minPlayers}–{def.maxPlayers} игрока
                    </span>
                  </div>
                  <Button
                    disabled={creating || channelFull || blockedByOwnGame}
                    onClick={() => onStart(def.kind)}
                  >
                    <Play size={14} aria-hidden="true" />
                    {creating ? "Запускаем…" : "Запустить"}
                  </Button>
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </dialog>
  );
}
