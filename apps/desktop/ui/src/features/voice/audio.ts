import { Room, supportsAudioOutputSelection } from "livekit-client";
import type { LocalAudioTrack, RemoteAudioTrack } from "livekit-client";
import {
  applyMicrophoneGain, applyMicrophoneNoiseSuppression, DEFAULT_AUDIO_DEVICE,
  NOISE_SUPPRESSION_ERROR, RNNOISE_FALLBACK, setWebRtcSuppression, updateMicrophoneGain,
} from "./microphone-pipeline";
import type { NoiseSuppressionMode } from "./noise-suppression";

export { DEFAULT_AUDIO_DEVICE };
export type DeviceKind = "audioinput" | "audiooutput";
export type AudioDevice = { id: string; label: string };

export type AudioView = {
  muted: boolean;
  deafened: boolean;
  busy: boolean;
  input: string;
  output: string;
  inputs: AudioDevice[];
  outputs: AudioDevice[];
  outputSelectable: boolean;
  error?: string;
  noiseSuppressionError?: string;
};

export type VolumeLevels = { output: number; microphone: number };
export const defaultVolumes: VolumeLevels = { output: 100, microphone: 100 };
export const MAX_PARTICIPANT_VOLUME = 200;
export type StreamAudioSettings = { volume: number; muted: boolean; previousVolume?: number };
export const defaultStreamAudio: StreamAudioSettings = { volume: 100, muted: false };

type PlaybackKind = "voice" | "screen";
type Playback = { element: HTMLMediaElement; kind: PlaybackKind; key?: string };

export type InitialAudioState = {
  selfMuted?: boolean;
  deafened?: boolean;
  input?: string;
  output?: string;
  participantVolumes?: ReadonlyMap<string, number>;
  streamAudio?: ReadonlyMap<string, StreamAudioSettings>;
  webAudioMix?: boolean;
};

export function canSelectAudioOutput(): boolean {
  return supportsAudioOutputSelection()
    && typeof HTMLMediaElement !== "undefined"
    && typeof HTMLMediaElement.prototype.setSinkId === "function";
}

export function canMixRemoteAudio(): boolean {
  return typeof AudioContext !== "undefined"
    && (!canSelectAudioOutput() || "setSinkId" in AudioContext.prototype);
}

export function audioDeviceChoices(devices: MediaDeviceInfo[], kind: DeviceKind): AudioDevice[] {
  const noun = kind === "audioinput" ? "Микрофон" : "Выход";
  const available = devices.filter(
    (device) => device.kind === kind && device.deviceId && device.deviceId !== DEFAULT_AUDIO_DEVICE,
  );
  return [
    { id: DEFAULT_AUDIO_DEVICE, label: "Системное устройство по умолчанию" },
    ...available.map((device, index) => ({
      id: device.deviceId,
      label: device.label || `${noun} ${index + 1}`,
    })),
  ];
}

export class VoiceAudio {
  private readonly tracks = new Map<RemoteAudioTrack, Playback>();
  private readonly participantVolumes?: ReadonlyMap<string, number>;
  private readonly streamAudio?: ReadonlyMap<string, StreamAudioSettings>;
  private readonly webAudioMix: boolean;
  private microphone?: LocalAudioTrack;
  private selfMuted: boolean;
  private deafened: boolean;
  private operations = Promise.resolve();
  private pending = 0;
  private deviceRevision = 0;
  private view: AudioView;

  constructor(
    private readonly room: Room,
    private readonly signal: AbortSignal,
    private readonly report: (view: AudioView) => void,
    private noiseSuppression: NoiseSuppressionMode = "standard",
    private volumes: VolumeLevels = defaultVolumes,
    initial: InitialAudioState = {},
  ) {
    this.selfMuted = initial.selfMuted ?? false;
    this.deafened = initial.deafened ?? false;
    this.participantVolumes = initial.participantVolumes;
    this.streamAudio = initial.streamAudio;
    this.webAudioMix = initial.webAudioMix ?? false;
    this.view = {
      muted: this.selfMuted || this.deafened,
      deafened: this.deafened,
      busy: false,
      input: initial.input ?? DEFAULT_AUDIO_DEVICE,
      output: initial.output ?? DEFAULT_AUDIO_DEVICE,
      inputs: audioDeviceChoices([], "audioinput"),
      outputs: audioDeviceChoices([], "audiooutput"),
      outputSelectable: false,
    };
  }

  private get desiredMuted(): boolean {
    return this.selfMuted || this.deafened;
  }

