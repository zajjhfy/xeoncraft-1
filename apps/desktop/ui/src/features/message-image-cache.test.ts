import { describe, expect, it, vi } from "vitest";
import { MessageImageCache } from "./message-image-cache";

const profileA = { origin: "https://server-a.example", server_id: "srv-a" };
const profileB = { origin: "https://server-b.example", server_id: "srv-b" };

function blobOfSize(bytes: number): Blob {
  return new Blob([new Uint8Array(bytes)], { type: "image/png" });
}

describe("MessageImageCache", () => {
  it("reuses cached object URLs across scroll-out and return without re-downloading", async () => {
    let nextId = 0;
    const loader = vi.fn(async () => blobOfSize(1024));
    const revoke = vi.fn();
    const cache = new MessageImageCache(4, 10_000, loader, () => `blob:${++nextId}`, revoke);

    const first = cache.acquire(profileA, "tok-1", "img-1");
    expect(await first.promise).toBe("blob:1");
    expect(loader).toHaveBeenCalledTimes(1);

    // Scrolling out releases the active reader but keeps the URL warm in LRU.
    first.release();
    expect(revoke).not.toHaveBeenCalled();
    expect(cache.peek(profileA, "tok-1", "img-1")).toBe("blob:1");

    const second = cache.acquire(profileA, "tok-1", "img-1");
    expect(second.url).toBe("blob:1");
    expect(await second.promise).toBe("blob:1");
    expect(loader).toHaveBeenCalledTimes(1);
    second.release();
  });

  it("deduplicates concurrent loads and aborts when all readers release early", async () => {
    let aborted = false;
    let resolveBlob: ((blob: Blob) => void) | undefined;
    const loader = vi.fn(
      (_profile: typeof profileA, _token: string, _id: string, signal?: AbortSignal) => new Promise<Blob>((resolve, reject) => {
        resolveBlob = resolve;
        signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
      }),
    );
    const cache = new MessageImageCache(4, 10_000, loader, () => "blob:1", vi.fn());

    const a = cache.acquire(profileA, "tok-1", "img-1");
    const b = cache.acquire(profileA, "tok-1", "img-1");
    expect(loader).toHaveBeenCalledTimes(1);

    a.release();
    expect(aborted).toBe(false);
    b.release();
    expect(aborted).toBe(true);
    expect(resolveBlob).toBeDefined();
    expect(await a.promise).toBeUndefined();
    expect(await b.promise).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it("enforces entry count and byte caps with LRU eviction while protecting active readers", async () => {
    let nextId = 0;
    const loader = vi.fn(async (_p: typeof profileA, _t: string, id: string) => blobOfSize(id === "big" ? 4000 : 1500));
    const revoke = vi.fn();
    // Cap: 2 items or 3500 bytes.
    const cache = new MessageImageCache(2, 3500, loader, () => `blob:${++nextId}`, revoke);

    const h1 = cache.acquire(profileA, "tok-1", "img-1");
    await h1.promise; // blob:1 (1500 B), still active
    const h2 = cache.acquire(profileA, "tok-1", "img-2");
    await h2.promise; // blob:2 (1500 B), total 3000 B
    h2.release(); // img-2 is unreferenced

    // Loading a 3rd item exceeds maxEntries (2): img-1 is active so img-2 must be evicted instead!
    const h3 = cache.acquire(profileA, "tok-1", "img-3");
    await h3.promise; // blob:3 (1500 B)
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:2");
    expect(cache.peek(profileA, "tok-1", "img-1")).toBe("blob:1");
    expect(cache.peek(profileA, "tok-1", "img-2")).toBeUndefined();

    // Release h1 (oldest) and load "big" (4000 B > 3500 B cap) while h3 stays active: img-1 evicts, h3 stays protected.
    h1.release();
    const hBig = cache.acquire(profileA, "tok-1", "big");
    await hBig.promise; // blob:4
    expect(revoke).toHaveBeenCalledWith("blob:1");
    expect(cache.peek(profileA, "tok-1", "img-3")).toBe("blob:3");

    // Releasing h3 and hBig trims back within byte budget.
    h3.release();
    expect(revoke).toHaveBeenCalledWith("blob:3");
    hBig.release();
    expect(revoke).toHaveBeenCalledWith("blob:4");
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);
  });

  it("clears and revokes previous session URLs on session change or explicit clear", async () => {
    let nextId = 0;
    const loader = vi.fn(async () => blobOfSize(512));
    const revoke = vi.fn();
    const cache = new MessageImageCache(8, 10_000, loader, () => `blob:${++nextId}`, revoke);

    const h1 = cache.acquire(profileA, "tok-1", "img-1");
    await h1.promise;
    h1.release();

    const hActive = cache.acquire(profileA, "tok-1", "img-2");
    await hActive.promise;

    // Switching token immediately revokes idle blob:1 and defers blob:2 until hActive releases.
    const hNew = cache.acquire(profileB, "tok-2", "img-1");
    await hNew.promise;
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:1");
    expect(cache.peek(profileA, "tok-1", "img-1")).toBeUndefined();

    hActive.release();
    expect(revoke).toHaveBeenCalledWith("blob:2");

    cache.clear();
    expect(cache.size).toBe(0);
    hNew.release();
    expect(revoke).toHaveBeenCalledWith("blob:3");
  });
});
