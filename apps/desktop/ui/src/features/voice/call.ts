import {
  isAudioTrack, isVideoTrack, ParticipantEvent, Room, RoomEvent, setLogLevel, Track,
} from "livekit-client";
import type {
  LocalAudioTrack, LocalVideoTrack, Participant, RemoteVideoTrack, TrackPublication,
} from "livekit-client";
import { HttpError, publishVoiceDeafened, voiceToken } from "../../api/client";
import type { ServerProfile } from "../../generated/protocol";
import type { SoundPlayer } from "../sound-effects";
import {
  audioDeviceChoices, canMixRemoteAudio, canSelectAudioOutput, DEFAULT_AUDIO_DEVICE, defaultVolumes,
  MAX_PARTICIPANT_VOLUME, VoiceAudio,
} from "./audio";
import type { AudioDevice, AudioView, DeviceKind, VolumeLevels } from "./audio";
import { captureMicrophoneTrack } from "./microphone-pipeline";
import { readNoiseSuppression, saveNoiseSuppression } from "./noise-suppression";
import type { NoiseSuppressionMode } from "./noise-suppression";
import { LocalVoiceActivityMonitor, sameStringSet } from "./speaking";

type Phase = "idle" | "joining" | "connected" | "reconnecting" | "leaving";
type SavedDevices = { input: string; output: string };

export type RoomParticipantState = {
  userId: string;
  name?: string;
  microphoneMuted: boolean;
  deafened: boolean;
  screenSharing: boolean;
  speaking: boolean;
  isLocal: boolean;
};

export type ScreenShareStream = {
  id: string;
  participantIdentity: string;
  userId: string;
  name?: string;
  isLocal: boolean;
  track: LocalVideoTrack | RemoteVideoTrack;
  hasAudio: boolean;
};

type CallView = {
  phase: Phase;
  channelId?: string;
  error?: string;
  playbackBlocked?: boolean;
  ice?: string;
  pingMs?: number;
  audio?: AudioView;
  speakingUserIds: ReadonlySet<string>;
  roomParticipants: readonly RoomParticipantState[];
  screenSharing: boolean;
  screenShareBusy: boolean;
  screenShareError?: string;
  screenSharingUserIds: ReadonlySet<string>;
  screenShares: readonly ScreenShareStream[];
};

type Call = {
  channelId: string;
  room: Room;
  scope: AbortController;
  audio: VoiceAudio;
  connected: boolean;
  knownParticipants: Set<string>;
  microphone?: LocalAudioTrack;
  stats?: ReturnType<typeof setInterval>;
  deafenedOnServer?: boolean;
  deafenSync?: Promise<void>;
  speakingMonitor?: LocalVoiceActivityMonitor;
  localAudioSpeaking: boolean;
  activeSpeakers: Set<string>;
  participantCleanups: Map<string, () => void>;
  screenTrackCleanups: Map<MediaStreamTrack, () => void>;
  screenShareBusy: boolean;
  screenShareError?: string;
};

const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_PARTICIPANTS: readonly RoomParticipantState[] = [];
const EMPTY_STREAMS: readonly ScreenShareStream[] = [];
const LOCAL_SPEAKER_KEY = "__local__";
const DEAFENED_ATTRIBUTE = "xeoncraft.deafened";

const IDLE: CallView = {
  phase: "idle",
  speakingUserIds: EMPTY_SET,
  roomParticipants: EMPTY_PARTICIPANTS,
  screenSharing: false,
  screenShareBusy: false,
  screenSharingUserIds: EMPTY_SET,
  screenShares: EMPTY_STREAMS,
};
const volumeStorageKey = "xeoncraft.voice.volumes";
const deviceStorageKey = "xeoncraft.voice.devices";

function validParticipantVolume(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_PARTICIPANT_VOLUME;
}

function readParticipantVolumes(key: string): Map<string, number> {
  try {
    const saved: Record<string, unknown> | null = JSON.parse(localStorage.getItem(key) ?? "null");
    const volumes = new Map<string, number>();
    for (const [id, value] of Object.entries(saved ?? {})) {
      if (validParticipantVolume(value)) volumes.set(id, value);
    }
    return volumes;
  } catch {
    return new Map();
  }
}

function readVolumes(): VolumeLevels {
  try {
    const saved: Partial<VolumeLevels> | null = JSON.parse(localStorage.getItem(volumeStorageKey) ?? "null");
    const level = (value: unknown) =>
      typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100 ? value : 100;
    return {
      output: level(saved?.output),
      microphone: level(saved?.microphone),
    };
  } catch {
    return defaultVolumes;
  }
}

function readDevices(): SavedDevices {
  try {
    const saved: Partial<SavedDevices> | null = JSON.parse(localStorage.getItem(deviceStorageKey) ?? "null");
    const normalize = (value: unknown) =>
      typeof value === "string" && value.trim().length > 0 ? value : DEFAULT_AUDIO_DEVICE;
    return {
      input: normalize(saved?.input),
      output: normalize(saved?.output),
    };
  } catch {
    return { input: DEFAULT_AUDIO_DEVICE, output: DEFAULT_AUDIO_DEVICE };
  }
}

