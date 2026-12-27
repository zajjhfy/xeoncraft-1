import { readAvatar, readMessageImage } from "../api/client";
import type { ServerProfile } from "../generated/protocol";
import { cacheGeneration, readLocalCache, writeLocalCache } from "./local-cache";
import { getSessionCacheScope } from "./session";

export const MAX_CACHED_IMAGES = 32;
export const MAX_CACHED_IMAGE_BYTES = 64 * 1024 * 1024;

type CachedEntry = {
  key: string;
  sessionKey: string;
  url: string;
  blob: Blob;
  bytes: number;
  readers: number;
  retired: boolean;
};

type InFlightEntry = {
  key: string;
  sessionKey: string;
  readers: number;
  controller: AbortController;
  promise: Promise<CachedEntry | undefined>;
};

export type ImageHandle = {
  url: string | undefined;
  promise: Promise<string | undefined>;
  release: () => void;
};

export type MessageImageLoader = (
  profile: ServerProfile,
  token: string,
  id: string,
  signal?: AbortSignal,
) => Promise<Blob>;

export class MessageImageCache {
  private readonly entries = new Map<string, CachedEntry>();
  private readonly inFlight = new Map<string, InFlightEntry>();
  private totalBytes = 0;
  private activeSessionKey: string | undefined;

  constructor(
    private readonly maxEntries = MAX_CACHED_IMAGES,
    private readonly maxBytes = MAX_CACHED_IMAGE_BYTES,
    private readonly load: MessageImageLoader = readMessageImage,
    private readonly createUrl: (blob: Blob) => string = (blob) => URL.createObjectURL(blob),
    private readonly revokeUrl: (url: string) => void = (url) => URL.revokeObjectURL(url),
  ) {}

  get size() {
    return this.entries.size;
  }

  get bytes() {
    return this.totalBytes;
  }

  peek(profile: ServerProfile, token: string, id: string): string | undefined {
    return this.findEntry(profile, token, id)?.url;
  }

  peekBlob(profile: ServerProfile, token: string, id: string): Blob | undefined {
    return this.findEntry(profile, token, id)?.blob;
  }

  private findEntry(profile: ServerProfile, token: string, id: string): CachedEntry | undefined {
    const sessionKey = `${profile.origin}\0${profile.server_id}\0${token}`;
    if (this.activeSessionKey !== sessionKey) return undefined;
    const entry = this.entries.get(`${sessionKey}\0${id}`);
    return entry && !entry.retired ? entry : undefined;
  }

  acquire(profile: ServerProfile, token: string, id: string): ImageHandle {
    const sessionKey = `${profile.origin}\0${profile.server_id}\0${token}`;
    if (this.activeSessionKey !== undefined && this.activeSessionKey !== sessionKey) {
      this.clearSession(this.activeSessionKey);
    }
    this.activeSessionKey = sessionKey;
    const key = `${sessionKey}\0${id}`;

    const cached = this.entries.get(key);
    if (cached && !cached.retired) {
      // Refresh LRU order.
      this.entries.delete(key);
      this.entries.set(key, cached);
      cached.readers += 1;
      let released = false;
      return {
        url: cached.url,
        promise: Promise.resolve(cached.url),
        release: () => {
          if (released) return;
          released = true;
          this.releaseEntry(cached);
        },
      };
    }

    let flight = this.inFlight.get(key);
    if (!flight) {
      const controller = new AbortController();
      const created: InFlightEntry = {
        key,
        sessionKey,
        readers: 0,
        controller,
        promise: Promise.resolve(undefined),
      };
      created.promise = this.load(profile, token, id, controller.signal).then(
        (blob) => {
          if (this.inFlight.get(key) === created) this.inFlight.delete(key);
          if (controller.signal.aborted || created.readers === 0 || this.activeSessionKey !== sessionKey) {
            return undefined;
          }
          const url = this.createUrl(blob);
          const entry: CachedEntry = {
            key,
            sessionKey,
            url,
            blob,
            bytes: Math.max(0, blob.size),
            readers: created.readers,
            retired: false,
          };
          const previous = this.entries.get(key);
          if (previous) {
            this.removeFromMap(previous);
            if (previous.readers === 0) this.revokeUrl(previous.url);
            else previous.retired = true;
          }
          this.entries.set(key, entry);
          this.totalBytes += entry.bytes;
          this.evict();
          return entry;
        },
        () => {
          if (this.inFlight.get(key) === created) this.inFlight.delete(key);
          return undefined;
        },
      );
      flight = created;
      this.inFlight.set(key, flight);
    }

    const activeFlight = flight;
    activeFlight.readers += 1;
    let released = false;
    let resolvedEntry: CachedEntry | undefined;
    let settled = false;

    const promise = activeFlight.promise.then((entry) => {
      settled = true;
      if (released) {
        return undefined;
      }
      resolvedEntry = entry;
      return entry?.url;
    });

    return {
      url: undefined,
      promise,
      release: () => {
        if (released) return;
        released = true;
        if (resolvedEntry) {
          this.releaseEntry(resolvedEntry);
          resolvedEntry = undefined;
          return;
        }
        if (!settled) {
          activeFlight.readers -= 1;
          if (activeFlight.readers <= 0) {
            activeFlight.controller.abort();
            if (this.inFlight.get(key) === activeFlight) this.inFlight.delete(key);
          }
        }
      },
    };
  }

