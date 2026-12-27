import {
  AudioLines, Check, ChevronDown, ChevronUp, Eye, Gamepad2, Headphones, HeadphoneOff, Mic, MicOff,
  PhoneOff, Plus, Rss, ScreenShare, ScreenShareOff, Settings, Volume2,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ChatConnection } from "../../api/realtime";
import { Button } from "../../components/ui/button";
import type {
  ActivitySummary, Channel, MemberSummary, ServerProfile, TrayVoice, User, VoiceScreenShare, VoiceSnapshot,
} from "../../generated/protocol";
import { onLeaveVoice, onToggleDeafen, onToggleMicrophone, setTrayVoice } from "../../native/desktop";
import { ACTIVITY_REGISTRY, activityPhaseText } from "../activities/registry";
import type { OpenProfile } from "../profile-dialog";
import { ServerAvatar } from "../server-avatar";
import { useSession } from "../session";
import type { SoundPlayer } from "../sound-effects";
import { VoiceCall } from "./call";
import { noiseSuppressionModes } from "./noise-suppression";
import type { NoiseSuppressionMode } from "./noise-suppression";
import { StreamHoverCard, StreamHoverController } from "./stream-hover-card";
import type { StreamHoverActionKind, StreamHoverTarget } from "./stream-hover-card";

const LEAVE_RECONCILIATION_MS = 5000;

export function useVoiceRooms(
  connection: ChatConnection,
  profile: ServerProfile,
  token: string,
  self: User,
  sounds?: SoundPlayer,
) {
  const expire = useSession((state) => state.expireSession);
  const [call] = useState(() => new VoiceCall(profile, token, expire, sounds, self.id));
  const callView = useSyncExternalStore(call.subscribe, call.getView);
  const network = useSyncExternalStore(connection.subscribeStatus, connection.getStatus);
  const [snapshot, setSnapshot] = useState<VoiceSnapshot>();
  const [pendingLeaves, setPendingLeaves] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    const pending = new Map<string, ReturnType<typeof setTimeout>>();
    const clearLeave = (channelId: string) => {
      clearTimeout(pending.get(channelId));
      pending.delete(channelId);
    };
    const stopCall = call.subscribe(() => {
      const { phase, channelId } = call.getView();
      if (!channelId) return;
      if (phase === "joining" && pending.has(channelId)) {
        clearLeave(channelId);
      } else if (phase === "leaving" && !pending.has(channelId) && !call.hasOtherSessionInRoom()) {
        pending.set(channelId, setTimeout(() => {
          clearLeave(channelId);
          setPendingLeaves(new Set(pending.keys()));
        }, LEAVE_RECONCILIATION_MS));
      } else {
        return;
      }
      setPendingLeaves(new Set(pending.keys()));
    });
    const stopConnection = connection.subscribe((update) => {
      if (update.type === "voice.snapshot") {
        call.observeVoiceSnapshot(update.snapshot);
        setSnapshot(update.snapshot);
        if (update.snapshot.stale || pending.size === 0) return;
        const remaining = pending.size;
        for (const channelId of pending.keys()) {
          const room = update.snapshot.rooms.find((entry) => entry.channel_id === channelId);
          if (!room?.participants.some((participant) => participant.id === self.id)) clearLeave(channelId);
        }
        if (pending.size !== remaining) setPendingLeaves(new Set(pending.keys()));
      }
      if (update.type === "ready") setSnapshot((previous) => previous && { ...previous, stale: true });
    });
    return () => {
      stopCall();
      stopConnection();
      for (const timer of pending.values()) clearTimeout(timer);
    };
  }, [call, connection, self.id]);
  useEffect(() => {
    let active = true;
    const listeners = [
      onToggleMicrophone(() => { if (active) void call.toggleMute(); }),
      onToggleDeafen(() => { if (active) void call.toggleDeafen(); }),
      onLeaveVoice(() => {
        const { phase } = call.getView();
        if (active && (phase === "connected" || phase === "reconnecting")) void call.leave();
      }),
    ];
    const unlisten: Array<() => void> = [];
    for (const listener of listeners) {
      void listener.then((remove) => {
        if (active) unlisten.push(remove);
        else remove();
      }).catch(() => undefined);
    }
    const onDevicesChanged = () => { if (active) void call.refreshDevices(); };
    navigator.mediaDevices?.addEventListener?.("devicechange", onDevicesChanged);
    void call.refreshDevices();
    return () => {
      active = false;
      for (const remove of unlisten) remove();
      navigator.mediaDevices?.removeEventListener?.("devicechange", onDevicesChanged);
      void setTrayVoice(null).catch(() => undefined);
      void call.dispose();
    };
  }, [call]);
  const { phase, muted, deafened } = callView;
  const inVoice = phase === "connected" || phase === "reconnecting";
  const trayVoice = trayVoiceState(callView, self.id);
  const trayActive = trayVoice !== null;
  const trayMuted = trayVoice?.muted ?? false;
  const trayDeafened = trayVoice?.deafened ?? false;
  const traySpeaking = trayVoice?.speaking ?? false;
  useEffect(() => {
    void setTrayVoice(
      trayActive ? { muted: trayMuted, deafened: trayDeafened, speaking: traySpeaking } : null,
    ).catch(() => undefined);
  }, [trayActive, trayMuted, trayDeafened, traySpeaking]);

  const localChannelId = phase === "joining" || inVoice ? callView.channelId : undefined;
  const { screenSharing } = callView;
  const visibleSnapshot = useMemo(() => {
    if (!localChannelId && pendingLeaves.size === 0) return snapshot;
    const rooms = (snapshot?.rooms ?? []).map((room) => pendingLeaves.has(room.channel_id)
      ? { ...room, participants: room.participants.filter((participant) => participant.id !== self.id) }
      : room);
    if (localChannelId) {
      const roomIndex = rooms.findIndex((room) => room.channel_id === localChannelId);
      const room = rooms[roomIndex];
      if (!room?.participants.some((participant) => participant.id === self.id)) {
        const participant = { ...self, microphone_muted: muted, deafened, screen_sharing: screenSharing };
        if (room) rooms[roomIndex] = { ...room, participants: [...room.participants, participant] };
        else rooms.push({ channel_id: localChannelId, participants: [participant] });
      }
    }
    return { observed_at: snapshot?.observed_at ?? null, stale: snapshot?.stale ?? true, rooms };
  }, [snapshot, pendingLeaves, self, localChannelId, muted, deafened, screenSharing]);
  return { call, callView, snapshot: visibleSnapshot, stale: !snapshot || snapshot.stale || network !== "ready" };
}

