import { ArrowRight, Bell, ChevronDown, RotateCcw } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import type { KeyboardEvent } from "react";
import { Switch } from "../components/ui/switch";
import { showToast } from "../components/ui/toast";
import type { Channel } from "../generated/protocol";
import { sendTestNotification } from "./chat-notifications";
import {
  MAX_NOTIFICATION_DURATION_SECONDS,
  MAX_NOTIFICATION_MAX_VISIBLE,
  MIN_NOTIFICATION_DURATION_SECONDS,
  MIN_NOTIFICATION_MAX_VISIBLE,
  resolveChannelNotificationMode,
  useNotificationSettingsStore,
  type ChannelNotificationMode,
  type DndNotificationBehavior,
  type GlobalNotificationMode,
  type NotificationCorner,
  type NotificationMonitorTarget,
} from "./notification-settings";
import { SoundControls } from "./sound-controls";
import type { SoundEffects } from "./sound-effects";

type SubTab = "notifications" | "sounds";

const SUB_TABS: readonly { id: SubTab; label: string }[] = [
  { id: "notifications", label: "Уведомления" },
  { id: "sounds", label: "Звуки" },
];

const GLOBAL_MODES: readonly { id: GlobalNotificationMode; label: string }[] = [
  { id: "all", label: "Все сообщения" },
  { id: "mentions_and_replies", label: "Упоминания и ответы" },
  { id: "off", label: "Выключены" },
];

const DND_MODES: readonly { id: DndNotificationBehavior; label: string }[] = [
  { id: "suppress_all", label: "Подавлять все" },
  { id: "mentions_and_replies", label: "Пропускать упоминания и ответы" },
];

const CORNERS: readonly { id: NotificationCorner; label: string; aria: string }[] = [
  { id: "top_left", label: "↖", aria: "Верхний левый угол" },
  { id: "top_right", label: "↗", aria: "Верхний правый угол" },
  { id: "bottom_left", label: "↙", aria: "Нижний левый угол" },
  { id: "bottom_right", label: "↘", aria: "Нижний правый угол" },
];

const MONITORS: readonly { id: NotificationMonitorTarget; label: string }[] = [
  { id: "primary", label: "Основной монитор" },
  { id: "app_window", label: "Монитор с окном Xeoncraft" },
];

export const CHANNEL_NOTIFICATION_OPTIONS: readonly { id: ChannelNotificationMode; label: string }[] = [
  { id: "inherit", label: "По умолчанию" },
  { id: "all", label: "Все" },
  { id: "mentions_and_replies", label: "Упоминания и ответы" },
  { id: "muted", label: "Без уведомлений" },
];

