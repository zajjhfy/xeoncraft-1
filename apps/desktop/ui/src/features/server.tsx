import { ArrowRight, ChevronDown, Hash, KeyRound, LogOut, Minimize2, Plus, Search, Server, Settings, Users } from "lucide-react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, FormEvent, KeyboardEvent, PointerEvent } from "react";
import serverMark from "../assets/xeoncraft-mark.svg?no-inline";
import { Button } from "../components/ui/button";
import { ToastViewport } from "../components/ui/toast";
import { HttpError, readProfile } from "../api/client";
import { ChatConnection } from "../api/realtime";
import type {
  ActivityMode, BackgroundInfo, Bootstrap, Channel, ChannelKind, RedeemRequest, ServerProfile, UpdateProfileRequest,
  VoiceShortcuts,
} from "../generated/protocol";
import { backgroundInfo, hideToTray, nativeMessage, setVoiceShortcuts, switchServer } from "../native/desktop";
import { activityLabels } from "./activity-status";
import { useChannelDirectory } from "./channel-directory";
import { ChatNotifications } from "./chat-notifications";
import { CreateChannelDialog } from "./create-channel-dialog";
import { EditChannelDialog } from "./edit-channel-dialog";
import { useMemberDirectory } from "./member-directory";
import { MembersPanel } from "./members-panel";
import { ProfileDialog } from "./profile-dialog";
import type { OpenProfile } from "./profile-dialog";
import { ProfileFields } from "./profile-fields";
import { ServerAvatar } from "./server-avatar";
import { useSession } from "./session";
import { SettingsDialog } from "./settings-dialog";
import {
  clampSidebarWidth, DEFAULT_SIDEBAR_WIDTH, loadSidebarWidth, MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH,
  saveSidebarWidth, SIDEBAR_WIDTH_STEP,
} from "./sidebar-width";
import { TextChannel } from "./text-channel";
import { useVoiceRooms, VoiceCallStatus, VoiceChannels, VoiceQuickControls } from "./voice/channels";
import { matchesShortcut, readVoiceShortcuts, saveVoiceShortcuts } from "./voice/shortcuts";

const informationSlugs = new Set(["rules", "announcements"]);
const activityModes: ActivityMode[] = ["online", "invisible", "do_not_disturb"];
const themeKey = "xeoncraft.theme";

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
      <section className="dialog-card access-card" aria-labelledby="access-title">
        <header className="access-header">
          <div className="dialog-icon"><KeyRound size={19} aria-hidden="true" /></div>
          {desktop?.can_change_server && (
            <Button className="access-action" variant="ghost" aria-label="Выбор сервера" title="Выбор сервера"
              onClick={change} disabled={disabled}><Settings size={17} aria-hidden="true" /></Button>
          )}
          <h1 id="access-title">Вход на сервер</h1>
        </header>
        <div className="access-body">
        <div className="settings-option-row" role="group" aria-label="Назначение кода">
          <Button
            variant="ghost"
            aria-pressed={purpose === "registration"} disabled={disabled}
            onClick={() => { setPurpose("registration"); setCode(""); }}
          >Регистрация</Button>
          <Button
            variant="ghost"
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
              <details className="registration-profile">
                <summary>Добавить данные профиля</summary>
                <div className="mt-3 space-y-3">
                  <ProfileFields
                    nickname={nickname.trim().toLowerCase()} value={details} onChange={setDetails}
                    onPending={setPreparingAvatar} disabled={disabled}
                  />
                </div>
              </details>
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
        </div>
      </section>
    </main>
  );
}

