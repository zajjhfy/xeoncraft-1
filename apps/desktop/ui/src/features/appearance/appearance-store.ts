import { create } from "zustand";
import type { NotificationTheme, ScreenSharePickerTheme } from "../../generated/protocol";
import {
  adjustColorForContrast,
  resolveEffectivePalette,
  type ContrastCheck,
} from "./appearance-color";
import {
  cloneAppearanceConfig,
  DEFAULT_APPEARANCE_CONFIG,
  FONT_FAMILY_MAP,
  MAX_USER_PRESETS,
  normalizeAppearanceConfig,
  normalizeHexColor,
  RADIUS_PRESET_MAP,
  resetAppearanceSection,
  sanitizePresetName,
  type AppearanceConfig,
  type AppearanceSectionId,
  type ThemeMode,
  type ThemePaletteTokens,
  type ThemePresetId,
  type UserAppearancePreset,
} from "./appearance-model";
import {
  APPEARANCE_PRESETS_KEY,
  APPEARANCE_STORAGE_KEY,
  loadAppearanceConfig,
  loadUserPresets,
  saveAppearanceConfig,
  saveUserPresets,
} from "./appearance-storage";
import {
  deleteCustomLogo,
  deleteWallpaper,
  loadCustomLogo,
  loadWallpaper,
  saveCustomLogo,
  saveWallpaper,
  validateLogoFile,
  validateWallpaperFile,
  type WallpaperMeta,
} from "./appearance-wallpaper";

export interface StyleTarget {
  style: Pick<CSSStyleDeclaration, "setProperty" | "removeProperty"> & {
    colorScheme?: string;
  };
  dataset: Record<string, string | undefined>;
}

export interface ApplyAppearanceOptions {
  systemPrefersDark: boolean;
  systemReducedMotion: boolean;
  wallpaperUrl: string | null;
  target?: StyleTarget;
}

