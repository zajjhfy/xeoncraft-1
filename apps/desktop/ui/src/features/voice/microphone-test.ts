import type { LocalAudioTrack } from "livekit-client";
import type { VolumeLevels } from "./audio";
import {
  applyMicrophoneGain, applyMicrophoneNoiseSuppression, captureMicrophoneTrack,
  DEFAULT_AUDIO_DEVICE, NOISE_SUPPRESSION_ERROR, RNNOISE_FALLBACK,
  setWebRtcSuppression, updateMicrophoneGain,
} from "./microphone-pipeline";
import type { NoiseSuppressionMode } from "./noise-suppression";

export type MicrophoneTestConfig = {
  input: string;
  output: string;
  noiseSuppression: NoiseSuppressionMode;
  volumes: VolumeLevels;
};

export type MicrophoneTestView = {
  active: boolean;
  meter: number;
  error?: string;
  notice?: string;
};

export const idleMicrophoneTestView: MicrophoneTestView = {
  active: false,
  meter: 0,
};

const START_ERROR = "Не удалось проверить звук. Проверьте устройства и разрешение микрофона.";
const INPUT_ERROR = "Не удалось переключить микрофон. Проверьте разрешения и подключение.";
const OUTPUT_ERROR = "Не удалось переключить устройство вывода.";

export class MicrophoneTest {
  private readonly scope = new AbortController();
  private readonly signal = this.scope.signal;
  private input: string;
  private activeInput: string;
  private output: string;
  private activeOutput = DEFAULT_AUDIO_DEVICE;
  private noiseSuppression: NoiseSuppressionMode;
  private volumes: VolumeLevels;
  private context?: AudioContext;
  private microphone?: LocalAudioTrack;
  private source?: MediaStreamAudioSourceNode;
  private connectedTrack?: MediaStreamTrack;
  private analyser?: AnalyserNode;
  private outputGain?: GainNode;
  private frame = 0;
  private operations = Promise.resolve();
  private started = false;
  private view: MicrophoneTestView = idleMicrophoneTestView;

  constructor(
    config: MicrophoneTestConfig,
    private readonly report: (view: MicrophoneTestView) => void,
  ) {
    this.input = config.input || DEFAULT_AUDIO_DEVICE;
    this.activeInput = this.input;
    this.output = config.output || DEFAULT_AUDIO_DEVICE;
    this.noiseSuppression = config.noiseSuppression;
    this.volumes = { ...config.volumes };
  }

  isActive(): boolean {
    return this.started && !this.signal.aborted;
  }

