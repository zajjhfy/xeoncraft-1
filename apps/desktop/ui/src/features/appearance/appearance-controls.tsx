import {
  Check,
  ChevronDown,
  Copy,
  Download,
  ImagePlus,
  Pencil,
  RotateCcw,
  Save,
  Trash2,
  Upload,
} from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { Button } from "../../components/ui/button";
import { showToast } from "../../components/ui/toast";
import type { AppIconId, AppIconPreference } from "../../generated/protocol";
import { getAppIcon, nativeMessage, refreshAppIconShortcuts, saveThemeJson, setAppIcon } from "../../native/desktop";
import { APP_ICON_PRESETS, AppIconGlyph, resolveCustomAppIconColors } from "./app-icon-presets";
import { decodeThemeCode, encodeThemeCode, exportThemeJson, importThemeJson } from "./appearance-codec";
import { pickContrastingInk, resolveEffectivePalette } from "./appearance-color";
import {
  ACCENT_SWATCHES,
  areAppearanceConfigsEqual,
  BACKGROUND_BLUR_STEP,
  BACKGROUND_DIM_STEP,
  CHAT_FONT_SIZE_STEP,
  DARK_PRESETS,
  DEFAULT_APPEARANCE_CONFIG,
  FONT_FAMILIES,
  GLASS_OPACITY_STEP,
  GRADIENT_PRESETS,
  LIGHT_PRESETS,
  MAX_BACKGROUND_BLUR,
  MAX_BACKGROUND_DIM,
  MAX_CHAT_FONT_SIZE,
  MAX_GLASS_OPACITY,
  MAX_LOGO_RADIUS,
  MAX_PRESET_NAME_LENGTH,
  MAX_UI_SCALE,
  MIN_BACKGROUND_BLUR,
  MIN_BACKGROUND_DIM,
  MIN_CHAT_FONT_SIZE,
  MIN_GLASS_OPACITY,
  MIN_UI_SCALE,
  normalizeHexColor,
  PATTERN_PRESETS,
  RADIUS_PRESETS,
  THEME_PRESETS,
  UI_SCALE_STEP,
  type AppearanceSectionId,
  type DarkPresetId,
  type FontFamilyId,
  type LightPresetId,
  type ThemePaletteTokens,
} from "./appearance-model";
import { AppearanceNotificationsTab, NotificationCardsPreview } from "./appearance-notifications-tab";
import { AppearancePreview } from "./appearance-preview";
import { useAppearanceStore } from "./appearance-store";
import { WALLPAPER_ACCEPT } from "./appearance-wallpaper";
import { ServerLogo } from "./server-logo";

const TABS: readonly { id: AppearanceSectionId; label: string }[] = [
  { id: "colors", label: "Темы и цвета" },
  { id: "typography", label: "Шрифт и чат" },
  { id: "background", label: "Фон и эффекты" },
  { id: "notifications", label: "Уведомления" },
  { id: "presets", label: "Пресеты" },
];

const PALETTE_LABELS: readonly { key: keyof ThemePaletteTokens; label: string }[] = [
  { key: "bg", label: "Фон" },
  { key: "bar", label: "Шапка" },
  { key: "sidebar", label: "Сайдбар" },
  { key: "surface", label: "Поверхность" },
  { key: "raised", label: "Приподнятый" },
  { key: "border", label: "Границы" },
  { key: "text", label: "Текст" },
  { key: "muted", label: "Вторичный" },
  { key: "accent", label: "Акцент" },
  { key: "success", label: "Успех" },
  { key: "danger", label: "Ошибка" },
  { key: "warning", label: "Предупреждение" },
];

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} МиБ`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} КиБ`;
  return `${bytes} Б`;
}