  async start(microphone: LocalAudioTrack, mutedForSetup = false) {
    this.microphone = microphone;
    if (!mutedForSetup && microphone.isMuted) this.selfMuted = true;
    const outputSelectable = canSelectAudioOutput();
    this.update({
      muted: microphone.isMuted,
      deafened: this.deafened,
      outputSelectable,
    });
    if (mutedForSetup) {
      await this.enqueue(() => this.applyNoiseSuppression(), NOISE_SUPPRESSION_ERROR);
      this.signal.throwIfAborted();
      await this.applyMute();
    } else if (this.desiredMuted !== microphone.isMuted) {
      await this.applyMute();
    }
    if (outputSelectable && this.view.output !== DEFAULT_AUDIO_DEVICE) {
      await this.enqueue(() => this.setOutput(this.view.output), "Не удалось переключить устройство вывода.");
    }
    this.update({
      muted: microphone.isMuted,
      deafened: this.deafened,
      outputSelectable: this.view.outputSelectable,
    });
    void this.refreshDevices();
  }

  attach(track: RemoteAudioTrack, kind: PlaybackKind, key?: string) {
    if (this.signal.aborted || this.tracks.has(track)) return;
    const element = track.attach();
    const playback = { element, kind, key };
    this.tracks.set(track, playback);
    this.applyPlayback(track, playback);
    document.body.append(element);
  }

  detach(track: RemoteAudioTrack) {
    const entry = this.tracks.get(track);
    if (!entry) return;
    track.detach(entry.element);
    entry.element.remove();
    this.tracks.delete(track);
  }

  stop() {
    for (const track of this.tracks.keys()) this.detach(track);
  }

  refreshPlayback(kind?: PlaybackKind, key?: string) {
    if (this.signal.aborted) return;
    for (const [track, entry] of this.tracks) {
      if (kind === undefined || (entry.kind === kind && (key === undefined || entry.key === key))) {
        this.applyPlayback(track, entry);
      }
    }
  }

  private applyPlayback(track: RemoteAudioTrack, { element, kind, key }: Playback) {
    const stream = kind === "screen" && key ? this.streamAudio?.get(key) : undefined;
    const voice = kind === "voice" && key ? this.participantVolumes?.get(key) : undefined;
    const saved = stream?.volume ?? voice ?? 100;
    const personal = this.webAudioMix ? saved : Math.min(saved, 100);
    const volume = this.volumes.output * personal / 10_000;
    const muted = this.deafened || Boolean(stream?.muted);
    if (this.webAudioMix) {
      track.setVolume(muted ? 0 : volume);
    } else {
      element.muted = muted;
      element.volume = volume;
    }
  }

  setMuteDeafen(selfMuted: boolean, deafened: boolean) {
    if (this.signal.aborted) return;
    this.selfMuted = selfMuted;
    this.deafened = deafened;
    this.refreshPlayback();
    this.update({ deafened, muted: this.microphone ? this.microphone.isMuted : this.desiredMuted });
    if (!this.microphone) return;
    return this.enqueue(async () => {
      try {
        await this.applyMute();
      } catch (error) {
        if (!this.deafened) this.selfMuted = this.microphone?.isMuted ?? false;
        throw error;
      }
    }, "Не удалось переключить микрофон. Проверьте доступ к выбранному устройству.");
  }

  toggleDeafen() {
    if (!this.microphone || this.signal.aborted) return;
    return this.setMuteDeafen(this.selfMuted, !this.deafened);
  }

  setVolumes(volumes: VolumeLevels) {
    const applyMicrophone = volumes.microphone !== this.volumes.microphone;
    this.volumes = volumes;
    if (this.signal.aborted) return;
    this.refreshPlayback();
    if (applyMicrophone && this.microphone) {
      if (!updateMicrophoneGain(this.microphone, volumes.microphone)) {
        void this.enqueue(() => this.applyMicrophoneGain(), "Не удалось изменить громкость микрофона.");
      }
    }
  }

  toggleMute() {
    if (!this.microphone || this.signal.aborted) return;
    if (this.deafened) {
      return this.setMuteDeafen(false, false);
    }
    return this.setMuteDeafen(!this.selfMuted, false);
  }

  reconnect() {
    if (!this.microphone || this.signal.aborted) return;
    return this.enqueue(async () => {
      await this.applyMute();
      await this.applyNoiseSuppression();
      if (this.view.outputSelectable && this.view.output !== DEFAULT_AUDIO_DEVICE) {
        await this.setOutput(this.view.output);
      }
      this.refreshPlayback();
      void this.refreshDevices();
    }, "Не удалось восстановить настройки звука.");
  }

  selectNoiseSuppression(mode: NoiseSuppressionMode) {
    if (!this.microphone || this.signal.aborted) return;
    this.noiseSuppression = mode;
    return this.enqueue(() => this.applyNoiseSuppression(), NOISE_SUPPRESSION_ERROR);
  }

  select(kind: DeviceKind, id: string) {
    if (!this.microphone || this.signal.aborted) return;
    const devices = kind === "audioinput" ? this.view.inputs : this.view.outputs;
    if (kind === "audiooutput" && !this.view.outputSelectable) return;
    if (!devices.some((device) => device.id === id)) return;
    return this.enqueue(
      async () => {
        if (kind === "audioinput") {
          await this.setInput(id);
        } else {
          await this.setOutput(id);
        }
      },
      kind === "audioinput"
        ? "Не удалось переключить микрофон. Проверьте разрешения и подключение."
        : "Не удалось переключить устройство вывода.",
    );
  }

