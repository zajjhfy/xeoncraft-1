import { ChevronDown, Headphones, HeadphoneOff, Mic, MicOff, Plus, Settings, Volume2 } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { ChatConnection } from "../../api/realtime";
import { Button } from "../../components/ui/button";
import type { Channel, MemberSummary, ServerProfile, VoiceSnapshot } from "../../generated/protocol";
import { onToggleMicrophone, setTrayMicrophone } from "../../native/desktop";
import { ServerAvatar } from "../server-avatar";
import { useSession } from "../session";
import { AudioControls } from "./audio-controls";
import { VoiceCall } from "./call";

export function useVoiceRooms(connection: ChatConnection, profile: ServerProfile, token: string) {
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

  return { call, callView, snapshot, stale: !snapshot || snapshot.stale || network !== "ready" };
}

type VoiceRooms = ReturnType<typeof useVoiceRooms>;

export function VoiceChannels({ channels, voice, members, disabled, onCreate, onEdit }: {
  channels: Channel[];
  voice: VoiceRooms;
  members?: ReadonlyMap<string, MemberSummary>;
  disabled: boolean;
  onCreate?: () => void;
  onEdit?: (channel: Channel) => void;
}) {
  const { call, callView, snapshot, stale } = voice;
  return (
    <section className="channel-section" aria-labelledby="channels-voice">
      <div className="channel-section-heading">
        <h2 id="channels-voice">
          <ChevronDown size={12} aria-hidden="true" />Голосовые каналы
        </h2>
        {onCreate && (
          <button
            type="button" className="channel-add" aria-label="Создать голосовой канал"
            title="Создать голосовой канал" disabled={disabled} onClick={onCreate}
          >
            <Plus size={12} aria-hidden="true" />
          </button>
        )}
      </div>
      {channels.length > 0 ? (
        <>
          {stale && (
            <p className="voice-status" role="status">
              {snapshot?.observed_at ? "Состав комнат устарел" : "Состав комнат пока недоступен"}
            </p>
          )}
          <ul className="channel-list">
            {channels.map((channel) => {
              const { id, name } = channel;
              const phase = callView.channelId === id ? callView.phase : "idle";
              const participants = snapshot?.rooms.find((room) => room.channel_id === id)?.participants ?? [];
              return (
                <li key={id}>
                  <div className="channel-row">
                    <button
                      type="button" className="channel-item" aria-pressed={phase !== "idle"}
                      aria-label={phase === "idle" ? `Войти в голосовой канал ${name}` : `Выйти из канала ${name}`}
                      disabled={disabled || callView.phase === "leaving" || (phase === "idle" && callView.phase !== "idle")}
                      onClick={() => { void (phase === "idle" ? call.join(id) : call.leave()); }}
                    >
                      <Volume2 size={16} aria-hidden="true" />
                      <span className="channel-name">{name}</span>
                      {participants.length > 0 && <span className="channel-count" aria-hidden="true">{participants.length}</span>}
                    </button>
                    {onEdit && (
                      <button
                        type="button" className="channel-manage" aria-label={`Настроить канал ${name}`}
                        title="Настроить канал" disabled={disabled} onClick={() => onEdit(channel)}
                      >
                        <Settings size={13} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                  {callView.channelId === id && callView.error && (
                    <p className="error voice-error" role="alert">{callView.error}</p>
                  )}
                  {participants.length > 0 && (
                    <ul className="voice-participants" aria-label={`Участники канала ${name}`}>
                      {participants.map((entry) => {
                        const participant = members?.get(entry.id) ?? entry;
                        return (
                          <li key={participant.id}>
                            <ServerAvatar user={participant} /><span title={participant.display_name}>{participant.display_name}</span>
                          </li>
                        );
                      })}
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

export function VoiceCallStatus({ voice, channels, disabled, shortcut }: {
  voice: VoiceRooms;
  channels: Channel[];
  disabled: boolean;
  shortcut: string | null;
}) {
  const { call, callView } = voice;
  const { phase, ice, audio, playbackBlocked, noiseSuppression, noiseSuppressionStorageError } = callView;
  const name = channels.find(({ id }) => id === callView.channelId)?.name;
  return (
    <section className="voice-call" aria-label="Голос">
      {phase !== "idle" && (
        <>
          <div className="voice-call-heading">
            <span className="presence-dot" data-active={phase === "connected"} aria-hidden="true" />
            <strong className="truncate" title={name}>{name}</strong>
            <Button
              variant="ghost" className="voice-leave" aria-label="Выйти из голосового"
              disabled={disabled || phase === "leaving"} onClick={call.leave}
            >Выйти</Button>
          </div>
          <p className="voice-status" role="status">{{
            joining: "Подключаем голос…", connected: "В голосовом канале",
            reconnecting: "Переподключаем голос…", leaving: "Выходим…",
          }[phase]}</p>
        </>
      )}
      {phase === "connected" && ice && (
        <p className="voice-status" title="Выбранная пара ICE">ICE · {ice}</p>
      )}
      {phase === "connected" && playbackBlocked && (
        <Button variant="ghost" className="voice-play" onClick={call.play}>Разрешить звук</Button>
      )}
      <details className="voice-devices">
        <summary>Настройки голоса</summary>
        <AudioControls
          audio={audio} call={call} shortcut={shortcut} noiseSuppression={noiseSuppression}
          storageError={noiseSuppressionStorageError}
          disabled={disabled || (phase !== "idle" && phase !== "connected")}
        />
      </details>
    </section>
  );
}

export function VoiceQuickControls({ voice }: { voice: VoiceRooms }) {
  const { call, callView: { audio } } = voice;
  const microphone = audio?.muted ? "Включить микрофон" : "Выключить микрофон";
  const playback = audio?.deafened ? "Включить входящий звук" : "Отключить входящий звук";
  return (
    <>
      <Button
        variant="ghost" className="profile-action" aria-label={microphone} title={microphone}
        disabled={!audio} aria-pressed={audio?.muted} onClick={call.toggleMute}
      >
        {audio?.muted ? <MicOff size={15} aria-hidden="true" /> : <Mic size={15} aria-hidden="true" />}
      </Button>
      <Button
        variant="ghost" className="profile-action" aria-label={playback} title={playback}
        disabled={!audio} aria-pressed={audio?.deafened} onClick={call.toggleDeafen}
      >
        {audio?.deafened ? <HeadphoneOff size={15} aria-hidden="true" /> : <Headphones size={15} aria-hidden="true" />}
      </Button>
    </>
  );
}
