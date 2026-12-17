import type { MemberSummary } from "../generated/protocol";
import { messageParts } from "./mentions";

export function MentionText({ body, directory, openProfile }: {
  body: string;
  directory: ReadonlyMap<string, MemberSummary>;
  openProfile: (id: string) => void;
}) {
  return messageParts(body, directory).map((part, index) => typeof part === "string" ? part : (
    <button
      key={index} type="button" className="chat-mention" aria-label={`Открыть профиль ${part.display_name}`}
      onClick={() => openProfile(part.id)}
    >
      @{part.display_name}
    </button>
  ));
}
