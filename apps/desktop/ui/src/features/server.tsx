import { ArrowRight, Bell, ChevronDown, Hash, KeyRound, LogOut, Minimize2, Pin, Plus, Search, Server, Settings, Users } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { FormEvent } from "react";
import serverMark from "../assets/xeoncraft-mark.svg?no-inline";
import { Button } from "../components/ui/button";
import { ChatConnection } from "../api/realtime";
import type { BackgroundInfo, Bootstrap, Channel, RedeemRequest, ServerProfile, UpdateProfileRequest } from "../generated/protocol";
import { backgroundInfo, hideToTray, nativeMessage, switchServer } from "../native/desktop";
import { ChatNotifications } from "./chat-notifications";
import { useMemberDirectory } from "./member-directory";
import { MembersPanel } from "./members-panel";
import { ProfileDialog } from "./profile-dialog";
import { ProfileFields } from "./profile-fields";
import { ServerAvatar } from "./server-avatar";
import { useSession } from "./session";
import { TextChannel } from "./text-channel";
import { useVoiceRooms, VoiceCallStatus, VoiceChannels, VoiceQuickControls } from "./voice/channels";

const informationSlugs = new Set(["rules", "announcements"]);

function SignIn() {
  const { desktop, busy, error, notice, signIn } = useSession();
  const [purpose, setPurpose] = useState<RedeemRequest["purpose"]>("registration");
  const [code, setCode] = useState("");
  const [nickname, setNickname] = useState("");
  const [details, setDetails] = useState<UpdateProfileRequest>({});
  const [preparingAvatar, setPreparingAvatar] = useState(false);
  const [switchError, setSwitchError] = useState("");
  const [switching, setSwitching] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || switching || preparingAvatar) return;
    setSwitchError("");
    const request: RedeemRequest = purpose === "registration"
      ? {
        purpose, code: code.trim(), nickname: nickname.trim(),
        display_name: details.display_name, status: details.status, bio: details.bio,
        avatar_png: details.avatar?.action === "replace" ? details.avatar.png : undefined,
      }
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

  const disabled = busy || switching || preparingAvatar;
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
          <label className="field">
            {purpose === "registration" ? "Регистрационный инвайт" : "Одноразовый код входа"}
            <input
              type="password" autoComplete="off" spellCheck={false} required
              value={code} onChange={(event) => setCode(event.target.value)} disabled={disabled}
            />
          </label>
          {purpose === "registration" && (
            <>
              <label className="field">
                Постоянный ник
                <input
                  autoComplete="username" spellCheck={false} autoCapitalize="none" value={nickname}
                  onChange={(event) => setNickname(event.target.value)} aria-describedby="nickname-hint"
                  disabled={disabled} pattern="[A-Za-z0-9_]{3,32}" maxLength={32} required
                />
                <span id="nickname-hint" className="field-hint">3–32 латинские буквы, цифры или знак подчёркивания. Сменить ник после регистрации нельзя.</span>
              </label>
              <ProfileFields
                nickname={nickname.trim().toLowerCase()} value={details} onChange={setDetails}
                onPending={setPreparingAvatar} disabled={disabled}
              />
            </>
          )}
          {(error || switchError) && <p className="error" role="alert">{switchError || error}</p>}
          {notice && <p className="notice" role="status">{notice}</p>}
          <Button
            type="submit" className="w-full"
            disabled={disabled || !code.trim() || (purpose === "registration" && !nickname.trim())}
          >
            {busy ? "Входим…" : purpose === "registration" ? "Создать аккаунт" : "Войти"}<ArrowRight size={17} aria-hidden="true" />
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

