import {
  isAudioTrack, isVideoTrack, ParticipantEvent, Room, RoomEvent, setLogLevel, Track, TrackEvent, VideoPreset,
} from "livekit-client";
import type {
  LocalAudioTrack, LocalVideoTrack, Participant, RemoteParticipant, RemoteTrackPublication, RemoteVideoTrack,
  ScreenShareCaptureOptions, TrackPublication, TrackPublishOptions,
} from "livekit-client";
import {
  HttpError, publishScreenShareMeta, publishScreenSharePreview, publishScreenShareWatching, publishVoiceDeafened,
  screenPreviewTypes, screenShareToken, voiceToken,
} from "../../api/client";
import {
  MAX_SCREEN_SHARE_PREVIEW_BYTES, MAX_SCREEN_SHARE_QUALITY_LENGTH, MAX_SCREEN_SHARE_TITLE_LENGTH,
} from "../../generated/protocol";
import type { ServerProfile, VoiceScreenMetaRequest, VoiceSnapshot } from "../../generated/protocol";
import {
  onScreenShareNotice, onScreenSharePreview, pickScreenShare, startScreenShare, stopScreenShare,
  supportsNativeScreenShare,
} from "../../native/desktop";
import type { SoundPlayer } from "../sound-effects";
import {
  audioDeviceChoices, canMixRemoteAudio, canSelectAudioOutput, DEFAULT_AUDIO_DEVICE, defaultStreamAudio, defaultVolumes,
  MAX_PARTICIPANT_VOLUME, VoiceAudio,
} from "./audio";
import type { AudioDevice, AudioView, DeviceKind, StreamAudioSettings, VolumeLevels } from "./audio";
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
  isNativePreview: boolean;
  viewing: boolean;
  track?: LocalVideoTrack | RemoteVideoTrack;
  hasAudio: boolean;
  audio: StreamAudioSettings;
};

export type LocalScreenShareMeta = {
  title?: string;
  quality?: string;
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
  screenSharePickerOpen: boolean;
  screenShareError?: string;
  screenShareNotice?: string;
  screenSharingUserIds: ReadonlySet<string>;
  screenShares: readonly ScreenShareStream[];
  localScreenShareMeta?: LocalScreenShareMeta;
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
  watchingOnServer?: string;
  watchingSync?: Promise<void>;
  speakingMonitor?: LocalVoiceActivityMonitor;
  localAudioSpeaking: boolean;
  activeSpeakers: Set<string>;
  participantCleanups: Map<string, () => void>;
  screenTrackCleanups: Map<object, () => void>;
  stoppedScreenTracks: WeakSet<object>;
  endedPublications: WeakSet<object>;
  disconnectedIdentities: Set<string>;
  watchedStreams: Set<string>;
  pausedVideoPublications: WeakSet<RemoteTrackPublication>;
  streamAudio: Map<string, StreamAudioSettings>;
  screenShareBusy: boolean;
  screenSharePickerOpen: boolean;
  screenShareError?: string;
  screenShareNotice?: string;
  localScreenShareMeta?: LocalScreenShareMeta;
  nativeScreenShare?: { id: string; publishing: boolean; meta: VoiceScreenMetaRequest };
  knownStreamViewers: Set<string> | null;
  browserPreviewStop?: () => void;
  previewUpload?: { inFlight: boolean; pending?: Blob };
};

const SCREEN_PREVIEW_INTERVAL_MS = 12_000;
const SCREEN_PREVIEW_MAX_WIDTH = 320;
const SCREEN_PREVIEW_MAX_HEIGHT = 180;
const SCREEN_PREVIEW_MAX_BYTES = Math.min(64 * 1024, MAX_SCREEN_SHARE_PREVIEW_BYTES);

export function sanitizeScreenTitle(raw?: string): string {
  if (!raw) return "Экран";
  const cleaned = Array.from(raw, (ch) => {
    const code = ch.charCodeAt(0);
    return code < 32 || code === 127 ? " " : ch;
  }).join("").replace(/\s+/g, " ").trim();
  if (!cleaned) return "Экран";
  return Array.from(cleaned).slice(0, MAX_SCREEN_SHARE_TITLE_LENGTH).join("");
}

export function formatDisplayMediaQuality(track?: MediaStreamTrack): string | undefined {
  const settings = track?.getSettings?.();
  if (!settings) return undefined;
  const parts: string[] = [];
  if (typeof settings.height === "number" && Number.isFinite(settings.height) && settings.height > 0) {
    parts.push(`${Math.round(settings.height)}p`);
  }
  if (typeof settings.frameRate === "number" && Number.isFinite(settings.frameRate) && settings.frameRate > 0) {
    parts.push(`${Math.round(settings.frameRate)} fps`);
  }
  if (parts.length === 0) return undefined;
  return parts.join(" · ").slice(0, MAX_SCREEN_SHARE_QUALITY_LENGTH);
}

function decodeBase64Blob(base64: string, mime: string): Blob | undefined {
  const normalized = mime.split(";", 1)[0].trim().toLowerCase();
  if (!screenPreviewTypes.includes(normalized)) return undefined;
  try {
    const binary = atob(base64);
    if (binary.length === 0 || binary.length > MAX_SCREEN_SHARE_PREVIEW_BYTES) return undefined;
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: normalized });
  } catch {
    return undefined;
  }
}

const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_PARTICIPANTS: readonly RoomParticipantState[] = [];
const EMPTY_STREAMS: readonly ScreenShareStream[] = [];
const LOCAL_SPEAKER_KEY = "__local__";
const DEAFENED_ATTRIBUTE = "xeoncraft.deafened";
const SCREEN_PARTICIPANT_PREFIX = "screen:";

function isScreenParticipant(participant: Participant): boolean {
  return Boolean(participant.identity?.startsWith(SCREEN_PARTICIPANT_PREFIX));
}

function isOwnScreenParticipant(room: Room, participant: Participant): boolean {
  return participant.identity === `${SCREEN_PARTICIPANT_PREFIX}${room.localParticipant.identity}`;
}

function hasScreenOwner(call: Call, participant: RemoteParticipant): boolean {
  if (!isScreenParticipant(participant)) return true;
  if (isOwnScreenParticipant(call.room, participant)) return Boolean(call.nativeScreenShare?.publishing);
  const identity = participant.identity.slice(SCREEN_PARTICIPANT_PREFIX.length);
  return call.room.remoteParticipants?.has(identity) === true
    && !call.disconnectedIdentities.has(identity);
}

function isOwnScreenStreamId(room: Room, streamId: string): boolean {
  const identity = room.localParticipant?.identity;
  return Boolean(identity && streamId.startsWith(`${SCREEN_PARTICIPANT_PREFIX}${identity}:`));
}

