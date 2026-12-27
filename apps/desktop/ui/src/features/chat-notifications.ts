import type {
  AccountProfile,
  Channel,
  ChatNotificationPayload,
  MemberSummary,
  Message,
  NotificationCategory,
  NotificationTheme,
} from "../generated/protocol";
import { notifyChatMessage } from "../native/desktop";
import { getCurrentNotificationTheme } from "./appearance/appearance-store";
import { mentionsUser, messageParts } from "./mentions";
import { avatarImageCache } from "./message-image-cache";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  resolveChannelNotificationMode,
  useNotificationSettingsStore,
  type ChannelNotificationMode,
  type NotificationSettings,
} from "./notification-settings";
import { useSession } from "./session";

const LIVE_SEQUENCE_WINDOW = 256n;
const MAX_AVATAR_CACHE_ENTRIES = 64;
const MAX_AVATAR_DIMENSION = 64;
const MAX_AVATAR_PNG_BYTES = 32 * 1024;
const MAX_PREVIEW_CHARS = 320;

type ChannelActivity = {
  historyHead: bigint;
  liveHead: bigint;
  liveEvents: Set<bigint>;
};

export type NotificationPolicyInput = {
  category: NotificationCategory;
  settings: NotificationSettings;
  channelMode: ChannelNotificationMode;
  inDnd: boolean;
  windowFocused: boolean;
  viewingChannel: boolean;
};

export type NotificationPolicyResult = {
  showVisual: boolean;
  playSound: boolean;
};

function defaultWindowFocused(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus();
}

export function classifyMessageNotification(
  message: Message,
  self: Pick<AccountProfile, "id" | "nickname">,
): NotificationCategory {
  if (mentionsUser(message, self)) return "mention";
  if (message.reply_to?.status === "available" && message.reply_to.author.id === self.id) {
    return "reply";
  }
  return "message";
}

export function evaluateNotificationPolicy({
  category,
  settings,
  channelMode,
  inDnd,
  windowFocused,
  viewingChannel,
}: NotificationPolicyInput): NotificationPolicyResult {
  const isPriority = category === "mention" || category === "reply";

  if (settings.globalMode === "off" || channelMode === "muted") {
    return { showVisual: false, playSound: false };
  }

  let allowedByRule = false;
  if (channelMode === "all") {
    allowedByRule = true;
  } else if (channelMode === "mentions_and_replies") {
    allowedByRule = isPriority;
  } else {
    allowedByRule = settings.globalMode === "all" || isPriority;
  }

  if (!allowedByRule) {
    return { showVisual: false, playSound: false };
  }

  if (inDnd) {
    if (settings.dndBehavior === "suppress_all") {
      return { showVisual: false, playSound: false };
    }
    if (!isPriority) {
      return { showVisual: false, playSound: false };
    }
  }

  if (windowFocused && viewingChannel) {
    return { showVisual: false, playSound: false };
  }

  return {
    showVisual: !windowFocused || settings.showInOtherChannelsWhenFocused,
    playSound: settings.soundEnabled,
  };
}

export function cleanNotificationText(raw: string, maxChars = MAX_PREVIEW_CHARS): string {
  let out = "";
  let pendingSpace = false;
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    if (isControl || /\s/u.test(ch)) {
      if (out.length > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      if (out.length + 1 >= maxChars) break;
      out += " ";
      pendingSpace = false;
    }
    if (out.length >= maxChars) break;
    out += ch;
  }
  return out;
}

export function formatNotificationPreview(
  message: Message,
  membersByNickname?: ReadonlyMap<string, MemberSummary>,
): string {
  let resolved = message.body;
  if (membersByNickname && membersByNickname.size > 0 && resolved.includes("@")) {
    resolved = messageParts(resolved, membersByNickname)
      .map((part) => (typeof part === "string" ? part : `@${part.display_name}`))
      .join("");
  }
  return cleanNotificationText(resolved, MAX_PREVIEW_CHARS);
}

export function formatPrivateNotificationText(
  category: NotificationCategory,
  channelName: string,
): string {
  const cleanChannel = cleanNotificationText(channelName, 80) || "канал";
  switch (category) {
    case "mention":
      return `Вас упомянули в канале «${cleanChannel}»`;
    case "reply":
      return `Ответ на ваше сообщение в канале «${cleanChannel}»`;
    case "message":
      return `Новое сообщение в канале «${cleanChannel}»`;
  }
}

export function formatPublicNotificationText(cleanBody: string, imageCount = 0): string {
  const imageLabel = imageCount === 1
    ? "Изображение"
    : imageCount > 1
      ? `Изображений: ${imageCount}`
      : "";
  if (cleanBody && imageLabel) return `${cleanBody} · ${imageLabel}`;
  if (cleanBody) return cleanBody;
  if (imageLabel) return imageLabel;
  return "";
}

