import {
  HeadphoneOff, Headphones, LayoutGrid, Maximize2, Mic, MicOff, Minimize2,
  PhoneOff, ScreenShare, ScreenShareOff, Signal, Volume2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { LocalVideoTrack, RemoteVideoTrack } from "livekit-client";
import { Button } from "../../components/ui/button";
import type { Channel, MemberSummary, User, VoiceParticipant, VoiceSnapshot } from "../../generated/protocol";
import type { OpenProfile } from "../profile-dialog";
import { ServerAvatar } from "../server-avatar";
import type { RoomParticipantState, ScreenShareStream } from "./call";
import { ParticipantVolumeMenu, pingQuality } from "./channels";
import type { VoiceRooms, VolumeMenuAnchor } from "./channels";

const participantOrder = new Intl.Collator("ru", { sensitivity: "accent" });

export type CallParticipantCard = {
  user: User;
  isLocal: boolean;
  microphoneMuted: boolean;
  deafened: boolean;
  speaking: boolean;
  screenSharing: boolean;
};

export function buildCallParticipants({
  channelId,
  self,
  members,
  snapshot,
  roomParticipants,
  speakingUserIds,
  screenSharingUserIds,
  localMuted,
  localDeafened,
  localScreenSharing,
}: {
  channelId: string;
  self: MemberSummary;
  members?: ReadonlyMap<string, MemberSummary>;
  snapshot?: VoiceSnapshot;
  roomParticipants: readonly RoomParticipantState[];
  speakingUserIds: ReadonlySet<string>;
  screenSharingUserIds: ReadonlySet<string>;
  localMuted: boolean;
  localDeafened: boolean;
  localScreenSharing: boolean;
}): CallParticipantCard[] {
  const snapshotParticipants = snapshot?.rooms.find((room) => room.channel_id === channelId)?.participants ?? [];
  const snapshotById = new Map<string, VoiceParticipant>(
    snapshotParticipants.map((entry) => [entry.id, entry]),
  );
  const liveById = new Map<string, RoomParticipantState>(
    roomParticipants.map((entry) => [entry.userId, entry]),
  );

  const ids = new Set<string>([self.id]);
  for (const entry of snapshotParticipants) ids.add(entry.id);
  for (const entry of roomParticipants) ids.add(entry.userId);

  const cards: CallParticipantCard[] = [];
  for (const id of ids) {
    const isLocal = id === self.id;
    const live = liveById.get(id);
    const snap = snapshotById.get(id);
    const member = members?.get(id);
    const user: User = member
      ?? (isLocal ? self : undefined)
      ?? snap
      ?? { id, display_name: live?.name || "Участник" };
    const microphoneMuted = isLocal
      ? localMuted
      : (live?.microphoneMuted ?? snap?.microphone_muted ?? false);
    const deafened = isLocal
      ? localDeafened
      : (live?.deafened ?? snap?.deafened ?? false);
    const speaking = !microphoneMuted && speakingUserIds.has(id);
    const screenSharing = isLocal
      ? (localScreenSharing || screenSharingUserIds.has(id))
      : (live?.screenSharing ?? (screenSharingUserIds.has(id) || Boolean(snap?.screen_sharing)));

    cards.push({
      user,
      isLocal,
      microphoneMuted,
      deafened,
      speaking,
      screenSharing,
    });
  }

  cards.sort((left, right) => {
    if (left.isLocal !== right.isLocal) return left.isLocal ? -1 : 1;
    const nameDiff = participantOrder.compare(left.user.display_name, right.user.display_name);
    if (nameDiff !== 0) return nameDiff;
    return left.user.id.localeCompare(right.user.id);
  });

  return cards;
}

function ScreenShareVideo({
  track,
  label,
  className = "voice-stream-video",
}: {
  track: LocalVideoTrack | RemoteVideoTrack;
  label: string;
  className?: string;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const element = videoRef.current;
    if (!element) return;
    track.attach(element);
    element.muted = true;
    element.playsInline = true;
    void element.play().catch(() => undefined);
    return () => {
      track.detach(element);
      element.srcObject = null;
    };
  }, [track]);

  return <video ref={videoRef} className={className} autoPlay playsInline muted aria-label={label} />;
}

