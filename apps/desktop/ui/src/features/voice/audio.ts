import { Room, supportsAudioOutputSelection } from "livekit-client";
import type { LocalAudioTrack, RemoteTrack } from "livekit-client";
import { MicrophoneGain } from "./microphone-gain";
import type { NoiseSuppressionMode } from "./noise-suppression";

export type DeviceKind = "audioinput" | "audiooutput";
export type AudioDevice = { id: string; label: string };
export const DEFAULT_AUDIO_DEVICE = "default";
const NOISE_SUPPRESSION_ERROR = "Не удалось применить выбранное шумоподавление.";
const RNNOISE_FALLBACK = "RNNoise недоступно. Используется стандартное шумоподавление (WebRTC).";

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

export type InitialAudioState = {
  selfMuted?: boolean;
  deafened?: boolean;
  input?: string;
  output?: string;
};

export function canSelectAudioOutput(): boolean {
  return supportsAudioOutputSelection()
    && typeof HTMLMediaElement !== "undefined"
    && typeof HTMLMediaElement.prototype.setSinkId === "function";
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
  private readonly elements = new Map<RemoteTrack, HTMLMediaElement>();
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

  attach(track: RemoteTrack) {
    if (this.signal.aborted || this.elements.has(track)) return;
    const element = track.attach();
    element.muted = this.view.deafened;
    element.volume = this.volumes.output / 100;
    this.elements.set(track, element);
    document.body.append(element);
  }

  detach(track: RemoteTrack) {
    const element = this.elements.get(track);
    if (!element) return;
    track.detach(element);
    element.remove();
    this.elements.delete(track);
  }

  stop() {
    for (const track of this.elements.keys()) this.detach(track);
  }

  setMuteDeafen(selfMuted: boolean, deafened: boolean) {
    if (this.signal.aborted) return;
    this.selfMuted = selfMuted;
    this.deafened = deafened;
    for (const element of this.elements.values()) element.muted = deafened;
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
    for (const element of this.elements.values()) element.volume = volumes.output / 100;
    if (applyMicrophone && this.microphone) {
      const processor = this.microphone.getProcessor();
      if (processor && "setGain" in processor && typeof processor.setGain === "function") {
        processor.setGain(volumes.microphone / 100);
      } else {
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
      for (const element of this.elements.values()) {
        element.muted = this.view.deafened;
        element.volume = this.volumes.output / 100;
      }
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
    if (this.noiseSuppression !== "rnnoise") {
      await this.setWebRtcSuppression(microphone, this.noiseSuppression === "standard");
      this.update({ noiseSuppressionError: undefined });
      return;
    }
    try {
      if (microphone.getProcessor()?.name !== "rnnoise") {
        const { RnnoiseProcessor } = await import("./rnnoise");
        const processor = await RnnoiseProcessor.create(this.signal, () => {
          void this.enqueue(async () => {
            if (this.noiseSuppression === "rnnoise" && microphone.getProcessor() === processor) {
              await this.setWebRtcSuppression(microphone, true);
              this.update({ noiseSuppressionError: RNNOISE_FALLBACK });
            }
          }, NOISE_SUPPRESSION_ERROR);
        });
        this.signal.throwIfAborted();
        processor.setGain(this.volumes.microphone / 100);
        await microphone.setProcessor(processor);
      }
      this.signal.throwIfAborted();
      await this.setCaptureSuppression(microphone, false);
      this.update({ noiseSuppressionError: undefined });
    } catch {
      this.signal.throwIfAborted();
      await this.setWebRtcSuppression(microphone, true);
      this.update({ noiseSuppressionError: RNNOISE_FALLBACK });
    }
  }

  private async setWebRtcSuppression(microphone: LocalAudioTrack, enabled: boolean) {
    await this.setCaptureSuppression(microphone, enabled);
    this.signal.throwIfAborted();
    if (microphone.getProcessor()?.name === "rnnoise") await microphone.stopProcessor();
    await this.applyMicrophoneGain();
  }

  private async applyMicrophoneGain() {
    const microphone = this.microphone;
    if (!microphone || this.signal.aborted) return;
    const processor = microphone.getProcessor();
    const gain = this.volumes.microphone / 100;
    if (processor && "setGain" in processor && typeof processor.setGain === "function") {
      processor.setGain(gain);
    } else if (!processor && gain !== 1) {
      await microphone.setProcessor(new MicrophoneGain(gain));
    }
  }

  private async setCaptureSuppression(microphone: LocalAudioTrack, enabled: boolean) {
    const previous = microphone.constraints;
    const next = { ...previous, noiseSuppression: enabled };
    if (previous.noiseSuppression !== enabled) await microphone.applyConstraints(next);
    this.signal.throwIfAborted();
    const active = microphone.getSourceTrackSettings().noiseSuppression;
    // Chromium can accept applyConstraints while keeping the original audio processing.
    if (active === undefined || active === enabled) return;
    try {
      await microphone.restartTrack(next);
    } catch (error) {
      if (!this.signal.aborted) await microphone.restartTrack({ ...previous }).catch(() => undefined);
      throw error;
    }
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