function saveDevices(devices: SavedDevices): void {
  try {
    localStorage.setItem(deviceStorageKey, JSON.stringify(devices));
  } catch {
    /* Selected devices remain applied for the current session. */
  }
}

function selectedCandidatePair(stats: RTCStatsReport | undefined) {
  if (!stats) return undefined;
  const rows = [...stats.values()];
  const transport = rows.find((row) => row.type === "transport" && row.selectedCandidatePairId);
  return transport ? stats.get(transport.selectedCandidatePairId)
    : rows.find((row) => row.type === "candidate-pair" && row.nominated && row.state === "succeeded");
}

export function selectedIcePair(stats: RTCStatsReport | undefined): string | undefined {
  const pair = selectedCandidatePair(stats);
  if (!stats || !pair) return undefined;
  const local = stats.get(pair.localCandidateId);
  const remote = stats.get(pair.remoteCandidateId);
  if (!local?.protocol || !local.candidateType || !remote?.candidateType) return undefined;
  return `${local.protocol.toUpperCase()} · ${local.candidateType} → ${remote.candidateType}`;
}

export function connectionPingMs(stats: RTCStatsReport | undefined): number | undefined {
  if (!stats) return undefined;
  const pair = selectedCandidatePair(stats);
  const pairRtt = typeof pair?.currentRoundTripTime === "number" ? pair.currentRoundTripTime : undefined;
  if (pairRtt !== undefined && Number.isFinite(pairRtt) && pairRtt >= 0) {
    return Math.round(pairRtt * 1000);
  }
  const rows = [...stats.values()];
  const remoteInbound = rows.find(
    (row) => row.type === "remote-inbound-rtp"
      && typeof row.roundTripTime === "number"
      && Number.isFinite(row.roundTripTime)
      && row.roundTripTime >= 0,
  );
  if (remoteInbound) return Math.round(remoteInbound.roundTripTime * 1000);
  return undefined;
}

function callError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "NotAllowedError" || error.name === "PermissionDeniedError") {
      return "Разрешите доступ к микрофону и попробуйте войти снова.";
    }
    if (error.name === "NotFoundError" || error.name === "NotReadableError") {
      return "Микрофон недоступен. Проверьте устройство и попробуйте войти снова.";
    }
  }
  return "Не удалось подключиться к голосовой комнате. Попробуйте войти снова.";
}

function isScreenShareCancelled(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError") return true;
  if (error.name === "NotAllowedError" || error.name === "PermissionDeniedError") {
    return !/by system/i.test(error.message);
  }
  return false;
}

function screenShareErrorMessage(error: unknown): string | undefined {
  if (isScreenShareCancelled(error)) return undefined;
  if (error instanceof Error) {
    if ((error.name === "NotAllowedError" || error.name === "PermissionDeniedError") && /by system/i.test(error.message)) {
      return "Нет системного разрешения на запись экрана. Проверьте настройки системы.";
    }
    if (error.name === "NotSupportedError" || error.message === "Display capture API unavailable") {
      return "Демонстрация экрана не поддерживается в этом окружении.";
    }
    if (error.name === "NotReadableError" || error.name === "NotFoundError") {
      return "Не удалось захватить экран или окно. Попробуйте выбрать другой источник.";
    }
  }
  return "Не удалось запустить демонстрацию экрана. Попробуйте снова.";
}

function participantPublications(participant: Participant | undefined): TrackPublication[] {
  if (!participant) return [];
  const map = participant.trackPublications;
  if (map && typeof map.values === "function") {
    return Array.from(map.values());
  }
  return [];
}

function sameRoomParticipants(
  left: readonly RoomParticipantState[],
  right: readonly RoomParticipantState[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const a = left[index];
    const b = right[index];
    if (
      a.userId !== b.userId
      || a.name !== b.name
      || a.microphoneMuted !== b.microphoneMuted
      || a.deafened !== b.deafened
      || a.screenSharing !== b.screenSharing
      || a.speaking !== b.speaking
      || a.isLocal !== b.isLocal
    ) {
      return false;
    }
  }
  return true;
}

function sameScreenShares(
  left: readonly ScreenShareStream[],
  right: readonly ScreenShareStream[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const a = left[index];
    const b = right[index];
    if (
      a.id !== b.id
      || a.participantIdentity !== b.participantIdentity
      || a.userId !== b.userId
      || a.name !== b.name
      || a.isLocal !== b.isLocal
      || a.track !== b.track
      || a.hasAudio !== b.hasAudio
    ) {
      return false;
    }
  }
  return true;
}

