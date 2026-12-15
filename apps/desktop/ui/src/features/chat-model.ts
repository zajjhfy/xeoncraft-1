import { MAX_MESSAGE_BODY_BYTES } from "../generated/protocol";
import type { Message, SendMessageRequest } from "../generated/protocol";

export function messageBytes(body: string): number {
  return new TextEncoder().encode(body).length;
}

export function canSendMessage(body: string, bytes: number): boolean {
  return bytes <= MAX_MESSAGE_BODY_BYTES && /[^\p{White_Space}]/u.test(body);
}

export function messageAttempt(body: string, previous: SendMessageRequest | null): SendMessageRequest {
  return previous?.body === body ? previous : { body, client_message_id: crypto.randomUUID() };
}

export function mergeMessages(current: readonly Message[], incoming: readonly Message[]): Message[] {
  const messages = new Map(current.map((message) => [message.seq, message]));
  for (const message of incoming) messages.set(message.seq, message);
  return [...messages.values()].sort((a, b) => a.seq === b.seq ? 0 : BigInt(a.seq) < BigInt(b.seq) ? -1 : 1);
}
