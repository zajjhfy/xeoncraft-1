import { MAX_MESSAGE_BODY_BYTES } from "../generated/protocol";
import type { Message, MessagePage, Role, SendMessageRequest } from "../generated/protocol";

export function messageBytes(body: string): number {
  return new TextEncoder().encode(body).length;
}

export function canSendMessage(body: string, bytes: number): boolean {
  return bytes <= MAX_MESSAGE_BODY_BYTES && /[^\p{White_Space}]/u.test(body);
}

export function canEditMessage(message: Message, selfId?: string): boolean {
  return selfId !== undefined && message.author.id === selfId;
}

export function canDeleteMessage(message: Message, selfId?: string, selfRole?: Role): boolean {
  return selfId !== undefined && (message.author.id === selfId || selfRole === "admin");
}

export function messageAttempt(
  body: string,
  previous: SendMessageRequest | null,
  replyToId?: string,
): SendMessageRequest {
  if (previous?.body === body && previous.reply_to_id === replyToId) return previous;
  const attempt: SendMessageRequest = { body, client_message_id: crypto.randomUUID() };
  if (replyToId !== undefined) attempt.reply_to_id = replyToId;
  return attempt;
}

function compareSeqAsc(a: Message, b: Message): number {
  return a.seq === b.seq ? 0 : BigInt(a.seq) < BigInt(b.seq) ? -1 : 1;
}

function comparePinsDesc(a: Message, b: Message): number {
  const timeA = a.pinned_at ? Date.parse(a.pinned_at) : 0;
  const timeB = b.pinned_at ? Date.parse(b.pinned_at) : 0;
  if (timeA !== timeB) return timeB - timeA;
  return compareSeqAsc(b, a);
}

function refreshReplyTarget(message: Message, updated: Message): Message {
  if (message.reply_to?.status !== "available" || message.reply_to.id !== updated.id) return message;
  if (message.reply_to.body === updated.body) return message;
  return {
    ...message,
    reply_to: { ...message.reply_to, body: updated.body },
  };
}

function markReplyDeleted(message: Message, deletedId: string): Message {
  if (!message.reply_to || message.reply_to.id !== deletedId || message.reply_to.status === "deleted") {
    return message;
  }
  return {
    ...message,
    reply_to: { status: "deleted", id: deletedId },
  };
}

export function mergeMessages(current: readonly Message[], incoming: readonly Message[]): Message[] {
  const messages = new Map(current.map((message) => [message.seq, message]));
  for (const message of incoming) messages.set(message.seq, message);
  return [...messages.values()].sort(compareSeqAsc);
}

export function applyMessageUpdate(current: readonly Message[], updated: Message): Message[] {
  let changed = false;
  const next = current.map((message) => {
    if (message.id === updated.id) {
      changed = true;
      return updated;
    }
    const refreshed = refreshReplyTarget(message, updated);
    if (refreshed !== message) changed = true;
    return refreshed;
  });
  return changed ? next : [...current];
}

export function applyMessageDeletion(current: readonly Message[], messageId: string): Message[] {
  const next: Message[] = [];
  for (const message of current) {
    if (message.id === messageId) continue;
    next.push(markReplyDeleted(message, messageId));
  }
  return next;
}

export function reconcileLatestPage(current: readonly Message[], page: MessagePage): Message[] {
  const snapshot = BigInt(page.snapshot_seq);
  const incomingById = new Map(page.messages.map((message) => [message.id, message]));
  const lowerBound = page.next_before !== null ? BigInt(page.next_before) : 0n;
  const deletedIds = new Set<string>();
  const kept: Message[] = [];

  for (const message of current) {
    const seq = BigInt(message.seq);
    if (seq >= lowerBound && seq <= snapshot) {
      if (!incomingById.has(message.id)) {
        deletedIds.add(message.id);
      }
      continue;
    }
    kept.push(message);
  }

  const merged = mergeMessages(kept, page.messages);
  return merged.map((message) => {
    if (!message.reply_to) return message;
    if (deletedIds.has(message.reply_to.id)) return markReplyDeleted(message, message.reply_to.id);
    const target = incomingById.get(message.reply_to.id);
    return target ? refreshReplyTarget(message, target) : message;
  });
}

export function applyPinUpdate(current: readonly Message[], updated: Message): Message[] {
  const filtered = current
    .filter((message) => message.id !== updated.id)
    .map((message) => refreshReplyTarget(message, updated));
  if (updated.pinned_at !== undefined) {
    filtered.push(updated);
  }
  return filtered.sort(comparePinsDesc);
}

export function applyPinDeletion(current: readonly Message[], messageId: string): Message[] {
  return current
    .filter((message) => message.id !== messageId)
    .map((message) => markReplyDeleted(message, messageId));
}
