import type { LocalAudioTrack } from "livekit-client";

type AudioProcessor = Parameters<LocalAudioTrack["setProcessor"]>[0];
type ProcessorOptions = Parameters<AudioProcessor["init"]>[0];

export class MicrophoneGain implements AudioProcessor {
  readonly name = "microphone-gain";
  processedTrack?: MediaStreamTrack;
  private source?: MediaStreamAudioSourceNode;
  private gain?: GainNode;

  constructor(private volume: number) {}

  setGain(volume: number) {
    this.volume = volume;
    if (this.gain) this.gain.gain.value = volume;
  }

  async init({ track, audioContext, localTrack }: ProcessorOptions) {
    const source = audioContext.createMediaStreamSource(new MediaStream([track]));
    const gain = audioContext.createGain();
    const destination = audioContext.createMediaStreamDestination();
    destination.channelCount = 1;
    gain.gain.value = this.volume;
    this.source = source;
    this.gain = gain;
    this.processedTrack = destination.stream.getAudioTracks()[0];
    this.processedTrack.enabled = track.enabled && !localTrack?.isMuted;
    source.connect(gain).connect(destination);
  }

  async restart(options: ProcessorOptions) {
    await this.destroy();
    await this.init(options);
  }

  async destroy() {
    this.source?.disconnect();
    this.gain?.disconnect();
    this.processedTrack?.stop();
    this.source = undefined;
    this.gain = undefined;
    this.processedTrack = undefined;
  }
}
