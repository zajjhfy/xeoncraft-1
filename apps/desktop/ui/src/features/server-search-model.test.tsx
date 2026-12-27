import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Channel, MemberSummary } from "../generated/protocol";
import { MentionText } from "./mention-text";
import {
  activeSearchFilter, addSearchFilter, newSearchDraft, removeSearchFilterOnBackspace, searchFilterCandidates, searchHighlights,
  searchKeyAction, searchSort,
} from "./server-search-model";
import type { SearchFilter } from "./server-search-model";

const members = new Map<string, MemberSummary>([
  ["1", { id: "1", nickname: "lena", display_name: "Лена Смирнова" }],
  ["2", { id: "2", nickname: "boris", display_name: "Борис" }],
]);
const channels: Channel[] = [
  { id: "1", name: "Общий чат", slug: "general", kind: "text", position: 0 },
  { id: "2", name: "Общий голос", slug: "voice", kind: "voice", position: 1 },
];

describe("search filters", () => {
  it.each(["от:", "ОТ:", "from:", "FROM:"])("recognizes %s and suggests active members", (prefix) => {
    for (const needle of ["ЛЕНА см", "@LeN"]) {
      const text = "привет " + prefix + needle;
      const token = activeSearchFilter(text, text.length);
      expect(token).toEqual({ kind: "author", start: 7, end: text.length, query: needle });
      expect(searchFilterCandidates(token!, channels, members, [])).toEqual([{ kind: "author", id: "1" }]);
    }
  });

  it.each(["в:", "В:", "in:", "IN:"])("recognizes %s and excludes voice channels", (prefix) => {
    const text = prefix + "#ОБЩИЙ";
    const token = activeSearchFilter(text, text.length)!;
    expect(searchFilterCandidates(token, channels, members, [])).toEqual([{ kind: "channel", id: "1" }]);
    expect(searchFilterCandidates(token, channels, members, [{ kind: "channel", id: "1" }])).toEqual([]);
    expect(activeSearchFilter("link:a:b", 8)).toBeUndefined();
  });

  it("selects the filter at the caret and keeps other parts of the input", () => {
    const text = "привет от:Лена in:#общий";
    expect(activeSearchFilter(text, 14)).toEqual({ kind: "author", start: 7, end: 14, query: "Лена" });
    expect(activeSearchFilter(text, text.length)).toMatchObject({ kind: "channel", query: "#общий" });
    expect(activeSearchFilter(text, 3)).toBeUndefined();
  });

  it("deduplicates within a type and removes only the last chip at the start of the input", () => {
    const author: SearchFilter = { kind: "author", id: "1" };
    const channel: SearchFilter = { kind: "channel", id: "1" };
    const filters = addSearchFilter(addSearchFilter([], author), channel);
    expect(addSearchFilter(filters, { ...author })).toBe(filters);
    expect(removeSearchFilterOnBackspace(filters, 0, 0)).toEqual([author]);
    expect(removeSearchFilterOnBackspace(filters, 0, 1)).toBe(filters);
    expect(removeSearchFilterOnBackspace(filters, 1, 1)).toBe(filters);
    expect(searchSort("relevant", " ")).toBe("newest");
    expect(searchSort("oldest", "")).toBe("oldest");
  });
});

describe("search highlighting", () => {
  it("keeps Unicode offsets and renders marks next to and within resolved mentions", () => {
    const body = "🙂 ПРИВЕТ @lena, ДА Xeoncraft";
    const query = "прив @lena, да крафт";
    const markup = renderToStaticMarkup(<MentionText body={body} openProfile={() => {}}
      directory={new Map([["lena", members.get("1")!]])} highlights={searchHighlights(body, query)} />);
    expect(markup).toContain("<mark>ПРИВ</mark>ЕТ");
    expect(markup).toContain("<mark>@Лена Смирнова</mark></button><mark>,</mark>");
    expect(markup).toContain("<mark>ДА</mark> Xeon<mark>craft</mark>");
    expect(searchHighlights("İФ", "ф")).toEqual([{ start: 1, end: 2 }]);
  });
});

describe("search shortcuts", () => {
  const state = { modal: false, open: false, suggestions: false, textChannelId: "channel" };
  const key = { key: "f", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, isComposing: false, defaultPrevented: false };

  it("opens scoped search in text channels and server-wide search in calls", () => {
    const text = searchKeyAction(key, state);
    expect(text).toEqual({ type: "open", channelId: "channel" });
    expect(newSearchDraft(text?.type === "open" ? text.channelId : undefined).filters)
      .toEqual([{ kind: "channel", id: "channel" }]);
    const mac = { ...key, ctrlKey: false, metaKey: true };
    const voice = searchKeyAction(mac, { ...state, textChannelId: undefined });
    expect(voice).toEqual({ type: "open", channelId: undefined });
    expect(newSearchDraft(voice?.type === "open" ? voice.channelId : undefined).filters).toEqual([]);
    expect(searchKeyAction(mac, { ...state, open: true })).toEqual({ type: "focus" });
    expect(searchKeyAction(key, { ...state, modal: true })).toBeUndefined();
    expect(searchKeyAction({ ...key, isComposing: true }, state)).toBeUndefined();
  });

  it("dismisses completion before closing search and leaves Escape alone when closed", () => {
    const escape = { ...key, ctrlKey: false, key: "Escape" };
    expect(searchKeyAction(escape, state)).toBeUndefined();
    expect(searchKeyAction(escape, { ...state, open: true, suggestions: true })).toEqual({ type: "dismiss" });
    expect(searchKeyAction(escape, { ...state, open: true })).toEqual({ type: "close" });
  });
});