export function NotificationAndSoundControls({
  sounds,
  textChannels,
  customNotificationsAvailable,
  onOpenAppearanceNotifications,
}: {
  sounds: SoundEffects;
  textChannels: readonly Channel[];
  customNotificationsAvailable: boolean;
  onOpenAppearanceNotifications: () => void;
}) {
  const [activeTab, setActiveTab] = useState<SubTab>("notifications");

  function onTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % SUB_TABS.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + SUB_TABS.length) % SUB_TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = SUB_TABS.length - 1;
    if (nextIndex === undefined) return;
    event.preventDefault();
    const nextTab = SUB_TABS[nextIndex];
    setActiveTab(nextTab.id);
    document.getElementById(`sounds-subtab-${nextTab.id}`)?.focus();
  }

  return (
    <div className="notification-sound-shell">
      <div className="appearance-tabs" role="tablist" aria-label="Разделы звуков и уведомлений">
        {SUB_TABS.map((tab, index) => (
          <button
            key={tab.id}
            id={`sounds-subtab-${tab.id}`}
            type="button"
            role="tab"
            className="appearance-tab"
            aria-selected={activeTab === tab.id}
            aria-controls={`sounds-subpanel-${tab.id}`}
            tabIndex={activeTab === tab.id ? 0 : -1}
            onClick={() => setActiveTab(tab.id)}
            onKeyDown={(event) => onTabKeyDown(event, index)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === "notifications" && (
        <div
          id="sounds-subpanel-notifications"
          role="tabpanel"
          aria-labelledby="sounds-subtab-notifications"
        >
          <NotificationBehaviorControls
            sounds={sounds}
            textChannels={textChannels}
            customNotificationsAvailable={customNotificationsAvailable}
            onOpenSoundsTab={() => setActiveTab("sounds")}
            onOpenAppearanceNotifications={onOpenAppearanceNotifications}
          />
        </div>
      )}

      {activeTab === "sounds" && (
        <div
          id="sounds-subpanel-sounds"
          role="tabpanel"
          aria-labelledby="sounds-subtab-sounds"
        >
          <SoundControls sounds={sounds} />
        </div>
      )}
    </div>
  );
}

function NotificationBehaviorControls({
  sounds,
  textChannels,
  customNotificationsAvailable,
  onOpenSoundsTab,
  onOpenAppearanceNotifications,
}: {
  sounds: SoundEffects;
  textChannels: readonly Channel[];
  customNotificationsAvailable: boolean;
  onOpenSoundsTab: () => void;
  onOpenAppearanceNotifications: () => void;
}) {
  const settings = useNotificationSettingsStore((state) => state.settings);
  const channelOverrides = useNotificationSettingsStore((state) => state.channelOverrides);
  const storageError = useNotificationSettingsStore((state) => state.storageError);
  const updateSettings = useNotificationSettingsStore((state) => state.updateSettings);
  const setChannelMode = useNotificationSettingsStore((state) => state.setChannelMode);
  const resetChannelOverrides = useNotificationSettingsStore((state) => state.resetChannelOverrides);

  const soundState = useSyncExternalStore(sounds.subscribe, sounds.getSettings, sounds.getSettings);
  const [testing, setTesting] = useState(false);

  const effectiveMode = customNotificationsAvailable ? settings.deliveryMode : "system";
  const hasChannelOverrides = Object.keys(channelOverrides).length > 0;
  const notificationVolumeMuted = soundState.outputVolume === 0
    || soundState.volumes.master === 0
    || soundState.volumes.effects.notification === 0;

  async function triggerTest(category: "message" | "mention") {
    setTesting(true);
    try {
      await sendTestNotification(category, { customAvailable: customNotificationsAvailable });
    } catch {
      showToast("Не удалось показать тестовое уведомление", { variant: "error" });
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="notification-settings">
      {storageError && (
        <p className="error" role="alert">
          Не удалось сохранить настройки уведомлений в хранилище браузера.
        </p>
      )}

      <div className="appearance-group">
        <span className="appearance-group-title">Тип уведомлений</span>
        <div className="appearance-card">
          <div className="appearance-segmented" role="group" aria-label="Тип уведомлений">
            <button
              type="button"
              aria-pressed={effectiveMode === "custom"}
              disabled={!customNotificationsAvailable}
              onClick={() => updateSettings({ deliveryMode: "custom" })}
            >
              Кастомные (Xeoncraft)
            </button>
            <button
              type="button"
              aria-pressed={effectiveMode === "system"}
              onClick={() => updateSettings({ deliveryMode: "system" })}
            >
              Системные (ОС)
            </button>
          </div>
          {!customNotificationsAvailable && (
            <p className="field-hint">
              Кастомные уведомления Xeoncraft доступны только на Windows. На этой системе используются системные уведомления ОС.
            </p>
          )}
        </div>
      </div>

      <div className="appearance-group">
        <span className="appearance-group-title">Фильтрация событий</span>
        <div className="appearance-card">
          <div className="appearance-segmented" role="group" aria-label="Глобальный режим уведомлений">
            {GLOBAL_MODES.map((mode) => (
              <button
                key={mode.id}
                type="button"
                aria-pressed={settings.globalMode === mode.id}
                onClick={() => updateSettings({ globalMode: mode.id })}
              >
                {mode.label}
              </button>
            ))}
          </div>
          <div className="notification-control-block">
            <span className="notification-sublabel">В режиме «Не беспокоить»</span>
            <div className="appearance-segmented" role="group" aria-label="Поведение в режиме Не беспокоить">
              {DND_MODES.map((mode) => (
                <button
                  key={mode.id}
                  type="button"
                  aria-pressed={settings.dndBehavior === mode.id}
                  onClick={() => updateSettings({ dndBehavior: mode.id })}
                >
                  {mode.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      <div className="appearance-group">
        <div className="appearance-group-header">
          <span className="appearance-group-title">Условия показа и приватность</span>
          <button type="button" className="appearance-link-btn" onClick={onOpenSoundsTab}>
            Настроить звук уведомления
            <ArrowRight size={12} aria-hidden="true" />
          </button>
        </div>
        <div className="settings-option-card">
          <label className="settings-option-switch">
            <span>Показывать уведомления из других каналов при открытом окне</span>
            <Switch
              checked={settings.showInOtherChannelsWhenFocused}
              onChange={(event) => updateSettings({ showInOtherChannelsWhenFocused: event.currentTarget.checked })}
            />
          </label>
          <label className="settings-option-switch">
            <span>Скрывать текст сообщений в уведомлениях</span>
            <Switch
              checked={settings.hideMessagePreview}
              onChange={(event) => updateSettings({ hideMessagePreview: event.currentTarget.checked })}
            />
          </label>
          <label className="settings-option-switch">
            <span>Звук уведомлений</span>
            <Switch
              checked={settings.soundEnabled}
              onChange={(event) => updateSettings({ soundEnabled: event.currentTarget.checked })}
            />
          </label>
        </div>
        {settings.soundEnabled && notificationVolumeMuted && (
          <p className="field-hint">Громкость звука уведомления установлена на 0%.</p>
        )}
      </div>

      {effectiveMode === "custom" && (
        <div className="appearance-group">
          <span className="appearance-group-title">Расположение и стек</span>
          <div className="appearance-card">
            <div className="notification-position-row">
              <div className="notification-control-block">
                <span className="notification-sublabel">Угол экрана</span>
                <div className="notification-corner-grid" role="group" aria-label="Угол экрана для уведомлений">
                  {CORNERS.map((corner) => (
                    <button
                      key={corner.id}
                      type="button"
                      className="notification-corner-btn"
                      aria-label={corner.aria}
                      aria-pressed={settings.position === corner.id}
                      onClick={() => updateSettings({ position: corner.id })}
                    >
                      <span className="notification-corner-pill" aria-hidden="true">{corner.label}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="notification-control-block notification-monitor-field">
                <span className="notification-sublabel">Монитор</span>
                <div className="appearance-segmented" role="group" aria-label="Выбор монитора">
                  {MONITORS.map((monitor) => (
                    <button
                      key={monitor.id}
                      type="button"
                      aria-pressed={settings.monitor === monitor.id}
                      onClick={() => updateSettings({ monitor: monitor.id })}
                    >
                      {monitor.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <label className="volume-control">
              <span>Длительность показа</span>
              <output>{settings.durationSeconds} с</output>
              <input
                type="range"
                min={MIN_NOTIFICATION_DURATION_SECONDS}
                max={MAX_NOTIFICATION_DURATION_SECONDS}
                step={1}
                value={settings.durationSeconds}
                onChange={(event) => updateSettings({ durationSeconds: event.currentTarget.valueAsNumber })}
              />
            </label>

            <label className="volume-control">
              <span>Максимум видимых уведомлений</span>
              <output>{settings.maxVisible}</output>
              <input
                type="range"
                min={MIN_NOTIFICATION_MAX_VISIBLE}
                max={MAX_NOTIFICATION_MAX_VISIBLE}
                step={1}
                value={settings.maxVisible}
                onChange={(event) => updateSettings({ maxVisible: event.currentTarget.valueAsNumber })}
              />
            </label>
          </div>
        </div>
      )}

      <div className="appearance-group">
        <span className="appearance-group-title">Проверка и внешний вид</span>
        <div className="appearance-card">
          <div className="notification-test-actions">
            <button
              type="button"
              className="appearance-link-btn"
              disabled={testing}
              onClick={() => void triggerTest("message")}
            >
              <Bell size={13} aria-hidden="true" />
              Тестовое уведомление
            </button>
            <button
              type="button"
              className="appearance-link-btn"
              disabled={testing}
              onClick={() => void triggerTest("mention")}
            >
              <Bell size={13} aria-hidden="true" />
              Тест упоминания
            </button>
            <button
              type="button"
              className="appearance-link-btn"
              onClick={onOpenAppearanceNotifications}
            >
              Настроить внешний вид карточек
              <ArrowRight size={13} aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>

      <div className="appearance-group">
        <div className="appearance-group-header">
          <span className="appearance-group-title">Текстовые каналы</span>
          {hasChannelOverrides && (
            <button
              type="button"
              className="appearance-link-btn"
              onClick={resetChannelOverrides}
            >
              <RotateCcw size={12} aria-hidden="true" />
              Сбросить
            </button>
          )}
        </div>
        <div className="appearance-card">
          {textChannels.length > 0 ? (
            <div className="notification-channel-list">
              {textChannels.map((channel) => {
                const mode = resolveChannelNotificationMode(channel.id, channelOverrides);
                return (
                  <label className="notification-channel-row" key={channel.id}>
                    <span className="notification-channel-name">#{channel.name}</span>
                    <div className="select-wrap notification-channel-select-wrap">
                      <select
                        className="notification-channel-select"
                        value={mode}
                        aria-label={`Уведомления для канала ${channel.name}`}
                        onChange={(event) => setChannelMode(
                          channel.id,
                          event.currentTarget.value as ChannelNotificationMode,
                        )}
                      >
                        {CHANNEL_NOTIFICATION_OPTIONS.map((option) => (
                          <option key={option.id} value={option.id}>{option.label}</option>
                        ))}
                      </select>
                      <ChevronDown className="select-chevron" size={14} aria-hidden="true" />
                    </div>
                  </label>
                );
              })}
            </div>
          ) : (
            <p className="field-hint">Нет текстовых каналов.</p>
          )}
        </div>
      </div>
    </div>
  );
}
