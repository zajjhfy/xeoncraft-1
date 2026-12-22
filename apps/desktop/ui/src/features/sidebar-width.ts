export const DEFAULT_SIDEBAR_WIDTH = 288;
export const MIN_SIDEBAR_WIDTH = DEFAULT_SIDEBAR_WIDTH;
export const MAX_SIDEBAR_WIDTH = 432;
export const SIDEBAR_WIDTH_STEP = 16;

const SIDEBAR_WIDTH_KEY = "xeoncraft.sidebarWidth";
const MEMBERS_WIDTH_KEY = "xeoncraft.membersWidth";

export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_SIDEBAR_WIDTH;
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(width)));
}

function loadPanelWidth(key: string, storage?: Pick<Storage, "getItem">): number {
  try {
    const store = storage ?? localStorage;
    const raw = store.getItem(key);
    if (raw === null) return DEFAULT_SIDEBAR_WIDTH;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampSidebarWidth(parsed) : DEFAULT_SIDEBAR_WIDTH;
  } catch {
    return DEFAULT_SIDEBAR_WIDTH;
  }
}

function savePanelWidth(key: string, width: number, storage?: Pick<Storage, "setItem">): void {
  try {
    const store = storage ?? localStorage;
    store.setItem(key, String(clampSidebarWidth(width)));
  } catch {
    /* Width remains applied for the current session. */
  }
}

export function loadSidebarWidth(storage?: Pick<Storage, "getItem">): number {
  return loadPanelWidth(SIDEBAR_WIDTH_KEY, storage);
}

export function saveSidebarWidth(width: number, storage?: Pick<Storage, "setItem">): void {
  savePanelWidth(SIDEBAR_WIDTH_KEY, width, storage);
}

export function loadMembersWidth(storage?: Pick<Storage, "getItem">): number {
  return loadPanelWidth(MEMBERS_WIDTH_KEY, storage);
}

export function saveMembersWidth(width: number, storage?: Pick<Storage, "setItem">): void {
  savePanelWidth(MEMBERS_WIDTH_KEY, width, storage);
}
