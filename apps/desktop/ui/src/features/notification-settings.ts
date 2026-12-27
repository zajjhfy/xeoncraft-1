import { create } from "zustand";
import { dismissNotifications } from "../native/desktop";

export const NOTIFICATION_SETTINGS_STORAGE_KEY = "xeoncraft.notifications.settings";
export const channelNotificationOverridesKey = (serverId: string) =>
  `xeoncraft.notifications.channels.${serverId}`;

export const MIN_NOTIFICATION_DURATION_SECONDS = 3;
export const MAX_NOTIFICATION_DURATION_SECONDS = 15;
export const MIN_NOTIFICATION_MAX_VISIBLE = 1;
export const MAX_NOTIFICATION_MAX_VISIBLE = 5;

export type NotificationDeliveryMode = "custom" | "system";
export type GlobalNotificationMode = "all" | "mentions_and_replies" | "off";
export type ChannelNotificationMode = "inherit" | "all" | "mentions_and_replies" | "muted";
export type DndNotificationBehavior = "suppress_all" | "mentions_and_replies";
export type NotificationCorner = "bottom_right" | "bottom_left" | "top_right" | "top_left";
export type NotificationMonitorTarget = "primary" | "app_window";

export interface NotificationSettings {
  deliveryMode: NotificationDeliveryMode;
  globalMode: GlobalNotificationMode;
  showInOtherChannelsWhenFocused: boolean;
  dndBehavior: DndNotificationBehavior;
  hideMessagePreview: boolean;
  soundEnabled: boolean;
  position: NotificationCorner;
  monitor: NotificationMonitorTarget;
  durationSeconds: number;
  maxVisible: number;
}

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  deliveryMode: "custom",
  globalMode: "all",
  showInOtherChannelsWhenFocused: true,
  dndBehavior: "mentions_and_replies",
  hideMessagePreview: false,
  soundEnabled: true,
  position: "bottom_right",
  monitor: "primary",
  durationSeconds: 5,
  maxVisible: 3,
};

