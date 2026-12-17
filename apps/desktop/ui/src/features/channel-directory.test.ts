import { describe, expect, it } from "vitest";
import type { Channel } from "../generated/protocol";
import { mergeChannel, removeChannel } from "./channel-directory";

describe("channel directory", () => {
  it("merges, reorders, and removes channels without duplicates", () => {
    const initial: Channel[] = [
      { id: "b", slug: "general", name: "общий", kind: "text", position: 10 },
      { id: "c", slug: "voice", name: "Гостиная", kind: "voice", position: 20 },
    ];
    const addedText: Channel = { id: "d", slug: "text-d", name: "Новости", kind: "text", position: 30 };
    const tiedId: Channel = { id: "a", slug: "voice-a", name: "Игровая", kind: "voice", position: 20 };

    const withText = mergeChannel(initial, addedText);
    expect(withText.map(({ id }) => id)).toEqual(["b", "c", "d"]);

    const renamedAndMoved = mergeChannel(withText, { ...addedText, name: "Новости 2", position: 5 });
    expect(renamedAndMoved.map(({ id }) => id)).toEqual(["d", "b", "c"]);
    expect(renamedAndMoved[0].name).toBe("Новости 2");

    const withTie = mergeChannel(renamedAndMoved, tiedId);
    expect(withTie.map(({ id }) => id)).toEqual(["d", "b", "a", "c"]);

    const afterDelete = removeChannel(withTie, "d");
    expect(afterDelete.map(({ id }) => id)).toEqual(["b", "a", "c"]);
  });
});