const avatarPngCache = new Map<string, string>();

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

async function downsampleCachedAvatarPng(avatarId: string): Promise<string | undefined> {
  const cached = avatarPngCache.get(avatarId);
  if (cached !== undefined) {
    avatarPngCache.delete(avatarId);
    avatarPngCache.set(avatarId, cached);
    return cached;
  }
  const session = useSession.getState();
  const profile = session.desktop?.profile;
  const token = session.token;
  if (!profile || !token) return undefined;
  const blob = avatarImageCache.peekBlob(profile, token, avatarId);
  if (!blob) return undefined;
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") {
    return undefined;
  }
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(blob);
    const maxDim = Math.max(bitmap.width, bitmap.height, 1);
    const scale = Math.min(1, MAX_AVATAR_DIMENSION / maxDim);
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return undefined;
    ctx.drawImage(bitmap, 0, 0, width, height);
    const pngBlob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, "image/png");
    });
    if (!pngBlob || pngBlob.size === 0 || pngBlob.size > MAX_AVATAR_PNG_BYTES) {
      return undefined;
    }
    const base64 = bytesToBase64(new Uint8Array(await pngBlob.arrayBuffer()));
    if (avatarPngCache.size >= MAX_AVATAR_CACHE_ENTRIES) {
      const oldest = avatarPngCache.keys().next().value;
      if (oldest !== undefined) avatarPngCache.delete(oldest);
    }
    avatarPngCache.set(avatarId, base64);
    return base64;
  } catch {
    return undefined;
  } finally {
    bitmap?.close();
  }
}

export function clearNotificationAvatarCache(): void {
  avatarPngCache.clear();
}

export function resolveEffectiveDeliveryMode(
  settings: NotificationSettings,
  customAvailable: boolean,
): "custom" | "system" {
  return customAvailable && settings.deliveryMode === "custom" ? "custom" : "system";
}

export async function sendTestNotification(
  category: "message" | "mention",
  options?: {
    customAvailable?: boolean;
    notify?: (payload: ChatNotificationPayload) => Promise<void>;
    getSettings?: () => NotificationSettings;
    getTheme?: () => NotificationTheme;
  },
): Promise<void> {
  const settings = options?.getSettings?.() ?? useNotificationSettingsStore.getState().settings;
  const theme = options?.getTheme?.() ?? getCurrentNotificationTheme();
  const customAvailable = options?.customAvailable ?? true;
  const notify = options?.notify ?? notifyChatMessage;
  const isMention = category === "mention";
  const payload: ChatNotificationPayload = {
    channel_id: "test-notification",
    channel_name: "общий",
    author_id: isMention ? "xeoncraft-test-mention" : "xeoncraft-test-message",
    author_name: isMention ? "Анна" : "Максим",
    body: isMention
      ? "Привет! Проверь, пожалуйста, новый макет уведомлений в настройках."
      : "Тестовое сообщение для проверки расположения и стиля уведомлений.",
    category,
    private_mode: settings.hideMessagePreview,
    allow_when_focused: true,
    force: true,
    presentation: {
      mode: resolveEffectiveDeliveryMode(settings, customAvailable),
      position: settings.position,
      monitor: settings.monitor,
      duration_ms: settings.durationSeconds * 1000,
      max_visible: settings.maxVisible,
      theme,
    },
  };
  await notify(payload);
}

export type ChatNotificationsOptions = {
  notify?: (payload: ChatNotificationPayload) => Promise<void>;
  playSound?: () => void;
  isWindowFocused?: () => boolean;
  getSettings?: () => NotificationSettings;
  getChannelMode?: (channelId: string) => ChannelNotificationMode;
  getTheme?: () => NotificationTheme;
  isCustomAvailable?: () => boolean;
  resolveAvatar?: (avatarId: string) => Promise<string | undefined>;
};

export class ChatNotifications {
  private readonly activity = new Map<string, ChannelActivity>();
  private readonly names = new Map<string, string>();
  private readonly membersByNickname = new Map<string, MemberSummary>();
  private readonly notify: (payload: ChatNotificationPayload) => Promise<void>;
  private readonly playSound?: () => void;
  private readonly isWindowFocused: () => boolean;
  private readonly getSettings: () => NotificationSettings;
  private readonly getChannelMode: (channelId: string) => ChannelNotificationMode;
  private readonly getTheme: () => NotificationTheme;
  private readonly isCustomAvailable: () => boolean;
  private readonly resolveAvatar: (avatarId: string) => Promise<string | undefined>;

  private customAvailable: boolean;