function TextChannels({ title, channels, activeId, select }: {
  title: string;
  channels: Channel[];
  activeId?: string;
  select: (id: string) => void;
}) {
  return (
    <section className="channel-section" aria-label={title}>
      <h2><ChevronDown size={12} aria-hidden="true" />{title}<Plus className="channel-add" size={12} aria-hidden="true" /></h2>
      {channels.length ? (
        <ul className="channel-list">
          {channels.map(({ id, name }) => (
            <li key={id}>
              <button type="button" aria-pressed={id === activeId} onClick={() => select(id)}>
                <Hash size={16} aria-hidden="true" /><span className="channel-name">{name}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : <p className="empty-list">Нет каналов</p>}
    </section>
  );
}

function ChannelWorkspace({ data, profile, token, disabled, shortcut, trayAvailable, hide, signOut }: {
  data: Bootstrap;
  profile: ServerProfile;
  token: string;
  disabled: boolean;
  shortcut: string | null;
  trayAvailable?: boolean;
  hide: () => void;
  signOut: () => void;
}) {
  const firstText = data.channels.find((channel) => channel.kind === "text");
  const expireSession = useSession((state) => state.expireSession);
  const [connection] = useState(() => new ChatConnection(profile, token, expireSession));
  const [notifications] = useState(() => new ChatNotifications(data.user.id, data.channels));
  const status = useSyncExternalStore(connection.subscribeStatus, connection.getStatus);
  const [activeId, setActiveId] = useState(firstText?.id);
  const [openedIds, setOpenedIds] = useState(firstText ? [firstText.id] : []);
  const [membersOpen, setMembersOpen] = useState(() => window.matchMedia("(min-width: 1150px)").matches);
  const [profileId, setProfileId] = useState<string>();
  const membersToggle = useRef<HTMLButtonElement>(null);
  const textChannels = data.channels.filter((channel) => channel.kind === "text");
  const informationChannels = textChannels.filter((channel) => informationSlugs.has(channel.slug));
  const voiceChannels = data.channels.filter((channel) => channel.kind === "voice");
  const voice = useVoiceRooms(connection, profile, token);
  const { members, loadFailed } = useMemberDirectory(profile, token, connection);
  const self = members?.get(data.user.id) ?? { ...data.user, status: data.user.status ?? undefined };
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

  function closeMembers() {
    setMembersOpen(false);
    membersToggle.current?.focus();
  }
  const toolbar = (
    <>
      <Button variant="ghost" className="server-icon" aria-label="Уведомления" title="Уведомления" disabled>
        <Bell size={16} aria-hidden="true" />
      </Button>
      <Button variant="ghost" className="server-icon" aria-label="Закреплённые сообщения" title="Закреплённые сообщения" disabled>
        <Pin size={16} aria-hidden="true" />
      </Button>
      <Button
        ref={membersToggle} variant="ghost" className="server-icon" aria-label="Участники" title="Участники"
        aria-expanded={membersOpen} aria-controls={membersOpen ? "server-members" : undefined}
        onClick={() => setMembersOpen((open) => !open)}
      >
        <Users size={17} aria-hidden="true" />
      </Button>
      <Button variant="ghost" className="server-search" aria-label="Поиск по серверу" title="Поиск по серверу" disabled>
        <Search size={16} aria-hidden="true" /><span>Поиск по серверу</span>
      </Button>
    </>
  );

  return (
    <div
      className={membersOpen ? "chat-workspace members-open" : "chat-workspace"}
      onKeyDown={(event) => {
        if (event.key === "Escape" && membersOpen && !event.nativeEvent.isComposing) closeMembers();
      }}
    >
      <header className="server-brand">
        <details className="server-menu">
          <summary aria-label="Меню сервера">
            <img src={serverMark} alt="" width={38} height={38} />
            <strong>xeoncraft</strong>
            <ChevronDown size={15} aria-hidden="true" />
          </summary>
          <div className="server-menu-actions">
            <p title={profile.origin}>{new URL(profile.origin).host}</p>
            {trayAvailable && (
              <Button variant="ghost" onClick={hide}><Minimize2 size={16} aria-hidden="true" />Скрыть в трей</Button>
            )}
            <Button variant="ghost" disabled={disabled} onClick={signOut}>
              <LogOut size={16} aria-hidden="true" />Выйти
            </Button>
          </div>
        </details>
      </header>
      <aside className="channel-sidebar">
        <nav className="channel-navigation" aria-label="Каналы">
          <p className={status === "ready" ? "sr-only" : "chat-connection"} role="status">{{
            connecting: "Подключаем чат…",
            ready: "Чат подключён",
            reconnecting: "Переподключаем чат…",
            "protocol-error": "Ошибка протокола чата",
          }[status]}</p>
          {informationChannels.length > 0 && (
            <TextChannels title="Информация" channels={informationChannels} activeId={activeId} select={select} />
          )}
          <TextChannels
            title="Текстовые каналы" channels={textChannels.filter((channel) => !informationSlugs.has(channel.slug))}
            activeId={activeId} select={select}
          />
          <VoiceChannels channels={voiceChannels} voice={voice} members={members} disabled={disabled} />
        </nav>
        <footer className="sidebar-footer">
          <VoiceCallStatus voice={voice} channels={voiceChannels} disabled={disabled} shortcut={shortcut} />
          <div className="server-profile">
            <ServerAvatar user={self} present={status === "ready"} />
            <div className="profile-identity">
              <strong title={self.display_name}>{self.display_name}</strong>
              <p title={self.status}>
                {self.status || (voice.callView.phase === "connected" ? "В голосовом" : status === "ready" ? "В сети" : "Подключение")}
              </p>
            </div>
            <div className="profile-actions">
              <VoiceQuickControls voice={voice} />
              <Button
                variant="ghost" className="profile-action" aria-label="Настройки профиля" title="Настройки профиля"
                disabled={disabled} onClick={() => setProfileId(data.user.id)}
              >
                <Settings size={15} aria-hidden="true" />
              </Button>
            </div>
          </div>
        </footer>
      </aside>
      {!firstText && (
        <section className="chat-panel">
          <header className="chat-header">
            <h1>Текстовые каналы</h1>
            <div className="chat-header-actions">{toolbar}</div>
          </header>
        </section>
      )}
      {textChannels.filter((channel) => openedIds.includes(channel.id)).map((channel) => (
        <TextChannel
          key={channel.id} channel={channel} profile={profile} token={token}
          members={members}
          active={channel.id === activeId} disabled={disabled} connection={connection} notifications={notifications}
          toolbar={channel.id === activeId ? toolbar : null}
          openProfile={setProfileId}
        />
      ))}
      {membersOpen && (
        <>
          <button type="button" className="members-scrim" tabIndex={-1} aria-label="Закрыть панель участников" onClick={closeMembers} />
          <MembersPanel
            self={self} roster={members} loadFailed={loadFailed} connection={connection} snapshot={voice.snapshot}
            stale={voice.stale} close={closeMembers} openProfile={setProfileId}
          />
        </>
      )}
      {profileId && (
        <ProfileDialog
          key={profileId} id={profileId} selfId={data.user.id} profile={profile} token={token} connection={connection}
          close={() => setProfileId(undefined)}
        />
      )}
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
      {notice && <p className="notice server-notice" role="status">{notice}</p>}
      {trayError && <p className="error server-notice" role="alert">{trayError}</p>}
      <ChannelWorkspace
        data={data} profile={desktop.profile} token={token} disabled={busy}
        shortcut={background?.mute_shortcut ?? null} trayAvailable={background?.tray_available} hide={hide} signOut={signOut}
      />
    </main>
  );
}
