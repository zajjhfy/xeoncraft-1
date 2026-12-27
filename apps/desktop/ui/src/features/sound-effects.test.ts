import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_CUSTOM_SOUND_BYTES, validateCustomSoundFile } from "./custom-sounds";
import type { CustomSoundRecord, CustomSoundStore } from "./custom-sounds";
import {
  defaultSoundVolumes, hasCustomSounds, isDefaultSoundVolumes, NOTIFICATION_SOUND_COOLDOWN_MS, readSoundVolumes,
  SOUND_EFFECT_CATEGORIES, SOUND_EFFECT_ITEMS, SOUND_EFFECT_URLS, SOUND_VOLUMES_STORAGE_KEY, SoundEffects,
} from "./sound-effects";
import type { AudioElementLike, SoundEffect } from "./sound-effects";

function makeMemoryCustomStore(initial: Partial<Record<SoundEffect, CustomSoundRecord>> = {}): CustomSoundStore & {
  records: Map<SoundEffect, CustomSoundRecord>;
} {
  const records = new Map<SoundEffect, CustomSoundRecord>();
  for (const [effect, record] of Object.entries(initial) as Array<[SoundEffect, CustomSoundRecord]>) {
    records.set(effect, record);
  }
  return {
    records,
    loadAll: vi.fn(async () => Object.fromEntries(records.entries()) as Partial<Record<SoundEffect, CustomSoundRecord>>),
    save: vi.fn(async (effect, file) => {
      const record: CustomSoundRecord = {
        name: file.name,
        mime: file.type || "audio/mpeg",
        size: file.size,
        updatedAt: Date.now(),
        blob: file.slice(0, file.size, file.type || "audio/mpeg"),
      };
      records.set(effect, record);
      return record;
    }),
    remove: vi.fn(async (effect) => {
      records.delete(effect);
    }),
    clearAll: vi.fn(async () => {
      records.clear();
    }),
  };
}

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

afterEach(() => vi.unstubAllGlobals());

