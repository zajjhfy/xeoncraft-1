import { ArrowRight, Hash, KeyRound, LogOut, Server, Volume2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { Button } from "../components/ui/button";
import type { Bootstrap, ChannelKind, RedeemRequest } from "../generated/protocol";
import { nativeMessage, switchServer } from "../native/desktop";
import { useSession } from "./session";

function SignIn() {
  const { desktop, busy, error, notice, signIn } = useSession();
  const [purpose, setPurpose] = useState<RedeemRequest["purpose"]>("registration");
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [switchError, setSwitchError] = useState("");
  const [switching, setSwitching] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSwitchError("");
    const request: RedeemRequest = purpose === "registration"
      ? { purpose, code: code.trim(), display_name: name.trim() }
      : { purpose, code: code.trim() };
    await signIn(request);
  }

  async function change() {
    setSwitching(true);
    setSwitchError("");
    try {
      await switchServer();
    } catch (failure) {
      setSwitchError(nativeMessage(failure));
    } finally {
      setSwitching(false);
    }
  }

  const disabled = busy || switching;
  return (
    <main className="dialog-page">
      <section className="dialog-card" aria-labelledby="access-title">
        <div className="dialog-icon"><KeyRound size={23} aria-hidden="true" /></div>
        <h1 id="access-title">Вход на сервер</h1>
        <p className="break-all">{desktop?.profile.origin}</p>
        <div className="mt-6 grid grid-cols-2 gap-2" role="group" aria-label="Назначение кода">
          <Button
            variant={purpose === "registration" ? "primary" : "ghost"}
            aria-pressed={purpose === "registration"} disabled={disabled}
            onClick={() => { setPurpose("registration"); setCode(""); }}
          >Регистрация</Button>
          <Button
            variant={purpose === "device_login" ? "primary" : "ghost"}
            aria-pressed={purpose === "device_login"} disabled={disabled}
            onClick={() => { setPurpose("device_login"); setCode(""); }}
          >Есть аккаунт</Button>
        </div>
        <form onSubmit={submit} className="mt-5 space-y-4">
          {purpose === "registration" && (
            <label className="field">
              Отображаемое имя
              <input autoComplete="nickname" value={name} onChange={(event) => setName(event.target.value)} disabled={disabled} required />
            </label>
          )}
          <label className="field">
            {purpose === "registration" ? "Регистрационный инвайт" : "Одноразовый код входа"}
            <input
              type="password" autoComplete="off" spellCheck={false} required
              value={code} onChange={(event) => setCode(event.target.value)} disabled={disabled}
            />
          </label>
          {(error || switchError) && <p className="error" role="alert">{switchError || error}</p>}
          {notice && <p className="notice" role="status">{notice}</p>}
          <Button
            type="submit" className="w-full"
            disabled={disabled || !code.trim() || (purpose === "registration" && !name.trim())}
          >
            {busy ? "Входим…" : "Войти"}<ArrowRight size={17} aria-hidden="true" />
          </Button>
        </form>
        {desktop?.can_change_server && (
          <Button variant="ghost" className="mt-3 w-full" onClick={change} disabled={disabled}>
            Сменить сервер
          </Button>
        )}
      </section>
    </main>
  );
}

function ChannelList({ data, kind }: { data: Bootstrap; kind: ChannelKind }) {
  const isText = kind === "text";
  const Icon = isText ? Hash : Volume2;
  const channels = data.channels.filter((channel) => channel.kind === kind);
  return (
    <section className="channel-section" aria-labelledby={`channels-${kind}`}>
      <h2 id={`channels-${kind}`}>{isText ? "Текстовые" : "Голосовые"}</h2>
      {channels.length ? (
        <ul className="channel-list">
          {channels.map(({ id, name }) => (
            <li key={id}><Icon size={18} aria-hidden="true" /><span>{name}</span></li>
          ))}
        </ul>
      ) : <p className="empty-list">Нет каналов</p>}
    </section>
  );
}

export function ServerScreen() {
  const { desktop, data, token, busy, error, notice, initialize, openServer, signOut } = useSession();
  useEffect(() => { void initialize(); }, [initialize]);

  if (!desktop || (token && !data)) {
    return (
      <main className="dialog-page">
        <section className="dialog-card" aria-labelledby="loading-title">
          <div className="dialog-icon"><Server size={23} aria-hidden="true" /></div>
          <h1 id="loading-title">{busy ? "Открываем сервер…" : "Сервер недоступен"}</h1>
          {error && <p className="error mt-5" role="alert">{error}</p>}
          {!busy && (
            <div className="mt-5 flex flex-wrap gap-2">
              <Button onClick={desktop ? openServer : initialize}>Повторить</Button>
              {token && <Button variant="ghost" onClick={signOut}>Выйти</Button>}
            </div>
          )}
        </section>
      </main>
    );
  }
  if (!data) return <SignIn />;

  return (
    <main className="server-page">
      <header className="server-header">
        <div className="flex min-w-0 items-center gap-3">
          <div className="dialog-icon shrink-0"><Server size={21} aria-hidden="true" /></div>
          <div className="min-w-0">
            <div className="font-semibold text-[#f4f4f2]">Xeoncraft</div>
            <p className="truncate text-sm text-[#aeb4be]">{new URL(desktop.profile.origin).host}</p>
          </div>
        </div>
        <div className="flex min-w-0 items-center gap-3">
          <span className="truncate text-sm text-[#e2e4e9]" title={data.user.display_name}>{data.user.display_name}</span>
          <Button variant="ghost" disabled={busy} onClick={signOut}>
            <LogOut size={16} aria-hidden="true" /> Выйти
          </Button>
        </div>
      </header>
      <div className="server-content">
        <h1>Каналы</h1>
        {notice && <p className="notice mb-4" role="status">{notice}</p>}
        <div className="channel-grid">
          <ChannelList data={data} kind="text" />
          <ChannelList data={data} kind="voice" />
        </div>
      </div>
    </main>
  );
}
