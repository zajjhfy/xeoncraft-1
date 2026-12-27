import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HttpError, publishScreenShareMeta, publishScreenSharePreview, publishScreenShareWatching, publishVoiceDeafened,
  screenShareToken, voiceToken,
} from "../../api/client";
import {
  onScreenShareNotice, onScreenSharePreview, pickScreenShare, startScreenShare, stopScreenShare,
  supportsNativeScreenShare,
} from "../../native/desktop";
import type { SoundEffect } from "../sound-effects";
import { VoiceCall, connectionPingMs, selectedIcePair } from "./call";

type FakeVideoElement = {
  srcObject: unknown;
  pause: ReturnType<typeof vi.fn>;
};

type FakeTrack = {
  kind: "audio" | "video";
  source?: string;
  stop: ReturnType<typeof vi.fn>;
  attachedElements?: FakeVideoElement[];
  detach?: ReturnType<typeof vi.fn>;
  on?: (event: string, listener: () => void) => void;
  off?: (event: string, listener: () => void) => void;
  mediaStreamTrack?: {
    readyState: string;
    stop?: ReturnType<typeof vi.fn>;
    addEventListener: ReturnType<typeof vi.fn>;
    removeEventListener: ReturnType<typeof vi.fn>;
    triggerEnded?: () => void;
  };
};

type FakePublication = {
  source: string;
  trackSid: string;
  isMuted: boolean;
  isSubscribed?: boolean;
  track?: FakeTrack;
};

type FakeParticipant = {
  identity: string;
  metadata?: string;
  name?: string;
  isLocal?: boolean;
  isSpeaking?: boolean;
  attributes?: Record<string, string>;
  trackPublications?: Map<string, FakePublication>;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  off?: (event: string, listener: (...args: unknown[]) => void) => void;
  emit?: (event: string, ...args: unknown[]) => void;
};

function createEmitterParticipant(base: Omit<FakeParticipant, "on" | "off" | "emit">): FakeParticipant {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  return {
    ...base,
    trackPublications: base.trackPublications ?? new Map(),
    on(event, listener) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
    },
    off(event, listener) {
      listeners.get(event)?.delete(listener);
    },
    emit(event, ...args) {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
  };
}

function remotePublication(source: string, trackSid: string, track?: FakeTrack, canPause = true) {
  let desired = false;
  let enabled = true;
  const publication = {
    source, trackSid, isMuted: false, track,
    get isDesired() { return desired; },
    get isSubscribed() { return desired && Boolean(publication.track); },
    get isEnabled() { return enabled; },
    setSubscribed: vi.fn((value: boolean) => { desired = value; }),
    setEnabled: canPause ? vi.fn((value: boolean) => { enabled = value; }) : undefined,
  };
  return publication;
}

function remoteAudioTrack() {
  const element = { volume: 1, muted: false, remove: vi.fn() };
  const track = { kind: "audio" as const, stop: vi.fn(), attach: vi.fn(() => element), detach: vi.fn() };
  return { track, element };
}

function createFakeMediaTrack() {
  const listeners = new Set<() => void>();
  const track = {
    readyState: "live",
    stop: vi.fn(() => { track.readyState = "ended"; }),
    addEventListener: vi.fn((event: string, listener: () => void) => {
      if (event === "ended") listeners.add(listener);
    }),
    removeEventListener: vi.fn((event: string, listener: () => void) => {
      if (event === "ended") listeners.delete(listener);
    }),
    triggerEnded() {
      track.readyState = "ended";
      for (const listener of [...listeners]) {
        listeners.delete(listener);
        listener();
      }
    },
  };
  return track;
}

const fake = vi.hoisted(() => ({
  microphone: {
    stop: vi.fn(), getRTCStatsReport: vi.fn(), isMuted: false, mute: vi.fn(), unmute: vi.fn(),
    constraints: { noiseSuppression: true }, getProcessor: vi.fn(), applyConstraints: vi.fn(),
    getSourceTrackSettings: () => ({}),
  },
  roomOptions: undefined as unknown,
  getLocalDevices: vi.fn(async () => [] as MediaDeviceInfo[]),
  outputSelectable: false,
  capture: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  publish: vi.fn(),
  unpublish: vi.fn(),
  setScreenShareEnabled: vi.fn(),
  localTrackPublications: new Map<string, FakePublication>(),
  localListeners: new Map<string, Set<(...args: unknown[]) => void>>(),
  localIsSpeaking: false,
  remoteParticipants: new Map<string, FakeParticipant>(),
  handlers: new Map<string, (...args: unknown[]) => void>(),
}));

vi.mock("livekit-client", () => ({
  createLocalAudioTrack: fake.capture,
  setLogLevel: vi.fn(),
  supportsAudioOutputSelection: () => fake.outputSelectable,
  VideoPreset: class {
    width: number;
    height: number;
    encoding: { maxBitrate: number; maxFramerate?: number; priority?: RTCPriorityType };
    constructor(width: number, height: number, maxBitrate: number, maxFramerate?: number, priority?: RTCPriorityType) {
      this.width = width;
      this.height = height;
      this.encoding = { maxBitrate, maxFramerate, priority };
    }
  },
  Room: class {
    static getLocalDevices = (...args: unknown[]) => fake.getLocalDevices(...args as []);
    constructor(options?: unknown) {
      fake.roomOptions = options;
    }
    readonly canPlaybackAudio = true;
    readonly localParticipant = {
      identity: "local-session",
      metadata: "self-user",
      name: "Я",
      isLocal: true,
      get isSpeaking() { return fake.localIsSpeaking; },
      trackPublications: fake.localTrackPublications,
      publishTrack: fake.publish,
      unpublishTrack: fake.unpublish,
      setScreenShareEnabled: fake.setScreenShareEnabled,
      on(event: string, listener: (...args: unknown[]) => void) {
        const set = fake.localListeners.get(event) ?? new Set();
        set.add(listener);
        fake.localListeners.set(event, set);
      },
      off(event: string, listener: (...args: unknown[]) => void) {
        fake.localListeners.get(event)?.delete(listener);
      },
    };
    readonly remoteParticipants = fake.remoteParticipants;
    connect = fake.connect;
    disconnect = fake.disconnect;
    switchActiveDevice = vi.fn(async () => true);
    startAudio = vi.fn(async () => {});
    on(name: string, handler: (...args: unknown[]) => void) {
      fake.handlers.set(name, handler);
      return this;
    }
  },
  Track: {
    Source: {
      Microphone: "microphone",
      ScreenShare: "screen_share",
      ScreenShareAudio: "screen_share_audio",
    },
    Kind: { Audio: "audio", Video: "video" },
  },
  isAudioTrack: (track: { kind: string }) => track.kind === "audio",
  isVideoTrack: (track: { kind: string }) => track.kind === "video",
  ParticipantEvent: {
    IsSpeakingChanged: "isSpeakingChanged",
  },
  TrackEvent: {
    TrackProcessorUpdate: "trackProcessorUpdate",
    Restarted: "restarted",
    Ended: "ended",
  },
  RoomEvent: {
    TrackSubscribed: "trackSubscribed",
    TrackUnsubscribed: "trackUnsubscribed",
    TrackPublished: "trackPublished",
    TrackUnpublished: "trackUnpublished",
    LocalTrackPublished: "localTrackPublished",
    LocalTrackUnpublished: "localTrackUnpublished",
    TrackMuted: "trackMuted",
    TrackUnmuted: "trackUnmuted",
    ActiveSpeakersChanged: "activeSpeakersChanged",
    ParticipantAttributesChanged: "participantAttributesChanged",
    ParticipantConnected: "participantConnected",
    ParticipantDisconnected: "participantDisconnected",
    AudioPlaybackStatusChanged: "audioPlayback",
    Reconnecting: "reconnecting",
    SignalReconnecting: "signalReconnecting",
    Reconnected: "reconnected",
    Disconnected: "disconnected",
    MediaDevicesChanged: "mediaDevicesChanged",
  },
}));

vi.mock("../../api/client", async (original) => {
  const actual = await original<typeof import("../../api/client")>();
  return {
    ...actual,
    voiceToken: vi.fn(),
    screenShareToken: vi.fn(),
    publishVoiceDeafened: vi.fn(),
    publishScreenShareMeta: vi.fn(),
    publishScreenSharePreview: vi.fn(),
    publishScreenShareWatching: vi.fn(),
  };
});

