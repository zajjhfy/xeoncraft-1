import type { Message, MessagePage, MessagePageQuery } from "../generated/protocol";
import { applyMessageChange, isOlderMessage } from "./chat-model";
import type { MessageChange } from "./chat-model";

const BUFFER_LIMIT = 256;
const HISTORY_CHANGED = Symbol("history changed");
const HISTORY_RESTORED = Symbol("history head moved backwards");

type HistoryRead = (query: MessagePageQuery) => Promise<MessagePage>;
type HistoryApply = (messages: Message[], initial?: MessagePage, rewind?: string) => void;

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

  get checkpoint() {
    return this.cursor?.toString();
  }

  restoreCursor(cursor: string) {
    this.cursor = BigInt(cursor);
    for (const seq of this.pending.keys()) {
      if (BigInt(seq) <= this.cursor) this.pending.delete(seq);
    }
  }

  applyRecentChanges(messages: Message[]) {
    for (const change of this.recentChanges.values()) messages = applyMessageChange(messages, change);
    return messages;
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
    read: HistoryRead,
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

  async syncHistory(
    read: HistoryRead, apply: HistoryApply, signal: AbortSignal,
    { version, verify, nextBefore }: { version?: string; verify: boolean; nextBefore: string | null },
  ): Promise<string | undefined> {
    const rewind = nextBefore === null ? "0" : (BigInt(nextBefore) - 1n).toString();
    const run = async (start?: string, expected?: string, replace = false) => {
      let firstPage = true;
      let observedVersion: string | undefined;
      let sameVersion = true;
      await this.reconcile(async (query) => {
        const page = await read(query);
        signal.throwIfAborted();
        if (this.cursor !== null && BigInt(page.snapshot_seq) < this.cursor) throw HISTORY_RESTORED;
        if (expected !== undefined && expected !== page.history_version) throw HISTORY_CHANGED;
        if (firstPage) observedVersion = page.history_version;
        else sameVersion &&= observedVersion === page.history_version;
        firstPage = false;
        return page;
      }, (messages, initial) => apply(messages, initial, replace ? "0" : start), signal, start);
      return sameVersion ? observedVersion : undefined;
    };

    try {
      if (this.initialized && verify && version === undefined) return await run(rewind);
      const discardVersion = this.initialized && version === undefined;
      try {
        const observed = await run(undefined, this.initialized ? version : undefined);
        return discardVersion ? undefined : observed;
      } catch (error) {
        if (error !== HISTORY_CHANGED) throw error;
        return await run(rewind);
      }
    } catch (error) {
      if (error !== HISTORY_RESTORED) throw error;
      this.cursor = null;
      this.recentChanges.clear();
      this.clearPending();
      return run(undefined, undefined, true);
    }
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