export function AppearanceControls({
  initialTab = "colors",
  customNotificationsAvailable = true,
}: {
  initialTab?: AppearanceSectionId;
  customNotificationsAvailable?: boolean;
}) {
  const [activeTab, setActiveTab] = useState<AppearanceSectionId>(initialTab);
  const [prevInitialTab, setPrevInitialTab] = useState<AppearanceSectionId>(initialTab);
  const [confirmResetAll, setConfirmResetAll] = useState(false);

  if (initialTab !== prevInitialTab) {
    setPrevInitialTab(initialTab);
    setActiveTab(initialTab);
  }

  const config = useAppearanceStore((state) => state.config);
  const userPresets = useAppearanceStore((state) => state.userPresets);
  const storageError = useAppearanceStore((state) => state.storageError);
  const resetSection = useAppearanceStore((state) => state.resetSection);
  const resetAll = useAppearanceStore((state) => state.resetAll);

  const isDefault = areAppearanceConfigsEqual(config, DEFAULT_APPEARANCE_CONFIG);
  const matchesUserPreset = userPresets.some((preset) => areAppearanceConfigsEqual(preset.config, config));
  const needsResetConfirm = !isDefault && !matchesUserPreset;

  function onTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % TABS.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = TABS.length - 1;
    if (nextIndex === undefined) return;
    event.preventDefault();
    const nextTab = TABS[nextIndex];
    setActiveTab(nextTab.id);
    document.getElementById(`appearance-tab-${nextTab.id}`)?.focus();
  }

  return (
    <div className="appearance-settings">
      {activeTab === "notifications" ? <NotificationCardsPreview /> : <AppearancePreview />}

      {storageError && (
        <p className="error" role="alert">
          Не удалось сохранить настройки оформления в хранилище браузера. Изменения действуют до закрытия окна.
        </p>
      )}

      <div className="appearance-tabs" role="tablist" aria-label="Разделы внешнего вида">
        {TABS.map((tab, index) => (
          <button
            key={tab.id}
            id={`appearance-tab-${tab.id}`}
            type="button"
            role="tab"
            className="appearance-tab"
            aria-selected={activeTab === tab.id}
            aria-controls={`appearance-panel-${tab.id}`}
            tabIndex={activeTab === tab.id ? 0 : -1}
            onClick={() => {
              setActiveTab(tab.id);
              setConfirmResetAll(false);
            }}
            onKeyDown={(event) => onTabKeyDown(event, index)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === "colors" && (
        <div
          id="appearance-panel-colors"
          className="appearance-tabpanel"
          role="tabpanel"
          aria-labelledby="appearance-tab-colors"
        >
          <ColorsTab />
        </div>
      )}

      {activeTab === "typography" && (
        <div
          id="appearance-panel-typography"
          className="appearance-tabpanel"
          role="tabpanel"
          aria-labelledby="appearance-tab-typography"
        >
          <TypographyTab />
        </div>
      )}

      {activeTab === "background" && (
        <div
          id="appearance-panel-background"
          className="appearance-tabpanel"
          role="tabpanel"
          aria-labelledby="appearance-tab-background"
        >
          <BackgroundTab />
        </div>
      )}

      {activeTab === "notifications" && (
        <div
          id="appearance-panel-notifications"
          className="appearance-tabpanel"
          role="tabpanel"
          aria-labelledby="appearance-tab-notifications"
        >
          <AppearanceNotificationsTab
            customNotificationsAvailable={customNotificationsAvailable}
          />
        </div>
      )}

      {activeTab === "presets" && (
        <div
          id="appearance-panel-presets"
          className="appearance-tabpanel"
          role="tabpanel"
          aria-labelledby="appearance-tab-presets"
        >
          <PresetsTab />
        </div>
      )}

      <footer className="appearance-footer">
        <div>
          {activeTab !== "presets" && (
            <button
              type="button"
              className="appearance-link-btn"
              onClick={() => {
                resetSection(activeTab);
                showToast("Вкладка сброшена", { variant: "info" });
              }}
            >
              <RotateCcw size={13} aria-hidden="true" />
              Сбросить вкладку
            </button>
          )}
        </div>

        {confirmResetAll ? (
          <div className="appearance-confirm-reset" role="alert">
            <span>Сбросить несохранённые изменения?</span>
            <button
              type="button"
              className="appearance-link-btn is-danger"
              onClick={() => {
                resetAll();
                setConfirmResetAll(false);
                showToast("Восстановлена стандартная тема", { variant: "info" });
              }}
            >
              Да, сбросить
            </button>
            <button
              type="button"
              className="appearance-link-btn"
              onClick={() => setConfirmResetAll(false)}
            >
              Отмена
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="appearance-link-btn is-danger"
            disabled={isDefault}
            onClick={() => {
              if (needsResetConfirm) {
                setConfirmResetAll(true);
              } else {
                resetAll();
                showToast("Восстановлена стандартная тема", { variant: "info" });
              }
            }}
          >
            <RotateCcw size={13} aria-hidden="true" />
            Сбросить всё к стандартной теме
          </button>
        )}
      </footer>
    </div>
  );
}

function ColorsTab() {
  const config = useAppearanceStore((state) => state.config);
  const systemPrefersDark = useAppearanceStore((state) => state.systemPrefersDark);
  const logoUrl = useAppearanceStore((state) => state.logoUrl);
  const logoMeta = useAppearanceStore((state) => state.logoMeta);
  const logoLoading = useAppearanceStore((state) => state.logoLoading);
  const logoError = useAppearanceStore((state) => state.logoError);
  const setThemeMode = useAppearanceStore((state) => state.setThemeMode);
  const selectPreset = useAppearanceStore((state) => state.selectPreset);
  const updateConfig = useAppearanceStore((state) => state.updateConfig);
  const setCustomAccent = useAppearanceStore((state) => state.setCustomAccent);
  const setCustomColor = useAppearanceStore((state) => state.setCustomColor);
  const resetCustomColors = useAppearanceStore((state) => state.resetCustomColors);
  const fixContrastPair = useAppearanceStore((state) => state.fixContrastPair);
  const uploadLogo = useAppearanceStore((state) => state.uploadLogo);
  const clearLogo = useAppearanceStore((state) => state.clearLogo);

  const logoInputRef = useRef<HTMLInputElement>(null);
  const palette = resolveEffectivePalette(config, systemPrefersDark);
  const [accentDraft, setAccentDraft] = useState<string | null>(null);
  const [accentError, setAccentError] = useState("");
  const [logoBgDraft, setLogoBgDraft] = useState<string | null>(null);
  const [logoFgDraft, setLogoFgDraft] = useState<string | null>(null);
  const displayedAccent = accentDraft ?? palette.base.accent;
  const hasCustomOverrides = config.customAccent !== null || Object.keys(config.customColors).length > 0;
  const failingCount = palette.contrastChecks.filter((check) => check.level === "fail").length;

  return (
    <>
      <div className="appearance-group">
        <span className="appearance-group-title">Режим темы</span>
        <div className="appearance-segmented" role="group" aria-label="Режим выбора темы">
          <button
            type="button"
            aria-pressed={config.themeMode === "manual"}
            onClick={() => setThemeMode("manual")}
          >
            Вручную
          </button>
          <button
            type="button"
            aria-pressed={config.themeMode === "system"}
            onClick={() => setThemeMode("system")}
          >
            Как в системе
          </button>
        </div>
      </div>

      {config.themeMode === "system" ? (
        <div className="appearance-system-selects">
          <label className="field">
            Тёмная тема системы
            <div className="select-wrap">
              <select
                value={config.systemDarkPresetId}
                onChange={(event) => updateConfig({
                  systemDarkPresetId: event.currentTarget.value as DarkPresetId,
                  customAccent: null,
                  customColors: {},
                })}
              >
                {DARK_PRESETS.map((preset) => (
                  <option key={preset.id} value={preset.id}>{preset.name}</option>
                ))}
              </select>
              <ChevronDown className="select-chevron" size={16} aria-hidden="true" />
            </div>
          </label>
          <label className="field">
            Светлая тема системы
            <div className="select-wrap">
              <select
                value={config.systemLightPresetId}
                onChange={(event) => updateConfig({
                  systemLightPresetId: event.currentTarget.value as LightPresetId,
                  customAccent: null,
                  customColors: {},
                })}
              >
                {LIGHT_PRESETS.map((preset) => (
                  <option key={preset.id} value={preset.id}>{preset.name}</option>
                ))}
              </select>
              <ChevronDown className="select-chevron" size={16} aria-hidden="true" />
            </div>
          </label>
        </div>
      ) : (
        <div className="appearance-group">
          <span className="appearance-group-title">Встроенные темы</span>
          <div className="appearance-preset-grid" role="group" aria-label="Встроенные темы оформления">
            {THEME_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="appearance-theme-card"
                aria-pressed={config.presetId === preset.id}
                onClick={() => {
                  selectPreset(preset.id);
                  setAccentDraft(null);
                  setAccentError("");
                }}
              >
                <span
                  className="appearance-theme-swatch"
                  aria-hidden="true"
                  style={{ borderColor: preset.tokens.border }}
                >
                  <span
                    className="appearance-theme-swatch-side"
                    style={{ backgroundColor: preset.tokens.sidebar }}
                  />
                  <span
                    className="appearance-theme-swatch-main"
                    style={{ backgroundColor: preset.tokens.bg }}
                  >
                    <span
                      className="appearance-theme-swatch-line"
                      style={{ backgroundColor: preset.tokens.text }}
                    />
                    <span
                      className="appearance-theme-swatch-accent"
                      style={{ backgroundColor: preset.tokens.accent }}
                    />
                  </span>
                </span>
                <span className="appearance-theme-meta">
                  <strong>{preset.name}</strong>
                  <small>{preset.description}</small>
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="appearance-group">
        <div className="appearance-group-header">
          <span className="appearance-group-title">Акцентный цвет</span>
          {config.customAccent !== null && (
            <button
              type="button"
              className="appearance-link-btn"
              onClick={() => {
                setCustomAccent(null);
                setAccentDraft(null);
                setAccentError("");
              }}
            >
              <RotateCcw size={12} aria-hidden="true" />
              Сбросить акцент
            </button>
          )}
        </div>
        <div className="appearance-card">
          <div className="appearance-swatches" role="group" aria-label="Готовые акценты">
            {ACCENT_SWATCHES.map((swatch) => (
              <button
                key={swatch.color}
                type="button"
                className="appearance-swatch"
                title={swatch.label}
                aria-label={`Акцент ${swatch.label}`}
                aria-pressed={palette.base.accent.toLowerCase() === swatch.color.toLowerCase()}
                style={{ backgroundColor: swatch.color }}
                onClick={() => {
                  setCustomAccent(swatch.color);
                  setAccentDraft(null);
                  setAccentError("");
                }}
              />
            ))}
          </div>
          <div className="appearance-accent-custom">
            <input
              type="color"
              className="appearance-color-picker"
              aria-label="Выбрать произвольный акцентный цвет"
              value={palette.base.accent}
              onChange={(event) => {
                setCustomAccent(event.currentTarget.value);
                setAccentDraft(null);
                setAccentError("");
              }}
            />
            <input
              type="text"
              className="appearance-hex-input"
              aria-label="HEX-код акцентного цвета"
              spellCheck={false}
              maxLength={7}
              value={displayedAccent}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setAccentDraft(value);
                const parsed = normalizeHexColor(value);
                if (parsed) {
                  setCustomAccent(parsed);
                  setAccentError("");
                } else {
                  setAccentError("Введите цвет в формате #RRGGBB.");
                }
              }}
              onBlur={() => {
                setAccentDraft(null);
                setAccentError("");
              }}
            />
            {accentError && <span className="field-hint" role="alert">{accentError}</span>}
          </div>
        </div>
      </div>

      <div className="appearance-group">
        <div className="appearance-group-header">
          <span className="appearance-group-title">Логотип сервера</span>
          <ServerLogo size={26} />
        </div>
        <div className="appearance-card">
          <div className="appearance-segmented" role="group" aria-label="Стиль логотипа сервера">
            <button
              type="button"
              aria-pressed={config.logoMode === "accent"}
              onClick={() => updateConfig({ logoMode: "accent" })}
            >
              В цвет темы
            </button>
            <button
              type="button"
              aria-pressed={config.logoMode === "classic"}
              onClick={() => updateConfig({ logoMode: "classic" })}
            >
              Классический
            </button>
            <button
              type="button"
              aria-pressed={config.logoMode === "custom-color"}
              onClick={() => updateConfig({ logoMode: "custom-color" })}
            >
              Свои цвета
            </button>
            <button
              type="button"
              aria-pressed={config.logoMode === "image"}
              onClick={() => updateConfig({ logoMode: "image" })}
            >
              Своё фото
            </button>
          </div>

          <label className="field">
            Шрифт логотипа сервера
            <div className="select-wrap">
              <select
                value={config.logoFontFamily}
                onChange={(event) => updateConfig({ logoFontFamily: event.currentTarget.value as FontFamilyId })}
              >
                {FONT_FAMILIES.map((font) => (
                  <option key={font.id} value={font.id}>{font.name}</option>
                ))}
              </select>
              <ChevronDown className="select-chevron" size={16} aria-hidden="true" />
            </div>
          </label>

          <label className="volume-control">
            <span>Скругление углов логотипа сервера</span>
            <output>{config.logoRadius}%</output>
            <input
              type="range"
              min={0}
              max={MAX_LOGO_RADIUS}
              value={config.logoRadius}
              onChange={(event) => updateConfig({ logoRadius: event.currentTarget.valueAsNumber })}
            />
          </label>

          {config.logoMode === "custom-color" && (
            <div className="appearance-logo-colors">
              <div className="appearance-accent-custom">
                <span className="field-hint">Фон</span>
                <input
                  type="color"
                  className="appearance-color-picker"
                  aria-label="Цвет фона логотипа"
                  value={config.logoBgColor}
                  onChange={(event) => {
                    updateConfig({ logoBgColor: event.currentTarget.value });
                    setLogoBgDraft(null);
                  }}
                />
                <input
                  type="text"
                  className="appearance-hex-input"
                  aria-label="HEX-код фона логотипа"
                  spellCheck={false}
                  maxLength={7}
                  value={logoBgDraft ?? config.logoBgColor}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setLogoBgDraft(value);
                    const parsed = normalizeHexColor(value);
                    if (parsed) updateConfig({ logoBgColor: parsed });
                  }}
                  onBlur={() => setLogoBgDraft(null)}
                />
              </div>
              <div className="appearance-accent-custom">
                <span className="field-hint">Знак</span>
                <input
                  type="color"
                  className="appearance-color-picker"
                  aria-label="Цвет знака логотипа"
                  value={config.logoFgColor}
                  onChange={(event) => {
                    updateConfig({ logoFgColor: event.currentTarget.value });
                    setLogoFgDraft(null);
                  }}
                />
                <input
                  type="text"
                  className="appearance-hex-input"
                  aria-label="HEX-код знака логотипа"
                  spellCheck={false}
                  maxLength={7}
                  value={logoFgDraft ?? config.logoFgColor}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setLogoFgDraft(value);
                    const parsed = normalizeHexColor(value);
                    if (parsed) updateConfig({ logoFgColor: parsed });
                  }}
                  onBlur={() => setLogoFgDraft(null)}
                />
                <button
                  type="button"
                  className="appearance-link-btn"
                  onClick={() => {
                    updateConfig({ logoFgColor: pickContrastingInk(config.logoBgColor) });
                    setLogoFgDraft(null);
                  }}
                >
                  Автоконтраст
                </button>
              </div>
            </div>
          )}

          {config.logoMode === "image" && (
            <div className="appearance-wallpaper-box">
              <ServerLogo size={38} />
              <div className="appearance-wallpaper-info">
                <strong>{logoMeta?.name ?? "Файл не выбран"}</strong>
                <small>
                  {logoMeta
                    ? formatBytes(logoMeta.size)
                    : "PNG, JPEG или WebP, максимум 5 МиБ. Хранится локально в IndexedDB."}
                </small>
              </div>
              <div className="appearance-user-preset-actions">
                <input
                  ref={logoInputRef}
                  type="file"
                  accept={WALLPAPER_ACCEPT}
                  hidden
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = "";
                    if (file) void uploadLogo(file);
                  }}
                />
                <Button
                  variant="ghost"
                  disabled={logoLoading}
                  onClick={() => logoInputRef.current?.click()}
                >
                  <ImagePlus size={15} aria-hidden="true" />
                  {logoLoading ? "Сохраняем…" : logoUrl ? "Заменить" : "Выбрать файл"}
                </Button>
                {logoUrl && (
                  <Button
                    variant="ghost"
                    className="channel-delete-trigger"
                    disabled={logoLoading}
                    onClick={() => { void clearLogo(); }}
                  >
                    <Trash2 size={15} aria-hidden="true" />
                    Убрать
                  </Button>
                )}
              </div>
            </div>
          )}
          {config.logoMode === "image" && logoError && <p className="error" role="alert">{logoError}</p>}
        </div>
      </div>

      <AppIconPicker />

      <details className="appearance-palette-editor">
        <summary>
          <span>Точная настройка цветов</span>
          <span className="appearance-wcag-badge" data-level={failingCount > 0 ? "fail" : "AA"}>
            {failingCount > 0 ? `Контраст: ${failingCount} предупрежд.` : "Контраст ОК"}
          </span>
        </summary>
        <div className="appearance-palette-body">
          <div className="appearance-token-grid">
            {PALETTE_LABELS.map(({ key, label }) => (
              <label key={key} className="appearance-token-row">
                <span>{label}</span>
                <span className="appearance-token-controls">
                  <span className="appearance-token-hex">{palette.base[key]}</span>
                  <input
                    type="color"
                    className="appearance-color-picker"
                    aria-label={`Цвет: ${label}`}
                    value={palette.base[key]}
                    onChange={(event) => setCustomColor(key, event.currentTarget.value)}
                  />
                </span>
              </label>
            ))}
          </div>

          {hasCustomOverrides && (
            <div>
              <button
                type="button"
                className="appearance-link-btn"
                onClick={() => {
                  resetCustomColors();
                  setAccentDraft(null);
                  setAccentError("");
                }}
              >
                <RotateCcw size={12} aria-hidden="true" />
                Вернуть цвета пресета
              </button>
            </div>
          )}

          <div className="appearance-wcag-list" aria-label="Проверка контрастности WCAG 2.1">
            {palette.contrastChecks.map((check) => (
              <div key={check.id} className="appearance-wcag-row">
                <span>{check.label}</span>
                <div className="appearance-wcag-meta">
                  <span>{check.ratio.toFixed(2)}:1</span>
                  <span className="appearance-wcag-badge" data-level={check.level}>
                    {check.level === "fail" ? "Низкий" : check.level}
                  </span>
                  {check.level === "fail" && (
                    <button
                      type="button"
                      className="appearance-link-btn"
                      onClick={() => fixContrastPair(check.id)}
                    >
                      Исправить
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      </details>
    </>
  );
}

function AppIconPicker() {
  const [saved, setSaved] = useState<AppIconPreference>({ mode: "preset", id: "forest" });
  const [tab, setTab] = useState<"preset" | "custom">("preset");
  const [customBg, setCustomBg] = useState("#d0f789");
  const [customFg, setCustomFg] = useState("#172112");
  const [bgDraft, setBgDraft] = useState<string | null>(null);
  const [fgDraft, setFgDraft] = useState<string | null>(null);
  const [action, setAction] = useState<"save" | "refresh" | null>(null);
  const [error, setError] = useState("");
  const [shortcutNotice, setShortcutNotice] = useState("");
  const native = isTauri();
  const windowsShortcuts = native && /Windows/i.test(navigator.userAgent);
  const saving = action !== null;

  useEffect(() => {
    if (!native) return;
    let active = true;
    void getAppIcon().then(
      (pref) => {
        if (!active) return;
        setSaved(pref);
        if (pref.mode === "custom") {
          setTab("custom");
          setCustomBg(pref.bg);
          setCustomFg(pref.fg);
        }
      },
      () => { if (active) setError("Не удалось загрузить выбранную иконку приложения."); },
    );
    return () => { active = false; };
  }, [native]);

  async function applyPreference(next: AppIconPreference) {
    if (saving) return;
    setError("");
    setShortcutNotice("");
    if (!native) {
      setSaved(next);
      return;
    }
    setAction("save");
    try {
      const applied = await setAppIcon(next);
      setSaved(applied);
      if (applied.mode === "custom") {
        setCustomBg(applied.bg);
        setCustomFg(applied.fg);
      }
      showToast("Иконка приложения обновлена");
    } catch (failure) {
      setError(nativeMessage(failure));
    } finally {
      setAction(null);
    }
  }

  async function refreshShortcuts() {
    if (saving) return;
    setError("");
    setShortcutNotice("");
    setAction("refresh");
    try {
      const { updated, failed, taskbar_updated } = await refreshAppIconShortcuts();
      if (failed > 0) {
        setError(updated > 0 ? "Удалось обновить только часть ярлыков Xeoncraft." : "Не удалось обновить ярлыки Xeoncraft.");
      } else if (updated > 0) {
        showToast("Иконки ярлыков Xeoncraft обновлены");
      } else {
        setShortcutNotice("Ярлыки Xeoncraft не найдены.");
      }
      if (updated > 0 && !taskbar_updated) {
        setShortcutNotice("Если на панели задач осталась старая иконка, закрепите Xeoncraft заново.");
      }
    } catch (failure) {
      setError(failure === "local_settings" ? "Не удалось обновить ярлыки Xeoncraft." : nativeMessage(failure));
    } finally {
      setAction(null);
    }
  }

  function choosePreset(id: AppIconId) {
    if (saved.mode === "preset" && saved.id === id) return;
    void applyPreference({ mode: "preset", id });
  }

  const customDirty = saved.mode !== "custom"
    || saved.bg.toLowerCase() !== customBg.toLowerCase()
    || saved.fg.toLowerCase() !== customFg.toLowerCase();
  const customPreview = resolveCustomAppIconColors(customBg, customFg);

  return (
    <div className="appearance-group">
      <span className="appearance-group-title">Иконка приложения</span>
      <div className="appearance-card">
        <p className="field-hint">
          Выбранная иконка применяется к окну и трею.
          {windowsShortcuts && " Кнопка ниже обновляет ярлыки Xeoncraft в Windows."}
        </p>
        <div className="appearance-segmented" role="group" aria-label="Режим иконки приложения">
          <button
            type="button"
            aria-pressed={tab === "preset"}
            onClick={() => setTab("preset")}
          >
            Заготовленные
          </button>
          <button
            type="button"
            aria-pressed={tab === "custom"}
            onClick={() => setTab("custom")}
          >
            Свои цвета
          </button>
        </div>

        {tab === "preset" ? (
          <div className="appearance-app-icon-grid" role="group" aria-label="Выбор иконки приложения">
            {APP_ICON_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="appearance-app-icon-card"
                aria-pressed={saved.mode === "preset" && saved.id === preset.id}
                disabled={saving}
                onClick={() => choosePreset(preset.id)}
              >
                <AppIconGlyph preset={preset} size={34} />
                <span>{preset.name}</span>
              </button>
            ))}
          </div>
        ) : (
          <div className="appearance-app-icon-custom">
            <div className="appearance-app-icon-custom-top">
              <AppIconGlyph preset={customPreview} size={44} />
              <div className="appearance-swatches" role="group" aria-label="Акцентные цвета для иконки">
                {ACCENT_SWATCHES.map((swatch) => (
                  <button
                    key={swatch.color}
                    type="button"
                    className="appearance-swatch"
                    title={swatch.label}
                    aria-label={`Фон иконки: ${swatch.label}`}
                    aria-pressed={customBg.toLowerCase() === swatch.color.toLowerCase()}
                    style={{ backgroundColor: swatch.color }}
                    disabled={saving}
                    onClick={() => {
                      setCustomBg(swatch.color);
                      setCustomFg(pickContrastingInk(swatch.color));
                      setBgDraft(null);
                      setFgDraft(null);
                    }}
                  />
                ))}
              </div>
            </div>

            <div className="appearance-logo-colors">
              <div className="appearance-accent-custom">
                <span className="field-hint">Фон</span>
                <input
                  type="color"
                  className="appearance-color-picker"
                  aria-label="Цвет фона иконки приложения"
                  value={customBg}
                  disabled={saving}
                  onChange={(event) => {
                    setCustomBg(event.currentTarget.value);
                    setBgDraft(null);
                  }}
                />
                <input
                  type="text"
                  className="appearance-hex-input"
                  aria-label="HEX-код фона иконки приложения"
                  spellCheck={false}
                  maxLength={7}
                  value={bgDraft ?? customBg}
                  disabled={saving}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setBgDraft(value);
                    const parsed = normalizeHexColor(value);
                    if (parsed) setCustomBg(parsed);
                  }}
                  onBlur={() => setBgDraft(null)}
                />
              </div>

              <div className="appearance-accent-custom">
                <span className="field-hint">Знак</span>
                <input
                  type="color"
                  className="appearance-color-picker"
                  aria-label="Цвет знака иконки приложения"
                  value={customFg}
                  disabled={saving}
                  onChange={(event) => {
                    setCustomFg(event.currentTarget.value);
                    setFgDraft(null);
                  }}
                />
                <input
                  type="text"
                  className="appearance-hex-input"
                  aria-label="HEX-код знака иконки приложения"
                  spellCheck={false}
                  maxLength={7}
                  value={fgDraft ?? customFg}
                  disabled={saving}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setFgDraft(value);
                    const parsed = normalizeHexColor(value);
                    if (parsed) setCustomFg(parsed);
                  }}
                  onBlur={() => setFgDraft(null)}
                />
                <button
                  type="button"
                  className="appearance-link-btn"
                  disabled={saving}
                  onClick={() => {
                    setCustomFg(pickContrastingInk(customBg));
                    setFgDraft(null);
                  }}
                >
                  Автоконтраст
                </button>
              </div>
            </div>

            <div>
              <Button
                variant="ghost"
                disabled={saving || !customDirty}
                onClick={() => { void applyPreference({ mode: "custom", bg: customBg, fg: customFg }); }}
              >
                {action === "save" ? "Применяем…" : "Применить"}
              </Button>
            </div>
          </div>
        )}
        {windowsShortcuts && (
          <div>
            <Button variant="ghost" disabled={saving} onClick={() => { void refreshShortcuts(); }}>
              <RotateCcw size={14} aria-hidden="true" />
              {action === "refresh" ? "Обновляем ярлыки…" : "Обновить иконку ярлыков Windows"}
            </Button>
          </div>
        )}
        {shortcutNotice && <p className="field-hint" role="status">{shortcutNotice}</p>}
        {error && <p className="error" role="alert">{error}</p>}
      </div>
    </div>
  );
}

