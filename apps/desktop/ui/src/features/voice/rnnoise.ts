import { loadRnnoise, RnnoiseWorkletNode } from "@sapphi-red/web-noise-suppressor";
import wasmUrl from "@sapphi-red/web-noise-suppressor/rnnoise.wasm?url";
import simdUrl from "@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url";
import workletUrl from "@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url";
import type { LocalAudioTrack } from "livekit-client";

type AudioProcessor = Parameters<LocalAudioTrack["setProcessor"]>[0];
type ProcessorOptions = Parameters<AudioProcessor["init"]>[0];
const sampleRate = 48_000;

export class RnnoiseProcessor implements AudioProcessor {
  readonly name = "rnnoise";
  processedTrack?: MediaStreamTrack;
  private node?: RnnoiseWorkletNode;
  private source?: MediaStreamAudioSourceNode;
  private gain?: GainNode;
  private volume = 1;
  private context?: AudioContext;
  private ownedContext?: AudioContext;

  constructor(
    private readonly wasmBinary: ArrayBuffer,
    private readonly signal: AbortSignal,
    private readonly onError: () => void,
  ) {}

  static async create(signal: AbortSignal, onError: () => void) {
    const wasm = await loadRnnoise({ url: wasmUrl, simdUrl }, { signal });
    // The upstream worklet initializes asynchronously without a readiness message.
    await WebAssembly.compile(wasm);
    return new RnnoiseProcessor(wasm, signal, onError);
  }

  setGain(volume: number) {
    this.volume = volume;
    if (this.gain) this.gain.gain.value = volume;
  }

  async init({ track, audioContext, localTrack }: ProcessorOptions) {
    this.signal.throwIfAborted();
    try {
      // RNNoise operates on 480-sample frames at 48 kHz, even with 44.1 kHz hardware.
      this.ownedContext = audioContext.sampleRate === sampleRate
        ? undefined : new AudioContext({ sampleRate });
      const context = this.ownedContext ?? audioContext;
      this.context = context;
      await context.audioWorklet.addModule(workletUrl);
      this.signal.throwIfAborted();
      if (context.state !== "running") {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            context.resume(),
            new Promise<never>((_, reject) => {
              timeout = setTimeout(() => reject(new Error("Audio context did not resume")), 1500);
            }),
          ]);
        } finally {
          clearTimeout(timeout);
        }
      }
      this.signal.throwIfAborted();
      this.node = new RnnoiseWorkletNode(context, { maxChannels: 1, wasmBinary: this.wasmBinary });
      this.node.channelCount = 1;
      this.node.channelCountMode = "explicit";
      this.node.addEventListener("processorerror", this.onError);
      const destination = context.createMediaStreamDestination();
      destination.channelCount = 1;
      this.processedTrack = destination.stream.getAudioTracks()[0];
      this.processedTrack.enabled = track.enabled && !localTrack?.isMuted;
      this.gain = context.createGain();
      this.gain.gain.value = this.volume;
      this.node.connect(this.gain).connect(destination);
      this.attachSource(track);
    } catch (error) {
      await this.destroy();
      throw error;
    }
  }

  async restart(options: ProcessorOptions) {
    this.signal.throwIfAborted();
    if (this.node && (this.context === options.audioContext || this.ownedContext)) {
      this.attachSource(options.track);
    } else {
      await this.destroy();
      await this.init(options);
    }
  }

  private attachSource(track: MediaStreamTrack) {
    if (!this.context || !this.node) return;
    const source = this.context.createMediaStreamSource(new MediaStream([track]));
    source.connect(this.node);
    this.source?.disconnect();
    this.source = source;
  }

  async destroy() {
    this.source?.disconnect();
    this.source = undefined;
    this.node?.removeEventListener("processorerror", this.onError);
    this.node?.disconnect();
    this.node?.destroy();
    this.node = undefined;
    this.gain?.disconnect();
    this.gain = undefined;
    this.processedTrack?.stop();
    this.processedTrack = undefined;
    this.context = undefined;
    const owned = this.ownedContext;
    this.ownedContext = undefined;
    if (owned && owned.state !== "closed") await owned.close();
  }
}
