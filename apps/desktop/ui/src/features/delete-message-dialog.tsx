import { Trash2, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { Button } from "../components/ui/button";
import type { MemberSummary, Message } from "../generated/protocol";
import { useAppearanceStore } from "./appearance/appearance-store";
import { formatMessageTime } from "./appearance/time-format";
import { ServerAvatar } from "./server-avatar";

export function DeleteMessageDialog({
  message,
  author,
  isOwn,
  busy,
  error,
  onConfirm,
  close,
}: {
  message: Message;
  author: MemberSummary | Message["author"];
  isOwn: boolean;
  busy: boolean;
  error: string;
  onConfirm: () => Promise<boolean>;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const timeFormat = useAppearanceStore((state) => state.config.timeFormat);
  const isNotice = message.kind === "pin_notice";
  const title = isNotice ? "Удалить оповещение о закреплении" : "Удалить сообщение";

  useEffect(() => {
    const element = dialog.current;
    if (!element?.open) element?.showModal();
  }, []);

  async function confirm() {
    if (!busy && await onConfirm()) dialog.current?.close();
  }

  return (
    <dialog
      ref={dialog}
      className="dialog-card profile-dialog"
      aria-labelledby="delete-message-title"
      onClose={close}
      onCancel={(event) => {
        event.stopPropagation();
        if (busy) event.preventDefault();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") event.stopPropagation();
      }}
    >
      <header>
        <h1 id="delete-message-title">{title}</h1>
        <Button
          variant="ghost"
          className="profile-close"
          aria-label="Закрыть"
          disabled={busy}
          onClick={() => dialog.current?.close()}
        >
          <X size={18} aria-hidden="true" />
        </Button>
      </header>
      <p className="delete-message-note">
        {isNotice ? "Оповещение исчезнет из истории канала. Закрепление сохранится." : isOwn
          ? "Вы уверены, что хотите удалить это сообщение? Действие нельзя отменить."
          : `Вы уверены, что хотите удалить сообщение участника «${author.display_name}»? Действие нельзя отменить.`}
      </p>
      <div className="delete-message-preview">
        <ServerAvatar user={author} />
        <div className="delete-message-preview-content">
          <div className="chat-message-meta">
            <strong>{author.display_name}</strong>
            <time dateTime={message.created_at}>{formatMessageTime(message.created_at, timeFormat)}</time>
          </div>
          <p className="chat-message-text">{message.body.trim() || "Изображение"}</p>
        </div>
      </div>
      {error && <p className="error mt-4" role="alert">{error}</p>}
      <div className="mt-5 grid grid-cols-2 gap-2">
        <Button variant="ghost" disabled={busy} onClick={() => dialog.current?.close()}>
          Отмена
        </Button>
        <Button
          variant="ghost"
          className="channel-delete-button"
          disabled={busy}
          onClick={() => { void confirm(); }}
        >
          <Trash2 size={15} aria-hidden="true" />
          {busy ? "Удаляем…" : "Удалить"}
        </Button>
      </div>
    </dialog>
  );
}
