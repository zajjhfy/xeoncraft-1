import { MAX_SEARCH_FILTERS } from "../generated/protocol";
import type { Channel, MemberSummary, MessageSearchSort } from "../generated/protocol";

type FilterKind = "author" | "channel";
export type SearchFilter = { kind: FilterKind; id: string };
export type SearchFilterToken = { kind: FilterKind; start: number; end: number; query: string };
export type ServerSearchDraft = { text: string; filters: SearchFilter[]; sort: MessageSearchSort };

export function newSearchDraft(channelId?: string): ServerSearchDraft {
  return { text: "", filters: channelId ? [{ kind: "channel", id: channelId }] : [], sort: "newest" };
}

export function activeSearchFilter(text: string, cursor: number): SearchFilterToken | undefined {
  const prefixes = [...text.matchAll(/(^|\s)(от|from|в|in):/giu)];
  let index = prefixes.length - 1;
  while (index >= 0 && prefixes[index].index + prefixes[index][0].length > cursor) index--;
  if (index < 0) return undefined;
  const match = prefixes[index];
  const end = prefixes[index + 1]?.index ?? text.length;
  if (cursor > end) return undefined;
  const prefix = match[2].toLowerCase();
  return {
    kind: prefix === "от" || prefix === "from" ? "author" : "channel",
    start: match.index + match[1].length,
    end,
    query: text.slice(match.index + match[0].length, end).trim(),
  };
}

export function addSearchFilter(filters: SearchFilter[], filter: SearchFilter) {
  const sameKind = filters.filter((item) => item.kind === filter.kind);
  return sameKind.length >= MAX_SEARCH_FILTERS || sameKind.some((item) => item.id === filter.id)
    ? filters : [...filters, filter];
}

export function removeSearchFilterOnBackspace(filters: SearchFilter[], start: number | null, end: number | null) {
  return start === 0 && end === 0 && filters.length ? filters.slice(0, -1) : filters;
}

export function searchFilterCandidates(
  token: SearchFilterToken, channels: readonly Channel[], members: ReadonlyMap<string, MemberSummary> | undefined,
  filters: SearchFilter[],
): SearchFilter[] {
  const selected = new Set(filters.filter((filter) => filter.kind === token.kind).map((filter) => filter.id));
  if (selected.size >= MAX_SEARCH_FILTERS) return [];
  const needle = token.query.toLowerCase();
  const matches = token.kind === "channel"
    ? channels.filter((channel) => channel.kind === "text"
      && channel.name.toLowerCase().includes(needle.replace(/^#/, "")))
    : [...(members?.values() ?? [])].filter((member) => member.display_name.toLowerCase().includes(needle)
      || (member.nickname ?? "").toLowerCase().includes(needle.replace(/^@/, "")));
  return matches.filter(({ id }) => !selected.has(id)).slice(0, 20).map(({ id }) => ({ kind: token.kind, id }));
}

export function searchSort(sort: MessageSearchSort, query: string): MessageSearchSort {
  return sort === "relevant" && !query.trim() ? "newest" : sort;
}

export function searchKeyAction(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey" | "isComposing" | "defaultPrevented">,
  state: { modal: boolean; open: boolean; suggestions: boolean; textChannelId?: string },
) {
  if (event.defaultPrevented || event.isComposing || state.modal) return undefined;
  if (event.key.toLowerCase() === "f" && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
    return state.open ? { type: "focus" as const } : { type: "open" as const, channelId: state.textChannelId };
  }
  if (state.open && event.key === "Escape") {
    return { type: state.suggestions ? "dismiss" as const : "close" as const };
  }
}

export type SearchHighlight = { start: number; end: number };

export function searchHighlights(text: string, query: string): SearchHighlight[] {
  const terms = new Set(query.toLowerCase().split(/\s+/u).filter(Boolean));
  if (terms.has("крафт")) terms.add("craft");
  if (!terms.size) return [];
  const offsets: SearchHighlight[] = [];
  let offset = 0;
  for (const char of text) {
    const range = { start: offset, end: offset + char.length };
    for (let index = 0; index < char.toLowerCase().length; index++) offsets.push(range);
    offset = range.end;
  }
  const folded = text.toLowerCase();
  const matches: SearchHighlight[] = [];
  for (const term of terms) {
    for (let index = folded.indexOf(term); index !== -1; index = folded.indexOf(term, index + 1)) {
      matches.push({ start: offsets[index].start, end: offsets[index + term.length - 1].end });
    }
  }
  const merged: SearchHighlight[] = [];
  for (const match of matches.sort((first, second) => first.start - second.start)) {
    const last = merged.at(-1);
    if (last && match.start < last.end) last.end = Math.max(last.end, match.end);
    else merged.push(match);
  }
  return merged;
}
