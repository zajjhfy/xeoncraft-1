import { MAX_MESSAGE_BODY_BYTES } from "../generated/protocol";
import type { Message, Role, SendMessageRequest } from "../generated/protocol";

export type MessageChange = { message: Message } | { deletedId: string };

export function messageBytes(body: string): number {
  return new TextEncoder().encode(body).length;
}

export function canSendMessage(body: string, bytes: number, hasImages = false): boolean {
  return bytes <= MAX_MESSAGE_BODY_BYTES && (hasImages || /[^\p{White_Space}]/u.test(body));
}

export function canEditMessage(message: Message, selfId?: string): boolean {
  return selfId !== undefined && message.author.id === selfId;
}

export function continuesMessageGroup(message: Message, previous: Message | undefined): boolean {
  if (!previous || message.kind === "pin_notice" || previous.kind === "pin_notice"
    || message.reply_to || previous.author.id !== message.author.id) return false;
  const gap = Date.parse(message.created_at) - Date.parse(previous.created_at);
  return gap >= 0 && gap < 10 * 60 * 1000;
}

export function canDeleteMessage(message: Message, selfId?: string, selfRole?: Role): boolean {
  return selfId !== undefined && (message.author.id === selfId || selfRole === "admin" || selfRole === "founder");
}

export function canUnpinMessage(message: Message, selfId?: string, selfRole?: Role): boolean {
  return selfId !== undefined && message.pinned_by !== undefined
    && (message.pinned_by.id === selfId || selfRole === "admin" || selfRole === "founder");
}

export function messageAttempt(
  body: string,
  previous: SendMessageRequest | null,
  replyToId?: string,
  images: string[] = [],
): SendMessageRequest {
  if (previous?.body === body && previous.reply_to_id === replyToId
    && (previous.images?.length ?? 0) === images.length
    && images.every((image, index) => previous.images?.[index] === image)) return previous;
  const attempt: SendMessageRequest = { body, client_message_id: crypto.randomUUID() };
  if (replyToId !== undefined) attempt.reply_to_id = replyToId;
  if (images.length > 0) attempt.images = images;
  return attempt;
}

export function isOlderMessage(message: Message, previous: Message) {
  return BigInt(message.revision ?? "0") < BigInt(previous.revision ?? "0");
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
  for (const message of incoming) {
    const previous = messages.get(message.seq);
    if (!previous || !isOlderMessage(message, previous)) messages.set(message.seq, message);
  }
  return [...messages.values()].sort(compareSeqAsc);
}

export function applyMessageChange(current: Message[], change: MessageChange): Message[] {
  if ("deletedId" in change) {
    return current
      .filter((message) => message.id !== change.deletedId)
      .map((message) => markReplyDeleted(message, change.deletedId));
  }
  const previous = current.find((message) => message.id === change.message.id);
  if (previous && isOlderMessage(change.message, previous)) return current;
  return current.map((message) => message.id === change.message.id
    ? change.message
    : refreshReplyTarget(message, change.message));
}

export function applyPinChange(current: Message[], change: MessageChange): Message[] {
  if ("deletedId" in change) return applyMessageChange(current, change);
  const updated = change.message;
  const previous = current.find((message) => message.id === updated.id);
  if (previous && isOlderMessage(updated, previous)) return current;
  const filtered = current
    .filter((message) => message.id !== updated.id)
    .map((message) => refreshReplyTarget(message, updated));
  if (updated.pinned_at !== undefined) {
    filtered.push(updated);
  }
  return filtered.sort(comparePinsDesc);
}
