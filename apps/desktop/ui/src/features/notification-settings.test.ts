import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  channelNotificationOverridesKey,
  DEFAULT_NOTIFICATION_SETTINGS,
  NOTIFICATION_SETTINGS_STORAGE_KEY,
  normalizeChannelNotificationOverrides,
  normalizeNotificationSettings,
  readChannelNotificationOverrides,
  readNotificationSettings,
  resolveChannelNotificationMode,
  useNotificationSettingsStore,
} from "./notification-settings";

vi.mock("../native/desktop", () => ({
  dismissNotifications: vi.fn(() => Promise.resolve()),
}));

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    key: (index) => Array.from(data.keys())[index] ?? null,
    removeItem: (key) => {
      data.delete(key);
    },
    setItem: (key, value) => {
      data.set(key, String(value));
    },
  };
}

describe("notification-settings", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", createMemoryStorage());
    useNotificationSettingsStore.setState({
      serverId: null,
      settings: { ...DEFAULT_NOTIFICATION_SETTINGS },
      channelOverrides: {},
      storageError: false,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("normalizes invalid enums and clamps duration and maxVisible", () => {
    const normalized = normalizeNotificationSettings({
      deliveryMode: "invalid",
      globalMode: "loud",
      showInOtherChannelsWhenFocused: "yes",
      dndBehavior: "ignore",
      hideMessagePreview: true,
      soundEnabled: false,
      position: "center",
      monitor: "secondary",
      durationSeconds: 99,
      maxVisible: 0,
    });
    expect(normalized).toEqual({
      ...DEFAULT_NOTIFICATION_SETTINGS,
      hideMessagePreview: true,
      soundEnabled: false,
      durationSeconds: 15,
      maxVisible: 1,
    });
  });

  it("normalizes and persists per-server channel overrides", () => {
    expect(normalizeChannelNotificationOverrides({
      ch1: "muted",
      ch2: "inherit",
      ch3: "mentions_and_replies",
      ch4: "all",
      ch5: "bogus",
      "": "muted",
    })).toEqual({
      ch1: "muted",
      ch3: "mentions_and_replies",
      ch4: "all",
    });

    const store = useNotificationSettingsStore.getState();
    store.loadForServer("srv-1");
    store.setChannelMode("ch-a", "muted");
    store.setChannelMode("ch-b", "mentions_and_replies");
    expect(readChannelNotificationOverrides("srv-1")).toEqual({
      "ch-a": "muted",
      "ch-b": "mentions_and_replies",
    });
    expect(resolveChannelNotificationMode("ch-a", useNotificationSettingsStore.getState().channelOverrides)).toBe("muted");
    expect(resolveChannelNotificationMode("ch-other", useNotificationSettingsStore.getState().channelOverrides)).toBe("inherit");

    // Removing an override back to inherit deletes it
    store.setChannelMode("ch-a", "inherit");
    expect(readChannelNotificationOverrides("srv-1")).toEqual({
      "ch-b": "mentions_and_replies",
    });

    // Different server has isolated overrides
    store.loadForServer("srv-2");
    expect(useNotificationSettingsStore.getState().channelOverrides).toEqual({});
    expect(readChannelNotificationOverrides("srv-1")).toEqual({
      "ch-b": "mentions_and_replies",
    });

    // Reset clears current server key
    store.loadForServer("srv-1");
    store.resetChannelOverrides();
    expect(localStorage.getItem(channelNotificationOverridesKey("srv-1"))).toBeNull();
  });

  it("persists global notification settings across reloads and calls dismiss when switching to system mode", async () => {
    const { dismissNotifications } = await import("../native/desktop");
    const store = useNotificationSettingsStore.getState();
    store.updateSettings({
      position: "top_left",
      durationSeconds: 8,
      maxVisible: 5,
      hideMessagePreview: true,
      deliveryMode: "system",
    });
    expect(dismissNotifications).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(NOTIFICATION_SETTINGS_STORAGE_KEY)).toBeTruthy();
    expect(readNotificationSettings()).toMatchObject({
      position: "top_left",
      durationSeconds: 8,
      maxVisible: 5,
      hideMessagePreview: true,
      deliveryMode: "system",
    });
  });
});
