import type { AccountProfile, MemberSummary, Message } from "../generated/protocol";

const mentionQuery = /(?<![\p{L}\p{M}\p{N}_@])@([^@\r\n]*)$/u;
const mentionToken = /(?<![\p{L}\p{M}\p{N}_@])@([a-z0-9_]{3,32})(?![\p{L}\p{M}\p{N}_])/giu;
const wordStart = /^[\p{L}\p{M}\p{N}_]+/u;

export function activeMention(value: string, cursor: number) {
  const match = mentionQuery.exec(value.slice(0, cursor));
  if (!match || /^\s/u.test(match[1])) return undefined;
  const tail = wordStart.exec(value.slice(cursor))?.[0] ?? "";
  return { start: match.index, end: cursor + tail.length, query: match[1] };
}

function normalized(text: string) {
  return text.normalize("NFKC").toLowerCase();
}

export function mentionCandidates(members: readonly MemberSummary[], query: string) {
  const needle = normalized(query);
  return members.filter((member) => member.nickname && (
    normalized(member.nickname).includes(needle) || normalized(member.display_name).includes(needle)
  ));
}

export function insertMention(value: string, range: { start: number; end: number }, nickname: string) {
  const tail = value.slice(range.end);
  const separator = !tail || tail.startsWith("@") ? " " : "";
  const before = `${value.slice(0, range.start)}@${nickname}${separator}`;
  return { value: before + tail, cursor: before.length };
}

export function mentionsUser(message: Message, user: Pick<AccountProfile, "id" | "nickname">): boolean {
  if (message.kind === "pin_notice" || message.author.id === user.id) return false;
  for (const match of message.body.matchAll(mentionToken)) {
    if (match[1].toLowerCase() === user.nickname) return true;
  }
  return false;
}

export function messageParts(body: string, directory: ReadonlyMap<string, MemberSummary>) {
  const parts: Array<string | MemberSummary> = [];
  let end = 0;
  for (const match of body.matchAll(mentionToken)) {
    const member = directory.get(match[1].toLowerCase());
    if (!member) continue;
    parts.push(body.slice(end, match.index), member);
    end = match.index + match[0].length;
  }
  parts.push(body.slice(end));
  return parts;
}
