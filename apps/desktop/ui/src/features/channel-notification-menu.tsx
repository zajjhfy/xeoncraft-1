import { Check, Settings } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { Channel } from "../generated/protocol";
import { CHANNEL_NOTIFICATION_OPTIONS } from "./notification-controls";
import type { ChannelNotificationMode } from "./notification-settings";

export function ChannelNotificationMenu({
  channel,
  currentMode,
  x,
  y,
  onSelectMode,
  onEditChannel,
  close,
}: {
  channel: Channel;
  currentMode: ChannelNotificationMode;
  x: number;
  y: number;
  onSelectMode: (mode: ChannelNotificationMode) => void;
  onEditChannel?: () => void;
  close: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const element = panelRef.current;
    if (!element) return;
    function position() {
      if (!element) return;
      const { offsetWidth: width, offsetHeight: height } = element;
      const left = Math.max(8, Math.min(x, window.innerWidth - width - 8));
      const top = Math.max(8, Math.min(y, window.innerHeight - height - 8));
      element.style.left = `${left}px`;
      element.style.top = `${top}px`;
    }
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !element?.contains(event.target)) {
        close();
      }
    }
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing) return;
      event.stopPropagation();
      close();
    }
    function onScroll(event: Event) {
      if (event.target instanceof Node && element?.contains(event.target)) return;
      close();
    }
    position();
    element.focus();
    const observer = new ResizeObserver(position);
    observer.observe(element);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", onScroll, true);
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", onKey, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [close, x, y]);

  const portalRoot = document.querySelector(".server-page") ?? document.body;

  return createPortal(
    <div
      ref={panelRef}
      className="message-context-menu"
      role="menu"
      aria-label={`Уведомления канала ${channel.name}`}
      tabIndex={-1}
    >
      <p className="channel-context-heading">Уведомления · #{channel.name}</p>
      {CHANNEL_NOTIFICATION_OPTIONS.map((option) => {
        const active = option.id === currentMode;
        return (
          <button
            key={option.id}
            type="button"
            className="message-context-item"
            role="menuitemradio"
            aria-checked={active}
            onClick={() => {
              onSelectMode(option.id);
              close();
            }}
          >
            <span className="channel-context-check" aria-hidden="true">
              {active && <Check size={14} />}
            </span>
            <span>{option.label}</span>
          </button>
        );
      })}
      {onEditChannel && (
        <>
          <div className="message-context-divider" role="separator" />
          <button
            type="button"
            className="message-context-item"
            role="menuitem"
            onClick={() => {
              close();
              onEditChannel();
            }}
          >
            <Settings size={14} aria-hidden="true" />
            <span>Настроить канал</span>
          </button>
        </>
      )}
    </div>,
    portalRoot,
  );
}
