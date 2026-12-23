import { describe, expect, it } from "vitest";
import { activeMention, draftBody, draftFromBody, draftMentionRanges, insertMention, mentionCandidates, messageParts, updateDraft } from "./mentions";

const lena = { id: "1", nickname: "lena_01", display_name: "Лена Смирнова" };
const misha = { id: "2", nickname: "mihail", display_name: "Миша" };
const members = [lena, misha];

describe("mentions", () => {
  it("finds all participants for an empty query and matches either name without case sensitivity", () => {
    expect(mentionCandidates(members, "")).toEqual(members);
    expect(mentionCandidates(members, "LENA_")).toEqual([lena]);
    expect(mentionCandidates(members, "ЛЕНА СМИ")).toEqual([lena]);
    expect(mentionCandidates(members, "несуществующий")).toEqual([]);
  });

  it("uses the current caret, accepts multiword names, and ignores email addresses", () => {
    expect(activeMention("@", 1)).toEqual({ start: 0, end: 1, query: "" });
    expect(activeMention("Привет @Лена См.", 15)).toEqual({ start: 7, end: 15, query: "Лена См" });
    expect(activeMention("email@example.test", 13)).toBeUndefined();
    expect(activeMention("@ ", 2)).toBeUndefined();
    expect(activeMention("@old\nбез упоминания", 17)).toBeUndefined();
  });

  it("shows the pseudonym in the draft and sends the permanent nickname", () => {
    const body = "Привет @Лена, доброе утро";
    const range = activeMention(body, 10)!;
    const { draft, cursor } = insertMention({ text: body, mentions: [] }, range, lena);
    expect(draft.text).toBe("Привет @Лена Смирнова, доброе утро");
    expect(cursor).toBe("Привет @Лена Смирнова".length);
    expect(draftBody(draft)).toBe("Привет @lena_01, доброе утро");
  });

  it("keeps identical pseudonyms bound to their own nicknames during edits", () => {
    const directory = new Map([[lena.nickname, lena], [misha.nickname, { ...misha, display_name: lena.display_name }]]);
    const draft = draftFromBody("@lena_01 @mihail", directory);
    expect(draft.text).toBe("@Лена Смирнова @Лена Смирнова");
    expect(draftBody(updateDraft(draft, "@Лена Смирнова", 0))).toBe("@mihail");
    expect(draftBody(updateDraft(draft, "@Лена Смирнова", "@Лена Смирнова".length))).toBe("@lena_01");
    expect(draftBody(updateDraft(draft, "Да, " + draft.text, 4))).toBe("Да, @lena_01 @mihail");
    expect(draftBody(updateDraft(draft, "@Лена @Лена Смирнова", 5))).toBe("@Лена @mihail");
  });

  it("finds selected and typed draft mentions without highlighting nicknames in URLs", () => {
    const directory = new Map(members.map((member) => [member.nickname, member]));
    const text = "@Лена, @MIHAIL https://example.test/@mihail @unknown";
    const { draft } = insertMention({ text, mentions: [] }, { start: 0, end: 5 }, lena);
    const highlighted = draftMentionRanges(draft, directory)
      .map(({ start, end }) => draft.text.slice(start, end));
    expect(highlighted).toEqual(["@Лена Смирнова", "@MIHAIL"]);
    const prefix = "Привет! ";
    const shifted = updateDraft(draft, prefix + draft.text, prefix.length);
    expect(draftMentionRanges(shifted, directory)[0].start).toBe(prefix.length);
  });

  it("renders a saved mention with the current pseudonym and leaves unknown nicks and email intact", () => {
    const changed = { ...lena, display_name: "Елена" };
    const directory = new Map([[changed.nickname, changed]]);
    expect(messageParts("Привет, @LENA_01! @other example@lena_01.ru", directory)).toEqual([
      "Привет, ", changed, "! @other example@lena_01.ru",
    ]);
  });
});
