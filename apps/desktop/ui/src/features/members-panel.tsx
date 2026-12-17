import { X } from "lucide-react";
import { useSyncExternalStore } from "react";
import type { ChatConnection } from "../api/realtime";
import { Button } from "../components/ui/button";
import type { MemberSummary, VoiceSnapshot } from "../generated/protocol";
import { activityLabels } from "./activity-status";
import { ServerAvatar } from "./server-avatar";

const aliasOrder = new Intl.Collator("ru", { sensitivity: "accent" });

export function MembersPanel({ self, roster, loadFailed, connection, snapshot, stale, close, openProfile }: {
  self: MemberSummary;
  roster?: ReadonlyMap<string, MemberSummary>;
  loadFailed: boolean;
  connection: ChatConnection;
  snapshot?: VoiceSnapshot;
  stale: boolean;
  close: () => void;
  openProfile: (id: string) => void;
}) {
  const presence = useSyncExternalStore(connection.subscribePresence, connection.getPresence);

  const inVoice = new Set(snapshot?.rooms.flatMap(({ participants }) => participants.map(({ id }) => id)));
  const members = [self, ...Array.from(roster?.values() ?? []).filter(({ id }) => id !== self.id)]
    .sort((left, right) => aliasOrder.compare(left.display_name, right.display_name));
  const groups = presence ? [
    { id: "members-online", title: "В сети", online: true, entries: members.filter(({ id }) => presence.activity.has(id)) },
    { id: "members-offline", title: "Не в сети", online: false, entries: members.filter(({ id }) => !presence.activity.has(id)) },
  ] : [
    { id: "members-all", title: "Все участники", online: false, entries: members },
  ];
  const visibleGroups = groups.filter(({ online, entries }) => online || entries.length > 0);

  return (
    <aside className="members-panel" id="server-members" aria-labelledby="members-title">
      <div className="members-heading">
        <h2 id="members-title">Участники</h2>
        <Button variant="ghost" className="server-icon members-close" aria-label="Закрыть участников" onClick={close}>
          <X size={16} aria-hidden="true" />
        </Button>
      </div>
      {loadFailed && (
        <p className="notice" role="status">
          {roster ? "Не удалось обновить список участников." : "Не удалось загрузить список участников."}
        </p>
      )}
      {!roster && !loadFailed && <p className="sr-only" role="status">Загружаем список участников…</p>}
      {!presence && <p className="member-presence-note">Статусы подключения пока недоступны.</p>}
      {visibleGroups.map(({ id, title, entries }) => (
        <section key={id} aria-labelledby={id}>
          <h3 className="members-group" id={id}>
            {title}{roster && <span>{entries.length}</span>}
          </h3>
          {entries.length > 0 && (
            <ul className="members-list">
              {entries.map((member) => {
                const activity = presence && (presence.activity.get(member.id) ?? "offline");
                return (
                  <li key={member.id}>
                    <ServerAvatar user={member} activity={activity} />
                    <div className="member-details">
                      <strong>
                        <button type="button" className="profile-name-button" onClick={() => openProfile(member.id)}>
                          {member.display_name}
                        </button>
                      </strong>
                      {member.status && <p className="member-profile-status">{member.status}</p>}
                      {(activity === "away" || activity === "do_not_disturb")
                        && <p data-activity={activity}>{activityLabels[activity]}</p>}
                      {inVoice.has(member.id) && <p>{stale ? "Был в голосовом канале" : "В голосовом канале"}</p>}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      ))}
    </aside>
  );
}