  constructor(
    private readonly self: Pick<AccountProfile, "id" | "nickname">,
    channels: readonly Channel[],
    options: ChatNotificationsOptions = {},
  ) {
    this.notify = options.notify ?? notifyChatMessage;
    this.playSound = options.playSound;
    this.isWindowFocused = options.isWindowFocused ?? defaultWindowFocused;
    this.getSettings = options.getSettings ?? (() => useNotificationSettingsStore.getState().settings);
    this.getChannelMode = options.getChannelMode ?? ((channelId) => (
      resolveChannelNotificationMode(channelId, useNotificationSettingsStore.getState().channelOverrides)
    ));
    this.getTheme = options.getTheme ?? getCurrentNotificationTheme;
    this.isCustomAvailable = options.isCustomAvailable ?? (() => this.customAvailable);
    this.customAvailable = true;
    this.resolveAvatar = options.resolveAvatar ?? downsampleCachedAvatarPng;
    this.syncChannels(channels);
  }

  setCustomAvailable(available: boolean) {
    this.customAvailable = available;
  }

  syncChannels(channels: readonly Channel[]) {
    this.names.clear();
    for (const channel of channels) {
      if (channel.kind === "text") this.names.set(channel.id, channel.name);
    }
  }

  syncMembers(members?: ReadonlyMap<string, MemberSummary>) {
    this.membersByNickname.clear();
    if (!members) return;
    for (const member of members.values()) {
      if (member.nickname) {
        this.membersByNickname.set(member.nickname.toLowerCase(), member);
      }
    }
  }

  observe(message: Message, source: "live" | "history", inDnd = false, activeChannelId?: string) {
    const channelName = this.names.get(message.channel_id);
    if (channelName === undefined) return;
    const seq = BigInt(message.seq);
    let activity = this.activity.get(message.channel_id);
    if (!activity) {
      activity = { historyHead: 0n, liveHead: 0n, liveEvents: new Set() };
      this.activity.set(message.channel_id, activity);
    }
    if (source === "history") {
      if (seq > activity.historyHead) activity.historyHead = seq;
      return;
    }
    if (seq <= activity.historyHead || seq <= activity.liveHead - LIVE_SEQUENCE_WINDOW
      || activity.liveEvents.has(seq)) return;
    if (seq > activity.liveHead) {
      activity.liveHead = seq;
      const floor = seq - LIVE_SEQUENCE_WINDOW;
      for (const seen of activity.liveEvents) {
        if (seen <= floor) activity.liveEvents.delete(seen);
      }
    }
    activity.liveEvents.add(seq);

    if (message.kind === "pin_notice" || message.author.id === this.self.id) return;

    const settings = this.getSettings() ?? DEFAULT_NOTIFICATION_SETTINGS;
    const category = classifyMessageNotification(message, this.self);
    const channelMode = this.getChannelMode(message.channel_id);
    const windowFocused = this.isWindowFocused();
    const viewingChannel = activeChannelId !== undefined && message.channel_id === activeChannelId;

    const policy = evaluateNotificationPolicy({
      category,
      settings,
      channelMode,
      inDnd,
      windowFocused,
      viewingChannel,
    });

    if (policy.playSound) {
      this.playSound?.();
    }
    if (!policy.showVisual) return;

    const theme = this.getTheme();
    const mode = resolveEffectiveDeliveryMode(settings, this.isCustomAvailable());
    const imageCount = settings.hideMessagePreview ? undefined : (message.images?.length || undefined);
    const body = settings.hideMessagePreview ? "" : formatNotificationPreview(message, this.membersByNickname);
    const avatarId = mode === "custom" && theme.show_avatar && !settings.hideMessagePreview
      ? message.author.avatar_id
      : undefined;

    const dispatch = (avatarPng?: string) => {
      const payload: ChatNotificationPayload = {
        channel_id: message.channel_id,
        message_id: message.id,
        channel_name: channelName,
        author_id: message.author.id,
        author_name: cleanNotificationText(message.author.display_name, 64) || "Участник",
        body,
        category,
        private_mode: settings.hideMessagePreview,
        image_count: imageCount,
        avatar_png_base64: avatarPng,
        allow_when_focused: settings.showInOtherChannelsWhenFocused,
        force: false,
        presentation: {
          mode,
          position: settings.position,
          monitor: settings.monitor,
          duration_ms: settings.durationSeconds * 1000,
          max_visible: settings.maxVisible,
          theme,
        },
      };
      void this.notify(payload).catch(() => undefined);
    };

    if (avatarId) {
      void this.resolveAvatar(avatarId).then(dispatch, () => dispatch(undefined));
    } else {
      dispatch(undefined);
    }
  }
}