export class VoiceCall {
  private readonly listeners = new Set<() => void>();
  private noiseSuppression = readNoiseSuppression();
  private noiseSuppressionStorageError = false;
  private volumes = readVolumes();
  private volumeStorageError = false;
  private readonly participantVolumeStorageKey: string;
  private readonly participantVolumes: Map<string, number>;
  private readonly webAudioMix = canMixRemoteAudio();
  readonly participantVolumeMax = this.webAudioMix ? MAX_PARTICIPANT_VOLUME : 100;
  private participantVolumeStorageError = false;
  private selfMuted = false;
  private deafened = false;
  private devices = readDevices();
  private inputs: AudioDevice[] = audioDeviceChoices([], "audioinput");
  private outputs: AudioDevice[] = audioDeviceChoices([], "audiooutput");
  private outputSelectable = canSelectAudioOutput();
  private deviceError?: string;
  private deviceRevision = 0;
  private view = this.composeView(IDLE);
  private current?: Call;
  private ending?: Promise<void>;
  private joinGeneration = 0;

  constructor(
    private readonly profile: ServerProfile,
    private readonly token: string,
    private readonly expire: (token: string) => Promise<void>,
    private readonly sounds?: SoundPlayer,
    private readonly selfId?: string,
  ) {
    this.participantVolumeStorageKey = `xeoncraft.voice.participant-volumes.${profile.server_id}`;
    this.participantVolumes = readParticipantVolumes(this.participantVolumeStorageKey);
    this.sounds?.setOutputDevice(this.devices.output);
  }

