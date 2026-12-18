import { isAudioTrack, Room, RoomEvent, setLogLevel, Track } from "livekit-client";
import type { LocalAudioTrack } from "livekit-client";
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

type Phase = "idle" | "joining" | "connected" | "reconnecting" | "leaving";
type SavedDevices = { input: string; output: string };

type CallView = {
  phase: Phase;
  channelId?: string;
  error?: string;
  playbackBlocked?: boolean;
  ice?: string;
  pingMs?: number;
  audio?: AudioView;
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
};

const IDLE: CallView = { phase: "idle" };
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
    this.sounds?.setVolume(this.volumes.output);
  }

  getView = () => this.view;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  async join(channelId: string) {
    if (this.current) return;
    setLogLevel("silent");
    let room: Room;
    try {
      room = new Room({ disconnectOnPageLeave: true, webAudioMix: this.webAudioMix });
    } catch (error) {
      this.update({ phase: "idle", channelId, error: callError(error) });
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
        this.update({ ...this.view, audio: audioView });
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
    const call: Call = { channelId, room, scope, audio, connected: false, knownParticipants: new Set() };
    this.current = call;
    this.update({ phase: "joining", channelId });
    const reconnecting = () => {
      if (!signal.aborted) this.update({ ...this.view, phase: "reconnecting", ice: undefined, pingMs: undefined });
    };
    room
      .on(RoomEvent.TrackSubscribed, (track, _publication, participant) => {
        if (isAudioTrack(track)) audio.attach(track, participant.metadata);
      })
      .on(RoomEvent.TrackUnsubscribed, (track) => {
        if (isAudioTrack(track)) audio.detach(track);
      })
      .on(RoomEvent.ParticipantConnected, (participant) => {
        if (signal.aborted || !call.connected || this.view.phase !== "connected") return;
        if (this.selfId && participant.metadata === this.selfId) return;
        if (participant.identity) {
          if (call.knownParticipants.has(participant.identity)) return;
          call.knownParticipants.add(participant.identity);
        }
        if (!this.deafened) void this.sounds?.play("user_join");
      })
      .on(RoomEvent.ParticipantDisconnected, (participant) => {
        if (signal.aborted || !call.connected || this.view.phase !== "connected") return;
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
            for (const identity of room.remoteParticipants.keys()) {
              call.knownParticipants.add(identity);
            }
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
      if (room.remoteParticipants) {
        for (const identity of room.remoteParticipants.keys()) {
          call.knownParticipants.add(identity);
        }
      }
      this.update({ ...this.view, phase: "connected", channelId, playbackBlocked: !room.canPlaybackAudio });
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
    if (this.current) await this.end(this.current);
  };

  dispose = async () => {
    if (this.current) await this.end(this.current, undefined, true);
  };

  play = async () => {
    await this.current?.room.startAudio().catch(() => undefined);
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
    this.update(this.view);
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
    this.update(this.view);
    if (!options?.silent) {
      void this.sounds?.play(deafened ? "deafen" : "undeafen");
    }
    const call = this.current;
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
    if (kind === "output") this.sounds?.setVolume(value);
    this.current?.audio.setVolumes(this.volumes);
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

  private async end(call: Call, error?: string, silent = false) {
    if (this.current !== call || call.scope.signal.aborted) return;
    const wasConnected = call.connected;
    call.scope.abort();
    clearInterval(call.stats);
    call.microphone?.stop();
    call.audio.stop();
    this.update({ channelId: call.channelId, phase: "leaving" });
    if (wasConnected && !silent) {
      void this.sounds?.play("voice_disconnect");
    }
    await call.room.disconnect().catch(() => undefined);
    this.current = undefined;
    this.update(error ? { phase: "idle", channelId: call.channelId, error } : IDLE);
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