function TypographyTab() {
  const config = useAppearanceStore((state) => state.config);
  const updateConfig = useAppearanceStore((state) => state.updateConfig);

  return (
    <>
      <div className="appearance-card">
        <label className="volume-control">
          <span>Масштаб интерфейса</span>
          <output>{config.uiScale}%</output>
          <div className="appearance-slider-row">
            <input
              type="range"
              min={MIN_UI_SCALE}
              max={MAX_UI_SCALE}
              step={UI_SCALE_STEP}
              value={config.uiScale}
              onChange={(event) => updateConfig({ uiScale: Number(event.currentTarget.value) })}
            />
            {config.uiScale !== 100 && (
              <button
                type="button"
                className="appearance-link-btn"
                onClick={() => updateConfig({ uiScale: 100 })}
              >
                100%
              </button>
            )}
          </div>
        </label>

        <label className="volume-control">
          <span>Размер шрифта чата</span>
          <output>{config.chatFontSize} px</output>
          <input
            type="range"
            min={MIN_CHAT_FONT_SIZE}
            max={MAX_CHAT_FONT_SIZE}
            step={CHAT_FONT_SIZE_STEP}
            value={config.chatFontSize}
            onChange={(event) => updateConfig({ chatFontSize: Number(event.currentTarget.value) })}
          />
        </label>
      </div>

      <div className="appearance-group">
        <span className="appearance-group-title">Семейство шрифта</span>
        <div className="appearance-font-grid" role="group" aria-label="Шрифт интерфейса">
          {FONT_FAMILIES.map((font) => (
            <button
              key={font.id}
              type="button"
              className="appearance-font-card"
              aria-pressed={config.fontFamily === font.id}
              style={{ fontFamily: font.stack }}
              onClick={() => updateConfig({ fontFamily: font.id })}
            >
              <strong>{font.name}</strong>
              <small>{font.description}</small>
              <span className="appearance-font-sample">Привет, мир! 12:34</span>
            </button>
          ))}
        </div>
      </div>

      <div className="appearance-group">
        <span className="appearance-group-title">Скругления углов</span>
        <div className="appearance-segmented" role="group" aria-label="Пресет скруглений">
          {RADIUS_PRESETS.map((radius) => (
            <button
              key={radius.id}
              type="button"
              aria-pressed={config.radiusPreset === radius.id}
              onClick={() => updateConfig({ radiusPreset: radius.id })}
            >
              {radius.name}
            </button>
          ))}
        </div>
      </div>

      <div className="appearance-group">
        <span className="appearance-group-title">Форма аватаров</span>
        <div className="appearance-segmented" role="group" aria-label="Форма аватаров">
          <button
            type="button"
            aria-pressed={config.avatarShape === "rounded"}
            onClick={() => updateConfig({ avatarShape: "rounded" })}
          >
            Скруглённый квадрат
          </button>
          <button
            type="button"
            aria-pressed={config.avatarShape === "circle"}
            onClick={() => updateConfig({ avatarShape: "circle" })}
          >
            Круг
          </button>
        </div>
      </div>

      <div className="appearance-group">
        <span className="appearance-group-title">Стиль ленты сообщений</span>
        <div className="appearance-segmented" role="group" aria-label="Стиль сообщений">
          <button
            type="button"
            aria-pressed={config.messageStyle === "classic"}
            onClick={() => updateConfig({ messageStyle: "classic" })}
          >
            Классический
          </button>
          <button
            type="button"
            aria-pressed={config.messageStyle === "compact"}
            onClick={() => updateConfig({ messageStyle: "compact" })}
          >
            Компактный
          </button>
          <button
            type="button"
            aria-pressed={config.messageStyle === "cards"}
            onClick={() => updateConfig({ messageStyle: "cards" })}
          >
            Карточки
          </button>
        </div>
      </div>

      <div className="appearance-group">
        <span className="appearance-group-title">Детали чата</span>
        <div className="appearance-card">
          <div className="appearance-group">
            <span className="field-hint">Ширина колонки сообщений</span>
            <div className="appearance-segmented" role="group" aria-label="Ширина колонки сообщений">
              <button
                type="button"
                aria-pressed={config.chatWidth === "full"}
                onClick={() => updateConfig({ chatWidth: "full" })}
              >
                На всю ширину
              </button>
              <button
                type="button"
                aria-pressed={config.chatWidth === "comfortable"}
                onClick={() => updateConfig({ chatWidth: "comfortable" })}
              >
                Ограниченная (820 px)
              </button>
            </div>
          </div>

          <div className="appearance-group">
            <span className="field-hint">Формат времени</span>
            <div className="appearance-segmented" role="group" aria-label="Формат времени">
              <button
                type="button"
                aria-pressed={config.timeFormat === "24h"}
                onClick={() => updateConfig({ timeFormat: "24h" })}
              >
                24ч (14:30)
              </button>
              <button
                type="button"
                aria-pressed={config.timeFormat === "12h"}
                onClick={() => updateConfig({ timeFormat: "12h" })}
              >
                12ч (2:30 PM)
              </button>
            </div>
          </div>

          <div className="appearance-group">
            <span className="field-hint">Время у сгруппированных сообщений</span>
            <div className="appearance-segmented" role="group" aria-label="Показ времени в группах">
              <button
                type="button"
                aria-pressed={config.groupedTimestamps === "hover"}
                onClick={() => updateConfig({ groupedTimestamps: "hover" })}
              >
                При наведении
              </button>
              <button
                type="button"
                aria-pressed={config.groupedTimestamps === "always"}
                onClick={() => updateConfig({ groupedTimestamps: "always" })}
              >
                Всегда показывать
              </button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

function BackgroundTab() {
  const fileRef = useRef<HTMLInputElement>(null);
  const config = useAppearanceStore((state) => state.config);
  const wallpaperUrl = useAppearanceStore((state) => state.wallpaperUrl);
  const wallpaperMeta = useAppearanceStore((state) => state.wallpaperMeta);
  const wallpaperLoading = useAppearanceStore((state) => state.wallpaperLoading);
  const wallpaperError = useAppearanceStore((state) => state.wallpaperError);
  const updateConfig = useAppearanceStore((state) => state.updateConfig);
  const uploadWallpaper = useAppearanceStore((state) => state.uploadWallpaper);
  const clearWallpaper = useAppearanceStore((state) => state.clearWallpaper);

  const showLayerOptions = config.backgroundType !== "theme";

  return (
    <>
      <div className="appearance-group">
        <span className="appearance-group-title">Тип фона</span>
        <div className="appearance-segmented" role="group" aria-label="Тип фона">
          <button
            type="button"
            aria-pressed={config.backgroundType === "theme"}
            onClick={() => updateConfig({ backgroundType: "theme" })}
          >
            Цвет темы
          </button>
          <button
            type="button"
            aria-pressed={config.backgroundType === "gradient"}
            onClick={() => updateConfig({ backgroundType: "gradient" })}
          >
            Градиент
          </button>
          <button
            type="button"
            aria-pressed={config.backgroundType === "pattern"}
            onClick={() => updateConfig({ backgroundType: "pattern" })}
          >
            Паттерн
          </button>
          <button
            type="button"
            aria-pressed={config.backgroundType === "image"}
            onClick={() => updateConfig({ backgroundType: "image" })}
          >
            Своё фото
          </button>
        </div>
      </div>

      {config.backgroundType === "gradient" && (
        <div className="appearance-gallery" role="group" aria-label="Выбор градиента">
          {GRADIENT_PRESETS.map((gradient) => (
            <button
              key={gradient.id}
              type="button"
              className="appearance-bg-tile"
              aria-pressed={config.backgroundGradientId === gradient.id}
              onClick={() => updateConfig({ backgroundGradientId: gradient.id })}
            >
              <span className="appearance-bg-sample" data-gradient={gradient.id} aria-hidden="true" />
              <span>{gradient.name}</span>
            </button>
          ))}
        </div>
      )}

      {config.backgroundType === "pattern" && (
        <div className="appearance-gallery" role="group" aria-label="Выбор паттерна">
          {PATTERN_PRESETS.map((pattern) => (
            <button
              key={pattern.id}
              type="button"
              className="appearance-bg-tile"
              aria-pressed={config.backgroundPatternId === pattern.id}
              onClick={() => updateConfig({ backgroundPatternId: pattern.id })}
            >
              <span className="appearance-bg-sample" data-pattern={pattern.id} aria-hidden="true" />
              <span>{pattern.name}</span>
            </button>
          ))}
        </div>
      )}

      {config.backgroundType === "image" && (
        <div className="appearance-card">
          <div className="appearance-wallpaper-box">
            {wallpaperUrl && (
              <img src={wallpaperUrl} alt="Текущий фон" className="appearance-wallpaper-thumb" />
            )}
            <div className="appearance-wallpaper-info">
              <strong>{wallpaperMeta?.name ?? "Файл не выбран"}</strong>
              <small>
                {wallpaperMeta
                  ? formatBytes(wallpaperMeta.size)
                  : "PNG, JPEG или WebP, максимум 10 МиБ. Хранится локально в IndexedDB."}
              </small>
            </div>
            <div className="appearance-user-preset-actions">
              <input
                ref={fileRef}
                type="file"
                accept={WALLPAPER_ACCEPT}
                hidden
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = "";
                  if (file) void uploadWallpaper(file);
                }}
              />
              <Button
                variant="ghost"
                disabled={wallpaperLoading}
                onClick={() => fileRef.current?.click()}
              >
                <ImagePlus size={15} aria-hidden="true" />
                {wallpaperLoading ? "Сохраняем…" : wallpaperUrl ? "Заменить" : "Выбрать файл"}
              </Button>
              {wallpaperUrl && (
                <Button
                  variant="ghost"
                  className="channel-delete-trigger"
                  disabled={wallpaperLoading}
                  onClick={() => { void clearWallpaper(); }}
                >
                  <Trash2 size={15} aria-hidden="true" />
                  Убрать
                </Button>
              )}
            </div>
          </div>
          {wallpaperError && <p className="error" role="alert">{wallpaperError}</p>}
        </div>
      )}

      {showLayerOptions && (
        <div className="appearance-card">
          <div className="appearance-group">
            <span className="field-hint">Область применения фона</span>
            <div className="appearance-segmented" role="group" aria-label="Область применения фона">
              <button
                type="button"
                aria-pressed={config.backgroundScope === "chat"}
                onClick={() => updateConfig({ backgroundScope: "chat" })}
              >
                Только чат
              </button>
              <button
                type="button"
                aria-pressed={config.backgroundScope === "app"}
                onClick={() => updateConfig({ backgroundScope: "app" })}
              >
                Весь интерфейс (стекло)
              </button>
            </div>
          </div>

          <label className="volume-control">
            <span>Затемнение / подложка</span>
            <output>{config.backgroundDim}%</output>
            <input
              type="range"
              min={MIN_BACKGROUND_DIM}
              max={MAX_BACKGROUND_DIM}
              step={BACKGROUND_DIM_STEP}
              value={config.backgroundDim}
              onChange={(event) => updateConfig({ backgroundDim: Number(event.currentTarget.value) })}
            />
          </label>

          <label className="volume-control">
            <span>Размытие фона</span>
            <output>{config.backgroundBlur} px</output>
            <input
              type="range"
              min={MIN_BACKGROUND_BLUR}
              max={MAX_BACKGROUND_BLUR}
              step={BACKGROUND_BLUR_STEP}
              value={config.backgroundBlur}
              onChange={(event) => updateConfig({ backgroundBlur: Number(event.currentTarget.value) })}
            />
          </label>

          {config.backgroundScope === "app" && (
            <label className="volume-control">
              <span>Непрозрачность панелей</span>
              <output>{config.glassOpacity}%</output>
              <input
                type="range"
                min={MIN_GLASS_OPACITY}
                max={MAX_GLASS_OPACITY}
                step={GLASS_OPACITY_STEP}
                value={config.glassOpacity}
                onChange={(event) => updateConfig({ glassOpacity: Number(event.currentTarget.value) })}
              />
            </label>
          )}
        </div>
      )}

      <div className="appearance-group">
        <span className="appearance-group-title">Уменьшить анимации</span>
        <div className="appearance-segmented" role="group" aria-label="Настройка анимаций">
          <button
            type="button"
            aria-pressed={config.motionPreference === "system"}
            onClick={() => updateConfig({ motionPreference: "system" })}
          >
            Как в системе
          </button>
          <button
            type="button"
            aria-pressed={config.motionPreference === "full"}
            onClick={() => updateConfig({ motionPreference: "full" })}
          >
            Включены
          </button>
          <button
            type="button"
            aria-pressed={config.motionPreference === "reduced"}
            onClick={() => updateConfig({ motionPreference: "reduced" })}
          >
            Уменьшены
          </button>
        </div>
      </div>
    </>
  );
}

