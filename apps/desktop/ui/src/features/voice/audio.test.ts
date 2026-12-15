import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalAudioTrack, RemoteTrack, Room as LiveRoom } from "livekit-client";
import { VoiceAudio } from "./audio";
import type { AudioView } from "./audio";

const fake = vi.hoisted(() => ({ devices: vi.fn(), selectable: vi.fn() }));
vi.mock("livekit-client", () => ({
  Room: class { static getLocalDevices = fake.devices; },
  supportsAudioOutputSelection: fake.selectable,
}));

class Element {
  muted = false;
  remove = vi.fn();
  setSinkId = vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined);
}

function createTrack() {
  const track = {
    isMuted: false,
    stop: vi.fn(),
    mute: vi.fn(async () => { track.isMuted = true; }),
    unmute: vi.fn(async () => { track.isMuted = false; }),
  };
  return track;
}

function fixture() {
  const reports = vi.fn<(view: AudioView) => void>();
  const room = {
    switchActiveDevice: vi.fn<(kind: string, id: string) => Promise<boolean>>().mockResolvedValue(true),
  };
  const scope = new AbortController();
  const audio = new VoiceAudio(room as unknown as LiveRoom, scope.signal, reports);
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
  vi.stubGlobal("document", { body: { append: vi.fn() }, createElement: () => new Element() });
  class SelectableMediaElement {
    setSinkId() {}
  }
  vi.stubGlobal("HTMLMediaElement", SelectableMediaElement);
});

afterEach(() => vi.unstubAllGlobals());

describe("voice audio controls", () => {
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

  it("treats deafen independently and applies it to late audio tracks", async () => {
    const { audio, view, microphone } = fixture();
    const existing = new Element();
    const late = new Element();
    const first = { attach: () => existing, detach: vi.fn() };
    const second = { attach: () => late, detach: vi.fn() };
    audio.attach(first as unknown as RemoteTrack);
    audio.toggleDeafen();
    audio.attach(second as unknown as RemoteTrack);
    expect(existing.muted).toBe(true);
    expect(late.muted).toBe(true);
    expect(view()?.deafened).toBe(true);
    expect(microphone.mute).not.toHaveBeenCalled();
    audio.toggleDeafen();
    expect(existing.muted || late.muted).toBe(false);
    audio.stop();
    expect(first.detach).toHaveBeenCalledWith(existing);
    expect(second.detach).toHaveBeenCalledWith(late);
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
