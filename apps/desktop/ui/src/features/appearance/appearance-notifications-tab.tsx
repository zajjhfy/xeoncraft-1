import { Bell, RotateCcw, X } from "lucide-react";
import { useState } from "react";
import type { CSSProperties } from "react";
import { Switch } from "../../components/ui/switch";
import { showToast } from "../../components/ui/toast";
import {
  formatPrivateNotificationText,
  sendTestNotification,
} from "../chat-notifications";
import { useNotificationSettingsStore } from "../notification-settings";
import { resolveEffectivePalette } from "./appearance-color";
import {
  FONT_FAMILY_MAP,
  MAX_NOTIFICATION_OPACITY,
  MAX_NOTIFICATION_WIDTH,
  MIN_NOTIFICATION_OPACITY,
  MIN_NOTIFICATION_WIDTH,
  NOTIFICATION_OPACITY_STEP,
  NOTIFICATION_WIDTH_STEP,
  RADIUS_PRESET_MAP,
  type NotificationAnimationStyle,
  type NotificationLayoutStyle,
} from "./appearance-model";
import { useAppearanceStore } from "./appearance-store";

function hexToRgba(hex: string, alphaPercent: number): string {
  const clean = hex.replace("#", "");
  if (clean.length !== 6) return hex;
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${(alphaPercent / 100).toFixed(2)})`;
}

function NotificationPreviewCard({
  category,
  authorName,
  channelName,
  body,
  avatarInitial,
  avatarTone,
  privateMode,
  progressPercent,
}: {
  category: "message" | "mention" | "reply";
  authorName: string;
  channelName: string;
  body: string;
  avatarInitial: string;
  avatarTone: number;
  privateMode: boolean;
  progressPercent: number;
}) {
  const config = useAppearanceStore((state) => state.config);
  const systemPrefersDark = useAppearanceStore((state) => state.systemPrefersDark);
  const palette = resolveEffectivePalette(config, systemPrefersDark);
  const font = FONT_FAMILY_MAP.get(config.fontFamily) ?? FONT_FAMILY_MAP.get("golos")!;
  const radius = RADIUS_PRESET_MAP.get(config.radiusPreset) ?? RADIUS_PRESET_MAP.get("standard")!;

  const isPriority = category !== "message";
  const highlight = isPriority && config.notificationHighlightMentions;
  const accentColor = category === "mention"
    ? palette.base.accent
    : category === "reply"
      ? palette.base.warning
      : palette.base.border;
  const effectiveBarColor = highlight ? accentColor : palette.base.border;
  const badgeText = category === "mention" ? "Упоминание" : category === "reply" ? "Ответ" : null;
  const compact = config.notificationLayout === "compact";
  const displayBody = privateMode ? formatPrivateNotificationText(category, channelName) : body;

  const cardStyle = {
    width: `min(100%, ${config.notificationWidth}px)`,
    backgroundColor: hexToRgba(palette.base.surface, config.notificationOpacity),
    borderColor: highlight ? effectiveBarColor : palette.base.border,
    borderRadius: `${radius.card}px`,
    fontFamily: font.stack,
    color: palette.base.text,
    "--notif-accent-color": effectiveBarColor,
    "--notif-progress-color": highlight ? effectiveBarColor : palette.base.accent,
    "--notif-badge-radius": `${radius.badge}px`,
    "--notif-badge-bg": highlight ? effectiveBarColor : palette.base.raised,
    "--notif-badge-fg": highlight ? palette.derived.ink : palette.base.text,
    "--notif-body-color": palette.derived.body,
    "--notif-muted-color": palette.base.muted,
    "--notif-raised-color": palette.base.raised,
    "--notif-border-color": palette.base.border,
  } as CSSProperties;

  return (
    <div
      className="notification-preview-card"
      data-layout={config.notificationLayout}
      data-accent-bar={config.notificationAccentBar ? "true" : "false"}
      data-avatar-shape={config.avatarShape}
      style={cardStyle}
    >
      {config.notificationAccentBar && <span className="notification-preview-bar" aria-hidden="true" />}
      <div className="notification-preview-content">
        {config.notificationShowAvatar && (
          <span className="notification-preview-avatar" data-avatar-tone={avatarTone} aria-hidden="true">
            {avatarInitial}
          </span>
        )}
        <div className="notification-preview-main">
          <div className="notification-preview-header">
            <span className="notification-preview-titles">
              <strong>{authorName}</strong>
              <span className="notification-preview-channel">#{channelName}</span>
            </span>
            {badgeText && <span className="notification-preview-badge">{badgeText}</span>}
            <span className="notification-preview-close" aria-hidden="true"><X size={13} /></span>
          </div>
          <p className={compact ? "notification-preview-body is-compact" : "notification-preview-body"}>
            {displayBody}
          </p>
        </div>
      </div>
      {config.notificationShowProgress && (
        <div className="notification-preview-progress" aria-hidden="true">
          <span style={{ width: `${progressPercent}%` }} />
        </div>
      )}
    </div>
  );
}

const ANIMATION_OPTIONS: readonly { id: NotificationAnimationStyle; label: string }[] = [
  { id: "slide", label: "Выезд" },
  { id: "fade", label: "Затухание" },
  { id: "none", label: "Без анимации" },
];

const LAYOUT_OPTIONS: readonly { id: NotificationLayoutStyle; label: string }[] = [
  { id: "standard", label: "Стандартный" },
  { id: "compact", label: "Компактный" },
];

export function NotificationCardsPreview() {
  const hideMessagePreview = useNotificationSettingsStore((state) => state.settings.hideMessagePreview);
  const [priorityKind, setPriorityKind] = useState<"mention" | "reply">("mention");

  return (
    <div className="notification-preview-stage" aria-label="Предпросмотр карточек уведомлений">
      <div className="appearance-group-header">
        <span className="appearance-group-title">Предпросмотр карточек</span>
        <div className="notification-preview-switch" role="group" aria-label="Тип приоритетного примера">
          <button
            type="button"
            className="appearance-link-btn"
            aria-pressed={priorityKind === "mention"}
            onClick={() => setPriorityKind("mention")}
          >
            Упоминание
          </button>
          <button
            type="button"
            className="appearance-link-btn"
            aria-pressed={priorityKind === "reply"}
            onClick={() => setPriorityKind("reply")}
          >
            Ответ
          </button>
        </div>
      </div>
      <div className="notification-preview-stack">
        <NotificationPreviewCard
          category="message"
          authorName="Максим"
          channelName="общий"
          body="Созвонимся сегодня в 21:00 по Москве? Я подготовил сборку."
          avatarInitial="М"
          avatarTone={1}
          privateMode={hideMessagePreview}
          progressPercent={74}
        />
        <NotificationPreviewCard
          category={priorityKind}
          authorName="Анна"
          channelName="разработка"
          body={priorityKind === "mention"
            ? "Привет! Проверь, пожалуйста, новый стиль уведомлений."
            : "Согласна, с таким отступом и акцентом читается намного лучше."}
          avatarInitial="А"
          avatarTone={3}
          privateMode={hideMessagePreview}
          progressPercent={46}
        />
      </div>
      {hideMessagePreview && (
        <p className="field-hint">
          Включён режим приватности: в уведомлениях скрыт текст сообщений.
        </p>
      )}
    </div>
  );
}

export function AppearanceNotificationsTab({
  customNotificationsAvailable = true,
}: {
  customNotificationsAvailable?: boolean;
}) {
  const config = useAppearanceStore((state) => state.config);
  const systemReducedMotion = useAppearanceStore((state) => state.systemReducedMotion);
  const updateConfig = useAppearanceStore((state) => state.updateConfig);
  const resetSection = useAppearanceStore((state) => state.resetSection);
  const [testing, setTesting] = useState(false);

  const reducedMotionActive = config.motionPreference === "reduced"
    || (config.motionPreference === "system" && systemReducedMotion);

  async function triggerTest(kind: "message" | "mention") {
    setTesting(true);
    try {
      await sendTestNotification(kind, { customAvailable: customNotificationsAvailable });
    } catch {
      showToast("Не удалось показать тестовое уведомление", { variant: "error" });
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="appearance-notifications-tab">
      <div className="appearance-group">
        <span className="appearance-group-title">Компоновка и размер</span>
        <div className="appearance-card">
          <div className="notification-control-block">
            <span className="notification-sublabel">Стиль карточки</span>
            <div className="appearance-segmented" role="group" aria-label="Стиль карточки уведомления">
              {LAYOUT_OPTIONS.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={config.notificationLayout === option.id}
                  onClick={() => updateConfig({ notificationLayout: option.id })}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>

          <label className="volume-control">
            <span>Ширина карточки</span>
            <output>{config.notificationWidth} px</output>
            <input
              type="range"
              min={MIN_NOTIFICATION_WIDTH}
              max={MAX_NOTIFICATION_WIDTH}
              step={NOTIFICATION_WIDTH_STEP}
              value={config.notificationWidth}
              onChange={(event) => updateConfig({ notificationWidth: event.currentTarget.valueAsNumber })}
            />
          </label>

          <label className="volume-control">
            <span>Непрозрачность фона</span>
            <output>{config.notificationOpacity}%</output>
            <input
              type="range"
              min={MIN_NOTIFICATION_OPACITY}
              max={MAX_NOTIFICATION_OPACITY}
              step={NOTIFICATION_OPACITY_STEP}
              value={config.notificationOpacity}
              onChange={(event) => updateConfig({ notificationOpacity: event.currentTarget.valueAsNumber })}
            />
          </label>
        </div>
      </div>

      <div className="appearance-group">
        <span className="appearance-group-title">Элементы карточки</span>
        <div className="settings-option-card">
          <label className="settings-option-switch">
            <span>Акцентная полоса слева</span>
            <Switch
              checked={config.notificationAccentBar}
              onChange={(event) => updateConfig({ notificationAccentBar: event.currentTarget.checked })}
            />
          </label>
          <label className="settings-option-switch">
            <span>Выделять упоминания и ответы</span>
            <Switch
              checked={config.notificationHighlightMentions}
              onChange={(event) => updateConfig({ notificationHighlightMentions: event.currentTarget.checked })}
            />
          </label>
          <label className="settings-option-switch">
            <span>Показывать аватар автора</span>
            <Switch
              checked={config.notificationShowAvatar}
              onChange={(event) => updateConfig({ notificationShowAvatar: event.currentTarget.checked })}
            />
          </label>
          <label className="settings-option-switch">
            <span>Индикатор оставшегося времени</span>
            <Switch
              checked={config.notificationShowProgress}
              onChange={(event) => updateConfig({ notificationShowProgress: event.currentTarget.checked })}
            />
          </label>
        </div>
      </div>

      <div className="appearance-group">
        <span className="appearance-group-title">Анимация</span>
        <div className="appearance-card">
          <div className="appearance-segmented" role="group" aria-label="Анимация появления уведомлений">
            {ANIMATION_OPTIONS.map((option) => (
              <button
                key={option.id}
                type="button"
                aria-pressed={config.notificationAnimation === option.id}
                onClick={() => updateConfig({ notificationAnimation: option.id })}
              >
                {option.label}
              </button>
            ))}
          </div>
          {reducedMotionActive && (
            <p className="field-hint">
              Включено уменьшение движения — анимации уведомлений временно отключены.
            </p>
          )}
        </div>
      </div>

      <div className="appearance-group">
        <span className="appearance-group-title">Проверка</span>
        <div className="appearance-card">
          <div className="notification-test-actions">
            <button
              type="button"
              className="appearance-link-btn"
              disabled={testing}
              onClick={() => void triggerTest("message")}
            >
              <Bell size={13} aria-hidden="true" />
              Показать тестовое уведомление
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
              onClick={() => {
                resetSection("notifications");
                showToast("Стиль уведомлений сброшен", { variant: "info" });
              }}
            >
              <RotateCcw size={13} aria-hidden="true" />
              Сбросить стиль уведомлений
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
