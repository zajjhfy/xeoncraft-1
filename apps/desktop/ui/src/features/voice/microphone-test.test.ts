import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalAudioTrack } from "livekit-client";
import { MicrophoneTest } from "./microphone-test";
import type { MicrophoneTestView } from "./microphone-test";

const fake = vi.hoisted(() => ({
  createLocalAudioTrack: vi.fn(),
  createRnnoise: vi.fn(),
}));

vi.mock("livekit-client", () => ({
  createLocalAudioTrack: fake.createLocalAudioTrack,
}));

vi.mock("./rnnoise", () => ({
  RnnoiseProcessor: { create: fake.createRnnoise },
}));

type MockProcessor = {
  name: string;
  processedTrack?: MediaStreamTrack;
  setGain?: (gain: number) => void;
  init?: (options: { track: MediaStreamTrack; audioContext: AudioContext; localTrack: unknown }) => Promise<void>;
  restart?: (options: { track: MediaStreamTrack; audioContext: AudioContext; localTrack: unknown }) => Promise<void>;
  destroy?: () => Promise<void>;
};

function createFakeTrack(initial: MediaTrackConstraints = { noiseSuppression: true }) {
  let trackCounter = 0;
  const makeMediaTrack = (label: string) => ({ id: `${label}-${++trackCounter}`, stop: vi.fn() } as unknown as MediaStreamTrack);
  let rawTrack = makeMediaTrack("raw");

  const track = {
    isMuted: false,
    constraints: { ...initial } as MediaTrackConstraints,
    processor: undefined as MockProcessor | undefined,
    audioContext: undefined as AudioContext | undefined,
    get mediaStreamTrack(): MediaStreamTrack {
      return track.processor?.processedTrack ?? rawTrack;
    },
    get rawTrack(): MediaStreamTrack {
      return rawTrack;
    },
    stop: vi.fn(() => {
      rawTrack.stop();
      track.processor?.processedTrack?.stop();
      void track.processor?.destroy?.();
      track.processor = undefined;
    }),
    setAudioContext: vi.fn(async (context: AudioContext | undefined) => {
      track.audioContext = context;
    }),
    applyConstraints: vi.fn(async (constraints: MediaTrackConstraints) => {
      track.constraints = { ...track.constraints, ...constraints };
    }),
    getSourceTrackSettings: vi.fn((): MediaTrackSettings => ({
      noiseSuppression: typeof track.constraints.noiseSuppression === "boolean"
        ? track.constraints.noiseSuppression
        : undefined,
    })),
    restartTrack: vi.fn(async (constraints: MediaTrackConstraints) => {
      track.constraints = { ...track.constraints, ...constraints };
      rawTrack = makeMediaTrack("restarted");
      if (track.processor?.restart && track.audioContext) {
        await track.processor.restart({ track: rawTrack, audioContext: track.audioContext, localTrack: track });
      }
    }),
    getProcessor: () => track.processor,
    setProcessor: vi.fn(async (processor: MockProcessor) => {
      if (track.processor?.destroy) await track.processor.destroy();
      if (processor.init && track.audioContext) {
        await processor.init({ track: rawTrack, audioContext: track.audioContext, localTrack: track });
      }
      track.processor = processor;
    }),
    stopProcessor: vi.fn(async () => {
      if (track.processor?.destroy) await track.processor.destroy();
      track.processor = undefined;
    }),
  };
  return track;
}

class FakeNode {
  connectedTo: unknown[] = [];
  disconnect = vi.fn();
  connect = vi.fn((destination: unknown) => {
    this.connectedTo.push(destination);
    return destination;
  });
}

class FakeGainNode extends FakeNode {
  gain = { value: 1 };
}

class FakeAnalyserNode extends FakeNode {
  fftSize = 4;
  sampleValue = 0.1;
  getFloatTimeDomainData = vi.fn((samples: Float32Array) => {
    samples.fill(this.sampleValue);
  });
}

class FakeMediaStreamDestinationNode extends FakeNode {
  channelCount = 1;
  readonly track = { id: "gain-processed", stop: vi.fn() } as unknown as MediaStreamTrack;
  stream = { getAudioTracks: () => [this.track] } as unknown as MediaStream;
}

