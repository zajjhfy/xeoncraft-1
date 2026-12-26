import deafenSound from "../assets/sounds/discord_deafen.mp3?no-inline";
import microMuteSound from "../assets/sounds/discord_micro_mute.mp3?no-inline";
import microUnmuteSound from "../assets/sounds/discord_micro_unmute.mp3?no-inline";
import notificationSound from "../assets/sounds/notification.mp3?no-inline";
import streamStartSound from "../assets/sounds/discord-stream-start.mp3?no-inline";
import streamStopSound from "../assets/sounds/discord-stream-stop.mp3?no-inline";
import streamViewerJoinSound from "../assets/sounds/discord_stream_viewer_join.mp3?no-inline";
import streamViewerLeaveSound from "../assets/sounds/discord_stream_viewer_leave.mp3?no-inline";
import undeafenSound from "../assets/sounds/discord_undeafen.mp3?no-inline";
import userJoinSound from "../assets/sounds/discord_user_join.mp3?no-inline";
import userLeaveSound from "../assets/sounds/discord_user_leave.mp3?no-inline";
import voiceDisconnectSound from "../assets/sounds/discord_voicechannel_disconnect.mp3?no-inline";
import { DEFAULT_AUDIO_DEVICE } from "./voice/microphone-pipeline";

export type SoundEffect =
  | "micro_mute"
  | "micro_unmute"
  | "deafen"
  | "undeafen"
  | "user_join"
  | "user_leave"
  | "voice_disconnect"
  | "stream_start"
  | "stream_stop"
  | "stream_viewer_join"
  | "stream_viewer_leave"
  | "notification";

export type SoundVolumes = {
  master: number;
  effects: Record<SoundEffect, number>;
};

export type SoundSettingsView = {
  volumes: SoundVolumes;
  outputVolume: number;
  storageError: boolean;
};

export type SoundPlayer = {
  play: (effect: SoundEffect) => Promise<boolean>;
  setOutputDevice: (deviceId: string) => void;
  setOutputVolume: (percent: number) => void;
};

export type AudioElementLike = {
  preload: string;
  volume: number;
  currentTime: number;
  paused: boolean;
  ended: boolean;
  load: () => void;
  play: () => Promise<void> | void;
  pause: () => void;
  setSinkId?: (sinkId: string) => Promise<void>;
};

export type SoundEffectsOptions = {
  createAudio?: (src: string) => AudioElementLike | undefined;
  now?: () => number;
  notificationCooldownMs?: number;
  initialVolumes?: SoundVolumes;
  initialOutputVolume?: number;
};

export const NOTIFICATION_SOUND_COOLDOWN_MS = 1200;
export const SOUND_VOLUMES_STORAGE_KEY = "xeoncraft.sounds.volumes";

export const SOUND_EFFECT_URLS: Readonly<Record<SoundEffect, string>> = {
  micro_mute: microMuteSound,
  micro_unmute: microUnmuteSound,
  deafen: deafenSound,
  undeafen: undeafenSound,
  user_join: userJoinSound,
  user_leave: userLeaveSound,
  voice_disconnect: voiceDisconnectSound,
  stream_start: streamStartSound,
  stream_stop: streamStopSound,
  stream_viewer_join: streamViewerJoinSound,
  stream_viewer_leave: streamViewerLeaveSound,
  notification: notificationSound,
};

export type SoundEffectItem = { effect: SoundEffect; label: string };
export type SoundEffectCategory = {
  id: "devices" | "voice_channel" | "screen_share" | "notifications";
  title: string;
  items: readonly SoundEffectItem[];
};

export const SOUND_EFFECT_CATEGORIES: readonly SoundEffectCategory[] = [
  {
    id: "devices",
    title: "Микрофон и наушники",
    items: [
      { effect: "micro_mute", label: "Выключение микрофона" },
      { effect: "micro_unmute", label: "Включение микрофона" },
      { effect: "deafen", label: "Выключение наушников" },
      { effect: "undeafen", label: "Включение наушников" },
    ],
  },
  {
    id: "voice_channel",
    title: "Голосовой канал",
    items: [
      { effect: "user_join", label: "Вход в голосовой канал" },
      { effect: "user_leave", label: "Выход участника из канала" },
      { effect: "voice_disconnect", label: "Отключение от голосового канала" },
    ],
  },
  {
    id: "screen_share",
    title: "Демонстрация экрана",
    items: [
      { effect: "stream_start", label: "Начало демонстрации экрана" },
      { effect: "stream_stop", label: "Завершение демонстрации экрана" },
      { effect: "stream_viewer_join", label: "Подключение к демонстрации экрана" },
      { effect: "stream_viewer_leave", label: "Отключение от демонстрации экрана" },
    ],
  },
  {
    id: "notifications",
    title: "Уведомления",
    items: [
      { effect: "notification", label: "Уведомление о сообщении" },
    ],
  },
];

