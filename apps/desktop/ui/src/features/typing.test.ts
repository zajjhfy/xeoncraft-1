import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemberSummary } from "../generated/protocol";
import { formatTypingUsers, TYPING_FALLBACK_TTL_MS, TYPING_THROTTLE_MS, TypingSender, TypingTracker } from "./typing";

const members = new Map<string, MemberSummary>([
  ["u1", { id: "u1", display_name: "Алиса" }],
  ["u2", { id: "u2", display_name: "Боб" }],
  ["u3", { id: "u3", display_name: "Виктор" }],
  ["u4", { id: "u4", display_name: "Диана" }],
  ["blank", { id: "blank", display_name: "   " }],
]);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-26T12:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("formatTypingUsers", () => {
  it("handles 0, 1, 2, 3, and 4+ users and filters self and duplicates", () => {
    expect(formatTypingUsers([], members, "self")).toBeNull();
    expect(formatTypingUsers(["self"], members, "self")).toBeNull();

    expect(formatTypingUsers(["u1", "self", "u1"], members, "self")).toEqual([
      { text: "Алиса", strong: true },
      { text: " печатает…" },
    ]);

    expect(formatTypingUsers(["u1", "u2"], members, "self")).toEqual([
      { text: "Алиса", strong: true },
      { text: " и " },
      { text: "Боб", strong: true },
      { text: " печатают…" },
    ]);

    expect(formatTypingUsers(["u1", "u2", "u3"], members, "self")).toEqual([
      { text: "Алиса", strong: true },
      { text: ", " },
      { text: "Боб", strong: true },
      { text: " и " },
      { text: "Виктор", strong: true },
      { text: " печатают…" },
    ]);

    expect(formatTypingUsers(["u1", "u2", "u3", "u4"], members, "self")).toEqual([
      { text: "Несколько участников печатают…" },
    ]);
  });

  it("falls back to Участник when member is missing or blank", () => {
    expect(formatTypingUsers(["unknown"], members, "self")).toEqual([
      { text: "Участник", strong: true },
      { text: " печатает…" },
    ]);
    expect(formatTypingUsers(["blank"], members, "self")).toEqual([
      { text: "Участник", strong: true },
      { text: " печатает…" },
    ]);
  });
});

describe("TypingTracker", () => {
  it("ignores self, preserves order across TTL renewals, and expires entries", () => {
    const tracker = new TypingTracker("self");
    const listener = vi.fn();
    tracker.subscribe(listener);

    tracker.start("ch-1", "self", 6_000);
    expect(tracker.getChannelUsers("ch-1")).toEqual([]);
    expect(listener).not.toHaveBeenCalled();

    tracker.start("ch-1", "u1", 4_000);
    vi.advanceTimersByTime(1_000);
    tracker.start("ch-1", "u2", 6_000);
    const snapshotBeforeRenew = tracker.getChannelUsers("ch-1");
    expect(snapshotBeforeRenew).toEqual(["u1", "u2"]);

    // Renewing u1 extends its TTL without reordering or changing array identity.
    tracker.start("ch-1", "u1", 6_000);
    expect(tracker.getChannelUsers("ch-1")).toBe(snapshotBeforeRenew);
    expect(listener).toHaveBeenCalledTimes(2);

    // At +4s from start (+3s since u1 renewal), u1 and u2 are still active.
    vi.advanceTimersByTime(3_000);
    expect(tracker.getChannelUsers("ch-1")).toEqual(["u1", "u2"]);

    // At +7s from start (+6s since u2 started and u1 renewed), both expire.
    vi.advanceTimersByTime(3_000);
    expect(tracker.getChannelUsers("ch-1")).toEqual([]);
    tracker.dispose();
  });

  it("caps fallback TTL and supports stop, clearChannel, clearUser, and clearAll", () => {
    const tracker = new TypingTracker("self");
    tracker.start("ch-1", "u1", 60_000);
    tracker.start("ch-1", "u2", TYPING_FALLBACK_TTL_MS);
    tracker.start("ch-2", "u1", TYPING_FALLBACK_TTL_MS);
    tracker.start("ch-2", "u3", TYPING_FALLBACK_TTL_MS);

    tracker.clearUser("u1");
    expect(tracker.getChannelUsers("ch-1")).toEqual(["u2"]);
    expect(tracker.getChannelUsers("ch-2")).toEqual(["u3"]);

    tracker.stop("ch-1", "u2");
    expect(tracker.getChannelUsers("ch-1")).toEqual([]);

    tracker.clearChannel("ch-2");
    expect(tracker.getChannelUsers("ch-2")).toEqual([]);

    tracker.start("ch-1", "u4", TYPING_FALLBACK_TTL_MS);
    tracker.clearAll();
    expect(tracker.getChannelUsers("ch-1")).toEqual([]);

    tracker.start("ch-1", "u4", 99_999);
    vi.advanceTimersByTime(TYPING_FALLBACK_TTL_MS);
    expect(tracker.getChannelUsers("ch-1")).toEqual([]);
    tracker.dispose();
  });
});

describe("TypingSender", () => {
  it("throttles typing.start to 3s, does not resend when idle, and stops immediately", () => {
    const sendStart = vi.fn(() => true);
    const sendStop = vi.fn();
    const sender = new TypingSender("ch-1", sendStart, sendStop);

    sender.notifyInput(false);
    expect(sendStart).not.toHaveBeenCalled();
    expect(sendStop).not.toHaveBeenCalled();

    sender.notifyInput(true);
    expect(sendStart).toHaveBeenCalledTimes(1);
    expect(sendStart).toHaveBeenLastCalledWith("ch-1");

    vi.advanceTimersByTime(TYPING_THROTTLE_MS - 1);
    sender.notifyInput(true);
    expect(sendStart).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    sender.notifyInput(true);
    expect(sendStart).toHaveBeenCalledTimes(2);

    // Stopping input must not schedule a trailing typing.start.
    vi.advanceTimersByTime(10_000);
    expect(sendStart).toHaveBeenCalledTimes(2);

    sender.notifyInput(false);
    expect(sendStop).toHaveBeenCalledTimes(1);
    expect(sendStop).toHaveBeenLastCalledWith("ch-1");

    // Repeated stop calls are ignored.
    sender.stop();
    expect(sendStop).toHaveBeenCalledTimes(1);
  });

  it("retries after failed sendStart and clears active state on reset", () => {
    let ready = false;
    const sendStart = vi.fn(() => ready);
    const sendStop = vi.fn();
    const sender = new TypingSender("ch-1", sendStart, sendStop);

    sender.notifyInput(true);
    expect(sendStart).toHaveBeenCalledTimes(1);
    sender.stop();
    expect(sendStop).not.toHaveBeenCalled();

    ready = true;
    sender.notifyInput(true);
    expect(sendStart).toHaveBeenCalledTimes(2);

    sender.reset();
    sender.stop();
    expect(sendStop).not.toHaveBeenCalled();

    sender.notifyInput(true);
    expect(sendStart).toHaveBeenCalledTimes(3);
  });
});