class FakeMediaStream {
  constructor(public readonly tracks: MediaStreamTrack[]) {}
  getTracks() {
    return this.tracks;
  }
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  state: AudioContextState = "suspended";
  readonly destination = new FakeNode();
  readonly sources: { stream: FakeMediaStream; node: FakeNode }[] = [];
  readonly gains: FakeGainNode[] = [];
  readonly analysers: FakeAnalyserNode[] = [];
  readonly destinations: FakeMediaStreamDestinationNode[] = [];
  resume = vi.fn(async () => { this.state = "running"; });
  close = vi.fn(async () => { this.state = "closed"; });
  setSinkId = vi.fn<(_id: string) => Promise<void>>(async () => undefined);

  constructor() {
    FakeAudioContext.instances.push(this);
  }

  createMediaStreamSource = vi.fn((stream: FakeMediaStream) => {
    const node = new FakeNode();
    this.sources.push({ stream, node });
    return node;
  });

  createAnalyser = vi.fn(() => {
    const analyser = new FakeAnalyserNode();
    this.analysers.push(analyser);
    return analyser;
  });

  createGain = vi.fn(() => {
    const gain = new FakeGainNode();
    this.gains.push(gain);
    return gain;
  });

  createMediaStreamDestination = vi.fn(() => {
    const destination = new FakeMediaStreamDestinationNode();
    this.destinations.push(destination);
    return destination;
  });
}

