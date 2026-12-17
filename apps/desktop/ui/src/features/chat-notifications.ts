import type { Channel, Message } from "../generated/protocol";
import { notifyChatMessage } from "../native/desktop";

export class ChatNotifications {
  private readonly head = new Map<string, bigint>();
  private readonly names: Map<string, string>;

  constructor(
    private readonly userId: string,
    channels: readonly Channel[],
    private readonly notify = notifyChatMessage,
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

  observe(message: Message, source: "live" | "history") {
    const channel = this.names.get(message.channel_id);
    if (channel === undefined) return;
    const seq = BigInt(message.seq);
    if (seq <= (this.head.get(message.channel_id) ?? 0n)) return;
    this.head.set(message.channel_id, seq);
    if (source === "live" && message.kind !== "pin_notice" && message.author.id !== this.userId) {
      void this.notify(channel).catch(() => undefined);
    }
  }
}
