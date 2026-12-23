import { ArrowDownToLine, CodeXml, Mic, Settings, Users, Volume2, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { FormEvent } from "react";
import { HttpError } from "../api/client";
import { Button } from "../components/ui/button";
import { showToast } from "../components/ui/toast";
import type { AccountProfile, UpdateProfileRequest, VoiceShortcuts } from "../generated/protocol";
import { openDevtools } from "../native/desktop";
import type { AppUpdater } from "./app-updater";
import { ProfileFields } from "./profile-fields";
import { ServerAvatar } from "./server-avatar";
import { useSession } from "./session";
import { SoundControls } from "./sound-controls";
import type { SoundEffects } from "./sound-effects";
import { UpdateControls } from "./update-controls";
import { AudioControls } from "./voice/audio-controls";
import type { VoiceCall } from "./voice/call";

const sections = {
  profile: { title: "Профиль", description: "Аватар, имя, статус и описание для участников сервера", Icon: Users },
  voice: { title: "Голос", description: "Устройства ввода и вывода, громкость и шумоподавление", Icon: Mic },
  sounds: { title: "Звуки", description: "Громкость звуковых эффектов интерфейса и уведомлений", Icon: Volume2 },
  appearance: { title: "Внешний вид", description: "Тема оформления", Icon: Settings },
  updates: { title: "Обновления", description: "Версия клиента и установка новых сборок", Icon: ArrowDownToLine },
  developer: { title: "Разработчик", description: "Инспектор разметки интерфейса", Icon: CodeXml },
};
export type SettingsSection = keyof typeof sections;

export function SettingsDialog({
  user, call, view, sounds, updater, shortcuts, setShortcuts, shortcutStorageError, onShortcutRecordingChange, contrast, setContrast,
  initialSection = "profile", onProfileSaved, close,
}: {
  user: AccountProfile;
  call: VoiceCall;
  view: ReturnType<VoiceCall["getView"]>;
  sounds: SoundEffects;
  updater: AppUpdater;
  shortcuts: VoiceShortcuts;
  setShortcuts: (next: VoiceShortcuts) => void;
  shortcutStorageError: boolean;
  onShortcutRecordingChange: (recording: boolean) => void;
  contrast: boolean;
  setContrast: (contrast: boolean) => void;
  initialSection?: SettingsSection;
  onProfileSaved?: (profile: AccountProfile) => void;
  close: () => void;
}) {
  const panel = useRef<HTMLDialogElement>(null);
  const insidePress = useRef(false);
  const [selectedSection, setSection] = useState<SettingsSection>(initialSection);
  const isFounder = user.role === "founder";
  const section = selectedSection === "developer" && !isFounder ? "profile" : selectedSection;
  const [busy, setBusy] = useState(false);
  const [recordingShortcut, setRecordingShortcut] = useState(false);
  const updateState = useSyncExternalStore(updater.subscribe, updater.getState);
  const hasUpdate = Boolean(updateState.available);
  const installingUpdate = updateState.phase === "downloading" || updateState.phase === "installing";
  const locked = busy || installingUpdate;
  const { title, description } = sections[section];

  const handleShortcutRecording = (recording: boolean) => {
    setRecordingShortcut(recording);
    onShortcutRecordingChange(recording);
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
              if (id === "developer" && !isFounder) return null;
              const { Icon, title } = sections[id];
              return (
                <button key={id} type="button" aria-pressed={section === id} disabled={locked}
                  onClick={() => setSection(id)}>
                  <Icon size={17} aria-hidden="true" />
                  <span>{title}</span>
                  {id === "updates" && hasUpdate && (
                    <span className="settings-nav-dot" aria-label="Доступно обновление" />
                  )}
                </button>
              );
            })}
          </nav>
          <div className="settings-identity">
            <ServerAvatar user={user} />
            <div><strong>{user.display_name}</strong><small>@{user.nickname}</small></div>
          </div>
        </aside>
        <section className="settings-panel">
          <header className="settings-header">
            <div><h1 id="settings-title">{title}</h1><p>{description}</p></div>
            <Button className="access-action" variant="ghost" aria-label="Закрыть настройки" disabled={locked}
              onClick={() => panel.current?.close()}><X size={18} aria-hidden="true" /></Button>
          </header>
          <div className="settings-body">
            <div className="settings-profile-tab" hidden={section !== "profile"}>
              <EditProfile user={user} onBusy={setBusy} onProfileSaved={onProfileSaved} />
            </div>
            {section === "voice" && (
              <AudioControls
                view={view} call={call} shortcuts={shortcuts} setShortcuts={setShortcuts}
                shortcutStorageError={shortcutStorageError}
                onShortcutRecordingChange={handleShortcutRecording}
                disabled={view.phase !== "idle" && view.phase !== "connected"}
              />
            )}
            {section === "sounds" && <SoundControls sounds={sounds} />}
            {section === "appearance" && (
              <fieldset className="settings-options theme-options">
                <legend>Тема оформления</legend>
                <div className="settings-option-row">
                  <Button variant="ghost" aria-pressed={!contrast} onClick={() => setContrast(false)}>
                    <span aria-hidden="true" />Тёмная · Лес
                  </Button>
                  <Button variant="ghost" aria-pressed={contrast} onClick={() => setContrast(true)}>
                    <span aria-hidden="true" />Контрастная
                  </Button>
                </div>
              </fieldset>
            )}
            {section === "updates" && <UpdateControls updater={updater} />}
            {section === "developer" && <DeveloperControls onBusy={setBusy} />}
          </div>
        </section>
      </div>
    </dialog>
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
    <fieldset className="settings-options" disabled={pending}>
      <legend>Инструменты разработчика</legend>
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
