import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalAudioTrack } from "livekit-client";
import { computeAudioRms, LocalVoiceActivityMonitor, sameStringSet } from "./speaking";

describe("local voice activity monitor", () => {
  let rmsLevel = 0;
  let contextState: AudioContextState = "running";
  let sourceDisconnect = vi.fn();
  let analyserDisconnect = vi.fn();
  let contextClose = vi.fn(async () => { contextState = "closed"; });
  let createMediaStreamSource = vi.fn();
  let trackListeners = new Map<string, Set<() => void>>();

  function createFakeMicrophone(mediaTrack?: Partial<MediaStreamTrack>) {
    trackListeners = new Map();
    const mic = {
      isMuted: false,
      mediaStreamTrack: (mediaTrack ?? { readyState: "live" }) as MediaStreamTrack,
      on: vi.fn((event: string, listener: () => void) => {
        const set = trackListeners.get(event) ?? new Set();
        set.add(listener);
        trackListeners.set(event, set);
      }),
      off: vi.fn((event: string, listener: () => void) => {
        trackListeners.get(event)?.delete(listener);
      }),
    };
    return mic;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    rmsLevel = 0;
    contextState = "running";
    sourceDisconnect = vi.fn();
    analyserDisconnect = vi.fn();
    contextClose = vi.fn(async () => { contextState = "closed"; });
    createMediaStreamSource = vi.fn(() => ({
      connect: vi.fn(),
      disconnect: sourceDisconnect,
    }));

    class FakeMediaStream {
      constructor(readonly tracks: MediaStreamTrack[]) {}
    }

    class FakeAudioContext {
      get state() { return contextState; }
      resume = vi.fn(async () => { contextState = "running"; });
      close = contextClose;
      createMediaStreamSource = createMediaStreamSource;
      createAnalyser = vi.fn(() => ({
        fftSize: 512,
        smoothingTimeConstant: 0.2,
        disconnect: analyserDisconnect,
        getFloatTimeDomainData: (buffer: Float32Array) => {
          buffer.fill(rmsLevel);
        },
      }));
    }

    vi.stubGlobal("MediaStream", FakeMediaStream);
    vi.stubGlobal("AudioContext", FakeAudioContext);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("computes RMS and compares string sets accurately", () => {
    expect(computeAudioRms(new Float32Array(0))).toBe(0);
    expect(computeAudioRms(new Float32Array([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5);
    expect(sameStringSet(new Set(["a", "b"]), new Set(["b", "a"]))).toBe(true);
    expect(sameStringSet(new Set(["a"]), new Set(["b"]))).toBe(false);
    expect(sameStringSet(new Set(["a"]), new Set(["a", "b"]))).toBe(false);
  });

  it("detects speech with hysteresis and hangover, suppresses on mute, and cleans up resources", () => {
    const mic = createFakeMicrophone();
    const changes: boolean[] = [];
    const monitor = new LocalVoiceActivityMonitor(
      mic as unknown as LocalAudioTrack,
      (speaking) => changes.push(speaking),
      { pollMs: 50, hangoverMs: 200 },
    );

    monitor.start(false);
    expect(createMediaStreamSource).toHaveBeenCalledTimes(1);

    // Silence stays inactive.
    vi.advanceTimersByTime(100);
    expect(changes).toEqual([]);

    // Above start threshold activates speaking immediately on next tick.
    rmsLevel = 0.04;
    vi.advanceTimersByTime(50);
    expect(changes).toEqual([true]);

    // Brief drop below stop threshold stays active during hangover window.
    rmsLevel = 0.002;
    vi.advanceTimersByTime(150);
    expect(changes).toEqual([true]);

    // After hangover expires, speaking turns off.
    vi.advanceTimersByTime(100);
    expect(changes).toEqual([true, false]);

    // Speaking again, then muting immediately turns indicator off without waiting for hangover.
    rmsLevel = 0.05;
    vi.advanceTimersByTime(50);
    expect(changes).toEqual([true, false, true]);

    monitor.setSuppressed(true);
    expect(changes).toEqual([true, false, true, false]);

    // Remains suppressed even with loud input while muted.
    vi.advanceTimersByTime(150);
    expect(changes).toEqual([true, false, true, false]);

    // Re-enabling unmutes detection.
    monitor.setSuppressed(false);
    vi.advanceTimersByTime(50);
    expect(changes).toEqual([true, false, true, false, true]);

    // Track replacement (e.g. RNNoise toggle) reattaches media stream source cleanly.
    mic.mediaStreamTrack = { readyState: "live" } as MediaStreamTrack;
    for (const listener of trackListeners.get("trackProcessorUpdate") ?? []) listener();
    expect(createMediaStreamSource).toHaveBeenCalledTimes(2);
    expect(sourceDisconnect).toHaveBeenCalledTimes(1);

    // Stopping disconnects graph, closes context, and clears speaking.
    monitor.stop();
    expect(changes).toEqual([true, false, true, false, true, false]);
    expect(analyserDisconnect).toHaveBeenCalledTimes(1);
    expect(contextClose).toHaveBeenCalledTimes(1);
  });
});