export const SOUND_EFFECT_ITEMS: readonly SoundEffectItem[] = SOUND_EFFECT_CATEGORIES.flatMap(
  (category) => category.items,
);

const ALL_EFFECTS = Object.keys(SOUND_EFFECT_URLS) as SoundEffect[];
const TOGGLE_EFFECTS = new Set<SoundEffect>(["micro_mute", "micro_unmute", "deafen", "undeafen"]);

function validVolume(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100;
}

export function defaultSoundVolumes(): SoundVolumes {
  return {
    master: 100,
    effects: {
      micro_mute: 100,
      micro_unmute: 100,
      deafen: 100,
      undeafen: 100,
      user_join: 100,
      user_leave: 100,
      voice_disconnect: 100,
      stream_start: 100,
      stream_stop: 100,
      stream_viewer_join: 100,
      stream_viewer_leave: 100,
      notification: 100,
    },
  };
}

export function isDefaultSoundVolumes(volumes: SoundVolumes): boolean {
  return volumes.master === 100 && ALL_EFFECTS.every((effect) => volumes.effects[effect] === 100);
}

export function readSoundVolumes(): SoundVolumes {
  const defaults = defaultSoundVolumes();
  try {
    if (typeof localStorage === "undefined") return defaults;
    const raw: unknown = JSON.parse(localStorage.getItem(SOUND_VOLUMES_STORAGE_KEY) ?? "null");
    if (!raw || typeof raw !== "object") return defaults;
    const saved = raw as { master?: unknown; effects?: Record<string, unknown> };
    const effects = { ...defaults.effects };
    if (saved.effects && typeof saved.effects === "object") {
      for (const effect of ALL_EFFECTS) {
        const value = saved.effects[effect];
        if (validVolume(value)) effects[effect] = value;
      }
    }
    return {
      master: validVolume(saved.master) ? saved.master : defaults.master,
      effects,
    };
  } catch {
    return defaults;
  }
}

export function saveSoundVolumes(volumes: SoundVolumes): boolean {
  try {
    if (typeof localStorage === "undefined") return true;
    localStorage.setItem(SOUND_VOLUMES_STORAGE_KEY, JSON.stringify(volumes));
    return true;
  } catch {
    return false;
  }
}

function defaultCreateAudio(src: string): AudioElementLike | undefined {
  if (typeof Audio === "undefined") return undefined;
  const element = new Audio(src);
  element.preload = "auto";
  return element;
}

function normalizeSinkId(deviceId: string): string {
  const trimmed = deviceId.trim();
  return trimmed && trimmed !== DEFAULT_AUDIO_DEVICE ? trimmed : "";
}

export class SoundEffects implements SoundPlayer {
  private readonly createAudio: (src: string) => AudioElementLike | undefined;
  private readonly now: () => number;
  private readonly notificationCooldownMs: number;
  private readonly elements = new Map<SoundEffect, AudioElementLike>();
  private readonly appliedSinks = new WeakMap<AudioElementLike, string>();
  private readonly listeners = new Set<() => void>();
  private desiredSinkId = "";
  private sinkSelectionSupported = true;
  private volumes: SoundVolumes;
  private outputVolume: number;
  private storageError = false;
  private settingsView: SoundSettingsView;
  private lastNotificationAt: number | undefined;