describe("sound effects", () => {
  it("preloads all twelve sound assets with auto preload and valid asset paths", () => {
    const created: FakeAudio[] = [];
    const sounds = new SoundEffects({
      createAudio: (src) => {
        const audio = new FakeAudio(src);
        created.push(audio);
        return audio;
      },
      initialVolumes: defaultSoundVolumes(),
    });

    sounds.preload();

    const effects = Object.keys(SOUND_EFFECT_URLS) as SoundEffect[];
    expect(effects).toHaveLength(18);
    expect(SOUND_EFFECT_CATEGORIES).toHaveLength(5);
    const categorizedEffects = SOUND_EFFECT_CATEGORIES.flatMap((category) => category.items.map((item) => item.effect));
    expect(categorizedEffects).toHaveLength(18);
    expect(new Set(categorizedEffects)).toEqual(new Set(effects));
    expect(SOUND_EFFECT_ITEMS).toHaveLength(18);
    expect(SOUND_EFFECT_ITEMS).toContainEqual({
      effect: "chess_move",
      label: "Шахматы: ход",
    });
    expect(SOUND_EFFECT_ITEMS).toContainEqual({
      effect: "stream_viewer_join",
      label: "Подключение к демонстрации экрана",
    });
    expect(SOUND_EFFECT_ITEMS).toContainEqual({
      effect: "stream_viewer_leave",
      label: "Отключение от демонстрации экрана",
    });
    expect(created).toHaveLength(18);
    for (const audio of created) {
      expect(audio.src.length).toBeGreaterThan(0);
      expect(audio.preload).toBe("auto");
      expect(audio.load).toHaveBeenCalledTimes(1);
    }
    sounds.preload();
    expect(created).toHaveLength(18);
  });

  it("plays effects, combines master and per-effect volumes, mutes at 0%, and avoids overlapping toggle sounds", async () => {
    const bySrc = new Map<string, FakeAudio>();
    const sounds = new SoundEffects({
      createAudio: (src) => {
        const audio = new FakeAudio(src);
        bySrc.set(src, audio);
        return audio;
      },
      initialVolumes: defaultSoundVolumes(),
    });
    sounds.preload();
    sounds.setMasterVolume(50);
    sounds.setEffectVolume("micro_mute", 80);

    expect(await sounds.play("micro_mute")).toBe(true);
    const muteAudio = bySrc.get(SOUND_EFFECT_URLS.micro_mute)!;
    const unmuteAudio = bySrc.get(SOUND_EFFECT_URLS.micro_unmute)!;
    expect(muteAudio.volume).toBeCloseTo(0.4);
    expect(muteAudio.play).toHaveBeenCalledTimes(1);
    expect(muteAudio.paused).toBe(false);

    muteAudio.currentTime = 0.25;
    expect(await sounds.play("micro_unmute")).toBe(true);
    expect(muteAudio.pause).toHaveBeenCalledTimes(1);
    expect(unmuteAudio.volume).toBeCloseTo(0.5);
    expect(unmuteAudio.play).toHaveBeenCalledTimes(1);
    expect(unmuteAudio.currentTime).toBe(0);

    // Replaying the same effect resets currentTime to 0.
    unmuteAudio.currentTime = 0.12;
    expect(await sounds.play("micro_unmute")).toBe(true);
    expect(unmuteAudio.currentTime).toBe(0);
    expect(unmuteAudio.play).toHaveBeenCalledTimes(2);

    // Setting an effect or master volume to 0% skips playback cleanly.
    sounds.setEffectVolume("micro_mute", 0);
    expect(await sounds.play("micro_mute")).toBe(false);
    expect(muteAudio.play).toHaveBeenCalledTimes(1);

    sounds.setMasterVolume(0);
    expect(await sounds.play("micro_unmute")).toBe(false);
    expect(unmuteAudio.play).toHaveBeenCalledTimes(2);
  });

  it("persists and restores sound volumes, validates inputs, supports reset, and reports storage errors", () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });

    const sounds = new SoundEffects({ createAudio: () => undefined });
    const listener = vi.fn();
    const unsubscribe = sounds.subscribe(listener);

    expect(isDefaultSoundVolumes(sounds.getSettings().volumes)).toBe(true);
    sounds.setMasterVolume(65);
    sounds.setEffectVolume("notification", 30);
    sounds.setMasterVolume(101);
    sounds.setEffectVolume("deafen", -5);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(isDefaultSoundVolumes(sounds.getSettings().volumes)).toBe(false);

    const restored = readSoundVolumes();
    expect(restored.master).toBe(65);
    expect(restored.effects.notification).toBe(30);
    expect(restored.effects.deafen).toBe(100);

    // Corrupt storage falls back to defaults safely.
    storage.set(SOUND_VOLUMES_STORAGE_KEY, JSON.stringify({ master: "bad", effects: { user_join: 45, user_leave: 999 } }));
    const partial = readSoundVolumes();
    expect(partial.master).toBe(100);
    expect(partial.effects.user_join).toBe(45);
    expect(partial.effects.user_leave).toBe(100);

    sounds.resetVolumes();
    expect(isDefaultSoundVolumes(sounds.getSettings().volumes)).toBe(true);
    expect(sounds.getSettings().storageError).toBe(false);

    // Storage failure sets storageError while keeping the updated in-memory volume.
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => { throw new Error("QuotaExceededError"); },
    });
    sounds.setMasterVolume(40);
    expect(sounds.getSettings().volumes.master).toBe(40);
    expect(sounds.getSettings().storageError).toBe(true);
    unsubscribe();
  });

  it("routes audio to the selected output device via setSinkId and falls back cleanly on errors", async () => {
    const bySrc = new Map<string, FakeAudio>();
    const sounds = new SoundEffects({
      createAudio: (src) => {
        const audio = new FakeAudio(src);
        bySrc.set(src, audio);
        return audio;
      },
      initialVolumes: defaultSoundVolumes(),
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
      initialVolumes: defaultSoundVolumes(),
    });
    noSinkSounds.setOutputDevice("headphones-1");
    expect(await noSinkSounds.play("undeafen")).toBe(true);
  });

  it("throttles notification sound within cooldown while preview bypasses cooldown", async () => {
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
      initialVolumes: defaultSoundVolumes(),
    });

    expect(await sounds.play("notification")).toBe(true);
    clock += 400;
    expect(await sounds.play("notification")).toBe(false);
    expect(await sounds.preview("notification")).toBe(true);
    expect(await sounds.play("user_join")).toBe(true);
    clock += NOTIFICATION_SOUND_COOLDOWN_MS - 401;
    expect(await sounds.play("notification")).toBe(false);
    clock += 1;
    expect(await sounds.play("notification")).toBe(true);

    expect(bySrc.get(SOUND_EFFECT_URLS.notification)?.play).toHaveBeenCalledTimes(3);
    expect(bySrc.get(SOUND_EFFECT_URLS.user_join)?.play).toHaveBeenCalledTimes(1);
  });

  it("scales all effects by global output volume without touching sound-effect storage", async () => {
    const setItem = vi.fn();
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem,
    });
    const bySrc = new Map<string, FakeAudio>();
    const sounds = new SoundEffects({
      createAudio: (src) => {
        const audio = new FakeAudio(src);
        bySrc.set(src, audio);
        return audio;
      },
      initialVolumes: defaultSoundVolumes(),
      initialOutputVolume: 50,
    });
    const listener = vi.fn();
    const unsubscribe = sounds.subscribe(listener);

    sounds.preload();
    expect(sounds.getSettings().outputVolume).toBe(50);
    expect(isDefaultSoundVolumes(sounds.getSettings().volumes)).toBe(true);
    const streamStart = bySrc.get(SOUND_EFFECT_URLS.stream_start)!;
    expect(streamStart.volume).toBeCloseTo(0.5);

    sounds.setMasterVolume(80);
    sounds.setEffectVolume("stream_start", 50);
    expect(streamStart.volume).toBeCloseTo(0.2);

    setItem.mockClear();
    listener.mockClear();
    sounds.setOutputVolume(25);
    expect(setItem).not.toHaveBeenCalled();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(sounds.getSettings().outputVolume).toBe(25);
    expect(streamStart.volume).toBeCloseTo(0.1);
    expect(await sounds.play("stream_start")).toBe(true);
    expect(streamStart.volume).toBeCloseTo(0.1);

    // Invalid output volumes are ignored.
    sounds.setOutputVolume(-1);
    sounds.setOutputVolume(101);
    sounds.setOutputVolume(Number.NaN);
    sounds.setOutputVolume(50.5);
    sounds.setOutputVolume(25);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(sounds.getSettings().outputVolume).toBe(25);

    // Output volume 0% mutes and skips playback cleanly.
    sounds.setOutputVolume(0);
    expect(streamStart.volume).toBe(0);
    expect(await sounds.play("stream_start")).toBe(false);
    expect(streamStart.play).toHaveBeenCalledTimes(1);

    // Resetting sound-effect volumes preserves global output volume.
    sounds.resetVolumes();
    expect(sounds.getSettings().outputVolume).toBe(0);
    expect(isDefaultSoundVolumes(sounds.getSettings().volumes)).toBe(true);
    unsubscribe();
  });

  it("handles missing Audio API, playback rejection, and dispose safely", async () => {
    const unavailable = new SoundEffects({ createAudio: () => undefined, initialVolumes: defaultSoundVolumes() });
    unavailable.preload();
    expect(await unavailable.play("micro_mute")).toBe(false);

    const broken = new FakeAudio("broken.mp3");
    broken.play.mockRejectedValueOnce(new Error("Autoplay blocked"));
    const failing = new SoundEffects({ createAudio: () => broken, initialVolumes: defaultSoundVolumes() });
    expect(await failing.play("voice_disconnect")).toBe(false);

    failing.dispose();
    expect(broken.pause).toHaveBeenCalledTimes(1);
  });

  it("validates custom sound files by MIME, extension fallback, size, and non-empty check", () => {
    expect(validateCustomSoundFile(new File(["abc"], "ping.mp3", { type: "audio/mpeg" }))).toBeNull();
    expect(validateCustomSoundFile(new File(["abc"], "ping.wav", { type: "audio/wav" }))).toBeNull();
    expect(validateCustomSoundFile(new File(["abc"], "ping.ogg", { type: "" }))).toBeNull();
    expect(validateCustomSoundFile(new File(["abc"], "ping.flac", { type: "application/octet-stream" }))).toBeNull();
    expect(validateCustomSoundFile(new File(["abc"], "doc.txt", { type: "text/plain" }))).not.toBeNull();
    expect(validateCustomSoundFile(new File(["abc"], "doc.txt", { type: "" }))).not.toBeNull();
    expect(validateCustomSoundFile(new File([], "empty.mp3", { type: "audio/mpeg" }))).not.toBeNull();
    const oversized = new File([new Uint8Array(MAX_CUSTOM_SOUND_BYTES + 1)], "big.mp3", { type: "audio/mpeg" });
    expect(validateCustomSoundFile(oversized)).not.toBeNull();
  });

  it("replaces playback URL with custom sounds, preserves volume and sink, revokes old URLs, and resets", async () => {
    let urlCounter = 0;
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const createdAudios: FakeAudio[] = [];
    const store = makeMemoryCustomStore();

    const sounds = new SoundEffects({
      createAudio: (src) => {
        const audio = new FakeAudio(src);
        createdAudios.push(audio);
        return audio;
      },
      initialVolumes: defaultSoundVolumes(),
      customSoundStore: store,
      createObjectUrl: () => {
        const url = `blob:custom-${++urlCounter}`;
        createdUrls.push(url);
        return url;
      },
      revokeObjectUrl: (url) => { revokedUrls.push(url); },
      verifyAudioFile: vi.fn(async () => undefined),
    });

    sounds.preload();
    sounds.setMasterVolume(50);
    sounds.setEffectVolume("notification", 80);
    sounds.setOutputDevice("usb-headset");

    expect(hasCustomSounds(sounds.getSettings().customSounds)).toBe(false);
    const firstFile = new File(["first"], "my-ding.mp3", { type: "audio/mpeg" });
    expect(await sounds.setCustomSound("notification", firstFile)).toBe(true);
    expect(hasCustomSounds(sounds.getSettings().customSounds)).toBe(true);
    expect(sounds.getSettings().customSounds.notification?.name).toBe("my-ding.mp3");
    expect(sounds.getSettings().customSoundError).toBeNull();
    expect(sounds.getSettings().busyEffect).toBeNull();

    const customAudio1 = createdAudios.find((a) => a.src === "blob:custom-1")!;
    expect(customAudio1).toBeDefined();
    expect(customAudio1.volume).toBeCloseTo(0.4);
    await vi.waitFor(() => {
      expect(customAudio1.sinkId).toBe("usb-headset");
    });
    expect(await sounds.preview("notification")).toBe(true);
    expect(customAudio1.play).toHaveBeenCalledTimes(1);

    // Replacing a custom sound revokes the previous blob URL.
    const secondFile = new File(["second"], "better-ding.wav", { type: "audio/wav" });
    expect(await sounds.setCustomSound("notification", secondFile)).toBe(true);
    expect(revokedUrls).toContain("blob:custom-1");
    expect(sounds.getSettings().customSounds.notification?.name).toBe("better-ding.wav");

    // Resetting individual effect restores default URL and revokes custom URL.
    expect(await sounds.resetCustomSound("notification")).toBe(true);
    expect(revokedUrls).toContain("blob:custom-2");
    expect(hasCustomSounds(sounds.getSettings().customSounds)).toBe(false);
    expect(createdAudios[createdAudios.length - 1]?.src).toBe(SOUND_EFFECT_URLS.notification);

    // Resetting all clears multiple custom sounds and revokes all URLs.
    expect(await sounds.setCustomSound("micro_mute", new File(["m"], "mute.mp3", { type: "audio/mpeg" }))).toBe(true);
    expect(await sounds.setCustomSound("micro_unmute", new File(["u"], "unmute.mp3", { type: "audio/mpeg" }))).toBe(true);
    expect(await sounds.resetAllCustomSounds()).toBe(true);
    expect(revokedUrls).toContain("blob:custom-3");
    expect(revokedUrls).toContain("blob:custom-4");
    expect(hasCustomSounds(sounds.getSettings().customSounds)).toBe(false);
    expect(store.clearAll).toHaveBeenCalledTimes(1);

    sounds.dispose();
  });

  it("surfaces decode and storage errors without breaking active sound playback", async () => {
    const store = makeMemoryCustomStore();
    const saveErrorStore: CustomSoundStore = {
      ...store,
      save: vi.fn(async () => { throw new Error("QuotaExceeded"); }),
    };
    const bySrc = new Map<string, FakeAudio>();
    const sounds = new SoundEffects({
      createAudio: (src) => {
        const audio = new FakeAudio(src);
        bySrc.set(src, audio);
        return audio;
      },
      initialVolumes: defaultSoundVolumes(),
      customSoundStore: saveErrorStore,
      createObjectUrl: () => "blob:never",
      revokeObjectUrl: vi.fn(),
      verifyAudioFile: vi.fn(async () => { throw new Error("EncodingError"); }),
    });

    sounds.preload();
    expect(await sounds.setCustomSound("user_join", new File(["bad"], "bad.mp3", { type: "audio/mpeg" }))).toBe(false);
    expect(sounds.getSettings().customSoundError).toContain("Не удалось прочитать аудиофайл");
    expect(sounds.getSettings().busyEffect).toBeNull();
    expect(hasCustomSounds(sounds.getSettings().customSounds)).toBe(false);
    expect(await sounds.play("user_join")).toBe(true);
    expect(bySrc.get(SOUND_EFFECT_URLS.user_join)?.play).toHaveBeenCalledTimes(1);

    const storeFailSounds = new SoundEffects({
      createAudio: (src) => new FakeAudio(src),
      initialVolumes: defaultSoundVolumes(),
      customSoundStore: saveErrorStore,
      createObjectUrl: () => "blob:never",
      revokeObjectUrl: vi.fn(),
      verifyAudioFile: vi.fn(async () => undefined),
    });
    expect(await storeFailSounds.setCustomSound("user_leave", new File(["ok"], "ok.mp3", { type: "audio/mpeg" }))).toBe(false);
    expect(storeFailSounds.getSettings().customSoundError).toContain("Не удалось сохранить пользовательский звук");
    expect(storeFailSounds.getSettings().busyEffect).toBeNull();
    storeFailSounds.clearCustomSoundError();
    expect(storeFailSounds.getSettings().customSoundError).toBeNull();
  });

  it("restores persisted custom sounds on preload and revokes blob URLs on dispose", async () => {
    const revokedUrls: string[] = [];
    const createdAudios: FakeAudio[] = [];
    const store = makeMemoryCustomStore({
      deafen: {
        name: "saved-deafen.ogg",
        mime: "audio/ogg",
        size: 12,
        updatedAt: 1,
        blob: new Blob(["saved"], { type: "audio/ogg" }),
      },
    });
    const sounds = new SoundEffects({
      createAudio: (src) => {
        const audio = new FakeAudio(src);
        createdAudios.push(audio);
        return audio;
      },
      initialVolumes: defaultSoundVolumes(),
      customSoundStore: store,
      createObjectUrl: () => "blob:restored-deafen",
      revokeObjectUrl: (url) => { revokedUrls.push(url); },
      verifyAudioFile: vi.fn(async () => undefined),
    });

    sounds.preload();
    await vi.waitFor(() => {
      expect(sounds.getSettings().customSounds.deafen?.name).toBe("saved-deafen.ogg");
    });
    expect(createdAudios.some((audio) => audio.src === "blob:restored-deafen")).toBe(true);

    sounds.dispose();
    expect(revokedUrls).toEqual(["blob:restored-deafen"]);
  });
});
