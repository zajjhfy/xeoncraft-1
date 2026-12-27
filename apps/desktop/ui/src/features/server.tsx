import { ArrowDownToLine, ArrowRight, BellOff, ChevronDown, Hash, KeyRound, LogOut, Plus, Server, Settings, ShieldCheck, Users } from "lucide-react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, FormEvent, KeyboardEvent, PointerEvent } from "react";
import { createStore } from "zustand";
import { ServerLogo } from "./appearance/server-logo";
import type { AppearanceSectionId } from "./appearance/appearance-model";
import { Button } from "../components/ui/button";
import { HttpError, readProfile } from "../api/client";
import { ChatConnection } from "../api/realtime";
import type {
  AccountProfile, Bootstrap, Channel, ChannelKind, Message, RedeemRequest, ServerProfile, UpdateProfileRequest,
  VoiceShortcuts,
} from "../generated/protocol";
import {
  backgroundInfo, nativeMessage, onOpenNotificationChannel, setVoiceShortcuts, switchServer,
} from "../native/desktop";
import { visibleSelfStatus } from "./activity-status";
import { ActivityLauncherDialog } from "./activities/activity-launcher-dialog";
import { ACTIVITY_REGISTRY } from "./activities/registry";
import { resolvePendingActivityOpen, useActivities } from "./activities/store";
import type { PendingActivityOpen } from "./activities/types";
import { AdminDialog } from "./admin-dialog";
import type { AppUpdater } from "./app-updater";
import { useChannelDirectory } from "./channel-directory";
import { ChannelNotificationMenu } from "./channel-notification-menu";
import { ChatNotifications } from "./chat-notifications";
import { CreateChannelDialog } from "./create-channel-dialog";
import { EditChannelDialog } from "./edit-channel-dialog";
import { useMemberDirectory } from "./member-directory";
import { MembersPanel } from "./members-panel";
import { resolveChannelNotificationMode, useNotificationSettingsStore } from "./notification-settings";
import type { ChannelNotificationMode } from "./notification-settings";
import { ProfileDialog } from "./profile-dialog";
import type { OpenProfile } from "./profile-dialog";
import { ProfileFields } from "./profile-fields";
import { formatUnreadCount, useReadStates } from "./read-states";
import type { ChannelUnreadState } from "./read-states";
import { ServerAvatar } from "./server-avatar";
import { ServerSearch } from "./server-search";
import type { ServerSearchDraft } from "./server-search-model";
import { useSession } from "./session";
import { DEFAULT_SETTINGS_SECTION, loadLastSettingsSection, saveLastSettingsSection, SettingsDialog } from "./settings-dialog";
import type { SettingsSection } from "./settings-dialog";
import {
  clampSidebarWidth, DEFAULT_SIDEBAR_WIDTH, loadMembersWidth, loadSidebarWidth, MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH,
  saveMembersWidth, saveSidebarWidth, SIDEBAR_WIDTH_STEP,
} from "./sidebar-width";
import { SoundEffects } from "./sound-effects";
import { TextChannel } from "./text-channel";
import type { TextChannelDraft, TextChannelJump } from "./text-channel";
import { useTypingTracker } from "./typing";
import { UpdateCompactBanner, UpdateToolbarButton, useTrayUpdateCheck } from "./update-controls";
import { VoiceCallScreen } from "./voice/call-screen";
import { useVoiceRooms, VoiceCallStatus, VoiceChannels, VoiceQuickControls } from "./voice/channels";
import { matchesShortcut, readVoiceShortcuts, saveVoiceShortcuts } from "./voice/shortcuts";
import { resolvePendingWatch } from "./voice/stream-hover-card";
import type { PendingWatch } from "./voice/stream-hover-card";
import { WhatsNewDialog } from "./whats-new-dialog";

const informationSlugs = new Set(["rules", "announcements"]);

function SignIn({ updater }: { updater: AppUpdater }) {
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
    await signIn(request, updater);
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
        <UpdateCompactBanner updater={updater} disabled={disabled} />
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

function TextChannels({
  title, channels, activeId, readStates, channelOverrides, select, onChannelContextMenu, disabled, onCreate, onEdit,
}: {
  title: string;
  channels: Channel[];
  activeId?: string;
  readStates: ReadonlyMap<string, ChannelUnreadState>;
  channelOverrides: Readonly<Record<string, Exclude<ChannelNotificationMode, "inherit">>>;
  select: (id: string) => void;
  onChannelContextMenu: (channel: Channel, x: number, y: number) => void;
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
          {channels.map((channel) => {
            const unreadLabel = formatUnreadCount(readStates.get(channel.id)?.unreadCount ?? 0);
            const muted = resolveChannelNotificationMode(channel.id, channelOverrides) === "muted";
            return (
              <li key={channel.id}>
                <div
                  className="channel-row"
                  data-active={channel.id === activeId ? "true" : undefined}
                  data-unread={unreadLabel ? "true" : undefined}
                  data-muted={muted ? "true" : undefined}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    onChannelContextMenu(channel, event.clientX, event.clientY);
                  }}
                >
                  <button
                    type="button" className="channel-item" aria-pressed={channel.id === activeId}
                    onClick={() => select(channel.id)}
                  >
                    <Hash size={16} aria-hidden="true" />
                    <span className="channel-name">{channel.name}</span>
                    {muted && (
                      <BellOff
                        size={13}
                        className="channel-muted-icon"
                        aria-label="Уведомления канала выключены"
                      />
                    )}
                    {unreadLabel && (
                      <span
                        className="channel-unread-badge"
                        aria-label={`Непрочитанных сообщений: ${unreadLabel}`}
                      >
                        {unreadLabel}
                      </span>
                    )}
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
            );
          })}
        </ul>
      ) : <p className="empty-list">Нет каналов</p>}
    </section>
  );
}

