import { PhoneOff, Volume2 } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { ChatConnection } from "../../api/realtime";
import { Button } from "../../components/ui/button";
import type { Channel, ServerProfile, VoiceSnapshot } from "../../generated/protocol";
import { onToggleMicrophone, setTrayMicrophone } from "../../native/desktop";
import { useSession } from "../session";
import { AudioControls } from "./audio-controls";
import { VoiceCall } from "./call";

export function VoiceChannels({ channels, connection, profile, token, disabled, shortcut }: {
  channels: Channel[];
  connection: ChatConnection;
  profile: ServerProfile;
  token: string;
  disabled: boolean;
  shortcut: string | null;
}) {
  const expire = useSession((state) => state.expireSession);
  const [call] = useState(() => new VoiceCall(profile, token, expire));
  const callView = useSyncExternalStore(call.subscribe, call.getView);
  const network = useSyncExternalStore(connection.subscribeStatus, connection.getStatus);
  const [snapshot, setSnapshot] = useState<VoiceSnapshot>();

  useEffect(() => connection.subscribe((update) => {
    if (update.type === "voice.snapshot") setSnapshot(update.snapshot);
    if (update.type === "ready") setSnapshot((previous) => previous && { ...previous, stale: true });
  }), [connection]);
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    void onToggleMicrophone(() => { if (active) void call.toggleMute(); }).then((remove) => {
      if (active) unlisten = remove;
      else remove();
    }).catch(() => undefined);
    return () => {
      active = false;
      unlisten?.();
      void setTrayMicrophone({ available: false, muted: false }).catch(() => undefined);
      void call.leave();
    };
  }, [call]);
  const canMute = callView.audio !== undefined;
  const muted = callView.audio?.muted ?? false;
  useEffect(() => {
    void setTrayMicrophone({ available: canMute, muted }).catch(() => undefined);
  }, [canMute, muted]);

  const recorded = snapshot?.observed_at != null;
  const stale = snapshot?.stale || network !== "ready";
  return (
    <section className="channel-section" aria-labelledby="channels-voice">
      <h2 id="channels-voice">Голосовые</h2>
      {channels.length > 0 ? (
        <>
          {(!recorded || stale) && (
            <p className="voice-status" role="status">
              {recorded ? "Состав комнат устарел" : "Состав комнат пока недоступен"}
            </p>
          )}
          <ul className="channel-list">
            {channels.map(({ id, name }) => {
              const phase = callView.channelId === id ? callView.phase : "idle";
              const participants = snapshot?.rooms.find((room) => room.channel_id === id)?.participants ?? [];
              return (
                <li key={id}>
                  <button
                    type="button" aria-pressed={phase !== "idle"}
                    aria-label={phase === "idle" ? `Войти в голосовой канал ${name}` : `Выйти из канала ${name}`}
                    disabled={disabled || callView.phase === "leaving" || (phase === "idle" && callView.phase !== "idle")}
                    onClick={() => { void (phase === "idle" ? call.join(id) : call.leave()); }}
                  >
                    {phase === "idle" ? <Volume2 size={18} aria-hidden="true" /> : <PhoneOff size={18} aria-hidden="true" />}
                    <span>{name}</span>
                  </button>
                  {phase !== "idle" && <p className="voice-status" role="status">{{
                    joining: "Подключаем голос…", connected: "В голосовом канале",
                    reconnecting: "Переподключаем голос…", leaving: "Выходим…",
                  }[phase]}</p>}
                  {phase === "connected" && callView.ice && (
                    <p className="voice-status" title="Выбранная пара ICE">ICE · {callView.ice}</p>
                  )}
                  {phase === "connected" && callView.playbackBlocked && (
                    <Button variant="ghost" onClick={call.play}>Разрешить звук</Button>
                  )}
                  {phase !== "idle" && callView.audio && (
                    <AudioControls audio={callView.audio} call={call} shortcut={shortcut} />
                  )}
                  {callView.channelId === id && callView.error && (
                    <p className="error voice-error" role="alert">{callView.error}</p>
                  )}
                  {participants.length > 0 && (
                    <ul className="voice-participants" aria-label={`Участники канала ${name}`}>
                      {participants.map((participant) => <li key={participant.id}>{participant.display_name}</li>)}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      ) : <p className="empty-list">Нет каналов</p>}
    </section>
  );
}
