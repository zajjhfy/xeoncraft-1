import type { AccountProfile, MemberSummary, Message } from "../generated/protocol";
import { splitMessageLinks } from "./message-links";

const mentionQuery = /(?<![\p{L}\p{M}\p{N}_@])@([^@\r\n]*)$/u;
const mentionToken = /(?<![\p{L}\p{M}\p{N}_@])@([a-z0-9_]{3,32})(?![\p{L}\p{M}\p{N}_])/giu;
const wordStart = /^[\p{L}\p{M}\p{N}_]+/u;

type DraftMention = { start: number; end: number; nickname: string };
export type MentionDraft = { text: string; mentions: DraftMention[] };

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

export function replaceDraft(draft: MentionDraft, start: number, end: number, replacement: string): MentionDraft {
  const delta = replacement.length - (end - start);
  return {
    text: draft.text.slice(0, start) + replacement + draft.text.slice(end),
    mentions: draft.mentions.flatMap((mention) => {
      if (mention.end <= start) return [mention];
      if (mention.start >= end) return [{ ...mention, start: mention.start + delta, end: mention.end + delta }];
      return [];
    }),
  };
}

export function updateDraft(draft: MentionDraft, text: string, cursor: number): MentionDraft {
  if (text === draft.text) return draft;
  let start = 0;
  while (start < Math.min(cursor, draft.text.length) && text[start] === draft.text[start]) start++;
  let end = draft.text.length;
  let newEnd = text.length;
  while (end > start && newEnd > Math.max(cursor, start)
    && draft.text[end - 1] === text[newEnd - 1]) {
    end--;
    newEnd--;
  }
  return replaceDraft(draft, start, end, text.slice(start, newEnd));
}

export function insertMention(
  draft: MentionDraft, range: { start: number; end: number }, member: MemberSummary & { nickname: string },
) {
  const label = `@${member.display_name}`;
  const tail = draft.text.slice(range.end);
  const separator = !tail || tail.startsWith("@") ? " " : "";
  const result = replaceDraft(draft, range.start, range.end, label + separator);
  result.mentions.push({ start: range.start, end: range.start + label.length, nickname: member.nickname });
  result.mentions.sort((a, b) => a.start - b.start);
  return { draft: result, cursor: range.start + label.length + separator.length };
}

export function draftBody(draft: MentionDraft): string {
  let body = "";
  let end = 0;
  for (const mention of draft.mentions) {
    body += draft.text.slice(end, mention.start);
    if (/[\p{L}\p{M}\p{N}_@]$/u.test(body)) body += " ";
    body += `@${mention.nickname}`;
    if (/^[\p{L}\p{M}\p{N}_@]/u.test(draft.text.slice(mention.end))) body += " ";
    end = mention.end;
  }
  return body + draft.text.slice(end);
}

export function draftMentionRanges(draft: MentionDraft, directory: ReadonlyMap<string, MemberSummary>) {
  const ranges = draft.mentions.map(({ start, end }) => ({ start, end }));
  let offset = 0;
  for (const part of splitMessageLinks(draft.text)) {
    if (typeof part === "string") {
      for (const match of part.matchAll(mentionToken)) {
        const start = offset + match.index;
        const end = start + match[0].length;
        if (directory.has(match[1].toLowerCase())
          && !draft.mentions.some((mention) => start < mention.end && mention.start < end)) {
          ranges.push({ start, end });
        }
      }
      offset += part.length;
    } else {
      offset += part.text.length;
    }
  }
  return ranges.sort((a, b) => a.start - b.start);
}

export function draftFromBody(body: string, directory: ReadonlyMap<string, MemberSummary>): MentionDraft {
  const draft: MentionDraft = { text: "", mentions: [] };
  for (const part of messageParts(body, directory)) {
    if (typeof part === "string") {
      draft.text += part;
    } else if (part.nickname) {
      const start = draft.text.length;
      draft.text += `@${part.display_name}`;
      draft.mentions.push({ start, end: draft.text.length, nickname: part.nickname });
    }
  }
  return draft;
}

export function mentionsUser(message: Message, user: Pick<AccountProfile, "nickname">): boolean {
  if (message.kind === "pin_notice") return false;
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
