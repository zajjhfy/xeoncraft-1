import { describe, expect, it, vi } from "vitest";
import type {
  ChatNotificationPayload,
  Message,
  NotificationTheme,
} from "../generated/protocol";
import {
  ChatNotifications,
  classifyMessageNotification,
  cleanNotificationText,
  evaluateNotificationPolicy,
  formatPrivateNotificationText,
  formatPublicNotificationText,
} from "./chat-notifications";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  type ChannelNotificationMode,
  type NotificationSettings,
} from "./notification-settings";

const sampleTheme: NotificationTheme = {
  dark: true,
  bg: "#141916",
  surface: "#1b241e",
  raised: "#202a22",
  border: "#2b352d",
  accent: "#d0f789",
  warning: "#e8bd6b",
  ink: "#172112",
  text: "#f2f5ef",
  body: "#d4dfd4",
  muted: "#a5b0a5",
  dim: "#95a599",
  font_family: "golos",
  radius_card: 12,
  radius_control: 8,
  radius_badge: 6,
  avatar_shape: "rounded",
  layout: "standard",
  width: 340,
  opacity: 95,
  accent_bar: true,
  highlight_mentions: true,
  show_avatar: true,
  show_progress: true,
  animation: "slide",
  reduced_motion: false,
};

function message(
  seq: number,
  author = "peer",
  channel = "text",
  extra: Partial<Message> = {},
): Message {
  return {
    id: String(seq),
    client_message_id: String(seq),
    channel_id: channel,
    seq: String(seq),
    author: { id: author, display_name: author },
    body: "private",
    created_at: "2026-12-14T12:00:00Z",
    ...extra,
  };
}

function fixture(options?: {
  settings?: Partial<NotificationSettings>;
  channelModes?: Record<string, ChannelNotificationMode>;
  focused?: () => boolean;
  customAvailable?: boolean;
}) {
  const notify = vi.fn<(payload: ChatNotificationPayload) => Promise<void>>().mockResolvedValue(undefined);
  const playSound = vi.fn();
  const settings: NotificationSettings = {
    ...DEFAULT_NOTIFICATION_SETTINGS,
    ...options?.settings,
  };
  const gate = new ChatNotifications(
    { id: "me", nickname: "lena_01" },
    [
      { id: "text", slug: "general", name: "общий", kind: "text", position: 0 },
      { id: "other", slug: "other", name: "другой", kind: "text", position: 1 },
    ],
    {
      notify,
      playSound,
      isWindowFocused: options?.focused ?? (() => false),
      getSettings: () => settings,
      getChannelMode: (channelId) => options?.channelModes?.[channelId] ?? "inherit",
      getTheme: () => sampleTheme,
      isCustomAvailable: () => options?.customAvailable ?? true,
      resolveAvatar: async () => undefined,
    },
  );
  return { gate, notify, playSound, settings };
}

