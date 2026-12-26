import { HttpError, readScreenSharePreview } from "../../api/client";
import type { ServerProfile } from "../../generated/protocol";

export const MAX_CACHED_PREVIEWS = 24;

type CachedPreview = {
  slotKey: string;
  sessionKey: string;
  version: number;
  url: string;
  readers: number;
  retired: boolean;
};

type InFlightPreview = {
  slotKey: string;
  sessionKey: string;
  version: number;
  readers: number;
  controller: AbortController;
  promise: Promise<CachedPreview | undefined>;
};

export type PreviewHandle = {
  url: string | undefined;
  promise: Promise<string | undefined>;
  release: () => void;
};

export type ScreenPreviewLoader = (
  profile: ServerProfile,
  token: string,
  channelId: string,
  userId: string,
  signal?: AbortSignal,
) => Promise<Blob>;

export class StreamPreviewCache {
  private readonly entries = new Map<string, CachedPreview>();
  private readonly inFlight = new Map<string, InFlightPreview>();
  private activeSessionKey: string | undefined;

  constructor(
    private readonly maxEntries = MAX_CACHED_PREVIEWS,
    private readonly load: ScreenPreviewLoader = readScreenSharePreview,
    private readonly createUrl: (blob: Blob) => string = (blob) => URL.createObjectURL(blob),
    private readonly revokeUrl: (url: string) => void = (url) => URL.revokeObjectURL(url),
  ) {}

  get size() {
    return this.entries.size;
  }

  peek(profile: ServerProfile, token: string, channelId: string, userId: string, version?: number): string | undefined {
    const sessionKey = `${profile.origin}\0${token}`;
    if (this.activeSessionKey !== sessionKey) return undefined;
    const entry = this.entries.get(`${sessionKey}\0${channelId}\0${userId}`);
    if (!entry || entry.retired) return undefined;
    if (version !== undefined && entry.version !== version) return undefined;
    return entry.url;
  }

  acquire(
    profile: ServerProfile,
    token: string,
    channelId: string,
    userId: string,
    version: number,
    onUnauthorized?: () => void,
  ): PreviewHandle {
    if (version <= 0) {
      return {
        url: undefined,
        promise: Promise.resolve(undefined),
        release: () => {},
      };
    }
    const sessionKey = `${profile.origin}\0${token}`;
    if (this.activeSessionKey !== undefined && this.activeSessionKey !== sessionKey) {
      this.clearSession(this.activeSessionKey);
    }
    this.activeSessionKey = sessionKey;
    const slotKey = `${sessionKey}\0${channelId}\0${userId}`;

    const cached = this.entries.get(slotKey);
    if (cached && !cached.retired && cached.version === version) {
      this.entries.delete(slotKey);
      this.entries.set(slotKey, cached);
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

    let flight = this.inFlight.get(slotKey);
    if (flight && flight.version !== version) {
      flight.controller.abort();
      this.inFlight.delete(slotKey);
      flight = undefined;
    }

    if (!flight) {
      const controller = new AbortController();
      const created: InFlightPreview = {
        slotKey,
        sessionKey,
        version,
        readers: 0,
        controller,
        promise: Promise.resolve(undefined),
      };
      created.promise = this.load(profile, token, channelId, userId, controller.signal).then(
        (blob) => {
          if (this.inFlight.get(slotKey) === created) this.inFlight.delete(slotKey);
          if (controller.signal.aborted || created.readers === 0 || this.activeSessionKey !== sessionKey) {
            return undefined;
          }
          const url = this.createUrl(blob);
          const entry: CachedPreview = {
            slotKey,
            sessionKey,
            version,
            url,
            readers: created.readers,
            retired: false,
          };
          const previous = this.entries.get(slotKey);
          if (previous) {
            this.removeFromMap(previous);
            previous.retired = true;
            if (previous.readers === 0) this.revokeUrl(previous.url);
          }
          this.entries.set(slotKey, entry);
          this.evict();
          return entry;
        },
        (error: unknown) => {
          if (this.inFlight.get(slotKey) === created) this.inFlight.delete(slotKey);
          if (!controller.signal.aborted && error instanceof HttpError && error.status === 401) {
            onUnauthorized?.();
          }
          return undefined;
        },
      );
      flight = created;
      this.inFlight.set(slotKey, flight);
    }

    const activeFlight = flight;
    activeFlight.readers += 1;
    let released = false;
    let resolvedEntry: CachedPreview | undefined;
    let settled = false;

    const promise = activeFlight.promise.then((entry) => {
      settled = true;
      if (released) return undefined;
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
            if (this.inFlight.get(slotKey) === activeFlight) this.inFlight.delete(slotKey);
          }
        }
      },
    };
  }

  clear() {
    this.activeSessionKey = undefined;
    for (const flight of this.inFlight.values()) flight.controller.abort();
    this.inFlight.clear();
    for (const entry of [...this.entries.values()]) this.retireEntry(entry);
  }

  private clearSession(sessionKey: string) {
    for (const [key, flight] of [...this.inFlight.entries()]) {
      if (flight.sessionKey === sessionKey) {
        flight.controller.abort();
        this.inFlight.delete(key);
      }
    }
    for (const entry of [...this.entries.values()]) {
      if (entry.sessionKey === sessionKey) this.retireEntry(entry);
    }
  }

  private retireEntry(entry: CachedPreview) {
    this.removeFromMap(entry);
    entry.retired = true;
    if (entry.readers === 0) this.revokeUrl(entry.url);
  }

  private releaseEntry(entry: CachedPreview) {
    if (entry.readers > 0) entry.readers -= 1;
    if (entry.readers === 0 && entry.retired) {
      this.revokeUrl(entry.url);
      return;
    }
    this.evict();
  }

  private removeFromMap(entry: CachedPreview) {
    if (this.entries.get(entry.slotKey) === entry) {
      this.entries.delete(entry.slotKey);
    }
  }

  private evict() {
    if (this.entries.size <= this.maxEntries) return;
    for (const entry of this.entries.values()) {
      if (this.entries.size <= this.maxEntries) break;
      if (entry.readers > 0) continue;
      this.removeFromMap(entry);
      entry.retired = true;
      this.revokeUrl(entry.url);
    }
  }
}

export const streamPreviewCache = new StreamPreviewCache();

export function clearStreamPreviewCache() {
  streamPreviewCache.clear();
}