function PresetsTab() {
  const jsonInputRef = useRef<HTMLInputElement>(null);
  const config = useAppearanceStore((state) => state.config);
  const userPresets = useAppearanceStore((state) => state.userPresets);
  const saveUserPreset = useAppearanceStore((state) => state.saveUserPreset);
  const applyUserPreset = useAppearanceStore((state) => state.applyUserPreset);
  const overwriteUserPreset = useAppearanceStore((state) => state.overwriteUserPreset);
  const renameUserPreset = useAppearanceStore((state) => state.renameUserPreset);
  const deleteUserPreset = useAppearanceStore((state) => state.deleteUserPreset);
  const importConfig = useAppearanceStore((state) => state.importConfig);

  const [presetName, setPresetName] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState("");
  const [importCode, setImportCode] = useState("");
  const [codecError, setCodecError] = useState("");
  const [codecNotice, setCodecNotice] = useState("");
  const [exportingJson, setExportingJson] = useState(false);

  function handleSavePreset() {
    const saved = saveUserPreset(presetName);
    if (!saved) {
      setCodecError("Введите название пресета (до 40 символов).");
      return;
    }
    setPresetName("");
    setCodecError("");
    showToast(`Пресет «${saved.name}» сохранён`);
  }

  async function handleCopyCode() {
    setCodecError("");
    setCodecNotice("");
    const { code, strippedWallpaper, strippedLogo } = encodeThemeCode(config);
    try {
      await navigator.clipboard.writeText(code);
      showToast("Код темы скопирован");
      if (strippedWallpaper || strippedLogo) {
        setCodecNotice("Локальные файлы обоев и логотипа не включаются в код темы.");
      }
    } catch {
      setCodecError("Не удалось скопировать код темы в буфер обмена.");
    }
  }

  function handleImportCode() {
    setCodecError("");
    setCodecNotice("");
    const result = decodeThemeCode(importCode);
    if (!result.ok) {
      setCodecError(result.error);
      return;
    }
    importConfig(result.config);
    setImportCode("");
    showToast("Тема применена");
  }

  async function handleExportJson() {
    setCodecError("");
    setCodecNotice("");
    setExportingJson(true);
    try {
      const { json, strippedWallpaper, strippedLogo } = exportThemeJson(config);
      if (isTauri()) {
        if (!await saveThemeJson(json)) return;
        showToast("Файл темы сохранён");
      } else {
        const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
        const link = document.createElement("a");
        link.href = url;
        link.download = "xeoncraft-theme.json";
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
      }
      if (strippedWallpaper || strippedLogo) {
        setCodecNotice("Локальные файлы обоев и логотипа не включаются в JSON-файл.");
      }
    } catch {
      setCodecError("Не удалось сохранить файл темы.");
    } finally {
      setExportingJson(false);
    }
  }

  async function handleImportJsonFile(file: File) {
    setCodecError("");
    setCodecNotice("");
    if (file.size > 64 * 1024) {
      setCodecError("Файл темы слишком большой (максимум 64 КиБ).");
      return;
    }
    try {
      const text = await file.text();
      const result = importThemeJson(text);
      if (!result.ok) {
        setCodecError(result.error);
        return;
      }
      importConfig(result.config);
      showToast(result.name ? `Импортирована тема «${result.name}»` : "Тема импортирована");
    } catch {
      setCodecError("Не удалось прочитать файл темы.");
    }
  }

  return (
    <>
      <div className="appearance-group">
        <span className="appearance-group-title">Сохранить текущий вид</span>
        <div className="appearance-preset-save-row">
          <input
            type="text"
            placeholder="Название пресета (например, Вечерний лес)"
            maxLength={MAX_PRESET_NAME_LENGTH}
            value={presetName}
            onChange={(event) => {
              setPresetName(event.currentTarget.value);
              setCodecError("");
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                handleSavePreset();
              }
            }}
          />
          <Button variant="ghost" onClick={handleSavePreset} disabled={!presetName.trim()}>
            <Save size={14} aria-hidden="true" />
            Сохранить
          </Button>
        </div>
      </div>

      <div className="appearance-group">
        <span className="appearance-group-title">Сохранённые пресеты</span>
        {userPresets.length === 0 ? (
          <div className="appearance-card">
            <p className="field-hint">Пока нет пользовательских пресетов.</p>
          </div>
        ) : (
          <div className="appearance-user-presets">
            {userPresets.map((preset) => (
              <div key={preset.id} className="appearance-user-preset">
                {editingId === preset.id ? (
                  <input
                    type="text"
                    className="appearance-hex-input"
                    aria-label="Новое название пресета"
                    maxLength={MAX_PRESET_NAME_LENGTH}
                    value={editingName}
                    onChange={(event) => setEditingName(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        if (renameUserPreset(preset.id, editingName)) setEditingId(null);
                      } else if (event.key === "Escape") {
                        event.stopPropagation();
                        setEditingId(null);
                      }
                    }}
                  />
                ) : (
                  <span className="appearance-user-preset-name" title={preset.name}>
                    {preset.name}
                  </span>
                )}
                <div className="appearance-user-preset-actions">
                  {editingId === preset.id ? (
                    <button
                      type="button"
                      className="appearance-link-btn"
                      onClick={() => {
                        if (renameUserPreset(preset.id, editingName)) setEditingId(null);
                      }}
                    >
                      <Check size={12} aria-hidden="true" />
                      ОК
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="appearance-link-btn"
                        onClick={() => {
                          applyUserPreset(preset.id);
                          showToast(`Применён пресет «${preset.name}»`);
                        }}
                      >
                        Применить
                      </button>
                      <button
                        type="button"
                        className="appearance-link-btn"
                        title="Обновить из текущих настроек"
                        onClick={() => {
                          overwriteUserPreset(preset.id);
                          showToast(`Пресет «${preset.name}» обновлён`);
                        }}
                      >
                        <Save size={12} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="appearance-link-btn"
                        title="Переименовать"
                        aria-label={`Переименовать пресет ${preset.name}`}
                        onClick={() => {
                          setEditingId(preset.id);
                          setEditingName(preset.name);
                        }}
                      >
                        <Pencil size={12} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="appearance-link-btn is-danger"
                        title="Удалить пресет"
                        aria-label={`Удалить пресет ${preset.name}`}
                        onClick={() => {
                          deleteUserPreset(preset.id);
                          showToast("Пресет удалён", { variant: "info" });
                        }}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                      </button>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="appearance-group">
        <span className="appearance-group-title">Обмен, экспорт и импорт</span>
        <div className="appearance-card">
          {(config.backgroundType === "image" || config.logoMode === "image") && (
            <p className="field-hint">
              Локальные файлы обоев и логотипа не включаются в код темы и JSON-файл.
            </p>
          )}
          <div className="appearance-codec-actions">
            <Button variant="ghost" onClick={() => { void handleCopyCode(); }}>
              <Copy size={14} aria-hidden="true" />
              Копировать код темы
            </Button>
            <Button variant="ghost" onClick={() => { void handleExportJson(); }} disabled={exportingJson}>
              <Download size={14} aria-hidden="true" />
              Экспорт JSON
            </Button>
            <input
              ref={jsonInputRef}
              type="file"
              accept=".json,application/json"
              hidden
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void handleImportJsonFile(file);
              }}
            />
            <Button variant="ghost" onClick={() => jsonInputRef.current?.click()}>
              <Upload size={14} aria-hidden="true" />
              Импорт JSON
            </Button>
          </div>
          <div className="appearance-import-row">
            <input
              type="text"
              placeholder="Вставьте xeoncraft-theme:v1:..."
              spellCheck={false}
              value={importCode}
              onChange={(event) => {
                setImportCode(event.currentTarget.value);
                setCodecError("");
              }}
            />
            <Button variant="ghost" onClick={handleImportCode} disabled={!importCode.trim()}>
              Импортировать код
            </Button>
          </div>
          {codecNotice && <p className="notice" role="status">{codecNotice}</p>}
          {codecError && <p className="error" role="alert">{codecError}</p>}
        </div>
      </div>
    </>
  );
}
