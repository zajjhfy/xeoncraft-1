import { Hash, Trash2, Volume2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { deleteChannel, HttpError, updateChannel } from "../api/client";
import { Button } from "../components/ui/button";
import { MAX_CHANNEL_NAME_LENGTH } from "../generated/protocol";
import type { Channel, ServerProfile, UpdateChannelRequest } from "../generated/protocol";
import { useSession } from "./session";

const MIN_POSITION = -2_147_483_648;
const MAX_POSITION = 2_147_483_647;

function parsePosition(value: string): number | undefined {
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_POSITION || parsed > MAX_POSITION) return undefined;
  return parsed;
}

function channelActionError(error: unknown, fallback: string): string {
  if (error instanceof HttpError) {
    if (error.code === "ADMIN_REQUIRED") return "Управлять каналами может только администратор.";
    if (error.code === "CHANNEL_NOT_FOUND") return "Канал уже удалён.";
    if (error.code === "INVALID_REQUEST") {
      return `Проверьте название (до ${MAX_CHANNEL_NAME_LENGTH} символов без служебных) и позицию.`;
    }
  }
  return fallback;
}

export function EditChannelDialog({ channel, profile, token, onUpdated, onDeleted, close }: {
  channel: Channel;
  profile: ServerProfile;
  token: string;
  onUpdated: (channel: Channel) => void;
  onDeleted: (channelId: string) => void;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const expireSession = useSession((state) => state.expireSession);
  const [name, setName] = useState(channel.name);
  const [positionText, setPositionText] = useState(String(channel.position));
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const element = dialog.current;
    if (!element?.open) element?.showModal();
  }, []);

  const trimmedName = name.trim();
  const parsedPosition = parsePosition(positionText);
  const nameChanged = trimmedName !== channel.name;
  const positionChanged = parsedPosition !== undefined && parsedPosition !== channel.position;
  const canSave = !busy && trimmedName.length > 0 && parsedPosition !== undefined && (nameChanged || positionChanged);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || parsedPosition === undefined) return;
    const payload: UpdateChannelRequest = {};
    if (nameChanged) payload.name = trimmedName;
    if (positionChanged) payload.position = parsedPosition;
    setBusy(true);
    setError("");
    try {
      const updated = await updateChannel(profile, token, channel.id, payload);
      onUpdated(updated);
      dialog.current?.close();
    } catch (failure) {
      if (failure instanceof HttpError && failure.status === 401) {
        void expireSession(token);
        return;
      }
      if (failure instanceof HttpError && failure.code === "CHANNEL_NOT_FOUND") {
        onDeleted(channel.id);
        dialog.current?.close();
        return;
      }
      setError(channelActionError(failure, "Не удалось обновить канал. Проверьте соединение и повторите."));
    } finally {
      setBusy(false);
    }
  }

  async function confirmRemove() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await deleteChannel(profile, token, channel.id);
      onDeleted(channel.id);
      dialog.current?.close();
    } catch (failure) {
      if (failure instanceof HttpError && failure.status === 401) {
        void expireSession(token);
        return;
      }
      if (failure instanceof HttpError && failure.code === "CHANNEL_NOT_FOUND") {
        onDeleted(channel.id);
        dialog.current?.close();
        return;
      }
      setError(channelActionError(failure, "Не удалось удалить канал. Проверьте соединение и повторите."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog} className="dialog-card profile-dialog" aria-labelledby="edit-channel-title" onClose={close}
      onCancel={(event) => {
        event.stopPropagation();
        if (busy) event.preventDefault();
      }}
      onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}
    >
      <header>
        <div className="channel-dialog-title">
          <div className="dialog-icon">
            {channel.kind === "text" ? <Hash size={18} aria-hidden="true" /> : <Volume2 size={18} aria-hidden="true" />}
          </div>
          <div>
            <h1 id="edit-channel-title">Настройка канала</h1>
            <p>{channel.kind === "text" ? "Текстовый канал" : "Голосовой канал"}</p>
          </div>
        </div>
        <Button
          variant="ghost" className="profile-close" aria-label="Закрыть" disabled={busy}
          onClick={() => dialog.current?.close()}
        ><X size={18} aria-hidden="true" /></Button>
      </header>
      <form className="space-y-4" onSubmit={submit}>
        <label className="field">
          Название канала
          <span className="channel-name-field">
            {channel.kind === "text" ? <Hash size={15} aria-hidden="true" /> : <Volume2 size={15} aria-hidden="true" />}
            <input
              autoFocus required maxLength={MAX_CHANNEL_NAME_LENGTH} disabled={busy}
              value={name} onChange={(event) => setName(event.target.value)}
              aria-describedby="edit-channel-name-hint"
            />
          </span>
          <span id="edit-channel-name-hint" className="field-hint">До {MAX_CHANNEL_NAME_LENGTH} символов.</span>
        </label>
        <label className="field">
          Позиция в списке
          <input
            type="number" step={1} required disabled={busy}
            value={positionText} onChange={(event) => setPositionText(event.target.value)}
            aria-describedby="edit-channel-pos-hint"
          />
          <span id="edit-channel-pos-hint" className="field-hint">Каналы сортируются по возрастанию позиции.</span>
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <Button className="w-full" type="submit" disabled={!canSave}>
          {busy && !confirmDelete ? "Сохраняем…" : "Сохранить"}
        </Button>
      </form>
      <div className="channel-danger-zone">
        {!confirmDelete ? (
          <Button
            variant="ghost" className="w-full channel-delete-trigger" disabled={busy}
            onClick={() => { setError(""); setConfirmDelete(true); }}
          >
            <Trash2 size={15} aria-hidden="true" />Удалить канал
          </Button>
        ) : (
          <div className="channel-delete-confirm">
            <p>
              {channel.kind === "text"
                ? `Удалить канал «${channel.name}» и всю его историю сообщений? Действие нельзя отменить.`
                : `Удалить голосовой канал «${channel.name}»? Действие нельзя отменить.`}
            </p>
            <div className="grid grid-cols-2 gap-2">
              <Button variant="ghost" disabled={busy} onClick={() => setConfirmDelete(false)}>
                Отмена
              </Button>
              <Button
                variant="ghost" className="channel-delete-button" disabled={busy}
                onClick={() => { void confirmRemove(); }}
              >
                {busy ? "Удаляем…" : "Удалить"}
              </Button>
            </div>
          </div>
        )}
      </div>
    </dialog>
  );
}
