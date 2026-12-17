import { createLocalAudioTrack, Room, RoomEvent, setLogLevel, Track } from "livekit-client";
import type { LocalAudioTrack } from "livekit-client";
import { HttpError, voiceToken } from "../../api/client";
import type { ServerProfile } from "../../generated/protocol";
import { defaultVolumes, VoiceAudio } from "./audio";
import type { AudioView, VolumeLevels } from "./audio";
import { readNoiseSuppression, saveNoiseSuppression } from "./noise-suppression";
import type { NoiseSuppressionMode } from "./noise-suppression";

type Phase = "idle" | "joining" | "connected" | "reconnecting" | "leaving";
type CallView = {
  phase: Phase;
  channelId?: string;
  error?: string;
  playbackBlocked?: boolean;
  ice?: string;
  audio?: AudioView;
};
type Call = {
  channelId: string;
  room: Room;
  scope: AbortController;
  audio: VoiceAudio;
  microphone?: LocalAudioTrack;
  stats?: ReturnType<typeof setInterval>;
};

const IDLE: CallView = { phase: "idle" };
const volumeStorageKey = "xeoncraft.voice.volumes";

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

export function selectedIcePair(stats: RTCStatsReport | undefined): string | undefined {
  if (!stats) return undefined;
  const rows = [...stats.values()];
  const transport = rows.find((row) => row.type === "transport" && row.selectedCandidatePairId);
  const pair = transport ? stats.get(transport.selectedCandidatePairId)
    : rows.find((row) => row.type === "candidate-pair" && row.nominated && row.state === "succeeded");
  if (!pair) return undefined;
  const local = stats.get(pair.localCandidateId);
  const remote = stats.get(pair.remoteCandidateId);
  if (!local?.protocol || !local.candidateType || !remote?.candidateType) return undefined;
  return `${local.protocol.toUpperCase()} · ${local.candidateType} → ${remote.candidateType}`;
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
  private view = {
    ...IDLE, noiseSuppression: this.noiseSuppression, noiseSuppressionStorageError: false,
    volumes: this.volumes, volumeStorageError: false,
  };
  private current?: Call;

  constructor(
    private readonly profile: ServerProfile,
    private readonly token: string,
    private readonly expire: (token: string) => Promise<void>,
  ) {}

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
      room = new Room({ disconnectOnPageLeave: true });
    } catch (error) {
      this.update({ phase: "idle", channelId, error: callError(error) });
      return;
    }
    const scope = new AbortController();
    const { signal } = scope;
    const noiseSuppression = this.noiseSuppression;
    const audio = new VoiceAudio(
      room, signal, (view) => this.update({ ...this.view, audio: view }), noiseSuppression, this.volumes,
    );
    const call: Call = { channelId, room, scope, audio };
    this.current = call;
    this.update({ phase: "joining", channelId });
    const reconnecting = () => {
      if (!signal.aborted) this.update({ ...this.view, phase: "reconnecting", ice: undefined });
    };
    room
      .on(RoomEvent.TrackSubscribed, (track) => {
        if (track.kind === Track.Kind.Audio) audio.attach(track);
      })
      .on(RoomEvent.TrackUnsubscribed, (track) => {
        if (track.kind === Track.Kind.Audio) audio.detach(track);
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
          void audio.reconnect();
          void this.refreshIce(call);
        }
      })
      .on(RoomEvent.Disconnected, () => {
        void this.end(call, "Голосовое соединение прервано. Войдите в комнату снова.");
      });

    void room.startAudio().catch(() => undefined);
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("Microphone API unavailable");
      const microphone = await createLocalAudioTrack({ noiseSuppression: noiseSuppression === "standard" });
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
      const mutedForSetup = noiseSuppression === "rnnoise" || this.volumes.microphone !== 100;
      if (mutedForSetup) await microphone.mute();
      signal.throwIfAborted();
      await room.localParticipant.publishTrack(microphone, { source: Track.Source.Microphone });
      signal.throwIfAborted();
      await audio.start(microphone, mutedForSetup);
      signal.throwIfAborted();
      this.update({ ...this.view, phase: "connected", channelId, playbackBlocked: !room.canPlaybackAudio });
      call.stats = setInterval(() => { void this.refreshIce(call); }, 3000);
      void this.refreshIce(call);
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

  play = async () => {
    await this.current?.room.startAudio().catch(() => undefined);
  };

  toggleMute = () => this.current?.audio.toggleMute();
  toggleDeafen = () => this.current?.audio.toggleDeafen();
  selectAudio = (kind: "audioinput" | "audiooutput", id: string) => this.current?.audio.select(kind, id);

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
    this.update(this.view);
  };

  selectNoiseSuppression = (mode: NoiseSuppressionMode) => {
    if (this.view.phase !== "idle" && this.view.phase !== "connected") return;
    this.noiseSuppression = mode;
    this.noiseSuppressionStorageError = !saveNoiseSuppression(mode);
    this.update(this.view);
    return this.current?.audio.selectNoiseSuppression(mode);
  };

  private async end(call: Call, error?: string) {
    if (this.current !== call || call.scope.signal.aborted) return;
    call.scope.abort();
    clearInterval(call.stats);
    call.microphone?.stop();
    call.audio.stop();
    this.update({ channelId: call.channelId, phase: "leaving" });
    await call.room.disconnect().catch(() => undefined);
    this.current = undefined;
    this.update(error ? { phase: "idle", channelId: call.channelId, error } : IDLE);
  }

  private async refreshIce(call: Call) {
    try {
      const stats = await call.microphone?.getRTCStatsReport();
      if (!call.scope.signal.aborted && this.view.phase === "connected") {
        const ice = selectedIcePair(stats);
        if (ice !== this.view.ice) this.update({ ...this.view, ice });
      }
    } catch {
      // Stats may be unavailable while a peer connection is being replaced.
    }
  }

  private update(view: CallView) {
    this.view = {
      ...view,
      noiseSuppression: this.noiseSuppression,
      noiseSuppressionStorageError: this.noiseSuppressionStorageError,
      volumes: this.volumes,
      volumeStorageError: this.volumeStorageError,
    };
    for (const listener of this.listeners) listener();
  }
}
