import deafenSound from "../assets/sounds/discord_deafen.mp3?no-inline";
import microMuteSound from "../assets/sounds/discord_micro_mute.mp3?no-inline";
import microUnmuteSound from "../assets/sounds/discord_micro_unmute.mp3?no-inline";
import notificationSound from "../assets/sounds/notification.mp3?no-inline";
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
  | "notification";

export type SoundPlayer = {
  play: (effect: SoundEffect) => Promise<boolean>;
  setOutputDevice: (deviceId: string) => void;
  setVolume: (percent: number) => void;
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
};

export const NOTIFICATION_SOUND_COOLDOWN_MS = 1200;

export const SOUND_EFFECT_URLS: Readonly<Record<SoundEffect, string>> = {
  micro_mute: microMuteSound,
  micro_unmute: microUnmuteSound,
  deafen: deafenSound,
  undeafen: undeafenSound,
  user_join: userJoinSound,
  user_leave: userLeaveSound,
  voice_disconnect: voiceDisconnectSound,
  notification: notificationSound,
};

const ALL_EFFECTS = Object.keys(SOUND_EFFECT_URLS) as SoundEffect[];
const TOGGLE_EFFECTS = new Set<SoundEffect>(["micro_mute", "micro_unmute", "deafen", "undeafen"]);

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

function clampVolume(percent: number): number {
  if (!Number.isFinite(percent)) return 1;
  return Math.max(0, Math.min(1, percent / 100));
}

export class SoundEffects implements SoundPlayer {
  private readonly createAudio: (src: string) => AudioElementLike | undefined;
  private readonly now: () => number;
  private readonly notificationCooldownMs: number;
  private readonly elements = new Map<SoundEffect, AudioElementLike>();
  private readonly appliedSinks = new WeakMap<AudioElementLike, string>();
  private desiredSinkId = "";
  private sinkSelectionSupported = true;
  private volume = 1;
  private lastNotificationAt: number | undefined;

  constructor(options: SoundEffectsOptions = {}) {
    this.createAudio = options.createAudio ?? defaultCreateAudio;
    this.now = options.now ?? (() => Date.now());
    this.notificationCooldownMs = options.notificationCooldownMs ?? NOTIFICATION_SOUND_COOLDOWN_MS;
  }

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

  setVolume(percent: number): void {
    this.volume = clampVolume(percent);
    for (const element of this.elements.values()) {
      element.volume = this.volume;
    }
  }

  play(effect: SoundEffect): Promise<boolean> {
    if (effect === "notification") {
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

    element.volume = this.volume;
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
    element.volume = this.volume;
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
