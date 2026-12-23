import { Fragment } from "react";
import type { MouseEvent } from "react";
import { showToast } from "../components/ui/toast";
import type { MemberSummary } from "../generated/protocol";
import { openChatLink } from "../native/desktop";
import { messageParts } from "./mentions";
import { splitMessageLinks } from "./message-links";
import type { OpenProfile } from "./profile-dialog";

export function MentionText({ body, directory, openProfile }: {
  body: string;
  directory: ReadonlyMap<string, MemberSummary>;
  openProfile: OpenProfile;
}) {
  return splitMessageLinks(body).map((chunk, index) => {
    if (typeof chunk !== "string") {
      const open = (event: MouseEvent<HTMLAnchorElement>) => {
        event.preventDefault();
        void openChatLink(chunk.url).catch(() => showToast("Не удалось открыть ссылку в браузере."));
      };
      return (
        <a key={index} className="chat-link" href={chunk.url} onClick={open}
          onAuxClick={(event) => { if (event.button === 1) open(event); }}>
          {chunk.text}
        </a>
      );
    }
    return (
      <Fragment key={index}>
        {messageParts(chunk, directory).map((part, partIndex) => typeof part === "string" ? part : (
          <button
            key={partIndex} type="button" className="chat-mention" aria-label={`Открыть профиль ${part.display_name}`}
            aria-haspopup="dialog" onClick={(event) => openProfile(part.id, event.currentTarget)}
          >
            @{part.display_name}
          </button>
        ))}
      </Fragment>
    );
  });
}