const VALID_DELIVERY_MODES = new Set<NotificationDeliveryMode>(["custom", "system"]);
const VALID_GLOBAL_MODES = new Set<GlobalNotificationMode>(["all", "mentions_and_replies", "off"]);
const VALID_CHANNEL_MODES = new Set<ChannelNotificationMode>(["inherit", "all", "mentions_and_replies", "muted"]);
const VALID_DND_BEHAVIORS = new Set<DndNotificationBehavior>(["suppress_all", "mentions_and_replies"]);
const VALID_CORNERS = new Set<NotificationCorner>(["bottom_right", "bottom_left", "top_right", "top_left"]);
const VALID_MONITORS = new Set<NotificationMonitorTarget>(["primary", "app_window"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pickEnum<T extends string>(value: unknown, allowed: ReadonlySet<T>, fallback: T): T {
  return typeof value === "string" && allowed.has(value as T) ? (value as T) : fallback;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function normalizeNotificationSettings(raw: unknown): NotificationSettings {
  const source = isPlainObject(raw) ? raw : {};
  const defaults = DEFAULT_NOTIFICATION_SETTINGS;
  return {
    deliveryMode: pickEnum(source.deliveryMode, VALID_DELIVERY_MODES, defaults.deliveryMode),
    globalMode: pickEnum(source.globalMode, VALID_GLOBAL_MODES, defaults.globalMode),
    showInOtherChannelsWhenFocused: typeof source.showInOtherChannelsWhenFocused === "boolean"
      ? source.showInOtherChannelsWhenFocused
      : defaults.showInOtherChannelsWhenFocused,
    dndBehavior: pickEnum(source.dndBehavior, VALID_DND_BEHAVIORS, defaults.dndBehavior),
    hideMessagePreview: typeof source.hideMessagePreview === "boolean"
      ? source.hideMessagePreview
      : defaults.hideMessagePreview,
    soundEnabled: typeof source.soundEnabled === "boolean"
      ? source.soundEnabled
      : defaults.soundEnabled,
    position: pickEnum(source.position, VALID_CORNERS, defaults.position),
    monitor: pickEnum(source.monitor, VALID_MONITORS, defaults.monitor),
    durationSeconds: clampInt(
      source.durationSeconds,
      MIN_NOTIFICATION_DURATION_SECONDS,
      MAX_NOTIFICATION_DURATION_SECONDS,
      defaults.durationSeconds,
    ),
    maxVisible: clampInt(
      source.maxVisible,
      MIN_NOTIFICATION_MAX_VISIBLE,
      MAX_NOTIFICATION_MAX_VISIBLE,
      defaults.maxVisible,
    ),
  };
}

export function normalizeChannelNotificationOverrides(
  raw: unknown,
): Record<string, Exclude<ChannelNotificationMode, "inherit">> {
  if (!isPlainObject(raw)) return {};
  const result: Record<string, Exclude<ChannelNotificationMode, "inherit">> = {};
  for (const [channelId, mode] of Object.entries(raw)) {
    if (!channelId) continue;
    const normalized = pickEnum(mode, VALID_CHANNEL_MODES, "inherit");
    if (normalized !== "inherit") {
      result[channelId] = normalized;
    }
  }
  return result;
}

export function readNotificationSettings(): NotificationSettings {
  try {
    if (typeof localStorage === "undefined") return { ...DEFAULT_NOTIFICATION_SETTINGS };
    const raw: unknown = JSON.parse(localStorage.getItem(NOTIFICATION_SETTINGS_STORAGE_KEY) ?? "null");
    return normalizeNotificationSettings(raw);
  } catch {
    return { ...DEFAULT_NOTIFICATION_SETTINGS };
  }
}

export function saveNotificationSettings(settings: NotificationSettings): boolean {
  try {
    if (typeof localStorage === "undefined") return true;
    localStorage.setItem(NOTIFICATION_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
    return true;
  } catch {
    return false;
  }
}

export function readChannelNotificationOverrides(
  serverId: string,
): Record<string, Exclude<ChannelNotificationMode, "inherit">> {
  if (!serverId) return {};
  try {
    if (typeof localStorage === "undefined") return {};
    const raw: unknown = JSON.parse(localStorage.getItem(channelNotificationOverridesKey(serverId)) ?? "null");
    return normalizeChannelNotificationOverrides(raw);
  } catch {
    return {};
  }
}

export function saveChannelNotificationOverrides(
  serverId: string,
  overrides: Readonly<Record<string, Exclude<ChannelNotificationMode, "inherit">>>,
): boolean {
  if (!serverId) return true;
  try {
    if (typeof localStorage === "undefined") return true;
    const key = channelNotificationOverridesKey(serverId);
    if (Object.keys(overrides).length === 0) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(overrides));
    }
    return true;
  } catch {
    return false;
  }
}

export function resolveChannelNotificationMode(
  channelId: string,
  overrides: Readonly<Record<string, Exclude<ChannelNotificationMode, "inherit">>>,
): ChannelNotificationMode {
  return overrides[channelId] ?? "inherit";
}

export function isDefaultNotificationSettings(settings: NotificationSettings): boolean {
  const d = DEFAULT_NOTIFICATION_SETTINGS;
  return (
    settings.deliveryMode === d.deliveryMode
    && settings.globalMode === d.globalMode
    && settings.showInOtherChannelsWhenFocused === d.showInOtherChannelsWhenFocused
    && settings.dndBehavior === d.dndBehavior
    && settings.hideMessagePreview === d.hideMessagePreview
    && settings.soundEnabled === d.soundEnabled
    && settings.position === d.position
    && settings.monitor === d.monitor
    && settings.durationSeconds === d.durationSeconds
    && settings.maxVisible === d.maxVisible
  );
}

interface NotificationSettingsState {
  serverId: string | null;
  settings: NotificationSettings;
  channelOverrides: Record<string, Exclude<ChannelNotificationMode, "inherit">>;
  storageError: boolean;
  loadForServer: (serverId: string) => void;
  updateSettings: (patch: Partial<NotificationSettings>) => void;
  setChannelMode: (channelId: string, mode: ChannelNotificationMode) => void;
  resetChannelOverrides: () => void;
  resetSettings: () => void;
}

export const useNotificationSettingsStore = create<NotificationSettingsState>((set, get) => ({
  serverId: null,
  settings: readNotificationSettings(),
  channelOverrides: {},
  storageError: false,

  loadForServer: (serverId) => {
    set({
      serverId,
      settings: readNotificationSettings(),
      channelOverrides: readChannelNotificationOverrides(serverId),
      storageError: false,
    });
  },

  updateSettings: (patch) => {
    const previous = get().settings;
    const next = normalizeNotificationSettings({ ...previous, ...patch });
    const saved = saveNotificationSettings(next);
    set({ settings: next, storageError: !saved });
    if (previous.deliveryMode === "custom" && next.deliveryMode === "system") {
      void dismissNotifications().catch(() => undefined);
    }
  },

  setChannelMode: (channelId, mode) => {
    const { serverId, channelOverrides } = get();
    const next = { ...channelOverrides };
    if (mode === "inherit") {
      delete next[channelId];
    } else {
      next[channelId] = mode;
    }
    const saved = serverId ? saveChannelNotificationOverrides(serverId, next) : true;
    set({ channelOverrides: next, storageError: !saved });
  },

  resetChannelOverrides: () => {
    const { serverId } = get();
    const saved = serverId ? saveChannelNotificationOverrides(serverId, {}) : true;
    set({ channelOverrides: {}, storageError: !saved });
  },

  resetSettings: () => {
    const previous = get().settings;
    const next = { ...DEFAULT_NOTIFICATION_SETTINGS };
    const saved = saveNotificationSettings(next);
    set({ settings: next, storageError: !saved });
    if (previous.deliveryMode === "custom" && next.deliveryMode === "system") {
      void dismissNotifications().catch(() => undefined);
    }
  },
}));
