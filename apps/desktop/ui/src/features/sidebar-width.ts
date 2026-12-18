export const DEFAULT_SIDEBAR_WIDTH = 384;
export const MIN_SIDEBAR_WIDTH = DEFAULT_SIDEBAR_WIDTH;
export const MAX_SIDEBAR_WIDTH = Math.round(DEFAULT_SIDEBAR_WIDTH * 1.5);
export const SIDEBAR_WIDTH_STEP = 16;

const SIDEBAR_WIDTH_KEY = "xeoncraft.sidebarWidth";

export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_SIDEBAR_WIDTH;
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(width)));
}

export function loadSidebarWidth(storage?: Pick<Storage, "getItem">): number {
  try {
    const store = storage ?? localStorage;
    const raw = store.getItem(SIDEBAR_WIDTH_KEY);
    if (raw === null) return DEFAULT_SIDEBAR_WIDTH;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampSidebarWidth(parsed) : DEFAULT_SIDEBAR_WIDTH;
  } catch {
    return DEFAULT_SIDEBAR_WIDTH;
  }
}

export function saveSidebarWidth(width: number, storage?: Pick<Storage, "setItem">): void {
  try {
    const store = storage ?? localStorage;
    store.setItem(SIDEBAR_WIDTH_KEY, String(clampSidebarWidth(width)));
  } catch {
    /* Width remains applied for the current session. */
  }
}