export type VoiceRooms = ReturnType<typeof useVoiceRooms>;

export function trayVoiceState(
  callView: Pick<VoiceRooms["callView"], "phase" | "muted" | "deafened" | "speakingUserIds">,
  selfId: string,
): TrayVoice | null {
  const { phase, muted, deafened, speakingUserIds } = callView;
  if (phase !== "connected" && phase !== "reconnecting") return null;
  return {
    muted,
    deafened,
    speaking: phase === "connected" && !muted && !deafened && speakingUserIds.has(selfId),
  };
}

export type VolumeMenuAnchor = { userId: string; channelId: string; trigger: HTMLButtonElement; x: number; y: number };

export function canAdjustParticipantVolume({
  callPhase,
  callChannelId,
  targetChannelId,
  participantId,
  selfId,
}: {
  callPhase: VoiceRooms["callView"]["phase"];
  callChannelId?: string;
  targetChannelId: string;
  participantId: string;
  selfId: string;
}): boolean {
  if (participantId === selfId) return false;
  if (callPhase !== "connected" && callPhase !== "reconnecting") return false;
  return callChannelId === targetChannelId;
}

export function VoiceChannels({
  channels, voice, profile, token, members, selfId, viewingCall, onOpenCallScreen,
  focusedStreamId, setFocusedStreamId, onJoinAndWatch, hoverSuppressed = false,
  activities = [], onOpenActivity, onJoinAndOpenActivity,
  openProfile, closeProfile, profileAnchor, disabled, onCreate, onEdit,
}: {
  channels: Channel[];
  voice: VoiceRooms;
  profile: ServerProfile;
  token: string;
  members?: ReadonlyMap<string, MemberSummary>;
  selfId: string;
  viewingCall: boolean;
  onOpenCallScreen: () => void;
  focusedStreamId: string | null;
  setFocusedStreamId: (id: string | null) => void;
  onJoinAndWatch: (channelId: string, userId: string) => void;
  hoverSuppressed?: boolean;
  activities?: readonly ActivitySummary[];
  onOpenActivity?: (activityId: string) => void;
  onJoinAndOpenActivity?: (channelId: string, activityId: string) => void;
  openProfile: OpenProfile;
  closeProfile: () => void;
  profileAnchor?: HTMLButtonElement;
  disabled: boolean;
  onCreate?: () => void;
  onEdit?: (channel: Channel) => void;
}) {
  const { call, callView, snapshot, stale } = voice;
  const [volumeMenu, setVolumeMenu] = useState<VolumeMenuAnchor | null>(null);
  const closeVolume = useCallback(() => setVolumeMenu(null), []);
  const [hoveredStream, setHoveredStream] = useState<StreamHoverTarget | null>(null);
  const [hoverController] = useState(() => new StreamHoverController<StreamHoverTarget>(setHoveredStream));
  const isSuppressed = hoverSuppressed || volumeMenu !== null;
  useEffect(() => {
    hoverController.setSuppressed(isSuppressed);
  }, [hoverController, isSuppressed]);
  useEffect(() => () => hoverController.dispose(), [hoverController]);
  useEffect(() => {
    if (!hoveredStream) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing) return;
      hoverController.closeImmediately();
    }
    function onScroll(event: Event) {
      if (!hoveredStream) return;
      if (
        !hoveredStream.anchor.isConnected
        || (event.target instanceof Element && event.target.closest(".channel-navigation"))
      ) {
        hoverController.closeImmediately();
      }
    }
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("scroll", onScroll, true);
    };
  }, [hoverController, hoveredStream]);
  const liveTargets = new Map<string, { screenSharing: boolean; screenShare?: VoiceScreenShare }>();
  const volumeMenuAllowed = Boolean(
    volumeMenu && canAdjustParticipantVolume({
      callPhase: callView.phase,
      callChannelId: callView.channelId,
      targetChannelId: volumeMenu.channelId,
      participantId: volumeMenu.userId,
      selfId,
    }),
  );
  const activeMenuSnapshot = volumeMenu && volumeMenuAllowed && channels.some(({ id }) => id === volumeMenu.channelId)
    ? snapshot?.rooms.find(({ channel_id }) => channel_id === volumeMenu.channelId)
      ?.participants.find(({ id }) => id === volumeMenu.userId)
    : undefined;
  const activeMenuLive = volumeMenu && volumeMenuAllowed
    ? callView.roomParticipants.find(({ userId }) => userId === volumeMenu.userId)
    : undefined;
  const activeMenuParticipant = activeMenuSnapshot
    ?? (activeMenuLive ? (members?.get(activeMenuLive.userId) ?? { id: activeMenuLive.userId, display_name: activeMenuLive.name ?? "Участник" }) : undefined);

  if (volumeMenu && !activeMenuParticipant) setVolumeMenu(null);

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
              const isCurrent = phase !== "idle" && phase !== "leaving";
              const isConnectedRoom = phase === "connected" || phase === "reconnecting";
              const snapshotParticipants = snapshot?.rooms.find((room) => room.channel_id === id)?.participants ?? [];
              const liveByUserId = isConnectedRoom
                ? new Map(callView.roomParticipants.map((entry) => [entry.userId, entry]))
                : undefined;
              const mergedParticipants = (() => {
                if (!liveByUserId || liveByUserId.size === 0) return snapshotParticipants;
                const seen = new Set<string>();
                const list = snapshotParticipants.filter((entry) => {
                  if (phase === "connected" && !liveByUserId.has(entry.id)) return false;
                  seen.add(entry.id);
                  return true;
                });
                for (const live of liveByUserId.values()) {
                  if (seen.has(live.userId)) continue;
                  const member = members?.get(live.userId);
                  list.push({
                    id: live.userId,
                    display_name: member?.display_name ?? live.name ?? "Участник",
                    avatar_id: member?.avatar_id,
                    microphone_muted: live.microphoneMuted,
                    deafened: live.deafened,
                    screen_sharing: live.screenSharing,
                  });
                }
                return list;
              })();
              return (
                <li key={id}>
                  <div
                    className="channel-row"
                    data-active={isCurrent && viewingCall ? "true" : undefined}
                    data-connected={isCurrent ? "true" : undefined}
                  >
                    <button
                      type="button" className="channel-item" aria-pressed={isCurrent && viewingCall}
                      aria-label={isCurrent ? `Открыть экран звонка ${name}` : `Войти в голосовой канал ${name}`}
                      disabled={disabled || callView.phase === "leaving"}
                      onClick={() => {
                        hoverController.closeImmediately();
                        closeProfile();
                        closeVolume();
                        if (!isCurrent) void call.join(id);
                        onOpenCallScreen();
                      }}
                    >
                      <Volume2 size={16} aria-hidden="true" />
                      <span className="channel-name">{name}</span>
                      {mergedParticipants.length > 0 && (
                        <span className="channel-count" aria-hidden="true">{mergedParticipants.length}</span>
                      )}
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
                  {mergedParticipants.length > 0 && (
                    <ul className="voice-participants" aria-label={`Участники канала ${name}`}>
                      {mergedParticipants.map((entry) => {
                        const participant = members?.get(entry.id) ?? entry;
                        const buttonId = `voice-participant-${id}-${participant.id}`;
                        const local = entry.id === selfId && isConnectedRoom;
                        const live = liveByUserId?.get(entry.id);
                        const microphoneMuted = local
                          ? callView.muted
                          : (live?.microphoneMuted ?? entry.microphone_muted);
                        const deafened = local
                          ? callView.deafened
                          : (live?.deafened ?? entry.deafened);
                        const speaking = isConnectedRoom
                          && !microphoneMuted
                          && callView.speakingUserIds.has(entry.id);
                        const hasLiveRoom = Boolean(liveByUserId && liveByUserId.size > 0);
                        const screenSharing = local
                          ? (callView.screenSharing || callView.screenSharingUserIds.has(entry.id))
                          : hasLiveRoom
                            ? (live?.screenSharing ?? callView.screenSharingUserIds.has(entry.id))
                            : isConnectedRoom
                              ? (callView.screenSharingUserIds.has(entry.id) || Boolean(entry.screen_sharing))
                              : Boolean(entry.screen_sharing);
                        liveTargets.set(`${id}:${participant.id}`, {
                          screenSharing,
                          screenShare: entry.screen_share,
                        });
                        return (
                          <li key={participant.id}>
                            <button
                              id={buttonId}
                              type="button" className="member-card voice-participant" aria-haspopup="dialog"
                              aria-expanded={profileAnchor?.id === buttonId}
                              data-speaking={speaking ? "true" : undefined}
                              onPointerEnter={(event) => {
                                if (!screenSharing) return;
                                if (typeof document !== "undefined" && document.querySelector("dialog[open]")) return;
                                hoverController.enterRow({
                                  channelId: id,
                                  user: participant,
                                  anchor: event.currentTarget,
                                  screenShare: entry.screen_share,
                                });
                              }}
                              onPointerLeave={() => {
                                if (screenSharing) hoverController.leaveRow();
                              }}
                              onClick={(event) => {
                                hoverController.closeImmediately();
                                closeVolume();
                                openProfile(participant.id, event.currentTarget);
                              }}
                              onContextMenu={(event) => {
                                event.preventDefault();
                                hoverController.closeImmediately();
                                if (!canAdjustParticipantVolume({
                                  callPhase: callView.phase,
                                  callChannelId: callView.channelId,
                                  targetChannelId: id,
                                  participantId: participant.id,
                                  selfId,
                                })) return;
                                const trigger = event.currentTarget;
                                const bounds = trigger.getBoundingClientRect();
                                closeProfile();
                                setVolumeMenu({
                                  userId: participant.id, channelId: id, trigger,
                                  x: event.button === 2 ? event.clientX : bounds.right,
                                  y: event.button === 2 ? event.clientY : bounds.bottom,
                                });
                              }}
                            >
                              <ServerAvatar user={participant} />
                              <span className="truncate" title={participant.display_name}>{participant.display_name}</span>
                              {(screenSharing || microphoneMuted || deafened) && (
                                <span className="voice-participant-indicators">
                                  {(microphoneMuted || deafened) && (
                                    <span className="voice-participant-audio">
                                      {microphoneMuted && (
                                        <span role="img" aria-label="Микрофон выключен" title="Микрофон выключен">
                                          <MicOff size={13} aria-hidden="true" />
                                        </span>
                                      )}
                                      {deafened && (
                                        <span role="img" aria-label="Наушники отключены" title="Наушники отключены">
                                          <HeadphoneOff size={13} aria-hidden="true" />
                                        </span>
                                      )}
                                    </span>
                                  )}
                                  {screenSharing && (
                                    <span
                                      className="voice-live-badge"
                                      aria-label="Идёт демонстрация экрана"
                                      title="Идёт демонстрация экрана"
                                    >
                                      LIVE
                                    </span>
                                  )}
                                </span>
                              )}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {(() => {
                    const channelActivities = activities.filter((item) => item.channel_id === id);
                    if (channelActivities.length === 0) return null;
                    return (
                      <ul className="voice-activities-list" aria-label={`Активности канала ${name}`}>
                        {channelActivities.map((item) => {
                          const def = ACTIVITY_REGISTRY[item.kind];
                          const Icon = def.Icon;
                          return (
                            <li key={item.id}>
                              <button
                                type="button"
                                className="voice-activity-item"
                                disabled={disabled}
                                title={isCurrent
                                  ? `Открыть «${def.name}»`
                                  : `Присоединиться к «${name}» и открыть «${def.name}»`}
                                onClick={() => {
                                  hoverController.closeImmediately();
                                  closeProfile();
                                  closeVolume();
                                  if (isCurrent) {
                                    onOpenActivity?.(item.id);
                                  } else {
                                    onJoinAndOpenActivity?.(id, item.id);
                                  }
                                }}
                              >
                                <span className="voice-activity-item-icon"><Icon size={14} aria-hidden="true" /></span>
                                <span className="voice-activity-item-text">
                                  <strong className="truncate">{def.name}</strong>
                                  <span className="truncate">{activityPhaseText(item)}</span>
                                </span>
                                {item.spectator_count > 0 && (
                                  <span className="voice-activity-item-specs" title="Зрители">
                                    <Eye size={11} aria-hidden="true" />{item.spectator_count}
                                  </span>
                                )}
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    );
                  })()}
                </li>
              );
            })}
          </ul>
        </>
      ) : <p className="empty-list">Нет каналов</p>}
      {volumeMenu && activeMenuParticipant && (
        <ParticipantVolumeMenu
          voice={voice} anchor={volumeMenu} participant={members?.get(activeMenuParticipant.id) ?? activeMenuParticipant} close={closeVolume}
        />
      )}
      {(() => {
        if (!hoveredStream || isSuppressed) return null;
        const liveInfo = liveTargets.get(`${hoveredStream.channelId}:${hoveredStream.user.id}`);
        if (!liveInfo?.screenSharing) return null;
        const target: StreamHoverTarget = {
          ...hoveredStream,
          user: members?.get(hoveredStream.user.id) ?? hoveredStream.user,
          screenShare: liveInfo.screenShare,
        };
        const isInChannel = callView.channelId === target.channelId
          && (callView.phase === "connected" || callView.phase === "reconnecting");
        const isOwnStream = target.user.id === selfId;
        const liveStream = isInChannel
          ? callView.screenShares.find((stream) => stream.userId === target.user.id && stream.isLocal === isOwnStream)
          : undefined;
        const handleAction = (kind: StreamHoverActionKind) => {
          hoverController.closeImmediately();
          switch (kind) {
            case "join-and-watch":
              closeProfile();
              closeVolume();
              onJoinAndWatch(target.channelId, target.user.id);
              break;
            case "watch":
            case "show-preview":
              if (liveStream) {
                call.setStreamViewing(liveStream.id, true);
                setFocusedStreamId(liveStream.id);
              }
              onOpenCallScreen();
              break;
            case "focus":
              if (liveStream && !liveStream.viewing && (!liveStream.isLocal || liveStream.isNativePreview)) {
                call.setStreamViewing(liveStream.id, true);
              }
              if (liveStream) setFocusedStreamId(liveStream.id);
              onOpenCallScreen();
              break;
            case "stop-watching":
              if (liveStream) {
                call.setStreamViewing(liveStream.id, false);
                if (focusedStreamId === liveStream.id) setFocusedStreamId(null);
              }
              break;
            case "stop-share":
              void call.setScreenShareEnabled(false);
              break;
          }
        };
        return (
          <StreamHoverCard
            key={`${target.channelId}:${target.user.id}`}
            target={target}
            profile={profile}
            token={token}
            members={members}
            isInChannel={isInChannel}
            isOwnStream={isOwnStream}
            liveStream={liveStream}
            localTitle={isOwnStream ? callView.localScreenShareMeta?.title : undefined}
            localQuality={isOwnStream ? callView.localScreenShareMeta?.quality : undefined}
            localHasAudio={isOwnStream ? callView.localScreenShareMeta?.hasAudio : undefined}
            disabled={disabled}
            onEnterCard={() => hoverController.enterCard()}
            onLeaveCard={() => hoverController.leaveCard()}
            onAction={handleAction}
          />
        );
      })()}
    </section>
  );
}

export function ParticipantVolumeMenu({ voice, anchor, participant, close }: {
  voice: VoiceRooms;
  anchor: VolumeMenuAnchor;
  participant: { display_name: string };
  close: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const slider = useRef<HTMLInputElement>(null);
  const { call, callView } = voice;
  const volume = call.getParticipantVolume(anchor.userId);

  useLayoutEffect(() => {
    const element = panel.current;
    if (!element) return;
    function position() {
      if (!element) return;
      const { offsetWidth: width, offsetHeight: height } = element;
      element.style.left = `${Math.max(8, Math.min(anchor.x, window.innerWidth - width - 8))}px`;
      element.style.top = `${Math.max(8, Math.min(anchor.y, window.innerHeight - height - 8))}px`;
    }
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !element?.contains(event.target)) close();
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing) return;
      event.stopPropagation();
      close();
      anchor.trigger.focus();
    }
    position();
    slider.current?.focus();
    const observer = new ResizeObserver(position);
    observer.observe(element);
    window.addEventListener("resize", position);
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape, true);
    };
  }, [anchor, close]);

  return (
    <div ref={panel} className="voice-quick-popover" role="dialog"
      aria-label={`Громкость голоса: ${participant.display_name}`}>
      <label className="volume-control voice-quick-volume">
        <span>Громкость голоса</span>
        <output>{volume}%</output>
        <input
          ref={slider}
          type="range"
          min={0}
          max={call.participantVolumeMax}
          value={volume}
          aria-valuetext={`${volume}%`}
          onChange={(event) => call.setParticipantVolume(anchor.userId, event.currentTarget.valueAsNumber)}
        />
      </label>
      {callView.participantVolumeStorageError && (
        <p className="error voice-quick-error" role="alert">Не удалось сохранить громкость участника.</p>
      )}
    </div>
  );
}

