import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalAudioTrack, RemoteAudioTrack, Room as LiveRoom } from "livekit-client";
import { VoiceAudio } from "./audio";
import type { AudioView, InitialAudioState, StreamAudioSettings } from "./audio";

const fake = vi.hoisted(() => ({ devices: vi.fn(), selectable: vi.fn(), createRnnoise: vi.fn() }));
vi.mock("livekit-client", () => ({
  Room: class { static getLocalDevices = fake.devices; },
  supportsAudioOutputSelection: fake.selectable,
}));
vi.mock("./rnnoise", () => ({ RnnoiseProcessor: { create: fake.createRnnoise } }));

class Element {
  muted = false;
  volume = 1;
  remove = vi.fn();
  setSinkId = vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined);
}

function createTrack() {
  const track = {
    isMuted: false,
    constraints: { noiseSuppression: true, echoCancellation: true, deviceId: "mic" },
    processor: undefined as object | undefined,
    stop: vi.fn(),
    mute: vi.fn(async () => { track.isMuted = true; }),
    unmute: vi.fn(async () => { track.isMuted = false; }),
    applyConstraints: vi.fn(async (constraints: typeof track.constraints) => { track.constraints = constraints; }),
    getSourceTrackSettings: vi.fn((): MediaTrackSettings => track.constraints),
    restartTrack: vi.fn(async (constraints: typeof track.constraints) => { track.constraints = constraints; }),
    getProcessor: () => track.processor,
    setProcessor: vi.fn(async (processor: object) => { track.processor = processor; }),
    stopProcessor: vi.fn(async () => { track.processor = undefined; }),
  };
  return track;
}

function fixture(initial?: InitialAudioState) {
  const reports = vi.fn<(view: AudioView) => void>();
  const room = {
    switchActiveDevice: vi.fn<(kind: string, id: string) => Promise<boolean>>().mockResolvedValue(true),
  };
  const scope = new AbortController();
  const audio = new VoiceAudio(room as unknown as LiveRoom, scope.signal, reports, undefined, undefined, initial);
  const microphone = createTrack();
  audio.start(microphone as unknown as LocalAudioTrack);
  const view = () => reports.mock.lastCall?.[0];
  return { audio, microphone, room, scope, reports, view };
}

beforeEach(() => {
  vi.resetAllMocks();
  fake.devices.mockResolvedValue([
    { deviceId: "mic", kind: "audioinput", label: "Headset mic" },
    { deviceId: "sink", kind: "audiooutput", label: "Headset" },
  ]);
  fake.selectable.mockReturnValue(true);
  fake.createRnnoise.mockResolvedValue({ name: "rnnoise", setGain: vi.fn() });
  vi.stubGlobal("document", { body: { append: vi.fn() }, createElement: () => new Element() });
  class SelectableMediaElement {
    setSinkId() {}
  }
  vi.stubGlobal("HTMLMediaElement", SelectableMediaElement);
});

afterEach(() => vi.unstubAllGlobals());

