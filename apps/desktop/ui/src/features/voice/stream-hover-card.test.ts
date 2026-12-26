import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemberSummary, ServerProfile, VoiceScreenShare } from "../../generated/protocol";
import type { ScreenShareStream } from "./call";
import { defaultStreamAudio } from "./audio";
import {
  computeStreamHoverPosition,
  HOVER_CLOSE_DELAY_MS,
  HOVER_OPEN_DELAY_MS,
  resolvePendingWatch,
  resolveStreamHoverActions,
  resolveViewerStack,
  StreamHoverCard,
  StreamHoverController,
} from "./stream-hover-card";
import { StreamPreviewCache } from "./stream-preview-cache";

const profile: ServerProfile = { origin: "https://server.example", server_id: "srv-1" };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("StreamHoverController hover intent timings", () => {
  it("opens after 250ms, cancels before 250ms, closes after 200ms, holds on card, and switches instantly", () => {
    vi.useFakeTimers();
    const changes: Array<string | null> = [];
    const controller = new StreamHoverController<string>((next) => changes.push(next));

    // Brief pass cancels opening.
    controller.enterRow("u-1");
    vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS - 1);
    expect(controller.active).toBeNull();
    controller.leaveRow();
    vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS);
    expect(controller.active).toBeNull();
    expect(changes).toEqual([]);

    // Full hover opens at 250ms.
    controller.enterRow("u-1");
    vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS);
    expect(controller.active).toBe("u-1");
    expect(changes).toEqual(["u-1"]);

    // Leaving row starts 200ms close timer, entering card cancels it.
    controller.leaveRow();
    vi.advanceTimersByTime(HOVER_CLOSE_DELAY_MS - 1);
    expect(controller.active).toBe("u-1");
    controller.enterCard();
    vi.advanceTimersByTime(500);
    expect(controller.active).toBe("u-1");

    // Moving to another LIVE participant switches immediately without 250ms delay.
    controller.enterRow("u-2");
    expect(controller.active).toBe("u-2");
    expect(changes).toEqual(["u-1", "u-2"]);

    // Leaving card closes after 200ms.
    controller.leaveCard();
    vi.advanceTimersByTime(HOVER_CLOSE_DELAY_MS - 1);
    expect(controller.active).toBe("u-2");
    vi.advanceTimersByTime(1);
    expect(controller.active).toBeNull();

    // Suppression closes immediately and blocks opening.
    controller.enterRow("u-1");
    vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS);
    expect(controller.active).toBe("u-1");
    controller.setSuppressed(true);
    expect(controller.active).toBeNull();
    controller.enterRow("u-2");
    vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS);
    expect(controller.active).toBeNull();

    // Re-enabling allows opening again, closeImmediately simulates LMB/RMB/Escape.
    controller.setSuppressed(false);
    controller.enterRow("u-2");
    vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS);
    expect(controller.active).toBe("u-2");
    controller.closeImmediately();
    expect(controller.active).toBeNull();

    controller.dispose();
  });
});

describe("resolveStreamHoverActions", () => {
  it("returns expected buttons for all 4 states", () => {
    expect(resolveStreamHoverActions({
      isInChannel: false, isOwnStream: false, isWatching: false, isNativePreview: false,
    })).toEqual({
      primary: { kind: "join-and-watch", label: "Присоединиться и смотреть" },
    });

    expect(resolveStreamHoverActions({
      isInChannel: true, isOwnStream: false, isWatching: false, isNativePreview: false,
    })).toEqual({
      primary: { kind: "watch", label: "Смотреть стрим" },
    });

    expect(resolveStreamHoverActions({
      isInChannel: true, isOwnStream: false, isWatching: true, isNativePreview: false,
    })).toEqual({
      primary: { kind: "focus", label: "Перейти к стриму" },
      secondary: { kind: "stop-watching", label: "Отключиться от просмотра" },
    });

    expect(resolveStreamHoverActions({
      isInChannel: true, isOwnStream: true, isWatching: false, isNativePreview: true,
    })).toEqual({
      primary: { kind: "show-preview", label: "Показать предпросмотр" },
      secondary: { kind: "stop-share", label: "Остановить стрим" },
    });

    expect(resolveStreamHoverActions({
      isInChannel: true, isOwnStream: true, isWatching: true, isNativePreview: true,
    })).toEqual({
      primary: { kind: "focus", label: "Перейти к стриму" },
      secondary: { kind: "stop-share", label: "Остановить стрим" },
    });
  });
});

