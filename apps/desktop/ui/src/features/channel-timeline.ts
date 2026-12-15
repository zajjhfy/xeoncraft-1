import type { Message, MessagePage, MessagePageQuery } from "../generated/protocol";

const BUFFER_LIMIT = 256;

export class ChannelTimeline {
  private cursor: bigint | null = null;
  private readonly pending = new Map<string, Message>();

  constructor(private readonly capacity = BUFFER_LIMIT) {}

  get hasGap() {
    return this.pending.size > 0;
  }

  offer(message: Message): boolean {
    if (this.cursor !== null && BigInt(message.seq) <= this.cursor) return false;
    this.pending.set(message.seq, message);
    if (this.pending.size <= this.capacity) return false;
    this.pending.clear();
    return true;
  }

  drain(): Message[] {
    const messages: Message[] = [];
    if (this.cursor !== null) {
      for (let seq = this.cursor + 1n; this.pending.has(seq.toString()); seq++) {
        const key = seq.toString();
        messages.push(this.pending.get(key)!);
        this.pending.delete(key);
        this.cursor = seq;
      }
    }
    return messages;
  }

  clearPending() {
    this.pending.clear();
  }

  async reconcile(
    read: (query: MessagePageQuery) => Promise<MessagePage>,
    apply: (messages: Message[], initial?: MessagePage) => void,
    signal: AbortSignal,
  ) {
    let until: string | undefined;
    do {
      const after = this.cursor?.toString();
      const page = await read(after === undefined ? {} : { after, until });
      signal.throwIfAborted();
      const last = this.validatePage(page, until);
      this.cursor = last;
      for (const message of page.messages) this.pending.delete(message.seq);
      // The first page may start above 1. Its earlier history remains available separately.
      if (after === undefined) {
        for (const seq of this.pending.keys()) {
          if (BigInt(seq) <= last) this.pending.delete(seq);
        }
      }
      apply(page.messages, after === undefined ? page : undefined);
      until = page.next_after === null ? undefined : page.snapshot_seq;
    } while (until !== undefined);
  }

  private validatePage(page: MessagePage, until: string | undefined): bigint {
    const head = BigInt(page.snapshot_seq);
    let last = this.cursor ?? head - BigInt(page.messages.length);
    if (last < 0n
      || (this.cursor === null && head > 0n && page.messages.length === 0)
      || (until !== undefined && until !== page.snapshot_seq)) {
      throw new Error("Invalid history snapshot");
    }
    for (const message of page.messages) {
      if (BigInt(message.seq) !== ++last) throw new Error("Discontinuous history page");
    }
    if (page.next_after === null ? last !== head
      : this.cursor === null || last <= this.cursor || last >= head || page.next_after !== last.toString()) {
      throw new Error("Invalid history cursor");
    }
    return last;
  }
}