let rafId = 0;
let cancelFrame!: ReturnType<typeof vi.fn>;
let requestFrame!: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.resetAllMocks();
  FakeAudioContext.instances = [];
  rafId = 0;
  cancelFrame = vi.fn();
  requestFrame = vi.fn(() => ++rafId);

  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn() } });
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("MediaStream", FakeMediaStream);
  vi.stubGlobal("requestAnimationFrame", requestFrame);
  vi.stubGlobal("cancelAnimationFrame", cancelFrame);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("microphone test pipeline", () => {
  it("routes RNNoise-processed audio to both loopback output and level meter and cleans up on stop", async () => {
    const track = createFakeTrack({ noiseSuppression: false });
    fake.createLocalAudioTrack.mockResolvedValue(track);
    const processedTrack = { id: "rnnoise-track", stop: vi.fn() } as unknown as MediaStreamTrack;
    const rnnoise = {
      name: "rnnoise",
      processedTrack,
      setGain: vi.fn(),
      destroy: vi.fn(async () => { processedTrack.stop(); }),
    };
    fake.createRnnoise.mockResolvedValue(rnnoise);

    const reports = vi.fn<(view: MicrophoneTestView) => void>();
    const test = new MicrophoneTest(
      {
        input: "mic-1",
        output: "sink-1",
        noiseSuppression: "rnnoise",
        volumes: { microphone: 70, output: 50 },
      },
      reports,
    );

    await test.start();

    expect(fake.createLocalAudioTrack).toHaveBeenCalledWith({ deviceId: "mic-1", noiseSuppression: false });
    expect(track.setAudioContext).toHaveBeenCalledExactlyOnceWith(FakeAudioContext.instances[0]);
    expect(rnnoise.setGain).toHaveBeenCalledWith(0.7);
    expect(track.setProcessor).toHaveBeenCalledWith(rnnoise);

    const context = FakeAudioContext.instances[0];
    expect(context.setSinkId).toHaveBeenCalledWith("sink-1");
    expect(context.sources).toHaveLength(1);
    expect(context.sources[0].stream.tracks).toEqual([processedTrack]);
    // Verify graph: processed source -> analyser -> outputGain -> destination.
    const analyser = context.analysers[0];
    const outputGain = context.gains[0];
    expect(context.sources[0].node.connectedTo).toEqual([analyser]);
    expect(analyser.connectedTo).toEqual([outputGain]);
    expect(outputGain.connectedTo).toEqual([context.destination]);
    expect(outputGain.gain.value).toBe(0.5);
    expect(reports.mock.lastCall?.[0]).toMatchObject({ active: true, meter: expect.closeTo(0.6, 5) });

    test.stop();

    expect(cancelFrame).toHaveBeenCalledWith(1);
    expect(context.sources[0].node.disconnect).toHaveBeenCalled();
    expect(analyser.disconnect).toHaveBeenCalled();
    expect(outputGain.disconnect).toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(rnnoise.destroy).toHaveBeenCalledTimes(1);
    expect(processedTrack.stop).toHaveBeenCalled();
    expect(context.close).toHaveBeenCalledTimes(1);
    expect(reports.mock.lastCall?.[0]).toEqual({ active: false, meter: 0 });
  });

  it("applies noise suppression mode switches live without restarting the test", async () => {
    const track = createFakeTrack({ noiseSuppression: true });
    fake.createLocalAudioTrack.mockResolvedValue(track);
    const processedTrack = { id: "rnnoise-live", stop: vi.fn() } as unknown as MediaStreamTrack;
    const rnnoise = {
      name: "rnnoise",
      processedTrack,
      setGain: vi.fn(),
      destroy: vi.fn(async () => { processedTrack.stop(); }),
    };
    fake.createRnnoise.mockResolvedValue(rnnoise);

    const reports = vi.fn<(view: MicrophoneTestView) => void>();
    const test = new MicrophoneTest(
      {
        input: "default",
        output: "default",
        noiseSuppression: "standard",
        volumes: { microphone: 100, output: 100 },
      },
      reports,
    );

    await test.start();
    const context = FakeAudioContext.instances[0];
    expect(context.sources[0].stream.tracks).toEqual([track.rawTrack]);

    // Switch standard -> rnnoise live.
    await test.setNoiseSuppression("rnnoise");
    expect(track.setProcessor).toHaveBeenCalledWith(rnnoise);
    expect(track.constraints.noiseSuppression).toBe(false);
    expect(context.sources).toHaveLength(2);
    expect(context.sources[1].stream.tracks).toEqual([processedTrack]);
    expect(context.sources[0].node.disconnect).toHaveBeenCalled();

    // Switch rnnoise -> off live (also verify Chromium restartTrack fallback when settings stay stale).
    track.getSourceTrackSettings.mockReturnValueOnce({ noiseSuppression: true });
    await test.setNoiseSuppression("off");
    expect(track.restartTrack).toHaveBeenCalledTimes(1);
    expect(track.stopProcessor).toHaveBeenCalledTimes(1);
    expect(track.constraints.noiseSuppression).toBe(false);
    expect(context.sources).toHaveLength(3);
    expect(context.sources[2].stream.tracks).toEqual([track.rawTrack]);

    // Switch off -> standard live.
    await test.setNoiseSuppression("standard");
    expect(track.constraints.noiseSuppression).toBe(true);

    test.stop();
  });

  it("falls back to WebRTC on RNNoise load error and runtime processorerror", async () => {
    const track = createFakeTrack({ noiseSuppression: false });
    fake.createLocalAudioTrack.mockResolvedValue(track);
    fake.createRnnoise.mockRejectedValueOnce(new Error("WASM blocked"));

    const reports = vi.fn<(view: MicrophoneTestView) => void>();
    const test = new MicrophoneTest(
      {
        input: "default",
        output: "default",
        noiseSuppression: "rnnoise",
        volumes: { microphone: 100, output: 100 },
      },
      reports,
    );

    await test.start();
    expect(track.constraints.noiseSuppression).toBe(true);
    expect(reports.mock.lastCall?.[0].notice).toContain("WebRTC");

    // Re-try RNNoise after switching off and back on, then trigger runtime processorerror.
    const processedTrack = { id: "rnnoise-runtime", stop: vi.fn() } as unknown as MediaStreamTrack;
    const rnnoise = {
      name: "rnnoise",
      processedTrack,
      setGain: vi.fn(),
      destroy: vi.fn(async () => { processedTrack.stop(); }),
    };
    fake.createRnnoise.mockResolvedValueOnce(rnnoise);
    await test.setNoiseSuppression("off");
    await test.setNoiseSuppression("rnnoise");
    expect(reports.mock.lastCall?.[0].notice).toBeUndefined();

    const onError = fake.createRnnoise.mock.lastCall?.[1] as (() => void) | undefined;
    expect(onError).toBeTypeOf("function");
    onError?.();

    await vi.waitFor(() => expect(reports.mock.lastCall?.[0].notice).toContain("WebRTC"));
    expect(track.constraints.noiseSuppression).toBe(true);
    expect(track.getProcessor()).toBeUndefined();
    const context = FakeAudioContext.instances[0];
    expect(context.sources.at(-1)?.stream.tracks).toEqual([track.rawTrack]);

    test.stop();
  });

  it("switches input and output devices live and rolls back on input failure", async () => {
    const track = createFakeTrack({ deviceId: "mic-1", noiseSuppression: false });
    fake.createLocalAudioTrack.mockResolvedValue(track);
    const processedTrack = { id: "rnnoise-dev", stop: vi.fn() } as unknown as MediaStreamTrack;
    const rnnoise = {
      name: "rnnoise",
      processedTrack,
      setGain: vi.fn(),
      restart: vi.fn(async () => undefined),
      destroy: vi.fn(async () => { processedTrack.stop(); }),
    };
    fake.createRnnoise.mockResolvedValue(rnnoise);

    const reports = vi.fn<(view: MicrophoneTestView) => void>();
    const test = new MicrophoneTest(
      {
        input: "mic-1",
        output: "sink-1",
        noiseSuppression: "rnnoise",
        volumes: { microphone: 80, output: 100 },
      },
      reports,
    );

    await test.start();
    const context = FakeAudioContext.instances[0];

    // Switch input device while RNNoise is active.
    await test.setInput("mic-2");
    expect(track.restartTrack).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: { exact: "mic-2" },
      noiseSuppression: false,
    }));
    expect(rnnoise.restart).toHaveBeenCalledTimes(1);
    expect(rnnoise.setGain).toHaveBeenLastCalledWith(0.8);

    // Switch output device to default (empty sinkId).
    await test.setOutput("default");
    expect(context.setSinkId).toHaveBeenLastCalledWith("");

    // Failed input switch rolls back to mic-2 and reports an error.
    track.restartTrack.mockRejectedValueOnce(new DOMException("busy", "NotReadableError"));
    await test.setInput("mic-broken");
    expect(track.restartTrack).toHaveBeenLastCalledWith(expect.objectContaining({
      deviceId: { exact: "mic-2" },
    }));
    expect(reports.mock.lastCall?.[0].error).toContain("микрофон");

    test.stop();
  });

  it("applies microphone gain live through MicrophoneGain processor and output volume via outputGain", async () => {
    const track = createFakeTrack({ noiseSuppression: true });
    fake.createLocalAudioTrack.mockResolvedValue(track);

    const reports = vi.fn<(view: MicrophoneTestView) => void>();
    const test = new MicrophoneTest(
      {
        input: "default",
        output: "default",
        noiseSuppression: "standard",
        volumes: { microphone: 100, output: 100 },
      },
      reports,
    );

    await test.start();
    const context = FakeAudioContext.instances[0];
    expect(track.getProcessor()).toBeUndefined();

    // Lower microphone volume below 100% attaches MicrophoneGain and reconnects source to its processedTrack.
    test.setVolumes({ microphone: 40, output: 60 });
    expect(context.gains[0].gain.value).toBe(0.6);
    await vi.waitFor(() => expect(track.getProcessor()).toMatchObject({ name: "microphone-gain" }));
    const gainTrack = context.destinations[0].track;
    expect(context.sources.at(-1)?.stream.tracks).toEqual([gainTrack]);

    // Subsequent microphone volume update adjusts GainNode directly without adding a new source.
    const sourceCount = context.sources.length;
    test.setVolumes({ microphone: 25, output: 60 });
    expect(context.sources).toHaveLength(sourceCount);
    expect(context.gains[1].gain.value).toBe(0.25);

    test.stop();
  });

  it("stops a late microphone capture cleanly if stop() is called during startup", async () => {
    let release!: (track: LocalAudioTrack) => void;
    const track = createFakeTrack({ noiseSuppression: true });
    fake.createLocalAudioTrack.mockImplementationOnce(() => new Promise<LocalAudioTrack>((resolve) => {
      release = resolve;
    }));

    const reports = vi.fn<(view: MicrophoneTestView) => void>();
    const test = new MicrophoneTest(
      {
        input: "default",
        output: "default",
        noiseSuppression: "rnnoise",
        volumes: { microphone: 100, output: 100 },
      },
      reports,
    );

    const starting = test.start();
    await vi.waitFor(() => expect(fake.createLocalAudioTrack).toHaveBeenCalledTimes(1));

    test.stop();
    const reportCount = reports.mock.calls.length;
    release(track as unknown as LocalAudioTrack);
    await starting;

    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(FakeAudioContext.instances[0].close).toHaveBeenCalledTimes(1);
    expect(fake.createRnnoise).not.toHaveBeenCalled();
    expect(reports).toHaveBeenCalledTimes(reportCount);
  });
});
