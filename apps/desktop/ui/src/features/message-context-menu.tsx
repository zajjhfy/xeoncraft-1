import { Copy, Download, Pencil, Pin, PinOff, Reply, Smile, Trash2 } from "lucide-react";
import { lazy, Suspense, useLayoutEffect, useRef, useState } from "react";
import type { MouseEvent } from "react";
import { createPortal } from "react-dom";
import type { Message } from "../generated/protocol";

const EmojiPicker = lazy(() => import("./emoji-picker"));

export type MessageContextMenuState = {
  messageId: string;
  imageId?: string;
  x: number;
  y: number;
};

export function shouldOpenMessageContextMenu(event: MouseEvent<HTMLElement>): boolean {
  if (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable='true']")) {
    return false;
  }
  const selection = window.getSelection()?.toString();
  if (selection && selection.trim().length > 0) {
    return false;
  }
  return true;
}

export function MessageContextMenu({
  message,
  x,
  y,
  canReact,
  canReply,
  canCopy,
  canPin,
  canEdit,
  canDelete,
  imageActions,
  onReact,
  onReply,
  onCopy,
  onTogglePin,
  onEdit,
  onDelete,
  close,
}: {
  message: Message;
  x: number;
  y: number;
  canReact: boolean;
  canReply: boolean;
  canCopy: boolean;
  canPin: boolean;
  canEdit: boolean;
  canDelete: boolean;
  imageActions?: { copy: () => void; download: () => void };
  onReact: (emoji: string) => void;
  onReply: () => void;
  onCopy: () => void;
  onTogglePin: () => void;
  onEdit: () => void;
  onDelete: (skipConfirm: boolean) => void;
  close: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [pickingEmoji, setPickingEmoji] = useState(false);
  const isNotice = message.kind === "pin_notice";
  const pinned = Boolean(message.pinned_at);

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
  }, [close, pickingEmoji, x, y]);

  const portalRoot = document.querySelector(".server-page") ?? document.body;

  return createPortal(
    <div
      ref={panelRef}
      className={pickingEmoji ? "message-context-menu is-emoji" : "message-context-menu"}
      role={pickingEmoji ? "dialog" : "menu"}
      aria-label={isNotice ? "Действия с оповещением о закреплении" : "Действия с сообщением"}
      tabIndex={-1}
    >
      {pickingEmoji ? (
        <div className="emoji-popover message-context-emoji">
          <Suspense fallback={<p role="status">Загружаем эмодзи…</p>}>
            <EmojiPicker
              onSelect={(emoji) => {
                close();
                onReact(emoji);
              }}
            />
          </Suspense>
        </div>
      ) : isNotice ? (
        canDelete && (
          <button
            type="button"
            className="message-context-item is-danger"
            role="menuitem"
            onClick={(event) => {
              close();
              onDelete(event.shiftKey);
            }}
          >
            <Trash2 size={15} aria-hidden="true" />
            <span>Удалить оповещение о закреплении</span>
          </button>
        )
      ) : (
        <>
          <button
            type="button"
            className="message-context-item"
            role="menuitem"
            disabled={!canReact}
            onClick={() => setPickingEmoji(true)}
          >
            <Smile size={15} aria-hidden="true" />
            <span>Добавить реакцию</span>
          </button>
          <div className="message-context-divider" role="separator" />
          <button
            type="button"
            className="message-context-item"
            role="menuitem"
            disabled={!canReply}
            onClick={() => {
              close();
              onReply();
            }}
          >
            <Reply size={15} aria-hidden="true" />
            <span>Ответить на сообщение</span>
          </button>
          <button
            type="button"
            className="message-context-item"
            role="menuitem"
            disabled={!canCopy}
            onClick={() => {
              close();
              onCopy();
            }}
          >
            <Copy size={15} aria-hidden="true" />
            <span>Копировать текст</span>
          </button>
          {canPin && (
            <button
              type="button"
              className="message-context-item"
              role="menuitem"
              onClick={() => {
                close();
                onTogglePin();
              }}
            >
              {pinned ? <PinOff size={15} aria-hidden="true" /> : <Pin size={15} aria-hidden="true" />}
              <span>{pinned ? "Открепить сообщение" : "Закрепить сообщение"}</span>
            </button>
          )}
          {canEdit && (
            <button
              type="button"
              className="message-context-item"
              role="menuitem"
              onClick={() => {
                close();
                onEdit();
              }}
            >
              <Pencil size={15} aria-hidden="true" />
              <span>Редактировать сообщение</span>
            </button>
          )}
          {imageActions && (
            <>
              <div className="message-context-divider" role="separator" />
              <button type="button" className="message-context-item" role="menuitem"
                onClick={() => { close(); imageActions.copy(); }}>
                <Copy size={15} aria-hidden="true" />
                <span>Копировать изображение</span>
              </button>
              <button type="button" className="message-context-item" role="menuitem"
                onClick={() => { close(); imageActions.download(); }}>
                <Download size={15} aria-hidden="true" />
                <span>Скачать изображение</span>
              </button>
            </>
          )}
          {canDelete && (
            <>
              <div className="message-context-divider" role="separator" />
              <button
                type="button"
                className="message-context-item is-danger"
                role="menuitem"
                onClick={(event) => {
                  close();
                  onDelete(event.shiftKey);
                }}
              >
                <Trash2 size={15} aria-hidden="true" />
                <span>Удалить сообщение</span>
              </button>
            </>
          )}
        </>
      )}
    </div>,
    portalRoot,
  );
}