describe("computeStreamHoverPosition", () => {
  it("places card 8px right of sidebar and clamps inside viewport", () => {
    expect(computeStreamHoverPosition(
      { left: 30, top: 120, right: 270, bottom: 148 },
      { left: 0, top: 0, right: 288, bottom: 660 },
      { width: 280, height: 260 },
      { width: 1200, height: 800 },
    )).toEqual({ left: 296, top: 120 });

    expect(computeStreamHoverPosition(
      { left: 30, top: 700, right: 270, bottom: 728 },
      { left: 0, top: 0, right: 288, bottom: 760 },
      { width: 280, height: 260 },
      { width: 1200, height: 800 },
    )).toEqual({ left: 296, top: 532 });
  });
});

describe("resolveViewerStack", () => {
  it("deduplicates, limits visible avatars to 5, and computes overflow count", () => {
    const members = new Map<string, MemberSummary>(
      ["u1", "u2", "u3", "u4", "u5", "u6", "u7"].map((id, i) => [id, { id, display_name: `User ${i + 1}`, nickname: id }]),
    );
    const stack = resolveViewerStack(["u1", "u2", "u1", "u3", "u4", "u5", "u6", "u7"], members);
    expect(stack.visible).toHaveLength(5);
    expect(stack.overflowCount).toBe(2);
    expect(stack.label).toBe("User 1, User 2, User 3, User 4, User 5, User 6, User 7");
  });
});

describe("resolvePendingWatch", () => {
  const remoteStream: ScreenShareStream = {
    id: "peer:s1",
    participantIdentity: "peer",
    userId: "u-streamer",
    isLocal: false,
    isNativePreview: false,
    viewing: false,
    hasAudio: true,
    audio: defaultStreamAudio,
  };

  it("handles switching from another channel, marks sawTarget on joining target, focuses stream, and cancels on error or leave", () => {
    const pending = { channelId: "ch-2", userId: "u-streamer", sawTarget: false };
    // Still leaving old channel before ch-2 begins joining.
    expect(resolvePendingWatch(pending, { phase: "connected", channelId: "ch-1", screenShares: [] }))
      .toEqual({ type: "wait" });
    expect(resolvePendingWatch(pending, { phase: "leaving", channelId: "ch-1", screenShares: [] }))
      .toEqual({ type: "wait" });
    // Joining target channel flips sawTarget to true.
    expect(resolvePendingWatch(pending, { phase: "joining", channelId: "ch-2", screenShares: [] }))
      .toEqual({ type: "wait", sawTarget: true });
    // Stream appears while connected -> focus immediately (even before sawTarget flip).
    expect(resolvePendingWatch(pending, { phase: "connected", channelId: "ch-2", screenShares: [remoteStream] }))
      .toEqual({ type: "focus", stream: remoteStream });
    expect(resolvePendingWatch({ ...pending, sawTarget: true }, { phase: "connected", channelId: "ch-2", screenShares: [remoteStream] }))
      .toEqual({ type: "focus", stream: remoteStream });
    // Connected without stream yet -> keep waiting for 8s timeout in server.tsx.
    expect(resolvePendingWatch({ ...pending, sawTarget: true }, { phase: "connected", channelId: "ch-2", screenShares: [] }))
      .toEqual({ type: "wait" });
    // Join failure cancels.
    expect(resolvePendingWatch(pending, { phase: "idle", channelId: "ch-2", error: "fail", screenShares: [] }))
      .toEqual({ type: "cancel" });
    // Switching away or leaving after sawTarget cancels.
    expect(resolvePendingWatch({ ...pending, sawTarget: true }, { phase: "connected", channelId: "ch-3", screenShares: [] }))
      .toEqual({ type: "cancel" });
    expect(resolvePendingWatch({ ...pending, sawTarget: true }, { phase: "leaving", channelId: "ch-2", screenShares: [] }))
      .toEqual({ type: "cancel" });
  });
});

