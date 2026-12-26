import { compareSemver, normalizeVersion, type Release } from "./changelog";

const seenKey = "xeoncraft.lastSeenVersion";
const legacyKeys = [
  "lastNotifiedVersion", "xeoncraft.appearance", "xeoncraft.sidebarWidth",
  "xeoncraft.sounds.volumes", "xeoncraft.theme",
];

function hasPreviousInstall(storage: Storage) {
  if (legacyKeys.some((key) => storage.getItem(key) !== null)) return true;
  for (let i = 0; i < storage.length; i++) {
    if (storage.key(i)?.startsWith("xeoncraft.voice.")) return true;
  }
  return false;
}

// Snapshot before startup effects (including update notifications) can create legacy keys.
export function createWhatsNewSession(getStorage = () => localStorage) {
  let seen: string | null = null;
  let previousInstall = false;
  try {
    const storage = getStorage();
    seen = storage.getItem(seenKey);
    previousInstall = seen === null && hasPreviousInstall(storage);
  } catch { /* Storage may be disabled. */ }

  function pending(current: string, releases: Release[]) {
    if (seen === null) {
      return previousInstall ? releases.filter((release) => release.version === current) : [];
    }
    const last = normalizeVersion(seen);
    if (!last || compareSemver(current, last) <= 0) return [];
    return releases
      .filter(({ version }) => compareSemver(version, last) > 0 && compareSemver(version, current) <= 0)
      .sort((a, b) => compareSemver(b.version, a.version))
      .slice(0, 5);
  }

  function acknowledge(current: string) {
    const last = seen && normalizeVersion(seen);
    if (last && compareSemver(current, last) <= 0) return;
    seen = current;
    try {
      getStorage().setItem(seenKey, current);
    } catch { /* Keep the in-memory version across reconnects. */ }
  }

  return { pending, acknowledge };
}