const noiseShortLabels: Record<NoiseSuppressionMode, string> = {
  rnnoise: "RNNoise",
  standard: "Стандарт",
  off: "Выкл",
};

export function voiceStatusText(phase: VoiceRooms["callView"]["phase"]): string {
  switch (phase) {
    case "connected": return "Голосовая связь подключена";
    case "joining": return "Подключение…";
    case "reconnecting": return "Переподключение…";
    case "leaving": return "Отключение…";
    case "idle": return "";
  }
}

export function pingQuality(connected: boolean, pingMs: number | undefined): "good" | "fair" | "poor" | "pending" {
  if (!connected || pingMs === undefined) return "pending";
  if (pingMs < 80) return "good";
  if (pingMs < 180) return "fair";
  return "poor";
}

function VoiceNoiseMenu({ voice, anchor, trigger, disabled, close }: {
  voice: VoiceRooms;
  anchor: HTMLElement;
  trigger: HTMLButtonElement;
  disabled: boolean;
  close: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const { call, callView } = voice;
  const { audio, noiseSuppression, noiseSuppressionStorageError, phase } = callView;
  const selectionDisabled = disabled || Boolean(audio?.busy) || phase !== "connected";

  useLayoutEffect(() => {
    const element = panel.current;
    if (!element) return;
    function position() {
      if (!element || !anchor.isConnected) return;
      const bounds = anchor.getBoundingClientRect();
      const { offsetWidth: width, offsetHeight: height } = element;
      const left = Math.max(8, Math.min(bounds.right - width, window.innerWidth - width - 8));
      const preferredTop = bounds.top - height - 8;
      const top = preferredTop >= 8
        ? preferredTop
        : Math.min(bounds.bottom + 8, window.innerHeight - height - 8);
      element.style.left = `${left}px`;
      element.style.top = `${Math.max(8, top)}px`;
    }
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !element?.contains(event.target) && !anchor.contains(event.target)) {
        close();
      }
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing) return;
      event.stopPropagation();
      close();
      trigger.focus();
    }
    position();
    element.focus();
    const observer = new ResizeObserver(position);
    observer.observe(element);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape, true);
    };
  }, [anchor, close, trigger]);

  return (
    <div
      ref={panel}
      className="voice-quick-popover"
      role="dialog"
      aria-label="Шумоподавление микрофона"
      tabIndex={-1}
    >
      <div className="voice-quick-section">
        <p className="voice-quick-heading">Шумоподавление</p>
        <div className="voice-device-list" role="menu" aria-label="Режим шумоподавления">
          {[...noiseSuppressionModes].reverse().map(({ value, label }) => {
            const selected = value === noiseSuppression;
            return (
              <button
                key={value}
                type="button"
                className="voice-device-option"
                role="menuitemradio"
                aria-checked={selected}
                disabled={selectionDisabled}
                title={label}
                onClick={() => { void call.selectNoiseSuppression(value); }}
              >
                <span className="voice-device-label">{label}</span>
                {selected && <Check size={14} className="voice-device-check" aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      </div>
      {noiseSuppressionStorageError && (
        <p className="error voice-quick-error" role="alert">Не удалось сохранить шумоподавление.</p>
      )}
      {audio?.noiseSuppressionError && (
        <p className="notice voice-quick-error" role="status">{audio.noiseSuppressionError}</p>
      )}
    </div>
  );
}

export function VoiceCallStatus({
  voice, channels, disabled, viewingCall, onOpenCallScreen,
  activeActivity, onOpenLauncher, onReturnToActivity,
}: {
  voice: VoiceRooms;
  channels: Channel[];
  disabled: boolean;
  viewingCall: boolean;
  onOpenCallScreen: () => void;
  activeActivity?: ActivitySummary;
  onOpenLauncher?: () => void;
  onReturnToActivity?: (activityId: string) => void;
}) {
  const { call, callView } = voice;
  const {
    phase, pingMs, playbackBlocked, noiseSuppression, audio,
    screenSharing, screenShareBusy, screenShareError, screenShareNotice,
  } = callView;
  const [noiseMenu, setNoiseMenu] = useState<{ anchor: HTMLElement; trigger: HTMLButtonElement } | null>(null);
  const closeNoiseMenu = useCallback(() => setNoiseMenu(null), []);

  if (phase === "idle") return null;
  const name = channels.find(({ id }) => id === callView.channelId)?.name;
  const connected = phase === "connected";
  const quality = pingQuality(connected, pingMs);
  const statusQuality = connected
    ? (pingMs === undefined ? "good" : quality)
    : phase === "reconnecting"
      ? "fair"
      : "pending";
  const pingText = connected && pingMs !== undefined ? `${pingMs} мс` : "— мс";
  const pingLabel = connected && pingMs !== undefined
    ? `Пинг: ${pingMs} мс`
    : phase === "reconnecting"
      ? "Переподключение голосового канала"
      : "Измерение задержки соединения";
  const currentNoiseLabel = noiseSuppressionModes.find(({ value }) => value === noiseSuppression)?.label
    ?? noiseShortLabels[noiseSuppression];
  const noiseDisabled = disabled || Boolean(audio?.busy) || !connected;
  const screenShareLabel = screenSharing ? "Остановить демонстрацию экрана" : "Демонстрация экрана";
  const watchingInBackground = !viewingCall && callView.screenShares.some((stream) => !stream.isLocal && stream.viewing);

  return (
    <section className="voice-call" aria-label="Голос">
      <div className="voice-call-top">
        <div className="voice-call-status-block">
          <div
            className="voice-call-state"
            data-quality={statusQuality}
            role="status"
            title={pingLabel}
            aria-label={pingLabel}
          >
            <Rss size={15} className="voice-call-signal" aria-hidden="true" />
            <span className="voice-call-state-text">{voiceStatusText(phase)}</span>
          </div>
          <button
            type="button"
            className="voice-call-channel"
            disabled={disabled}
            onClick={onOpenCallScreen}
            title={name}
          >
            <span className="truncate">{name}</span>
            {connected && pingMs !== undefined && (
              <span className="voice-call-ping-inline">· {pingText}</span>
            )}
          </button>
        </div>
        <div className="voice-call-top-actions">
          <button
            type="button"
            className="voice-call-icon-btn voice-noise-trigger"
            data-active={noiseSuppression !== "off" ? "true" : undefined}
            data-open={connected && noiseMenu !== null ? "true" : undefined}
            aria-label={`Шумоподавление: ${currentNoiseLabel}`}
            title={`Шумоподавление: ${currentNoiseLabel}`}
            aria-haspopup="dialog"
            aria-expanded={connected && noiseMenu !== null}
            disabled={noiseDisabled}
            onClick={(event) => {
              const trigger = event.currentTarget;
              setNoiseMenu((current) => (current ? null : { anchor: trigger, trigger }));
            }}
          >
            <span
              className="voice-noise-icon"
              data-off={noiseSuppression === "off" ? "true" : undefined}
              aria-hidden="true"
            >
              <AudioLines size={16} />
            </span>
          </button>
          <Button
            variant="ghost"
            className="voice-call-icon-btn voice-leave"
            aria-label="Отключиться"
            title="Отключиться"
            disabled={disabled || phase === "leaving"}
            onClick={call.leave}
          >
            <PhoneOff size={16} aria-hidden="true" />
          </Button>
        </div>
      </div>
      <div className="voice-call-actions">
        <button
          type="button"
          className="voice-call-tile-btn voice-screen-trigger"
          data-active={screenSharing ? "true" : undefined}
          aria-pressed={screenSharing}
          aria-label={screenShareLabel}
          title={screenShareLabel}
          disabled={disabled || !connected || screenShareBusy}
          onClick={() => { void call.toggleScreenShare(); }}
        >
          {screenSharing
            ? <ScreenShareOff size={16} aria-hidden="true" />
            : <ScreenShare size={16} aria-hidden="true" />}
          <span className="truncate">{screenSharing ? "Остановить демонстрацию" : "Демонстрация экрана"}</span>
        </button>
        {onOpenLauncher && (
          <button
            type="button"
            className="voice-call-tile-btn voice-activity-trigger"
            aria-label="Активности"
            title="Активности"
            disabled={disabled || !connected}
            onClick={onOpenLauncher}
          >
            <Gamepad2 size={16} aria-hidden="true" />
          </button>
        )}
      </div>
      {activeActivity && onReturnToActivity && (
        <Button
          variant="ghost"
          className="voice-play voice-call-banner-btn"
          disabled={disabled}
          onClick={() => onReturnToActivity(activeActivity.id)}
        >
          Вернуться к активности: {ACTIVITY_REGISTRY[activeActivity.kind].name}
        </Button>
      )}
      {watchingInBackground && (
        <Button variant="ghost" className="voice-play voice-call-banner-btn" disabled={disabled} onClick={onOpenCallScreen}>
          К просмотру стрима
        </Button>
      )}
      {connected && playbackBlocked && (
        <Button variant="ghost" className="voice-play voice-call-banner-btn" onClick={call.play}>Разрешить звук</Button>
      )}
      {screenShareNotice && !viewingCall && (
        <p className="error voice-call-inline-error" role="alert">{screenShareNotice}</p>
      )}
      {screenShareError && !viewingCall && (
        <p className="error voice-call-inline-error" role="alert">{screenShareError}</p>
      )}
      {connected && noiseMenu && (
        <VoiceNoiseMenu
          voice={voice}
          anchor={noiseMenu.anchor}
          trigger={noiseMenu.trigger}
          disabled={disabled}
          close={closeNoiseMenu}
        />
      )}
    </section>
  );
}

type QuickAudioMenuKind = "input" | "output";

function VoiceQuickMenu({ kind, voice, anchor, trigger, disabled, close }: {
  kind: QuickAudioMenuKind;
  voice: VoiceRooms;
  anchor: HTMLElement;
  trigger: HTMLButtonElement;
  disabled: boolean;
  close: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const { call, callView } = voice;
  const { audio, input, output, inputs, outputs, outputSelectable, deviceError, volumes, phase } = callView;
  const isInput = kind === "input";
  const selectionDisabled = disabled || Boolean(audio?.busy) || (phase !== "idle" && phase !== "connected");
  const devices = isInput ? inputs : outputs;
  const selectedId = isInput ? input : output;
  const volumeKind = isInput ? "microphone" : "output";
  const volumeLabel = isInput ? "Громкость микрофона" : "Громкость звука";
  const volumeValue = volumes[volumeKind];
  const error = audio?.error ?? deviceError;

  useEffect(() => {
    void call.refreshDevices();
  }, [call]);

  useLayoutEffect(() => {
    const element = panel.current;
    if (!element) return;
    function position() {
      if (!element || !anchor.isConnected) return;
      const bounds = anchor.getBoundingClientRect();
      const { offsetWidth: width, offsetHeight: height } = element;
      const left = Math.max(8, Math.min(bounds.left, window.innerWidth - width - 8));
      const preferredTop = bounds.top - height - 8;
      const top = preferredTop >= 8
        ? preferredTop
        : Math.min(bounds.bottom + 8, window.innerHeight - height - 8);
      element.style.left = `${left}px`;
      element.style.top = `${Math.max(8, top)}px`;
    }
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !element?.contains(event.target) && !anchor.contains(event.target)) {
        close();
      }
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing) return;
      event.stopPropagation();
      close();
      trigger.focus();
    }
    position();
    element.focus();
    const observer = new ResizeObserver(position);
    observer.observe(element);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape, true);
    };
  }, [anchor, close, trigger]);

  return (
    <div
      ref={panel}
      className="voice-quick-popover"
      role="dialog"
      aria-label={isInput ? "Быстрые настройки микрофона" : "Быстрые настройки наушников"}
      tabIndex={-1}
    >
      <div className="voice-quick-section">
        <p className="voice-quick-heading">{isInput ? "Устройство ввода" : "Устройство вывода"}</p>
        {isInput || outputSelectable ? (
          <div className="voice-device-list" role="menu" aria-label={isInput ? "Устройство ввода" : "Устройство вывода"}>
            {devices.map((device) => {
              const selected = device.id === selectedId;
              return (
                <button
                  key={device.id}
                  type="button"
                  className="voice-device-option"
                  role="menuitemradio"
                  aria-checked={selected}
                  disabled={selectionDisabled}
                  title={device.label}
                  onClick={() => { void call.selectAudio(isInput ? "audioinput" : "audiooutput", device.id); }}
                >
                  <span className="voice-device-label">{device.label}</span>
                  {selected && <Check size={14} className="voice-device-check" aria-hidden="true" />}
                </button>
              );
            })}
          </div>
        ) : (
          <p className="voice-quick-note">Системный выход по умолчанию</p>
        )}
      </div>
      <div className="voice-quick-divider" />
      <label className="volume-control voice-quick-volume">
        <span>{volumeLabel}</span>
        <output>{volumeValue}%</output>
        <input
          type="range"
          min={0}
          max={100}
          value={volumeValue}
          aria-label={volumeLabel}
          onChange={(event) => call.setVolume(volumeKind, event.currentTarget.valueAsNumber)}
        />
      </label>
      {error && <p className="error voice-quick-error" role="alert">{error}</p>}
    </div>
  );
}