function StreamGridCard({
  stream,
  streamer,
  onFocus,
}: {
  stream: ScreenShareStream;
  streamer: User;
  onFocus: () => void;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const label = stream.isLocal
    ? "Ваша демонстрация экрана"
    : `Демонстрация экрана: ${streamer.display_name}`;

  function openFullscreen() {
    const element = cardRef.current;
    if (!element) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    } else if (typeof element.requestFullscreen === "function") {
      void element.requestFullscreen().catch(() => undefined);
    }
  }

  return (
    <div ref={cardRef} className="voice-stream-card">
      <button
        type="button"
        className="voice-stream-surface"
        aria-label={`${label}. Нажмите, чтобы развернуть`}
        onClick={onFocus}
      >
        <ScreenShareVideo track={stream.track} label={label} />
        <span className="voice-stream-hover-hint" aria-hidden="true">
          Нажмите, чтобы развернуть
        </span>
      </button>
      <div className="voice-stream-footer">
        <div className="voice-stream-meta">
          <ServerAvatar user={streamer} />
          <span className="voice-stream-author truncate" title={streamer.display_name}>
            {stream.isLocal ? `${streamer.display_name} (Вы)` : streamer.display_name}
          </span>
          <span className="voice-live-badge">LIVE</span>
          {stream.hasAudio && (
            <span className="voice-stream-audio" title="Передаётся звук экрана" aria-label="Со звуком">
              <Volume2 size={13} aria-hidden="true" />
            </span>
          )}
        </div>
        <button
          type="button"
          className="voice-stream-action"
          aria-label="Открыть стрим на весь экран"
          title="На весь экран"
          onClick={openFullscreen}
        >
          <Maximize2 size={14} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

export function VoiceCallScreen({
  channel,
  voice,
  members,
  self,
  disabled,
  toolbar,
  openProfile,
  closeProfile,
  profileAnchor,
}: {
  channel: Channel;
  voice: VoiceRooms;
  members?: ReadonlyMap<string, MemberSummary>;
  self: MemberSummary;
  disabled: boolean;
  toolbar: ReactNode;
  openProfile: OpenProfile;
  closeProfile: () => void;
  profileAnchor?: HTMLButtonElement;
}) {
  const { call, callView, snapshot } = voice;
  const {
    phase,
    pingMs,
    muted,
    deafened,
    playbackBlocked,
    speakingUserIds,
    roomParticipants,
    screenSharing,
    screenShareBusy,
    screenShareError,
    screenSharingUserIds,
    screenShares,
  } = callView;

  const [focusedStreamId, setFocusedStreamId] = useState<string | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [volumeMenu, setVolumeMenu] = useState<VolumeMenuAnchor | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const closeVolume = useCallback(() => setVolumeMenu(null), []);

  const focusedStream = focusedStreamId
    ? screenShares.find((stream) => stream.id === focusedStreamId)
    : undefined;
  if (focusedStreamId && !focusedStream) {
    setFocusedStreamId(null);
  }

  useEffect(() => {
    function syncFullscreen() {
      const active = document.fullscreenElement;
      const stage = stageRef.current;
      setIsFullscreen(Boolean(active && stage && (active === stage || stage.contains(active))));
    }
    document.addEventListener("fullscreenchange", syncFullscreen);
    return () => document.removeEventListener("fullscreenchange", syncFullscreen);
  }, []);

  useEffect(() => {
    if (!focusedStream && document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    }
  }, [focusedStream]);

  const participants = useMemo(
    () => buildCallParticipants({
      channelId: channel.id,
      self,
      members,
      snapshot,
      roomParticipants,
      speakingUserIds,
      screenSharingUserIds,
      localMuted: muted,
      localDeafened: deafened,
      localScreenSharing: screenSharing,
    }),
    [
      channel.id, self, members, snapshot, roomParticipants, speakingUserIds,
      screenSharingUserIds, muted, deafened, screenSharing,
    ],
  );

  const activeVolumeParticipant = volumeMenu
    ? participants.find((entry) => entry.user.id === volumeMenu.userId)
    : undefined;
  if (volumeMenu && !activeVolumeParticipant) {
    setVolumeMenu(null);
  }

  const resolveUser = useCallback((userId: string, fallbackName?: string): User => {
    const member = members?.get(userId);
    if (member) return member;
    if (userId === self.id) return self;
    const fromParticipants = participants.find((entry) => entry.user.id === userId)?.user;
    if (fromParticipants) return fromParticipants;
    return { id: userId, display_name: fallbackName || "Участник" };
  }, [members, participants, self]);

  const connected = phase === "connected";
  const quality = pingQuality(connected, pingMs);
  const statusText = phase === "joining"
    ? "Подключение…"
    : phase === "reconnecting"
      ? "Переподключение…"
      : phase === "leaving"
        ? "Отключение…"
        : pingMs !== undefined
          ? `${pingMs} мс`
          : "Подключено";

  function toggleStageFullscreen() {
    const stage = stageRef.current;
    if (!stage) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    } else if (typeof stage.requestFullscreen === "function") {
      void stage.requestFullscreen().catch(() => undefined);
    }
  }

  function exitStage() {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    }
    setFocusedStreamId(null);
  }

  function renderParticipantTile(entry: CallParticipantCard, compact: boolean) {
    const buttonId = `voice-call-tile-${channel.id}-${entry.user.id}`;
    const userStream = entry.screenSharing
      ? screenShares.find((stream) => stream.userId === entry.user.id)
      : undefined;

    return (
      <div
        key={entry.user.id}
        className={compact ? "voice-tile is-compact" : "voice-tile"}
        data-speaking={entry.speaking ? "true" : undefined}
        data-local={entry.isLocal ? "true" : undefined}
      >
        <button
          id={buttonId}
          type="button"
          className="voice-tile-trigger"
          aria-haspopup="dialog"
          aria-expanded={profileAnchor?.id === buttonId}
          aria-label={`Профиль участника ${entry.user.display_name}`}
          onClick={(event) => {
            closeVolume();
            openProfile(entry.user.id, event.currentTarget);
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            if (entry.isLocal) return;
            const trigger = event.currentTarget;
            const bounds = trigger.getBoundingClientRect();
            closeProfile();
            setVolumeMenu({
              userId: entry.user.id,
              channelId: channel.id,
              trigger,
              x: event.button === 2 ? event.clientX : bounds.right,
              y: event.button === 2 ? event.clientY : bounds.bottom,
            });
          }}
        >
          <div className="voice-tile-avatar-wrap">
            <ServerAvatar user={entry.user} />
          </div>
          <div className="voice-tile-footer">
            <span className="voice-tile-name truncate" title={entry.user.display_name}>
              {entry.user.display_name}
              {entry.isLocal && <span className="voice-tile-self">Вы</span>}
            </span>
            {(entry.microphoneMuted || entry.deafened) && (
              <span className="voice-tile-audio">
                {entry.microphoneMuted && (
                  <span role="img" aria-label="Микрофон выключен" title="Микрофон выключен">
                    <MicOff size={14} aria-hidden="true" />
                  </span>
                )}
                {entry.deafened && (
                  <span role="img" aria-label="Наушники отключены" title="Наушники отключены">
                    <HeadphoneOff size={14} aria-hidden="true" />
                  </span>
                )}
              </span>
            )}
          </div>
        </button>
        {entry.screenSharing && (
          <button
            type="button"
            className="voice-tile-live-pill"
            disabled={!userStream}
            aria-label={userStream ? `Смотреть стрим ${entry.user.display_name}` : "Идёт демонстрация экрана"}
            title={userStream ? "Смотреть демонстрацию экрана" : "Идёт демонстрация экрана"}
            onClick={() => {
              if (userStream) setFocusedStreamId(userStream.id);
            }}
          >
            LIVE
          </button>
        )}
      </div>
    );
  }

  const otherStreams = focusedStream
    ? screenShares.filter((stream) => stream.id !== focusedStream.id)
    : [];

  return (
    <section className="chat-panel voice-call-screen" aria-label={`Голосовой канал ${channel.name}`}>
      <header className="chat-header voice-call-header">
        <div className="voice-call-header-title">
          <h1>
            <span className="channel-type" aria-hidden="true">
              <Volume2 size={18} />
            </span>
            <span className="truncate">{channel.name}</span>
          </h1>
          <span
            className="voice-header-status"
            data-quality={quality}
            data-connected={connected ? "true" : undefined}
            role="status"
          >
            <Signal size={13} aria-hidden="true" />
            <span>{statusText}</span>
          </span>
        </div>
        <div className="chat-header-actions">{toolbar}</div>
      </header>

      <div className="chat-panel-body voice-call-body">
        {(playbackBlocked || screenShareError) && (
          <div className="voice-call-banners">
            {connected && playbackBlocked && (
              <div className="notice voice-call-banner" role="status">
                <span>Воспроизведение звука заблокировано браузером.</span>
                <Button variant="ghost" className="voice-banner-action" onClick={call.play}>
                  Разрешить звук
                </Button>
              </div>
            )}
            {screenShareError && (
              <p className="error voice-call-banner" role="alert">{screenShareError}</p>
            )}
          </div>
        )}

        <div className="voice-call-stage-area">
          {focusedStream ? (
            <div className="voice-stage-layout">
              <div
                ref={stageRef}
                className="voice-stage"
                data-fullscreen={isFullscreen ? "true" : undefined}
              >
                <ScreenShareVideo
                  track={focusedStream.track}
                  label={focusedStream.isLocal
                    ? "Ваша демонстрация экрана"
                    : `Демонстрация экрана: ${resolveUser(focusedStream.userId, focusedStream.name).display_name}`}
                  className="voice-stage-video"
                />
                <div className="voice-stage-bar voice-stage-bar-top">
                  <div className="voice-stream-meta">
                    <ServerAvatar user={resolveUser(focusedStream.userId, focusedStream.name)} />
                    <span className="voice-stream-author truncate">
                      {focusedStream.isLocal
                        ? "Вы демонстрируете экран"
                        : resolveUser(focusedStream.userId, focusedStream.name).display_name}
                    </span>
                    <span className="voice-live-badge">LIVE</span>
                    {focusedStream.hasAudio && (
                      <span className="voice-stream-audio" title="Передаётся звук экрана" aria-label="Со звуком">
                        <Volume2 size={13} aria-hidden="true" />
                      </span>
                    )}
                  </div>
                  <div className="voice-stage-actions">
                    {focusedStream.isLocal && (
                      <Button
                        variant="ghost"
                        className="voice-stage-stop"
                        disabled={disabled || screenShareBusy}
                        onClick={() => { void call.setScreenShareEnabled(false); }}
                      >
                        <ScreenShareOff size={14} aria-hidden="true" />
                        <span>Остановить</span>
                      </Button>
                    )}
                    <button
                      type="button"
                      className="voice-stage-icon-btn"
                      aria-label="Свернуть в сетку участников"
                      title="Свернуть в сетку"
                      onClick={exitStage}
                    >
                      <LayoutGrid size={16} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="voice-stage-icon-btn"
                      aria-label={isFullscreen ? "Выйти из полноэкранного режима" : "Открыть на весь экран"}
                      title={isFullscreen ? "Выйти из полноэкранного режима" : "На весь экран"}
                      onClick={toggleStageFullscreen}
                    >
                      {isFullscreen
                        ? <Minimize2 size={16} aria-hidden="true" />
                        : <Maximize2 size={16} aria-hidden="true" />}
                    </button>
                  </div>
                </div>
              </div>

              <div className="voice-stage-strip" aria-label="Участники и другие трансляции">
                {otherStreams.map((stream) => {
                  const streamer = resolveUser(stream.userId, stream.name);
                  return (
                    <button
                      key={stream.id}
                      type="button"
                      className="voice-stage-mini-stream"
                      aria-label={`Переключиться на стрим ${streamer.display_name}`}
                      onClick={() => setFocusedStreamId(stream.id)}
                    >
                      <ScreenShareVideo track={stream.track} label={`Стрим ${streamer.display_name}`} />
                      <span className="voice-stage-mini-label">
                        <span className="voice-live-badge">LIVE</span>
                        <span className="truncate">{streamer.display_name}</span>
                      </span>
                    </button>
                  );
                })}
                {participants.map((entry) => renderParticipantTile(entry, true))}
              </div>
            </div>
          ) : (
            <div className="voice-grid-scroll">
              {screenShares.length > 0 && (
                <div
                  className="voice-streams-grid"
                  data-count={screenShares.length === 1 ? "1" : "many"}
                  aria-label="Активные демонстрации экрана"
                >
                  {screenShares.map((stream) => (
                    <StreamGridCard
                      key={stream.id}
                      stream={stream}
                      streamer={resolveUser(stream.userId, stream.name)}
                      onFocus={() => setFocusedStreamId(stream.id)}
                    />
                  ))}
                </div>
              )}
              <div
                className="voice-participant-grid"
                data-count={participants.length <= 4 ? String(participants.length) : "many"}
                data-has-streams={screenShares.length > 0 ? "true" : undefined}
                aria-label="Участники звонка"
              >
                {participants.map((entry) => renderParticipantTile(entry, false))}
              </div>
            </div>
          )}
        </div>

        <footer className="voice-call-dock">
          <div className="voice-call-controls-bar" role="toolbar" aria-label="Управление звонком">
            <button
              type="button"
              className="voice-dock-button"
              data-active={muted ? "true" : undefined}
              aria-pressed={muted}
              aria-label={muted ? "Включить микрофон" : "Выключить микрофон"}
              title={muted ? "Включить микрофон" : "Выключить микрофон"}
              onClick={() => { void call.toggleMute(); }}
            >
              {muted ? <MicOff size={20} aria-hidden="true" /> : <Mic size={20} aria-hidden="true" />}
            </button>
            <button
              type="button"
              className="voice-dock-button"
              data-active={deafened ? "true" : undefined}
              aria-pressed={deafened}
              aria-label={deafened ? "Включить входящий звук" : "Отключить входящий звук"}
              title={deafened ? "Включить входящий звук" : "Отключить входящий звук"}
              onClick={() => { void call.toggleDeafen(); }}
            >
              {deafened ? <HeadphoneOff size={20} aria-hidden="true" /> : <Headphones size={20} aria-hidden="true" />}
            </button>
            <button
              type="button"
              className="voice-dock-button"
              data-accent={screenSharing ? "true" : undefined}
              aria-pressed={screenSharing}
              aria-label={screenSharing ? "Остановить демонстрацию экрана" : "Демонстрация экрана"}
              title={screenSharing ? "Остановить демонстрацию экрана" : "Демонстрация экрана"}
              disabled={disabled || !connected || screenShareBusy}
              onClick={() => { void call.toggleScreenShare(); }}
            >
              {screenSharing
                ? <ScreenShareOff size={20} aria-hidden="true" />
                : <ScreenShare size={20} aria-hidden="true" />}
            </button>
            <span className="voice-dock-divider" aria-hidden="true" />
            <button
              type="button"
              className="voice-dock-button is-disconnect"
              aria-label="Отключиться от звонка"
              title="Отключиться от звонка"
              disabled={disabled || phase === "leaving"}
              onClick={() => { void call.leave(); }}
            >
              <PhoneOff size={20} aria-hidden="true" />
            </button>
          </div>
        </footer>
      </div>

      {volumeMenu && activeVolumeParticipant && (
        <ParticipantVolumeMenu
          voice={voice}
          anchor={volumeMenu}
          participant={activeVolumeParticipant.user}
          close={closeVolume}
        />
      )}
    </section>
  );
}
