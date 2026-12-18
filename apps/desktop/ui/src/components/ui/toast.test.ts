import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearToasts, DEFAULT_TOAST_DURATION_MS, dismissToast, showToast, TOAST_EXIT_DURATION_MS, useToastStore,
} from "./toast";

describe("toast store", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearToasts();
  });

  afterEach(() => {
    clearToasts();
    vi.useRealTimers();
  });

  it("shows a toast and auto-hides it after duration + exit animation", () => {
    showToast("Успешно сохранено");

    const open = useToastStore.getState().toasts;
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ message: "Успешно сохранено", variant: "success", closing: false });

    vi.advanceTimersByTime(DEFAULT_TOAST_DURATION_MS);
    expect(useToastStore.getState().toasts[0]?.closing).toBe(true);

    vi.advanceTimersByTime(TOAST_EXIT_DURATION_MS);
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it("supports manual dismiss and caps visible toasts", () => {
    const first = showToast("Один", { variant: "info", durationMs: 0 });
    showToast("Два", { durationMs: 0 });
    showToast("Три", { durationMs: 0 });
    showToast("Четыре", { durationMs: 0 });

    const messages = useToastStore.getState().toasts.map((item) => item.message);
    expect(messages).toEqual(["Два", "Три", "Четыре"]);

    // Dismissing already evicted id is a no-op
    dismissToast(first);
    expect(useToastStore.getState().toasts).toHaveLength(3);

    const secondId = useToastStore.getState().toasts[0].id;
    dismissToast(secondId);
    expect(useToastStore.getState().toasts[0]?.closing).toBe(true);
    vi.advanceTimersByTime(TOAST_EXIT_DURATION_MS);
    expect(useToastStore.getState().toasts.map((item) => item.message)).toEqual(["Три", "Четыре"]);
  });
});
