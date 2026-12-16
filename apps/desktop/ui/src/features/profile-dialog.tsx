import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { HttpError, readProfile } from "../api/client";
import type { ChatConnection } from "../api/realtime";
import { Button } from "../components/ui/button";
import type { AccountProfile, Role, ServerProfile, UpdateProfileRequest } from "../generated/protocol";
import { ProfileFields } from "./profile-fields";
import { ServerAvatar } from "./server-avatar";
import { useSession } from "./session";

export const roleNames: Record<Role, string> = { admin: "Админ", member: "Участник" };

function EditProfile({ user, close, onBusy }: {
  user: AccountProfile;
  close: () => void;
  onBusy: (busy: boolean) => void;
}) {
  const save = useSession((state) => state.saveProfile);
  const baseline = {
    display_name: user.display_name === user.nickname ? "" : user.display_name,
    status: user.status ?? "",
    bio: user.bio ?? "",
  };
  const [draft, setDraft] = useState<UpdateProfileRequest>({});
  const values = { ...baseline, ...draft };
  const [saving, setSaving] = useState(false);
  const [preparingAvatar, setPreparingAvatar] = useState(false);
  const [error, setError] = useState("");

  function edit(next: UpdateProfileRequest) {
    const changed: UpdateProfileRequest = { avatar: next.avatar };
    if (next.display_name !== baseline.display_name) changed.display_name = next.display_name;
    if (next.status !== baseline.status) changed.status = next.status;
    if (next.bio !== baseline.bio) changed.bio = next.bio;
    setDraft(changed);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || preparingAvatar) return;
    setSaving(true);
    onBusy(true);
    setError("");
    try {
      await save(values);
      close();
    } catch (failure) {
      setError(failure instanceof HttpError && failure.code === "INVALID_AVATAR"
        ? "Сервер отклонил изображение. Выберите другой файл."
        : "Не удалось сохранить профиль. Проверьте поля и повторите.");
    } finally {
      setSaving(false);
      onBusy(false);
    }
  }

  return (
    <form className="space-y-4" onSubmit={submit}>
      <label className="field">
        Постоянный ник
        <input readOnly value={user.nickname} />
      </label>
      <p className="profile-role">{roleNames[user.role]}</p>
      <ProfileFields
        user={user} nickname={user.nickname} value={values} onChange={edit}
        onPending={setPreparingAvatar} disabled={saving || preparingAvatar}
      />
      {error && <p className="error" role="alert">{error}</p>}
      <Button className="w-full" type="submit" disabled={saving || preparingAvatar}>
        {saving ? "Сохраняем…" : "Сохранить"}
      </Button>
    </form>
  );
}

function ProfileContent({ id, profile, token, connection, editing, close, onBusy }: {
  id: string;
  profile: ServerProfile;
  token: string;
  connection: ChatConnection;
  editing: boolean;
  close: () => void;
  onBusy: (busy: boolean) => void;
}) {
  const [user, setUser] = useState<AccountProfile | null>();
  const expireSession = useSession((state) => state.expireSession);
  useEffect(() => {
    let activeRead: AbortController | undefined;
    function refresh() {
      activeRead?.abort();
      const request = new AbortController();
      activeRead = request;
      void readProfile(profile, token, id, request.signal).then(
        (record) => { if (!request.signal.aborted) setUser(record); },
        (failure: unknown) => {
          if (request.signal.aborted) return;
          if (failure instanceof HttpError && failure.status === 401) void expireSession(token);
          setUser((previous) => previous ?? null);
        },
      );
    }

    const unsubscribe = connection.subscribe((update) => {
      if (update.type === "ready") {
        refresh();
      } else if (update.type === "member.updated" && update.member.id === id) {
        if (update.profile) {
          activeRead?.abort();
          setUser(update.profile);
        } else {
          refresh();
        }
      }
    });
    refresh();
    return () => {
      unsubscribe();
      activeRead?.abort();
    };
  }, [connection, expireSession, id, profile, token]);

  if (user === undefined) return <p role="status">Загружаем профиль…</p>;
  if (user === null) return <p className="error" role="alert">Не удалось открыть профиль.</p>;
  if (editing) return <EditProfile user={user} close={close} onBusy={onBusy} />;
  return (
    <>
      <div className="profile-preview">
        <ServerAvatar user={user} />
        <div>
          <strong>{user.display_name}</strong>
          <p>@{user.nickname} · {roleNames[user.role]}</p>
        </div>
      </div>
      {user.status && <p className="profile-status">{user.status}</p>}
      {user.bio && <p className="profile-bio">{user.bio}</p>}
    </>
  );
}

export function ProfileDialog({ id, selfId, profile, token, connection, close }: {
  id: string;
  selfId: string;
  profile: ServerProfile;
  token: string;
  connection: ChatConnection;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [saving, setSaving] = useState(false);
  const editing = id === selfId;
  useEffect(() => {
    const element = dialog.current;
    if (!element?.open) element?.showModal();
  }, []);

  return (
    <dialog
      ref={dialog} className="dialog-card profile-dialog" aria-labelledby="profile-title" onClose={close}
      onCancel={(event) => {
        event.stopPropagation();
        if (saving) event.preventDefault();
      }}
      onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}
    >
      <header>
        <h1 id="profile-title">{editing ? "Настройки профиля" : "Профиль участника"}</h1>
        <Button
          variant="ghost" className="profile-close" aria-label="Закрыть профиль" disabled={saving}
          onClick={() => dialog.current?.close()}
        ><X size={18} aria-hidden="true" /></Button>
      </header>
      <ProfileContent
        id={id} profile={profile} token={token} connection={connection} editing={editing}
        close={() => dialog.current?.close()} onBusy={setSaving}
      />
    </dialog>
  );
}