  clear() {
    this.activeSessionKey = undefined;
    for (const flight of this.inFlight.values()) {
      flight.controller.abort();
    }
    this.inFlight.clear();
    for (const entry of [...this.entries.values()]) {
      this.retireEntry(entry);
    }
  }

  clearReusable() {
    for (const entry of this.entries.values()) {
      this.retireEntry(entry);
    }
  }

  private clearSession(sessionKey: string) {
    for (const [key, flight] of [...this.inFlight.entries()]) {
      if (flight.sessionKey === sessionKey) {
        flight.controller.abort();
        this.inFlight.delete(key);
      }
    }
    for (const entry of [...this.entries.values()]) {
      if (entry.sessionKey === sessionKey) {
        this.retireEntry(entry);
      }
    }
  }

  private retireEntry(entry: CachedEntry) {
    this.removeFromMap(entry);
    entry.retired = true;
    if (entry.readers === 0) {
      this.revokeUrl(entry.url);
    }
  }

  private releaseEntry(entry: CachedEntry) {
    if (entry.readers > 0) entry.readers -= 1;
    if (entry.readers === 0 && entry.retired) {
      this.revokeUrl(entry.url);
      return;
    }
    this.evict();
  }

  private removeFromMap(entry: CachedEntry) {
    if (this.entries.get(entry.key) === entry) {
      this.entries.delete(entry.key);
      this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
    }
  }

  private evict() {
    if (this.entries.size <= this.maxEntries && this.totalBytes <= this.maxBytes) {
      return;
    }
    for (const entry of this.entries.values()) {
      if (this.entries.size <= this.maxEntries && this.totalBytes <= this.maxBytes) {
        break;
      }
      if (entry.readers > 0) continue;
      this.removeFromMap(entry);
      entry.retired = true;
      this.revokeUrl(entry.url);
    }
  }
}

function withDiskCache(kind: "image" | "avatar", load: MessageImageLoader): MessageImageLoader {
  return async (profile, token, id, signal) => {
    const scope = getSessionCacheScope(profile, token);
    const generation = cacheGeneration();
    const cached = scope && await readLocalCache(scope, kind, id);
    signal?.throwIfAborted();
    if (cached instanceof Blob) return cached;
    const blob = await load(profile, token, id, signal);
    signal?.throwIfAborted();
    if (scope) void writeLocalCache(scope, kind, id, blob, generation);
    return blob;
  };
}

export const messageImageCache = new MessageImageCache(
  MAX_CACHED_IMAGES, MAX_CACHED_IMAGE_BYTES, withDiskCache("image", readMessageImage),
);
export const avatarImageCache = new MessageImageCache(96, 24 * 1024 * 1024, withDiskCache("avatar", readAvatar));

export function clearMessageImageCache() {
  messageImageCache.clear();
}
