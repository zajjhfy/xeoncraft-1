import { Copy, KeyRound, Pencil, Plus, ShieldCheck, Trash2, Unplug, Users, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { adminAction, adminSnapshot, HttpError } from "../api/client";
import { Button } from "../components/ui/button";
import { showToast } from "../components/ui/toast";
import type { AccountProfile, AdminAction, AdminSnapshot, Role, ServerProfile, UpdateProfileRequest } from "../generated/protocol";
import { roleNames } from "./profile-dialog";
import { ProfileFields } from "./profile-fields";
import { useSession } from "./session";

const statuses = { active: "Активен", revoked: "Отозван", expired: "Истёк", used: "Использован" };
const kinds = { registration: "Инвайт", device_login: "Код входа", session: "Сессия" };
const date = new Intl.DateTimeFormat("ru", { dateStyle: "short", timeStyle: "short" });

type Step =
  | { type: "edit"; user?: AccountProfile }
  | { type: "confirm"; title: string; detail: string; action: AdminAction }
  | { type: "secret"; code: string };

function failureText(error: unknown) {
  if (error instanceof HttpError) {
    if (error.status === 403) return "Недостаточно прав для этого действия.";
    if (error.code === "NICKNAME_TAKEN") return "Этот ник уже занят.";
    if (error.status === 404) return "Запись уже недоступна.";
    if (error.status === 400) return "Проверьте поля и допустимые значения.";
  }
  return "Не удалось получить ответ сервера. Проверьте соединение и список перед повтором.";
}

function UserEditor({ user, users, save, cancel }: {
  user?: AccountProfile; users: AccountProfile[]; save: (action: AdminAction) => void; cancel: () => void;
}) {
  const [nickname, setNickname] = useState(user?.nickname ?? "");
  const [role, setRole] = useState<Role>("member");
  const [details, setDetails] = useState<UpdateProfileRequest>({
    display_name: user?.display_name, status: user?.status ?? "", bio: user?.bio ?? "",
  });
  const taken = !user && users.some((account) => account.nickname === nickname.toLowerCase());
  return (
    <form className="space-y-4" onSubmit={(event) => {
      event.preventDefault();
      if (taken) return;
      const fields = { display_name: details.display_name ?? "", status: details.status ?? "", bio: details.bio ?? "" };
      save(user ? { action: "edit_user", user_id: user.id, ...fields } : { action: "create_user", nickname, role, ...fields });
    }}>
      <label className="field">Ник
        <input required disabled={!!user} pattern="[a-zA-Z0-9_]{3,32}" maxLength={32}
          value={nickname} onChange={(event) => setNickname(event.target.value)} />
        {!user && <span className="field-hint">3–32 символа, латиница, цифры и подчёркивание. После создания ник изменить нельзя.</span>}
        {taken && <span className="error">Этот ник уже занят.</span>}
      </label>
      <ProfileFields textOnly nickname={nickname} disabled={false} value={details} onChange={setDetails} onPending={() => undefined} />
      {!user && <label className="field">Роль
        <select value={role} onChange={(event) => setRole(event.target.value === "admin" ? "admin" : "member")}>
          <option value="member">Участник</option><option value="admin">Администратор</option>
        </select>
        <span className="field-hint">После создания выдайте код входа в разделе «Токены».</span>
      </label>}
      <div className="flex gap-2">
        <Button type="submit" disabled={taken}>{user ? "Сохранить" : "Создать пользователя"}</Button>
        <Button variant="ghost" onClick={cancel}>Отмена</Button>
      </div>
    </form>
  );
}

function TokenList({ data, self, execute, confirm, login, setLogin }: {
  login: boolean; setLogin: (value: boolean) => void;
  data: AdminSnapshot; self: AccountProfile; execute: (action: AdminAction) => void;
  confirm: (step: Step) => void;
}) {
  const [history, setHistory] = useState(false);
  const targets = data.users.filter((user) => self.role === "founder" || user.role !== "founder");
  const names = new Map(data.users.map((user) => [user.id, "@" + user.nickname]));
  const tokens = data.tokens.filter((item) => (item.kind !== "registration") === login && (history || item.status === "active"));
  return (
    <div className="space-y-4">
      <div className="settings-option-row">
        <Button variant="ghost" aria-pressed={!login} onClick={() => setLogin(false)}>Регистрация</Button>
        <Button variant="ghost" aria-pressed={login} onClick={() => setLogin(true)}>Авторизация</Button>
      </div>
      <form key={String(login)} className="admin-issue" onSubmit={(event) => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        const ttl_minutes = Number(fields.get("ttl"));
        execute(login ? { action: "login_code", user_id: String(fields.get("target")), ttl_minutes }
          : { action: "invite", uses: Number(fields.get("uses")), ttl_minutes });
      }}>
        {login ? <label className="field">Пользователь
          <select name="target" required defaultValue="">
            <option value="" disabled>Выберите пользователя</option>
            {targets.map((user) => <option key={user.id} value={user.id}>@{user.nickname}</option>)}
          </select>
        </label> : <label className="field">Использований
          <input required type="number" min={1} max={1000} defaultValue={1} name="uses" />
        </label>}
        <label className="field">Срок, мин
          <input required type="number" min={1} max={43200} defaultValue={login ? 15 : 1440} name="ttl" />
        </label>
        <Button type="submit"><Plus size={16} />{login ? "Код входа" : "Инвайт"}</Button>
      </form>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={history}
        onChange={(event) => setHistory(event.target.checked)} />Показать также неактивные</label>
      {!tokens.length && <p className="field-hint">Токенов по этому фильтру нет.</p>}
      {tokens.map((item) => {
        const name = item.user_id ? names.get(item.user_id) ?? "Удалённый пользователь" : "";
        const issuer = item.created_by ? names.get(item.created_by) ?? "Удалённый пользователь" : "CLI";
        const title = `${kinds[item.kind]} ${name} · ID ${item.id.slice(0, 8)}`;
        return (
          <div className="admin-row" key={item.id}>
            <div className="admin-copy">
              <strong>{title}</strong>
              <span><b data-active={item.status === "active"}>{statuses[item.status]}</b>
                {item.kind !== "session" && ` · Выдал ${issuer} · ${item.use_count}/${item.max_uses}`}</span>
              <span>Создан {date.format(new Date(item.created_at))} · до {date.format(new Date(item.expires_at))}</span>
            </div>
            {item.status === "active" && <Button variant="ghost" onClick={() => confirm({
              type: "confirm", title: "Отозвать токен?", detail: title + (item.kind === "session" ? ". Соединение сразу закроется." : ". Код перестанет действовать."),
              action: { action: item.kind === "session" ? "revoke_session" : "revoke_code", id: item.id },
            })}>Отозвать</Button>}
          </div>
        );
      })}
    </div>
  );
}