function screenStreamId(participant: Participant, publication: TrackPublication): string {
  return `${participant.identity}:${publication.trackSid}`;
}

function remoteScreenPublication(call: Call, participant: RemoteParticipant): RemoteTrackPublication | undefined {
  for (const publication of participant.trackPublications?.values() ?? []) {
    if (publication.source === Track.Source.ScreenShare && !call.endedPublications.has(publication)) {
      return publication;
    }
  }
}
const SCREEN_SHARE_RESOLUTION = { width: 1920, height: 1080, frameRate: 30 } as const;
const SCREEN_SHARE_CAPTURE_AUDIO: ScreenShareCaptureOptions = {
  audio: true,
  systemAudio: "include",
  selfBrowserSurface: "exclude",
  surfaceSwitching: "include",
  contentHint: "detail",
  resolution: SCREEN_SHARE_RESOLUTION,
};
const SCREEN_SHARE_CAPTURE_VIDEO_ONLY: ScreenShareCaptureOptions = {
  audio: false,
  selfBrowserSurface: "exclude",
  surfaceSwitching: "include",
  contentHint: "detail",
  resolution: SCREEN_SHARE_RESOLUTION,
};
const SCREEN_SHARE_PUBLISH_OPTIONS: TrackPublishOptions = {
  simulcast: true,
  videoCodec: "vp8",
  degradationPreference: "balanced",
  screenShareEncoding: {
    maxBitrate: 3_500_000,
    maxFramerate: 30,
  },
  screenShareSimulcastLayers: [
    new VideoPreset(1280, 720, 800_000, 15),
  ],
};

type VideoTrackLike = {
  mediaStreamTrack?: MediaStreamTrack;
  attachedElements?: HTMLMediaElement[];
  detach?: () => HTMLMediaElement[];
  on?: (event: TrackEvent, listener: () => void) => unknown;
  off?: (event: TrackEvent, listener: () => void) => unknown;
};

function detachVideoTrack(track: unknown): void {
  if (!track || typeof track !== "object") return;
  const video = track as VideoTrackLike;
  const elements = new Set<HTMLMediaElement>(video.attachedElements ?? []);
  try {
    const detached = video.detach?.();
    if (Array.isArray(detached)) {
      for (const element of detached) elements.add(element);
    }
  } catch {
    // Ignore detach errors on already-disposed tracks.
  }
  for (const element of elements) {
    try { element.pause?.(); } catch { /* ignore */ }
    element.srcObject = null;
  }
}

