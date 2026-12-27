import { Fragment } from "react";
import type { MouseEvent } from "react";
import { showToast } from "../components/ui/toast";
import type { MemberSummary } from "../generated/protocol";
import { openChatLink } from "../native/desktop";
import { messageParts } from "./mentions";
import { splitMessageLinks } from "./message-links";
import type { OpenProfile } from "./profile-dialog";
import type { SearchHighlight } from "./server-search-model";

function highlightText(text: string, offset: number, ranges: readonly SearchHighlight[]) {
  if (!ranges.length) return text;
  const parts = [];
  let cursor = 0;
  for (const range of ranges) {
    const start = Math.max(0, range.start - offset);
    const end = Math.min(text.length, range.end - offset);
    if (start >= end) continue;
    parts.push(text.slice(cursor, start), <mark key={start}>{text.slice(start, end)}</mark>);
    cursor = end;
  }
  parts.push(text.slice(cursor));
  return parts;
}

export function MentionText({ body, directory, openProfile, highlights = [] }: {
  body: string;
  directory: ReadonlyMap<string, MemberSummary>;
  openProfile: OpenProfile;
  highlights?: readonly SearchHighlight[];
}) {
  let offset = 0;
  return splitMessageLinks(body).map((chunk, index) => {
    if (typeof chunk !== "string") {
      const start = offset;
      offset += chunk.text.length;
      const open = (event: MouseEvent<HTMLAnchorElement>) => {
        event.preventDefault();
        void openChatLink(chunk.url).catch(() => showToast("Не удалось открыть ссылку в браузере."));
      };
      return (
        <a key={index} className="chat-link" href={chunk.url} onClick={open}
          onAuxClick={(event) => { if (event.button === 1) open(event); }}>
          {highlightText(chunk.text, start, highlights)}
        </a>
      );
    }
    return (
      <Fragment key={index}>
        {messageParts(chunk, directory).map((part, partIndex) => {
          const start = offset;
          if (typeof part === "string") {
            offset += part.length;
            return <Fragment key={partIndex}>{highlightText(part, start, highlights)}</Fragment>;
          }
          offset += (part.nickname?.length ?? 0) + 1;
          const name = "@" + part.display_name;
          const matched = highlights.some((range) => range.start < offset && range.end > start);
          return (
            <button
              key={partIndex} type="button" className="chat-mention" aria-label={`Открыть профиль ${part.display_name}`}
              aria-haspopup="dialog" onClick={(event) => openProfile(part.id, event.currentTarget)}
            >
              {matched ? <mark>{name}</mark> : name}
            </button>
          );
        })}
      </Fragment>
    );
  });
}
