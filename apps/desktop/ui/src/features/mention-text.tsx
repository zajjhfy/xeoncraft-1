import type { MemberSummary } from "../generated/protocol";
import { messageParts } from "./mentions";
import type { OpenProfile } from "./profile-dialog";

export function MentionText({ body, directory, openProfile }: {
  body: string;
  directory: ReadonlyMap<string, MemberSummary>;
  openProfile: OpenProfile;
}) {
  return messageParts(body, directory).map((part, index) => typeof part === "string" ? part : (
    <button
      key={index} type="button" className="chat-mention" aria-label={`Открыть профиль ${part.display_name}`}
      aria-haspopup="dialog" onClick={(event) => openProfile(part.id, event.currentTarget)}
    >
      @{part.display_name}
    </button>
  ));
}
