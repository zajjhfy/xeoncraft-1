import { describe, expect, it } from "vitest";
import { activeMention, insertMention, mentionCandidates, messageParts } from "./mentions";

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

  it("inserts the permanent nickname without dropping the surrounding text", () => {
    const body = "Привет @Лена, доброе утро";
    const range = activeMention(body, 10)!;
    expect(insertMention(body, range, lena.nickname)).toEqual({
      value: "Привет @lena_01, доброе утро", cursor: 15,
    });
    expect(insertMention("@", { start: 0, end: 1 }, misha.nickname)).toEqual({ value: "@mihail ", cursor: 8 });
  });

  it("renders a saved mention with the current pseudonym and leaves unknown nicks and email intact", () => {
    const changed = { ...lena, display_name: "Елена" };
    const directory = new Map([[changed.nickname, changed]]);
    expect(messageParts("Привет, @LENA_01! @other example@lena_01.ru", directory)).toEqual([
      "Привет, ", changed, "! @other example@lena_01.ru",
    ]);
  });
});
