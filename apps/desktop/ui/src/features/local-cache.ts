import { isMessage } from "../api/client";
import type { Message, ServerProfile } from "../generated/protocol";

export type CachedHistory = {
  messages: Message[];
  nextBefore: string | null;
  cursor: string;
  version?: string;
};

type CacheData = { history: CachedHistory; image: Blob; avatar: Blob };
export type CacheKind = keyof CacheData;
export type CacheScope = readonly [origin: string, serverId: string, accountId: string];
type CacheKey = [...CacheScope, CacheKind, string];
type CacheMeta = { key: CacheKey; bytes: number; accessedAt: number };

const DATABASE = "xeoncraft-content-cache";
const CONTENT = "content";
const METADATA = "metadata";
const MIB = 1024 * 1024;
const limits = {
  history: { entries: 64, bytes: 32 * MIB },
  image: { entries: 512, bytes: 256 * MIB },
  avatar: { entries: 128, bytes: 32 * MIB },
};
export const MAX_CACHED_HISTORY_MESSAGES = 200;

let generation = 0;
let clearing: Promise<void> | undefined;

export function cacheScope(profile: ServerProfile, accountId: string): CacheScope {
  return [profile.origin, profile.server_id, accountId];
}

export function cacheGeneration() {
  return generation;
}

export function isCachedHistory(value: unknown, channelId: string): value is CachedHistory {
  if (!value || typeof value !== "object") return false;
  const { messages, cursor, nextBefore, version } = value as Partial<CachedHistory>;
  const isCursor = (seq: unknown): seq is string => typeof seq === "string" && /^(0|[1-9]\d{0,18})$/.test(seq);
  if (!isCursor(cursor) || (nextBefore !== null && (!isCursor(nextBefore) || nextBefore === "0"))
    || (version !== undefined && typeof version !== "string")
    || !Array.isArray(messages) || messages.length > MAX_CACHED_HISTORY_MESSAGES) return false;
  let previous = 0n;
  for (const message of messages) {
    if (!isMessage(message, channelId) || !isCursor(message.seq)) return false;
    const seq = BigInt(message.seq);
    if (seq <= previous || seq > BigInt(cursor)) return false;
    previous = seq;
  }
  return true;
}

function openCache(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(CONTENT);
      const metadata = request.result.createObjectStore(METADATA, { keyPath: "key" });
      metadata.createIndex("accessedAt", "accessedAt");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function transaction<T>(
  mode: IDBTransactionMode,
  operation: (content: IDBObjectStore, metadata: IDBObjectStore, result: (value: T) => void) => void,
): Promise<T> {
  const db = await openCache();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction([CONTENT, METADATA], mode);
      let value: T;
      tx.oncomplete = () => resolve(value);
      tx.onabort = () => reject(tx.error);
      operation(tx.objectStore(CONTENT), tx.objectStore(METADATA), (next) => { value = next; });
    });
  } finally {
    db.close();
  }
}

export async function readLocalCache<K extends CacheKind>(scope: CacheScope, kind: K, id: string) {
  const current = generation;
  if (clearing) return undefined;
  const key: CacheKey = [...scope, kind, id];
  try {
    const value = await transaction<CacheData[K] | undefined>("readwrite", (content, metadata, result) => {
      if (current !== generation || clearing) return;
      const read = content.get(key);
      read.onsuccess = () => result(read.result as CacheData[K] | undefined);
      const meta = metadata.get(key);
      meta.onsuccess = () => {
        const entry = meta.result as CacheMeta | undefined;
        if (entry) metadata.put({ ...entry, accessedAt: Date.now() });
      };
    });
    return current === generation ? value : undefined;
  } catch {
    return undefined;
  }
}

export async function writeLocalCache<K extends CacheKind>(
  scope: CacheScope, kind: K, id: string, value: CacheData[K], current = generation,
) {
  if (current !== generation || clearing) return;
  const limit = limits[kind];
  const bytes = value instanceof Blob ? value.size : new Blob([JSON.stringify(value)]).size;
  if (bytes > limit.bytes) return;
  const key: CacheKey = [...scope, kind, id];
  try {
    await transaction<void>("readwrite", (content, metadata) => {
      if (current !== generation || clearing) return;
      content.put(value, key);
      metadata.put({ key, bytes, accessedAt: Date.now() } satisfies CacheMeta);
      const oldest = metadata.index("accessedAt").getAll();
      oldest.onsuccess = () => {
        const entries = (oldest.result as CacheMeta[]).filter((entry) => entry.key[3] === kind);
        let total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
        for (let index = 0; index < entries.length; index += 1) {
          if (entries.length - index <= limit.entries && total <= limit.bytes) break;
          const entry = entries[index];
          content.delete(entry.key);
          metadata.delete(entry.key);
          total -= entry.bytes;
        }
      };
    });
  } catch {
    // Disk storage is optional. The current view can still use the network and memory.
  }
}

export function localCacheSize() {
  return transaction<Record<CacheKind, number>>("readonly", (_content, metadata, result) => {
    const read = metadata.getAll();
    read.onsuccess = () => {
      const sizes = { history: 0, image: 0, avatar: 0 };
      for (const entry of read.result as CacheMeta[]) sizes[entry.key[3]] += entry.bytes;
      result(sizes);
    };
  });
}

export function clearLocalCache() {
  if (clearing) return clearing;
  generation += 1;
  clearing = transaction<void>("readwrite", (content, metadata) => {
    content.clear();
    metadata.clear();
  }).finally(() => { clearing = undefined; });
  return clearing;
}