describe("voice audio controls", () => {
  it("applies the account level to every session and combines it with output volume and deafen", async () => {
    const participantVolumes = new Map([["member", 160]]);
    const { audio } = fixture({ participantVolumes, webAudioMix: true });
    const attach = (userId: string) => {
      const track = { attach: () => new Element(), detach: vi.fn(), setVolume: vi.fn() };
      audio.attach(track as unknown as RemoteAudioTrack, "voice", userId);
      return track.setVolume;
    };
    const member = attach("member");
    const other = attach("other");
    expect(member).toHaveBeenLastCalledWith(1.6);
    expect(other).toHaveBeenLastCalledWith(1);
    audio.setVolumes({ microphone: 100, output: 50 });
    expect(member).toHaveBeenLastCalledWith(0.8);
    expect(other).toHaveBeenLastCalledWith(0.5);
    participantVolumes.set("member", 0);
    audio.refreshPlayback("voice", "member");
    expect(member).toHaveBeenLastCalledWith(0);
    expect(other).toHaveBeenCalledTimes(2);
    await audio.setMuteDeafen(false, true);
    expect(other).toHaveBeenLastCalledWith(0);
    const rejoined = attach("member");
    expect(rejoined).toHaveBeenLastCalledWith(0);
    await audio.setMuteDeafen(false, false);
    expect(other).toHaveBeenLastCalledWith(0.5);
    expect(rejoined).toHaveBeenLastCalledWith(0);
    await audio.reconnect();
    expect(rejoined).toHaveBeenLastCalledWith(0);
  });

  it("limits playback to the media element range on WebViews without a mixer", () => {
    const { audio } = fixture({ participantVolumes: new Map([["member", 180], ["quiet", 25]]) });
    const boosted = new Element();
    const quiet = new Element();
    audio.attach({ attach: () => boosted } as unknown as RemoteAudioTrack, "voice", "member");
    audio.attach({ attach: () => quiet } as unknown as RemoteAudioTrack, "voice", "quiet");
    expect(boosted.volume).toBe(1);
    expect(quiet.volume).toBe(0.25);
  });

  it("mixes each stream independently of its author's voice and gives deafen priority", async () => {
    const participantVolumes = new Map([["member", 160]]);
    const streamAudio = new Map<string, StreamAudioSettings>([["stream", { volume: 180, muted: false }]]);
    const { audio } = fixture({ participantVolumes, streamAudio, webAudioMix: true });
    const attach = (kind: "voice" | "screen", key: string) => {
      const track = { attach: () => new Element(), detach: vi.fn(), setVolume: vi.fn() };
      audio.attach(track as unknown as RemoteAudioTrack, kind, key);
      return track.setVolume;
    };
    const microphone = attach("voice", "member");
    const screen = attach("screen", "stream");
    const otherScreen = attach("screen", "other-stream");
    audio.setVolumes({ microphone: 100, output: 50 });
    expect(microphone).toHaveBeenLastCalledWith(0.8);
    expect(screen).toHaveBeenLastCalledWith(0.9);
    expect(otherScreen).toHaveBeenLastCalledWith(0.5);

    streamAudio.set("stream", { volume: 60, muted: true });
    audio.refreshPlayback("screen", "stream");
    expect(screen).toHaveBeenLastCalledWith(0);
    expect(microphone).toHaveBeenCalledTimes(2);
    expect(otherScreen).toHaveBeenCalledTimes(2);

    const deafened = audio.setMuteDeafen(false, true);
    expect(microphone).toHaveBeenLastCalledWith(0);
    expect(otherScreen).toHaveBeenLastCalledWith(0);
    streamAudio.set("stream", { volume: 60, muted: false });
    audio.refreshPlayback("screen", "stream");
    expect(screen).toHaveBeenLastCalledWith(0);
    await deafened;
    await audio.setMuteDeafen(false, false);
    expect(screen).toHaveBeenLastCalledWith(0.3);
    expect(microphone).toHaveBeenLastCalledWith(0.8);
    expect(otherScreen).toHaveBeenLastCalledWith(0.5);
  });

  it("caps stream level and preserves stream mute on the media element fallback", async () => {
    const streamAudio = new Map([["stream", { volume: 180, muted: true }]]);
    const { audio } = fixture({ streamAudio });
    const screen = new Element();
    audio.attach({ attach: () => screen } as unknown as RemoteAudioTrack, "screen", "stream");
    expect(screen).toMatchObject({ muted: true, volume: 1 });
    await audio.setMuteDeafen(false, true);
    await audio.setMuteDeafen(false, false);
    expect(screen.muted).toBe(true);
    streamAudio.set("stream", { volume: 35, muted: false });
    audio.refreshPlayback("screen", "stream");
    expect(screen).toMatchObject({ muted: false, volume: 0.35 });
  });

  it("switches all modes on the published track and restores RNNoise after reconnect", async () => {
    const { audio, microphone } = fixture();
    const processedTrack = { enabled: false };
    const processor = { name: "rnnoise", processedTrack, setGain: vi.fn() };
    fake.createRnnoise.mockResolvedValue(processor);
    await audio.toggleMute();
    await audio.selectNoiseSuppression("rnnoise");
    expect(microphone.setProcessor).toHaveBeenCalledExactlyOnceWith(processor);
    expect(microphone.constraints).toEqual({ noiseSuppression: false, echoCancellation: true, deviceId: "mic" });
    await audio.reconnect();
    expect(microphone.setProcessor).toHaveBeenCalledTimes(1);
    microphone.processor = undefined;
    await audio.reconnect();
    expect(microphone.setProcessor).toHaveBeenCalledTimes(2);
    expect(microphone.unmute).not.toHaveBeenCalled();
    expect(processedTrack.enabled).toBe(false);
    await audio.toggleMute();
    expect(processedTrack.enabled).toBe(true);
    await audio.selectNoiseSuppression("off");
    expect(microphone.getProcessor()).toBeUndefined();
    expect(microphone.constraints.noiseSuppression).toBe(false);
    await audio.selectNoiseSuppression("standard");
    expect(microphone.constraints.noiseSuppression).toBe(true);
  });

  it("uses WebRTC if RNNoise fails to load or fails during processing", async () => {
    const { audio, microphone, view } = fixture();
    fake.createRnnoise.mockRejectedValueOnce(new Error("Worklet unavailable"));
    await audio.selectNoiseSuppression("rnnoise");
    expect(microphone.constraints.noiseSuppression).toBe(true);
    expect(view()?.noiseSuppressionError).toContain("WebRTC");
    await audio.reconnect();
    expect(view()?.noiseSuppressionError).toBeUndefined();
    const onProcessorError = fake.createRnnoise.mock.lastCall?.[1];
    onProcessorError();
    await vi.waitFor(() => expect(view()?.noiseSuppressionError).toContain("WebRTC"));
    expect(microphone.constraints.noiseSuppression).toBe(true);
    expect(microphone.getProcessor()).toBeUndefined();
  });

  it("reacquires the current microphone when live constraints leave its capture processing unchanged", async () => {
    const { audio, microphone } = fixture();
    microphone.getSourceTrackSettings.mockReturnValueOnce({ noiseSuppression: true });
    await audio.selectNoiseSuppression("off");
    expect(microphone.restartTrack).toHaveBeenCalledExactlyOnceWith({
      noiseSuppression: false, echoCancellation: true, deviceId: "mic",
    });
  });

  it("confirms actual mute, changes microphone while muted and reapplies mute on reconnect", async () => {
    const { audio, view, microphone, room } = fixture();
    await audio.refreshDevices();
    await audio.toggleMute();
    expect(view()?.muted).toBe(true);
    await audio.select("audioinput", "mic");
    expect(room.switchActiveDevice).toHaveBeenLastCalledWith("audioinput", "mic");
    expect(view()?.input).toBe("mic");
    expect(microphone.unmute).not.toHaveBeenCalled();
    microphone.isMuted = false; // Replacement track after an SDK reconnect.
    await audio.reconnect();
    expect(view()?.muted).toBe(true);
    await audio.toggleMute();
    expect(view()?.muted).toBe(false);
  });

  it("mutes microphone on deafen, restores prior mute on undeafen, and applies deafen to late audio tracks", async () => {
    const { audio, view, microphone } = fixture();
    const existing = new Element();
    const late = new Element();
    const first = { attach: () => existing, detach: vi.fn() };
    const second = { attach: () => late, detach: vi.fn() };
    audio.attach(first as unknown as RemoteAudioTrack, "voice");
    audio.setVolumes({ microphone: 100, output: 35 });
    await audio.toggleDeafen();
    audio.attach(second as unknown as RemoteAudioTrack, "voice");
    expect(existing.muted).toBe(true);
    expect(late.muted).toBe(true);
    expect(existing.volume).toBe(0.35);
    expect(late.volume).toBe(0.35);
    expect(view()?.deafened).toBe(true);
    expect(view()?.muted).toBe(true);
    expect(microphone.mute).toHaveBeenCalledTimes(1);
    await audio.toggleDeafen();
    expect(existing.muted || late.muted).toBe(false);
    expect(view()?.deafened).toBe(false);
    expect(view()?.muted).toBe(false);
    // Unmuting while deafened also clears deafen.
    await audio.toggleDeafen();
    expect(view()?.deafened).toBe(true);
    expect(view()?.muted).toBe(true);
    await audio.toggleMute();
    expect(view()?.deafened).toBe(false);
    expect(view()?.muted).toBe(false);
    expect(existing.muted || late.muted).toBe(false);
    audio.stop();
    expect(first.detach).toHaveBeenCalledWith(existing);
    expect(second.detach).toHaveBeenCalledWith(late);
  });

  it("applies microphone gain through WebRTC and RNNoise while preserving mute", async () => {
    const { audio, microphone } = fixture();
    audio.setVolumes({ microphone: 30, output: 100 });
    await vi.waitFor(() => expect(microphone.getProcessor()).toMatchObject({ name: "microphone-gain" }));
    await audio.toggleMute();
    const rnnoise = { name: "rnnoise", setGain: vi.fn(), processedTrack: { enabled: false } };
    fake.createRnnoise.mockResolvedValue(rnnoise);
    await audio.selectNoiseSuppression("rnnoise");
    expect(rnnoise.setGain).toHaveBeenLastCalledWith(0.3);
    audio.setVolumes({ microphone: 60, output: 100 });
    expect(rnnoise.setGain).toHaveBeenLastCalledWith(0.6);
    await audio.selectNoiseSuppression("standard");
    expect(microphone.getProcessor()).toMatchObject({ name: "microphone-gain" });
    expect(microphone.isMuted).toBe(true);
  });

  it("uses the system output where the WebView does not expose a sink API", async () => {
    vi.stubGlobal("HTMLMediaElement", class {});
    const { audio, view, room } = fixture();
    await audio.refreshDevices();
    await audio.select("audiooutput", "sink");
    expect(view()).toMatchObject({ output: "default", outputSelectable: false });
    expect(room.switchActiveDevice).not.toHaveBeenCalled();
  });

  it("validates and remembers the selected output and restores it on reconnect", async () => {
    const { audio, room, view } = fixture();
    await audio.refreshDevices();
    await audio.select("audiooutput", "sink");
    expect(view()).toMatchObject({ output: "sink", outputSelectable: true });
    room.switchActiveDevice.mockClear();
    await audio.reconnect();
    expect(room.switchActiveDevice).toHaveBeenCalledExactlyOnceWith("audiooutput", "sink");
  });

  it("reports failed input switching and restores the former selection", async () => {
    const { audio, room, view } = fixture();
    await audio.refreshDevices();
    room.switchActiveDevice.mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"));
    await audio.select("audioinput", "mic");
    expect(room.switchActiveDevice.mock.calls).toEqual([["audioinput", "mic"], ["audioinput", "default"]]);
    expect(view()).toMatchObject({ input: "default", error: expect.stringContaining("микрофон") });
  });

  it("ignores pending controls after leaving and stops a late microphone reacquisition", async () => {
    const { audio, microphone, room, scope, reports } = fixture();
    await audio.refreshDevices();
    let release!: () => void;
    room.switchActiveDevice.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve(true);
    }));
    const switching = audio.select("audioinput", "mic");
    await vi.waitFor(() => expect(room.switchActiveDevice).toHaveBeenCalled());
    const mute = audio.toggleMute();
    const changes = reports.mock.calls.length;
    scope.abort();
    audio.stop();
    release();
    await Promise.all([switching, mute]);
    expect(microphone.stop).toHaveBeenCalled();
    expect(microphone.mute).not.toHaveBeenCalled();
    expect(reports).toHaveBeenCalledTimes(changes);
  });
});