export function isSafeBlobUrl(url: string | null | undefined): url is string {
  if (!url || !url.startsWith("blob:")) return false;
  if (/["'()\\\s]/.test(url)) return false;
  for (let i = 0; i < url.length; i += 1) {
    const code = url.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

export function applyAppearanceToDocument(
  config: AppearanceConfig,
  options: ApplyAppearanceOptions,
): void {
  const target: StyleTarget | undefined = options.target
    ?? (typeof document !== "undefined" ? (document.documentElement as unknown as StyleTarget) : undefined);
  if (!target) return;

  const palette = resolveEffectivePalette(config, options.systemPrefersDark);
  const font = FONT_FAMILY_MAP.get(config.fontFamily) ?? FONT_FAMILY_MAP.get("golos")!;
  const radius = RADIUS_PRESET_MAP.get(config.radiusPreset) ?? RADIUS_PRESET_MAP.get("standard")!;
  const { style, dataset } = target;

  style.colorScheme = palette.colorScheme;

  style.setProperty("--server-bg", palette.base.bg);
  style.setProperty("--server-bar", palette.base.bar);
  style.setProperty("--server-sidebar", palette.base.sidebar);
  style.setProperty("--server-surface", palette.base.surface);
  style.setProperty("--server-raised", palette.base.raised);
  style.setProperty("--server-border", palette.base.border);
  style.setProperty("--server-text", palette.base.text);
  style.setProperty("--server-muted", palette.base.muted);
  style.setProperty("--server-accent", palette.base.accent);
  style.setProperty("--server-green", palette.base.success);
  style.setProperty("--server-danger", palette.base.danger);
  style.setProperty("--server-warning", palette.base.warning);

  style.setProperty("--server-ink", palette.derived.ink);
  style.setProperty("--server-body", palette.derived.body);
  style.setProperty("--server-dim", palette.derived.dim);
  style.setProperty("--server-selected", palette.derived.selected);
  style.setProperty("--server-selected-border", palette.derived.selectedBorder);
  style.setProperty("--server-accent-hover", palette.derived.accentHover);
  style.setProperty("--server-accent-soft", palette.derived.accentSoft);
  style.setProperty("--server-hover-overlay", palette.derived.hoverOverlay);
  style.setProperty("--server-mention-bg", palette.derived.mentionBg);
  style.setProperty("--server-mention-bg-hover", palette.derived.mentionBgHover);
  style.setProperty("--server-danger-bg", palette.derived.dangerBg);
  style.setProperty("--server-danger-bg-hover", palette.derived.dangerBgHover);
  style.setProperty("--server-danger-border", palette.derived.dangerBorder);
  style.setProperty("--server-danger-text", palette.derived.dangerText);
  style.setProperty("--server-danger-solid", palette.derived.dangerSolid);
  style.setProperty("--server-danger-solid-hover", palette.derived.dangerSolidHover);
  style.setProperty("--server-danger-solid-border", palette.derived.dangerSolidBorder);
  style.setProperty("--server-danger-ink", palette.derived.dangerInk);
  style.setProperty("--server-notice-bg", palette.derived.noticeBg);
  style.setProperty("--server-notice-text", palette.derived.noticeText);
  style.setProperty("--server-backdrop", palette.derived.backdrop);
  style.setProperty("--server-scrollbar", palette.derived.scrollbar);
  style.setProperty("--server-shadow-sm", palette.derived.shadowSm);
  style.setProperty("--server-shadow-md", palette.derived.shadowMd);
  style.setProperty("--server-shadow-lg", palette.derived.shadowLg);
  style.setProperty("--message-hover", palette.derived.messageHover);

  const logoBg = config.logoMode === "classic"
    ? "#d0f789"
    : config.logoMode === "custom-color"
      ? config.logoBgColor
      : palette.base.accent;
  const logoFg = config.logoMode === "classic"
    ? "#192111"
    : config.logoMode === "custom-color"
      ? config.logoFgColor
      : palette.derived.ink;
  style.setProperty("--server-logo-bg", logoBg);
  style.setProperty("--server-logo-fg", logoFg);
  style.setProperty("--server-logo-radius", `${config.logoRadius}%`);
  const logoFont = FONT_FAMILY_MAP.get(config.logoFontFamily);
  style.setProperty("--server-logo-font", logoFont?.stack ?? null);

  style.setProperty("--radius-badge", `${radius.badge}px`);
  style.setProperty("--radius-control", `${radius.control}px`);
  style.setProperty("--radius-panel", `${radius.panel}px`);
  style.setProperty("--radius-card", `${radius.card}px`);
  style.setProperty("--radius-dialog", `${radius.dialog}px`);
  style.setProperty("--radius-avatar", `${radius.avatar}px`);

  style.setProperty("--app-font-family", font.stack);
  style.setProperty("--ui-scale", String(config.uiScale / 100));
  style.setProperty("--chat-font-size", `${config.chatFontSize}px`);

  style.setProperty("--appearance-bg-dim", `${config.backgroundDim}%`);
  style.setProperty("--appearance-bg-blur", `${config.backgroundBlur}px`);
  style.setProperty("--appearance-glass-opacity", `${config.glassOpacity}%`);

  const effectiveBgType = config.backgroundType === "image"
    ? (isSafeBlobUrl(options.wallpaperUrl) ? "image" : "theme")
    : config.backgroundType;

  if (effectiveBgType === "image" && isSafeBlobUrl(options.wallpaperUrl)) {
    style.setProperty("--appearance-wallpaper-url", `url("${options.wallpaperUrl}")`);
  } else {
    style.removeProperty("--appearance-wallpaper-url");
  }

  const reducedMotion = config.motionPreference === "reduced"
    || (config.motionPreference === "system" && options.systemReducedMotion);

  dataset.colorScheme = palette.colorScheme;
  dataset.theme = palette.presetId;
  dataset.avatarShape = config.avatarShape;
  dataset.messageStyle = config.messageStyle;
  dataset.chatWidth = config.chatWidth;
  dataset.groupedTimestamps = config.groupedTimestamps;
  dataset.bgType = effectiveBgType;
  dataset.bgScope = config.backgroundScope;
  dataset.bgGradient = config.backgroundGradientId;
  dataset.bgPattern = config.backgroundPatternId;
  dataset.reducedMotion = reducedMotion ? "true" : "false";
}

function readMatchMedia(query: string): boolean {
  try {
    return typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(query).matches
      : false;
  } catch {
    return false;
  }
}

function revokeObjectUrl(url: string | null): void {
  if (!url) return;
  try {
    if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(url);
    }
  } catch {
    /* Ignore invalid URL errors. */
  }
}

function createObjectUrl(blob: Blob): string | null {
  try {
    if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      const url = URL.createObjectURL(blob);
      return isSafeBlobUrl(url) ? url : null;
    }
  } catch {
    /* Fallback to null if object URLs are unavailable. */
  }
  return null;
}

function generatePresetId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `preset-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface AppearanceState {
  config: AppearanceConfig;
  userPresets: UserAppearancePreset[];
  systemPrefersDark: boolean;
  systemReducedMotion: boolean;
  wallpaperUrl: string | null;
  wallpaperMeta: WallpaperMeta | null;
  wallpaperLoading: boolean;
  wallpaperError: string | null;
  logoUrl: string | null;
  logoMeta: WallpaperMeta | null;
  logoLoading: boolean;
  logoError: string | null;
  storageError: boolean;
  updateConfig: (patch: Partial<AppearanceConfig>) => void;
  selectPreset: (presetId: ThemePresetId) => void;
  setThemeMode: (mode: ThemeMode) => void;
  setCustomAccent: (hex: string | null) => void;
  setCustomColor: (key: keyof ThemePaletteTokens, hex: string | null) => void;
  resetCustomColors: () => void;
  fixContrastPair: (checkId: ContrastCheck["id"]) => void;
  resetSection: (section: Exclude<AppearanceSectionId, "presets">) => void;
  resetAll: () => void;
  uploadWallpaper: (file: File) => Promise<boolean>;
  clearWallpaper: () => Promise<void>;
  uploadLogo: (file: File) => Promise<boolean>;
  clearLogo: () => Promise<void>;
  saveUserPreset: (name: string) => UserAppearancePreset | null;
  applyUserPreset: (id: string) => void;
  overwriteUserPreset: (id: string) => void;
  renameUserPreset: (id: string, name: string) => boolean;
  deleteUserPreset: (id: string) => void;
  importConfig: (config: AppearanceConfig) => void;
}

export const useAppearanceStore = create<AppearanceState>((set, get) => {
  const commitConfig = (nextRaw: AppearanceConfig) => {
    const next = normalizeAppearanceConfig(nextRaw);
    const saved = saveAppearanceConfig(next);
    const { systemPrefersDark, systemReducedMotion, wallpaperUrl } = get();
    set({ config: next, storageError: !saved });
    applyAppearanceToDocument(next, { systemPrefersDark, systemReducedMotion, wallpaperUrl });
  };

  const commitPresets = (nextPresets: UserAppearancePreset[]) => {
    const saved = saveUserPresets(nextPresets);
    set({ userPresets: nextPresets, storageError: !saved });
  };

  return {
    config: DEFAULT_APPEARANCE_CONFIG,
    userPresets: [],
    systemPrefersDark: true,
    systemReducedMotion: false,
    wallpaperUrl: null,
    wallpaperMeta: null,
    wallpaperLoading: false,
    wallpaperError: null,
    logoUrl: null,
    logoMeta: null,
    logoLoading: false,
    logoError: null,
    storageError: false,

    updateConfig: (patch) => {
      const current = get().config;
      commitConfig({
        ...current,
        ...patch,
        customColors: patch.customColors ? { ...patch.customColors } : { ...current.customColors },
      });
    },

    selectPreset: (presetId) => {
      const current = get().config;
      commitConfig({
        ...current,
        themeMode: "manual",
        presetId,
        customAccent: null,
        customColors: {},
      });
    },

    setThemeMode: (themeMode) => {
      const current = get().config;
      commitConfig({
        ...current,
        themeMode,
        customAccent: null,
        customColors: {},
      });
    },

    setCustomAccent: (hex) => {
      const current = get().config;
      const normalized = hex === null ? null : normalizeHexColor(hex);
      if (hex !== null && !normalized) return;
      const customColors = { ...current.customColors };
      delete customColors.accent;
      commitConfig({ ...current, customAccent: normalized, customColors });
    },

    setCustomColor: (key, hex) => {
      const current = get().config;
      const customColors = { ...current.customColors };
      if (hex === null) {
        delete customColors[key];
      } else {
        const normalized = normalizeHexColor(hex);
        if (!normalized) return;
        customColors[key] = normalized;
      }
      commitConfig({ ...current, customColors });
    },

    resetCustomColors: () => {
      const current = get().config;
      commitConfig({ ...current, customAccent: null, customColors: {} });
    },

    fixContrastPair: (checkId) => {
      const { config, systemPrefersDark } = get();
      const palette = resolveEffectivePalette(config, systemPrefersDark);
      const check = palette.contrastChecks.find((item) => item.id === checkId);
      if (!check || check.level !== "fail") return;

      if (check.id === "ink-accent") {
        const fixedAccent = adjustColorForContrast(check.bg, check.fg, 4.5);
        commitConfig({
          ...config,
          customAccent: fixedAccent,
          customColors: { ...config.customColors, accent: fixedAccent },
        });
        return;
      }

      const fixedFg = adjustColorForContrast(check.fg, check.bg, 4.5);
      const key = check.fgKey as keyof ThemePaletteTokens;
      commitConfig({
        ...config,
        customColors: { ...config.customColors, [key]: fixedFg },
      });
    },

    resetSection: (section) => {
      commitConfig(resetAppearanceSection(get().config, section));
    },

    resetAll: () => {
      commitConfig(cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG));
    },

    uploadWallpaper: async (file) => {
      const validationError = validateWallpaperFile(file);
      if (validationError) {
        set({ wallpaperError: validationError });
        return false;
      }
      set({ wallpaperLoading: true, wallpaperError: null });
      try {
        const record = await saveWallpaper(file);
        const nextUrl = createObjectUrl(record.blob);
        if (!nextUrl) {
          set({ wallpaperLoading: false, wallpaperError: "Не удалось создать предпросмотр изображения." });
          return false;
        }
        const previousUrl = get().wallpaperUrl;
        const nextConfig: AppearanceConfig = {
          ...get().config,
          backgroundType: "image",
        };
        const saved = saveAppearanceConfig(nextConfig);
        const { systemPrefersDark, systemReducedMotion } = get();
        set({
          config: nextConfig,
          wallpaperUrl: nextUrl,
          wallpaperMeta: {
            name: record.name,
            mime: record.mime,
            size: record.size,
            updatedAt: record.updatedAt,
          },
          wallpaperLoading: false,
          wallpaperError: null,
          storageError: !saved,
        });
        applyAppearanceToDocument(nextConfig, {
          systemPrefersDark,
          systemReducedMotion,
          wallpaperUrl: nextUrl,
        });
        revokeObjectUrl(previousUrl);
        return true;
      } catch (error) {
        const message = error instanceof Error && error.message
          ? error.message
          : "Не удалось сохранить изображение в локальное хранилище.";
        set({ wallpaperLoading: false, wallpaperError: message });
        return false;
      }
    },

    clearWallpaper: async () => {
      const previousUrl = get().wallpaperUrl;
      const current = get().config;
      const nextConfig: AppearanceConfig = current.backgroundType === "image"
        ? { ...current, backgroundType: "theme" }
        : current;
      const saved = saveAppearanceConfig(nextConfig);
      const { systemPrefersDark, systemReducedMotion } = get();
      set({
        config: nextConfig,
        wallpaperUrl: null,
        wallpaperMeta: null,
        wallpaperError: null,
        storageError: !saved,
      });
      applyAppearanceToDocument(nextConfig, {
        systemPrefersDark,
        systemReducedMotion,
        wallpaperUrl: null,
      });
      revokeObjectUrl(previousUrl);
      try {
        await deleteWallpaper();
      } catch {
        /* Ignore IndexedDB cleanup failures; active wallpaper is already cleared. */
      }
    },

    uploadLogo: async (file) => {
      const validationError = validateLogoFile(file);
      if (validationError) {
        set({ logoError: validationError });
        return false;
      }
      set({ logoLoading: true, logoError: null });
      try {
        const record = await saveCustomLogo(file);
        const nextUrl = createObjectUrl(record.blob);
        if (!nextUrl) {
          set({ logoLoading: false, logoError: "Не удалось создать предпросмотр логотипа." });
          return false;
        }
        const previousUrl = get().logoUrl;
        const nextConfig: AppearanceConfig = {
          ...get().config,
          logoMode: "image",
        };
        const saved = saveAppearanceConfig(nextConfig);
        const { systemPrefersDark, systemReducedMotion, wallpaperUrl } = get();
        set({
          config: nextConfig,
          logoUrl: nextUrl,
          logoMeta: {
            name: record.name,
            mime: record.mime,
            size: record.size,
            updatedAt: record.updatedAt,
          },
          logoLoading: false,
          logoError: null,
          storageError: !saved,
        });
        applyAppearanceToDocument(nextConfig, {
          systemPrefersDark,
          systemReducedMotion,
          wallpaperUrl,
        });
        revokeObjectUrl(previousUrl);
        return true;
      } catch (error) {
        const message = error instanceof Error && error.message
          ? error.message
          : "Не удалось сохранить логотип в локальное хранилище.";
        set({ logoLoading: false, logoError: message });
        return false;
      }
    },

    clearLogo: async () => {
      const previousUrl = get().logoUrl;
      const current = get().config;
      const nextConfig: AppearanceConfig = current.logoMode === "image"
        ? { ...current, logoMode: "accent" }
        : current;
      const saved = saveAppearanceConfig(nextConfig);
      const { systemPrefersDark, systemReducedMotion, wallpaperUrl } = get();
      set({
        config: nextConfig,
        logoUrl: null,
        logoMeta: null,
        logoError: null,
        storageError: !saved,
      });
      applyAppearanceToDocument(nextConfig, {
        systemPrefersDark,
        systemReducedMotion,
        wallpaperUrl,
      });
      revokeObjectUrl(previousUrl);
      try {
        await deleteCustomLogo();
      } catch {
        /* Ignore IndexedDB cleanup failures; active logo is already cleared. */
      }
    },

    saveUserPreset: (rawName) => {
      const name = sanitizePresetName(rawName);
      if (!name) return null;
      const now = Date.now();
      const preset: UserAppearancePreset = {
        id: generatePresetId(),
        name,
        createdAt: now,
        updatedAt: now,
        config: cloneAppearanceConfig(get().config),
      };
      const next = [preset, ...get().userPresets].slice(0, MAX_USER_PRESETS);
      commitPresets(next);
      return preset;
    },

    applyUserPreset: (id) => {
      const found = get().userPresets.find((preset) => preset.id === id);
      if (!found) return;
      commitConfig(cloneAppearanceConfig(found.config));
    },

    overwriteUserPreset: (id) => {
      const now = Date.now();
      const snapshot = cloneAppearanceConfig(get().config);
      const next = get().userPresets.map((preset) => (
        preset.id === id ? { ...preset, config: snapshot, updatedAt: now } : preset
      ));
      commitPresets(next);
    },

    renameUserPreset: (id, rawName) => {
      const name = sanitizePresetName(rawName);
      if (!name) return false;
      const now = Date.now();
      const next = get().userPresets.map((preset) => (
        preset.id === id ? { ...preset, name, updatedAt: now } : preset
      ));
      commitPresets(next);
      return true;
    },

    deleteUserPreset: (id) => {
      const next = get().userPresets.filter((preset) => preset.id !== id);
      commitPresets(next);
    },

    importConfig: (rawConfig) => {
      commitConfig(cloneAppearanceConfig(normalizeAppearanceConfig(rawConfig)));
    },
  };
});

let initialized = false;
let cleanupListeners: (() => void) | null = null;

export function initAppearance(): () => void {
  const config = loadAppearanceConfig();
  const userPresets = loadUserPresets();
  const systemPrefersDark = readMatchMedia("(prefers-color-scheme: dark)");
  const systemReducedMotion = readMatchMedia("(prefers-reduced-motion: reduce)");

  const previousUrl = useAppearanceStore.getState().wallpaperUrl;
  useAppearanceStore.setState({
    config,
    userPresets,
    systemPrefersDark,
    systemReducedMotion,
  });

  applyAppearanceToDocument(config, {
    systemPrefersDark,
    systemReducedMotion,
    wallpaperUrl: previousUrl,
  });

  if (!initialized && typeof window !== "undefined") {
    initialized = true;
    const cleanups: (() => void)[] = [];

    if (typeof window.matchMedia === "function") {
      const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");
      const motionMedia = window.matchMedia("(prefers-reduced-motion: reduce)");

      const onDarkChange = (event: MediaQueryListEvent) => {
        useAppearanceStore.setState({ systemPrefersDark: event.matches });
        const state = useAppearanceStore.getState();
        applyAppearanceToDocument(state.config, {
          systemPrefersDark: event.matches,
          systemReducedMotion: state.systemReducedMotion,
          wallpaperUrl: state.wallpaperUrl,
        });
      };

      const onMotionChange = (event: MediaQueryListEvent) => {
        useAppearanceStore.setState({ systemReducedMotion: event.matches });
        const state = useAppearanceStore.getState();
        applyAppearanceToDocument(state.config, {
          systemPrefersDark: state.systemPrefersDark,
          systemReducedMotion: event.matches,
          wallpaperUrl: state.wallpaperUrl,
        });
      };

      darkMedia.addEventListener("change", onDarkChange);
      motionMedia.addEventListener("change", onMotionChange);
      cleanups.push(() => darkMedia.removeEventListener("change", onDarkChange));
      cleanups.push(() => motionMedia.removeEventListener("change", onMotionChange));
    }

    const onStorage = (event: StorageEvent) => {
      if (event.key === APPEARANCE_STORAGE_KEY) {
        const nextConfig = loadAppearanceConfig();
        const state = useAppearanceStore.getState();
        useAppearanceStore.setState({ config: nextConfig });
        applyAppearanceToDocument(nextConfig, {
          systemPrefersDark: state.systemPrefersDark,
          systemReducedMotion: state.systemReducedMotion,
          wallpaperUrl: state.wallpaperUrl,
        });
      } else if (event.key === APPEARANCE_PRESETS_KEY) {
        useAppearanceStore.setState({ userPresets: loadUserPresets() });
      }
    };

    window.addEventListener("storage", onStorage);
    cleanups.push(() => window.removeEventListener("storage", onStorage));

    const onBeforeUnload = () => {
      const state = useAppearanceStore.getState();
      if (state.wallpaperUrl) revokeObjectUrl(state.wallpaperUrl);
      if (state.logoUrl) revokeObjectUrl(state.logoUrl);
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    cleanups.push(() => window.removeEventListener("beforeunload", onBeforeUnload));

    cleanupListeners = () => {
      for (const fn of cleanups) fn();
      initialized = false;
      cleanupListeners = null;
    };

    void loadWallpaper().then((record) => {
      if (!record) return;
      const url = createObjectUrl(record.blob);
      if (!url) return;
      const prev = useAppearanceStore.getState().wallpaperUrl;
      const state = useAppearanceStore.getState();
      useAppearanceStore.setState({
        wallpaperUrl: url,
        wallpaperMeta: {
          name: record.name,
          mime: record.mime,
          size: record.size,
          updatedAt: record.updatedAt,
        },
      });
      applyAppearanceToDocument(state.config, {
        systemPrefersDark: state.systemPrefersDark,
        systemReducedMotion: state.systemReducedMotion,
        wallpaperUrl: url,
      });
      revokeObjectUrl(prev);
    });

    void loadCustomLogo().then((record) => {
      if (!record) return;
      const url = createObjectUrl(record.blob);
      if (!url) return;
      const prev = useAppearanceStore.getState().logoUrl;
      useAppearanceStore.setState({
        logoUrl: url,
        logoMeta: {
          name: record.name,
          mime: record.mime,
          size: record.size,
          updatedAt: record.updatedAt,
        },
      });
      revokeObjectUrl(prev);
    });
  }

  return () => {
    cleanupListeners?.();
  };
}

export function buildScreenSharePickerTheme(
  config: AppearanceConfig,
  systemPrefersDark: boolean,
): ScreenSharePickerTheme {
  const palette = resolveEffectivePalette(config, systemPrefersDark);
  const radius = RADIUS_PRESET_MAP.get(config.radiusPreset) ?? RADIUS_PRESET_MAP.get("standard")!;
  return {
    dark: palette.colorScheme === "dark",
    bg: palette.base.bg,
    bar: palette.base.bar,
    sidebar: palette.base.sidebar,
    surface: palette.base.surface,
    raised: palette.base.raised,
    border: palette.base.border,
    selected: palette.derived.selected,
    selected_border: palette.derived.selectedBorder,
    accent: palette.base.accent,
    accent_hover: palette.derived.accentHover,
    ink: palette.derived.ink,
    text: palette.base.text,
    body: palette.derived.body,
    muted: palette.base.muted,
    dim: palette.derived.dim,
    radius_control: radius.control,
    radius_panel: radius.panel,
    radius_card: radius.card,
    font_family: config.fontFamily,
  };
}

export function getCurrentScreenSharePickerTheme(): ScreenSharePickerTheme {
  const { config, systemPrefersDark } = useAppearanceStore.getState();
  return buildScreenSharePickerTheme(config, systemPrefersDark);
}

export function buildNotificationTheme(
  config: AppearanceConfig,
  systemPrefersDark: boolean,
  systemReducedMotion: boolean,
): NotificationTheme {
  const palette = resolveEffectivePalette(config, systemPrefersDark);
  const radius = RADIUS_PRESET_MAP.get(config.radiusPreset) ?? RADIUS_PRESET_MAP.get("standard")!;
  const reducedMotion = config.motionPreference === "reduced"
    || (config.motionPreference === "system" && systemReducedMotion);
  return {
    dark: palette.colorScheme === "dark",
    bg: palette.base.bg,
    surface: palette.base.surface,
    raised: palette.base.raised,
    border: palette.base.border,
    accent: palette.base.accent,
    warning: palette.base.warning,
    ink: palette.derived.ink,
    text: palette.base.text,
    body: palette.derived.body,
    muted: palette.base.muted,
    dim: palette.derived.dim,
    font_family: config.fontFamily,
    radius_card: radius.card,
    radius_control: radius.control,
    radius_badge: radius.badge,
    avatar_shape: config.avatarShape,
    layout: config.notificationLayout,
    width: config.notificationWidth,
    opacity: config.notificationOpacity,
    accent_bar: config.notificationAccentBar,
    highlight_mentions: config.notificationHighlightMentions,
    show_avatar: config.notificationShowAvatar,
    show_progress: config.notificationShowProgress,
    animation: config.notificationAnimation,
    reduced_motion: reducedMotion,
  };
}

export function getCurrentNotificationTheme(): NotificationTheme {
  const { config, systemPrefersDark, systemReducedMotion } = useAppearanceStore.getState();
  return buildNotificationTheme(config, systemPrefersDark, systemReducedMotion);
}
