import { describe, expect, it, vi } from "vitest";
import { NOTIFICATION_SOUND_COOLDOWN_MS, SOUND_EFFECT_URLS, SoundEffects } from "./sound-effects";
import type { AudioElementLike, SoundEffect } from "./sound-effects";

class FakeAudio implements AudioElementLike {
  preload = "";
  volume = 1;
  currentTime = 0;
  paused = true;
  ended = false;
  sinkId = "";
  readonly load = vi.fn();
  readonly play = vi.fn(async () => {
    this.paused = false;
    this.ended = false;
  });
  readonly pause = vi.fn(() => {
    this.paused = true;
  });
  setSinkId?: (sinkId: string) => Promise<void>;

  constructor(readonly src: string, withSinkId = true) {
    if (withSinkId) {
      this.setSinkId = vi.fn(async (id: string) => {
        this.sinkId = id;
      });
    }
  }
}

describe("sound effects", () => {
  it("preloads all eight sound assets with auto preload and valid asset paths", () => {
    const created: FakeAudio[] = [];
    const sounds = new SoundEffects({
      createAudio: (src) => {
        const audio = new FakeAudio(src);
        created.push(audio);
        return audio;
      },
    });

    sounds.preload();

    const effects = Object.keys(SOUND_EFFECT_URLS) as SoundEffect[];
    expect(effects).toHaveLength(8);
    expect(created).toHaveLength(8);
    for (const audio of created) {
      expect(audio.src.length).toBeGreaterThan(0);
      expect(audio.preload).toBe("auto");
      expect(audio.load).toHaveBeenCalledTimes(1);
    }
    sounds.preload();
    expect(created).toHaveLength(8);
  });

  it("plays effects, resets playback position, scales volume, and avoids overlapping toggle sounds", async () => {
    const bySrc = new Map<string, FakeAudio>();
    const sounds = new SoundEffects({
      createAudio: (src) => {
        const audio = new FakeAudio(src);
        bySrc.set(src, audio);
        return audio;
      },
    });
    sounds.preload();
    sounds.setVolume(40);

    expect(await sounds.play("micro_mute")).toBe(true);
    const muteAudio = bySrc.get(SOUND_EFFECT_URLS.micro_mute)!;
    const unmuteAudio = bySrc.get(SOUND_EFFECT_URLS.micro_unmute)!;
    expect(muteAudio.volume).toBeCloseTo(0.4);
    expect(muteAudio.play).toHaveBeenCalledTimes(1);
    expect(muteAudio.paused).toBe(false);

    muteAudio.currentTime = 0.25;
    expect(await sounds.play("micro_unmute")).toBe(true);
    expect(muteAudio.pause).toHaveBeenCalledTimes(1);
    expect(unmuteAudio.play).toHaveBeenCalledTimes(1);
    expect(unmuteAudio.currentTime).toBe(0);

    // Replaying the same effect resets currentTime to 0.
    unmuteAudio.currentTime = 0.12;
    expect(await sounds.play("micro_unmute")).toBe(true);
    expect(unmuteAudio.currentTime).toBe(0);
    expect(unmuteAudio.play).toHaveBeenCalledTimes(2);
  });

  it("routes audio to the selected output device via setSinkId and falls back cleanly on errors", async () => {
    const bySrc = new Map<string, FakeAudio>();
    const sounds = new SoundEffects({
      createAudio: (src) => {
        const audio = new FakeAudio(src);
        bySrc.set(src, audio);
        return audio;
      },
    });
    sounds.preload();
    sounds.setOutputDevice("headphones-1");
    await vi.waitFor(() => {
      expect(bySrc.get(SOUND_EFFECT_URLS.deafen)?.sinkId).toBe("headphones-1");
    });

    expect(await sounds.play("deafen")).toBe(true);
    expect(bySrc.get(SOUND_EFFECT_URLS.deafen)?.play).toHaveBeenCalledTimes(1);

    // Switching back to "default" passes empty string to setSinkId.
    sounds.setOutputDevice("default");
    await vi.waitFor(() => {
      expect(bySrc.get(SOUND_EFFECT_URLS.deafen)?.sinkId).toBe("");
    });

    // When a device is missing, setSinkId falls back to "" and playback still succeeds.
    const joinAudio = bySrc.get(SOUND_EFFECT_URLS.user_join)!;
    joinAudio.setSinkId = vi.fn(async (id: string) => {
      if (id === "removed-device") throw new DOMException("Not found", "NotFoundError");
      joinAudio.sinkId = id;
    });
    sounds.setOutputDevice("removed-device");
    expect(await sounds.play("user_join")).toBe(true);
    expect(joinAudio.sinkId).toBe("");
    expect(joinAudio.play).toHaveBeenCalledTimes(1);

    // When setSinkId is unsupported, playback still succeeds without throwing.
    const noSinkSounds = new SoundEffects({
      createAudio: (src) => new FakeAudio(src, false),
    });
    noSinkSounds.setOutputDevice("headphones-1");
    expect(await noSinkSounds.play("undeafen")).toBe(true);
  });

  it("throttles notification sound within the cooldown window without affecting other effects", async () => {
    let clock = 10_000;
    const bySrc = new Map<string, FakeAudio>();
    const sounds = new SoundEffects({
      createAudio: (src) => {
        const audio = new FakeAudio(src);
        bySrc.set(src, audio);
        return audio;
      },
      now: () => clock,
      notificationCooldownMs: NOTIFICATION_SOUND_COOLDOWN_MS,
    });

    expect(await sounds.play("notification")).toBe(true);
    clock += 400;
    expect(await sounds.play("notification")).toBe(false);
    expect(await sounds.play("user_join")).toBe(true);
    clock += NOTIFICATION_SOUND_COOLDOWN_MS - 401;
    expect(await sounds.play("notification")).toBe(false);
    clock += 1;
    expect(await sounds.play("notification")).toBe(true);

    expect(bySrc.get(SOUND_EFFECT_URLS.notification)?.play).toHaveBeenCalledTimes(2);
    expect(bySrc.get(SOUND_EFFECT_URLS.user_join)?.play).toHaveBeenCalledTimes(1);
  });

  it("handles missing Audio API, playback rejection, and dispose safely", async () => {
    const unavailable = new SoundEffects({ createAudio: () => undefined });
    unavailable.preload();
    expect(await unavailable.play("micro_mute")).toBe(false);

    const broken = new FakeAudio("broken.mp3");
    broken.play.mockRejectedValueOnce(new Error("Autoplay blocked"));
    const failing = new SoundEffects({ createAudio: () => broken });
    expect(await failing.play("voice_disconnect")).toBe(false);

    failing.dispose();
    expect(broken.pause).toHaveBeenCalledTimes(1);
  });
});