  start(): Promise<void> {
    if (this.started || this.signal.aborted) return this.operations;
    this.started = true;
    this.update({ active: true, meter: 0, error: undefined, notice: undefined });
    const run = this.operations.then(async () => {
      if (this.signal.aborted) return;
      let microphone: LocalAudioTrack | undefined;
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error("Microphone API unavailable");
        const context = new AudioContext();
        this.context = context;
        await context.resume();
        this.signal.throwIfAborted();

        await this.applyOutputSink(this.output);
        this.signal.throwIfAborted();

        const requestedInput = this.input;
        const { track, fallbackToDefault } = await captureMicrophoneTrack(requestedInput, this.noiseSuppression);
        if (this.signal.aborted) {
          track.stop();
          return;
        }
        microphone = track;
        this.microphone = microphone;
        this.activeInput = fallbackToDefault ? DEFAULT_AUDIO_DEVICE : requestedInput;
        if (fallbackToDefault && this.input === requestedInput) {
          this.input = DEFAULT_AUDIO_DEVICE;
        }

        await microphone.setAudioContext(context);
        this.signal.throwIfAborted();

        const analyser = context.createAnalyser();
        const outputGain = context.createGain();
        outputGain.gain.value = this.volumes.output / 100;
        analyser.connect(outputGain).connect(context.destination);
        this.analyser = analyser;
        this.outputGain = outputGain;

        await this.applyNoiseSuppression();
        this.signal.throwIfAborted();
        this.syncSource();
        this.startMeter();
      } catch {
        if (!this.signal.aborted) {
          this.scope.abort();
          microphone?.stop();
          this.cleanup();
          this.view = { active: false, meter: 0, error: START_ERROR };
          this.report(this.view);
        } else {
          microphone?.stop();
          this.cleanup();
        }
      }
    });
    this.operations = run;
    return run;
  }

  stop(): void {
    if (this.signal.aborted) return;
    this.scope.abort();
    this.cleanup();
    this.view = idleMicrophoneTestView;
    this.report(this.view);
  }

  setVolumes(volumes: VolumeLevels): void {
    const applyMic = volumes.microphone !== this.volumes.microphone;
    this.volumes = { ...volumes };
    if (this.signal.aborted) return;
    if (this.outputGain) this.outputGain.gain.value = volumes.output / 100;
    if (applyMic && this.microphone) {
      if (!updateMicrophoneGain(this.microphone, volumes.microphone)) {
        void this.enqueue(async () => {
          if (!this.microphone || this.signal.aborted) return;
          await applyMicrophoneGain(this.microphone, this.volumes.microphone, this.signal);
          this.syncSource();
        }, "Не удалось изменить громкость микрофона.");
      }
    }
  }

  setNoiseSuppression(mode: NoiseSuppressionMode): Promise<void> | undefined {
    if (this.signal.aborted || mode === this.noiseSuppression) return;
    this.noiseSuppression = mode;
    if (!this.started) return;
    return this.enqueue(async () => {
      await this.applyNoiseSuppression();
      this.syncSource();
    }, NOISE_SUPPRESSION_ERROR);
  }

  setInput(input: string): Promise<void> | undefined {
    const normalized = input || DEFAULT_AUDIO_DEVICE;
    if (this.signal.aborted || normalized === this.input) return;
    this.input = normalized;
    if (!this.started) return;
    return this.enqueue(async () => {
      await this.switchInput();
    }, INPUT_ERROR);
  }

  setOutput(output: string): Promise<void> | undefined {
    const normalized = output || DEFAULT_AUDIO_DEVICE;
    if (this.signal.aborted || normalized === this.output) return;
    this.output = normalized;
    if (!this.started) return;
    return this.enqueue(async () => {
      await this.applyOutputSink(this.output);
    }, OUTPUT_ERROR);
  }

  private enqueue(operation: () => Promise<void>, message: string): Promise<void> {
    const done = this.operations.then(async () => {
      if (this.signal.aborted) return;
      try {
        this.update({ error: undefined });
        await operation();
      } catch {
        if (!this.signal.aborted) this.update({ error: message });
      } finally {
        if (this.signal.aborted) this.cleanup();
      }
    });
    this.operations = done;
    return done;
  }

  private async applyNoiseSuppression(): Promise<void> {
    const microphone = this.microphone;
    if (!microphone || this.signal.aborted) return;
    const notice = await applyMicrophoneNoiseSuppression({
      microphone,
      mode: this.noiseSuppression,
      microphoneVolume: this.volumes.microphone,
      signal: this.signal,
      onRuntimeFallback: (processor) => {
        void this.enqueue(async () => {
          if (
            this.noiseSuppression === "rnnoise"
            && this.microphone === microphone
            && microphone.getProcessor() === processor
          ) {
            await setWebRtcSuppression(microphone, true, this.volumes.microphone, this.signal);
            this.syncSource();
            this.update({ notice: RNNOISE_FALLBACK });
          }
        }, NOISE_SUPPRESSION_ERROR);
      },
    });
    this.update({ notice });
  }

  private async switchInput(): Promise<void> {
    const microphone = this.microphone;
    if (!microphone || this.signal.aborted) return;
    const target = this.input;
    if (target === this.activeInput) return;
    const previous = this.activeInput;
    const deviceConstraint = (id: string) =>
      id !== DEFAULT_AUDIO_DEVICE ? { exact: id } : { ideal: DEFAULT_AUDIO_DEVICE };
    try {
      await microphone.restartTrack({
        ...microphone.constraints,
        deviceId: deviceConstraint(target),
        noiseSuppression: this.noiseSuppression === "standard",
      });
      this.signal.throwIfAborted();
      this.activeInput = target;
      await this.applyNoiseSuppression();
      this.signal.throwIfAborted();
      this.syncSource();
    } catch (error) {
      if (!this.signal.aborted) {
        if (this.input === target) this.input = previous;
        await microphone.restartTrack({
          ...microphone.constraints,
          deviceId: deviceConstraint(previous),
          noiseSuppression: this.noiseSuppression === "standard",
        }).catch(() => undefined);
        if (!this.signal.aborted) {
          await this.applyNoiseSuppression().catch(() => undefined);
          this.syncSource();
        }
      }
      throw error;
    }
  }

  private async applyOutputSink(output: string): Promise<void> {
    const context = this.context;
    if (!context || this.signal.aborted) return;
    if (!("setSinkId" in context) || typeof context.setSinkId !== "function") return;
    const sinkId = output && output !== DEFAULT_AUDIO_DEVICE ? output : "";
    if (!sinkId && this.activeOutput === DEFAULT_AUDIO_DEVICE) return;
    try {
      await context.setSinkId(sinkId);
      this.activeOutput = sinkId || DEFAULT_AUDIO_DEVICE;
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotSupportedError") {
        this.activeOutput = DEFAULT_AUDIO_DEVICE;
        return;
      }
      throw error;
    }
  }

  private syncSource(): void {
    if (this.signal.aborted || !this.context || !this.analyser || !this.microphone) return;
    const nextTrack = this.microphone.mediaStreamTrack;
    if (!nextTrack || nextTrack === this.connectedTrack) return;
    const nextSource = this.context.createMediaStreamSource(new MediaStream([nextTrack]));
    nextSource.connect(this.analyser);
    this.source?.disconnect();
    this.source = nextSource;
    this.connectedTrack = nextTrack;
  }

  private startMeter(): void {
    if (this.signal.aborted || !this.analyser || this.frame) return;
    const analyser = this.analyser;
    const samples = new Float32Array(analyser.fftSize);
    const measure = () => {
      if (this.signal.aborted || this.analyser !== analyser) return;
      analyser.getFloatTimeDomainData(samples);
      const rms = Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
      this.update({ meter: Math.min(1, rms * 6) });
      this.frame = requestAnimationFrame(measure);
    };
    measure();
  }

  private cleanup(): void {
    if (this.frame) {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
    }
    this.source?.disconnect();
    this.source = undefined;
    this.connectedTrack = undefined;
    this.analyser?.disconnect();
    this.analyser = undefined;
    this.outputGain?.disconnect();
    this.outputGain = undefined;
    const microphone = this.microphone;
    this.microphone = undefined;
    microphone?.stop();
    const context = this.context;
    this.context = undefined;
    if (context && context.state !== "closed") {
      void context.close().catch(() => undefined);
    }
  }

  private update(patch: Partial<MicrophoneTestView>): void {
    if (this.signal.aborted) return;
    this.view = { ...this.view, ...patch };
    this.report(this.view);
  }
}
