import {
  EyeOff, Gamepad2, HeadphoneOff, Headphones, LayoutGrid, Maximize2, Mic, MicOff, Minimize2,
  PhoneOff, ScreenShare, ScreenShareOff, Volume2, VolumeX,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { RemoteVideoTrack, TrackEvent } from "livekit-client";
import type { LocalVideoTrack } from "livekit-client";
import { Button } from "../../components/ui/button";
import type {
  ActivityAction, ActivitySummary, Channel, MemberSummary, User, VoiceParticipant, VoiceSnapshot,
} from "../../generated/protocol";
import { ActivityGridCard, ActivityMiniCard } from "../activities/activity-grid-card";
import { ActivityStage } from "../activities/activity-stage";
import type { ActivityComponentProps, ActivityStateSnapshot } from "../activities/types";
import type { OpenProfile } from "../profile-dialog";
import { ServerAvatar } from "../server-avatar";
import type { SoundPlayer } from "../sound-effects";
import type { RoomParticipantState, ScreenShareStream } from "./call";
import { canAdjustParticipantVolume, ParticipantVolumeMenu } from "./channels";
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

  const hasLiveRoom = roomParticipants.length > 0;
  const ids = new Set<string>([self.id]);
  if (!hasLiveRoom) {
    for (const entry of snapshotParticipants) ids.add(entry.id);
  }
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
      : hasLiveRoom
        ? (live?.screenSharing ?? screenSharingUserIds.has(id))
        : (screenSharingUserIds.has(id) || Boolean(snap?.screen_sharing));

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

type AttachableVideoTrack = {
  mediaStreamTrack?: MediaStreamTrack;
  isAdaptiveStream?: boolean;
  attach?: (element: HTMLVideoElement) => HTMLMediaElement;
  detach?: (element: HTMLVideoElement) => HTMLMediaElement;
  on?: (event: TrackEvent.Ended, listener: () => void) => unknown;
  off?: (event: TrackEvent.Ended, listener: () => void) => unknown;
};

type ActiveVideoBinding = {
  element: HTMLVideoElement;
  detach: () => void;
};

const activeTrackBindings = new WeakMap<object, ActiveVideoBinding>();

function clearVideoElement(element: HTMLVideoElement): void {
  try { element.pause?.(); } catch { /* ignore */ }
  element.srcObject = null;
}

export function attachSingleScreenTrack(
  track: AttachableVideoTrack,
  element: HTMLVideoElement,
  isLocal: boolean,
): () => void {
  const mediaTrack = track.mediaStreamTrack;
  const bindingKey: object = mediaTrack ?? track;
  const previous = activeTrackBindings.get(bindingKey);
  if (previous && previous.element !== element) {
    previous.detach();
  }

  let released = false;
  let usedDirectLocal = false;

  const detach = () => {
    if (released) return;
    released = true;
    if (activeTrackBindings.get(bindingKey)?.element === element) {
      activeTrackBindings.delete(bindingKey);
    }
    if (mediaTrack && typeof mediaTrack.removeEventListener === "function") {
      mediaTrack.removeEventListener("ended", handleEnded);
    }
    if (typeof track.off === "function") {
      track.off(TrackEvent.Ended, handleEnded);
    }
    if (!usedDirectLocal) {
      try { track.detach?.(element); } catch { /* ignore */ }
    }
    clearVideoElement(element);
  };

  const handleEnded = () => {
    detach();
  };

  if (mediaTrack?.readyState === "ended") {
    clearVideoElement(element);
    return () => { clearVideoElement(element); };
  }

  activeTrackBindings.set(bindingKey, { element, detach });

  element.muted = true;
  element.playsInline = true;

  const isRemoteVideo = (typeof RemoteVideoTrack === "function" && track instanceof RemoteVideoTrack)
    || Boolean(track.isAdaptiveStream);
  if (isLocal && !isRemoteVideo && mediaTrack && typeof MediaStream !== "undefined") {
    try {
      element.srcObject = new MediaStream([mediaTrack]);
      usedDirectLocal = true;
      void element.play?.()?.catch?.(() => undefined);
    } catch {
      usedDirectLocal = false;
    }
  }
  if (!usedDirectLocal) {
    if (typeof track.attach === "function") {
      track.attach(element);
    } else if (mediaTrack && typeof MediaStream !== "undefined") {
      element.srcObject = new MediaStream([mediaTrack]);
      usedDirectLocal = true;
    }
    element.muted = true;
    element.playsInline = true;
    void element.play?.()?.catch?.(() => undefined);
  }

  if (mediaTrack && typeof mediaTrack.addEventListener === "function") {
    mediaTrack.addEventListener("ended", handleEnded, { once: true });
  }
  if (typeof track.on === "function") {
    track.on(TrackEvent.Ended, handleEnded);
  }

  return detach;
}

function exitFullscreenIfOwned(container: HTMLElement | null): void {
  const active = document.fullscreenElement;
  if (!active || !container) return;
  if (active === container || container.contains(active)) {
    void document.exitFullscreen().catch(() => undefined);
  }
}

function ScreenShareVideo({
  track,
  isLocal,
  label,
  className = "voice-stream-video",
}: {
  track: LocalVideoTrack | RemoteVideoTrack;
  isLocal: boolean;
  label: string;
  className?: string;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const mediaTrack = track.mediaStreamTrack;

  useEffect(() => {
    const element = videoRef.current;
    if (!element) return;
    return attachSingleScreenTrack(track, element, isLocal);
  }, [track, mediaTrack, isLocal]);

  return <video ref={videoRef} className={className} autoPlay playsInline muted aria-label={label} />;
}

function StreamControls({ stream, call, disabled, onStop }: {
  stream: ScreenShareStream;
  call: VoiceRooms["call"];
  disabled: boolean;
  onStop: () => void;
}) {
  const dragStartVolumeRef = useRef<number | null>(null);
  useEffect(() => {
    dragStartVolumeRef.current = null;
  }, [stream.id]);
  if (!stream.viewing) return null;
  const stopLabel = stream.isNativePreview ? "Скрыть предпросмотр" : "Отключиться от просмотра";
  const { volume, muted } = stream.audio;
  const isMuted = muted || volume === 0;
  const muteLabel = isMuted ? "Включить звук стрима" : "Выключить звук стрима";
  return (
    <>
      {!stream.isLocal && stream.hasAudio && (
        <div className="voice-stream-volume" role="group" aria-label="Звук стрима">
          <button type="button" className="voice-stream-action" aria-label={muteLabel} title={muteLabel}
            disabled={disabled} onClick={() => call.setStreamMuted(stream.id, !isMuted)}>
            {isMuted ? <VolumeX size={14} aria-hidden="true" /> : <Volume2 size={14} aria-hidden="true" />}
          </button>
          <input type="range" min={0} max={call.participantVolumeMax} value={volume} disabled={disabled}
            aria-label="Громкость стрима" aria-valuetext={`${volume}%`} title={`${volume}%`}
            onPointerDown={() => {
              dragStartVolumeRef.current = volume > 0 ? volume : null;
            }}
            onPointerUp={() => { dragStartVolumeRef.current = null; }}
            onPointerCancel={() => { dragStartVolumeRef.current = null; }}
            onBlur={() => { dragStartVolumeRef.current = null; }}
            onChange={(event) => {
              const next = event.currentTarget.valueAsNumber;
              if (next === 0) {
                const restore = dragStartVolumeRef.current ?? (volume > 0 ? volume : undefined);
                call.setStreamVolume(stream.id, 0, restore);
              } else {
                call.setStreamVolume(stream.id, next);
              }
            }} />
        </div>
      )}
      {(!stream.isLocal || stream.isNativePreview) && (
        <button type="button" className="voice-stream-action" aria-label={stopLabel} title={stopLabel}
          disabled={disabled} onClick={onStop}>
          <EyeOff size={15} aria-hidden="true" />
        </button>
      )}
    </>
  );
}

function StreamGridCard({
  stream,
  streamer,
  call,
  disabled,
  onOpen,
}: {
  stream: ScreenShareStream;
  streamer: User;
  call: VoiceRooms["call"];
  disabled: boolean;
  onOpen: () => void;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const [isCardFullscreen, setIsCardFullscreen] = useState(false);
  const label = stream.isLocal
    ? "Ваша демонстрация экрана"
    : `Демонстрация экрана: ${streamer.display_name}`;
  const openLabel = stream.isNativePreview ? "Показать предпросмотр" : "Смотреть стрим";

  useEffect(() => {
    const card = cardRef.current;
    function syncFullscreen() {
      const active = document.fullscreenElement;
      setIsCardFullscreen(Boolean(active && card && (active === card || card.contains(active))));
    }
    document.addEventListener("fullscreenchange", syncFullscreen);
    return () => {
      document.removeEventListener("fullscreenchange", syncFullscreen);
      exitFullscreenIfOwned(card);
    };
  }, []);

  function toggleFullscreen() {
    const element = cardRef.current;
    if (!element) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    } else if (typeof element.requestFullscreen === "function") {
      void element.requestFullscreen().catch(() => undefined);
    }
  }

  return (
    <div ref={cardRef} className="voice-stream-card" data-fullscreen={isCardFullscreen ? "true" : undefined}>
      <button
        type="button"
        className="voice-stream-surface"
        aria-label={stream.viewing ? (isCardFullscreen ? label : `${label}. Нажмите, чтобы развернуть`) : openLabel}
        disabled={disabled}
        onClick={() => {
          if (!isCardFullscreen) onOpen();
        }}
      >
        {stream.track ? (
          <ScreenShareVideo track={stream.track} isLocal={stream.isLocal && !stream.isNativePreview} label={label} />
        ) : (
          <span className="voice-stream-placeholder">
            <ScreenShare size={22} aria-hidden="true" />
            {stream.viewing ? "Подключаем видео…" : openLabel}
          </span>
        )}
        {stream.track && !isCardFullscreen && (
          <span className="voice-stream-hover-hint" aria-hidden="true">
            Нажмите, чтобы развернуть
          </span>
        )}
      </button>
      <div className="voice-stream-footer">
        <div className="voice-stream-meta">
          <ServerAvatar user={streamer} />
          <span className="voice-stream-author truncate" title={streamer.display_name}>
            {stream.isLocal ? "Вы демонстрируете экран" : streamer.display_name}
          </span>
          <span className="voice-live-badge">LIVE</span>
          {stream.hasAudio && (!stream.viewing || stream.isLocal) && (
            <span className="voice-stream-audio" title="Передаётся звук экрана" aria-label="Со звуком">
              <Volume2 size={13} aria-hidden="true" />
            </span>
          )}
        </div>
        <div className="voice-stage-actions">
          <StreamControls stream={stream} call={call} disabled={disabled} onStop={() => {
            exitFullscreenIfOwned(cardRef.current);
            call.setStreamViewing(stream.id, false);
          }} />
          {!stream.isLocal && (stream.track || isCardFullscreen) && (
            <button
              type="button"
              className="voice-stream-action"
              aria-label={isCardFullscreen ? "Выйти из полноэкранного режима" : "Открыть стрим на весь экран"}
              title={isCardFullscreen ? "Выйти из полноэкранного режима" : "На весь экран"}
              onClick={toggleFullscreen}
            >
              {isCardFullscreen
                ? <Minimize2 size={14} aria-hidden="true" />
                : <Maximize2 size={14} aria-hidden="true" />}
            </button>
          )}
        </div>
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
  focusedStreamId,
  setFocusedStreamId,
  activities = [],
  activityStates,
  focusedActivityId = null,
  setFocusedActivityId,
  busyActivityIds,
  activityError,
  onClearActivityError,
  onOpenActivity,
  onActionActivity,
  onJoinSeatActivity,
  onLeaveActivity,
  onCloseActivity,
  onOpenLauncher,
  sounds,
  isAdmin = false,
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
  focusedStreamId: string | null;
  setFocusedStreamId: (id: string | null) => void;
  activities?: readonly ActivitySummary[];
  activityStates?: ReadonlyMap<string, ActivityStateSnapshot>;
  focusedActivityId?: string | null;
  setFocusedActivityId?: (id: string | null) => void;
  busyActivityIds?: ReadonlySet<string>;
  activityError?: string;
  onClearActivityError?: () => void;
  onOpenActivity?: (activityId: string) => void;
  onActionActivity?: (activityId: string, action: ActivityAction, expectedRevision?: number) => Promise<boolean>;
  onJoinSeatActivity?: (activityId: string, slot?: string) => Promise<boolean>;
  onLeaveActivity?: (activityId: string) => Promise<void>;
  onCloseActivity?: (activityId: string) => Promise<void>;
  onOpenLauncher?: () => void;
  sounds?: SoundPlayer;
  isAdmin?: boolean;
  openProfile: OpenProfile;
  closeProfile: () => void;
  profileAnchor?: HTMLButtonElement;
}) {
  const { call, callView, snapshot } = voice;
  const {
    phase,
    muted,
    deafened,
    playbackBlocked,
    speakingUserIds,
    roomParticipants,
    screenSharing,
    screenShareBusy,
    screenShareError,
    screenShareNotice,
    screenSharingUserIds,
    screenShares,
  } = callView;

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [volumeMenu, setVolumeMenu] = useState<VolumeMenuAnchor | null>(null);
  const callScreenRef = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const closeVolume = useCallback(() => setVolumeMenu(null), []);

  const focusedActivity = focusedActivityId
    ? activities.find((item) => item.id === focusedActivityId)
    : undefined;
  const focusedStream = focusedActivity
    ? undefined
    : screenShares.find((stream) => stream.id === focusedStreamId && stream.viewing);

  const hadFocusedStreamRef = useRef(false);
  useEffect(() => {
    const hadFocused = hadFocusedStreamRef.current;
    hadFocusedStreamRef.current = Boolean(focusedStream);
    if (!focusedActivity && ((hadFocused && !focusedStream) || focusedStream?.isLocal || screenShares.length === 0)) {
      exitFullscreenIfOwned(callScreenRef.current);
    }
  }, [focusedActivity, focusedStream, screenShares.length]);

  useEffect(() => {
    const container = callScreenRef.current;
    function syncFullscreen() {
      const active = document.fullscreenElement;
      const stage = stageRef.current;
      setIsFullscreen(Boolean(active && stage && (active === stage || stage.contains(active))));
    }
    document.addEventListener("fullscreenchange", syncFullscreen);
    return () => {
      document.removeEventListener("fullscreenchange", syncFullscreen);
      exitFullscreenIfOwned(container);
    };
  }, []);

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

  const activeVolumeParticipant = volumeMenu && canAdjustParticipantVolume({
    callPhase: phase,
    callChannelId: callView.channelId,
    targetChannelId: channel.id,
    participantId: volumeMenu.userId,
    selfId: self.id,
  })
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
    setFocusedActivityId?.(null);
  }

  function openStreamStage(stream: ScreenShareStream) {
    if (!stream.viewing) call.setStreamViewing(stream.id, true);
    setFocusedActivityId?.(null);
    setFocusedStreamId(stream.id);
  }

  function openActivityStage(activityId: string) {
    setFocusedStreamId(null);
    if (onOpenActivity) onOpenActivity(activityId);
    else setFocusedActivityId?.(activityId);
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
            if (!canAdjustParticipantVolume({
              callPhase: phase,
              callChannelId: callView.channelId,
              targetChannelId: channel.id,
              participantId: entry.user.id,
              selfId: self.id,
            })) return;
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
            <span className="voice-tile-name" title={entry.user.display_name}>
              <span className="voice-tile-name-text truncate">{entry.user.display_name}</span>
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
            disabled={disabled || !userStream}
            aria-label={userStream?.isNativePreview && !userStream.viewing
              ? "Показать предпросмотр"
              : userStream ? `Смотреть стрим ${entry.user.display_name}` : "Идёт демонстрация экрана"}
            title={userStream ? "Смотреть демонстрацию экрана" : "Идёт демонстрация экрана"}
            onClick={() => {
              if (userStream) openStreamStage(userStream);
            }}
          >
            LIVE
          </button>
        )}
      </div>
    );
  }

  const otherStreams = focusedActivity
    ? screenShares
    : focusedStream
      ? screenShares.filter((stream) => stream.id !== focusedStream.id)
      : [];
  const otherActivities = focusedActivity
    ? activities.filter((item) => item.id !== focusedActivity.id)
    : activities;
  const focusedActivitySnapshot = focusedActivity ? activityStates?.get(focusedActivity.id) : undefined;
  const focusedActivityProps: ActivityComponentProps | undefined = focusedActivity && focusedActivitySnapshot
    ? {
      state: focusedActivitySnapshot.state,
      receivedAtMs: focusedActivitySnapshot.receivedAtMs,
      selfId: self.id,
      isAdmin,
      members,
      speakingUserIds,
      deafened,
      busy: Boolean(busyActivityIds?.has(focusedActivity.id)),
      error: activityError,
      sounds,
      onAction: (action, expectedRevision) => (
        onActionActivity ? onActionActivity(focusedActivity.id, action, expectedRevision) : Promise.resolve(false)
      ),
      onJoinSeat: (slot) => (
        onJoinSeatActivity ? onJoinSeatActivity(focusedActivity.id, slot) : Promise.resolve(false)
      ),
      onLeave: async () => {
        exitStage();
        await onLeaveActivity?.(focusedActivity.id);
      },
      onClose: async () => {
        exitStage();
        await onCloseActivity?.(focusedActivity.id);
      },
      onClearError: () => onClearActivityError?.(),
    }
    : undefined;

  return (
    <section ref={callScreenRef} className="chat-panel voice-call-screen" aria-label={`Голосовой канал ${channel.name}`}>
      <header className="chat-header voice-call-header">
        <h1>
          <span className="channel-type" aria-hidden="true">
            <Volume2 size={18} />
          </span>
          <span className="truncate" title={channel.name}>{channel.name}</span>
        </h1>
        {toolbar && <div className="chat-header-actions">{toolbar}</div>}
      </header>

      <div className="chat-panel-body voice-call-body">
        {(playbackBlocked || screenShareError || screenShareNotice) && (
          <div className="voice-call-banners">
            {connected && playbackBlocked && (
              <div className="notice voice-call-banner" role="status">
                <span>Воспроизведение звука заблокировано браузером.</span>
                <Button variant="ghost" className="voice-banner-action" onClick={call.play}>
                  Разрешить звук
                </Button>
              </div>
            )}
            {screenShareNotice && (
              <p className="error voice-call-banner" role="alert">{screenShareNotice}</p>
            )}
            {screenShareError && (
              <p className="error voice-call-banner" role="alert">{screenShareError}</p>
            )}
          </div>
        )}

        <div className="voice-call-stage-area">
          {focusedActivity ? (
            <div className="voice-stage-layout">
              <div ref={stageRef} className="activity-stage-host" data-fullscreen={isFullscreen ? "true" : undefined}>
                <ActivityStage
                  summary={focusedActivity}
                  props={focusedActivityProps}
                  isFullscreen={isFullscreen}
                  onToggleFullscreen={toggleStageFullscreen}
                  onMinimize={exitStage}
                  onLeave={() => {
                    exitStage();
                    void onLeaveActivity?.(focusedActivity.id);
                  }}
                />
              </div>

              <div className="voice-stage-strip" aria-label="Участники, активности и трансляции">
                {otherActivities.map((item) => (
                  <ActivityMiniCard
                    key={item.id}
                    summary={item}
                    disabled={disabled}
                    onOpen={() => openActivityStage(item.id)}
                  />
                ))}
                {otherStreams.map((stream) => {
                  const streamer = resolveUser(stream.userId, stream.name);
                  return (
                    <button
                      key={stream.id}
                      type="button"
                      className="voice-stage-mini-stream"
                      aria-label={stream.isNativePreview && !stream.viewing
                        ? "Показать предпросмотр"
                        : `${stream.viewing ? "Переключиться на стрим" : "Смотреть стрим"} ${streamer.display_name}`}
                      disabled={disabled}
                      onClick={() => openStreamStage(stream)}
                    >
                      {stream.track ? (
                        <ScreenShareVideo track={stream.track} isLocal={stream.isLocal && !stream.isNativePreview}
                          label={`Стрим ${streamer.display_name}`} />
                      ) : (
                        <span className="voice-stream-placeholder"><ServerAvatar user={streamer} /></span>
                      )}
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
          ) : focusedStream ? (
            <div className="voice-stage-layout">
              <div
                ref={stageRef}
                className="voice-stage"
                data-fullscreen={isFullscreen ? "true" : undefined}
              >
                {focusedStream.track ? (
                  <ScreenShareVideo
                    key={focusedStream.id}
                    track={focusedStream.track}
                    isLocal={focusedStream.isLocal && !focusedStream.isNativePreview}
                    label={focusedStream.isLocal
                      ? "Ваша демонстрация экрана"
                      : `Демонстрация экрана: ${resolveUser(focusedStream.userId, focusedStream.name).display_name}`}
                    className="voice-stage-video"
                  />
                ) : <span className="voice-stream-placeholder">Подключаем видео…</span>}
                <div className="voice-stage-bar voice-stage-bar-top">
                  <div className="voice-stream-meta">
                    <ServerAvatar user={resolveUser(focusedStream.userId, focusedStream.name)} />
                    <span className="voice-stream-author truncate">
                      {focusedStream.isLocal
                        ? "Вы демонстрируете экран"
                        : resolveUser(focusedStream.userId, focusedStream.name).display_name}
                    </span>
                    <span className="voice-live-badge">LIVE</span>
                    {focusedStream.hasAudio && focusedStream.isLocal && (
                      <span className="voice-stream-audio" title="Передаётся звук экрана" aria-label="Со звуком">
                        <Volume2 size={13} aria-hidden="true" />
                      </span>
                    )}
                  </div>
                  <div className="voice-stage-actions">
                    <StreamControls key={focusedStream.id} stream={focusedStream} call={call} disabled={disabled}
                      onStop={() => {
                        call.setStreamViewing(focusedStream.id, false);
                        exitStage();
                      }} />
                    <button
                      type="button"
                      className="voice-stage-icon-btn"
                      aria-label="Свернуть в сетку участников"
                      title="Свернуть в сетку"
                      onClick={exitStage}
                    >
                      <LayoutGrid size={16} aria-hidden="true" />
                    </button>
                    {!focusedStream.isLocal && (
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
                    )}
                  </div>
                </div>
              </div>

              <div className="voice-stage-strip" aria-label="Участники и другие трансляции">
                {otherActivities.map((item) => (
                  <ActivityMiniCard
                    key={item.id}
                    summary={item}
                    disabled={disabled}
                    onOpen={() => openActivityStage(item.id)}
                  />
                ))}
                {otherStreams.map((stream) => {
                  const streamer = resolveUser(stream.userId, stream.name);
                  return (
                    <button
                      key={stream.id}
                      type="button"
                      className="voice-stage-mini-stream"
                      aria-label={stream.isNativePreview && !stream.viewing
                        ? "Показать предпросмотр"
                        : `${stream.viewing ? "Переключиться на стрим" : "Смотреть стрим"} ${streamer.display_name}`}
                      disabled={disabled}
                      onClick={() => openStreamStage(stream)}
                    >
                      {stream.track ? (
                        <ScreenShareVideo track={stream.track} isLocal={stream.isLocal && !stream.isNativePreview}
                          label={`Стрим ${streamer.display_name}`} />
                      ) : (
                        <span className="voice-stream-placeholder"><ServerAvatar user={streamer} /></span>
                      )}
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
              {activities.length > 0 && (
                <div
                  className="voice-activities-grid"
                  data-count={activities.length === 1 ? "1" : "many"}
                  aria-label="Активности в канале"
                >
                  {activities.map((item) => (
                    <ActivityGridCard
                      key={item.id}
                      summary={item}
                      members={members}
                      selfId={self.id}
                      disabled={disabled}
                      onOpen={() => openActivityStage(item.id)}
                    />
                  ))}
                </div>
              )}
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
                      call={call}
                      disabled={disabled}
                      onOpen={() => {
                        if (stream.viewing) openStreamStage(stream);
                        else call.setStreamViewing(stream.id, true);
                      }}
                    />
                  ))}
                </div>
              )}
              <div
                className="voice-participant-grid"
                data-count={participants.length <= 4 ? String(participants.length) : "many"}
                data-has-streams={screenShares.length > 0 || activities.length > 0 ? "true" : undefined}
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
              data-active={screenSharing ? "true" : undefined}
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
            <button
              type="button"
              className="voice-dock-button"
              data-accent={focusedActivity ? "true" : undefined}
              aria-label="Активности"
              title="Активности"
              disabled={disabled || !connected || !onOpenLauncher}
              onClick={onOpenLauncher}
            >
              <Gamepad2 size={20} aria-hidden="true" />
            </button>
            <span className="voice-dock-divider" aria-hidden="true" />
            <button
              type="button"
              className="voice-dock-button is-disconnect"
              aria-label="Отключиться"
              title="Отключиться"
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