describe("chat notifications", () => {
  it("classifies mention, reply to self, and regular messages accurately", () => {
    const self = { id: "me", nickname: "lena_01" };
    expect(classifyMessageNotification(message(1, "peer", "text", { body: "Привет, @LENA_01!" }), self)).toBe("mention");
    expect(classifyMessageNotification(message(2, "peer", "text", {
      body: "Согласен",
      reply_to: { status: "available", id: "orig", author: { id: "me", display_name: "Лена" }, body: "Мой текст" },
    }), self)).toBe("reply");
    expect(classifyMessageNotification(message(3, "peer", "text", {
      body: "Согласен @lena_01",
      reply_to: { status: "available", id: "orig", author: { id: "me", display_name: "Лена" }, body: "Мой текст" },
    }), self)).toBe("mention");
    expect(classifyMessageNotification(message(4, "peer", "text", {
      body: "Чужой ответ",
      reply_to: { status: "available", id: "orig", author: { id: "someone", display_name: "Максим" }, body: "Текст" },
    }), self)).toBe("message");
    expect(classifyMessageNotification(message(5, "peer", "text", {
      reply_to: { status: "deleted", id: "orig" },
    }), self)).toBe("message");
  });

  it("sends structured payload for a new live peer message and ignores duplicates/own/unlisted", () => {
    const { gate, notify } = fixture();
    gate.observe(message(5), "live");
    gate.observe(message(5), "live");
    gate.observe(message(6, "me"), "live");
    gate.observe(message(5, "peer", "unlisted"), "live");
    expect(notify).toHaveBeenCalledTimes(1);
    const payload = notify.mock.calls[0][0];
    expect(payload.channel_id).toBe("text");
    expect(payload.channel_name).toBe("общий");
    expect(payload.category).toBe("message");
    expect(payload.body).toBe("private");
    expect(payload.private_mode).toBe(false);
    expect(payload.presentation.mode).toBe("custom");
  });

  it("ignores reconciled history and delayed events already seen in REST", () => {
    const { gate, notify } = fixture();
    gate.observe(message(105), "history");
    gate.observe(message(104), "live");
    gate.observe(message(105), "live");
    expect(notify).not.toHaveBeenCalled();
    gate.observe(message(106), "live");
    gate.observe(message(105, "peer", "other"), "live");
    expect(notify.mock.calls.map(([p]) => p.channel_name)).toEqual(["общий", "другой"]);
  });

  it("delivers notifications for newly synced text channels and ignores voice channels", () => {
    const { gate, notify } = fixture();
    gate.syncChannels([
      { id: "text", slug: "general", name: "общий", kind: "text", position: 0 },
      { id: "fresh-text", slug: "text-fresh", name: "новости", kind: "text", position: 30 },
      { id: "fresh-voice", slug: "voice-fresh", name: "Игровая", kind: "voice", position: 40 },
    ]);
    gate.observe(message(1, "peer", "fresh-text"), "live");
    gate.observe(message(1, "peer", "fresh-voice"), "live");
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0].channel_name).toBe("новости");
  });

  it("distinguishes mention and reply notifications and skips pin notices", () => {
    const { gate, notify } = fixture();
    gate.observe(message(1, "peer", "text", { body: "Привет, @LENA_01!" }), "live");
    gate.observe(message(2, "peer", "text", {
      body: "Ответ",
      reply_to: { status: "available", id: "orig", author: { id: "me", display_name: "Лена" }, body: "Мой" },
    }), "live");
    gate.observe(message(3, "peer", "text", { body: "@lena_01", kind: "pin_notice" }), "live");
    expect(notify.mock.calls.map(([p]) => p.category)).toEqual(["mention", "reply"]);
  });

  it("respects global modes: all, mentions_and_replies, and off", () => {
    const mentionOnly = fixture({ settings: { globalMode: "mentions_and_replies" } });
    mentionOnly.gate.observe(message(1, "peer", "text", { body: "обычное" }), "live");
    mentionOnly.gate.observe(message(2, "peer", "text", {
      body: "ответ",
      reply_to: { status: "available", id: "orig", author: { id: "me", display_name: "Лена" }, body: "мой" },
    }), "live");
    mentionOnly.gate.observe(message(3, "peer", "text", { body: "@lena_01" }), "live");
    expect(mentionOnly.notify.mock.calls.map(([p]) => p.category)).toEqual(["reply", "mention"]);
    expect(mentionOnly.playSound).toHaveBeenCalledTimes(2);

    const off = fixture({
      settings: { globalMode: "off" },
      channelModes: { other: "all" },
    });
    off.gate.observe(message(1, "peer", "text", { body: "@lena_01" }), "live");
    off.gate.observe(message(1, "peer", "other", { body: "обычное" }), "live");
    expect(off.notify).not.toHaveBeenCalled();
    expect(off.playSound).not.toHaveBeenCalled();
  });

  it("applies per-channel overrides (inherit, all, mentions_and_replies, muted)", () => {
    const f = fixture({
      settings: { globalMode: "mentions_and_replies" },
      channelModes: {
        text: "all",
        other: "muted",
      },
    });
    // `text` overrides to all -> regular message notifies & plays sound
    f.gate.observe(message(1, "peer", "text", { body: "обычное" }), "live");
    // `other` is muted -> even mention is suppressed visually and audibly
    f.gate.observe(message(1, "peer", "other", { body: "@lena_01" }), "live");
    expect(f.notify).toHaveBeenCalledTimes(1);
    expect(f.notify.mock.calls[0][0].channel_id).toBe("text");
    expect(f.playSound).toHaveBeenCalledTimes(1);
  });

  it("handles DND suppress_all vs mentions_and_replies consistently with sound", () => {
    const suppressAll = fixture({ settings: { dndBehavior: "suppress_all" } });
    suppressAll.gate.observe(message(1, "peer", "text", { body: "@lena_01" }), "live", true);
    expect(suppressAll.notify).not.toHaveBeenCalled();
    expect(suppressAll.playSound).not.toHaveBeenCalled();

    const allowPriority = fixture({ settings: { dndBehavior: "mentions_and_replies" } });
    allowPriority.gate.observe(message(1, "peer", "text", { body: "обычное" }), "live", true);
    allowPriority.gate.observe(message(2, "peer", "text", { body: "@lena_01" }), "live", true);
    allowPriority.gate.observe(message(3, "peer", "text", {
      body: "ответ",
      reply_to: { status: "available", id: "orig", author: { id: "me", display_name: "Лена" }, body: "мой" },
    }), "live", true);
    expect(allowPriority.notify.mock.calls.map(([p]) => p.category)).toEqual(["mention", "reply"]);
    expect(allowPriority.playSound).toHaveBeenCalledTimes(2);
  });

  it("respects showInOtherChannelsWhenFocused across active channel, other channel, voice view, and unfocused", () => {
    let focused = true;
    const allowOther = fixture({
      settings: { showInOtherChannelsWhenFocused: true },
      focused: () => focused,
    });
    // Same active channel while focused -> suppressed
    allowOther.gate.observe(message(1, "peer", "text"), "live", false, "text");
    expect(allowOther.notify).not.toHaveBeenCalled();
    expect(allowOther.playSound).not.toHaveBeenCalled();

    // Other channel while focused -> allowed
    allowOther.gate.observe(message(2, "peer", "other"), "live", false, "text");
    expect(allowOther.notify).toHaveBeenCalledTimes(1);
    expect(allowOther.playSound).toHaveBeenCalledTimes(1);

    // Voice view (activeChannelId = undefined) while focused -> allowed
    allowOther.gate.observe(message(3, "peer", "text"), "live", false, undefined);
    expect(allowOther.notify).toHaveBeenCalledTimes(2);

    const blockFocused = fixture({
      settings: { showInOtherChannelsWhenFocused: false },
      focused: () => focused,
    });
    // Other channel while focused: visual popup suppressed, sound still plays
    blockFocused.gate.observe(message(4, "peer", "other"), "live", false, "text");
    expect(blockFocused.notify).not.toHaveBeenCalled();
    expect(blockFocused.playSound).toHaveBeenCalledTimes(1);

    focused = false;
    blockFocused.gate.observe(message(5, "peer", "text"), "live", false, "text");
    expect(blockFocused.notify).toHaveBeenCalledTimes(1);
    expect(blockFocused.playSound).toHaveBeenCalledTimes(2);
  });

  it("omits message body and image count in privacy mode and falls back to system mode when unavailable", () => {
    const f = fixture({
      settings: { hideMessagePreview: true, soundEnabled: false },
      customAvailable: false,
    });
    f.gate.observe(message(1, "peer", "text", {
      body: "секретный текст",
      images: [{ id: "img-1", width: 100, height: 100 }],
    }), "live");
    expect(f.playSound).not.toHaveBeenCalled();
    expect(f.notify).toHaveBeenCalledTimes(1);
    const payload = f.notify.mock.calls[0][0];
    expect(payload.private_mode).toBe(true);
    expect(payload.body).toBe("");
    expect(payload.image_count).toBeUndefined();
    expect(payload.presentation.mode).toBe("system");
  });

  it("evaluates helper formatting and policy functions cleanly", () => {
    expect(cleanNotificationText("Привет,\r\n  мир!\u0007")).toBe("Привет, мир!");
    expect(formatPrivateNotificationText("mention", "общий")).toBe("Вас упомянули в канале «общий»");
    expect(formatPrivateNotificationText("reply", "общий")).toBe("Ответ на ваше сообщение в канале «общий»");
    expect(formatPrivateNotificationText("message", "общий")).toBe("Новое сообщение в канале «общий»");
    expect(formatPublicNotificationText("", 1)).toBe("Изображение");
    expect(formatPublicNotificationText("", 3)).toBe("Изображений: 3");
    expect(formatPublicNotificationText("Фото", 2)).toBe("Фото · Изображений: 2");
    expect(evaluateNotificationPolicy({
      category: "mention",
      settings: { ...DEFAULT_NOTIFICATION_SETTINGS, globalMode: "all" },
      channelMode: "muted",
      inDnd: false,
      windowFocused: false,
      viewingChannel: false,
    })).toEqual({ showVisual: false, playSound: false });
  });
});