export function AdminDialog({ profile, token, self, close }: {
  profile: ServerProfile; token: string; self: AccountProfile; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<AdminSnapshot>();
  const [login, setLogin] = useState(false);
  const [tokens, setTokens] = useState(false);
  const [step, setStep] = useState<Step>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [offline, setOffline] = useState(false);
  const expire = useSession((state) => state.expireSession);
  const founder = self.role === "founder";

  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    if (saving) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const snapshot = await adminSnapshot(profile, token, controller.signal);
        if (controller.signal.aborted) return;
        setOffline(false);
        setData(snapshot);
      } catch (failure) {
        if (controller.signal.aborted) return;
        if (failure instanceof HttpError && failure.status === 401) { void expire(token); return; }
        if (failure instanceof HttpError && failure.status === 403) { close(); return; }
        setOffline(true);
      }
      timer = setTimeout(() => void refresh(), 5000);
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [profile, token, saving, expire, close]);

  function change(next?: Step) {
    setError("");
    setStep(next);
  }

  async function execute(action: AdminAction) {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const result = await adminAction(profile, token, action);
      change(result.secret ? { type: "secret", code: result.secret } : undefined);
      if (!result.secret) showToast("Изменения сохранены");
    } catch (failure) {
      if (failure instanceof HttpError && failure.status === 401) void expire(token);
      else setError(failureText(failure));
    } finally { setSaving(false); }
  }

  const title = step?.type === "edit" ? step.user ? "Редактирование профиля" : "Новый пользователь"
    : step?.type === "confirm" ? step.title : step?.type === "secret" ? "Код создан" : "Управление сервером";
  return (
    <dialog ref={dialog} className="dialog-card profile-dialog admin-dialog" aria-labelledby="admin-title"
      onClose={close} onCancel={(event) => { if (saving) event.preventDefault(); }}
      onKeyDown={(event) => event.stopPropagation()}>
      <header>
        <h1 id="admin-title">{title}</h1>
        <Button variant="ghost" className="profile-close" disabled={saving} aria-label="Закрыть" onClick={close}><X size={18} /></Button>
      </header>
      {offline && <p role="alert" className="error">Список недоступен. Повторяем запрос…</p>}
      {error && <p role="alert" className="error">{error}</p>}
      <fieldset className="space-y-4 min-w-0" disabled={saving}>
        {step?.type === "secret" && <>
          <label className="field">Скопируйте код сейчас. Повторно посмотреть его нельзя.
            <input readOnly value={step.code} onFocus={(event) => event.target.select()} />
          </label>
          <div className="flex gap-2">
            <Button onClick={() => void navigator.clipboard.writeText(step.code).then(
              () => showToast("Код скопирован"), () => setError("Выделите код и скопируйте вручную."),
            )}><Copy size={16} />Скопировать</Button>
            <Button variant="ghost" onClick={() => change()}>Готово</Button>
          </div>
        </>}
        {step?.type === "confirm" && <>
          <p>{step.detail}</p>
          <div className="flex gap-2">
            <Button variant="ghost" autoFocus onClick={() => change()}>Отмена</Button>
            <Button onClick={() => void execute(step.action)}>Подтвердить</Button>
          </div>
        </>}
        {step?.type === "edit" && data && <UserEditor user={step.user} users={data.users} save={execute} cancel={() => change()} />}
        {!step && <>
          <div className="settings-option-row">
            <Button variant="ghost" aria-pressed={!tokens} onClick={() => setTokens(false)}><Users size={16} />Пользователи</Button>
            <Button variant="ghost" aria-pressed={tokens} onClick={() => setTokens(true)}><KeyRound size={16} />Токены</Button>
          </div>
          {!data && !offline && <p>Загрузка…</p>}
          {data && tokens && <TokenList login={login} setLogin={setLogin} data={data} self={self} execute={execute} confirm={change} />}
          {data && !tokens && <>
            {founder && <Button onClick={() => change({ type: "edit" })}><Plus size={15} />Создать пользователя</Button>}
            {data.users.map((user) => {
              const online = data.connected.includes(user.id);
              const allowed = user.role === "member" || (founder && user.role === "admin");
              const roleLabel = user.role === "admin" ? "Снять админку" : "Сделать админом";
              const name = "@" + user.nickname;
              return (
                <div className="admin-row" key={user.id}>
                  <div className="admin-copy">
                    <strong>{user.display_name} · {name}</strong>
                    <span>{roleNames[user.role]} · <b data-active={online}>{online ? "Онлайн" : "Оффлайн"}</b></span>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {founder && <Button variant="ghost" title="Редактировать" aria-label={`Редактировать ${name}`}
                      onClick={() => change({ type: "edit", user })}><Pencil size={15} /></Button>}
                    {founder && allowed && <Button variant="ghost" onClick={() => change({
                      type: "confirm", title: roleLabel + "?", detail: `Права ${name} изменятся сразу.`,
                      action: { action: "set_role", user_id: user.id, role: user.role === "admin" ? "member" : "admin" },
                    })}><ShieldCheck size={15} />{roleLabel}</Button>}
                    {allowed && <>
                      <Button variant="ghost" title="Отключить" aria-label={`Отключить ${name}`} onClick={() => change({
                        type: "confirm", title: "Отключить пользователя?", detail: `Все сессии ${name} завершатся. Для входа потребуется новый код.`,
                        action: { action: "disconnect", user_id: user.id },
                      })}><Unplug size={15} /></Button>
                      <Button variant="ghost" title="Удалить" aria-label={`Удалить ${name}`} onClick={() => change({
                        type: "confirm", title: "Удалить пользователя?", detail: `Профиль ${name} будет удалён, коды и сессии отозваны. Сообщения останутся в истории. Действие необратимо.`,
                        action: { action: "delete_user", user_id: user.id },
                      })}><Trash2 size={15} /></Button>
                    </>}
                  </div>
                </div>
              );
            })}
          </>}
        </>}
      </fieldset>
    </dialog>
  );
}
