import { ArrowDownToLine, CodeXml, Ellipsis, HardDrive, Mic, Palette, Users, Volume2, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { FormEvent } from "react";
import { HttpError } from "../api/client";
import { Button } from "../components/ui/button";
import { Switch } from "../components/ui/switch";
import { showToast } from "../components/ui/toast";
import type { AccountProfile, BackgroundInfo, Channel, UpdateProfileRequest, VoiceShortcuts } from "../generated/protocol";
import { backgroundInfo, openDevtools, setCloseToTray } from "../native/desktop";
import type { AppUpdater } from "./app-updater";
import { AppearanceControls } from "./appearance/appearance-controls";
import type { AppearanceSectionId } from "./appearance/appearance-model";
import { clearLocalCache, localCacheSize } from "./local-cache";
import type { CacheKind } from "./local-cache";
import { avatarImageCache, messageImageCache } from "./message-image-cache";
import { NotificationAndSoundControls } from "./notification-controls";
import { ProfileFields } from "./profile-fields";
import { ServerAvatar } from "./server-avatar";
import { useSession } from "./session";
import type { SoundEffects } from "./sound-effects";
import { UpdateControls } from "./update-controls";
import { AudioControls } from "./voice/audio-controls";
import type { VoiceCall } from "./voice/call";

const sections = {
  profile: { title: "Профиль", description: "Аватар, имя, статус и описание для участников сервера", Icon: Users },
  voice: { title: "Голос", description: "Устройства ввода и вывода, громкость и шумоподавление", Icon: Mic },
  sounds: { title: "Звуки и уведомления", description: "Поведение уведомлений, правила каналов, громкость и звуковые эффекты", Icon: Volume2 },
  appearance: { title: "Внешний вид", description: "Темы, цвета, шрифты, чат, фон и пресеты", Icon: Palette },
  storage: { title: "Память", description: "Кэш приложения на этом устройстве", Icon: HardDrive },
  other: { title: "Прочее", description: "Прочие настройки приложения", Icon: Ellipsis },
  updates: { title: "Обновления", description: "Версия клиента и установка новых сборок", Icon: ArrowDownToLine },
  developer: { title: "Разработчик", description: "Инструменты для разработки приложения", Icon: CodeXml },
};
export type SettingsSection = keyof typeof sections;

export const DEFAULT_SETTINGS_SECTION: SettingsSection = "voice";
const LAST_SETTINGS_SECTION_KEY = "xeoncraft.settingsSection";

export function loadLastSettingsSection(): SettingsSection {
  try {
    const saved = localStorage.getItem(LAST_SETTINGS_SECTION_KEY);
    if (saved && Object.hasOwn(sections, saved)) return saved as SettingsSection;
  } catch {
    return DEFAULT_SETTINGS_SECTION;
  }
  return DEFAULT_SETTINGS_SECTION;
}

export function saveLastSettingsSection(section: SettingsSection): void {
  try {
    localStorage.setItem(LAST_SETTINGS_SECTION_KEY, section);
  } catch {
    /* The selection remains available in the current workspace. */
  }
}

type AccountSettings = {
  user: AccountProfile;
  call: VoiceCall;
  view: ReturnType<VoiceCall["getView"]>;
  sounds: SoundEffects;
  textChannels: readonly Channel[];
  customNotificationsAvailable: boolean;
  shortcuts: VoiceShortcuts;
  setShortcuts: (next: VoiceShortcuts) => void;
  shortcutStorageError: boolean;
  onShortcutRecordingChange: (recording: boolean) => void;
  onProfileSaved?: (profile: AccountProfile) => void;
  onCacheCleared: () => void;
};

export function SettingsDialog({
  account,
  updater,
  selectedSection = "updates",
  appearanceTab,
  selectSection,
  close,
}: {
  account?: AccountSettings;
  updater: AppUpdater;
  selectedSection?: SettingsSection;
  appearanceTab?: AppearanceSectionId;
  selectSection?: (section: SettingsSection, options?: { appearanceTab?: AppearanceSectionId }) => void;
  close: () => void;
}) {
  const panel = useRef<HTMLDialogElement>(null);
  const insidePress = useRef(false);
  const isFounder = account?.user.role === "founder";
  const section = !account ? "updates" : selectedSection === "developer" && !isFounder ? "profile" : selectedSection;
  const [busy, setBusy] = useState(false);
  const [recordingShortcut, setRecordingShortcut] = useState(false);
  const updateState = useSyncExternalStore(updater.subscribe, updater.getState);
  const hasUpdate = Boolean(updateState.available);
  const installingUpdate = updateState.phase === "downloading" || updateState.phase === "installing";
  const locked = busy || installingUpdate;
  const { title, description } = sections[section];

  const handleShortcutRecording = (recording: boolean) => {
    setRecordingShortcut(recording);
    account?.onShortcutRecordingChange(recording);
  };

  useEffect(() => {
    const dialog = panel.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  return (
    <dialog ref={panel} className="settings-dialog" aria-labelledby="settings-title" onClose={close}
      onPointerDown={(event) => {
        insidePress.current = event.target !== event.currentTarget;
      }}
      onClick={(event) => {
        const startedInside = insidePress.current;
        insidePress.current = false;
        if (!locked && !startedInside && event.target === event.currentTarget) panel.current?.close();
      }}
      onCancel={(event) => {
        event.stopPropagation();
        if (locked || recordingShortcut) event.preventDefault();
      }}
      onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}>
      <div className="settings-layout">
        <aside className="settings-sidebar">
          <nav aria-label="Настройки">
            <p>Настройки</p>
            {(Object.keys(sections) as SettingsSection[]).map((id) => {
              if (!account && id !== "updates") return null;
              if (id === "developer" && !isFounder) return null;
              const { Icon, title } = sections[id];
              return (
                <button key={id} type="button" aria-pressed={section === id} disabled={locked}
                  onClick={() => selectSection?.(id)}>
                  <Icon size={17} aria-hidden="true" />
                  <span>{title}</span>
                  {id === "updates" && hasUpdate && (
                    <span className="settings-nav-dot" aria-label="Доступно обновление" />
                  )}
                </button>
              );
            })}
          </nav>
          {account && (
            <div className="settings-identity">
              <ServerAvatar user={account.user} />
              <div><strong>{account.user.display_name}</strong><small>@{account.user.nickname}</small></div>
            </div>
          )}
        </aside>
        <section className="settings-panel">
          <header className="settings-header">
            <div><h1 id="settings-title">{title}</h1><p>{description}</p></div>
            <Button className="access-action" variant="ghost" aria-label="Закрыть настройки" disabled={locked}
              onClick={() => panel.current?.close()}><X size={18} aria-hidden="true" /></Button>
          </header>
          <div className="settings-body">
            {account && (
              <div className="settings-profile-tab" hidden={section !== "profile"}>
                <EditProfile user={account.user} onBusy={setBusy} onProfileSaved={account.onProfileSaved} />
              </div>
            )}
            {account && section === "voice" && (
              <AudioControls
                view={account.view} call={account.call} shortcuts={account.shortcuts} setShortcuts={account.setShortcuts}
                shortcutStorageError={account.shortcutStorageError}
                onShortcutRecordingChange={handleShortcutRecording}
                disabled={account.view.phase !== "idle" && account.view.phase !== "connected"}
              />
            )}
            {account && section === "sounds" && (
              <NotificationAndSoundControls
                sounds={account.sounds}
                textChannels={account.textChannels}
                customNotificationsAvailable={account.customNotificationsAvailable}
                onOpenAppearanceNotifications={() => selectSection?.("appearance", { appearanceTab: "notifications" })}
              />
            )}
            {account && section === "appearance" && (
              <AppearanceControls
                initialTab={appearanceTab}
                customNotificationsAvailable={account.customNotificationsAvailable}
              />
            )}
            {account && section === "storage" && <StorageControls onBusy={setBusy} onCleared={account.onCacheCleared} />}
            {section === "other" && <OtherControls onBusy={setBusy} />}
            {section === "updates" && <UpdateControls updater={updater} />}
            {section === "developer" && <DeveloperControls onBusy={setBusy} />}
          </div>
        </section>
      </div>
    </dialog>
  );
}

const cacheLabels = { history: "История сообщений", image: "Изображения в чате", avatar: "Аватары" };
const formatCacheNumber = new Intl.NumberFormat("ru", { maximumFractionDigits: 1 });

function formatCacheSize(bytes: number) {
  const mib = 1024 * 1024;
  if (bytes >= mib) return `${formatCacheNumber.format(bytes / mib)} МиБ`;
  if (bytes >= 1024) return `${formatCacheNumber.format(bytes / 1024)} КиБ`;
  return `${formatCacheNumber.format(bytes)} Б`;
}

function StorageControls({ onBusy, onCleared }: { onBusy: (busy: boolean) => void; onCleared: () => void }) {
  const [sizes, setSizes] = useState<Record<CacheKind, number>>();
  const [confirming, setConfirming] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const total = sizes && sizes.history + sizes.image + sizes.avatar;

  useEffect(() => {
    let active = true;
    void localCacheSize().then(
      (size) => { if (active) setSizes(size); },
      () => { if (active) setError("Не удалось определить размер кэша."); },
    );
    return () => { active = false; };
  }, []);

  async function clear() {
    setClearing(true);
    onBusy(true);
    setError("");
    setNotice("");
    try {
      await clearLocalCache();
      avatarImageCache.clearReusable();
      messageImageCache.clearReusable();
      onCleared();
      setSizes(await localCacheSize());
      setConfirming(false);
      setNotice("Кэш очищен.");
    } catch {
      setError("Не удалось очистить кэш. Попробуйте ещё раз.");
    } finally {
      setClearing(false);
      onBusy(false);
    }
  }

  return (
    <div className="settings-other">
      <dl className="settings-option-card settings-cache-sizes" aria-label="Размер кэша">
        <div><dt>Всего на устройстве</dt><dd>{total === undefined ? "…" : formatCacheSize(total)}</dd></div>
        {(Object.keys(cacheLabels) as CacheKind[]).map((kind) => (
          <div key={kind}><dt>{cacheLabels[kind]}</dt><dd>{sizes ? formatCacheSize(sizes[kind]) : "…"}</dd></div>
        ))}
      </dl>
      {confirming ? (
        <div className="settings-other">
          <p className="field-hint">Локальные копии для всех серверов и аккаунтов будут удалены. Сообщения и вложения по-прежнему доступны на сервере.</p>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => void clear()} disabled={clearing}>{clearing ? "Очищаем…" : "Очистить кэш на устройстве"}</Button>
            <Button variant="ghost" onClick={() => setConfirming(false)} disabled={clearing}>Отмена</Button>
          </div>
        </div>
      ) : <Button className="self-start justify-self-start" variant="ghost" onClick={() => setConfirming(true)} disabled={total === 0}>Очистить кэш…</Button>}
      {notice && <p className="field-hint" role="status">{notice}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

function OtherControls({ onBusy }: { onBusy: (busy: boolean) => void }) {
  const [background, setBackground] = useState<BackgroundInfo>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void backgroundInfo().then(
      (info) => { if (active) setBackground(info); },
      () => { if (active) setError("Не удалось загрузить настройку трея."); },
    );
    return () => { active = false; };
  }, []);

  async function change(enabled: boolean) {
    if (!background?.tray_available || saving) return;
    setSaving(true);
    onBusy(true);
    setError("");
    try {
      await setCloseToTray(enabled);
      setBackground({ ...background, close_to_tray: enabled });
    } catch {
      setError("Не удалось сохранить настройку трея.");
    } finally {
      setSaving(false);
      onBusy(false);
    }
  }

  return (
    <div className="settings-other">
      <fieldset className="settings-options settings-option-card" aria-label="Закрытие окна" disabled={saving || !background?.tray_available}>
        <label className="settings-option-switch">
          <span>Сворачивать xeoncraft в трей при закрытии</span>
          <Switch
            checked={Boolean(background?.close_to_tray)}
            onChange={(event) => void change(event.currentTarget.checked)}
          />
        </label>
      </fieldset>
      {background && !background.tray_available && <p className="field-hint">Системный трей недоступен.</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

function DeveloperControls({ onBusy }: { onBusy: (busy: boolean) => void }) {
  const enabled = useSession((state) => Boolean(state.desktop?.devtools_enabled));
  const toggleDevtools = useSession((state) => state.toggleDevtools);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function toggle() {
    setPending(true);
    onBusy(true);
    setError("");
    try {
      await toggleDevtools();
    } catch {
      setError("Не удалось изменить настройку инструментов разработчика.");
    } finally {
      setPending(false);
      onBusy(false);
    }
  }

  return (
    <fieldset className="settings-options" aria-label="Инструменты разработчика" disabled={pending}>
      <p className="field-hint mb-2">
        Изменение настройки перезагрузит интерфейс и завершит активный звонок.
      </p>
      <div className="settings-option-row">
        <Button type="button" variant="ghost" role="switch" aria-checked={enabled}
          aria-label="Инструменты разработчика" onClick={() => void toggle()}>
          {enabled ? "Включены" : "Выключены"}
        </Button>
        {enabled && (
          <Button type="button" variant="ghost" onClick={() => {
            setError("");
            void openDevtools().catch(() => setError("Не удалось открыть DevTools."));
          }}>Открыть DevTools</Button>
        )}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </fieldset>
  );
}

function EditProfile({ user, onBusy, onProfileSaved }: {
  user: AccountProfile;
  onBusy: (busy: boolean) => void;
  onProfileSaved?: (profile: AccountProfile) => void;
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
    setError("");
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
      const updated = await save(values);
      if (updated) onProfileSaved?.(updated);
      setDraft({});
      showToast("Успешно сохранено");
    } catch (failure) {
      setError(
        failure instanceof HttpError && failure.code === "INVALID_AVATAR"
          ? "Сервер отклонил изображение. Выберите другой файл."
          : "Не удалось сохранить профиль. Проверьте поля и повторите.",
      );
    } finally {
      setSaving(false);
      onBusy(false);
    }
  }

  return (
    <form className="settings-profile-form" onSubmit={submit}>
      <ProfileFields
        user={user} nickname={user.nickname} value={values} onChange={edit}
        onPending={(pending) => { setPreparingAvatar(pending); onBusy(pending); }}
        disabled={saving || preparingAvatar}
      />
      {error && <p className="error" role="alert">{error}</p>}
      <footer>
        <span>Постоянный ник · @{user.nickname}</span>
        <Button type="submit" disabled={saving || preparingAvatar}>
          {saving ? "Сохраняем…" : "Сохранить"}
        </Button>
      </footer>
    </form>
  );
}
