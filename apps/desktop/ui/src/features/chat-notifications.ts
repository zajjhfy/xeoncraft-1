import type { AccountProfile, Channel, Message } from "../generated/protocol";
import { notifyChatMessage } from "../native/desktop";
import { mentionsUser } from "./mentions";

const LIVE_SEQUENCE_WINDOW = 256n;

type ChannelActivity = {
  historyHead: bigint;
  liveHead: bigint;
  liveEvents: Set<bigint>;
};

function defaultWindowFocused(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus();
}

export class ChatNotifications {
  private readonly activity = new Map<string, ChannelActivity>();
  private readonly names: Map<string, string>;

  constructor(
    private readonly self: Pick<AccountProfile, "id" | "nickname">,
    channels: readonly Channel[],
    private readonly notify = notifyChatMessage,
    private readonly playSound?: () => void,
    private readonly isWindowFocused = defaultWindowFocused,
  ) {
    this.names = new Map();
    this.syncChannels(channels);
  }

  syncChannels(channels: readonly Channel[]) {
    this.names.clear();
    for (const channel of channels) {
      if (channel.kind === "text") this.names.set(channel.id, channel.name);
    }
  }

  observe(message: Message, source: "live" | "history", mentionsOnly = false, activeChannelId?: string) {
    const channel = this.names.get(message.channel_id);
    if (channel === undefined) return;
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
    if (message.kind !== "pin_notice" && message.author.id !== this.self.id) {
      const mention = mentionsUser(message, this.self);
      if (mention || !mentionsOnly) void this.notify(channel, mention).catch(() => undefined);
      const viewingChannel = activeChannelId !== undefined && message.channel_id === activeChannelId;
      if (!mentionsOnly && (!viewingChannel || !this.isWindowFocused())) {
        this.playSound?.();
      }
    }
  }
}
