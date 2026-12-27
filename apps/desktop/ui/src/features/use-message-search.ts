import { useEffect, useState } from "react";
import { HttpError, searchMessages } from "../api/client";
import type { MessageSearchPage, MessageSearchQuery, ServerProfile } from "../generated/protocol";
import { useSession } from "./session";

type SearchRun = { criteria: MessageSearchQuery; offset: number; base?: MessageSearchPage };
type SearchResponse = {
  criteria: MessageSearchQuery;
  run?: SearchRun;
  page?: MessageSearchPage;
  error?: string;
};

export function useMessageSearch(profile: ServerProfile, token: string, criteria?: MessageSearchQuery) {
  const expireSession = useSession((state) => state.expireSession);
  const [manualRun, setManualRun] = useState<SearchRun>();
  const [response, setResponse] = useState<SearchResponse>();
  const run = manualRun?.criteria === criteria ? manualRun : undefined;

  useEffect(() => {
    if (!criteria) return;
    const controller = new AbortController();
    const offset = run?.offset ?? 0;
    const timer = window.setTimeout(async () => {
      try {
        const page = await searchMessages(profile, token, { ...criteria, offset }, controller.signal);
        if (controller.signal.aborted) return;
        const previous = run?.base?.messages ?? [];
        const seen = new Set(previous.map((message) => message.id));
        setResponse({
          criteria, run,
          page: { ...page, messages: [...previous, ...page.messages.filter((message) => !seen.has(message.id))] },
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof HttpError && error.status === 401) {
          void expireSession(token);
          return;
        }
        setResponse({ criteria, run, error: "Не удалось выполнить поиск. Попробуйте ещё раз." });
      }
    }, run ? 0 : 275);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [criteria, expireSession, profile, run, token]);

  const current = response?.criteria === criteria && response?.run === run ? response : undefined;
  const page = current?.page ?? run?.base;
  const loading = !!criteria && !current;
  return {
    page, loading, error: current?.error,
    submit() {
      if (criteria) setManualRun({ criteria, offset: 0 });
    },
    loadMore() {
      if (criteria && !loading && page && page.next_offset !== null) {
        setManualRun({ criteria, offset: page.next_offset, base: page });
      }
    },
  };
}
