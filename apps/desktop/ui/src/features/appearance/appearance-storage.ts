import {
  DEFAULT_APPEARANCE_CONFIG,
  normalizeAppearanceConfig,
  normalizeUserPresets,
  type AppearanceConfig,
  type UserAppearancePreset,
} from "./appearance-model";

export const APPEARANCE_STORAGE_KEY = "xeoncraft.appearance";
export const APPEARANCE_PRESETS_KEY = "xeoncraft.appearance.presets";
export const LEGACY_THEME_KEY = "xeoncraft.theme";

export type StorageLike = Pick<Storage, "getItem" | "setItem">;

function getDefaultStorage(storage?: StorageLike): StorageLike | null {
  if (storage) return storage;
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function loadAppearanceConfig(storage?: StorageLike): AppearanceConfig {
  const store = getDefaultStorage(storage);
  if (!store) return DEFAULT_APPEARANCE_CONFIG;

  try {
    const raw = store.getItem(APPEARANCE_STORAGE_KEY);
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw);
      return normalizeAppearanceConfig(parsed);
    }
  } catch {
    /* Fall through to legacy migration / defaults. */
  }

  try {
    const legacy = store.getItem(LEGACY_THEME_KEY);
    if (legacy === "contrast" || legacy === "forest") {
      const migrated: AppearanceConfig = {
        ...DEFAULT_APPEARANCE_CONFIG,
        presetId: legacy,
      };
      try {
        store.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(migrated));
      } catch {
        /* Storage may be full or read-only; keep migrated config in memory. */
      }
      return migrated;
    }
  } catch {
    /* Ignore inaccessible legacy key. */
  }

  return DEFAULT_APPEARANCE_CONFIG;
}

export function saveAppearanceConfig(config: AppearanceConfig, storage?: StorageLike): boolean {
  const store = getDefaultStorage(storage);
  if (!store) return false;
  try {
    store.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(normalizeAppearanceConfig(config)));
    return true;
  } catch {
    return false;
  }
}

export function loadUserPresets(storage?: StorageLike): UserAppearancePreset[] {
  const store = getDefaultStorage(storage);
  if (!store) return [];
  try {
    const raw = store.getItem(APPEARANCE_PRESETS_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    return normalizeUserPresets(parsed);
  } catch {
    return [];
  }
}

export function saveUserPresets(presets: readonly UserAppearancePreset[], storage?: StorageLike): boolean {
  const store = getDefaultStorage(storage);
  if (!store) return false;
  try {
    store.setItem(APPEARANCE_PRESETS_KEY, JSON.stringify(normalizeUserPresets(presets)));
    return true;
  } catch {
    return false;
  }
}
