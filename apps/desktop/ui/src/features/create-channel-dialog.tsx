import { Hash, Volume2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { createChannel, HttpError } from "../api/client";
import { Button } from "../components/ui/button";
import { MAX_CHANNEL_NAME_LENGTH } from "../generated/protocol";
import type { Channel, ChannelKind, ServerProfile } from "../generated/protocol";
import { useSession } from "./session";

function createChannelError(error: unknown): string {
  if (error instanceof HttpError) {
    if (error.code === "ADMIN_REQUIRED") return "Создавать каналы может только администратор.";
    if (error.code === "INVALID_REQUEST") {
      return `Введите название канала длиной до ${MAX_CHANNEL_NAME_LENGTH} символов без служебных символов.`;
    }
  }
  return "Не удалось создать канал. Проверьте соединение и повторите.";
}

export function CreateChannelDialog({ initialKind, profile, token, onCreated, close }: {
  initialKind: ChannelKind;
  profile: ServerProfile;
  token: string;
  onCreated: (channel: Channel) => void;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const expireSession = useSession((state) => state.expireSession);
  const [kind, setKind] = useState<ChannelKind>(initialKind);
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const element = dialog.current;
    if (!element?.open) element?.showModal();
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (saving || !trimmed) return;
    setSaving(true);
    setError("");
    try {
      const channel = await createChannel(profile, token, { name: trimmed, kind });
      onCreated(channel);
      dialog.current?.close();
    } catch (failure) {
      if (failure instanceof HttpError && failure.status === 401) {
        void expireSession(token);
        return;
      }
      setError(createChannelError(failure));
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialog} className="dialog-card profile-dialog" aria-labelledby="create-channel-title" onClose={close}
      onCancel={(event) => {
        event.stopPropagation();
        if (saving) event.preventDefault();
      }}
      onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}
    >
      <header>
        <h1 id="create-channel-title">Новый канал</h1>
        <Button
          variant="ghost" className="profile-close" aria-label="Закрыть" disabled={saving}
          onClick={() => dialog.current?.close()}
        ><X size={18} aria-hidden="true" /></Button>
      </header>
      <form className="space-y-4" onSubmit={submit}>
        <div className="settings-option-row" role="group" aria-label="Тип канала">
          <Button
            variant="ghost"
            aria-pressed={kind === "text"} disabled={saving}
            onClick={() => setKind("text")}
          ><Hash size={15} aria-hidden="true" />Текстовый</Button>
          <Button
            variant="ghost"
            aria-pressed={kind === "voice"} disabled={saving}
            onClick={() => setKind("voice")}
          ><Volume2 size={15} aria-hidden="true" />Голосовой</Button>
        </div>
        <label className="field">
          Название канала
          <span className="channel-name-field">
            {kind === "text" ? <Hash size={15} aria-hidden="true" /> : <Volume2 size={15} aria-hidden="true" />}
            <input
              autoFocus required maxLength={MAX_CHANNEL_NAME_LENGTH} disabled={saving}
              placeholder={kind === "text" ? "например, новости" : "например, Игровая"}
              value={name} onChange={(event) => setName(event.target.value)}
              aria-describedby="create-channel-hint"
            />
          </span>
          <span id="create-channel-hint" className="field-hint">До {MAX_CHANNEL_NAME_LENGTH} символов.</span>
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <Button className="w-full" type="submit" disabled={saving || !name.trim()}>
          {saving ? "Создаём…" : "Создать канал"}
        </Button>
      </form>
    </dialog>
  );
}
