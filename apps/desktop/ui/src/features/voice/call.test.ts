import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError, publishVoiceDeafened, voiceToken } from "../../api/client";
import { VoiceCall, connectionPingMs, selectedIcePair } from "./call";

const fake = vi.hoisted(() => ({
  microphone: {
    stop: vi.fn(), getRTCStatsReport: vi.fn(), isMuted: false, mute: vi.fn(), unmute: vi.fn(),
    constraints: { noiseSuppression: true }, getProcessor: vi.fn(), applyConstraints: vi.fn(),
    getSourceTrackSettings: () => ({}),
  },
  getLocalDevices: vi.fn(async () => [] as MediaDeviceInfo[]),
  outputSelectable: false,
  capture: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  publish: vi.fn(),
  handlers: new Map<string, () => void>(),
}));

vi.mock("livekit-client", () => ({
  createLocalAudioTrack: fake.capture,
  setLogLevel: vi.fn(),
  supportsAudioOutputSelection: () => fake.outputSelectable,
  Room: class {
    static getLocalDevices = (...args: unknown[]) => fake.getLocalDevices(...args as []);
    readonly canPlaybackAudio = true;
    readonly localParticipant = { publishTrack: fake.publish };
    connect = fake.connect;
    disconnect = fake.disconnect;
    switchActiveDevice = vi.fn(async () => true);
    startAudio = vi.fn(async () => {});
    on(name: string, handler: () => void) {
      fake.handlers.set(name, handler);
      return this;
    }
  },
  Track: { Source: { Microphone: "microphone" }, Kind: { Audio: "audio" } },
  isAudioTrack: (track: { kind: string }) => track.kind === "audio",
  RoomEvent: {
    TrackSubscribed: "trackSubscribed", TrackUnsubscribed: "trackUnsubscribed",
    AudioPlaybackStatusChanged: "audioPlayback", Reconnecting: "reconnecting", SignalReconnecting: "signalReconnecting",
    Reconnected: "reconnected", Disconnected: "disconnected", MediaDevicesChanged: "mediaDevicesChanged",
  },
}));

vi.mock("../../api/client", async (original) => {
  const actual = await original<typeof import("../../api/client")>();
  return { ...actual, voiceToken: vi.fn(), publishVoiceDeafened: vi.fn() };
});

const profile = { origin: "https://server.example", server_id: "fixture" };

beforeEach(() => {
  vi.resetAllMocks();
  fake.microphone.isMuted = false;
  fake.microphone.mute.mockImplementation(async () => { fake.microphone.isMuted = true; });
  fake.microphone.unmute.mockImplementation(async () => { fake.microphone.isMuted = false; });
  fake.getLocalDevices.mockResolvedValue([]);
  fake.outputSelectable = false;
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn() } });
  fake.capture.mockResolvedValue(fake.microphone);
  fake.disconnect.mockResolvedValue(undefined);
  fake.handlers.clear();
  vi.mocked(voiceToken).mockResolvedValue({ token: "voice-token", expires_at: "2030-01-01T00:00:00Z" });
  vi.mocked(publishVoiceDeafened).mockResolvedValue(undefined);
});

afterEach(() => vi.unstubAllGlobals());

