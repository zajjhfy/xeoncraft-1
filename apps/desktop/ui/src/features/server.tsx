import { ArrowRight, Hash, KeyRound, LogOut, Minimize2, Server } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { FormEvent } from "react";
import { Button } from "../components/ui/button";
import { ChatConnection } from "../api/realtime";
import type { BackgroundInfo, Bootstrap, Channel, RedeemRequest, ServerProfile } from "../generated/protocol";
import { backgroundInfo, hideToTray, nativeMessage, switchServer } from "../native/desktop";
import { ChatNotifications } from "./chat-notifications";
import { useSession } from "./session";
import { TextChannel } from "./text-channel";
import { VoiceChannels } from "./voice/channels";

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

function TextChannels({ channels, activeId, select }: {
  channels: Channel[];
  activeId?: string;
  select: (id: string) => void;
}) {
  return (
    <section className="channel-section" aria-labelledby="channels-text">
      <h2 id="channels-text">Текстовые</h2>
      {channels.length ? (
        <ul className="channel-list">
          {channels.map(({ id, name }) => (
            <li key={id}>
              <button type="button" aria-pressed={id === activeId} onClick={() => select(id)}>
                <Hash size={18} aria-hidden="true" /><span>{name}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : <p className="empty-list">Нет каналов</p>}
    </section>
  );
}

function ChannelWorkspace({ data, profile, token, disabled, shortcut }: {
  data: Bootstrap;
  profile: ServerProfile;
  token: string;
  disabled: boolean;
  shortcut: string | null;
}) {
  const firstText = data.channels.find((channel) => channel.kind === "text");
  const expireSession = useSession((state) => state.expireSession);
  const [connection] = useState(() => new ChatConnection(profile, token, expireSession));
  const [notifications] = useState(() => new ChatNotifications(data.user.id, data.channels));
  const status = useSyncExternalStore(connection.subscribeStatus, connection.getStatus);
  const [activeId, setActiveId] = useState(firstText?.id);
  const [openedIds, setOpenedIds] = useState(firstText ? [firstText.id] : []);
  useEffect(() => connection.start(), [connection]);
  useEffect(() => connection.subscribe((update) => {
    if (update.type === "message.created" && update.message.channel_id !== activeId) {
      notifications.observe(update.message, "live");
    }
  }), [activeId, connection, notifications]);
  function select(id: string) {
    setActiveId(id);
    setOpenedIds((opened) => opened.includes(id) ? opened : [...opened, id]);
  }

  return (
    <div className="chat-workspace">
      <nav className="channel-sidebar" aria-label="Каналы">
        <p className="chat-connection" role="status">
          {{
            connecting: "Подключаем чат…",
            ready: "Чат подключён",
            reconnecting: "Переподключаем чат…",
            "protocol-error": "Ошибка протокола чата",
          }[status]}
        </p>
        <TextChannels channels={data.channels.filter((channel) => channel.kind === "text")} activeId={activeId} select={select} />
        <VoiceChannels
          channels={data.channels.filter((channel) => channel.kind === "voice")}
          connection={connection} profile={profile} token={token} disabled={disabled} shortcut={shortcut}
        />
      </nav>
      {data.channels.filter((channel) => openedIds.includes(channel.id)).map((channel) => (
        <TextChannel
          key={channel.id} channel={channel} profile={profile} token={token}
          active={channel.id === activeId} disabled={disabled} connection={connection} notifications={notifications}
        />
      ))}
    </div>
  );
}

export function ServerScreen() {
  const { desktop, data, token, busy, error, notice, initialize, openServer, signOut } = useSession();
  const [background, setBackground] = useState<BackgroundInfo>();
  const [trayError, setTrayError] = useState("");
  useEffect(() => { void initialize(); }, [initialize]);
  useEffect(() => {
    void backgroundInfo().then(setBackground).catch(() => undefined);
  }, []);

  async function hide() {
    setTrayError("");
    try {
      await hideToTray();
    } catch {
      setTrayError("Не удалось скрыть окно в системный трей.");
    }
  }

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
  if (!data || !token) return <SignIn />;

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
          {background?.tray_available && (
            <Button variant="ghost" aria-label="Скрыть в трей" title="Скрыть в трей" onClick={hide}>
              <Minimize2 size={16} aria-hidden="true" />
            </Button>
          )}
          <Button variant="ghost" disabled={busy} onClick={signOut}>
            <LogOut size={16} aria-hidden="true" /> Выйти
          </Button>
        </div>
      </header>
      {notice && <p className="notice server-notice" role="status">{notice}</p>}
      {trayError && <p className="error server-notice" role="alert">{trayError}</p>}
      <ChannelWorkspace
        data={data} profile={desktop.profile} token={token} disabled={busy}
        shortcut={background?.mute_shortcut ?? null}
      />
    </main>
  );
}
