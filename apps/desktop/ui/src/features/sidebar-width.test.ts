import { describe, expect, it } from "vitest";
import {
  clampSidebarWidth, DEFAULT_SIDEBAR_WIDTH, loadSidebarWidth, MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH, saveSidebarWidth,
} from "./sidebar-width";

describe("sidebar-width", () => {
  it("uses 1.5x default width and allows expanding by +50% without shrinking below default", () => {
    expect(DEFAULT_SIDEBAR_WIDTH).toBe(384);
    expect(MIN_SIDEBAR_WIDTH).toBe(384);
    expect(MAX_SIDEBAR_WIDTH).toBe(576);
  });

  it("clamps width to [MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH]", () => {
    expect(clampSidebarWidth(100)).toBe(MIN_SIDEBAR_WIDTH);
    expect(clampSidebarWidth(383.9)).toBe(MIN_SIDEBAR_WIDTH);
    expect(clampSidebarWidth(450.4)).toBe(450);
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

    saveSidebarWidth(480, storage);
    expect(loadSidebarWidth(storage)).toBe(480);

    saveSidebarWidth(200, storage);
    expect(loadSidebarWidth(storage)).toBe(MIN_SIDEBAR_WIDTH);

    saveSidebarWidth(900, storage);
    expect(loadSidebarWidth(storage)).toBe(MAX_SIDEBAR_WIDTH);
  });
});
