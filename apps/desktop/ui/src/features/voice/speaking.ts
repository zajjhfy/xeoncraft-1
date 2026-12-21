import { TrackEvent } from "livekit-client";
import type { LocalAudioTrack } from "livekit-client";

export const LOCAL_SPEAKING_START_RMS = 0.015;
export const LOCAL_SPEAKING_STOP_RMS = 0.01;
export const LOCAL_SPEAKING_HANGOVER_MS = 250;
export const LOCAL_SPEAKING_POLL_MS = 60;

export type LocalVoiceActivityOptions = {
  startRms?: number;
  stopRms?: number;
  hangoverMs?: number;
  pollMs?: number;
  now?: () => number;
};

export function computeAudioRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index];
    sum += sample * sample;
  }
  return Math.sqrt(sum / samples.length);
}

export function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false;
  for (const item of left) {
    if (!right.has(item)) return false;
  }
  return true;
}

export class LocalVoiceActivityMonitor {
  private readonly startRms: number;
  private readonly stopRms: number;
  private readonly hangoverMs: number;
  private readonly pollMs: number;
  private readonly now: () => number;
  private context?: AudioContext;
  private analyser?: AnalyserNode;
  private source?: MediaStreamAudioSourceNode;
  private connectedTrack?: MediaStreamTrack;
  private samples?: Float32Array<ArrayBuffer>;
  private timer?: ReturnType<typeof setInterval>;
  private suppressed = false;
  private speaking = false;
  private lastActiveAt = 0;
  private disposed = false;

  constructor(
    private readonly microphone: LocalAudioTrack,
    private readonly onChange: (speaking: boolean) => void,
    options: LocalVoiceActivityOptions = {},
  ) {
    this.startRms = options.startRms ?? LOCAL_SPEAKING_START_RMS;
    this.stopRms = options.stopRms ?? LOCAL_SPEAKING_STOP_RMS;
    this.hangoverMs = options.hangoverMs ?? LOCAL_SPEAKING_HANGOVER_MS;
    this.pollMs = options.pollMs ?? LOCAL_SPEAKING_POLL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  start(initialSuppressed = false): void {
    if (this.disposed || this.timer) return;
    this.suppressed = initialSuppressed;
    if (typeof AudioContext === "undefined" || typeof MediaStream === "undefined") return;
    try {
      const context = new AudioContext();
      const analyser = context.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.2;
      this.context = context;
      this.analyser = analyser;
      this.samples = new Float32Array(analyser.fftSize);
      if (context.state === "suspended") {
        void context.resume().catch(() => undefined);
      }
      this.syncTrack();
      this.microphone.on?.(TrackEvent.TrackProcessorUpdate, this.handleTrackChanged);
      this.microphone.on?.(TrackEvent.Restarted, this.handleTrackChanged);
      this.timer = setInterval(this.tick, this.pollMs);
    } catch {
      this.stop();
    }
  }

  setSuppressed(suppressed: boolean): void {
    this.suppressed = suppressed;
    if (suppressed) {
      this.lastActiveAt = 0;
      this.setSpeaking(false);
    }
  }

  stop(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.microphone.off?.(TrackEvent.TrackProcessorUpdate, this.handleTrackChanged);
    this.microphone.off?.(TrackEvent.Restarted, this.handleTrackChanged);
    this.source?.disconnect();
    this.source = undefined;
    this.connectedTrack = undefined;
    this.analyser?.disconnect();
    this.analyser = undefined;
    this.samples = undefined;
    const context = this.context;
    this.context = undefined;
    if (context && context.state !== "closed") {
      void context.close().catch(() => undefined);
    }
    this.lastActiveAt = 0;
    this.setSpeaking(false);
  }

  private readonly handleTrackChanged = () => {
    if (!this.disposed) this.syncTrack();
  };

  private syncTrack(): void {
    if (this.disposed || !this.context || !this.analyser) return;
    const nextTrack = this.microphone.mediaStreamTrack;
    if (!nextTrack || nextTrack.readyState === "ended") {
      if (this.source) {
        this.source.disconnect();
        this.source = undefined;
        this.connectedTrack = undefined;
      }
      return;
    }
    if (nextTrack === this.connectedTrack) return;
    try {
      const nextSource = this.context.createMediaStreamSource(new MediaStream([nextTrack]));
      nextSource.connect(this.analyser);
      this.source?.disconnect();
      this.source = nextSource;
      this.connectedTrack = nextTrack;
    } catch {
      // Track may not be ready yet; next tick will retry.
    }
  }

  private readonly tick = () => {
    if (this.disposed) return;
    if (this.suppressed || this.microphone.isMuted) {
      this.lastActiveAt = 0;
      this.setSpeaking(false);
      return;
    }
    this.syncTrack();
    if (!this.connectedTrack || !this.analyser || !this.samples) {
      this.setSpeaking(false);
      return;
    }
    if (this.context?.state === "suspended") {
      void this.context.resume().catch(() => undefined);
    }
    this.analyser.getFloatTimeDomainData(this.samples);
    const rms = computeAudioRms(this.samples);
    const now = this.now();
    if (rms >= this.startRms || (this.speaking && rms >= this.stopRms)) {
      this.lastActiveAt = now;
      this.setSpeaking(true);
    } else if (this.speaking && now - this.lastActiveAt < this.hangoverMs) {
      // Keep indicator lit during brief pauses between syllables.
    } else {
      this.setSpeaking(false);
    }
  };

  private setSpeaking(next: boolean): void {
    if (this.speaking === next) return;
    this.speaking = next;
    this.onChange(next);
  }
}