type SettingsModal = { section: SettingsSection; appearanceTab?: AppearanceSectionId; anchor?: HTMLElement };

function ChannelWorkspace({
  data, profile, token, disabled, signOut, updater, settingsModal, setSettingsModal,
}: {
  data: Bootstrap;
  profile: ServerProfile;
  token: string;
  disabled: boolean;
  signOut: () => void;
  updater: AppUpdater;
  settingsModal?: SettingsModal;
  setSettingsModal: (next: SettingsModal | undefined) => void;
}) {
  const expireSession = useSession((state) => state.expireSession);
  const syncUser = useSession((state) => state.syncUser);
  const [connection] = useState(() => new ChatConnection(profile, token, expireSession));
  const [cachedProfiles] = useState(() => new Map<string, AccountProfile>());
  const typing = useTypingTracker(connection, data.user.id);
  const [channelDrafts] = useState(() => new Map<string, TextChannelDraft>());
  const [searchDraft] = useState(() => createStore<ServerSearchDraft | null>(() => null));
  const [searchJump, setSearchJump] = useState<TextChannelJump & { channelId: string }>();
  const jumpNonce = useRef(0);
  const consumeSearchJump = useCallback((nonce: number) => {
    setSearchJump((target) => target?.nonce === nonce ? undefined : target);
  }, []);
  const { channels, upsertChannel, removeChannelById } = useChannelDirectory(data.channels, profile, token, connection);
  const liveReadingChannelsRef = useRef(new Set<string>());
  const isChannelLiveReading = useCallback(
    (channelId: string) => liveReadingChannelsRef.current.has(channelId),
    [],
  );
  const setChannelLiveReading = useCallback((channelId: string, reading: boolean) => {
    if (reading) liveReadingChannelsRef.current.add(channelId);
    else liveReadingChannelsRef.current.delete(channelId);
  }, []);
  const { readStates, markRead } = useReadStates(
    data.channels, data.read_states, data.user.id, profile, token, connection, isChannelLiveReading,
  );
  const firstText = channels.find((channel) => channel.kind === "text");
  const [sounds] = useState(() => new SoundEffects());
  const [customNotificationsAvailable, setCustomNotificationsAvailable] = useState(
    () => /Windows/i.test(navigator.userAgent),
  );
  const [notifications] = useState(() => new ChatNotifications(
    data.user,
    data.channels,
    {
      playSound: () => { void sounds.play("notification"); },
    },
  ));
  const channelOverrides = useNotificationSettingsStore((state) => state.channelOverrides);
  const loadNotificationSettings = useNotificationSettingsStore((state) => state.loadForServer);
  const setChannelNotificationMode = useNotificationSettingsStore((state) => state.setChannelMode);
  const [channelContextMenu, setChannelContextMenu] = useState<{ channel: Channel; x: number; y: number }>();
  const status = useSyncExternalStore(connection.subscribeStatus, connection.getStatus);
  const presence = useSyncExternalStore(connection.subscribePresence, connection.getPresence);
  const updateState = useSyncExternalStore(updater.subscribe, updater.getState);
  const serverMenu = useRef<HTMLDetailsElement>(null);
  const [activeId, setActiveId] = useState(() => data.channels.find((channel) => channel.kind === "text")?.id);
  const [centerView, setCenterView] = useState<"text" | "voice">("text");
  const [openedIds, setOpenedIds] = useState(() => {
    const initial = data.channels.find((channel) => channel.kind === "text");
    return initial ? [initial.id] : [];
  });
  const [membersOpen, setMembersOpen] = useState(() => window.matchMedia("(min-width: 1150px)").matches);
  const [profileCard, setProfileCard] = useState<{ id: string; anchor: HTMLButtonElement }>();
  const [lastSettingsSection, setLastSettingsSection] = useState(loadLastSettingsSection);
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
  const [membersWidth, setMembersWidth] = useState(() => loadMembersWidth());
  const [resizingMembers, setResizingMembers] = useState(false);
  const membersDrag = useRef<{ pointerId: number; startX: number; startWidth: number; latestWidth: number } | null>(null);
  const membersToggle = useRef<HTMLButtonElement>(null);
  const textChannels = channels.filter((channel) => channel.kind === "text");
  const informationChannels = textChannels.filter((channel) => informationSlugs.has(channel.slug));
  const voiceChannels = channels.filter((channel) => channel.kind === "voice");
  const effectiveActiveId = textChannels.some((channel) => channel.id === activeId) ? activeId : firstText?.id;
  const effectiveOpenedIds = effectiveActiveId && !openedIds.includes(effectiveActiveId)
    ? [...openedIds, effectiveActiveId]
    : openedIds;
  const [adminOpen, setAdminOpen] = useState(false);
  const closeAdmin = useCallback(() => setAdminOpen(false), [setAdminOpen]);
  const isAdmin = data.user.role === "founder" || data.user.role === "admin";
  const editingChannel = isAdmin ? channels.find((channel) => channel.id === editingChannelId) : undefined;
  const voice = useVoiceRooms(connection, profile, token, data.user, sounds);
  const activities = useActivities(connection, profile, token, data.user.id, expireSession);
  const [streamFocus, setStreamFocus] = useState<{ channelId: string; streamId: string }>();
  const [activityFocus, setActivityFocus] = useState<{ channelId: string; activityId: string }>();
  const [pendingWatch, setPendingWatch] = useState<PendingWatch | null>(null);
  const [pendingActivityOpen, setPendingActivityOpen] = useState<PendingActivityOpen | null>(null);
  const [launcherOpen, setLauncherOpen] = useState(false);
  const activeVoiceChannel = voice.callView.phase !== "idle" && voice.callView.phase !== "leaving" && voice.callView.channelId
    ? voiceChannels.find((channel) => channel.id === voice.callView.channelId)
    : undefined;
  const voiceChannelId = activeVoiceChannel?.id;
  const viewingVoiceCall = centerView === "voice" && Boolean(activeVoiceChannel);
  if (streamFocus && streamFocus.channelId !== voiceChannelId) {
    setStreamFocus(undefined);
  }
  if (activityFocus && (activityFocus.channelId !== voiceChannelId || !activities.summaries.has(activityFocus.activityId))) {
    setActivityFocus(undefined);
  }
  if (launcherOpen && !activeVoiceChannel) {
    setLauncherOpen(false);
  }
  const setFocusedStreamId = (streamId: string | null) => {
    if (streamId) setActivityFocus(undefined);
    setStreamFocus(streamId && voiceChannelId ? { channelId: voiceChannelId, streamId } : undefined);
  };
  const setFocusedActivityId = (activityId: string | null) => {
    if (activityId) setStreamFocus(undefined);
    setActivityFocus(activityId && voiceChannelId ? { channelId: voiceChannelId, activityId } : undefined);
  };
  if (centerView === "voice" && voice.callView.phase === "idle" && !pendingWatch && !pendingActivityOpen) {
    setCenterView("text");
  }
  const activeTextChannelId = viewingVoiceCall ? undefined : effectiveActiveId;
  const activeChannelIdRef = useRef(activeTextChannelId);
  const textChannelsRef = useRef(textChannels);
  useEffect(() => {
    textChannelsRef.current = textChannels;
  }, [textChannels]);
  const openVoiceCall = useCallback(() => {
    closeProfile();
    membersDrag.current = null;
    setResizingMembers(false);
    setCenterView("voice");
  }, [closeProfile]);
  const handleJoinAndWatch = useCallback((channelId: string, userId: string) => {
    setPendingActivityOpen(null);
    setPendingWatch({ channelId, userId, sawTarget: false });
    openVoiceCall();
    void voice.call.join(channelId);
  }, [openVoiceCall, voice.call, setPendingWatch, setPendingActivityOpen]);
  const handleOpenActivity = useCallback((activityId: string) => {
    const summary = activities.summaries.get(activityId);
    if (!summary) return;
    setStreamFocus(undefined);
    setActivityFocus({ channelId: summary.channel_id, activityId });
    openVoiceCall();
    void activities.open(activityId);
  }, [activities, openVoiceCall, setActivityFocus, setStreamFocus]);
  const handleJoinAndOpenActivity = useCallback((channelId: string, activityId: string) => {
    setPendingWatch(null);
    setPendingActivityOpen({ channelId, activityId, sawChannel: false });
    openVoiceCall();
    void voice.call.join(channelId);
  }, [openVoiceCall, voice.call, setPendingWatch, setPendingActivityOpen]);
  useEffect(() => {
    if (!pendingActivityOpen) return;
    const resolution = resolvePendingActivityOpen(pendingActivityOpen, voice.callView, activities.summaries);
    if (resolution.type === "open") {
      const targetId = resolution.activityId;
      const targetChannel = pendingActivityOpen.channelId;
      const timer = setTimeout(() => {
        setStreamFocus(undefined);
        setActivityFocus({ channelId: targetChannel, activityId: targetId });
        setCenterView("voice");
        setPendingActivityOpen(null);
        void activities.open(targetId);
      }, 0);
      return () => clearTimeout(timer);
    }
    if (resolution.type === "cancel") {
      const timer = setTimeout(() => setPendingActivityOpen(null), 0);
      return () => clearTimeout(timer);
    }
    if (resolution.sawChannel && !pendingActivityOpen.sawChannel) {
      const timer = setTimeout(() => {
        setPendingActivityOpen((prev) => (
          prev && prev.channelId === pendingActivityOpen.channelId && prev.activityId === pendingActivityOpen.activityId
            ? { ...prev, sawChannel: true }
            : prev
        ));
      }, 0);
      return () => clearTimeout(timer);
    }
    if (voice.callView.phase === "connected" && voice.callView.channelId === pendingActivityOpen.channelId) {
      const timer = setTimeout(() => setPendingActivityOpen(null), 8_000);
      return () => clearTimeout(timer);
    }
  }, [activities, pendingActivityOpen, voice.callView]);
  useEffect(() => {
    if (!pendingWatch) return;
    const resolution = resolvePendingWatch(pendingWatch, voice.callView);
    if (resolution.type === "focus") {
      voice.call.setStreamViewing(resolution.stream.id, true);
      const timer = setTimeout(() => {
        setStreamFocus({ channelId: pendingWatch.channelId, streamId: resolution.stream.id });
        setCenterView("voice");
        setPendingWatch(null);
      }, 0);
      return () => clearTimeout(timer);
    }
    if (resolution.type === "cancel") {
      const timer = setTimeout(() => setPendingWatch(null), 0);
      return () => clearTimeout(timer);
    }
    if (resolution.sawTarget && !pendingWatch.sawTarget) {
      const timer = setTimeout(() => {
        setPendingWatch((prev) => (
          prev && prev.channelId === pendingWatch.channelId && prev.userId === pendingWatch.userId
            ? { ...prev, sawTarget: true }
            : prev
        ));
      }, 0);
      return () => clearTimeout(timer);
    }
    if (voice.callView.phase === "connected" && voice.callView.channelId === pendingWatch.channelId) {
      const timer = setTimeout(() => setPendingWatch(null), 8_000);
      return () => clearTimeout(timer);
    }
  }, [pendingWatch, voice.call, voice.callView]);
  const { members, loadFailed, upsertMember } = useMemberDirectory(profile, token, connection);
  const self = members?.get(data.user.id) ?? { ...data.user, status: data.user.status ?? undefined };
  const activity = presence?.ownMode === "invisible" ? "invisible" : presence?.activity.get(self.id) ?? "offline";
  const selfStatus = visibleSelfStatus(self.status, activity);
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
  useEffect(() => {
    sounds.preload();
    return () => { sounds.dispose(); };
  }, [sounds]);
  useEffect(() => {
    activeChannelIdRef.current = activeTextChannelId;
  }, [activeTextChannelId]);
  useEffect(() => {
    const syncVisibility = () => voice.call.setScreenVideoVisible(viewingVoiceCall && !document.hidden);
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => document.removeEventListener("visibilitychange", syncVisibility);
  }, [voice.call, viewingVoiceCall]);
  useEffect(() => notifications.syncChannels(channels), [channels, notifications]);
  useEffect(() => notifications.syncMembers(members), [members, notifications]);
  useEffect(() => {
    loadNotificationSettings(profile.server_id);
  }, [loadNotificationSettings, profile.server_id]);
  useEffect(() => {
    notifications.setCustomAvailable(customNotificationsAvailable);
  }, [customNotificationsAvailable, notifications]);
  useEffect(() => {
    let active = true;
    void backgroundInfo().then(
      (info) => {
        if (active) setCustomNotificationsAvailable(info.custom_notifications_available);
      },
      () => undefined,
    );
    return () => { active = false; };
  }, []);
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    void onOpenNotificationChannel((target) => {
      if (!active) return;
      if (!textChannelsRef.current.some((channel) => channel.id === target.channel_id)) return;
      closeProfile();
      setPendingWatch(null);
      setSearchJump(undefined);
      setCenterView("text");
      setActiveId(target.channel_id);
      setOpenedIds((opened) => (opened.includes(target.channel_id) ? opened : [...opened, target.channel_id]));
    }).then(
      (fn) => {
        if (active) unlisten = fn;
        else fn();
      },
      () => undefined,
    );
    return () => {
      active = false;
      unlisten?.();
    };
  }, [closeProfile]);
  useEffect(() => {
    if (voice.callView.phase !== "idle" && voice.callView.channelId
      && !voiceChannels.some((channel) => channel.id === voice.callView.channelId)) {
      void voice.call.leave();
    }
  }, [voice.call, voice.callView.channelId, voice.callView.phase, voiceChannels]);
  useEffect(() => connection.start(), [connection]);
  useEffect(() => connection.subscribe((update) => {
    if (update.type === "member.deleted") cachedProfiles.delete(update.user_id);
    else if (update.type === "member.updated" && cachedProfiles.has(update.member.id)) {
      if (update.profile) cachedProfiles.set(update.member.id, update.profile);
      else cachedProfiles.delete(update.member.id);
    } else if (update.type === "ready") cachedProfiles.clear();
  }), [cachedProfiles, connection]);
  useEffect(() => connection.subscribe((update) => {
    if (update.type === "message.created") {
      notifications.observe(
        update.message,
        "live",
        connection.getPresence()?.ownMode === "do_not_disturb",
        activeChannelIdRef.current,
      );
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
    setPendingWatch(null);
    setSearchJump(undefined);
    setCenterView("text");
    setActiveId(id);
    setOpenedIds((opened) => opened.includes(id) ? opened : [...opened, id]);
  }
  function jumpToSearchResult(message: Message) {
    if (message.channel_id !== activeTextChannelId) select(message.channel_id);
    else closeProfile();
    setSearchJump({ channelId: message.channel_id, messageId: message.id, nonce: ++jumpNonce.current });
  }
  function handleCreatedChannel(channel: Channel) {
    upsertChannel(channel);
    if (channel.kind === "text") select(channel.id);
  }
  function handleDeletedChannel(channelId: string) {
    removeChannelById(channelId);
    channelDrafts.delete(channelId);
    setOpenedIds((opened) => opened.filter((id) => id !== channelId));
    setActiveId((current) => (current === channelId ? undefined : current));
  }

  function closeMembers() {
    closeProfile();
    membersDrag.current = null;
    setResizingMembers(false);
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

  function startMembersResize(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    membersDrag.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: membersWidth,
      latestWidth: membersWidth,
    };
    setResizingMembers(true);
  }

  function moveMembersResize(event: PointerEvent<HTMLDivElement>) {
    const drag = membersDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const nextWidth = clampSidebarWidth(drag.startWidth + (drag.startX - event.clientX));
    drag.latestWidth = nextWidth;
    setMembersWidth(nextWidth);
  }

  function finishMembersResize(event: PointerEvent<HTMLDivElement>) {
    const drag = membersDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    membersDrag.current = null;
    setResizingMembers(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    saveMembersWidth(drag.latestWidth);
  }

  function handleMembersResizeKey(event: KeyboardEvent<HTMLDivElement>) {
    let nextWidth: number | undefined;
    if (event.key === "ArrowLeft") nextWidth = clampSidebarWidth(membersWidth + SIDEBAR_WIDTH_STEP);
    else if (event.key === "ArrowRight") nextWidth = clampSidebarWidth(membersWidth - SIDEBAR_WIDTH_STEP);
    else if (event.key === "Home") nextWidth = MIN_SIDEBAR_WIDTH;
    else if (event.key === "End") nextWidth = MAX_SIDEBAR_WIDTH;
    if (nextWidth === undefined) return;
    event.preventDefault();
    setMembersWidth(nextWidth);
    saveMembersWidth(nextWidth);
  }

  const workspaceStyle = {
    "--sidebar-width": `${sidebarWidth}px`,
    "--members-width": `${membersWidth}px`,
  } as CSSProperties;
  const showMembersPanel = !viewingVoiceCall && membersOpen;
  const search = (
    <ServerSearch profile={profile} token={token} channels={channels} members={members} store={searchDraft}
      textChannelId={activeTextChannelId} openProfile={openProfile} onJump={jumpToSearchResult} />
  );
  const textToolbar = (
    <>
      <Button
        ref={membersToggle} variant="ghost" className="server-icon" aria-label="Участники" title="Участники"
        aria-expanded={membersOpen} aria-controls={membersOpen ? "server-members" : undefined}
        onClick={() => setMembersOpen((open) => !open)}
      >
        <Users size={17} aria-hidden="true" />
      </Button>
      {search}
    </>
  );

  return (
    <div
      className={showMembersPanel ? "chat-workspace members-open" : "chat-workspace"}
      style={workspaceStyle}
      data-resizing={resizingSidebar || (showMembersPanel && resizingMembers) ? "true" : undefined}
      onKeyDown={(event) => {
        if (event.key === "Escape" && showMembersPanel && !event.nativeEvent.isComposing) closeMembers();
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
        <details ref={serverMenu} className="server-menu">
          <summary aria-label="Меню сервера">
            <ServerLogo size={38} />
            <strong className="server-wordmark">xeoncraft</strong>
            <ChevronDown size={15} aria-hidden="true" />
          </summary>
          <div className="server-menu-actions">
            <p title={profile.origin}>{new URL(profile.origin).host}</p>
            <Button
              variant="ghost"
              className={updateState.available ? "server-menu-update" : undefined}
              disabled={disabled}
              onClick={(event) => {
                if (serverMenu.current) serverMenu.current.open = false;
                closeProfile();
                setSettingsModal({ anchor: event.currentTarget, section: "updates" });
                if (!updateState.available) void updater.check();
              }}
            >
              <ArrowDownToLine size={16} aria-hidden="true" />
              {updateState.available ? `Обновить до v${updateState.available.version}` : "Проверить обновления"}
            </Button>
            {isAdmin && (
              <Button variant="ghost" disabled={disabled} onClick={() => {
                if (serverMenu.current) serverMenu.current.open = false;
                closeProfile();
                setAdminOpen(true);
              }}><ShieldCheck size={16} aria-hidden="true" />Управление сервером</Button>
            )}
            <Button variant="ghost" disabled={disabled} onClick={signOut}>
              <LogOut size={16} aria-hidden="true" />Выйти
            </Button>
          </div>
        </details>
        <UpdateToolbarButton updater={updater} disabled={disabled} />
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
              title="Информация" channels={informationChannels} activeId={activeTextChannelId}
              readStates={readStates} channelOverrides={channelOverrides} select={select}
              onChannelContextMenu={(channel, x, y) => setChannelContextMenu({ channel, x, y })}
              disabled={disabled} onEdit={isAdmin ? (channel) => setEditingChannelId(channel.id) : undefined}
            />
          )}
          <TextChannels
            title="Текстовые каналы" channels={textChannels.filter((channel) => !informationSlugs.has(channel.slug))}
            activeId={activeTextChannelId} readStates={readStates} channelOverrides={channelOverrides}
            select={select}
            onChannelContextMenu={(channel, x, y) => setChannelContextMenu({ channel, x, y })}
            disabled={disabled}
            onCreate={isAdmin ? () => setCreateKind("text") : undefined}
            onEdit={isAdmin ? (channel) => setEditingChannelId(channel.id) : undefined}
          />
          <VoiceChannels
            channels={voiceChannels} voice={voice} profile={profile} token={token} members={members} disabled={disabled}
            selfId={self.id} viewingCall={viewingVoiceCall} onOpenCallScreen={openVoiceCall}
            focusedStreamId={streamFocus?.streamId ?? null} setFocusedStreamId={setFocusedStreamId}
            onJoinAndWatch={handleJoinAndWatch}
            activities={activities.orderedSummaries}
            onOpenActivity={handleOpenActivity}
            onJoinAndOpenActivity={handleJoinAndOpenActivity}
            hoverSuppressed={Boolean(profileCard || settingsModal || adminOpen || createKind || editingChannel || launcherOpen)}
            openProfile={openProfile} closeProfile={closeProfile} profileAnchor={profileCard?.anchor}
            onCreate={isAdmin ? () => setCreateKind("voice") : undefined}
            onEdit={isAdmin ? (channel) => setEditingChannelId(channel.id) : undefined}
          />
        </nav>
        <footer className="sidebar-footer">
          <VoiceCallStatus
            voice={voice}
            channels={voiceChannels}
            disabled={disabled}
            viewingCall={viewingVoiceCall}
            onOpenCallScreen={openVoiceCall}
            activeActivity={activities.myParticipatingSummary && !(viewingVoiceCall && activityFocus?.activityId === activities.myParticipatingSummary.id)
              ? activities.myParticipatingSummary
              : undefined}
            onOpenLauncher={() => {
              closeProfile();
              activities.clearError();
              setLauncherOpen(true);
            }}
            onReturnToActivity={(activityId) => handleOpenActivity(activityId)}
          />
          <div className="server-profile">
            <button
              id="self-profile-trigger"
              type="button"
              className="self-profile-card"
              aria-label="Открыть свой профиль"
              aria-haspopup="dialog"
              aria-expanded={profileCard?.anchor.id === "self-profile-trigger"}
              disabled={disabled}
              onClick={(event) => openProfile(self.id, event.currentTarget)}
            >
              <ServerAvatar user={self} activity={activity} />
              <span className="self-profile-details">
                <strong title={self.display_name}>{self.display_name}</strong>
                {selfStatus && <span className="self-profile-status" title={selfStatus}>{selfStatus}</span>}
              </span>
            </button>
            <div className="profile-actions">
              <VoiceQuickControls
                voice={voice}
                disabled={disabled}
                onOpenSettings={(anchor) => {
                  closeProfile();
                  const section = lastSettingsSection === "developer" && data.user.role !== "founder"
                    ? DEFAULT_SETTINGS_SECTION : lastSettingsSection;
                  setSettingsModal({ anchor, section });
                }}
              />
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
      {viewingVoiceCall && activeVoiceChannel && (
        <VoiceCallScreen
          key={activeVoiceChannel.id}
          channel={activeVoiceChannel}
          voice={voice}
          members={members}
          self={self}
          disabled={disabled}
          toolbar={search}
          focusedStreamId={streamFocus?.streamId ?? null}
          setFocusedStreamId={setFocusedStreamId}
          activities={activities.activitiesForChannel(activeVoiceChannel.id)}
          activityStates={activities.states}
          focusedActivityId={activityFocus?.activityId ?? null}
          setFocusedActivityId={setFocusedActivityId}
          busyActivityIds={activities.busyIds}
          activityError={activities.error}
          onClearActivityError={activities.clearError}
          onOpenActivity={handleOpenActivity}
          onActionActivity={(activityId, action, expectedRevision) => activities.act(activityId, action, expectedRevision)}
          onJoinSeatActivity={(activityId, slot) => activities.joinSeat(activityId, slot)}
          onLeaveActivity={(activityId) => activities.leave(activityId)}
          onCloseActivity={(activityId) => activities.close(activityId)}
          onOpenLauncher={() => {
            closeProfile();
            activities.clearError();
            setLauncherOpen(true);
          }}
          sounds={sounds}
          isAdmin={isAdmin}
          openProfile={openProfile}
          closeProfile={closeProfile}
          profileAnchor={profileCard?.anchor}
        />
      )}
      {!viewingVoiceCall && !firstText && (
        <section className="chat-panel">
          <header className="chat-header">
            <h1>Текстовые каналы</h1>
            <div className="chat-header-actions">{textToolbar}</div>
          </header>
        </section>
      )}
      {textChannels.filter((channel) => effectiveOpenedIds.includes(channel.id)).map((channel) => (
        <TextChannel
          key={channel.id} channel={channel} profile={profile} token={token}
          members={members}
          readState={readStates.get(channel.id)}
          onMarkRead={markRead}
          onLiveReadingChange={setChannelLiveReading}
          drafts={channelDrafts}
          active={!viewingVoiceCall && channel.id === effectiveActiveId} disabled={disabled} connection={connection} notifications={notifications}
          typing={typing}
          toolbar={!viewingVoiceCall && channel.id === effectiveActiveId ? textToolbar : null}
          jumpTarget={searchJump?.channelId === channel.id ? searchJump : undefined}
          onJumpConsumed={consumeSearchJump}
          openProfile={openProfile}
        />
      ))}
      {showMembersPanel && (
        <>
          <button type="button" className="members-scrim" tabIndex={-1} aria-label="Закрыть панель участников" onClick={closeMembers} />
          <div
            className="members-resize-handle"
            role="separator"
            aria-orientation="vertical"
            aria-label="Изменить ширину панели участников"
            aria-controls="server-members"
            aria-valuemin={MIN_SIDEBAR_WIDTH}
            aria-valuemax={MAX_SIDEBAR_WIDTH}
            aria-valuenow={membersWidth}
            tabIndex={0}
            data-resizing={resizingMembers ? "true" : undefined}
            onPointerDown={startMembersResize}
            onPointerMove={moveMembersResize}
            onPointerUp={finishMembersResize}
            onPointerCancel={finishMembersResize}
            onDoubleClick={() => {
              setMembersWidth(DEFAULT_SIDEBAR_WIDTH);
              saveMembersWidth(DEFAULT_SIDEBAR_WIDTH);
            }}
            onKeyDown={handleMembersResizeKey}
          />
          <MembersPanel
            self={self} roster={members} loadFailed={loadFailed} connection={connection} snapshot={voice.snapshot}
            stale={voice.stale} close={closeMembers} openProfile={openProfile} profileAnchor={profileCard?.anchor}
          />
        </>
      )}
      {profileCard && (
        <ProfileDialog
          key={profileCard.id} id={profileCard.id} anchor={profileCard.anchor}
          activity={profileCard.id === self.id ? activity : presence?.activity.get(profileCard.id) ?? "offline"}
          ownActivityMode={profileCard.id === self.id ? presence?.ownMode : undefined}
          onSelectActivityMode={profileCard.id === self.id && !disabled
            ? (mode) => connection.setActivityMode(mode)
            : undefined}
          profile={profile} token={token} connection={connection} cachedProfiles={cachedProfiles} close={closeProfile}
          settings={profileCard.id === self.id && !disabled ? () => {
            setSettingsModal({ anchor: profileCard.anchor, section: "profile" });
            closeProfile();
          } : undefined}
        />
      )}
      {adminOpen && isAdmin && (
        <AdminDialog key={data.user.role} profile={profile} token={token} self={data.user}
          close={closeAdmin} />
      )}
      {!settingsModal && !updateState.menuOpen && (
        <WhatsNewDialog currentVersion={updateState.currentVersion} />
      )}
      {settingsModal && (
        <SettingsDialog
          updater={updater}
          selectedSection={settingsModal.section}
          appearanceTab={settingsModal.appearanceTab}
          selectSection={(section, options) => {
            setLastSettingsSection(section);
            saveLastSettingsSection(section);
            setSettingsModal({ ...settingsModal, section, appearanceTab: options?.appearanceTab });
          }}
          account={{
            user: data.user, call: voice.call, view: voice.callView, sounds,
            textChannels,
            customNotificationsAvailable,
            onCacheCleared: () => cachedProfiles.clear(),
            shortcuts: voiceShortcuts, setShortcuts: updateVoiceShortcuts, shortcutStorageError,
            onShortcutRecordingChange: setRecordingShortcut,
            onProfileSaved: (updated) => upsertMember({
              id: updated.id,
              display_name: updated.display_name,
              nickname: updated.nickname,
              avatar_id: updated.avatar_id,
              status: updated.status ?? undefined,
            }),
          }}
          close={() => {
            const { anchor } = settingsModal;
            setSettingsModal(undefined);
            anchor?.focus();
          }}
        />
      )}
      {channelContextMenu && (
        <ChannelNotificationMenu
          channel={channelContextMenu.channel}
          currentMode={resolveChannelNotificationMode(channelContextMenu.channel.id, channelOverrides)}
          x={channelContextMenu.x}
          y={channelContextMenu.y}
          onSelectMode={(mode) => setChannelNotificationMode(channelContextMenu.channel.id, mode)}
          onEditChannel={isAdmin ? () => setEditingChannelId(channelContextMenu.channel.id) : undefined}
          close={() => setChannelContextMenu(undefined)}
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
      {launcherOpen && activeVoiceChannel && (
        <ActivityLauncherDialog
          channelName={activeVoiceChannel.name}
          channelActivities={activities.activitiesForChannel(activeVoiceChannel.id)}
          mySeatedActivity={activities.mySeatedActivity}
          creating={activities.creating}
          error={activities.error}
          onClearError={activities.clearError}
          onOpenExisting={(activityId) => handleOpenActivity(activityId)}
          onStart={(kind) => {
            const def = ACTIVITY_REGISTRY[kind];
            void activities.create(activeVoiceChannel.id, kind, def.defaultConfig?.()).then((created) => {
              if (!created) return;
              setLauncherOpen(false);
              setStreamFocus(undefined);
              setActivityFocus({ channelId: created.channel_id, activityId: created.id });
              openVoiceCall();
            });
          }}
          close={() => setLauncherOpen(false)}
        />
      )}
      {voice.callView.screenSharePickerOpen && (
        <div className="native-modal-backdrop" aria-hidden="true" />
      )}
    </div>
  );
}

export function ServerScreen({ updater }: { updater: AppUpdater }) {
  const { desktop, data, token, busy, error, notice, initialize, openServer, signOut } = useSession();
  const [settingsModal, setSettingsModal] = useState<SettingsModal>();
  const openUpdateSettings = useCallback(() => {
    const focused = document.activeElement;
    setSettingsModal((previous) => ({
      section: "updates",
      anchor: previous ? previous.anchor : focused instanceof HTMLElement ? focused : undefined,
    }));
  }, []);
  useTrayUpdateCheck(updater, "main", openUpdateSettings);
  useEffect(() => { void initialize(updater); }, [initialize, updater]);
  const updateSettings = settingsModal?.section === "updates" && (
    <SettingsDialog updater={updater} close={() => {
      setSettingsModal(undefined);
      settingsModal.anchor?.focus();
    }} />
  );

  if (!desktop || (token && !data)) {
    return (
      <main className="dialog-page">
        <section className="dialog-card" aria-labelledby="loading-title">
          <UpdateCompactBanner updater={updater} />
          <div className="dialog-icon"><Server size={23} aria-hidden="true" /></div>
          <h1 id="loading-title">{busy ? "Открываем сервер…" : "Сервер недоступен"}</h1>
          {error && <p className="error mt-5" role="alert">{error}</p>}
          {!busy && (
            <div className="mt-5 flex flex-wrap gap-2">
              <Button onClick={() => { void (desktop ? openServer(updater) : initialize(updater)); }}>Повторить</Button>
              {token && <Button variant="ghost" onClick={signOut}>Выйти</Button>}
            </div>
          )}
        </section>
        {updateSettings}
      </main>
    );
  }
  if (!data || !token) return <><SignIn updater={updater} />{updateSettings}</>;

  return (
    <main className="server-page">
      {notice && <p className="notice server-notice" role="status">{notice}</p>}
      <ChannelWorkspace
        key={JSON.stringify([desktop.profile.origin, desktop.profile.server_id, data.user.id])}
        data={data} profile={desktop.profile} token={token} disabled={busy}
        signOut={signOut}
        updater={updater}
        settingsModal={settingsModal} setSettingsModal={setSettingsModal}
      />
    </main>
  );
}