  getView = () => this.view;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  async join(channelId: string) {
    if (this.current && this.current.channelId === channelId && !this.current.scope.signal.aborted) {
      return;
    }
    const generation = ++this.joinGeneration;
    if (this.current) {
      await this.end(this.current, undefined, true);
    } else if (this.ending) {
      await this.ending;
    }
    if (generation !== this.joinGeneration || this.current) return;

    setLogLevel("silent");
    let room: Room;
    try {
      room = new Room({ disconnectOnPageLeave: true, webAudioMix: this.webAudioMix });
    } catch (error) {
      this.update({ ...IDLE, channelId, error: callError(error) });
      return;
    }
    const scope = new AbortController();
    const { signal } = scope;
    const noiseSuppression = this.noiseSuppression;
    const audio = new VoiceAudio(
      room,
      signal,
      (audioView) => {
        this.inputs = audioView.inputs;
        this.outputs = audioView.outputs;
        this.outputSelectable = audioView.outputSelectable;
        if (audioView.input !== this.devices.input || audioView.output !== this.devices.output) {
          this.devices = { input: audioView.input, output: audioView.output };
          saveDevices(this.devices);
          this.sounds?.setOutputDevice(this.devices.output);
        }
        if (this.current === call && !signal.aborted) {
          call.speakingMonitor?.setSuppressed(this.isLocalSpeakingSuppressed(call, audioView.muted));
          this.update({ ...this.view, audio: audioView });
          this.syncRoomState(call);
        }
      },
      noiseSuppression,
      this.volumes,
      {
        selfMuted: this.selfMuted,
        deafened: this.deafened,
        input: this.devices.input,
        output: this.devices.output,
        participantVolumes: this.participantVolumes,
        webAudioMix: this.webAudioMix,
      },
    );
    const call: Call = {
      channelId,
      room,
      scope,
      audio,
      connected: false,
      knownParticipants: new Set(),
      localAudioSpeaking: false,
      activeSpeakers: new Set(),
      participantCleanups: new Map(),
      screenTrackCleanups: new Map(),
      screenShareBusy: false,
    };
    this.current = call;
    this.update({ ...IDLE, phase: "joining", channelId });
    const reconnecting = () => {
      if (!signal.aborted) {
        call.activeSpeakers.clear();
        call.localAudioSpeaking = false;
        this.update({
          ...this.view,
          phase: "reconnecting",
          ice: undefined,
          pingMs: undefined,
          speakingUserIds: EMPTY_SET,
        });
        this.syncRoomState(call);
      }
    };
    room
      .on(RoomEvent.TrackSubscribed, (track, _publication, participant) => {
        if (isAudioTrack(track)) audio.attach(track, participant.metadata);
        if (!signal.aborted && call.connected) this.syncRoomState(call);
      })
      .on(RoomEvent.TrackUnsubscribed, (track) => {
        if (isAudioTrack(track)) audio.detach(track);
        if (!signal.aborted && call.connected) this.syncRoomState(call);
      })
      .on(RoomEvent.TrackPublished, () => {
        if (!signal.aborted && call.connected) this.syncRoomState(call);
      })
      .on(RoomEvent.TrackUnpublished, () => {
        if (!signal.aborted && call.connected) this.syncRoomState(call);
      })
      .on(RoomEvent.LocalTrackPublished, () => {
        if (!signal.aborted && call.connected) this.syncRoomState(call);
      })
      .on(RoomEvent.LocalTrackUnpublished, (publication) => {
        if (signal.aborted) return;
        if (publication?.source === Track.Source.ScreenShare) {
          call.screenShareError = undefined;
          this.stopLocalScreenShareAudio(call);
        }
        if (call.connected) this.syncRoomState(call);
      })
      .on(RoomEvent.TrackMuted, () => {
        if (!signal.aborted && call.connected) this.syncRoomState(call);
      })
      .on(RoomEvent.TrackUnmuted, () => {
        if (!signal.aborted && call.connected) this.syncRoomState(call);
      })
      .on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
        if (signal.aborted || !call.connected) return;
        call.activeSpeakers.clear();
        for (const speaker of speakers) {
          const isLocal = speaker === room.localParticipant || Boolean(speaker.isLocal);
          call.activeSpeakers.add(isLocal ? LOCAL_SPEAKER_KEY : speaker.identity);
        }
        this.syncRoomState(call);
      })
      .on(RoomEvent.ParticipantAttributesChanged, () => {
        if (!signal.aborted && call.connected) this.syncRoomState(call);
      })
      .on(RoomEvent.ParticipantConnected, (participant) => {
        if (signal.aborted || !call.connected) return;
        this.attachParticipantListeners(call, participant, false);
        this.syncRoomState(call);
        if (this.view.phase !== "connected") return;
        if (this.selfId && participant.metadata === this.selfId) return;
        if (participant.identity) {
          if (call.knownParticipants.has(participant.identity)) return;
          call.knownParticipants.add(participant.identity);
        }
        if (!this.deafened) void this.sounds?.play("user_join");
      })
      .on(RoomEvent.ParticipantDisconnected, (participant) => {
        if (signal.aborted || !call.connected) return;
        if (participant.identity) {
          call.activeSpeakers.delete(participant.identity);
          call.participantCleanups.get(participant.identity)?.();
          call.participantCleanups.delete(participant.identity);
        }
        this.syncRoomState(call);
        if (this.view.phase !== "connected") return;
        if (this.selfId && participant.metadata === this.selfId) return;
        if (participant.identity && !call.knownParticipants.delete(participant.identity)) return;
        if (!this.deafened) void this.sounds?.play("user_leave");
      })
      .on(RoomEvent.MediaDevicesChanged, () => { void audio.refreshDevices(); })
      .on(RoomEvent.AudioPlaybackStatusChanged, (playing) => {
        if (!signal.aborted) this.update({ ...this.view, playbackBlocked: !playing });
      })
      .on(RoomEvent.SignalReconnecting, reconnecting)
      .on(RoomEvent.Reconnecting, reconnecting)
      .on(RoomEvent.Reconnected, () => {
        if (!signal.aborted) {
          this.update({ ...this.view, phase: "connected" });
          queueMicrotask(() => {
            if (signal.aborted || this.current !== call || !room.remoteParticipants) return;
            call.knownParticipants.clear();
            for (const [identity, participant] of room.remoteParticipants.entries()) {
              call.knownParticipants.add(identity);
              this.attachParticipantListeners(call, participant, false);
            }
            this.syncRoomState(call);
          });
          void audio.reconnect();
          void this.refreshStats(call);
          void Promise.resolve(call.deafenSync).then(() => {
            call.deafenedOnServer = undefined;
            this.syncDeafened(call);
          });
        }
      })
      .on(RoomEvent.Disconnected, () => {
        void this.end(call, "Голосовое соединение прервано. Войдите в комнату снова.");
      });

    void room.startAudio().catch(() => undefined);
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("Microphone API unavailable");
      const { track: microphone, fallbackToDefault } = await captureMicrophoneTrack(
        this.devices.input,
        noiseSuppression,
      );
      if (fallbackToDefault) {
        this.devices = { ...this.devices, input: DEFAULT_AUDIO_DEVICE };
        saveDevices(this.devices);
      }
      if (signal.aborted) {
        microphone.stop();
        return;
      }
      call.microphone = microphone;
      const grant = await voiceToken(this.profile, this.token, channelId, signal);
      signal.throwIfAborted();
      const signaling = new URL(this.profile.origin);
      signaling.protocol = "wss:";
      await room.connect(signaling.toString(), grant.token);
      signal.throwIfAborted();
      const desiredMuted = this.selfMuted || this.deafened;
      const mutedForSetup = desiredMuted || noiseSuppression === "rnnoise" || this.volumes.microphone !== 100;
      if (mutedForSetup) await microphone.mute();
      signal.throwIfAborted();
      await room.localParticipant.publishTrack(microphone, { source: Track.Source.Microphone });
      signal.throwIfAborted();
      await audio.start(microphone, mutedForSetup);
      signal.throwIfAborted();
      call.connected = true;
      if (room.localParticipant) {
        this.attachParticipantListeners(call, room.localParticipant, true);
      }
      if (room.remoteParticipants) {
        for (const [identity, participant] of room.remoteParticipants.entries()) {
          call.knownParticipants.add(identity);
          this.attachParticipantListeners(call, participant, false);
        }
      }
      const speakingMonitor = new LocalVoiceActivityMonitor(microphone, (speaking) => {
        if (signal.aborted || this.current !== call) return;
        call.localAudioSpeaking = speaking;
        this.syncRoomState(call);
      });
      call.speakingMonitor = speakingMonitor;
      speakingMonitor.start(this.isLocalSpeakingSuppressed(call));
      this.update({ ...this.view, phase: "connected", channelId, playbackBlocked: !room.canPlaybackAudio });
      this.syncRoomState(call, true);
      void this.sounds?.play("user_join");
      this.syncDeafened(call);
      call.stats = setInterval(() => {
        this.syncDeafened(call);
        void this.refreshStats(call);
      }, 2000);
      void this.refreshStats(call);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof HttpError && error.status === 401) {
        void this.expire(this.token);
        await this.end(call);
      } else {
        await this.end(call, callError(error));
      }
    }
  }

  leave = async () => {
    this.joinGeneration++;
    if (this.current) await this.end(this.current);
    else if (this.ending) await this.ending;
  };

  dispose = async () => {
    this.joinGeneration++;
    if (this.current) await this.end(this.current, undefined, true);
    else if (this.ending) await this.ending;
  };

  play = async () => {
    await this.current?.room.startAudio().catch(() => undefined);
  };

  toggleScreenShare = () => {
    return this.setScreenShareEnabled(!this.view.screenSharing);
  };

  setScreenShareEnabled = async (enabled: boolean) => {
    const call = this.current;
    if (!call || call.scope.signal.aborted || this.view.phase !== "connected") return;
    if (call.screenShareBusy) return;
    call.screenShareBusy = true;
    call.screenShareError = undefined;
    this.update({ ...this.view, screenShareBusy: true, screenShareError: undefined });
    try {
      if (enabled) {
        if (!navigator.mediaDevices?.getDisplayMedia) {
          throw new Error("Display capture API unavailable");
        }
        try {
          await call.room.localParticipant.setScreenShareEnabled(
            true,
            {
              audio: true,
              systemAudio: "include",
              selfBrowserSurface: "exclude",
              surfaceSwitching: "include",
            },
            { simulcast: true },
          );
        } catch (error) {
          if (call.scope.signal.aborted || isScreenShareCancelled(error)) {
            throw error;
          }
          await call.room.localParticipant.setScreenShareEnabled(
            true,
            {
              audio: false,
              selfBrowserSurface: "exclude",
              surfaceSwitching: "include",
            },
            { simulcast: true },
          );
        }
      } else {
        await call.room.localParticipant.setScreenShareEnabled?.(false);
        this.stopLocalScreenShareTracks(call);
      }
    } catch (error) {
      if (!call.scope.signal.aborted) {
        call.screenShareError = screenShareErrorMessage(error);
      }
    } finally {
      call.screenShareBusy = false;
      if (!call.scope.signal.aborted && this.current === call) {
        this.syncRoomState(call, true);
      }
    }
  };

  toggleMute = () => {
    const call = this.current;
    let sound: "micro_mute" | "micro_unmute" | "undeafen";
    if (this.deafened) {
      this.deafened = false;
      this.selfMuted = false;
      sound = "undeafen";
    } else {
      this.selfMuted = !this.selfMuted;
      sound = this.selfMuted ? "micro_mute" : "micro_unmute";
    }
    if (call) {
      call.speakingMonitor?.setSuppressed(this.isLocalSpeakingSuppressed(call));
    }
    this.update(this.view);
    if (call && call.connected) this.syncRoomState(call);
    void this.sounds?.play(sound);
    if (call) this.syncDeafened(call);
    return call?.audio.setMuteDeafen(this.selfMuted, this.deafened);
  };

  toggleDeafen = () => {
    return this.setDeafened(!this.deafened);
  };

  setDeafened = (deafened: boolean, options?: { silent?: boolean }) => {
    if (this.deafened === deafened) return;
    this.deafened = deafened;
    const call = this.current;
    if (call) {
      call.speakingMonitor?.setSuppressed(this.isLocalSpeakingSuppressed(call));
    }
    this.update(this.view);
    if (call && call.connected) this.syncRoomState(call);
    if (!options?.silent) {
      void this.sounds?.play(deafened ? "deafen" : "undeafen");
    }
    if (call) this.syncDeafened(call);
    return call?.audio.setMuteDeafen(this.selfMuted, this.deafened);
  };

  private syncDeafened(call: Call) {
    const { signal } = call.scope;
    const deafened = this.deafened;
    if (signal.aborted || this.view.phase !== "connected" || call.deafenSync
        || call.deafenedOnServer === deafened) return;
    call.deafenSync = publishVoiceDeafened(this.profile, this.token, call.channelId, deafened, signal)
      .then(() => { call.deafenedOnServer = deafened; })
      .catch((error: unknown) => {
        call.deafenedOnServer = error instanceof HttpError && error.status < 500 ? deafened : undefined;
      })
      .finally(() => {
        call.deafenSync = undefined;
        if (deafened !== this.deafened) this.syncDeafened(call);
      });
  }

  refreshDevices = async () => {
    if (this.current) {
      await this.current.audio.refreshDevices();
      return;
    }
    const revision = ++this.deviceRevision;
    this.outputSelectable = canSelectAudioOutput();
    try {
      const devices = await Room.getLocalDevices(undefined, false);
      if (this.current || revision !== this.deviceRevision) return;
      this.inputs = audioDeviceChoices(devices, "audioinput");
      this.outputs = audioDeviceChoices(devices, "audiooutput");
      this.deviceError = undefined;
      let changed = false;
      if (!this.inputs.some(({ id }) => id === this.devices.input)) {
        this.devices = { ...this.devices, input: DEFAULT_AUDIO_DEVICE };
        changed = true;
      }
      if (!this.outputSelectable || !this.outputs.some(({ id }) => id === this.devices.output)) {
        if (this.devices.output !== DEFAULT_AUDIO_DEVICE) {
          this.devices = { ...this.devices, output: DEFAULT_AUDIO_DEVICE };
          changed = true;
        }
      }
      if (changed) {
        saveDevices(this.devices);
        this.sounds?.setOutputDevice(this.devices.output);
      }
      this.update(this.view);
    } catch {
      if (!this.current && revision === this.deviceRevision) {
        this.deviceError = "Не удалось получить список аудиоустройств.";
        this.update(this.view);
      }
    }
  };

  selectAudio = (kind: DeviceKind, id: string) => {
    if (kind === "audiooutput" && !this.outputSelectable) return;
    const list = kind === "audioinput" ? this.inputs : this.outputs;
    if (id !== DEFAULT_AUDIO_DEVICE && !list.some((device) => device.id === id)) return;
    this.devices = kind === "audioinput"
      ? { ...this.devices, input: id }
      : { ...this.devices, output: id };
    saveDevices(this.devices);
    if (kind === "audiooutput") this.sounds?.setOutputDevice(id);
    this.update(this.view);
    return this.current?.audio.select(kind, id);
  };

  setVolume = (kind: keyof VolumeLevels, value: number) => {
    if (!Number.isInteger(value) || value < 0 || value > 100) return;
    this.volumes = { ...this.volumes, [kind]: value };
    try {
      localStorage.setItem(volumeStorageKey, JSON.stringify(this.volumes));
      this.volumeStorageError = false;
    } catch {
      this.volumeStorageError = true;
    }
    this.current?.audio.setVolumes(this.volumes);
    if (this.current && kind === "microphone") {
      this.current.speakingMonitor?.setSuppressed(this.isLocalSpeakingSuppressed(this.current));
      if (this.current.connected) this.syncRoomState(this.current);
    }
    this.update(this.view);
  };

  getParticipantVolume(userId: string): number {
    return Math.min(this.participantVolumes.get(userId) ?? 100, this.participantVolumeMax);
  }

  setParticipantVolume(userId: string, value: number) {
    if (!validParticipantVolume(value) || value > this.participantVolumeMax) return;
    if (value === 100) this.participantVolumes.delete(userId);
    else this.participantVolumes.set(userId, value);
    try {
      localStorage.setItem(this.participantVolumeStorageKey, JSON.stringify(Object.fromEntries(this.participantVolumes)));
      this.participantVolumeStorageError = false;
    } catch {
      this.participantVolumeStorageError = true;
    }
    this.current?.audio.refreshPlayback(userId);
    this.update(this.view);
  }

  selectNoiseSuppression = (mode: NoiseSuppressionMode) => {
    if (this.view.phase !== "idle" && this.view.phase !== "connected") return;
    this.noiseSuppression = mode;
    this.noiseSuppressionStorageError = !saveNoiseSuppression(mode);
    this.update(this.view);
    return this.current?.audio.selectNoiseSuppression(mode);
  };

  private isLocalSpeakingSuppressed(call: Call, audioMuted?: boolean): boolean {
    return this.selfMuted || this.deafened || Boolean(audioMuted ?? call.microphone?.isMuted)
      || this.volumes.microphone === 0;
  }

  private participantUserId(participant: Participant | undefined, isLocal: boolean): string | undefined {
    const metadata = participant?.metadata?.trim();
    if (metadata) return metadata;
    if (isLocal && this.selfId) return this.selfId;
    return participant?.identity || undefined;
  }

  private attachParticipantListeners(call: Call, participant: Participant, isLocal: boolean) {
    const key = isLocal ? LOCAL_SPEAKER_KEY : participant.identity;
    if (!key || call.participantCleanups.has(key) || typeof participant.on !== "function") return;
    if (participant.isSpeaking) call.activeSpeakers.add(key);
    const onSpeaking = (speaking: boolean) => {
      if (call.scope.signal.aborted) return;
      if (speaking) call.activeSpeakers.add(key);
      else call.activeSpeakers.delete(key);
      this.syncRoomState(call);
    };
    participant.on(ParticipantEvent.IsSpeakingChanged, onSpeaking);
    call.participantCleanups.set(key, () => {
      participant.off?.(ParticipantEvent.IsSpeakingChanged, onSpeaking);
    });
  }

  private watchLocalScreenTrack(call: Call, track: LocalVideoTrack) {
    const mediaTrack = track.mediaStreamTrack;
    if (!mediaTrack || call.screenTrackCleanups.has(mediaTrack) || typeof mediaTrack.addEventListener !== "function") {
      return;
    }
    const onEnded = () => {
      call.screenTrackCleanups.delete(mediaTrack);
      if (call.scope.signal.aborted || this.current !== call) return;
      call.screenShareError = undefined;
      track.stop?.();
      this.stopLocalScreenShareAudio(call);
      void Promise.resolve(call.room.localParticipant?.setScreenShareEnabled?.(false)).catch(() => undefined);
      this.stopLocalScreenShareTracks(call);
      this.syncRoomState(call, true);
    };
    mediaTrack.addEventListener("ended", onEnded, { once: true });
    call.screenTrackCleanups.set(mediaTrack, () => {
      mediaTrack.removeEventListener("ended", onEnded);
    });
  }

  private stopLocalScreenShareAudio(call: Call) {
    for (const publication of participantPublications(call.room.localParticipant)) {
      if (publication.source === Track.Source.ScreenShareAudio) {
        publication.track?.stop?.();
        if (publication.track && typeof call.room.localParticipant?.unpublishTrack === "function") {
          void call.room.localParticipant.unpublishTrack(publication.track as LocalAudioTrack).catch(() => undefined);
        }
      }
    }
  }

  private stopLocalScreenShareTracks(call: Call) {
    for (const cleanup of call.screenTrackCleanups.values()) cleanup();
    call.screenTrackCleanups.clear();
    for (const publication of participantPublications(call.room.localParticipant)) {
      if (publication.source === Track.Source.ScreenShare || publication.source === Track.Source.ScreenShareAudio) {
        publication.track?.stop?.();
      }
    }
  }

  private syncRoomState(call: Call, force = false) {
    if (call.scope.signal.aborted || this.current !== call) return;
    const { room } = call;
    const byUser = new Map<string, RoomParticipantState>();
    const screenShares: ScreenShareStream[] = [];
    const screenSharingUserIds = new Set<string>();
    const activeLocalTracks = new Set<MediaStreamTrack>();
    let localScreenSharing = false;

    const local = room.localParticipant;
    if (call.connected && local) {
      const localUserId = this.participantUserId(local, true);
      const localPubs = participantPublications(local);
      const localScreenPub = localPubs.find((pub) => pub.source === Track.Source.ScreenShare && !pub.isMuted);
      const localScreenTrack = localScreenPub?.track;
      const localMediaTrack = localScreenTrack?.mediaStreamTrack;
      const localScreenActive = Boolean(
        localScreenPub && localScreenTrack && isVideoTrack(localScreenTrack)
        && localMediaTrack?.readyState !== "ended",
      );
      if (localScreenActive && localScreenTrack && isVideoTrack(localScreenTrack)) {
        localScreenSharing = true;
        if (localMediaTrack) {
          activeLocalTracks.add(localMediaTrack);
          this.watchLocalScreenTrack(call, localScreenTrack as LocalVideoTrack);
        }
        const localScreenAudioPub = localPubs.find(
          (pub) => pub.source === Track.Source.ScreenShareAudio && !pub.isMuted && Boolean(pub.track),
        );
        const userId = localUserId ?? LOCAL_SPEAKER_KEY;
        screenSharingUserIds.add(userId);
        screenShares.push({
          id: `local:${localScreenPub?.trackSid || "screen"}`,
          participantIdentity: local.identity || LOCAL_SPEAKER_KEY,
          userId,
          name: local.name,
          isLocal: true,
          track: localScreenTrack as LocalVideoTrack,
          hasAudio: Boolean(localScreenAudioPub),
        });
      }
      if (localUserId) {
        const localMuted = this.selfMuted || this.deafened || Boolean(call.microphone?.isMuted);
        const suppressed = this.isLocalSpeakingSuppressed(call, localMuted);
        const speaking = this.view.phase === "connected" && !suppressed && (
          call.localAudioSpeaking || call.activeSpeakers.has(LOCAL_SPEAKER_KEY) || Boolean(local.isSpeaking)
        );
        byUser.set(localUserId, {
          userId: localUserId,
          name: local.name,
          microphoneMuted: localMuted,
          deafened: this.deafened,
          screenSharing: localScreenActive,
          speaking,
          isLocal: true,
        });
      }
    }

    for (const [track, cleanup] of call.screenTrackCleanups) {
      if (!activeLocalTracks.has(track)) {
        cleanup();
        call.screenTrackCleanups.delete(track);
      }
    }

    if (call.connected && room.remoteParticipants) {
      for (const participant of room.remoteParticipants.values()) {
        const userId = this.participantUserId(participant, false);
        const pubs = participantPublications(participant);
        const micPubs = pubs.filter((pub) => pub.source === Track.Source.Microphone);
        const microphoneMuted = micPubs.length > 0 && micPubs.every((pub) => pub.isMuted);
        const deafened = participant.attributes?.[DEAFENED_ATTRIBUTE] === "true";
        const screenPub = pubs.find((pub) => pub.source === Track.Source.ScreenShare && !pub.isMuted);
        const screenSharing = Boolean(screenPub);
        const speaking = this.view.phase === "connected" && !microphoneMuted && (
          call.activeSpeakers.has(participant.identity) || Boolean(participant.isSpeaking)
        );
        if (screenSharing && userId) {
          screenSharingUserIds.add(userId);
        }
        if (screenPub?.track && isVideoTrack(screenPub.track)) {
          const audioPub = pubs.find(
            (pub) => pub.source === Track.Source.ScreenShareAudio && !pub.isMuted && Boolean(pub.track),
          );
          screenShares.push({
            id: `${participant.identity}:${screenPub.trackSid || "screen"}`,
            participantIdentity: participant.identity,
            userId: userId ?? participant.identity,
            name: participant.name,
            isLocal: false,
            track: screenPub.track as RemoteVideoTrack,
            hasAudio: Boolean(audioPub),
          });
        }
        if (userId) {
          const existing = byUser.get(userId);
          if (existing) {
            existing.microphoneMuted = existing.microphoneMuted && microphoneMuted;
            existing.deafened = existing.deafened && deafened;
            existing.screenSharing = existing.screenSharing || screenSharing;
            existing.speaking = existing.speaking || speaking;
          } else {
            byUser.set(userId, {
              userId,
              name: participant.name,
              microphoneMuted,
              deafened,
              screenSharing,
              speaking,
              isLocal: false,
            });
          }
        }
      }
    }

    const roomParticipants = Array.from(byUser.values());
    const speakingUserIds = new Set<string>();
    for (const participant of roomParticipants) {
      if (participant.speaking) speakingUserIds.add(participant.userId);
    }

    const changed = force
      || this.view.screenSharing !== localScreenSharing
      || this.view.screenShareBusy !== call.screenShareBusy
      || this.view.screenShareError !== call.screenShareError
      || !sameStringSet(this.view.speakingUserIds, speakingUserIds)
      || !sameStringSet(this.view.screenSharingUserIds, screenSharingUserIds)
      || !sameRoomParticipants(this.view.roomParticipants, roomParticipants)
      || !sameScreenShares(this.view.screenShares, screenShares);

    if (changed) {
      this.update({
        ...this.view,
        speakingUserIds,
        roomParticipants,
        screenSharing: localScreenSharing,
        screenShareBusy: call.screenShareBusy,
        screenShareError: call.screenShareError,
        screenSharingUserIds,
        screenShares,
      });
    }
  }

  private async end(call: Call, error?: string, silent = false) {
    if (this.current !== call) return;
    if (call.scope.signal.aborted) {
      await this.ending;
      return;
    }
    const run = (async () => {
      const wasConnected = call.connected;
      call.scope.abort();
      clearInterval(call.stats);
      call.speakingMonitor?.stop();
      call.speakingMonitor = undefined;
      for (const cleanup of call.participantCleanups.values()) cleanup();
      call.participantCleanups.clear();
      this.stopLocalScreenShareTracks(call);
      call.activeSpeakers.clear();
      call.localAudioSpeaking = false;
      call.microphone?.stop();
      call.audio.stop();
      this.update({ ...IDLE, channelId: call.channelId, phase: "leaving" });
      if (wasConnected && !silent) {
        void this.sounds?.play("voice_disconnect");
      }
      await call.room.disconnect().catch(() => undefined);
      if (this.current === call) this.current = undefined;
      this.update(error ? { ...IDLE, phase: "idle", channelId: call.channelId, error } : IDLE);
    })();
    this.ending = run;
    try {
      await run;
    } finally {
      if (this.ending === run) this.ending = undefined;
    }
  }

  private async refreshStats(call: Call) {
    try {
      const stats = await call.microphone?.getRTCStatsReport();
      if (!call.scope.signal.aborted && this.view.phase === "connected") {
        const ice = selectedIcePair(stats);
        const pingMs = connectionPingMs(stats);
        if (ice !== this.view.ice || pingMs !== this.view.pingMs) {
          this.update({ ...this.view, ice, pingMs });
        }
      }
    } catch {
      // Stats may be unavailable while a peer connection is being replaced.
    }
  }

  private composeView(view: CallView) {
    const muted = view.audio ? view.audio.muted : (this.selfMuted || this.deafened);
    const deafened = view.audio ? view.audio.deafened : this.deafened;
    return {
      ...view,
      muted,
      deafened,
      input: view.audio ? view.audio.input : this.devices.input,
      output: view.audio ? view.audio.output : this.devices.output,
      inputs: view.audio ? view.audio.inputs : this.inputs,
      outputs: view.audio ? view.audio.outputs : this.outputs,
      outputSelectable: view.audio ? view.audio.outputSelectable : this.outputSelectable,
      deviceError: view.audio ? undefined : this.deviceError,
      noiseSuppression: this.noiseSuppression,
      noiseSuppressionStorageError: this.noiseSuppressionStorageError,
      volumes: this.volumes,
      volumeStorageError: this.volumeStorageError,
      participantVolumeStorageError: this.participantVolumeStorageError,
    };
  }

  private update(view: CallView) {
    this.view = this.composeView(view);
    for (const listener of this.listeners) listener();
  }
}
