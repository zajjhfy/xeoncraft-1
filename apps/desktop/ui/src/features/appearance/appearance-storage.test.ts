import { describe, expect, it } from "vitest";
import { DEFAULT_APPEARANCE_CONFIG } from "./appearance-model";
import {
  APPEARANCE_PRESETS_KEY,
  APPEARANCE_STORAGE_KEY,
  LEGACY_THEME_KEY,
  loadAppearanceConfig,
  loadUserPresets,
  saveAppearanceConfig,
  saveUserPresets,
  type StorageLike,
} from "./appearance-storage";

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
  };
}

describe("appearance-storage", () => {
  it("migrates legacy xeoncraft.theme=contrast into xeoncraft.appearance", () => {
    const storage = createMemoryStorage({ [LEGACY_THEME_KEY]: "contrast" });
    const loaded = loadAppearanceConfig(storage);
    expect(loaded.presetId).toBe("contrast");
    expect(storage.data.has(APPEARANCE_STORAGE_KEY)).toBe(true);
  });

  it("migrates legacy xeoncraft.theme=forest cleanly", () => {
    const storage = createMemoryStorage({ [LEGACY_THEME_KEY]: "forest" });
    const loaded = loadAppearanceConfig(storage);
    expect(loaded.presetId).toBe("forest");
  });

  it("falls back safely on corrupt JSON", () => {
    const storage = createMemoryStorage({ [APPEARANCE_STORAGE_KEY]: "{broken-json" });
    const loaded = loadAppearanceConfig(storage);
    expect(loaded).toEqual(DEFAULT_APPEARANCE_CONFIG);
  });

  it("returns false instead of throwing when QuotaExceededError occurs", () => {
    const failingStorage: StorageLike = {
      getItem: () => null,
      setItem: () => { throw new Error("QuotaExceededError"); },
    };
    expect(saveAppearanceConfig(DEFAULT_APPEARANCE_CONFIG, failingStorage)).toBe(false);
    expect(saveUserPresets([], failingStorage)).toBe(false);
  });

  it("persists and normalizes user presets", () => {
    const storage = createMemoryStorage();
    const saved = saveUserPresets([
      {
        id: "p1",
        name: "  Тест  ",
        createdAt: 1,
        updatedAt: 2,
        config: { ...DEFAULT_APPEARANCE_CONFIG, presetId: "graphite" },
      },
    ], storage);
    expect(saved).toBe(true);
    expect(storage.data.has(APPEARANCE_PRESETS_KEY)).toBe(true);
    const loaded = loadUserPresets(storage);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].name).toBe("Тест");
    expect(loaded[0].config.presetId).toBe("graphite");
  });
});
