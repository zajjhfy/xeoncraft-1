import type { Message, MessagePage, MessagePageQuery } from "../generated/protocol";
import { applyMessageChange, isOlderMessage } from "./chat-model";
import type { MessageChange } from "./chat-model";

const BUFFER_LIMIT = 256;

export class ChannelTimeline {
  private cursor: bigint | null = null;
  private readonly pending = new Map<string, Message>();
  private readonly reads = new Set<MessageChange[]>();
  private readonly recentChanges = new Map<string, MessageChange>();

  constructor(private readonly capacity = BUFFER_LIMIT) {}

  get hasGap() {
    return this.pending.size > 0;
  }

  get initialized() {
    return this.cursor !== null;
  }

  offer(message: Message): boolean {
    if (this.cursor !== null && BigInt(message.seq) <= this.cursor) return false;
    const change = this.recentChanges.get(message.id);
    const [current] = change ? applyMessageChange([message], change) : [message];
    if (current) this.pending.set(message.seq, current);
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

  change(change: MessageChange): boolean {
    const id = "deletedId" in change ? change.deletedId : change.message.id;
    const previous = this.recentChanges.get(id);
    if (previous && ("deletedId" in previous
      || ("message" in change && isOlderMessage(change.message, previous.message)))) return false;
    this.recentChanges.delete(id);
    this.recentChanges.set(id, change);
    if (this.recentChanges.size > this.capacity) {
      const oldest = this.recentChanges.keys().next();
      if (!oldest.done) this.recentChanges.delete(oldest.value);
    }
    for (const changes of this.reads) changes.push(change);
    if (this.pending.size === 0) return true;
    const updated = applyMessageChange([...this.pending.values()], change);
    this.pending.clear();
    for (const message of updated) this.pending.set(message.seq, message);
    return true;
  }

  async trackChanges<T>(operation: (changes: readonly MessageChange[]) => Promise<T>): Promise<T> {
    const changes: MessageChange[] = [];
    this.reads.add(changes);
    try {
      return await operation(changes);
    } finally {
      this.reads.delete(changes);
    }
  }

  async reconcile(
    read: (query: MessagePageQuery) => Promise<MessagePage>,
    apply: (messages: Message[], initial?: MessagePage) => void,
    signal: AbortSignal,
    rewind?: string,
  ) {
    let cursor = rewind === undefined ? this.cursor : BigInt(rewind);
    let initial: MessagePage | undefined;
    const messages: Message[] = [];
    let until: string | undefined;
    do {
      const after = cursor?.toString();
      const page = await read(after === undefined ? {} : { after, until });
      signal.throwIfAborted();
      if (after === undefined) initial = page;
      cursor = this.validatePage(page, cursor, until);
      for (const message of page.messages) messages.push(message);
      until = page.next_after === null ? undefined : page.snapshot_seq;
    } while (until !== undefined);
    if (this.cursor !== null && cursor < this.cursor) throw new Error("Invalid history snapshot");
    this.cursor = cursor;
    for (const seq of this.pending.keys()) {
      if (BigInt(seq) <= cursor) this.pending.delete(seq);
    }
    apply(messages, initial);
  }

  private validatePage(page: MessagePage, cursor: bigint | null, until: string | undefined): bigint {
    const head = BigInt(page.snapshot_seq);
    if ((cursor !== null && head < cursor)
      || (until !== undefined && until !== page.snapshot_seq)) {
      throw new Error("Invalid history snapshot");
    }
    let last = cursor ?? 0n;
    for (const message of page.messages) {
      const seq = BigInt(message.seq);
      if (seq <= last || seq > head) throw new Error("Unordered history page");
      last = seq;
    }
    if (page.next_after === null) {
      return head;
    }
    if (cursor === null || page.messages.length === 0
      || last <= cursor || last >= head || page.next_after !== last.toString()) {
      throw new Error("Invalid history cursor");
    }
    return last;
  }
}