describe("voice call", () => {
  it("publishes deafen in order and resends it after reconnecting", async () => {
    const publish = vi.mocked(publishVoiceDeafened);
    const call = new VoiceCall(profile, "session", vi.fn());
    await call.join("room");
    await vi.waitFor(() => expect(publish).toHaveBeenLastCalledWith(profile, "session", "room", false, expect.any(AbortSignal)));
    let finish!: () => void;
    publish.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    await call.toggleDeafen();
    await vi.waitFor(() => expect(publish).toHaveBeenLastCalledWith(profile, "session", "room", true, expect.any(AbortSignal)));
    await call.toggleMute();
    expect(publish).toHaveBeenCalledTimes(2);
    finish();
    await vi.waitFor(() => expect(publish).toHaveBeenLastCalledWith(profile, "session", "room", false, expect.any(AbortSignal)));
    fake.handlers.get("reconnecting")?.();
    await call.toggleDeafen();
    expect(publish).toHaveBeenCalledTimes(3);
    fake.handlers.get("reconnected")?.();
    await vi.waitFor(() => expect(publish).toHaveBeenLastCalledWith(profile, "session", "room", true, expect.any(AbortSignal)));
    await call.leave();
  });

  it("persists participant levels per server and account and clamps them on older WebViews", () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key),
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    vi.stubGlobal("AudioContext", class {});
    const call = new VoiceCall(profile, "session", vi.fn());
    expect(call.participantVolumeMax).toBe(200);
    call.setParticipantVolume("member", 175);
    call.setParticipantVolume("quiet", 0);
    call.setParticipantVolume("member", 201);
    const reopened = new VoiceCall(profile, "new-session", vi.fn());
    expect(reopened.getParticipantVolume("member")).toBe(175);
    expect(reopened.getParticipantVolume("quiet")).toBe(0);
    expect(reopened.getParticipantVolume("other")).toBe(100);
    const otherServer = new VoiceCall({ ...profile, server_id: "other-server" }, "session", vi.fn());
    expect(otherServer.getParticipantVolume("quiet")).toBe(100);

    vi.stubGlobal("AudioContext", undefined);
    const fallback = new VoiceCall(profile, "session", vi.fn());
    expect(fallback.participantVolumeMax).toBe(100);
    expect(fallback.getParticipantVolume("member")).toBe(100);
    expect(fallback.getParticipantVolume("quiet")).toBe(0);
    fallback.setParticipantVolume("quiet", 100);
    expect(new VoiceCall(profile, "session", vi.fn()).getParticipantVolume("quiet")).toBe(100);
  });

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

  it("extracts connection ping in milliseconds from selected candidate pair or remote inbound stats", async () => {
    const pairReport = new Map([
      ["transport", { type: "transport", selectedCandidatePairId: "pair" }],
      ["pair", { type: "candidate-pair", currentRoundTripTime: 0.0236 }],
    ]) as unknown as RTCStatsReport;
    expect(connectionPingMs(pairReport)).toBe(24);

    const fallbackReport = new Map([
      ["inbound", { type: "remote-inbound-rtp", roundTripTime: 0.0482 }],
    ]) as unknown as RTCStatsReport;
    expect(connectionPingMs(fallbackReport)).toBe(48);
    expect(connectionPingMs(undefined)).toBeUndefined();

    fake.microphone.getRTCStatsReport.mockResolvedValue(pairReport);
    const call = new VoiceCall(profile, "session", vi.fn());
    await call.join("room");
    await vi.waitFor(() => expect(call.getView().pingMs).toBe(24));
    fake.handlers.get("reconnecting")?.();
    expect(call.getView().pingMs).toBeUndefined();
    await call.leave();
  });

  it("toggles global mute/deafen outside a call, couples deafen to mute, and applies state on join", async () => {
    const call = new VoiceCall(profile, "session", vi.fn());
    expect(call.getView()).toMatchObject({ muted: false, deafened: false });

    // Deafen automatically mutes microphone.
    call.toggleDeafen();
    expect(call.getView()).toMatchObject({ muted: true, deafened: true });

    // Undeafen restores unmuted state because user wasn't manually muted.
    call.toggleDeafen();
    expect(call.getView()).toMatchObject({ muted: false, deafened: false });

    // Manual mute + deafen + undeafen keeps microphone muted.
    call.toggleMute();
    expect(call.getView()).toMatchObject({ muted: true, deafened: false });
    call.toggleDeafen();
    expect(call.getView()).toMatchObject({ muted: true, deafened: true });
    call.toggleDeafen();
    expect(call.getView()).toMatchObject({ muted: true, deafened: false });

    // Unmuting while deafened clears both deafen and mute.
    call.setDeafened(true);
    expect(call.getView()).toMatchObject({ muted: true, deafened: true });
    call.toggleMute();
    expect(call.getView()).toMatchObject({ muted: false, deafened: false });

    // Joining while deafened applies both deafened and muted immediately.
    call.setDeafened(true);
    await call.join("room");
    expect(fake.microphone.mute).toHaveBeenCalled();
    expect(call.getView()).toMatchObject({ phase: "connected", muted: true, deafened: true });

    // Leaving preserves global mute/deafen state.
    await call.leave();
    expect(call.getView()).toMatchObject({ phase: "idle", muted: true, deafened: true });
  });

  it("enumerates and selects audio devices outside a call and applies selected input on join", async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    fake.getLocalDevices.mockResolvedValue([
      { deviceId: "mic-1", kind: "audioinput", label: "USB Mic" } as MediaDeviceInfo,
      { deviceId: "out-1", kind: "audiooutput", label: "Headphones" } as MediaDeviceInfo,
    ]);
    const call = new VoiceCall(profile, "session", vi.fn());
    await call.refreshDevices();
    expect(call.getView().inputs).toEqual([
      { id: "default", label: "Системное устройство по умолчанию" },
      { id: "mic-1", label: "USB Mic" },
    ]);
    call.selectAudio("audioinput", "mic-1");
    expect(call.getView().input).toBe("mic-1");
    await call.join("room");
    expect(fake.capture).toHaveBeenLastCalledWith({ deviceId: "mic-1", noiseSuppression: true });
    await call.leave();
  });
});