  async refreshDevices() {
    if (!this.microphone || this.signal.aborted) return;
    const revision = ++this.deviceRevision;
    try {
      const devices = await Room.getLocalDevices(undefined, false);
      if (this.signal.aborted || revision !== this.deviceRevision) return;
      const inputs = audioDeviceChoices(devices, "audioinput");
      const outputs = audioDeviceChoices(devices, "audiooutput");
      this.update({ inputs, outputs });
      if (!inputs.some(({ id }) => id === this.view.input)) {
        void this.select("audioinput", DEFAULT_AUDIO_DEVICE);
      }
      if (this.view.outputSelectable && !outputs.some(({ id }) => id === this.view.output)) {
        void this.select("audiooutput", DEFAULT_AUDIO_DEVICE);
      }
    } catch {
      if (!this.signal.aborted && revision === this.deviceRevision) {
        this.update({ error: "Не удалось получить список аудиоустройств." });
      }
    }
  }

  private enqueue(operation: () => Promise<void>, message: string): Promise<void> {
    this.pending++;
    this.update({ busy: true, error: undefined });
    const done = this.operations.then(async () => {
      if (this.signal.aborted) return;
      try {
        await operation();
      } catch {
        this.update({ error: message });
      } finally {
        if (this.signal.aborted) this.microphone?.stop();
      }
    }).finally(() => {
      this.pending--;
      this.update({ busy: this.pending !== 0, muted: this.microphone?.isMuted ?? false });
    });
    this.operations = done;
    return done;
  }

  private async applyMute() {
    const microphone = this.microphone;
    if (!microphone || this.signal.aborted) return;
    if (this.desiredMuted) await microphone.mute();
    else await microphone.unmute();
    const processedTrack = microphone.getProcessor()?.processedTrack;
    if (processedTrack) processedTrack.enabled = !microphone.isMuted;
    this.update({ muted: microphone.isMuted });
  }

  private async applyNoiseSuppression() {
    const microphone = this.microphone;
    if (!microphone || this.signal.aborted) return;
    const notice = await applyMicrophoneNoiseSuppression({
      microphone,
      mode: this.noiseSuppression,
      microphoneVolume: this.volumes.microphone,
      signal: this.signal,
      onRuntimeFallback: (processor) => {
        void this.enqueue(async () => {
          if (this.noiseSuppression === "rnnoise" && microphone.getProcessor() === processor) {
            await setWebRtcSuppression(microphone, true, this.volumes.microphone, this.signal);
            this.update({ noiseSuppressionError: RNNOISE_FALLBACK });
          }
        }, NOISE_SUPPRESSION_ERROR);
      },
    });
    this.update({ noiseSuppressionError: notice });
  }

  private async applyMicrophoneGain() {
    const microphone = this.microphone;
    if (!microphone || this.signal.aborted) return;
    await applyMicrophoneGain(microphone, this.volumes.microphone, this.signal);
  }

  private async setOutput(id: string) {
    // Validate the route even if nobody else is publishing audio yet.
    const probe = document.createElement("audio");
    try {
      await probe.setSinkId(id === DEFAULT_AUDIO_DEVICE ? "" : id);
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotSupportedError") {
        this.update({ outputSelectable: false, output: DEFAULT_AUDIO_DEVICE });
        await this.room.switchActiveDevice("audiooutput", "").catch(() => undefined);
        return;
      }
      throw error;
    }
    if (this.signal.aborted) return;
    try {
      if (!await this.room.switchActiveDevice("audiooutput", id === DEFAULT_AUDIO_DEVICE ? "" : id)) {
        throw new Error("Audio output not selected");
      }
      this.update({ output: id });
    } catch (error) {
      if (!this.signal.aborted) {
        const previous = this.view.output === DEFAULT_AUDIO_DEVICE ? "" : this.view.output;
        await this.room.switchActiveDevice("audiooutput", previous).catch(() => undefined);
      }
      throw error;
    }
  }

  private async setInput(id: string) {
    const previous = this.view.input;
    try {
      if (!await this.room.switchActiveDevice("audioinput", id) && id !== DEFAULT_AUDIO_DEVICE) {
        throw new Error("Requested microphone was not selected");
      }
      await this.applyMute();
      this.update({ input: id });
    } catch (error) {
      if (!this.signal.aborted) {
        await this.room.switchActiveDevice("audioinput", previous).catch(() => undefined);
        await this.applyMute().catch(() => undefined);
      }
      throw error;
    }
  }

  private update(patch: Partial<AudioView>) {
    if (this.signal.aborted) return;
    this.view = { ...this.view, ...patch };
    this.report(this.view);
  }
}