export function VoiceQuickControls({ voice, disabled = false, onOpenSettings }: {
  voice: VoiceRooms;
  disabled?: boolean;
  onOpenSettings: (anchor: HTMLButtonElement) => void;
}) {
  const { call, callView: { muted, deafened } } = voice;
  const [openMenu, setOpenMenu] = useState<{
    kind: QuickAudioMenuKind;
    anchor: HTMLElement;
    trigger: HTMLButtonElement;
  } | null>(null);
  const inputGroupRef = useRef<HTMLDivElement>(null);
  const outputGroupRef = useRef<HTMLDivElement>(null);
  const closeMenu = useCallback(() => setOpenMenu(null), []);
  const microphone = muted ? "Включить микрофон" : "Выключить микрофон";
  const playback = deafened ? "Включить входящий звук" : "Отключить входящий звук";

  function toggleMenu(kind: QuickAudioMenuKind, anchor: HTMLElement | null, trigger: HTMLButtonElement) {
    setOpenMenu((current) => {
      if (current?.kind === kind) return null;
      return { kind, anchor: anchor ?? trigger, trigger };
    });
  }

  return (
    <>
      <div
        ref={inputGroupRef}
        className="voice-split-control"
        data-active={muted || openMenu?.kind === "input" ? "true" : undefined}
        data-muted={muted ? "true" : undefined}
      >
        <Button
          variant="ghost"
          className="profile-action voice-split-main"
          aria-label={microphone}
          title={microphone}
          aria-pressed={muted}
          onClick={() => { void call.toggleMute(); }}
        >
          {muted ? <MicOff size={15} aria-hidden="true" /> : <Mic size={15} aria-hidden="true" />}
        </Button>
        <button
          type="button"
          className="voice-split-caret"
          aria-label="Настройки микрофона"
          title="Настройки микрофона"
          aria-haspopup="dialog"
          aria-expanded={openMenu?.kind === "input"}
          onClick={(event) => toggleMenu("input", inputGroupRef.current, event.currentTarget)}
        >
          <ChevronUp size={11} aria-hidden="true" />
        </button>
      </div>
      <div
        ref={outputGroupRef}
        className="voice-split-control"
        data-active={deafened || openMenu?.kind === "output" ? "true" : undefined}
        data-muted={deafened ? "true" : undefined}
      >
        <Button
          variant="ghost"
          className="profile-action voice-split-main"
          aria-label={playback}
          title={playback}
          aria-pressed={deafened}
          onClick={() => { void call.toggleDeafen(); }}
        >
          {deafened ? <HeadphoneOff size={15} aria-hidden="true" /> : <Headphones size={15} aria-hidden="true" />}
        </Button>
        <button
          type="button"
          className="voice-split-caret"
          aria-label="Настройки наушников"
          title="Настройки наушников"
          aria-haspopup="dialog"
          aria-expanded={openMenu?.kind === "output"}
          onClick={(event) => toggleMenu("output", outputGroupRef.current, event.currentTarget)}
        >
          <ChevronUp size={11} aria-hidden="true" />
        </button>
      </div>
      <Button
        variant="ghost"
        className="profile-action profile-settings-action"
        aria-label="Настройки"
        title="Настройки"
        disabled={disabled}
        onClick={(event) => {
          closeMenu();
          onOpenSettings(event.currentTarget);
        }}
      >
        <Settings size={15} aria-hidden="true" />
      </Button>
      {openMenu && (
        <VoiceQuickMenu
          key={openMenu.kind}
          kind={openMenu.kind}
          voice={voice}
          anchor={openMenu.anchor}
          trigger={openMenu.trigger}
          disabled={disabled}
          close={closeMenu}
        />
      )}
    </>
  );
}