const IDLE: CallView = {
  phase: "idle",
  speakingUserIds: EMPTY_SET,
  roomParticipants: EMPTY_PARTICIPANTS,
  screenSharing: false,
  screenShareBusy: false,
  screenSharePickerOpen: false,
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
      || a.isNativePreview !== b.isNativePreview
      || a.viewing !== b.viewing
      || a.track !== b.track
      || a.hasAudio !== b.hasAudio
      || a.audio !== b.audio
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
  private videoVisible = false;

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
    this.sounds?.setOutputVolume(this.volumes.output);
  }

  getView = () => this.view;

  hasOtherSessionInRoom() {
    const call = this.current;
    if (!call || !this.selfId) return false;
    for (const participant of call.room.remoteParticipants?.values() ?? []) {
      if (!call.disconnectedIdentities.has(participant.identity) && !isScreenParticipant(participant)
        && this.participantUserId(participant, false) === this.selfId) return true;
    }
    return false;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  async join(channelId: string) {
    if (this.current && this.current.channelId === channelId && !this.current.scope.signal.aborted) {
      return;
    }
    const generation = ++this.joinGeneration;
    const ending = this.current ? this.end(this.current, undefined, true) : this.ending;
    if (ending) {
      if (generation === this.joinGeneration) {
        this.update({ ...IDLE, phase: "joining", channelId });
      }
      await ending;
    }
    if (generation !== this.joinGeneration || this.current) return;

    setLogLevel("silent");
    let room: Room;
    try {
      room = new Room({
        disconnectOnPageLeave: true,
        webAudioMix: this.webAudioMix,
        adaptiveStream: { pixelDensity: "screen" },
        dynacast: true,
      });
    } catch (error) {
      this.update({ ...IDLE, channelId, error: callError(error) });
      return;
    }
    const scope = new AbortController();
    const { signal } = scope;
    const noiseSuppression = this.noiseSuppression;
    const streamAudio = new Map<string, StreamAudioSettings>();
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
        streamAudio,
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
      stoppedScreenTracks: new WeakSet(),
      endedPublications: new WeakSet(),
      disconnectedIdentities: new Set(),
      watchedStreams: new Set(),
      pausedVideoPublications: new WeakSet(),
      streamAudio,
      screenShareBusy: false,
      screenSharePickerOpen: false,
      knownStreamViewers: null,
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
      .on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
        if (signal.aborted) return;
        if (isVideoTrack(track)) {
          call.stoppedScreenTracks.delete(track);
          if (track.mediaStreamTrack) call.stoppedScreenTracks.delete(track.mediaStreamTrack);
        }
        if (!call.endedPublications.has(publication)) this.syncParticipantSubscriptions(call, participant);
        if (call.connected) this.syncRoomState(call, true);
      })
      .on(RoomEvent.TrackUnsubscribed, (track) => {
        if (isAudioTrack(track)) audio.detach(track);
        if (isVideoTrack(track)) {
          call.stoppedScreenTracks.add(track);
          if (track.mediaStreamTrack) call.stoppedScreenTracks.add(track.mediaStreamTrack);
          detachVideoTrack(track);
          this.cleanupScreenTrackWatcher(call, track);
        }
        if (!signal.aborted && call.connected) this.syncRoomState(call, true);
      })
      .on(RoomEvent.TrackPublished, (_publication, participant) => {
        if (signal.aborted) return;
        this.syncParticipantSubscriptions(call, participant);
        if (call.connected) this.syncRoomState(call, true);
      })
      .on(RoomEvent.TrackUnpublished, (publication, participant) => {
        if (signal.aborted) return;
        if (publication) {
          call.endedPublications.add(publication);
          if (publication.track && isVideoTrack(publication.track)) {
            call.stoppedScreenTracks.add(publication.track);
            if (publication.track.mediaStreamTrack) {
              call.stoppedScreenTracks.add(publication.track.mediaStreamTrack);
            }
            detachVideoTrack(publication.track);
            this.cleanupScreenTrackWatcher(call, publication.track);
          }
          if (publication.source === Track.Source.ScreenShare) this.pruneEndedStreamsAfterEvents(call);
        }
        if (participant) this.syncParticipantSubscriptions(call, participant);
        if (call.connected) this.syncRoomState(call, true);
      })
      .on(RoomEvent.LocalTrackPublished, (publication) => {
        if (publication) {
          call.endedPublications.delete(publication);
          if (publication.track) {
            call.stoppedScreenTracks.delete(publication.track);
            if (publication.track.mediaStreamTrack) {
              call.stoppedScreenTracks.delete(publication.track.mediaStreamTrack);
            }
          }
        }
        if (!signal.aborted && call.connected) this.syncRoomState(call, true);
      })
      .on(RoomEvent.LocalTrackUnpublished, (publication) => {
        if (signal.aborted) return;
        if (publication) {
          call.endedPublications.add(publication);
          if (publication.track && isVideoTrack(publication.track)) {
            call.stoppedScreenTracks.add(publication.track);
            if (publication.track.mediaStreamTrack) {
              call.stoppedScreenTracks.add(publication.track.mediaStreamTrack);
            }
            detachVideoTrack(publication.track);
            this.cleanupScreenTrackWatcher(call, publication.track);
          }
        }
        if (publication?.source === Track.Source.ScreenShare) {
          call.screenShareError = undefined;
          call.screenShareNotice = undefined;
          this.stopLocalScreenShareAudio(call);
        }
        if (call.connected) this.syncRoomState(call, true);
      })
      .on(RoomEvent.TrackMuted, () => {
        if (!signal.aborted && call.connected) this.syncRoomState(call, true);
      })
      .on(RoomEvent.TrackUnmuted, () => {
        if (!signal.aborted && call.connected) this.syncRoomState(call, true);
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
        if (participant.identity) call.disconnectedIdentities.delete(participant.identity);
        this.attachParticipantListeners(call, participant, false);
        this.syncParticipantSubscriptions(call, participant);
        this.syncScreenPublisherSubscriptions(call, participant);
        this.syncRoomState(call);
        this.syncWatching(call);
        if (this.view.phase !== "connected" || isScreenParticipant(participant)) return;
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
          call.disconnectedIdentities.add(participant.identity);
          call.activeSpeakers.delete(participant.identity);
          call.participantCleanups.get(participant.identity)?.();
          call.participantCleanups.delete(participant.identity);
        }
        for (const pub of participantPublications(participant)) {
          call.endedPublications.add(pub);
          if (pub.track && isVideoTrack(pub.track)) {
            call.stoppedScreenTracks.add(pub.track);
            if (pub.track.mediaStreamTrack) call.stoppedScreenTracks.add(pub.track.mediaStreamTrack);
            detachVideoTrack(pub.track);
            this.cleanupScreenTrackWatcher(call, pub.track);
          }
        }
        this.syncScreenPublisherSubscriptions(call, participant);
        this.pruneEndedStreamsAfterEvents(call);
        this.syncRoomState(call, true);
        this.syncWatching(call);
        if (this.view.phase !== "connected" || isScreenParticipant(participant)) return;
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
            call.disconnectedIdentities.clear();
            for (const [identity, participant] of room.remoteParticipants.entries()) {
              call.knownParticipants.add(identity);
              this.attachParticipantListeners(call, participant, false);
            }
            this.pruneEndedStreams(call);
            this.syncRemoteSubscriptions(call);
            this.syncRoomState(call, true);
          });
          void audio.reconnect();
          void this.refreshStats(call);
          void Promise.resolve(call.deafenSync).then(() => {
            call.deafenedOnServer = undefined;
            this.syncDeafened(call);
          });
          void Promise.resolve(call.watchingSync).then(() => {
            call.watchingOnServer = undefined;
            this.syncWatching(call);
          });
          if (call.nativeScreenShare?.publishing) {
            this.sendScreenShareMeta(call, call.nativeScreenShare.meta);
          } else if (call.localScreenShareMeta) {
            this.sendScreenShareMeta(call, {
              title: call.localScreenShareMeta.title,
              quality: call.localScreenShareMeta.quality,
              has_audio: call.localScreenShareMeta.hasAudio,
            });
          }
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
      await room.connect(signaling.toString(), grant.token, { autoSubscribe: false });
      signal.throwIfAborted();
      this.syncRemoteSubscriptions(call);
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
      this.syncRemoteSubscriptions(call);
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
      this.syncWatching(call);
      call.stats = setInterval(() => {
        this.syncDeafened(call);
        this.syncWatching(call);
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

  leave = () => this.stop(false);

  dispose = () => this.stop(true);

  private async stop(silent: boolean) {
    this.joinGeneration++;
    if (this.ending && this.view.phase === "joining") {
      this.update(IDLE);
    }
    if (this.current) await this.end(this.current, undefined, silent);
    else await this.ending;
  }

  play = async () => {
    await this.current?.room.startAudio().catch(() => undefined);
  };

  setScreenVideoVisible(visible: boolean) {
    if (this.videoVisible === visible) return;
    this.videoVisible = visible;
    const call = this.current;
    if (!call?.connected || call.scope.signal.aborted) return;
    this.syncRemoteSubscriptions(call);
    this.syncRoomState(call);
  }

  setStreamViewing(id: string, viewing: boolean) {
    const call = this.current;
    if (!call?.connected || call.scope.signal.aborted) return;
    const stream = this.view.screenShares.find((entry) => entry.id === id);
    if (!stream || (stream.isLocal && !stream.isNativePreview) || stream.viewing === viewing) return;
    if (viewing) call.watchedStreams.add(id);
    else call.watchedStreams.delete(id);
    this.syncRemoteSubscriptions(call);
    this.syncRoomState(call);
    this.syncWatching(call);
    if (!stream.isLocal) {
      void this.sounds?.play(viewing ? "stream_viewer_join" : "stream_viewer_leave");
    }
  }

  setStreamVolume(id: string, volume: number, previousVolume?: number) {
    if (!validParticipantVolume(volume) || volume > this.participantVolumeMax) return;
    const stream = this.view.screenShares.find((entry) => entry.id === id);
    if (!stream?.viewing || stream.isLocal) return;
    if (volume === 0) {
      const saved = previousVolume !== undefined && validParticipantVolume(previousVolume) && previousVolume > 0
        ? Math.min(previousVolume, this.participantVolumeMax)
        : stream.audio.volume > 0
          ? stream.audio.volume
          : stream.audio.previousVolume;
      this.updateStreamAudio(id, { volume: 0, muted: true, previousVolume: saved });
    } else {
      this.updateStreamAudio(id, { volume, muted: false, previousVolume: undefined });
    }
  }

  setStreamMuted(id: string, muted: boolean) {
    const stream = this.view.screenShares.find((entry) => entry.id === id);
    if (!stream?.viewing || stream.isLocal) return;
    if (muted) {
      const saved = stream.audio.volume > 0
        ? stream.audio.volume
        : stream.audio.previousVolume;
      this.updateStreamAudio(id, { volume: 0, muted: true, previousVolume: saved });
    } else {
      const restored = stream.audio.previousVolume && stream.audio.previousVolume > 0
        ? stream.audio.previousVolume
        : stream.audio.volume > 0
          ? stream.audio.volume
          : 100;
      this.updateStreamAudio(id, {
        volume: Math.min(restored, this.participantVolumeMax),
        muted: false,
        previousVolume: undefined,
      });
    }
  }

  private updateStreamAudio(id: string, patch: Partial<StreamAudioSettings>) {
    const call = this.current;
    if (!call?.connected || call.scope.signal.aborted) return;
    const stream = this.view.screenShares.find((entry) => entry.id === id);
    if (!stream?.viewing || stream.isLocal) return;
    call.streamAudio.set(id, { ...stream.audio, ...patch });
    call.audio.refreshPlayback("screen", id);
    this.syncRoomState(call);
  }

  toggleScreenShare = () => {
    return this.setScreenShareEnabled(!this.view.screenSharing);
  };

  setScreenShareEnabled = async (enabled: boolean) => {
    const call = this.current;
    if (!call || call.scope.signal.aborted) return;
    if (enabled && this.view.phase !== "connected") return;
    if (!enabled && !call.connected) return;
    if (call.screenShareBusy && enabled) return;
    if (supportsNativeScreenShare()) {
      if (enabled) {
        await this.startNativeScreenShare(call);
      } else if (call.nativeScreenShare) {
        await stopScreenShare(call.nativeScreenShare.id).catch(() => undefined);
      }
      return;
    }
    call.screenShareBusy = true;
    call.screenShareError = undefined;
    call.screenShareNotice = undefined;
    this.update({
      ...this.view,
      screenShareBusy: true,
      screenShareError: undefined,
      screenShareNotice: undefined,
    });
    try {
      if (enabled) {
        if (!navigator.mediaDevices?.getDisplayMedia) {
          throw new Error("Display capture API unavailable");
        }
        try {
          await call.room.localParticipant.setScreenShareEnabled(
            true,
            SCREEN_SHARE_CAPTURE_AUDIO,
            SCREEN_SHARE_PUBLISH_OPTIONS,
          );
        } catch (error) {
          if (call.scope.signal.aborted || isScreenShareCancelled(error)) {
            throw error;
          }
          await call.room.localParticipant.setScreenShareEnabled(
            true,
            SCREEN_SHARE_CAPTURE_VIDEO_ONLY,
            SCREEN_SHARE_PUBLISH_OPTIONS,
          );
        }
        if (!call.scope.signal.aborted && this.current === call) {
          this.startBrowserScreenSharePreview(call);
        }
      } else {
        await this.stopLocalScreenShare(call);
      }
    } catch (error) {
      if (!call.scope.signal.aborted && enabled) {
        call.screenShareError = screenShareErrorMessage(error);
      }
    } finally {
      call.screenShareBusy = false;
      if (!call.scope.signal.aborted && this.current === call) {
        this.syncRoomState(call, true);
      }
    }
  };

  private async startNativeScreenShare(call: Call) {
    if (call.nativeScreenShare) return;
    const share: { id: string; publishing: boolean; meta: VoiceScreenMetaRequest } = {
      id: crypto.randomUUID(),
      publishing: false,
      meta: { has_audio: false },
    };
    call.nativeScreenShare = share;
    call.screenShareBusy = true;
    call.screenSharePickerOpen = true;
    call.screenShareError = undefined;
    call.screenShareNotice = undefined;
    this.syncRoomState(call);
    let unlistenNotice: (() => void) | undefined;
    let unlistenPreview: (() => void) | undefined;
    try {
      let selection: Awaited<ReturnType<typeof pickScreenShare>>;
      try {
        selection = await pickScreenShare(share.id);
      } finally {
        call.screenSharePickerOpen = false;
        this.syncRoomState(call);
      }
      if (!selection) return;
      share.meta = {
        title: selection.title,
        quality: selection.quality,
        has_audio: selection.has_audio,
      };
      call.localScreenShareMeta = {
        title: selection.title,
        quality: selection.quality,
        hasAudio: selection.has_audio,
      };
      const { signal } = call.scope;
      signal.throwIfAborted();
      const grant = await screenShareToken(this.profile, this.token, call.channelId, signal);
      signal.throwIfAborted();
      unlistenNotice = await onScreenShareNotice((notice) => {
        if (notice.id !== share.id || call.scope.signal.aborted || this.current !== call) return;
        call.screenShareNotice = notice.message;
        if (notice.audio_stopped && share.meta.has_audio) {
          share.meta = { ...share.meta, has_audio: false };
          call.localScreenShareMeta = {
            title: share.meta.title,
            quality: share.meta.quality,
            hasAudio: false,
          };
          this.sendScreenShareMeta(call, share.meta);
        }
        this.syncRoomState(call);
      }).catch(() => undefined);
      unlistenPreview = await onScreenSharePreview((preview) => {
        if (preview.id !== share.id || call.scope.signal.aborted || this.current !== call) return;
        const blob = decodeBase64Blob(preview.data_base64, preview.mime);
        if (blob) this.enqueuePreviewUpload(call, blob);
      }).catch(() => undefined);
      signal.throwIfAborted();
      share.publishing = true;
      call.screenShareBusy = false;
      this.syncRemoteSubscriptions(call);
      this.syncRoomState(call);
      this.sendScreenShareMeta(call, share.meta);
      await startScreenShare(share.id, grant.token);
    } catch (error) {
      if (!call.scope.signal.aborted) {
        if (error instanceof HttpError && error.status === 401) void this.expire(this.token);
        call.screenShareError = typeof error === "string" ? error : screenShareErrorMessage(error);
      }
    } finally {
      unlistenNotice?.();
      unlistenPreview?.();
      await stopScreenShare(share.id).catch(() => undefined);
      call.nativeScreenShare = undefined;
      call.localScreenShareMeta = undefined;
      call.previewUpload = undefined;
      call.screenShareBusy = false;
      call.screenSharePickerOpen = false;
      call.screenShareNotice = undefined;
      if (!call.scope.signal.aborted) {
        if (this.view.phase === "connected") this.pruneEndedStreams(call);
        this.syncRemoteSubscriptions(call);
        this.syncRoomState(call);
        this.syncWatching(call);
      }
    }
  }

  private sendScreenShareMeta(call: Call, meta: VoiceScreenMetaRequest) {
    const { signal } = call.scope;
    if (signal.aborted || this.current !== call) return;
    void publishScreenShareMeta(this.profile, this.token, call.channelId, meta, signal).catch((error: unknown) => {
      if (signal.aborted) return;
      if (error instanceof HttpError && error.status === 401) void this.expire(this.token);
    });
  }

  private enqueuePreviewUpload(call: Call, blob: Blob) {
    const { signal } = call.scope;
    if (signal.aborted || this.current !== call || blob.size === 0 || blob.size > MAX_SCREEN_SHARE_PREVIEW_BYTES) {
      return;
    }
    const state = call.previewUpload ?? { inFlight: false };
    call.previewUpload = state;
    if (state.inFlight) {
      state.pending = blob;
      return;
    }
    state.inFlight = true;
    void publishScreenSharePreview(this.profile, this.token, call.channelId, blob, signal)
      .catch((error: unknown) => {
        if (signal.aborted) return;
        if (error instanceof HttpError && error.status === 401) void this.expire(this.token);
      })
      .finally(() => {
        if (call.previewUpload !== state) return;
        state.inFlight = false;
        const next = state.pending;
        state.pending = undefined;
        if (next && !signal.aborted && this.current === call) {
          this.enqueuePreviewUpload(call, next);
        }
      });
  }

  private startBrowserScreenSharePreview(call: Call) {
    call.browserPreviewStop?.();
    const localPubs = participantPublications(call.room.localParticipant);
    const videoPub = localPubs.find((pub) => pub.source === Track.Source.ScreenShare && !call.endedPublications.has(pub));
    const mediaTrack = videoPub?.track?.mediaStreamTrack;
    const hasAudio = localPubs.some(
      (pub) => pub.source === Track.Source.ScreenShareAudio && !pub.isMuted && !call.endedPublications.has(pub),
    );
    const title = sanitizeScreenTitle(mediaTrack?.label);
    const quality = formatDisplayMediaQuality(mediaTrack);
    call.localScreenShareMeta = { title, quality, hasAudio };
    this.sendScreenShareMeta(call, { title, quality, has_audio: hasAudio });
    this.syncRoomState(call);

    if (!mediaTrack || typeof document === "undefined" || typeof MediaStream === "undefined") {
      return;
    }
    let stopped = false;
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    try {
      video.srcObject = new MediaStream([mediaTrack]);
      void video.play?.()?.catch?.(() => undefined);
    } catch {
      return;
    }
    const capture = () => {
      if (stopped || call.scope.signal.aborted || this.current !== call || mediaTrack.readyState === "ended") return;
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      if (!vw || !vh) return;
      const scale = Math.min(1, SCREEN_PREVIEW_MAX_WIDTH / vw, SCREEN_PREVIEW_MAX_HEIGHT / vh);
      const width = Math.max(1, Math.round(vw * scale));
      const height = Math.max(1, Math.round(vh * scale));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext?.("2d");
      if (!ctx) return;
      try {
        ctx.drawImage(video, 0, 0, width, height);
        const encode = (mime: string, q: number) =>
          new Promise<Blob | null>((resolve) => {
            try { canvas.toBlob((blob) => resolve(blob), mime, q); } catch { resolve(null); }
          });
        void encode("image/webp", 0.75)
          .then((blob) => (blob && blob.type === "image/webp" ? blob : encode("image/jpeg", 0.75)))
          .then((blob) => {
            if (!stopped && blob && blob.size > 0 && blob.size <= SCREEN_PREVIEW_MAX_BYTES) {
              this.enqueuePreviewUpload(call, blob);
            }
          });
      } catch {
        // Ignore transient canvas capture errors.
      }
    };
    const onLoaded = () => { if (!stopped) capture(); };
    video.addEventListener?.("loadeddata", onLoaded, { once: true });
    const timer = setInterval(capture, SCREEN_PREVIEW_INTERVAL_MS);
    capture();
    call.browserPreviewStop = () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      video.removeEventListener?.("loadeddata", onLoaded);
      try { video.pause?.(); } catch { /* ignore */ }
      video.srcObject = null;
    };
  }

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

  private watchedRemoteUserIds(call: Call): string[] {
    const ids = new Set<string>();
    for (const stream of this.view.screenShares) {
      if (!stream.isLocal && call.watchedStreams.has(stream.id) && stream.userId) {
        ids.add(stream.userId);
      }
    }
    return [...ids].sort();
  }

  private syncWatching(call: Call) {
    const { signal } = call.scope;
    if (signal.aborted || this.view.phase !== "connected" || call.watchingSync) return;
    const streamerUserIds = this.watchedRemoteUserIds(call);
    const key = streamerUserIds.join(",");
    if (call.watchingOnServer === key) return;
    call.watchingSync = publishScreenShareWatching(
      this.profile,
      this.token,
      call.channelId,
      { streamer_user_ids: streamerUserIds },
      signal,
    )
      .then(() => { call.watchingOnServer = key; })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        if (error instanceof HttpError && error.status === 401) {
          void this.expire(this.token);
          call.watchingOnServer = key;
          return;
        }
        call.watchingOnServer = error instanceof HttpError && error.status < 500 ? key : undefined;
      })
      .finally(() => {
        call.watchingSync = undefined;
        if (!signal.aborted && this.current === call) {
          const nextKey = this.watchedRemoteUserIds(call).join(",");
          if (nextKey !== key) this.syncWatching(call);
        }
      });
  }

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
    if (kind === "output") {
      this.sounds?.setOutputVolume(value);
    }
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
    this.current?.audio.refreshPlayback("voice", userId);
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

  private syncRemoteSubscriptions(call: Call) {
    for (const participant of call.room.remoteParticipants?.values() ?? []) {
      this.syncParticipantSubscriptions(call, participant);
    }
  }

  private syncScreenPublisherSubscriptions(call: Call, owner: RemoteParticipant) {
    if (isScreenParticipant(owner)) return;
    const publisher = call.room.remoteParticipants?.get(`${SCREEN_PARTICIPANT_PREFIX}${owner.identity}`);
    if (publisher) this.syncParticipantSubscriptions(call, publisher);
  }

  private syncParticipantSubscriptions(call: Call, participant: RemoteParticipant) {
    if (call.disconnectedIdentities.has(participant.identity)) return;
    const screen = hasScreenOwner(call, participant) ? remoteScreenPublication(call, participant) : undefined;
    const streamId = screen && screenStreamId(participant, screen);
    const ownScreen = isOwnScreenParticipant(call.room, participant);
    const viewing = streamId !== undefined && call.watchedStreams.has(streamId);
    for (const publication of participant.trackPublications?.values() ?? []) {
      if (call.endedPublications.has(publication)) continue;
      const microphone = publication.source === Track.Source.Microphone && !isScreenParticipant(participant);
      const screenAudio = publication.source === Track.Source.ScreenShareAudio && !ownScreen;
      const canPauseVideo = !ownScreen && typeof publication.setEnabled === "function";
      const videoWanted = publication === screen && viewing && (
        ownScreen
          ? Boolean(call.nativeScreenShare?.publishing) && this.videoVisible
          : this.videoVisible || (canPauseVideo && publication.isDesired)
      );
      const subscribe = microphone || (screenAudio && viewing) || videoWanted;
      if (publication.isDesired !== subscribe) publication.setSubscribed(subscribe);
      if (!subscribe) {
        call.pausedVideoPublications.delete(publication);
      } else if (videoWanted && canPauseVideo) {
        if (!this.videoVisible) {
          if (publication.isEnabled) {
            publication.setEnabled(false);
            call.pausedVideoPublications.add(publication);
          }
        } else if (call.pausedVideoPublications.delete(publication) && !publication.isEnabled) {
          publication.setEnabled(true);
        }
      }

      const track = publication.track;
      if (!track || !isAudioTrack(track)) continue;
      if (subscribe && publication.isSubscribed) {
        if (microphone) call.audio.attach(track, "voice", participant.metadata);
        else if (screenAudio) call.audio.attach(track, "screen", streamId);
      } else {
        call.audio.detach(track);
      }
    }
  }

  private pruneEndedStreamsAfterEvents(call: Call) {
    // A full SDK reconnect removes the old publications before emitting Reconnecting.
    queueMicrotask(() => {
      if (this.current === call && !call.scope.signal.aborted && this.view.phase === "connected") {
        this.pruneEndedStreams(call);
      }
    });
  }

  observeVoiceSnapshot(snapshot: VoiceSnapshot) {
    const call = this.current;
    if (
      !call?.connected
      || call.scope.signal.aborted
      || this.view.phase !== "connected"
      || !this.view.screenSharing
      || snapshot.stale
    ) {
      return;
    }
    const selfUserId = this.participantUserId(call.room.localParticipant, true);
    if (!selfUserId) return;
    const room = snapshot.rooms.find((entry) => entry.channel_id === call.channelId);
    if (!room) return;
    const selfParticipant = room.participants.find((participant) => participant.id === selfUserId);
    if (!selfParticipant?.screen_sharing || !selfParticipant.screen_share) return;

    const nextViewers = new Set<string>();
    for (const id of selfParticipant.screen_share.viewer_ids) {
      if (id && id !== selfUserId) nextViewers.add(id);
    }
    const previous = call.knownStreamViewers;
    call.knownStreamViewers = nextViewers;
    if (!previous) return;

    let joined = false;
    for (const id of nextViewers) {
      if (!previous.has(id)) {
        joined = true;
        break;
      }
    }
    const roomParticipantIds = new Set(room.participants.map((participant) => participant.id));
    let left = false;
    for (const id of previous) {
      if (!nextViewers.has(id) && roomParticipantIds.has(id)) {
        left = true;
        break;
      }
    }
    if (this.deafened) return;
    if (joined) void this.sounds?.play("stream_viewer_join");
    else if (left) void this.sounds?.play("stream_viewer_leave");
  }

  private pruneEndedStreams(call: Call) {
    const active = new Set<string>();
    for (const participant of call.room.remoteParticipants?.values() ?? []) {
      if (call.disconnectedIdentities.has(participant.identity)) continue;
      if (isOwnScreenParticipant(call.room, participant) && !call.nativeScreenShare?.publishing) continue;
      // Keep the viewing choice while the publication survives its owner's reconnect.
      const publication = remoteScreenPublication(call, participant);
      if (publication) active.add(screenStreamId(participant, publication));
    }
    let changed = false;
    let endedRemoteWatched = false;
    for (const id of call.watchedStreams) {
      if (!active.has(id)) {
        call.watchedStreams.delete(id);
        changed = true;
        if (!isOwnScreenStreamId(call.room, id)) endedRemoteWatched = true;
      }
    }
    for (const id of call.streamAudio.keys()) {
      if (!active.has(id)) call.streamAudio.delete(id);
    }
    if (endedRemoteWatched && !this.deafened && this.view.phase === "connected") {
      void this.sounds?.play("stream_stop");
    }
    if (changed) this.syncWatching(call);
  }

  private cleanupScreenTrackWatcher(call: Call, track: object) {
    call.screenTrackCleanups.get(track)?.();
    call.screenTrackCleanups.delete(track);
  }

  private watchLocalScreenTrack(call: Call, track: LocalVideoTrack) {
    if (call.screenTrackCleanups.has(track)) return;
    const mediaTrack = track.mediaStreamTrack;
    const video = track as unknown as VideoTrackLike;
    let handled = false;
    const onEnded = () => {
      if (handled) return;
      handled = true;
      this.cleanupScreenTrackWatcher(call, track);
      call.stoppedScreenTracks.add(track);
      if (mediaTrack) call.stoppedScreenTracks.add(mediaTrack);
      detachVideoTrack(track);
      if (call.scope.signal.aborted || this.current !== call) return;
      call.screenShareError = undefined;
      call.screenShareNotice = undefined;
      this.markLocalScreenShareStopped(call);
      this.syncRoomState(call, true);
      void this.stopLocalScreenShare(call).finally(() => {
        if (!call.scope.signal.aborted && this.current === call) {
          this.syncRoomState(call, true);
        }
      });
    };
    if (mediaTrack?.readyState === "ended") {
      onEnded();
      return;
    }
    if (mediaTrack && typeof mediaTrack.addEventListener === "function") {
      mediaTrack.addEventListener("ended", onEnded, { once: true });
    }
    if (typeof video.on === "function") {
      video.on(TrackEvent.Ended, onEnded);
    }
    call.screenTrackCleanups.set(track, () => {
      if (mediaTrack && typeof mediaTrack.removeEventListener === "function") {
        mediaTrack.removeEventListener("ended", onEnded);
      }
      if (typeof video.off === "function") {
        video.off(TrackEvent.Ended, onEnded);
      }
    });
  }

  private watchRemoteScreenTrack(call: Call, track: RemoteVideoTrack) {
    if (call.screenTrackCleanups.has(track)) return;
    const mediaTrack = track.mediaStreamTrack;
    const video = track as unknown as VideoTrackLike;
    let handled = false;
    const onEnded = () => {
      if (handled) return;
      handled = true;
      this.cleanupScreenTrackWatcher(call, track);
      call.stoppedScreenTracks.add(track);
      if (mediaTrack) call.stoppedScreenTracks.add(mediaTrack);
      detachVideoTrack(track);
      if (call.scope.signal.aborted || this.current !== call) return;
      this.syncRoomState(call, true);
    };
    if (mediaTrack?.readyState === "ended") {
      onEnded();
      return;
    }
    if (mediaTrack && typeof mediaTrack.addEventListener === "function") {
      mediaTrack.addEventListener("ended", onEnded, { once: true });
    }
    if (typeof video.on === "function") {
      video.on(TrackEvent.Ended, onEnded);
    }
    call.screenTrackCleanups.set(track, () => {
      if (mediaTrack && typeof mediaTrack.removeEventListener === "function") {
        mediaTrack.removeEventListener("ended", onEnded);
      }
      if (typeof video.off === "function") {
        video.off(TrackEvent.Ended, onEnded);
      }
    });
  }

  private markLocalScreenShareStopped(call: Call) {
    call.browserPreviewStop?.();
    call.browserPreviewStop = undefined;
    if (!call.nativeScreenShare) {
      call.localScreenShareMeta = undefined;
      call.previewUpload = undefined;
    }
    for (const publication of participantPublications(call.room.localParticipant)) {
      if (publication.source === Track.Source.ScreenShare || publication.source === Track.Source.ScreenShareAudio) {
        call.endedPublications.add(publication);
        if (publication.track) {
          call.stoppedScreenTracks.add(publication.track);
          if (publication.track.mediaStreamTrack) {
            call.stoppedScreenTracks.add(publication.track.mediaStreamTrack);
          }
          if (isVideoTrack(publication.track)) {
            detachVideoTrack(publication.track);
          }
        }
      }
    }
  }

  private async stopLocalScreenShare(call: Call) {
    const publications = participantPublications(call.room.localParticipant).filter(
      (publication) => publication.source === Track.Source.ScreenShare
        || publication.source === Track.Source.ScreenShareAudio,
    );
    this.markLocalScreenShareStopped(call);
    this.syncRoomState(call, true);
    try {
      await call.room.localParticipant.setScreenShareEnabled?.(false);
    } catch {
      // Fall through to explicit unpublish and local track stop below.
    } finally {
      const remaining = new Set<TrackPublication>([
        ...publications,
        ...participantPublications(call.room.localParticipant).filter(
          (publication) => publication.source === Track.Source.ScreenShare
            || publication.source === Track.Source.ScreenShareAudio,
        ),
      ]);
      for (const publication of remaining) {
        call.endedPublications.add(publication);
        const track = publication.track;
        if (!track) continue;
        call.stoppedScreenTracks.add(track);
        if (track.mediaStreamTrack) call.stoppedScreenTracks.add(track.mediaStreamTrack);
        if (isVideoTrack(track)) {
          detachVideoTrack(track);
          this.cleanupScreenTrackWatcher(call, track);
        }
        try { track.stop?.(); } catch { /* ignore */ }
        try { track.mediaStreamTrack?.stop?.(); } catch { /* ignore */ }
        if (
          typeof call.room.localParticipant?.unpublishTrack === "function"
          && participantPublications(call.room.localParticipant).includes(publication)
        ) {
          await call.room.localParticipant.unpublishTrack(track as LocalVideoTrack | LocalAudioTrack).catch(() => undefined);
        }
      }
      this.stopLocalScreenShareAudio(call);
    }
  }

  private stopLocalScreenShareAudio(call: Call) {
    for (const publication of participantPublications(call.room.localParticipant)) {
      if (publication.source === Track.Source.ScreenShareAudio) {
        call.endedPublications.add(publication);
        if (publication.track) {
          call.stoppedScreenTracks.add(publication.track);
          try { publication.track.stop?.(); } catch { /* ignore */ }
          try { publication.track.mediaStreamTrack?.stop?.(); } catch { /* ignore */ }
          if (typeof call.room.localParticipant?.unpublishTrack === "function") {
            void call.room.localParticipant.unpublishTrack(publication.track as LocalAudioTrack).catch(() => undefined);
          }
        }
      }
    }
  }

  private stopAllScreenShareTracks(call: Call) {
    call.browserPreviewStop?.();
    call.browserPreviewStop = undefined;
    call.localScreenShareMeta = undefined;
    call.previewUpload = undefined;
    for (const cleanup of call.screenTrackCleanups.values()) cleanup();
    call.screenTrackCleanups.clear();
    for (const publication of participantPublications(call.room.localParticipant)) {
      if (publication.source === Track.Source.ScreenShare || publication.source === Track.Source.ScreenShareAudio) {
        call.endedPublications.add(publication);
        if (publication.track) {
          call.stoppedScreenTracks.add(publication.track);
          if (isVideoTrack(publication.track)) detachVideoTrack(publication.track);
          try { publication.track.stop?.(); } catch { /* ignore */ }
          try { publication.track.mediaStreamTrack?.stop?.(); } catch { /* ignore */ }
        }
      }
    }
    if (call.room.remoteParticipants) {
      for (const participant of call.room.remoteParticipants.values()) {
        for (const publication of participantPublications(participant)) {
          if (publication.source === Track.Source.ScreenShare && publication.track && isVideoTrack(publication.track)) {
            detachVideoTrack(publication.track);
          }
        }
      }
    }
  }

  private syncRoomState(call: Call, force = false) {
    if (call.scope.signal.aborted || this.current !== call) return;
    const { room } = call;
    const byUser = new Map<string, RoomParticipantState>();
    const screenShares: ScreenShareStream[] = [];
    const seenVideoTracks = new Set<object>();
    const screenSharingUserIds = new Set<string>();
    const activeWatchedTracks = new Set<object>();
    let localScreenSharing = Boolean(call.nativeScreenShare?.publishing);

    const isLiveScreenPub = (pub: TrackPublication) =>
      pub.source === Track.Source.ScreenShare
      && !pub.isMuted
      && !call.endedPublications.has(pub)
      && !(pub.track && call.stoppedScreenTracks.has(pub.track))
      && !(pub.track?.mediaStreamTrack && call.stoppedScreenTracks.has(pub.track.mediaStreamTrack))
      && pub.track?.mediaStreamTrack?.readyState !== "ended";

    const local = room.localParticipant;
    if (call.connected && local) {
      const localUserId = this.participantUserId(local, true);
      const localPubs = participantPublications(local);
      const localScreenPub = localPubs.find(isLiveScreenPub);
      const localScreenTrack = localScreenPub?.track;
      const localScreenActive = Boolean(
        localScreenPub && localScreenTrack && isVideoTrack(localScreenTrack),
      );
      if (localScreenActive && localScreenTrack && isVideoTrack(localScreenTrack)) {
        localScreenSharing = true;
        activeWatchedTracks.add(localScreenTrack);
        this.watchLocalScreenTrack(call, localScreenTrack as LocalVideoTrack);
        const localScreenAudioPub = localPubs.find(
          (pub) => pub.source === Track.Source.ScreenShareAudio
            && !pub.isMuted
            && !call.endedPublications.has(pub)
            && Boolean(pub.track),
        );
        const userId = localUserId ?? LOCAL_SPEAKER_KEY;
        screenSharingUserIds.add(userId);
        seenVideoTracks.add(localScreenTrack);
        if (localScreenTrack.mediaStreamTrack) seenVideoTracks.add(localScreenTrack.mediaStreamTrack);
        screenShares.push({
          id: `local:${localScreenPub?.trackSid || "screen"}`,
          participantIdentity: local.identity || LOCAL_SPEAKER_KEY,
          userId,
          name: local.name,
          isLocal: true,
          isNativePreview: false,
          viewing: true,
          track: this.videoVisible ? localScreenTrack as LocalVideoTrack : undefined,
          hasAudio: Boolean(localScreenAudioPub),
          audio: defaultStreamAudio,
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

    if (call.connected && room.remoteParticipants) {
      for (const participant of room.remoteParticipants.values()) {
        if (call.disconnectedIdentities.has(participant.identity) || !hasScreenOwner(call, participant)) {
          continue;
        }
        const userId = this.participantUserId(participant, false);
        const screenOnly = isScreenParticipant(participant);
        const ownScreen = screenOnly && isOwnScreenParticipant(room, participant);
        const pubs = participantPublications(participant);
        const micPubs = pubs.filter((pub) => pub.source === Track.Source.Microphone);
        const microphoneMuted = micPubs.length > 0 && micPubs.every((pub) => pub.isMuted);
        const deafened = participant.attributes?.[DEAFENED_ATTRIBUTE] === "true";
        const screenPub = remoteScreenPublication(call, participant);
        const screenSharing = Boolean(screenPub && !screenPub.isMuted);
        const speaking = this.view.phase === "connected" && !microphoneMuted && (
          call.activeSpeakers.has(participant.identity) || Boolean(participant.isSpeaking)
        );
        if (screenSharing && userId) {
          screenSharingUserIds.add(userId);
        }
        if (screenPub && screenSharing) {
          const id = screenStreamId(participant, screenPub);
          const viewing = call.watchedStreams.has(id);
          const video = screenPub.track;
          let track: RemoteVideoTrack | undefined;
          if (screenPub.isSubscribed && video && isVideoTrack(video) && isLiveScreenPub(screenPub)) {
            const mediaTrack = video.mediaStreamTrack;
            activeWatchedTracks.add(video);
            this.watchRemoteScreenTrack(call, video);
            if (viewing && this.videoVisible && !seenVideoTracks.has(video)
              && !(mediaTrack && seenVideoTracks.has(mediaTrack))) {
              track = video;
              seenVideoTracks.add(video);
              if (mediaTrack) seenVideoTracks.add(mediaTrack);
            }
          }
          screenShares.push({
            id,
            participantIdentity: participant.identity,
            userId: userId ?? (ownScreen ? this.participantUserId(local, true) : undefined) ?? participant.identity,
            name: participant.name,
            isLocal: ownScreen,
            isNativePreview: ownScreen,
            viewing,
            track,
            hasAudio: pubs.some((pub) => pub.source === Track.Source.ScreenShareAudio
              && !pub.isMuted && !call.endedPublications.has(pub)),
            audio: call.streamAudio.get(id) ?? defaultStreamAudio,
          });
        }
        if (userId && !screenOnly) {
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

    for (const [track, cleanup] of call.screenTrackCleanups) {
      if (!activeWatchedTracks.has(track)) {
        cleanup();
        call.screenTrackCleanups.delete(track);
      }
    }

    const roomParticipants = Array.from(byUser.values(), (participant) =>
      screenSharingUserIds.has(participant.userId) && !participant.screenSharing
        ? { ...participant, screenSharing: true }
        : participant);
    const speakingUserIds = new Set<string>();
    for (const participant of roomParticipants) {
      if (participant.speaking) speakingUserIds.add(participant.userId);
    }

    const changed = force
      || this.view.screenSharing !== localScreenSharing
      || this.view.screenShareBusy !== call.screenShareBusy
      || this.view.screenSharePickerOpen !== call.screenSharePickerOpen
      || this.view.screenShareError !== call.screenShareError
      || this.view.screenShareNotice !== call.screenShareNotice
      || this.view.localScreenShareMeta !== call.localScreenShareMeta
      || !sameStringSet(this.view.speakingUserIds, speakingUserIds)
      || !sameStringSet(this.view.screenSharingUserIds, screenSharingUserIds)
      || !sameRoomParticipants(this.view.roomParticipants, roomParticipants)
      || !sameScreenShares(this.view.screenShares, screenShares);

    if (changed) {
      const wasLocalScreenSharing = this.view.screenSharing;
      this.update({
        ...this.view,
        speakingUserIds,
        roomParticipants,
        screenSharing: localScreenSharing,
        screenShareBusy: call.screenShareBusy,
        screenSharePickerOpen: call.screenSharePickerOpen,
        screenShareError: call.screenShareError,
        screenShareNotice: call.screenShareNotice,
        screenSharingUserIds,
        screenShares,
        localScreenShareMeta: call.localScreenShareMeta,
      });
      if (localScreenSharing !== wasLocalScreenSharing) {
        call.knownStreamViewers = localScreenSharing ? new Set() : null;
        void this.sounds?.play(localScreenSharing ? "stream_start" : "stream_stop");
      }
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
      const stopNative = call.nativeScreenShare
        ? stopScreenShare(call.nativeScreenShare.id).catch(() => undefined)
        : undefined;
      clearInterval(call.stats);
      call.speakingMonitor?.stop();
      call.speakingMonitor = undefined;
      for (const cleanup of call.participantCleanups.values()) cleanup();
      call.participantCleanups.clear();
      this.stopAllScreenShareTracks(call);
      call.activeSpeakers.clear();
      call.localAudioSpeaking = false;
      call.microphone?.stop();
      call.audio.stop();
      this.update({ ...IDLE, channelId: call.channelId, phase: "leaving" });
      if (wasConnected && !silent) {
        void this.sounds?.play("voice_disconnect");
      }
      await call.room.disconnect().catch(() => undefined);
      await stopNative;
      if (this.current !== call) return;
      this.current = undefined;
      if (this.view.phase === "leaving") {
        this.update(error ? { ...IDLE, channelId: call.channelId, error } : IDLE);
      }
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
