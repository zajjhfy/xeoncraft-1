import { describe, expect, it } from "vitest";
import {
  clampSidebarWidth, DEFAULT_SIDEBAR_WIDTH, loadMembersWidth, loadSidebarWidth,
  MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH, saveMembersWidth, saveSidebarWidth,
} from "./sidebar-width";

describe("sidebar-width", () => {
  it("uses 288px default width and allows expanding up to 432px without shrinking below default", () => {
    expect(DEFAULT_SIDEBAR_WIDTH).toBe(288);
    expect(MIN_SIDEBAR_WIDTH).toBe(288);
    expect(MAX_SIDEBAR_WIDTH).toBe(432);
  });

  it("clamps width to [MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH]", () => {
    expect(clampSidebarWidth(100)).toBe(MIN_SIDEBAR_WIDTH);
    expect(clampSidebarWidth(287.9)).toBe(MIN_SIDEBAR_WIDTH);
    expect(clampSidebarWidth(350.4)).toBe(350);
    expect(clampSidebarWidth(700)).toBe(MAX_SIDEBAR_WIDTH);
    expect(clampSidebarWidth(Number.NaN)).toBe(DEFAULT_SIDEBAR_WIDTH);
  });

  it("loads and saves clamped width via storage", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, value); },
    };

    expect(loadSidebarWidth(storage)).toBe(DEFAULT_SIDEBAR_WIDTH);

    saveSidebarWidth(360, storage);
    expect(loadSidebarWidth(storage)).toBe(360);

    saveSidebarWidth(200, storage);
    expect(loadSidebarWidth(storage)).toBe(MIN_SIDEBAR_WIDTH);

    saveSidebarWidth(900, storage);
    expect(loadSidebarWidth(storage)).toBe(MAX_SIDEBAR_WIDTH);
  });

  it("loads and saves members width independently with the same bounds", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, value); },
    };

    expect(loadMembersWidth(storage)).toBe(DEFAULT_SIDEBAR_WIDTH);

    saveSidebarWidth(340, storage);
    saveMembersWidth(400, storage);
    expect(loadSidebarWidth(storage)).toBe(340);
    expect(loadMembersWidth(storage)).toBe(400);

    saveMembersWidth(200, storage);
    expect(loadMembersWidth(storage)).toBe(MIN_SIDEBAR_WIDTH);

    saveMembersWidth(900, storage);
    expect(loadMembersWidth(storage)).toBe(MAX_SIDEBAR_WIDTH);
  });
});