  constructor(options: SoundEffectsOptions = {}) {
    this.createAudio = options.createAudio ?? defaultCreateAudio;
    this.now = options.now ?? (() => Date.now());
    this.notificationCooldownMs = options.notificationCooldownMs ?? NOTIFICATION_SOUND_COOLDOWN_MS;
    this.volumes = options.initialVolumes
      ? { master: options.initialVolumes.master, effects: { ...options.initialVolumes.effects } }
      : readSoundVolumes();
    this.outputVolume = validVolume(options.initialOutputVolume) ? options.initialOutputVolume : 100;
    this.settingsView = {
      volumes: this.volumes,
      outputVolume: this.outputVolume,
      storageError: this.storageError,
    };
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSettings = (): SoundSettingsView => this.settingsView;

  preload(): void {
    for (const effect of ALL_EFFECTS) {
      this.ensureElement(effect);
    }
  }

  setOutputDevice(deviceId: string): void {
    const nextSink = normalizeSinkId(deviceId);
    if (nextSink === this.desiredSinkId) return;
    this.desiredSinkId = nextSink;
    for (const element of this.elements.values()) {
      void this.syncSink(element, nextSink);
    }
  }

  setOutputVolume = (percent: number): void => {
    if (!validVolume(percent) || percent === this.outputVolume) return;
    this.outputVolume = percent;
    for (const [effect, element] of this.elements) {
      element.volume = this.effectiveVolume(effect);
    }
    this.settingsView = {
      volumes: this.volumes,
      outputVolume: this.outputVolume,
      storageError: this.storageError,
    };
    for (const listener of this.listeners) listener();
  };

  setMasterVolume = (percent: number): void => {
    if (!validVolume(percent)) return;
    this.applyVolumes({ master: percent, effects: { ...this.volumes.effects } });
  };

  setEffectVolume = (effect: SoundEffect, percent: number): void => {
    if (!validVolume(percent)) return;
    this.applyVolumes({
      master: this.volumes.master,
      effects: { ...this.volumes.effects, [effect]: percent },
    });
  };

  resetVolumes = (): void => {
    this.applyVolumes(defaultSoundVolumes());
  };

  effectiveVolume(effect: SoundEffect): number {
    return (this.outputVolume * this.volumes.master * this.volumes.effects[effect]) / 1_000_000;
  }

  preview = (effect: SoundEffect): Promise<boolean> => {
    return this.play(effect, { ignoreCooldown: true });
  };

  play(effect: SoundEffect, options?: { ignoreCooldown?: boolean }): Promise<boolean> {
    const level = this.effectiveVolume(effect);
    if (level <= 0) return Promise.resolve(false);

    if (effect === "notification" && !options?.ignoreCooldown) {
      const currentTime = this.now();
      if (
        this.lastNotificationAt !== undefined
        && currentTime - this.lastNotificationAt < this.notificationCooldownMs
      ) {
        return Promise.resolve(false);
      }
      this.lastNotificationAt = currentTime;
    }

    const element = this.ensureElement(effect);
    if (!element) return Promise.resolve(false);

    if (TOGGLE_EFFECTS.has(effect)) {
      for (const other of TOGGLE_EFFECTS) {
        if (other === effect) continue;
        const otherElement = this.elements.get(other);
        if (otherElement && !otherElement.paused && !otherElement.ended) {
          try {
            otherElement.pause();
          } catch {
            // Ignore pause failures on unready elements.
          }
        }
      }
    }

    element.volume = level;
    const needsSinkSync = this.sinkSelectionSupported
      && typeof element.setSinkId === "function"
      && this.appliedSinks.get(element) !== this.desiredSinkId;

    if (!needsSinkSync) {
      return this.startPlayback(element);
    }

    return this.syncSink(element, this.desiredSinkId).then(() => this.startPlayback(element));
  }

  dispose(): void {
    for (const element of this.elements.values()) {
      try {
        element.pause();
      } catch {
        // Ignore cleanup errors.
      }
    }
    this.elements.clear();
  }

  private applyVolumes(next: SoundVolumes): void {
    this.volumes = next;
    this.storageError = !saveSoundVolumes(next);
    for (const [effect, element] of this.elements) {
      element.volume = this.effectiveVolume(effect);
    }
    this.settingsView = {
      volumes: this.volumes,
      outputVolume: this.outputVolume,
      storageError: this.storageError,
    };
    for (const listener of this.listeners) listener();
  }

  private ensureElement(effect: SoundEffect): AudioElementLike | undefined {
    const existing = this.elements.get(effect);
    if (existing) return existing;
    let element: AudioElementLike | undefined;
    try {
      element = this.createAudio(SOUND_EFFECT_URLS[effect]);
    } catch {
      return undefined;
    }
    if (!element) return undefined;
    element.preload = "auto";
    element.volume = this.effectiveVolume(effect);
    this.appliedSinks.set(element, "");
    this.elements.set(effect, element);
    try {
      element.load();
    } catch {
      // Some environments ignore or fail explicit load() calls.
    }
    if (this.desiredSinkId !== "") {
      void this.syncSink(element, this.desiredSinkId);
    }
    return element;
  }

  private async syncSink(element: AudioElementLike, targetSinkId: string): Promise<void> {
    if (!this.sinkSelectionSupported || typeof element.setSinkId !== "function") return;
    if (this.appliedSinks.get(element) === targetSinkId) return;
    try {
      await element.setSinkId(targetSinkId);
      this.appliedSinks.set(element, targetSinkId);
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotSupportedError") {
        this.sinkSelectionSupported = false;
        this.appliedSinks.set(element, "");
        return;
      }
      if (targetSinkId !== "") {
        try {
          await element.setSinkId("");
          this.appliedSinks.set(element, "");
        } catch {
          // Keep playing on whatever output device the WebView defaults to.
        }
      }
    }
  }

  private startPlayback(element: AudioElementLike): Promise<boolean> {
    try {
      element.currentTime = 0;
    } catch {
      // Ignore if media metadata has not finished loading yet.
    }
    try {
      const result = element.play();
      if (result && typeof result.then === "function") {
        return result.then(() => true, () => false);
      }
      return Promise.resolve(true);
    } catch {
      return Promise.resolve(false);
    }
  }
}