describe("StreamPreviewCache", () => {
  it("skips fetch for version 0, caches same version, refetches on version bump, and revokes blob URLs", async () => {
    let seq = 0;
    const revoked: string[] = [];
    const load = vi.fn(async () => new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" }));
    const cache = new StreamPreviewCache(
      2,
      load,
      () => `blob:preview-${++seq}`,
      (url) => revoked.push(url),
    );

    const h0 = cache.acquire(profile, "tok", "ch-1", "u-1", 0);
    expect(load).not.toHaveBeenCalled();
    expect(h0.url).toBeUndefined();

    const h1 = cache.acquire(profile, "tok", "ch-1", "u-1", 1);
    const url1 = await h1.promise;
    expect(url1).toBe("blob:preview-1");
    expect(load).toHaveBeenCalledTimes(1);

    const h1Repeat = cache.acquire(profile, "tok", "ch-1", "u-1", 1);
    expect(h1Repeat.url).toBe("blob:preview-1");
    expect(load).toHaveBeenCalledTimes(1);

    const h2 = cache.acquire(profile, "tok", "ch-1", "u-1", 2);
    const url2 = await h2.promise;
    expect(url2).toBe("blob:preview-2");
    expect(load).toHaveBeenCalledTimes(2);
    // Old URL still held by h1/h1Repeat until released.
    expect(revoked).toEqual([]);
    h1.release();
    h1Repeat.release();
    expect(revoked).toEqual(["blob:preview-1"]);

    // Session switch clears old session previews.
    const hOther = cache.acquire(profile, "tok-2", "ch-1", "u-1", 1);
    h2.release();
    await hOther.promise;
    expect(revoked).toContain("blob:preview-2");

    hOther.release();
    cache.clear();
    expect(revoked).toContain("blob:preview-3");
  });
});

describe("StreamHoverCard markup", () => {
  const members = new Map<string, MemberSummary>([
    ["u-streamer", { id: "u-streamer", display_name: "Лена", nickname: "lena" }],
    ["v1", { id: "v1", display_name: "Аня", nickname: "anya" }],
    ["v2", { id: "v2", display_name: "Борис", nickname: "boris" }],
    ["v3", { id: "v3", display_name: "Витя", nickname: "vitya" }],
    ["v4", { id: "v4", display_name: "Галя", nickname: "galya" }],
    ["v5", { id: "v5", display_name: "Дима", nickname: "dima" }],
    ["v6", { id: "v6", display_name: "Женя", nickname: "zhenya" }],
  ]);

  function renderCard(opts: {
    screenShare?: VoiceScreenShare;
    isInChannel: boolean;
    isOwnStream: boolean;
    liveStream?: ScreenShareStream;
  }) {
    return renderToStaticMarkup(createElement(StreamHoverCard, {
      target: {
        channelId: "ch-1",
        user: { id: "u-streamer", display_name: "Лена" },
        anchor: {} as HTMLButtonElement,
        screenShare: opts.screenShare,
      },
      profile,
      token: "tok",
      members,
      isInChannel: opts.isInChannel,
      isOwnStream: opts.isOwnStream,
      liveStream: opts.liveStream,
      disabled: false,
      onEnterCard: () => {},
      onLeaveCard: () => {},
      onAction: () => {},
    }));
  }

  it("renders LIVE badge, audio icon, fallback title, quality, viewer stack with +N, and action labels", () => {
    const html = renderCard({
      screenShare: {
        has_audio: true,
        quality: "1080p · 30 fps",
        preview_version: 0,
        viewer_ids: ["v1", "v2", "v3", "v4", "v5", "v6"],
      },
      isInChannel: false,
      isOwnStream: false,
    });
    expect(html).toContain("LIVE");
    expect(html).toContain("Со звуком");
    expect(html).toContain("Экран");
    expect(html).toContain("1080p · 30 fps");
    expect(html).toContain("+1");
    expect(html).toContain("Присоединиться и смотреть");
    expect(html).toContain("Аня, Борис, Витя, Галя, Дима, Женя");
  });

  it("renders empty viewer state and all other contextual buttons", () => {
    const empty = renderCard({ isInChannel: true, isOwnStream: false });
    expect(empty).toContain("Пока никто не смотрит");
    expect(empty).toContain("Смотреть стрим");

    const watching = renderCard({
      isInChannel: true,
      isOwnStream: false,
      liveStream: {
        id: "peer:s1", participantIdentity: "peer", userId: "u-streamer",
        isLocal: false, isNativePreview: false, viewing: true, hasAudio: false, audio: defaultStreamAudio,
      },
    });
    expect(watching).toContain("Перейти к стриму");
    expect(watching).toContain("Отключиться от просмотра");

    const ownNative = renderCard({
      isInChannel: true,
      isOwnStream: true,
      liveStream: {
        id: "screen:local:s1", participantIdentity: "screen:local", userId: "u-streamer",
        isLocal: true, isNativePreview: true, viewing: false, hasAudio: false, audio: defaultStreamAudio,
      },
    });
    expect(ownNative).toContain("Показать предпросмотр");
    expect(ownNative).toContain("Остановить стрим");
  });
});
