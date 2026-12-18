import { createLocalAudioTrack } from "livekit-client";
import type { AudioCaptureOptions, LocalAudioTrack } from "livekit-client";
import { MicrophoneGain } from "./microphone-gain";
import type { NoiseSuppressionMode } from "./noise-suppression";
import type { RnnoiseProcessor } from "./rnnoise";

export const DEFAULT_AUDIO_DEVICE = "default";
export const NOISE_SUPPRESSION_ERROR = "Не удалось применить выбранное шумоподавление.";
export const RNNOISE_FALLBACK = "RNNoise недоступно. Используется стандартное шумоподавление (WebRTC).";

export function microphoneCaptureOptions(input: string, mode: NoiseSuppressionMode): AudioCaptureOptions {
  const noiseSuppression = mode === "standard";
  return input && input !== DEFAULT_AUDIO_DEVICE
    ? { deviceId: input, noiseSuppression }
    : { noiseSuppression };
}

export async function captureMicrophoneTrack(
  input: string,
  mode: NoiseSuppressionMode,
): Promise<{ track: LocalAudioTrack; fallbackToDefault: boolean }> {
  try {
    const track = await createLocalAudioTrack(microphoneCaptureOptions(input, mode));
    return { track, fallbackToDefault: false };
  } catch (error) {
    if (
      input !== DEFAULT_AUDIO_DEVICE
      && error instanceof Error
      && (error.name === "NotFoundError" || error.name === "OverconstrainedError")
    ) {
      const track = await createLocalAudioTrack(microphoneCaptureOptions(DEFAULT_AUDIO_DEVICE, mode));
      return { track, fallbackToDefault: true };
    }
    throw error;
  }
}

export function updateMicrophoneGain(microphone: LocalAudioTrack, microphoneVolume: number): boolean {
  const processor = microphone.getProcessor();
  if (processor && "setGain" in processor && typeof processor.setGain === "function") {
    processor.setGain(microphoneVolume / 100);
    return true;
  }
  return false;
}

export async function applyMicrophoneGain(
  microphone: LocalAudioTrack,
  microphoneVolume: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  const gain = microphoneVolume / 100;
  if (updateMicrophoneGain(microphone, microphoneVolume)) return;
  if (!microphone.getProcessor() && gain !== 1) {
    await microphone.setProcessor(new MicrophoneGain(gain));
  }
}

export async function setCaptureSuppression(
  microphone: LocalAudioTrack,
  enabled: boolean,
  signal: AbortSignal,
): Promise<void> {
  const previous = microphone.constraints;
  const next = { ...previous, noiseSuppression: enabled };
  if (previous.noiseSuppression !== enabled) await microphone.applyConstraints(next);
  signal.throwIfAborted();
  const active = microphone.getSourceTrackSettings().noiseSuppression;
  // Chromium can accept applyConstraints while keeping the original audio processing.
  if (active === undefined || active === enabled) return;
  try {
    await microphone.restartTrack(next);
  } catch (error) {
    if (!signal.aborted) await microphone.restartTrack({ ...previous }).catch(() => undefined);
    throw error;
  }
}

export async function setWebRtcSuppression(
  microphone: LocalAudioTrack,
  enabled: boolean,
  microphoneVolume: number,
  signal: AbortSignal,
): Promise<void> {
  await setCaptureSuppression(microphone, enabled, signal);
  signal.throwIfAborted();
  if (microphone.getProcessor()?.name === "rnnoise") await microphone.stopProcessor();
  await applyMicrophoneGain(microphone, microphoneVolume, signal);
}

export async function applyMicrophoneNoiseSuppression({
  microphone,
  mode,
  microphoneVolume,
  signal,
  onRuntimeFallback,
}: {
  microphone: LocalAudioTrack;
  mode: NoiseSuppressionMode;
  microphoneVolume: number;
  signal: AbortSignal;
  onRuntimeFallback: (processor: RnnoiseProcessor) => void;
}): Promise<string | undefined> {
  if (signal.aborted) return undefined;
  if (mode !== "rnnoise") {
    await setWebRtcSuppression(microphone, mode === "standard", microphoneVolume, signal);
    return undefined;
  }
  try {
    if (microphone.getProcessor()?.name !== "rnnoise") {
      const { RnnoiseProcessor: Rnnoise } = await import("./rnnoise");
      const processor = await Rnnoise.create(signal, () => onRuntimeFallback(processor));
      signal.throwIfAborted();
      processor.setGain(microphoneVolume / 100);
      await microphone.setProcessor(processor);
    } else {
      updateMicrophoneGain(microphone, microphoneVolume);
    }
    signal.throwIfAborted();
    await setCaptureSuppression(microphone, false, signal);
    return undefined;
  } catch {
    signal.throwIfAborted();
    await setWebRtcSuppression(microphone, true, microphoneVolume, signal);
    return RNNOISE_FALLBACK;
  }
}