vi.mock("../../native/desktop", () => ({
  onScreenShareNotice: vi.fn(),
  onScreenSharePreview: vi.fn(),
  pickScreenShare: vi.fn(), startScreenShare: vi.fn(), stopScreenShare: vi.fn(),
  supportsNativeScreenShare: vi.fn(() => false),
}));

const profile = { origin: "https://server.example", server_id: "fixture" };

beforeEach(() => {
  vi.resetAllMocks();
  fake.roomOptions = undefined;
  vi.mocked(onScreenShareNotice).mockResolvedValue(() => undefined);
  vi.mocked(onScreenSharePreview).mockResolvedValue(() => undefined);
  fake.microphone.isMuted = false;
  fake.microphone.mute.mockImplementation(async () => { fake.microphone.isMuted = true; });
  fake.microphone.unmute.mockImplementation(async () => { fake.microphone.isMuted = false; });
  fake.getLocalDevices.mockResolvedValue([]);
  fake.outputSelectable = false;
  vi.stubGlobal("navigator", {
    mediaDevices: {
      getUserMedia: vi.fn(),
      getDisplayMedia: vi.fn(),
    },
  });
  fake.capture.mockResolvedValue(fake.microphone);
  fake.disconnect.mockResolvedValue(undefined);
  fake.unpublish.mockResolvedValue(undefined);
  fake.setScreenShareEnabled.mockResolvedValue(undefined);
  fake.localTrackPublications.clear();
  fake.localListeners.clear();
  fake.localIsSpeaking = false;
  fake.remoteParticipants.clear();
  fake.handlers.clear();
  vi.mocked(voiceToken).mockResolvedValue({ token: "voice-token", expires_at: "2030-01-01T00:00:00Z" });
  vi.mocked(publishVoiceDeafened).mockResolvedValue(undefined);
  vi.mocked(publishScreenShareMeta).mockResolvedValue(undefined);
  vi.mocked(publishScreenSharePreview).mockResolvedValue(undefined);
  vi.mocked(publishScreenShareWatching).mockResolvedValue(undefined);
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

  it("ignores repeated joins to the active room, switches cleanly to another room, and requests a fresh grant after terminal failure", async () => {
    const call = new VoiceCall(profile, "session", vi.fn());
    await call.join("room-a");
    // Repeated join to the same active channel does not disconnect or reconnect.
    await call.join("room-a");
    expect(fake.connect).toHaveBeenCalledExactlyOnceWith("wss://server.example/", "voice-token", { autoSubscribe: false });
    expect(fake.roomOptions).toEqual({
      disconnectOnPageLeave: true,
      webAudioMix: expect.any(Boolean),
      adaptiveStream: { pixelDensity: "screen" },
      dynacast: true,
    });
    expect(fake.publish).toHaveBeenCalledExactlyOnceWith(fake.microphone, { source: "microphone" });
    expect(fake.disconnect).not.toHaveBeenCalled();

    fake.handlers.get("signalReconnecting")?.();
    expect(call.getView().phase).toBe("reconnecting");
    fake.handlers.get("reconnecting")?.();
    expect(call.getView().phase).toBe("reconnecting");
    fake.handlers.get("reconnected")?.();
    expect(call.getView().phase).toBe("connected");
    expect(voiceToken).toHaveBeenCalledTimes(1);

    // Switching to another voice channel cleanly disconnects from room-a and joins room-b.
    await call.join("room-b");
    expect(fake.disconnect).toHaveBeenCalledTimes(1);
    expect(voiceToken).toHaveBeenLastCalledWith(profile, "session", "room-b", expect.any(AbortSignal));
    expect(voiceToken).toHaveBeenCalledTimes(2);
    expect(call.getView()).toMatchObject({ phase: "connected", channelId: "room-b" });

    fake.handlers.get("disconnected")?.();
    await vi.waitFor(() => expect(call.getView().phase).toBe("idle"));
    expect(fake.microphone.stop).toHaveBeenCalledTimes(2);

    await call.join("room-c");
    expect(voiceToken).toHaveBeenLastCalledWith(profile, "session", "room-c", expect.any(AbortSignal));
    expect(voiceToken).toHaveBeenCalledTimes(3);
    await call.leave();
  });

  it("cancels superseded channel switches without leaking media", async () => {
    let releaseDisconnect!: () => void;
    const call = new VoiceCall(profile, "session", vi.fn());
    await call.join("room-a");

    fake.disconnect.mockImplementationOnce(() => new Promise<void>((resolve) => {
      releaseDisconnect = resolve;
    }));
    const phases: string[] = [];
    const unsubscribe = call.subscribe(() => phases.push(call.getView().phase));
    const switchingToB = call.join("room-b");
    expect(call.getView()).toMatchObject({ phase: "joining", channelId: "room-b" });
    const switchingToC = call.join("room-c");
    expect(call.getView()).toMatchObject({ phase: "joining", channelId: "room-c" });
    releaseDisconnect();
    await Promise.all([switchingToB, switchingToC]);

    expect(call.getView()).toMatchObject({ phase: "connected", channelId: "room-c" });
    expect(phases).not.toContain("idle");
    expect(voiceToken).toHaveBeenCalledTimes(2);
    expect(voiceToken).toHaveBeenLastCalledWith(profile, "session", "room-c", expect.any(AbortSignal));
    unsubscribe();
    await call.leave();
  });

  it("cancels the destination when leaving during a channel switch", async () => {
    let releaseDisconnect!: () => void;
    const call = new VoiceCall(profile, "session", vi.fn());
    await call.join("room-a");
    fake.disconnect.mockImplementationOnce(() => new Promise<void>((resolve) => {
      releaseDisconnect = resolve;
    }));

    const switching = call.join("room-b");
    const leaving = call.leave();
    expect(call.getView().phase).toBe("idle");
    releaseDisconnect();
    await Promise.all([switching, leaving]);
    expect(call.getView().phase).toBe("idle");
    expect(voiceToken).toHaveBeenCalledTimes(1);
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

  it("tracks speaking indicators for local and remote participants and suppresses local speech when muted", async () => {
    const remote = createEmitterParticipant({
      identity: "peer-1",
      metadata: "u-peer",
      name: "Олег",
    });
    fake.remoteParticipants.set("peer-1", remote);

    const call = new VoiceCall(profile, "session", vi.fn(), undefined, "self-user");
    await call.join("room");
    expect(call.getView().speakingUserIds.size).toBe(0);

    // Local participant speaking via ParticipantEvent.IsSpeakingChanged.
    for (const listener of fake.localListeners.get("isSpeakingChanged") ?? []) listener(true);
    expect(call.getView().speakingUserIds.has("self-user")).toBe(true);

    // Muting immediately suppresses local speaking even while LiveKit still reports active speaker.
    await call.toggleMute();
    expect(call.getView().speakingUserIds.has("self-user")).toBe(false);

    // ActiveSpeakersChanged updates remote speaking while keeping muted local participant silent.
    fake.handlers.get("activeSpeakersChanged")?.([
      { identity: "local-session", metadata: "self-user", isLocal: true },
      remote,
    ]);
    expect(call.getView().speakingUserIds.has("self-user")).toBe(false);
    expect(call.getView().speakingUserIds.has("u-peer")).toBe(true);

    // Unmuting restores local speaking indicator.
    await call.toggleMute();
    expect(call.getView().speakingUserIds.has("self-user")).toBe(true);

    // Remote IsSpeakingChanged(false) clears remote indicator.
    remote.emit?.("isSpeakingChanged", false);
    expect(call.getView().speakingUserIds.has("u-peer")).toBe(false);

    // Setting microphone volume to 0% suppresses local speaking.
    call.setVolume("microphone", 0);
    expect(call.getView().speakingUserIds.has("self-user")).toBe(false);

    await call.leave();
    expect(call.getView().speakingUserIds.size).toBe(0);
  });

  it("subscribes only to microphones on join, picks up late stream audio in the background, and unsubscribes on stop", async () => {
    const append = vi.fn();
    vi.stubGlobal("document", { body: { append } });
    const voice = remoteAudioTrack();
    const screenAudio = remoteAudioTrack();
    const microphone = remotePublication("microphone", "mic", voice.track);
    const video = remotePublication("screen_share", "screen-video");
    const camera = remotePublication("camera", "camera");
    const peer = createEmitterParticipant({
      identity: "peer", metadata: "author", trackPublications: new Map([["mic", microphone], ["camera", camera]]),
    });
    const publisher = createEmitterParticipant({
      identity: "screen:peer", metadata: "author", trackPublications: new Map([["video", video]]),
    });
    fake.remoteParticipants.set(peer.identity, peer);
    fake.remoteParticipants.set(publisher.identity, publisher);
    const call = new VoiceCall(profile, "session", vi.fn(), undefined, "self-user");
    call.setScreenVideoVisible(true);
    await call.join("room");

    const [preview] = call.getView().screenShares;
    expect(preview).toMatchObject({ viewing: false, userId: "author", hasAudio: false });
    expect(preview.track).toBeUndefined();
    expect(call.getView().roomParticipants.map(({ userId }) => userId)).toEqual(["self-user", "author"]);
    expect(call.getView().screenSharingUserIds.has("author")).toBe(true);
    expect(microphone.setSubscribed).toHaveBeenCalledExactlyOnceWith(true);
    expect(video.setSubscribed).not.toHaveBeenCalled();
    expect(camera.setSubscribed).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledExactlyOnceWith(voice.element);

    call.setStreamViewing(preview.id, true);
    expect(video.setSubscribed).toHaveBeenLastCalledWith(true);
    // Initial subscribe must not force setEnabled(true) before adaptiveStream attaches the element.
    expect(video.setEnabled).not.toHaveBeenCalled();
    const videoTrack: FakeTrack = { kind: "video", stop: vi.fn() };
    video.track = videoTrack;
    fake.handlers.get("trackSubscribed")?.(videoTrack, video, publisher);
    expect(call.getView().screenShares[0].track).toBe(videoTrack);
    expect(video.setEnabled).not.toHaveBeenCalled();

    call.setScreenVideoVisible(false);
    expect(video.setEnabled).toHaveBeenLastCalledWith(false);
    expect(video.setSubscribed).toHaveBeenCalledTimes(1);
    expect(call.getView().screenShares[0]).toMatchObject({ viewing: true, track: undefined });
    const audio = remotePublication("screen_share_audio", "screen-audio");
    publisher.trackPublications?.set("audio", audio);
    fake.handlers.get("trackPublished")?.(audio, publisher);
    expect(audio.setSubscribed).toHaveBeenCalledExactlyOnceWith(true);
    expect(call.getView().screenShares[0].hasAudio).toBe(true);
    audio.track = screenAudio.track;
    fake.handlers.get("trackSubscribed")?.(screenAudio.track, audio, publisher);
    expect(append).toHaveBeenLastCalledWith(screenAudio.element);

    call.setParticipantVolume("author", 40);
    expect(voice.element.volume).toBe(0.4);
    expect(screenAudio.element.volume).toBe(1);
    call.setStreamVolume(preview.id, 65);
    call.setStreamMuted(preview.id, true);
    expect(screenAudio.element).toMatchObject({ volume: 0, muted: true });
    expect(call.getView().screenShares[0].audio).toMatchObject({ volume: 0, muted: true, previousVolume: 65 });
    expect(voice.element).toMatchObject({ volume: 0.4, muted: false });
    const deafened = call.toggleDeafen();
    expect(voice.element.muted).toBe(true);
    expect(screenAudio.element.muted).toBe(true);
    await deafened;
    await call.toggleDeafen();
    expect(voice.element).toMatchObject({ volume: 0.4, muted: false });
    expect(screenAudio.element).toMatchObject({ volume: 0, muted: true });
    call.setStreamMuted(preview.id, false);
    expect(call.getView().screenShares[0].audio).toMatchObject({ volume: 65, muted: false });

    // Dragging volume to 0 from 30% mutes and remembers 30%; unmuting restores 30%.
    call.setStreamVolume(preview.id, 30);
    call.setStreamVolume(preview.id, 0);
    expect(call.getView().screenShares[0].audio).toMatchObject({ volume: 0, muted: true, previousVolume: 30 });
    expect(screenAudio.element).toMatchObject({ volume: 0, muted: true });
    call.setStreamMuted(preview.id, false);
    expect(call.getView().screenShares[0].audio).toMatchObject({ volume: 30, muted: false });
    expect(screenAudio.element).toMatchObject({ volume: 0.3, muted: false });

    // Smooth drag from 30% through intermediate values down to 0% still restores 30%.
    call.setStreamVolume(preview.id, 1);
    call.setStreamVolume(preview.id, 0, 30);
    call.setStreamMuted(preview.id, false);
    expect(call.getView().screenShares[0].audio).toMatchObject({ volume: 30, muted: false });

    // Dropping from 1% to 0% restores 1%.
    call.setStreamVolume(preview.id, 1);
    call.setStreamVolume(preview.id, 0);
    expect(call.getView().screenShares[0].audio).toMatchObject({ volume: 0, muted: true, previousVolume: 1 });
    call.setStreamMuted(preview.id, false);
    expect(call.getView().screenShares[0].audio).toMatchObject({ volume: 1, muted: false });

    // Raising volume above 0 while muted unmutes immediately.
    call.setStreamMuted(preview.id, true);
    call.setStreamVolume(preview.id, 65);
    expect(call.getView().screenShares[0].audio).toMatchObject({ volume: 65, muted: false });

    call.setScreenVideoVisible(true);
    expect(video.setEnabled).toHaveBeenLastCalledWith(true);
    expect(call.getView().screenShares[0].track).toBe(videoTrack);
    expect(audio.setSubscribed).toHaveBeenCalledTimes(1);
    expect(screenAudio.element).toMatchObject({ volume: 0.65, muted: false });

    call.setStreamViewing(preview.id, false);
    expect(video.setSubscribed).toHaveBeenLastCalledWith(false);
    expect(audio.setSubscribed).toHaveBeenLastCalledWith(false);
    expect(screenAudio.track.detach).toHaveBeenCalledWith(screenAudio.element);
    expect(call.getView().screenShares[0]).toMatchObject({ viewing: false, track: undefined });
    expect(call.getView().phase).toBe("connected");
    await call.leave();
  });

  it("uses video-only unsubscribe as a visibility fallback and leaves unwatched screen audio unsubscribed", async () => {
    const video = remotePublication("screen_share", "video", undefined, false);
    const audio = remotePublication("screen_share_audio", "audio");
    const peer = createEmitterParticipant({
      identity: "peer", trackPublications: new Map([["video", video], ["audio", audio]]),
    });
    fake.remoteParticipants.set(peer.identity, peer);
    const call = new VoiceCall(profile, "session", vi.fn());
    call.setScreenVideoVisible(true);
    await call.join("room");
    expect(video.setSubscribed).not.toHaveBeenCalled();
    expect(audio.setSubscribed).not.toHaveBeenCalled();
    expect(call.getView().screenShares[0].hasAudio).toBe(true);

    call.setStreamViewing(call.getView().screenShares[0].id, true);
    call.setScreenVideoVisible(false);
    expect(video.setSubscribed.mock.calls).toEqual([[true], [false]]);
    expect(audio.setSubscribed).toHaveBeenCalledExactlyOnceWith(true);
    call.setScreenVideoVisible(true);
    expect(video.setSubscribed.mock.calls).toEqual([[true], [false], [true]]);
    await call.leave();
  });

  it("hides and unsubscribes a native stream as soon as its voice session leaves", async () => {
    vi.stubGlobal("document", { body: { append: vi.fn() } });
    const screenAudio = remoteAudioTrack();
    const video = remotePublication("screen_share", "video", { kind: "video", stop: vi.fn() });
    const audio = remotePublication("screen_share_audio", "audio", screenAudio.track);
    const owner = createEmitterParticipant({ identity: "peer", metadata: "author" });
    const otherSession = createEmitterParticipant({ identity: "peer-other", metadata: "author" });
    const publisher = createEmitterParticipant({
      identity: "screen:peer", metadata: "author", trackPublications: new Map([["video", video], ["audio", audio]]),
    });
    for (const participant of [owner, otherSession, publisher]) {
      fake.remoteParticipants.set(participant.identity, participant);
    }
    const call = new VoiceCall(profile, "session", vi.fn(), undefined, "self-user");
    call.setScreenVideoVisible(true);
    await call.join("room");
    const [stream] = call.getView().screenShares;
    call.setStreamViewing(stream.id, true);
    expect(call.getView().screenShares[0].track).toBe(video.track);
    expect(audio.isDesired).toBe(true);

    // Both the publisher and the departing owner can still be in the SDK map during the event.
    fake.handlers.get("participantDisconnected")?.(owner);
    expect(call.getView().screenShares).toEqual([]);
    expect(call.getView().screenSharingUserIds.has("author")).toBe(false);
    expect(call.getView().roomParticipants.find(({ userId }) => userId === "author")?.screenSharing).toBe(false);
    expect(video.setSubscribed).toHaveBeenLastCalledWith(false);
    expect(audio.setSubscribed).toHaveBeenLastCalledWith(false);
    expect(screenAudio.track.detach).toHaveBeenCalledWith(screenAudio.element);
    fake.handlers.get("trackPublished")?.(video, publisher);
    expect(call.getView().screenShares).toEqual([]);

    // The same publication can resume if its owner reconnects during the server's grace period.
    await Promise.resolve();
    const returned = createEmitterParticipant({ identity: owner.identity, metadata: owner.metadata });
    fake.remoteParticipants.set(returned.identity, returned);
    fake.handlers.get("participantConnected")?.(returned);
    expect(call.getView().screenShares[0]).toMatchObject({ id: stream.id, viewing: true });
    expect(video.setSubscribed).toHaveBeenLastCalledWith(true);
    expect(audio.setSubscribed).toHaveBeenLastCalledWith(true);
    await call.leave();
  });

  it("reconciles native screen owners on join and after the viewing client reconnects", async () => {
    const owner = createEmitterParticipant({ identity: "peer", metadata: "author" });
    const video = remotePublication("screen_share", "video");
    const publisher = createEmitterParticipant({
      identity: "screen:peer", metadata: "author", trackPublications: new Map([["video", video]]),
    });
    fake.remoteParticipants.set(publisher.identity, publisher);
    const call = new VoiceCall(profile, "session", vi.fn());
    call.setScreenVideoVisible(true);
    await call.join("room");
    expect(call.getView().screenShares).toEqual([]);

    fake.remoteParticipants.set(owner.identity, owner);
    fake.handlers.get("participantConnected")?.(owner);
    expect(call.getView().screenShares[0]).toMatchObject({ userId: "author", viewing: false });
    call.setStreamViewing(call.getView().screenShares[0].id, true);
    expect(video.setSubscribed).toHaveBeenLastCalledWith(true);

    fake.handlers.get("reconnecting")?.();
    fake.remoteParticipants.delete(owner.identity);
    fake.handlers.get("reconnected")?.();
    await Promise.resolve();
    expect(call.getView().screenShares).toEqual([]);
    expect(video.setSubscribed).toHaveBeenLastCalledWith(false);
    await call.leave();
  });

  it("does not override adaptiveStream when a publication is already paused before leaving the call screen", async () => {
    const video = remotePublication("screen_share", "video");
    let enabled = false;
    Object.defineProperty(video, "isEnabled", { get: () => enabled });
    video.setEnabled?.mockImplementation((value: boolean) => { enabled = value; });
    const peer = createEmitterParticipant({
      identity: "peer",
      trackPublications: new Map([["video", video]]),
    });
    fake.remoteParticipants.set(peer.identity, peer);
    const call = new VoiceCall(profile, "session", vi.fn());
    call.setScreenVideoVisible(true);
    await call.join("room");

    call.setStreamViewing(call.getView().screenShares[0].id, true);
    expect(video.setSubscribed).toHaveBeenLastCalledWith(true);
    expect(video.setEnabled).not.toHaveBeenCalled();

    call.setScreenVideoVisible(false);
    call.setScreenVideoVisible(true);
    expect(video.setEnabled).not.toHaveBeenCalled();
    await call.leave();
  });

  it("restores still-active streams after reconnect but requires opt-in for a new publication by the same user", async () => {
    const addPeer = (videoSid: string) => {
      const video = remotePublication("screen_share", videoSid);
      const audio = remotePublication("screen_share_audio", "audio");
      const microphone = remotePublication("microphone", "mic");
      const peer = createEmitterParticipant({
        identity: "peer", metadata: "author",
        trackPublications: new Map([["video", video], ["audio", audio], ["mic", microphone]]),
      });
      fake.remoteParticipants.set(peer.identity, peer);
      return { peer, video, audio, microphone };
    };
    const original = addPeer("video");
    const call = new VoiceCall(profile, "session", vi.fn());
    call.setScreenVideoVisible(true);
    await call.join("room");
    const id = call.getView().screenShares[0].id;
    call.setStreamViewing(id, true);
    call.setStreamVolume(id, 25);
    call.setScreenVideoVisible(false);

    original.peer.trackPublications?.delete("video");
    fake.handlers.get("trackUnpublished")?.(original.video, original.peer);
    fake.remoteParticipants.delete(original.peer.identity);
    fake.handlers.get("participantDisconnected")?.(original.peer);
    fake.handlers.get("reconnecting")?.();
    await Promise.resolve();

    const resumed = addPeer("video");
    fake.handlers.get("reconnected")?.();
    await Promise.resolve();
    expect(resumed.microphone.setSubscribed).toHaveBeenCalledExactlyOnceWith(true);
    expect(resumed.audio.setSubscribed).toHaveBeenCalledExactlyOnceWith(true);
    expect(resumed.video.setSubscribed).not.toHaveBeenCalled();
    expect(call.getView().screenShares[0]).toMatchObject({ id, viewing: true, audio: { volume: 25 } });
    call.setScreenVideoVisible(true);
    expect(resumed.video.setSubscribed).toHaveBeenCalledExactlyOnceWith(true);

    resumed.peer.trackPublications?.delete("video");
    fake.handlers.get("trackUnpublished")?.(resumed.video, resumed.peer);
    expect(resumed.audio.setSubscribed).toHaveBeenLastCalledWith(false);
    await Promise.resolve();
    const next = remotePublication("screen_share", "new-video");
    resumed.peer.trackPublications?.set("video", next);
    fake.handlers.get("trackPublished")?.(next, resumed.peer);
    expect(call.getView().screenShares[0]).toMatchObject({ viewing: false, audio: { volume: 100 } });
    expect(next.setSubscribed).not.toHaveBeenCalled();
    await call.leave();
  });

  it("manages local and remote screen sharing, audio fallback, system stop, and cleanup", async () => {
    const call = new VoiceCall(profile, "session", vi.fn(), undefined, "self-user");
    call.setScreenVideoVisible(true);
    await call.join("room");

    // 1. User canceling picker produces no error.
    fake.setScreenShareEnabled.mockRejectedValueOnce(new DOMException("Permission denied", "NotAllowedError"));
    await call.toggleScreenShare();
    expect(call.getView().screenSharing).toBe(false);
    expect(call.getView().screenShareError).toBeUndefined();

    // 2. Fallback to audio:false when display audio capture throws NotSupportedError.
    const localMediaTrack = createFakeMediaTrack();
    const localScreenTrack: FakeTrack = {
      kind: "video",
      source: "screen_share",
      stop: vi.fn(),
      mediaStreamTrack: localMediaTrack,
    };
    fake.setScreenShareEnabled
      .mockRejectedValueOnce(new DOMException("audio unsupported", "NotSupportedError"))
      .mockImplementationOnce(async (enabled: boolean) => {
        if (enabled) {
          fake.localTrackPublications.set("pub-screen", {
            source: "screen_share",
            trackSid: "TR_screen_1",
            isMuted: false,
            track: localScreenTrack,
          });
        }
      });

    await call.toggleScreenShare();
    expect(fake.setScreenShareEnabled).toHaveBeenCalledTimes(3);
    expect(fake.setScreenShareEnabled).toHaveBeenLastCalledWith(
      true,
      {
        audio: false,
        selfBrowserSurface: "exclude",
        surfaceSwitching: "include",
        contentHint: "detail",
        resolution: { width: 1920, height: 1080, frameRate: 30 },
      },
      {
        simulcast: true,
        videoCodec: "vp8",
        degradationPreference: "balanced",
        screenShareEncoding: { maxBitrate: 3_500_000, maxFramerate: 30 },
        screenShareSimulcastLayers: [
          expect.objectContaining({
            width: 1280,
            height: 720,
            encoding: { maxBitrate: 800_000, maxFramerate: 15, priority: undefined },
          }),
        ],
      },
    );
    expect(call.getView().screenSharing).toBe(true);
    expect(call.getView().screenSharingUserIds.has("self-user")).toBe(true);
    expect(call.getView().screenShares).toHaveLength(1);
    expect(call.getView().screenShares[0]).toMatchObject({
      userId: "self-user",
      isLocal: true,
      viewing: true,
      track: localScreenTrack,
      hasAudio: false,
    });

    // 3. System-initiated stop via MediaStreamTrack "ended" cleans up tracks, video srcObject, and state.
    const localVideoEl: FakeVideoElement = { srcObject: { active: true }, pause: vi.fn() };
    localScreenTrack.attachedElements = [localVideoEl];
    localScreenTrack.detach = vi.fn(() => [localVideoEl]);
    fake.setScreenShareEnabled.mockImplementationOnce(async () => {
      fake.localTrackPublications.clear();
    });
    localMediaTrack.triggerEnded();
    expect(call.getView().screenSharing).toBe(false);
    expect(call.getView().screenShares).toHaveLength(0);
    expect(call.getView().screenSharingUserIds.size).toBe(0);
    expect(localVideoEl.srcObject).toBeNull();
    expect(localVideoEl.pause).toHaveBeenCalled();
    await vi.waitFor(() => expect(localScreenTrack.stop).toHaveBeenCalled());

    // 4. Remote participant screen share (with audio) appears and clears on unpublish with video detach.
    const remoteVideoEl: FakeVideoElement = { srcObject: { active: true }, pause: vi.fn() };
    const remoteScreenTrack: FakeTrack = {
      kind: "video",
      source: "screen_share",
      stop: vi.fn(),
      attachedElements: [remoteVideoEl],
      detach: vi.fn(() => [remoteVideoEl]),
    };
    const remoteScreenPub = remotePublication("screen_share", "TR_remote_1", remoteScreenTrack);
    const remote = createEmitterParticipant({
      identity: "peer-stream",
      metadata: "u-streamer",
      name: "Лена",
      trackPublications: new Map([
        ["s-video", remoteScreenPub],
        ["s-audio", remotePublication("screen_share_audio", "TR_remote_a")],
      ]),
    });
    fake.remoteParticipants.set("peer-stream", remote);
    fake.handlers.get("trackPublished")?.(remoteScreenPub, remote);
    expect(call.getView().screenSharingUserIds.has("u-streamer")).toBe(true);
    expect(call.getView().screenShares).toHaveLength(1);
    expect(call.getView().screenShares[0]).toMatchObject({
      userId: "u-streamer",
      isLocal: false,
      hasAudio: true,
    });
    call.setStreamViewing(call.getView().screenShares[0].id, true);
    fake.handlers.get("trackSubscribed")?.(remoteScreenTrack, remoteScreenPub, remote);
    expect(call.getView().screenShares[0].track).toBe(remoteScreenTrack);

    remote.trackPublications?.clear();
    fake.handlers.get("trackUnpublished")?.(remoteScreenPub, remote);
    expect(call.getView().screenShares).toHaveLength(0);
    expect(call.getView().screenSharingUserIds.has("u-streamer")).toBe(false);
    expect(remoteVideoEl.srcObject).toBeNull();

    await call.leave();
  });

  it("requires opt-in and visibility for native self-preview and never subscribes to its audio", async () => {
    vi.mocked(supportsNativeScreenShare).mockReturnValue(true);
    vi.mocked(pickScreenShare).mockResolvedValue({ title: "Экран 1", quality: "1080p · 30 fps", has_audio: true });
    vi.mocked(screenShareToken).mockResolvedValue({ token: "screen-token", expires_at: "2030-01-01T00:00:00Z" });
    let finish!: () => void;
    vi.mocked(startScreenShare).mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    vi.mocked(stopScreenShare).mockImplementation(async () => { finish(); });
    const call = new VoiceCall(profile, "session", vi.fn(), undefined, "self-user");
    call.setScreenVideoVisible(true);
    await call.join("room");

    const sharing = call.toggleScreenShare();
    await vi.waitFor(() => expect(startScreenShare).toHaveBeenCalledWith(expect.any(String), "screen-token"));
    expect(fake.setScreenShareEnabled).not.toHaveBeenCalled();

    const track: FakeTrack = { kind: "video", source: "screen_share", stop: vi.fn() };
    const pub = remotePublication("screen_share", "screen");
    const audio = remotePublication("screen_share_audio", "audio");
    const publisher = createEmitterParticipant({
      identity: "screen:local-session", metadata: "self-user", trackPublications: new Map([["screen", pub], ["audio", audio]]),
    });
    fake.remoteParticipants.set(publisher.identity, publisher);
    fake.handlers.get("trackPublished")?.(pub, publisher);
    const [preview] = call.getView().screenShares;
    expect(preview).toMatchObject({ isLocal: true, isNativePreview: true, viewing: false, userId: "self-user" });
    expect(preview.track).toBeUndefined();
    expect(pub.setSubscribed).not.toHaveBeenCalled();
    expect(call.getView().roomParticipants).toMatchObject([{ isLocal: true, userId: "self-user", screenSharing: true }]);

    call.setStreamViewing(preview.id, true);
    expect(pub.setSubscribed).toHaveBeenLastCalledWith(true);
    pub.track = track;
    fake.handlers.get("trackSubscribed")?.(track, pub, publisher);
    expect(call.getView().screenShares[0].track).toBe(track);
    call.setScreenVideoVisible(false);
    expect(pub.setSubscribed).toHaveBeenLastCalledWith(false);
    expect(call.getView().screenShares[0].track).toBeUndefined();
    call.setScreenVideoVisible(true);
    expect(pub.setSubscribed).toHaveBeenLastCalledWith(true);
    call.setStreamViewing(preview.id, false);
    expect(pub.setSubscribed).toHaveBeenLastCalledWith(false);
    expect(audio.setSubscribed).not.toHaveBeenCalled();

    await call.leave();
    await sharing;
    expect(stopScreenShare).toHaveBeenCalledWith(vi.mocked(startScreenShare).mock.calls[0][0]);
    expect(call.getView().screenShares).toHaveLength(0);
  });

  it("subscribes to native screen share notices before start, filters by share id, and clears on stop", async () => {
    vi.mocked(supportsNativeScreenShare).mockReturnValue(true);
    vi.mocked(pickScreenShare).mockResolvedValue({ title: "VS Code", quality: "1080p · 30 fps", has_audio: true });
    vi.mocked(screenShareToken).mockResolvedValue({ token: "screen-token", expires_at: "2030-01-01T00:00:00Z" });
    const order: string[] = [];
    let emitNotice!: (notice: { id: string; message: string; audio_stopped?: boolean }) => void;
    let emitPreview!: (preview: { id: string; mime: string; data_base64: string }) => void;
    const unlisten = vi.fn();
    const unlistenPreview = vi.fn();
    vi.mocked(onScreenShareNotice).mockImplementation(async (listener) => {
      order.push("listen");
      emitNotice = listener;
      return unlisten;
    });
    vi.mocked(onScreenSharePreview).mockImplementation(async (listener) => {
      emitPreview = listener;
      return unlistenPreview;
    });
    let finish!: () => void;
    vi.mocked(startScreenShare).mockImplementation(() => {
      order.push("start");
      return new Promise<void>((resolve) => { finish = resolve; });
    });
    vi.mocked(stopScreenShare).mockImplementation(async () => { finish(); });

    const call = new VoiceCall(profile, "session", vi.fn(), undefined, "self-user");
    await call.join("room");

    const sharing = call.toggleScreenShare();
    await vi.waitFor(() => expect(startScreenShare).toHaveBeenCalledTimes(1));
    expect(order).toEqual(["listen", "start"]);
    expect(publishScreenShareMeta).toHaveBeenCalledWith(
      profile, "session", "room",
      { title: "VS Code", quality: "1080p · 30 fps", has_audio: true },
      expect.any(AbortSignal),
    );

    const activeId = vi.mocked(startScreenShare).mock.calls[0][0];
    emitNotice({ id: "other-share", message: "Чужое уведомление" });
    expect(call.getView().screenShareNotice).toBeUndefined();

    emitNotice({ id: activeId, message: "Захват звука не поддерживается.", audio_stopped: true });
    expect(call.getView().screenShareNotice).toBe("Захват звука не поддерживается.");
    expect(call.getView().localScreenShareMeta).toMatchObject({ title: "VS Code", hasAudio: false });
    expect(publishScreenShareMeta).toHaveBeenLastCalledWith(
      profile, "session", "room",
      { title: "VS Code", quality: "1080p · 30 fps", has_audio: false },
      expect.any(AbortSignal),
    );

    emitPreview({ id: "other-share", mime: "image/jpeg", data_base64: btoa("fake") });
    expect(publishScreenSharePreview).not.toHaveBeenCalled();

    emitPreview({ id: activeId, mime: "image/jpeg", data_base64: btoa("jpegdata") });
    await vi.waitFor(() => expect(publishScreenSharePreview).toHaveBeenCalledTimes(1));

    await call.setScreenShareEnabled(false);
    await sharing;
    expect(unlisten).toHaveBeenCalledTimes(1);
    expect(unlistenPreview).toHaveBeenCalledTimes(1);
    expect(call.getView().screenShareNotice).toBeUndefined();
    expect(call.getView().localScreenShareMeta).toBeUndefined();

    await call.leave();
  });

  it("syncs watching streamer IDs on view changes, reconnect, and stream end without breaking the call on errors", async () => {
    const watching = vi.mocked(publishScreenShareWatching);
    watching.mockRejectedValueOnce(new Error("transient network error"));
    const video = remotePublication("screen_share", "s1");
    const peer = createEmitterParticipant({
      identity: "peer-1", metadata: "u-streamer",
      trackPublications: new Map([["s1", video]]),
    });
    fake.remoteParticipants.set(peer.identity, peer);
    const call = new VoiceCall(profile, "session", vi.fn(), undefined, "self-user");
    await call.join("room");
    await vi.waitFor(() => expect(watching).toHaveBeenCalledWith(
      profile, "session", "room", { streamer_user_ids: [] }, expect.any(AbortSignal),
    ));
    expect(call.getView().phase).toBe("connected");

    const streamId = call.getView().screenShares[0].id;
    call.setStreamViewing(streamId, true);
    await vi.waitFor(() => expect(watching).toHaveBeenLastCalledWith(
      profile, "session", "room", { streamer_user_ids: ["u-streamer"] }, expect.any(AbortSignal),
    ));

    fake.handlers.get("reconnected")?.();
    await vi.waitFor(() => expect(watching.mock.calls.length).toBeGreaterThanOrEqual(3));

    call.setStreamViewing(streamId, false);
    await vi.waitFor(() => expect(watching).toHaveBeenLastCalledWith(
      profile, "session", "room", { streamer_user_ids: [] }, expect.any(AbortSignal),
    ));
    await call.leave();
  });

  it("clears screen share state and detaches videos on UI stop failure, local unpublish, participant disconnect, and room disconnect", async () => {
    const call = new VoiceCall(profile, "session", vi.fn(), undefined, "self-user");
    await call.join("room");

    // 1. UI stop cleans up even if SDK setScreenShareEnabled(false) rejects and during reconnecting.
    const localMedia = createFakeMediaTrack();
    const localVideoEl: FakeVideoElement = { srcObject: { active: true }, pause: vi.fn() };
    const localTrack: FakeTrack = {
      kind: "video",
      source: "screen_share",
      stop: vi.fn(),
      mediaStreamTrack: localMedia,
      attachedElements: [localVideoEl],
      detach: vi.fn(() => [localVideoEl]),
    };
    const localPub: FakePublication = {
      source: "screen_share",
      trackSid: "TR_local_ui_stop",
      isMuted: false,
      track: localTrack,
    };
    fake.localTrackPublications.set("local-screen", localPub);
    fake.handlers.get("localTrackPublished")?.(localPub);
    expect(call.getView().screenSharing).toBe(true);
    expect(call.getView().screenShares).toHaveLength(1);

    fake.handlers.get("reconnecting")?.();
    fake.setScreenShareEnabled.mockRejectedValueOnce(new Error("negotiate failed"));
    await call.setScreenShareEnabled(false);
    expect(call.getView().screenSharing).toBe(false);
    expect(call.getView().screenShares).toHaveLength(0);
    expect(call.getView().screenSharingUserIds.size).toBe(0);
    expect(localVideoEl.srcObject).toBeNull();
    expect(localTrack.stop).toHaveBeenCalled();
    expect(fake.unpublish).toHaveBeenCalledWith(localTrack);
    fake.localTrackPublications.clear();
    fake.handlers.get("reconnected")?.();

    // 2. LocalTrackUnpublished detaches video and stops screen audio.
    const localVideo2El: FakeVideoElement = { srcObject: { active: true }, pause: vi.fn() };
    const localTrack2: FakeTrack = {
      kind: "video",
      source: "screen_share",
      stop: vi.fn(),
      mediaStreamTrack: createFakeMediaTrack(),
      attachedElements: [localVideo2El],
      detach: vi.fn(() => [localVideo2El]),
    };
    const localAudio2: FakeTrack = { kind: "audio", source: "screen_share_audio", stop: vi.fn() };
    const localPub2: FakePublication = { source: "screen_share", trackSid: "TR_local_2", isMuted: false, track: localTrack2 };
    fake.localTrackPublications.set("local-screen-2", localPub2);
    fake.localTrackPublications.set("local-audio-2", { source: "screen_share_audio", trackSid: "TR_local_a2", isMuted: false, track: localAudio2 });
    fake.handlers.get("localTrackPublished")?.(localPub2);
    expect(call.getView().screenSharing).toBe(true);

    fake.localTrackPublications.delete("local-screen-2");
    fake.handlers.get("localTrackUnpublished")?.(localPub2);
    expect(call.getView().screenSharing).toBe(false);
    expect(call.getView().screenShares).toHaveLength(0);
    expect(localVideo2El.srcObject).toBeNull();
    expect(localAudio2.stop).toHaveBeenCalled();
    fake.localTrackPublications.clear();

    // 3. ParticipantDisconnected clears remote stream and detaches video even if still in map.
    const peerVideoEl: FakeVideoElement = { srcObject: { active: true }, pause: vi.fn() };
    const peerTrack: FakeTrack = {
      kind: "video",
      source: "screen_share",
      stop: vi.fn(),
      attachedElements: [peerVideoEl],
      detach: vi.fn(() => [peerVideoEl]),
    };
    const peer = createEmitterParticipant({
      identity: "peer-drop",
      metadata: "u-drop",
      name: "Иван",
      trackPublications: new Map([
        ["p-screen", remotePublication("screen_share", "TR_drop", peerTrack)],
      ]),
    });
    fake.remoteParticipants.set("peer-drop", peer);
    fake.handlers.get("trackSubscribed")?.(peerTrack, peer.trackPublications?.get("p-screen"), peer);
    expect(call.getView().screenShares).toHaveLength(1);
    expect(call.getView().screenSharingUserIds.has("u-drop")).toBe(true);

    fake.handlers.get("participantDisconnected")?.(peer);
    expect(call.getView().screenShares).toHaveLength(0);
    expect(call.getView().screenSharingUserIds.has("u-drop")).toBe(false);
    expect(peerVideoEl.srcObject).toBeNull();
    fake.remoteParticipants.delete("peer-drop");

    // 4. Disconnected detaches any remaining screen share videos and resets state to idle.
    const peer2VideoEl: FakeVideoElement = { srcObject: { active: true }, pause: vi.fn() };
    const peer2Track: FakeTrack = {
      kind: "video",
      source: "screen_share",
      stop: vi.fn(),
      attachedElements: [peer2VideoEl],
      detach: vi.fn(() => [peer2VideoEl]),
    };
    const peer2 = createEmitterParticipant({
      identity: "peer-stay",
      metadata: "u-stay",
      name: "Анна",
      trackPublications: new Map([
        ["p2-screen", remotePublication("screen_share", "TR_stay", peer2Track)],
      ]),
    });
    fake.remoteParticipants.set("peer-stay", peer2);
    fake.handlers.get("trackSubscribed")?.(peer2Track, peer2.trackPublications?.get("p2-screen"), peer2);
    expect(call.getView().screenShares).toHaveLength(1);

    fake.handlers.get("disconnected")?.();
    await vi.waitFor(() => expect(call.getView().phase).toBe("idle"));
    expect(call.getView().screenShares).toHaveLength(0);
    expect(call.getView().screenSharingUserIds.size).toBe(0);
    expect(peer2VideoEl.srcObject).toBeNull();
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

    call.toggleDeafen();
    expect(call.getView()).toMatchObject({ muted: true, deafened: true });

    call.toggleDeafen();
    expect(call.getView()).toMatchObject({ muted: false, deafened: false });

    call.toggleMute();
    expect(call.getView()).toMatchObject({ muted: true, deafened: false });
    call.toggleDeafen();
    expect(call.getView()).toMatchObject({ muted: true, deafened: true });
    call.toggleDeafen();
    expect(call.getView()).toMatchObject({ muted: true, deafened: false });

    call.setDeafened(true);
    expect(call.getView()).toMatchObject({ muted: true, deafened: true });
    call.toggleMute();
    expect(call.getView()).toMatchObject({ muted: false, deafened: false });

    call.setDeafened(true);
    await call.join("room");
    expect(fake.microphone.mute).toHaveBeenCalled();
    expect(call.getView()).toMatchObject({ phase: "connected", muted: true, deafened: true });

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

  it("plays voice sound effects without overlap, startup noise, join spam, or mic-test interference", async () => {
    const sounds = {
      play: vi.fn<(effect: SoundEffect) => Promise<boolean>>(async () => true),
      setOutputDevice: vi.fn<(deviceId: string) => void>(),
      setOutputVolume: vi.fn<(percent: number) => void>(),
    };
    const storage = new Map<string, string>([
      ["xeoncraft.voice.devices", JSON.stringify({ input: "default", output: "out-1" })],
      ["xeoncraft.voice.volumes", JSON.stringify({ microphone: 80, output: 45 })],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });

    const call = new VoiceCall(profile, "session", vi.fn(), sounds, "self-user");
    expect(sounds.setOutputDevice).toHaveBeenCalledWith("out-1");
    expect(sounds.setOutputVolume).toHaveBeenCalledWith(45);
    expect(sounds.play).not.toHaveBeenCalled();

    sounds.setOutputVolume.mockClear();
    call.setVolume("microphone", 60);
    expect(sounds.setOutputVolume).not.toHaveBeenCalled();
    call.setVolume("output", 70);
    expect(sounds.setOutputVolume).toHaveBeenCalledExactlyOnceWith(70);
    expect(sounds.play).not.toHaveBeenCalled();

    call.toggleMute();
    call.toggleMute();
    call.toggleDeafen();
    call.toggleDeafen();
    call.toggleDeafen();
    call.toggleMute();
    call.setDeafened(true, { silent: true });
    call.setDeafened(false, { silent: true });
    expect(sounds.play.mock.calls.map(([effect]) => effect)).toEqual([
      "micro_mute",
      "micro_unmute",
      "deafen",
      "undeafen",
      "deafen",
      "undeafen",
    ]);
    sounds.play.mockClear();

    fake.capture.mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"));
    await call.join("room");
    expect(sounds.play).not.toHaveBeenCalled();

    fake.remoteParticipants.set("peer-existing-1", { identity: "peer-existing-1", metadata: "u1" });
    fake.remoteParticipants.set("peer-existing-2", { identity: "peer-existing-2", metadata: "u2" });
    await call.join("room");
    expect(sounds.play.mock.calls.map(([effect]) => effect)).toEqual(["user_join"]);
    sounds.play.mockClear();

    fake.handlers.get("participantConnected")?.({ identity: "peer-new", metadata: "u3" });
    fake.handlers.get("participantDisconnected")?.({ identity: "peer-new", metadata: "u3" });
    fake.handlers.get("participantConnected")?.({ identity: "peer-existing-1", metadata: "u1" });
    fake.handlers.get("participantConnected")?.({ identity: "other-session-self", metadata: "self-user" });
    expect(sounds.play.mock.calls.map(([effect]) => effect)).toEqual(["user_join", "user_leave"]);
    sounds.play.mockClear();

    fake.handlers.get("signalReconnecting")?.();
    fake.handlers.get("participantDisconnected")?.({ identity: "peer-existing-1", metadata: "u1" });
    fake.handlers.get("reconnected")?.();
    fake.handlers.get("participantConnected")?.({ identity: "peer-existing-1", metadata: "u1" });
    expect(sounds.play).not.toHaveBeenCalled();

    await call.toggleDeafen();
    fake.handlers.get("participantConnected")?.({ identity: "peer-quiet", metadata: "u4" });
    fake.handlers.get("participantDisconnected")?.({ identity: "peer-quiet", metadata: "u4" });
    expect(sounds.play.mock.calls.map(([effect]) => effect)).toEqual(["deafen"]);
    sounds.play.mockClear();

    fake.handlers.get("disconnected")?.();
    await vi.waitFor(() => expect(call.getView().phase).toBe("idle"));
    expect(sounds.play.mock.calls.map(([effect]) => effect)).toEqual(["voice_disconnect"]);
    sounds.play.mockClear();

    await call.join("room");
    await call.leave();
    expect(sounds.play.mock.calls.map(([effect]) => effect)).toEqual(["user_join", "voice_disconnect"]);
  });

  it("plays screen share sounds for native/browser shares, watching, remote endings, and viewers", async () => {
    const sounds = {
      play: vi.fn<(effect: SoundEffect) => Promise<boolean>>(async () => true),
      setOutputDevice: vi.fn<(deviceId: string) => void>(),
      setOutputVolume: vi.fn<(percent: number) => void>(),
    };
    const call = new VoiceCall(profile, "session", vi.fn(), sounds, "self-user");
    await call.join("room");
    sounds.play.mockClear();

    // Native Windows screen share: cancel plays nothing, start/stop play once, self-preview toggles stay silent.
    vi.mocked(supportsNativeScreenShare).mockReturnValue(true);
    vi.mocked(stopScreenShare).mockResolvedValue(undefined);
    vi.mocked(pickScreenShare).mockResolvedValueOnce(null);
    await call.toggleScreenShare();
    expect(sounds.play).not.toHaveBeenCalled();

    vi.mocked(pickScreenShare).mockResolvedValue({ title: "Экран 1", quality: "1080p · 30 fps", has_audio: false });
    vi.mocked(screenShareToken).mockResolvedValue({ token: "screen-token", expires_at: "2030-01-01T00:00:00Z" });
    let finishNative!: () => void;
    vi.mocked(startScreenShare).mockImplementation(() => new Promise<void>((resolve) => { finishNative = resolve; }));
    vi.mocked(stopScreenShare).mockImplementation(async () => { finishNative(); });

    const nativeSharing = call.toggleScreenShare();
    await vi.waitFor(() => expect(startScreenShare).toHaveBeenCalledTimes(1));
    expect(sounds.play.mock.calls.map(([effect]) => effect)).toEqual(["stream_start"]);
    sounds.play.mockClear();

    const selfPub = remotePublication("screen_share", "self-screen");
    const selfPublisher = createEmitterParticipant({
      identity: "screen:local-session", metadata: "self-user", trackPublications: new Map([["self-screen", selfPub]]),
    });
    fake.remoteParticipants.set(selfPublisher.identity, selfPublisher);
    fake.handlers.get("trackPublished")?.(selfPub, selfPublisher);
    const [selfPreview] = call.getView().screenShares;
    call.setStreamViewing(selfPreview.id, true);
    call.setStreamViewing(selfPreview.id, false);
    expect(sounds.play).not.toHaveBeenCalled();

    // Viewer snapshot notifications while sharing.
    call.setStreamViewing(selfPreview.id, true);
    const makeSnapshot = (
      viewerIds: string[],
      participantIds: string[],
      options: { stale?: boolean; screenSharing?: boolean } = {},
    ) => ({
      observed_at: "2030-01-01T00:00:00Z",
      stale: options.stale ?? false,
      rooms: [{
        channel_id: "room",
        participants: participantIds.map((id) => ({
          id,
          display_name: id,
          microphone_muted: false,
          deafened: false,
          screen_sharing: id === "self-user" ? (options.screenSharing ?? true) : false,
          screen_share: id === "self-user" && (options.screenSharing ?? true)
            ? { has_audio: false, preview_version: 0, viewer_ids: viewerIds }
            : undefined,
        })),
      }],
    });

    call.observeVoiceSnapshot(makeSnapshot(["viewer-1"], ["self-user", "viewer-1"], { stale: true }));
    call.observeVoiceSnapshot(makeSnapshot(["viewer-1"], ["self-user", "viewer-1"], { screenSharing: false }));
    expect(sounds.play).not.toHaveBeenCalled();

    call.observeVoiceSnapshot(makeSnapshot(["viewer-1"], ["self-user", "viewer-1", "viewer-2"]));
    expect(sounds.play.mock.calls.map(([effect]) => effect)).toEqual(["stream_viewer_join"]);
    sounds.play.mockClear();

    call.observeVoiceSnapshot(makeSnapshot([], ["self-user", "viewer-1", "viewer-2"]));
    expect(sounds.play.mock.calls.map(([effect]) => effect)).toEqual(["stream_viewer_leave"]);
    sounds.play.mockClear();

    call.observeVoiceSnapshot(makeSnapshot(["viewer-1"], ["self-user", "viewer-1"]));
    expect(sounds.play.mock.calls.map(([effect]) => effect)).toEqual(["stream_viewer_join"]);
    sounds.play.mockClear();

    // Viewer leaving the voice room does not emit a delayed stream_viewer_leave.
    call.observeVoiceSnapshot(makeSnapshot([], ["self-user"]));
    expect(sounds.play).not.toHaveBeenCalled();

    // While deafened, baseline updates without playing, and undeafen does not replay missed events.
    call.setDeafened(true, { silent: true });
    call.observeVoiceSnapshot(makeSnapshot(["viewer-1"], ["self-user", "viewer-1"]));
    call.setDeafened(false, { silent: true });
    call.observeVoiceSnapshot(makeSnapshot(["viewer-1"], ["self-user", "viewer-1"]));
    expect(sounds.play).not.toHaveBeenCalled();

    await call.setScreenShareEnabled(false);
    await nativeSharing;
    expect(sounds.play.mock.calls.map(([effect]) => effect)).toEqual(["stream_stop"]);
    sounds.play.mockClear();
    fake.remoteParticipants.delete(selfPublisher.identity);

    // Stopping native share clears viewer tracking so subsequent snapshots do not play leave sounds.
    call.observeVoiceSnapshot(makeSnapshot([], ["self-user", "viewer-1"]));
    expect(sounds.play).not.toHaveBeenCalled();

    // Remote stream watch/unwatch and watched vs unwatched stream ending.
    const watchedPub = remotePublication("screen_share", "peer-screen");
    const peerPublisher = createEmitterParticipant({
      identity: "screen:peer-1", metadata: "u-peer", trackPublications: new Map([["peer-screen", watchedPub]]),
    });
    const unwatchedPub = remotePublication("screen_share", "peer-2-screen");
    const peer2Publisher = createEmitterParticipant({
      identity: "screen:peer-2", metadata: "u-peer-2", trackPublications: new Map([["peer-2-screen", unwatchedPub]]),
    });
    fake.remoteParticipants.set(peerPublisher.identity, peerPublisher);
    fake.remoteParticipants.set(peer2Publisher.identity, peer2Publisher);
    fake.remoteParticipants.set("peer-1", createEmitterParticipant({ identity: "peer-1", metadata: "u-peer" }));
    fake.remoteParticipants.set("peer-2", createEmitterParticipant({ identity: "peer-2", metadata: "u-peer-2" }));
    fake.handlers.get("trackPublished")?.(watchedPub, peerPublisher);
    fake.handlers.get("trackPublished")?.(unwatchedPub, peer2Publisher);
    const peerStream = call.getView().screenShares.find((stream) => stream.userId === "u-peer")!;
    call.setStreamViewing(peerStream.id, true);
    call.setStreamViewing(peerStream.id, true);
    call.setStreamViewing(peerStream.id, false);
    expect(sounds.play.mock.calls.map(([effect]) => effect)).toEqual([
      "stream_viewer_join",
      "stream_viewer_leave",
    ]);
    sounds.play.mockClear();

    // Unwatched remote stream ending plays nothing.
    peer2Publisher.trackPublications?.delete("peer-2-screen");
    fake.handlers.get("trackUnpublished")?.(unwatchedPub, peer2Publisher);
    await Promise.resolve();
    expect(sounds.play).not.toHaveBeenCalled();

    // Watched remote stream ending plays stream_stop.
    call.setStreamViewing(peerStream.id, true);
    sounds.play.mockClear();
    peerPublisher.trackPublications?.delete("peer-screen");
    fake.handlers.get("trackUnpublished")?.(watchedPub, peerPublisher);
    await Promise.resolve();
    expect(sounds.play.mock.calls.map(([effect]) => effect)).toEqual(["stream_stop"]);
    sounds.play.mockClear();

    // Watched remote stream ending while deafened is suppressed.
    const quietPub = remotePublication("screen_share", "quiet-screen");
    const quietPublisher = createEmitterParticipant({
      identity: "screen:peer-3", metadata: "u-peer-3", trackPublications: new Map([["quiet-screen", quietPub]]),
    });
    fake.remoteParticipants.set(quietPublisher.identity, quietPublisher);
    fake.remoteParticipants.set("peer-3", createEmitterParticipant({ identity: "peer-3", metadata: "u-peer-3" }));
    fake.handlers.get("trackPublished")?.(quietPub, quietPublisher);
    const quietStream = call.getView().screenShares.find((stream) => stream.userId === "u-peer-3")!;
    call.setStreamViewing(quietStream.id, true);
    call.setDeafened(true, { silent: true });
    sounds.play.mockClear();
    quietPublisher.trackPublications?.delete("quiet-screen");
    fake.handlers.get("trackUnpublished")?.(quietPub, quietPublisher);
    await Promise.resolve();
    expect(sounds.play).not.toHaveBeenCalled();
    call.setDeafened(false, { silent: true });

    // Browser screen share: start plays stream_start, ended + unpublish emits stream_stop once.
    vi.mocked(supportsNativeScreenShare).mockReturnValue(false);
    const browserMediaTrack = createFakeMediaTrack();
    const browserTrack: FakeTrack = { kind: "video", stop: vi.fn(), mediaStreamTrack: browserMediaTrack };
    const browserPub = {
      source: "screen_share", trackSid: "browser-sid", isMuted: false, track: browserTrack,
    };
    fake.setScreenShareEnabled.mockImplementationOnce(async () => {
      fake.localTrackPublications.set("browser-sid", browserPub);
      fake.handlers.get("localTrackPublished")?.(browserPub);
    });
    await call.setScreenShareEnabled(true);
    expect(sounds.play.mock.calls.map(([effect]) => effect)).toEqual(["stream_start"]);
    sounds.play.mockClear();

    fake.localTrackPublications.delete("browser-sid");
    fake.handlers.get("localTrackUnpublished")?.(browserPub);
    fake.handlers.get("localTrackUnpublished")?.(browserPub);
    expect(sounds.play.mock.calls.map(([effect]) => effect)).toEqual(["stream_stop"]);
    sounds.play.mockClear();

    // Leaving voice while sharing natively plays only voice_disconnect.
    vi.mocked(supportsNativeScreenShare).mockReturnValue(true);
    let finishOnLeave!: () => void;
    vi.mocked(startScreenShare).mockImplementation(() => new Promise<void>((resolve) => { finishOnLeave = resolve; }));
    vi.mocked(stopScreenShare).mockImplementation(async () => { finishOnLeave(); });
    const leaveShare = call.toggleScreenShare();
    await vi.waitFor(() => expect(call.getView().screenSharing).toBe(true));
    sounds.play.mockClear();
    await call.leave();
    await leaveShare;
    expect(sounds.play.mock.calls.map(([effect]) => effect)).toEqual(["voice_disconnect"]);
  });

  it("exposes screenSharePickerOpen only while the native picker is open", async () => {
    vi.mocked(supportsNativeScreenShare).mockReturnValue(true);
    vi.mocked(screenShareToken).mockResolvedValue({ token: "screen-token", expires_at: "2030-01-01T00:00:00Z" });
    let resolvePicker!: (value: { title: string; quality: string; has_audio: boolean } | null) => void;
    vi.mocked(pickScreenShare).mockImplementation(
      () => new Promise((resolve) => { resolvePicker = resolve; }),
    );
    let finishShare!: () => void;
    vi.mocked(startScreenShare).mockImplementation(() => new Promise<void>((resolve) => { finishShare = resolve; }));
    vi.mocked(stopScreenShare).mockImplementation(async () => { finishShare(); });

    const call = new VoiceCall(profile, "session", vi.fn(), undefined, "self-user");
    expect(call.getView().screenSharePickerOpen).toBe(false);
    await call.join("room");

    // Cancel case: open while pending, closed immediately after returning null.
    const cancelTask = call.toggleScreenShare();
    expect(call.getView().screenSharePickerOpen).toBe(true);
    resolvePicker(null);
    await cancelTask;
    expect(call.getView().screenSharePickerOpen).toBe(false);

    // Selection case: closed before startScreenShare finishes.
    vi.mocked(pickScreenShare).mockImplementationOnce(
      () => new Promise((resolve) => { resolvePicker = resolve; }),
    );
    const startTask = call.toggleScreenShare();
    expect(call.getView().screenSharePickerOpen).toBe(true);
    resolvePicker({ title: "Экран 1", quality: "1080p · 30 fps", has_audio: false });
    await vi.waitFor(() => expect(startScreenShare).toHaveBeenCalled());
    expect(call.getView().screenSharePickerOpen).toBe(false);

    await call.leave();
    await startTask;
    expect(call.getView().screenSharePickerOpen).toBe(false);
  });
});
