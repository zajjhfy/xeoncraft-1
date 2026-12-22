import { AlertCircle, Check, Info } from "lucide-react";
import { useEffect, useRef } from "react";
import { create } from "zustand";

export type ToastVariant = "success" | "info" | "error";

export interface ToastItem {
  id: number;
  message: string;
  variant: ToastVariant;
  closing: boolean;
  onClick?: () => void;
}

export interface ToastOptions {
  variant?: ToastVariant;
  durationMs?: number;
  onClick?: () => void;
}

export const DEFAULT_TOAST_DURATION_MS = 3_000;
export const TOAST_EXIT_DURATION_MS = 220;
const MAX_VISIBLE_TOASTS = 3;

interface ToastState {
  toasts: ToastItem[];
}

export const useToastStore = create<ToastState>(() => ({ toasts: [] }));

let nextToastId = 1;
const timers = new Map<number, { hide?: ReturnType<typeof setTimeout>; remove?: ReturnType<typeof setTimeout> }>();

function clearToastTimers(id: number) {
  const entry = timers.get(id);
  if (!entry) return;
  if (entry.hide !== undefined) clearTimeout(entry.hide);
  if (entry.remove !== undefined) clearTimeout(entry.remove);
  timers.delete(id);
}

export function dismissToast(id: number) {
  const existing = useToastStore.getState().toasts.find((toast) => toast.id === id);
  if (!existing || existing.closing) return;
  clearToastTimers(id);
  useToastStore.setState((state) => ({
    toasts: state.toasts.map((toast) => (toast.id === id ? { ...toast, closing: true } : toast)),
  }));
  const remove = setTimeout(() => {
    clearToastTimers(id);
    useToastStore.setState((state) => ({
      toasts: state.toasts.filter((toast) => toast.id !== id),
    }));
  }, TOAST_EXIT_DURATION_MS);
  timers.set(id, { remove });
}

export function showToast(message: string, options: ToastOptions = {}): number {
  const id = nextToastId++;
  const variant = options.variant ?? "success";
  const durationMs = options.durationMs ?? DEFAULT_TOAST_DURATION_MS;

  useToastStore.setState((state) => {
    const next = [...state.toasts, { id, message, variant, closing: false, onClick: options.onClick }];
    while (next.length > MAX_VISIBLE_TOASTS) {
      const removed = next.shift();
      if (removed) clearToastTimers(removed.id);
    }
    return { toasts: next };
  });

  if (durationMs > 0) {
    const hide = setTimeout(() => dismissToast(id), durationMs);
    timers.set(id, { hide });
  }
  return id;
}

export function clearToasts() {
  for (const id of Array.from(timers.keys())) clearToastTimers(id);
  useToastStore.setState({ toasts: [] });
}

function ToastIcon({ variant }: { variant: ToastVariant }) {
  switch (variant) {
    case "error": return <AlertCircle size={15} aria-hidden="true" />;
    case "info": return <Info size={15} aria-hidden="true" />;
    default: return <Check size={15} aria-hidden="true" />;
  }
}

export function ToastViewport() {
  const toasts = useToastStore((state) => state.toasts);
  const viewport = useRef<HTMLDivElement>(null);
  const latestId = toasts.at(-1)?.id;

  useEffect(() => {
    const element = viewport.current;
    if (!element || typeof element.showPopover !== "function") return;
    if (toasts.length > 0) {
      try {
        if (element.matches(":popover-open")) element.hidePopover();
        element.showPopover();
      } catch {
        /* Fallback to fixed positioning when top-layer popover is unavailable. */
      }
    } else if (element.matches(":popover-open")) {
      try {
        element.hidePopover();
      } catch {
        /* Ignore if already closed. */
      }
    }
  }, [latestId, toasts.length]);

  return (
    <div ref={viewport} className="toast-viewport" popover="manual" aria-live="polite" aria-atomic="false">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className="toast-item"
          data-variant={toast.variant}
          data-state={toast.closing ? "closing" : "open"}
          role={toast.variant === "error" ? "alert" : "status"}
        >
          <span className="toast-icon"><ToastIcon variant={toast.variant} /></span>
          {toast.onClick ? (
            <button type="button" className="toast-message cursor-pointer underline" onClick={() => {
              dismissToast(toast.id);
              toast.onClick?.();
            }}>{toast.message}</button>
          ) : <span className="toast-message">{toast.message}</span>}
        </div>
      ))}
    </div>
  );
}