function TextChannels({ title, channels, activeId, select, disabled, onCreate, onEdit }: {
  title: string;
  channels: Channel[];
  activeId?: string;
  select: (id: string) => void;
  disabled?: boolean;
  onCreate?: () => void;
  onEdit?: (channel: Channel) => void;
}) {
  return (
    <section className="channel-section" aria-label={title}>
      <div className="channel-section-heading">
        <h2><ChevronDown size={12} aria-hidden="true" />{title}</h2>
        {onCreate && (
          <button
            type="button" className="channel-add" aria-label="Создать текстовый канал"
            title="Создать текстовый канал" disabled={disabled} onClick={onCreate}
          >
            <Plus size={12} aria-hidden="true" />
          </button>
        )}
      </div>
      {channels.length ? (
        <ul className="channel-list">
          {channels.map((channel) => (
            <li key={channel.id}>
              <div className="channel-row" data-active={channel.id === activeId ? "true" : undefined}>
                <button
                  type="button" className="channel-item" aria-pressed={channel.id === activeId}
                  onClick={() => select(channel.id)}
                >
                  <Hash size={16} aria-hidden="true" /><span className="channel-name">{channel.name}</span>
                </button>
                {onEdit && (
                  <button
                    type="button" className="channel-manage" aria-label={`Настроить канал ${channel.name}`}
                    title="Настроить канал" disabled={disabled} onClick={() => onEdit(channel)}
                  >
                    <Settings size={13} aria-hidden="true" />
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      ) : <p className="empty-list">Нет каналов</p>}
    </section>
  );
}

function ChannelWorkspace({ data, profile, token, disabled, trayAvailable, hide, signOut, contrast, setContrast }: {
  data: Bootstrap;
  profile: ServerProfile;
  token: string;
  disabled: boolean;
  trayAvailable?: boolean;
  hide: () => void;
  signOut: () => void;
  contrast: boolean;
  setContrast: (contrast: boolean) => void;
}) {
  const expireSession = useSession((state) => state.expireSession);
  const syncUser = useSession((state) => state.syncUser);
  const [connection] = useState(() => new ChatConnection(profile, token, expireSession));
  const { channels, upsertChannel, removeChannelById } = useChannelDirectory(data.channels, profile, token, connection);
  const firstText = channels.find((channel) => channel.kind === "text");
  const [notifications] = useState(() => new ChatNotifications(data.user, data.channels));
  const status = useSyncExternalStore(connection.subscribeStatus, connection.getStatus);
  const presence = useSyncExternalStore(connection.subscribePresence, connection.getPresence);
  const [activeId, setActiveId] = useState(() => data.channels.find((channel) => channel.kind === "text")?.id);
  const [openedIds, setOpenedIds] = useState(() => {
    const initial = data.channels.find((channel) => channel.kind === "text");
    return initial ? [initial.id] : [];
  });
  const [membersOpen, setMembersOpen] = useState(() => window.matchMedia("(min-width: 1150px)").matches);
  const [profileCard, setProfileCard] = useState<{ id: string; anchor: HTMLButtonElement }>();
  const [settingsAnchor, setSettingsAnchor] = useState<HTMLButtonElement>();
  const closeProfile = useCallback(() => setProfileCard(undefined), []);
  const openProfile: OpenProfile = (id, anchor) => {
    setProfileCard((previous) => previous?.anchor === anchor ? undefined : { id, anchor });
  };
  const [createKind, setCreateKind] = useState<ChannelKind>();
  const [editingChannelId, setEditingChannelId] = useState<string>();
  const [voiceShortcuts, setVoiceShortcutsState] = useState<VoiceShortcuts>(() => readVoiceShortcuts());
  const [shortcutStorageError, setShortcutStorageError] = useState(false);
  const [recordingShortcut, setRecordingShortcut] = useState(false);
  const [registeredGlobal, setRegisteredGlobal] = useState<VoiceShortcuts>({ mute: null, deafen: null });
  const [sidebarWidth, setSidebarWidth] = useState(() => loadSidebarWidth());
  const [resizingSidebar, setResizingSidebar] = useState(false);
  const sidebarDrag = useRef<{ pointerId: number; startX: number; startWidth: number; latestWidth: number } | null>(null);
  const membersToggle = useRef<HTMLButtonElement>(null);
  const textChannels = channels.filter((channel) => channel.kind === "text");
  const informationChannels = textChannels.filter((channel) => informationSlugs.has(channel.slug));
  const voiceChannels = channels.filter((channel) => channel.kind === "voice");
  const effectiveActiveId = textChannels.some((channel) => channel.id === activeId) ? activeId : firstText?.id;
  const effectiveOpenedIds = effectiveActiveId && !openedIds.includes(effectiveActiveId)
    ? [...openedIds, effectiveActiveId]
    : openedIds;
  const isAdmin = data.user.role === "admin";
  const editingChannel = isAdmin ? channels.find((channel) => channel.id === editingChannelId) : undefined;
  const voice = useVoiceRooms(connection, profile, token);
  const { members, loadFailed } = useMemberDirectory(profile, token, connection);
  const self = members?.get(data.user.id) ?? { ...data.user, status: data.user.status ?? undefined };
  const activity = presence?.ownMode === "invisible" ? "invisible" : presence?.activity.get(self.id) ?? "offline";
  const updateVoiceShortcuts = useCallback((next: VoiceShortcuts) => {
    setVoiceShortcutsState(next);
    setShortcutStorageError(!saveVoiceShortcuts(next));
  }, []);
  useEffect(() => {
    let active = true;
    const payload: VoiceShortcuts = recordingShortcut ? { mute: null, deafen: null } : voiceShortcuts;
    void setVoiceShortcuts(payload).then(
      (registered) => { if (active) setRegisteredGlobal(registered); },
      () => { if (active) setRegisteredGlobal({ mute: null, deafen: null }); },
    );
    return () => { active = false; };
  }, [voiceShortcuts, recordingShortcut]);
  useEffect(() => notifications.syncChannels(channels), [channels, notifications]);
  useEffect(() => {
    if (voice.callView.phase !== "idle" && voice.callView.channelId
      && !voiceChannels.some((channel) => channel.id === voice.callView.channelId)) {
      void voice.call.leave();
    }
  }, [voice.call, voice.callView.channelId, voice.callView.phase, voiceChannels]);
  useEffect(() => connection.start(), [connection]);
  useEffect(() => connection.subscribe((update) => {
    if (update.type === "message.created") {
      notifications.observe(update.message, "live", connection.getPresence()?.ownMode === "do_not_disturb");
    }
  }), [connection, notifications]);
  useEffect(() => {
    let activeRead: AbortController | undefined;
    const unsubscribe = connection.subscribe((update) => {
      if (update.type === "member.updated" && update.member.id === data.user.id && update.profile) {
        activeRead?.abort();
        syncUser(update.profile);
      } else if (update.type === "ready") {
        activeRead?.abort();
        const request = new AbortController();
        activeRead = request;
        void readProfile(profile, token, data.user.id, request.signal).then(
          (record) => { if (!request.signal.aborted) syncUser(record); },
          (failure: unknown) => {
            if (!request.signal.aborted && failure instanceof HttpError && failure.status === 401) {
              void expireSession(token);
            }
          },
        );
      }
    });
    return () => {
      unsubscribe();
      activeRead?.abort();
    };
  }, [connection, data.user.id, expireSession, profile, syncUser, token]);
  function select(id: string) {
    closeProfile();
    setActiveId(id);
    setOpenedIds((opened) => opened.includes(id) ? opened : [...opened, id]);
  }
  function handleCreatedChannel(channel: Channel) {
    upsertChannel(channel);
    if (channel.kind === "text") select(channel.id);
  }
  function handleDeletedChannel(channelId: string) {
    removeChannelById(channelId);
    setOpenedIds((opened) => opened.filter((id) => id !== channelId));
    setActiveId((current) => (current === channelId ? undefined : current));
  }

  function closeMembers() {
    closeProfile();
    setMembersOpen(false);
    membersToggle.current?.focus();
  }

  function startSidebarResize(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    sidebarDrag.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: sidebarWidth,
      latestWidth: sidebarWidth,
    };
    setResizingSidebar(true);
  }

  function moveSidebarResize(event: PointerEvent<HTMLDivElement>) {
    const drag = sidebarDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const nextWidth = clampSidebarWidth(drag.startWidth + (event.clientX - drag.startX));
    drag.latestWidth = nextWidth;
    setSidebarWidth(nextWidth);
  }

  function finishSidebarResize(event: PointerEvent<HTMLDivElement>) {
    const drag = sidebarDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    sidebarDrag.current = null;
    setResizingSidebar(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    saveSidebarWidth(drag.latestWidth);
  }

  function handleSidebarResizeKey(event: KeyboardEvent<HTMLDivElement>) {
    let nextWidth: number | undefined;
    if (event.key === "ArrowLeft") nextWidth = clampSidebarWidth(sidebarWidth - SIDEBAR_WIDTH_STEP);
    else if (event.key === "ArrowRight") nextWidth = clampSidebarWidth(sidebarWidth + SIDEBAR_WIDTH_STEP);
    else if (event.key === "Home") nextWidth = MIN_SIDEBAR_WIDTH;
    else if (event.key === "End") nextWidth = MAX_SIDEBAR_WIDTH;
    if (nextWidth === undefined) return;
    event.preventDefault();
    setSidebarWidth(nextWidth);
    saveSidebarWidth(nextWidth);
  }

  const workspaceStyle = { "--sidebar-width": `${sidebarWidth}px` } as CSSProperties;
  const toolbar = (
    <>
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
      style={workspaceStyle}
      data-resizing={resizingSidebar ? "true" : undefined}
      onKeyDown={(event) => {
        if (event.key === "Escape" && membersOpen && !event.nativeEvent.isComposing) closeMembers();
        if (recordingShortcut || event.nativeEvent.isComposing) return;
        const target = event.target as HTMLElement | null;
        const inEditable = target !== null && (
          target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable
        );
        const hasModifier = event.ctrlKey || event.altKey || event.metaKey;
        if (!inEditable || hasModifier) {
          if (voiceShortcuts.deafen && registeredGlobal.deafen !== voiceShortcuts.deafen
            && matchesShortcut(event.nativeEvent, voiceShortcuts.deafen)) {
            event.preventDefault();
            if (!event.repeat) void voice.call.toggleDeafen();
          } else if (voiceShortcuts.mute && registeredGlobal.mute !== voiceShortcuts.mute
            && matchesShortcut(event.nativeEvent, voiceShortcuts.mute)) {
            event.preventDefault();
            if (!event.repeat) void voice.call.toggleMute();
          }
        }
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
            <TextChannels
              title="Информация" channels={informationChannels} activeId={effectiveActiveId} select={select}
              disabled={disabled} onEdit={isAdmin ? (channel) => setEditingChannelId(channel.id) : undefined}
            />
          )}
          <TextChannels
            title="Текстовые каналы" channels={textChannels.filter((channel) => !informationSlugs.has(channel.slug))}
            activeId={effectiveActiveId} select={select} disabled={disabled}
            onCreate={isAdmin ? () => setCreateKind("text") : undefined}
            onEdit={isAdmin ? (channel) => setEditingChannelId(channel.id) : undefined}
          />
          <VoiceChannels
            channels={voiceChannels} voice={voice} members={members} disabled={disabled}
            onCreate={isAdmin ? () => setCreateKind("voice") : undefined}
            onEdit={isAdmin ? (channel) => setEditingChannelId(channel.id) : undefined}
          />
        </nav>
        <footer className="sidebar-footer">
          <VoiceCallStatus voice={voice} channels={voiceChannels} disabled={disabled} />
          <div className="server-profile">
            <button type="button" className="profile-avatar-button" aria-label="Открыть свой профиль"
              aria-haspopup="dialog" disabled={disabled} onClick={(event) => openProfile(self.id, event.currentTarget)}>
              <ServerAvatar user={self} activity={activity} />
            </button>
            <div className="profile-identity">
              <strong>
                <button type="button" className="profile-name-button" title={self.display_name} aria-haspopup="dialog"
                  disabled={disabled} onClick={(event) => openProfile(self.id, event.currentTarget)}>
                  {self.display_name}
                </button>
              </strong>
              <select
                className="activity-select" aria-label="Статус активности" title={activityLabels[activity]}
                data-activity={activity} value={activity} disabled={disabled || !presence?.ownMode}
                onChange={(event) => {
                  const mode = activityModes.find((mode) => mode === event.target.value);
                  if (mode) connection.setActivityMode(mode);
                }}
              >
                {activityModes.map((mode) => <option key={mode} value={mode}>{activityLabels[mode]}</option>)}
                {activity === "away" && <option value="away" disabled>{activityLabels.away}</option>}
                {activity === "offline" && <option value="offline" disabled>{activityLabels.offline}</option>}
              </select>
              {self.status && <p title={self.status}>{self.status}</p>}
            </div>
            <div className="profile-actions">
              <VoiceQuickControls voice={voice} />
            </div>
          </div>
        </footer>
      </aside>
      <div
        className="sidebar-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="Изменить ширину панели каналов"
        aria-valuemin={MIN_SIDEBAR_WIDTH}
        aria-valuemax={MAX_SIDEBAR_WIDTH}
        aria-valuenow={sidebarWidth}
        tabIndex={0}
        data-resizing={resizingSidebar ? "true" : undefined}
        onPointerDown={startSidebarResize}
        onPointerMove={moveSidebarResize}
        onPointerUp={finishSidebarResize}
        onPointerCancel={finishSidebarResize}
        onDoubleClick={() => {
          setSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
          saveSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
        }}
        onKeyDown={handleSidebarResizeKey}
      />
      {!firstText && (
        <section className="chat-panel">
          <header className="chat-header">
            <h1>Текстовые каналы</h1>
            <div className="chat-header-actions">{toolbar}</div>
          </header>
        </section>
      )}
      {textChannels.filter((channel) => effectiveOpenedIds.includes(channel.id)).map((channel) => (
        <TextChannel
          key={channel.id} channel={channel} profile={profile} token={token}
          members={members}
          active={channel.id === effectiveActiveId} disabled={disabled} connection={connection} notifications={notifications}
          toolbar={channel.id === effectiveActiveId ? toolbar : null}
          openProfile={openProfile}
        />
      ))}
      {membersOpen && (
        <>
          <button type="button" className="members-scrim" tabIndex={-1} aria-label="Закрыть панель участников" onClick={closeMembers} />
          <MembersPanel
            self={self} roster={members} loadFailed={loadFailed} connection={connection} snapshot={voice.snapshot}
            stale={voice.stale} close={closeMembers} openProfile={openProfile} selectedId={profileCard?.id}
          />
        </>
      )}
      {profileCard && (
        <ProfileDialog
          key={profileCard.id} id={profileCard.id} anchor={profileCard.anchor}
          activity={profileCard.id === self.id ? activity : presence?.activity.get(profileCard.id) ?? "offline"}
          profile={profile} token={token} connection={connection} close={closeProfile}
          settings={profileCard.id === self.id && !disabled ? () => {
            setSettingsAnchor(profileCard.anchor);
            closeProfile();
          } : undefined}
        />
      )}
      {settingsAnchor && (
        <SettingsDialog
          user={data.user} call={voice.call} view={voice.callView}
          shortcuts={voiceShortcuts} setShortcuts={updateVoiceShortcuts}
          shortcutStorageError={shortcutStorageError}
          onShortcutRecordingChange={setRecordingShortcut}
          contrast={contrast} setContrast={setContrast}
          close={() => {
            setSettingsAnchor(undefined);
            settingsAnchor.focus();
          }}
        />
      )}
      {createKind && isAdmin && (
        <CreateChannelDialog
          key={createKind} initialKind={createKind} profile={profile} token={token}
          onCreated={handleCreatedChannel} close={() => setCreateKind(undefined)}
        />
      )}
      {editingChannel && (
        <EditChannelDialog
          key={editingChannel.id} channel={editingChannel} profile={profile} token={token}
          onUpdated={upsertChannel} onDeleted={handleDeletedChannel}
          close={() => setEditingChannelId(undefined)}
        />
      )}
    </div>
  );
}

export function ServerScreen() {
  const { desktop, data, token, busy, error, notice, initialize, openServer, signOut } = useSession();
  const [background, setBackground] = useState<BackgroundInfo>();
  const [trayError, setTrayError] = useState("");
  const [contrast, setContrast] = useState(() => {
    try { return localStorage.getItem(themeKey) === "contrast"; }
    catch { return false; }
  });
  function chooseTheme(next: boolean) {
    setContrast(next);
    try { localStorage.setItem(themeKey, next ? "contrast" : "forest"); }
    catch { /* The theme is still applied for this session. */ }
  }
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
    <main className="server-page" data-theme={contrast ? "contrast" : undefined}>
      {notice && <p className="notice server-notice" role="status">{notice}</p>}
      {trayError && <p className="error server-notice" role="alert">{trayError}</p>}
      <ChannelWorkspace
        data={data} profile={desktop.profile} token={token} disabled={busy}
        trayAvailable={background?.tray_available} hide={hide} signOut={signOut}
        contrast={contrast} setContrast={chooseTheme}
      />
      <ToastViewport />
    </main>
  );
}
