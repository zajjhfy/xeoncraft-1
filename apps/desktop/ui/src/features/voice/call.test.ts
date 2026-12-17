import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError, voiceToken } from "../../api/client";
import { VoiceCall, selectedIcePair } from "./call";

const fake = vi.hoisted(() => ({
  microphone: {
    stop: vi.fn(), getRTCStatsReport: vi.fn(), isMuted: false, mute: vi.fn(), unmute: vi.fn(),
    constraints: { noiseSuppression: true }, getProcessor: vi.fn(), applyConstraints: vi.fn(),
    getSourceTrackSettings: () => ({}),
  },
  capture: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  publish: vi.fn(),
  handlers: new Map<string, () => void>(),
}));

vi.mock("livekit-client", () => ({
  createLocalAudioTrack: fake.capture,
  setLogLevel: vi.fn(),
  supportsAudioOutputSelection: () => false,
  Room: class {
    static getLocalDevices = vi.fn(async () => []);
    readonly canPlaybackAudio = true;
    readonly localParticipant = { publishTrack: fake.publish };
    connect = fake.connect;
    disconnect = fake.disconnect;
    startAudio = vi.fn(async () => {});
    on(name: string, handler: () => void) {
      fake.handlers.set(name, handler);
      return this;
    }
  },
  Track: { Source: { Microphone: "microphone" }, Kind: { Audio: "audio" } },
  RoomEvent: {
    TrackSubscribed: "trackSubscribed", TrackUnsubscribed: "trackUnsubscribed",
    AudioPlaybackStatusChanged: "audioPlayback", Reconnecting: "reconnecting", SignalReconnecting: "signalReconnecting",
    Reconnected: "reconnected", Disconnected: "disconnected", MediaDevicesChanged: "mediaDevicesChanged",
  },
}));

vi.mock("../../api/client", async (original) => {
  const actual = await original<typeof import("../../api/client")>();
  return { ...actual, voiceToken: vi.fn() };
});

const profile = { origin: "https://server.example", server_id: "fixture" };

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn() } });
  fake.capture.mockResolvedValue(fake.microphone);
  fake.disconnect.mockResolvedValue(undefined);
  fake.handlers.clear();
  vi.mocked(voiceToken).mockResolvedValue({ token: "voice-token", expires_at: "2030-01-01T00:00:00Z" });
});

afterEach(() => vi.unstubAllGlobals());

describe("voice call", () => {
  it("restores local microphone and output volumes and validates controls", () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key),
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    const call = new VoiceCall(profile, "session", vi.fn());
    expect(call.getView().volumes).toEqual({ microphone: 100, output: 100 });
    call.setVolume("microphone", 0);
    call.setVolume("output", 55);
    call.setVolume("output", 101);
    call.setVolume("microphone", NaN);
    const reopened = new VoiceCall(profile, "session", vi.fn());
    expect(reopened.getView().volumes).toEqual({ microphone: 0, output: 55 });
  });

  it("defaults to WebRTC and saves the selected mode across calls and client restarts", async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key),
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    const first = new VoiceCall(profile, "session", vi.fn());
    await first.join("room");
    expect(fake.capture).toHaveBeenLastCalledWith({ noiseSuppression: true });
    await first.selectNoiseSuppression("off");
    expect(fake.microphone.applyConstraints).toHaveBeenLastCalledWith({ noiseSuppression: false });
    await first.leave();

    const reopened = new VoiceCall(profile, "session", vi.fn());
    expect(reopened.getView().noiseSuppression).toBe("off");
    await reopened.join("another-room");
    expect(fake.capture).toHaveBeenLastCalledWith({ noiseSuppression: false });
    await reopened.leave();
  });

  it("opens one room, lets LiveKit reconnect, and requests a fresh grant after terminal failure", async () => {
    const call = new VoiceCall(profile, "session", vi.fn());
    await call.join("room-a");
    await call.join("room-b");
    expect(fake.connect).toHaveBeenCalledExactlyOnceWith("wss://server.example/", "voice-token");
    expect(fake.publish).toHaveBeenCalledExactlyOnceWith(fake.microphone, { source: "microphone" });
    fake.handlers.get("signalReconnecting")?.();
    expect(call.getView().phase).toBe("reconnecting");
    fake.handlers.get("reconnecting")?.();
    expect(call.getView().phase).toBe("reconnecting");
    fake.handlers.get("reconnected")?.();
    expect(call.getView().phase).toBe("connected");
    expect(voiceToken).toHaveBeenCalledTimes(1);
    fake.handlers.get("disconnected")?.();
    await vi.waitFor(() => expect(call.getView().phase).toBe("idle"));
    expect(fake.microphone.stop).toHaveBeenCalledTimes(1);
    await call.join("room-b");
    expect(voiceToken).toHaveBeenLastCalledWith(profile, "session", "room-b", expect.any(AbortSignal));
    expect(voiceToken).toHaveBeenCalledTimes(2);
    await call.leave();
  });

  it("stops a late microphone grant after leaving and skips the canceled connection", async () => {
    let release!: () => void;
    fake.capture.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve(fake.microphone);
    }));
    const call = new VoiceCall(profile, "session", vi.fn());
    const joining = call.join("room");
    await call.leave();
    release();
    await joining;
    expect(fake.microphone.stop).toHaveBeenCalledTimes(1);
    expect(call.getView().phase).toBe("idle");
    expect(voiceToken).not.toHaveBeenCalled();
    expect(fake.connect).not.toHaveBeenCalled();
  });

  it("cleans up denied and invalid-session joins without leaking media", async () => {
    const expire = vi.fn();
    const call = new VoiceCall(profile, "session", expire);
    fake.capture.mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"));
    await call.join("room");
    expect(call.getView().error).toMatch(/микрофону/);
    vi.mocked(voiceToken).mockRejectedValueOnce(new HttpError(401, "SESSION_INVALID"));
    await call.join("room");
    expect(expire).toHaveBeenCalledExactlyOnceWith("session");
    expect(fake.microphone.stop).toHaveBeenCalledTimes(1);
    expect(fake.connect).not.toHaveBeenCalled();
  });

  it("reports selected ICE candidate types without exposing their addresses", () => {
    const report = new Map([
      ["transport", { type: "transport", selectedCandidatePairId: "pair" }],
      ["pair", { type: "candidate-pair", localCandidateId: "local", remoteCandidateId: "remote" }],
      ["local", { type: "local-candidate", candidateType: "host", protocol: "udp", address: "100.64.0.1" }],
      ["remote", { type: "remote-candidate", candidateType: "srflx", address: "100.64.0.2" }],
    ]) as unknown as RTCStatsReport;
    expect(selectedIcePair(report)).toBe("UDP · host → srflx");
    expect(selectedIcePair(undefined)).toBeUndefined();
  });
});
