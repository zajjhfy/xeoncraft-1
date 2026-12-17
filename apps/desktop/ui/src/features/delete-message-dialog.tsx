import { Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { deleteMessage, HttpError } from "../api/client";
import { Button } from "../components/ui/button";
import type { MemberSummary, Message, ServerProfile } from "../generated/protocol";
import { ServerAvatar } from "./server-avatar";
import { useSession } from "./session";
import { useTemporaryError } from "./use-temporary-error";

const time = new Intl.DateTimeFormat("ru", { hour: "2-digit", minute: "2-digit" });

function deleteError(error: unknown): string {
  if (error instanceof HttpError) {
    if (error.code === "MESSAGE_FORBIDDEN") return "У вас нет прав для удаления этого сообщения.";
    if (error.code === "CHANNEL_NOT_FOUND") return "Канал больше недоступен.";
  }
  return "Не удалось удалить сообщение. Проверьте соединение и повторите.";
}

export function DeleteMessageDialog({
  message,
  author,
  isOwn,
  profile,
  token,
  onDeleted,
  close,
}: {
  message: Message;
  author: MemberSummary | Message["author"];
  isOwn: boolean;
  profile: ServerProfile;
  token: string;
  onDeleted: (messageId: string) => void;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const expireSession = useSession((state) => state.expireSession);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useTemporaryError();

  useEffect(() => {
    const element = dialog.current;
    if (!element?.open) element?.showModal();
  }, []);

  async function confirm() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await deleteMessage(profile, token, message.channel_id, message.id);
      onDeleted(message.id);
      dialog.current?.close();
    } catch (failure) {
      if (failure instanceof HttpError && failure.status === 401) {
        void expireSession(token);
        return;
      }
      if (failure instanceof HttpError && failure.code === "MESSAGE_NOT_FOUND") {
        onDeleted(message.id);
        dialog.current?.close();
        return;
      }
      setError(deleteError(failure));
    } finally {
      setBusy(false);
    }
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
        <h1 id="delete-message-title">Удалить сообщение</h1>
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
        {isOwn
          ? "Вы уверены, что хотите удалить это сообщение? Действие нельзя отменить."
          : `Вы уверены, что хотите удалить сообщение участника «${author.display_name}»? Действие нельзя отменить.`}
      </p>
      <div className="delete-message-preview">
        <ServerAvatar user={author} />
        <div className="delete-message-preview-content">
          <div className="chat-message-meta">
            <strong>{author.display_name}</strong>
            <time dateTime={message.created_at}>{time.format(new Date(message.created_at))}</time>
          </div>
          <p className="chat-message-text">{message.body}</p>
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
