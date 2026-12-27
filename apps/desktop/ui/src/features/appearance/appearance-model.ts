export const APPEARANCE_SCHEMA_VERSION = 1;
export const MAX_PRESET_NAME_LENGTH = 40;
export const MAX_USER_PRESETS = 50;

export const MIN_UI_SCALE = 85;
export const MAX_UI_SCALE = 125;
export const UI_SCALE_STEP = 5;

export const MIN_CHAT_FONT_SIZE = 12;
export const MAX_CHAT_FONT_SIZE = 20;
export const CHAT_FONT_SIZE_STEP = 1;

export const MIN_BACKGROUND_DIM = 0;
export const MAX_BACKGROUND_DIM = 90;
export const BACKGROUND_DIM_STEP = 5;

export const MIN_BACKGROUND_BLUR = 0;
export const MAX_BACKGROUND_BLUR = 24;
export const BACKGROUND_BLUR_STEP = 1;

export const MIN_GLASS_OPACITY = 55;
export const MAX_GLASS_OPACITY = 95;
export const GLASS_OPACITY_STEP = 5;

export const MIN_NOTIFICATION_WIDTH = 280;
export const MAX_NOTIFICATION_WIDTH = 420;
export const NOTIFICATION_WIDTH_STEP = 20;

export const MIN_NOTIFICATION_OPACITY = 65;
export const MAX_NOTIFICATION_OPACITY = 100;
export const NOTIFICATION_OPACITY_STEP = 5;

export type ColorScheme = "dark" | "light";
export type ThemeMode = "manual" | "system";

export type DarkPresetId = "forest" | "contrast" | "oled" | "graphite" | "midnight" | "amber";
export type LightPresetId = "light-forest" | "light-contrast";
export type ThemePresetId = DarkPresetId | LightPresetId;

export type FontFamilyId = "golos" | "inter" | "nunito" | "jetbrains-mono" | "system";
export type RadiusPresetId = "sharp" | "standard" | "soft";
export type AvatarShape = "rounded" | "circle";
export type MessageStyle = "classic" | "compact" | "cards";
export type ChatWidth = "full" | "comfortable";
export type TimeFormat = "24h" | "12h";
export type GroupedTimestamps = "hover" | "always";

export type BackgroundType = "theme" | "gradient" | "pattern" | "image";
export type BackgroundScope = "chat" | "app";
export type GradientId =
  | "forest-mist"
  | "aurora"
  | "twilight"
  | "amber-dusk"
  | "ocean-depth"
  | "meadow-light"
  | "peach-dawn"
  | "monochrome";
export type PatternId =
  | "dots"
  | "grid"
  | "diagonal"
  | "diamonds"
  | "crosshatch"
  | "waves";
export type MotionPreference = "system" | "full" | "reduced";
export type LogoMode = "accent" | "classic" | "custom-color" | "image";
export type NotificationLayoutStyle = "standard" | "compact";
export type NotificationAnimationStyle = "slide" | "fade" | "none";

export const DEFAULT_LOGO_BG = "#d0f789";
export const DEFAULT_LOGO_FG = "#172112";
export const MAX_LOGO_RADIUS = 50;

export type AppearanceSectionId = "colors" | "typography" | "background" | "notifications" | "presets";

export interface ThemePaletteTokens {
  bg: string;
  bar: string;
  sidebar: string;
  surface: string;
  raised: string;
  border: string;
  text: string;
  muted: string;
  accent: string;
  success: string;
  danger: string;
  warning: string;
}

export const PALETTE_TOKEN_KEYS: readonly (keyof ThemePaletteTokens)[] = [
  "bg",
  "bar",
  "sidebar",
  "surface",
  "raised",
  "border",
  "text",
  "muted",
  "accent",
  "success",
  "danger",
  "warning",
];

export interface ExactDerivedPalette {
  selected: string;
  selectedBorder: string;
  body: string;
  dim: string;
  ink: string;
}

export interface ThemePresetDefinition {
  id: ThemePresetId;
  name: string;
  description: string;
  colorScheme: ColorScheme;
  tokens: ThemePaletteTokens;
  exactDerived?: ExactDerivedPalette;
}

export const THEME_PRESETS: readonly ThemePresetDefinition[] = [
  {
    id: "forest",
    name: "Тёмная · Лес",
    description: "Фирменная спокойная палитра Xeoncraft",
    colorScheme: "dark",
    tokens: {
      bg: "#141916",
      bar: "#161d18",
      sidebar: "#101512",
      surface: "#1b241e",
      raised: "#202a22",
      border: "#2b352d",
      text: "#f2f5ef",
      muted: "#a5b0a5",
      accent: "#d0f789",
      success: "#88de9a",
      danger: "#e05a61",
      warning: "#e8bd6b",
    },
    exactDerived: {
      selected: "#283721",
      selectedBorder: "#3a5232",
      body: "#d4dfd4",
      dim: "#95a599",
      ink: "#172112",
    },
  },
  {
    id: "contrast",
    name: "Контрастная",
    description: "Тёмная палитра повышенной чёткости",
    colorScheme: "dark",
    tokens: {
      bg: "#090c0a",
      bar: "#121713",
      sidebar: "#0c100d",
      surface: "#18201a",
      raised: "#252f27",
      border: "#59685d",
      text: "#ffffff",
      muted: "#d5dfd5",
      accent: "#d0f789",
      success: "#88de9a",
      danger: "#ff6b72",
      warning: "#f2c96b",
    },
    exactDerived: {
      selected: "#303e24",
      selectedBorder: "#91aa7f",
      body: "#f2f6f2",
      dim: "#c0ccc0",
      ink: "#172112",
    },
  },
  {
    id: "oled",
    name: "OLED · Ночь",
    description: "Глубокий чёрный фон с тонкими границами",
    colorScheme: "dark",
    tokens: {
      bg: "#000000",
      bar: "#050605",
      sidebar: "#000000",
      surface: "#0b0d0c",
      raised: "#141816",
      border: "#232a25",
      text: "#f4f7f4",
      muted: "#9da8a0",
      accent: "#c8f57c",
      success: "#7ee094",
      danger: "#e55b62",
      warning: "#e8be68",
    },
  },
  {
    id: "graphite",
    name: "Графит",
    description: "Нейтральная серая студийная палитра",
    colorScheme: "dark",
    tokens: {
      bg: "#17181a",
      bar: "#1b1d20",
      sidebar: "#121315",
      surface: "#212327",
      raised: "#2a2d33",
      border: "#363a42",
      text: "#f3f4f6",
      muted: "#a3a8b3",
      accent: "#93c5fd",
      success: "#6ee7b7",
      danger: "#f87171",
      warning: "#fbbf24",
    },
  },
  {
    id: "midnight",
    name: "Полночь",
    description: "Холодная сине-сланцевая тема",
    colorScheme: "dark",
    tokens: {
      bg: "#0f1522",
      bar: "#121a2a",
      sidebar: "#0b101b",
      surface: "#172033",
      raised: "#1f2b42",
      border: "#2c3b57",
      text: "#eef3fc",
      muted: "#9aa9c4",
      accent: "#7dd3fc",
      success: "#6ee7b7",
      danger: "#fb7185",
      warning: "#facc15",
    },
  },
  {
    id: "amber",
    name: "Янтарь",
    description: "Тёплая тёмная палитра в оттенках кофе",
    colorScheme: "dark",
    tokens: {
      bg: "#1a1511",
      bar: "#201a15",
      sidebar: "#14100d",
      surface: "#261f19",
      raised: "#312820",
      border: "#44372c",
      text: "#f7f1e8",
      muted: "#b8a998",
      accent: "#f6be68",
      success: "#8fd694",
      danger: "#e86a68",
      warning: "#f3b352",
    },
  },
  {
    id: "light-forest",
    name: "Светлая · Лес",
    description: "Мягкая дневная тема в эстетике Xeoncraft",
    colorScheme: "light",
    tokens: {
      bg: "#f4f7f3",
      bar: "#eaf0e8",
      sidebar: "#e3ebe0",
      surface: "#ffffff",
      raised: "#edf3eb",
      border: "#cbd6c8",
      text: "#162118",
      muted: "#4d5e50",
      accent: "#2d6a32",
      success: "#1f7a3d",
      danger: "#c43038",
      warning: "#a86408",
    },
  },
  {
    id: "light-contrast",
    name: "Светлая · Контрастная",
    description: "Максимальная читаемость при ярком свете",
    colorScheme: "light",
    tokens: {
      bg: "#ffffff",
      bar: "#f2f5f2",
      sidebar: "#eef2ee",
      surface: "#ffffff",
      raised: "#e4ebe4",
      border: "#6f7f72",
      text: "#0a100b",
      muted: "#2f3d32",
      accent: "#1b5922",
      success: "#14632d",
      danger: "#b01e26",
      warning: "#8c4f00",
    },
  },
];

export const DARK_PRESETS: readonly ThemePresetDefinition[] = THEME_PRESETS.filter(
  (preset) => preset.colorScheme === "dark",
);

export const LIGHT_PRESETS: readonly ThemePresetDefinition[] = THEME_PRESETS.filter(
  (preset) => preset.colorScheme === "light",
);

export const THEME_PRESET_MAP: ReadonlyMap<ThemePresetId, ThemePresetDefinition> = new Map(
  THEME_PRESETS.map((preset) => [preset.id, preset]),
);

export const ACCENT_SWATCHES: readonly { label: string; color: string }[] = [
  { label: "Лайм", color: "#d0f789" },
  { label: "Лесной", color: "#2d6a32" },
  { label: "Изумруд", color: "#4ade80" },
  { label: "Бирюза", color: "#2dd4bf" },
  { label: "Небо", color: "#60a5fa" },
  { label: "Индиго", color: "#818cf8" },
  { label: "Фиалка", color: "#c084fc" },
  { label: "Роза", color: "#fb7185" },
  { label: "Янтарь", color: "#f6be68" },
  { label: "Коралл", color: "#fb923c" },
];

export interface FontFamilyDefinition {
  id: FontFamilyId;
  name: string;
  description: string;
  stack: string;
}

export const FONT_FAMILIES: readonly FontFamilyDefinition[] = [
  {
    id: "golos",
    name: "Golos Text",
    description: "Встроенный по умолчанию",
    stack: '"Golos Text", system-ui, -apple-system, "Segoe UI", sans-serif',
  },
  {
    id: "inter",
    name: "Inter",
    description: "Чёткий гротеск для UI",
    stack: '"Inter Variable", system-ui, -apple-system, "Segoe UI", sans-serif',
  },
  {
    id: "nunito",
    name: "Nunito",
    description: "Мягкие скруглённые формы",
    stack: '"Nunito Variable", system-ui, -apple-system, "Segoe UI", sans-serif',
  },
  {
    id: "jetbrains-mono",
    name: "JetBrains Mono",
    description: "Моноширинный стиль",
    stack: '"JetBrains Mono Variable", ui-monospace, SFMono-Regular, Consolas, monospace',
  },
  {
    id: "system",
    name: "Системный",
    description: "Шрифт операционной системы",
    stack: 'system-ui, -apple-system, "Segoe UI", sans-serif',
  },
];

export const FONT_FAMILY_MAP: ReadonlyMap<FontFamilyId, FontFamilyDefinition> = new Map(
  FONT_FAMILIES.map((font) => [font.id, font]),
);

export interface RadiusPresetDefinition {
  id: RadiusPresetId;
  name: string;
  badge: number;
  control: number;
  panel: number;
  card: number;
  dialog: number;
  avatar: number;
}

export const RADIUS_PRESETS: readonly RadiusPresetDefinition[] = [
  { id: "sharp", name: "Строгие", badge: 2, control: 4, panel: 5, card: 6, dialog: 8, avatar: 6 },
  { id: "standard", name: "Стандартные", badge: 6, control: 8, panel: 11, card: 12, dialog: 16, avatar: 12 },
  { id: "soft", name: "Мягкие", badge: 8, control: 12, panel: 16, card: 18, dialog: 22, avatar: 16 },
];

export const RADIUS_PRESET_MAP: ReadonlyMap<RadiusPresetId, RadiusPresetDefinition> = new Map(
  RADIUS_PRESETS.map((preset) => [preset.id, preset]),
);

export interface GradientPresetDefinition {
  id: GradientId;
  name: string;
  tone: ColorScheme;
}

export const GRADIENT_PRESETS: readonly GradientPresetDefinition[] = [
  { id: "forest-mist", name: "Лесной туман", tone: "dark" },
  { id: "aurora", name: "Аврора", tone: "dark" },
  { id: "twilight", name: "Сумерки", tone: "dark" },
  { id: "amber-dusk", name: "Янтарный закат", tone: "dark" },
  { id: "ocean-depth", name: "Глубина океана", tone: "dark" },
  { id: "meadow-light", name: "Светлый луг", tone: "light" },
  { id: "peach-dawn", name: "Персиковый рассвет", tone: "light" },
  { id: "monochrome", name: "Монохром", tone: "dark" },
];

export interface PatternPresetDefinition {
  id: PatternId;
  name: string;
}

export const PATTERN_PRESETS: readonly PatternPresetDefinition[] = [
  { id: "dots", name: "Точки" },
  { id: "grid", name: "Сетка" },
  { id: "diagonal", name: "Диагонали" },
  { id: "diamonds", name: "Ромбы" },
  { id: "crosshatch", name: "Штриховка" },
  { id: "waves", name: "Орбиты" },
];

export interface AppearanceConfig {
  version: number;
  themeMode: ThemeMode;
  presetId: ThemePresetId;
  systemDarkPresetId: DarkPresetId;
  systemLightPresetId: LightPresetId;
  customAccent: string | null;
  customColors: Partial<ThemePaletteTokens>;
  uiScale: number;
  chatFontSize: number;
  fontFamily: FontFamilyId;
  radiusPreset: RadiusPresetId;
  avatarShape: AvatarShape;
  messageStyle: MessageStyle;
  chatWidth: ChatWidth;
  timeFormat: TimeFormat;
  groupedTimestamps: GroupedTimestamps;
  backgroundType: BackgroundType;
  backgroundGradientId: GradientId;
  backgroundPatternId: PatternId;
  backgroundDim: number;
  backgroundBlur: number;
  backgroundScope: BackgroundScope;
  glassOpacity: number;
  motionPreference: MotionPreference;
  logoMode: LogoMode;
  logoBgColor: string;
  logoFgColor: string;
  logoFontFamily: FontFamilyId;
  logoRadius: number;
  notificationLayout: NotificationLayoutStyle;
  notificationWidth: number;
  notificationOpacity: number;
  notificationAccentBar: boolean;
  notificationHighlightMentions: boolean;
  notificationShowAvatar: boolean;
  notificationShowProgress: boolean;
  notificationAnimation: NotificationAnimationStyle;
}

export interface UserAppearancePreset {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  config: AppearanceConfig;
}

export const DEFAULT_APPEARANCE_CONFIG: AppearanceConfig = {
  version: APPEARANCE_SCHEMA_VERSION,
  themeMode: "manual",
  presetId: "forest",
  systemDarkPresetId: "forest",
  systemLightPresetId: "light-forest",
  customAccent: null,
  customColors: {},
  uiScale: 100,
  chatFontSize: 15,
  fontFamily: "golos",
  radiusPreset: "standard",
  avatarShape: "rounded",
  messageStyle: "classic",
  chatWidth: "full",
  timeFormat: "24h",
  groupedTimestamps: "hover",
  backgroundType: "theme",
  backgroundGradientId: "forest-mist",
  backgroundPatternId: "dots",
  backgroundDim: 40,
  backgroundBlur: 0,
  backgroundScope: "chat",
  glassOpacity: 80,
  motionPreference: "system",
  logoMode: "accent",
  logoBgColor: DEFAULT_LOGO_BG,
  logoFgColor: DEFAULT_LOGO_FG,
  logoFontFamily: "golos",
  logoRadius: 26,
  notificationLayout: "standard",
  notificationWidth: 340,
  notificationOpacity: 95,
  notificationAccentBar: true,
  notificationHighlightMentions: true,
  notificationShowAvatar: true,
  notificationShowProgress: true,
  notificationAnimation: "slide",
};

const VALID_THEME_MODES = new Set<ThemeMode>(["manual", "system"]);
const VALID_PRESET_IDS = new Set<ThemePresetId>(THEME_PRESETS.map((preset) => preset.id));
const VALID_DARK_PRESET_IDS = new Set<DarkPresetId>(
  DARK_PRESETS.map((preset) => preset.id as DarkPresetId),
);
const VALID_LIGHT_PRESET_IDS = new Set<LightPresetId>(
  LIGHT_PRESETS.map((preset) => preset.id as LightPresetId),
);
const VALID_FONT_IDS = new Set<FontFamilyId>(FONT_FAMILIES.map((font) => font.id));
const VALID_RADIUS_IDS = new Set<RadiusPresetId>(RADIUS_PRESETS.map((radius) => radius.id));
const VALID_AVATAR_SHAPES = new Set<AvatarShape>(["rounded", "circle"]);
const VALID_MESSAGE_STYLES = new Set<MessageStyle>(["classic", "compact", "cards"]);
const VALID_CHAT_WIDTHS = new Set<ChatWidth>(["full", "comfortable"]);
const VALID_TIME_FORMATS = new Set<TimeFormat>(["24h", "12h"]);
const VALID_GROUPED_TIMESTAMPS = new Set<GroupedTimestamps>(["hover", "always"]);
const VALID_BACKGROUND_TYPES = new Set<BackgroundType>(["theme", "gradient", "pattern", "image"]);
const VALID_BACKGROUND_SCOPES = new Set<BackgroundScope>(["chat", "app"]);
const VALID_GRADIENT_IDS = new Set<GradientId>(GRADIENT_PRESETS.map((gradient) => gradient.id));
const VALID_PATTERN_IDS = new Set<PatternId>(PATTERN_PRESETS.map((pattern) => pattern.id));
const VALID_MOTION_PREFS = new Set<MotionPreference>(["system", "full", "reduced"]);
const VALID_LOGO_MODES = new Set<LogoMode>(["accent", "classic", "custom-color", "image"]);
const VALID_NOTIFICATION_LAYOUTS = new Set<NotificationLayoutStyle>(["standard", "compact"]);
const VALID_NOTIFICATION_ANIMATIONS = new Set<NotificationAnimationStyle>(["slide", "fade", "none"]);

const HEX_6_RE = /^#?([0-9a-f]{6})$/i;
const HEX_3_RE = /^#?([0-9a-f]{3})$/i;

export function normalizeHexColor(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const match6 = HEX_6_RE.exec(trimmed);
  if (match6) return `#${match6[1].toLowerCase()}`;
  const match3 = HEX_3_RE.exec(trimmed);
  if (match3) {
    const [r, g, b] = match3[1].toLowerCase().split("");
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return null;
}

export function clampSteppedNumber(
  value: unknown,
  min: number,
  max: number,
  step: number,
  fallback: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const clamped = Math.min(max, Math.max(min, value));
  const stepped = Math.round((clamped - min) / step) * step + min;
  return Math.min(max, Math.max(min, stepped));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pickEnum<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
  fallback: T,
): T {
  return typeof value === "string" && allowed.has(value as T) ? (value as T) : fallback;
}

export function normalizeCustomColors(raw: unknown): Partial<ThemePaletteTokens> {
  if (!isPlainObject(raw)) return {};
  const result: Partial<ThemePaletteTokens> = {};
  for (const key of PALETTE_TOKEN_KEYS) {
    const hex = normalizeHexColor(raw[key]);
    if (hex) result[key] = hex;
  }
  return result;
}

export function normalizeAppearanceConfig(raw: unknown): AppearanceConfig {
  const source = isPlainObject(raw) ? raw : {};
  const defaults = DEFAULT_APPEARANCE_CONFIG;
  return {
    version: APPEARANCE_SCHEMA_VERSION,
    themeMode: pickEnum(source.themeMode, VALID_THEME_MODES, defaults.themeMode),
    presetId: pickEnum(source.presetId, VALID_PRESET_IDS, defaults.presetId),
    systemDarkPresetId: pickEnum(
      source.systemDarkPresetId,
      VALID_DARK_PRESET_IDS,
      defaults.systemDarkPresetId,
    ),
    systemLightPresetId: pickEnum(
      source.systemLightPresetId,
      VALID_LIGHT_PRESET_IDS,
      defaults.systemLightPresetId,
    ),
    customAccent: normalizeHexColor(source.customAccent),
    customColors: normalizeCustomColors(source.customColors),
    uiScale: clampSteppedNumber(
      source.uiScale,
      MIN_UI_SCALE,
      MAX_UI_SCALE,
      UI_SCALE_STEP,
      defaults.uiScale,
    ),
    chatFontSize: clampSteppedNumber(
      source.chatFontSize,
      MIN_CHAT_FONT_SIZE,
      MAX_CHAT_FONT_SIZE,
      CHAT_FONT_SIZE_STEP,
      defaults.chatFontSize,
    ),
    fontFamily: pickEnum(source.fontFamily, VALID_FONT_IDS, defaults.fontFamily),
    radiusPreset: pickEnum(source.radiusPreset, VALID_RADIUS_IDS, defaults.radiusPreset),
    avatarShape: pickEnum(source.avatarShape, VALID_AVATAR_SHAPES, defaults.avatarShape),
    messageStyle: pickEnum(source.messageStyle, VALID_MESSAGE_STYLES, defaults.messageStyle),
    chatWidth: pickEnum(source.chatWidth, VALID_CHAT_WIDTHS, defaults.chatWidth),
    timeFormat: pickEnum(source.timeFormat, VALID_TIME_FORMATS, defaults.timeFormat),
    groupedTimestamps: pickEnum(
      source.groupedTimestamps,
      VALID_GROUPED_TIMESTAMPS,
      defaults.groupedTimestamps,
    ),
    backgroundType: pickEnum(
      source.backgroundType,
      VALID_BACKGROUND_TYPES,
      defaults.backgroundType,
    ),
    backgroundGradientId: pickEnum(
      source.backgroundGradientId,
      VALID_GRADIENT_IDS,
      defaults.backgroundGradientId,
    ),
    backgroundPatternId: pickEnum(
      source.backgroundPatternId,
      VALID_PATTERN_IDS,
      defaults.backgroundPatternId,
    ),
    backgroundDim: clampSteppedNumber(
      source.backgroundDim,
      MIN_BACKGROUND_DIM,
      MAX_BACKGROUND_DIM,
      BACKGROUND_DIM_STEP,
      defaults.backgroundDim,
    ),
    backgroundBlur: clampSteppedNumber(
      source.backgroundBlur,
      MIN_BACKGROUND_BLUR,
      MAX_BACKGROUND_BLUR,
      BACKGROUND_BLUR_STEP,
      defaults.backgroundBlur,
    ),
    backgroundScope: pickEnum(
      source.backgroundScope,
      VALID_BACKGROUND_SCOPES,
      defaults.backgroundScope,
    ),
    glassOpacity: clampSteppedNumber(
      source.glassOpacity,
      MIN_GLASS_OPACITY,
      MAX_GLASS_OPACITY,
      GLASS_OPACITY_STEP,
      defaults.glassOpacity,
    ),
    motionPreference: pickEnum(
      source.motionPreference,
      VALID_MOTION_PREFS,
      defaults.motionPreference,
    ),
    logoMode: pickEnum(source.logoMode, VALID_LOGO_MODES, defaults.logoMode),
    logoBgColor: normalizeHexColor(source.logoBgColor) ?? defaults.logoBgColor,
    logoFgColor: normalizeHexColor(source.logoFgColor) ?? defaults.logoFgColor,
    logoFontFamily: pickEnum(source.logoFontFamily, VALID_FONT_IDS, defaults.logoFontFamily),
    logoRadius: clampSteppedNumber(source.logoRadius, 0, MAX_LOGO_RADIUS, 1, defaults.logoRadius),
    notificationLayout: pickEnum(
      source.notificationLayout,
      VALID_NOTIFICATION_LAYOUTS,
      defaults.notificationLayout,
    ),
    notificationWidth: clampSteppedNumber(
      source.notificationWidth,
      MIN_NOTIFICATION_WIDTH,
      MAX_NOTIFICATION_WIDTH,
      NOTIFICATION_WIDTH_STEP,
      defaults.notificationWidth,
    ),
    notificationOpacity: clampSteppedNumber(
      source.notificationOpacity,
      MIN_NOTIFICATION_OPACITY,
      MAX_NOTIFICATION_OPACITY,
      NOTIFICATION_OPACITY_STEP,
      defaults.notificationOpacity,
    ),
    notificationAccentBar: typeof source.notificationAccentBar === "boolean"
      ? source.notificationAccentBar
      : defaults.notificationAccentBar,
    notificationHighlightMentions: typeof source.notificationHighlightMentions === "boolean"
      ? source.notificationHighlightMentions
      : defaults.notificationHighlightMentions,
    notificationShowAvatar: typeof source.notificationShowAvatar === "boolean"
      ? source.notificationShowAvatar
      : defaults.notificationShowAvatar,
    notificationShowProgress: typeof source.notificationShowProgress === "boolean"
      ? source.notificationShowProgress
      : defaults.notificationShowProgress,
    notificationAnimation: pickEnum(
      source.notificationAnimation,
      VALID_NOTIFICATION_ANIMATIONS,
      defaults.notificationAnimation,
    ),
  };
}

export function sanitizePresetName(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, MAX_PRESET_NAME_LENGTH);
}

export function normalizeUserPresets(raw: unknown): UserAppearancePreset[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: UserAppearancePreset[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    if (typeof item.id !== "string" || !item.id.trim() || seen.has(item.id)) continue;
    const name = typeof item.name === "string" ? sanitizePresetName(item.name) : "";
    if (!name) continue;
    const createdAt = typeof item.createdAt === "number" && Number.isFinite(item.createdAt)
      ? item.createdAt
      : Date.now();
    const updatedAt = typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt)
      ? item.updatedAt
      : createdAt;
    seen.add(item.id);
    result.push({
      id: item.id.slice(0, 80),
      name,
      createdAt,
      updatedAt,
      config: normalizeAppearanceConfig(item.config),
    });
    if (result.length >= MAX_USER_PRESETS) break;
  }
  return result;
}

export function cloneAppearanceConfig(config: AppearanceConfig): AppearanceConfig {
  return {
    ...config,
    customColors: { ...config.customColors },
  };
}

export function getActivePreset(
  config: AppearanceConfig,
  systemPrefersDark: boolean,
): ThemePresetDefinition {
  const id = config.themeMode === "system"
    ? (systemPrefersDark ? config.systemDarkPresetId : config.systemLightPresetId)
    : config.presetId;
  return THEME_PRESET_MAP.get(id) ?? THEME_PRESETS[0];
}

export function resetAppearanceSection(
  config: AppearanceConfig,
  section: Exclude<AppearanceSectionId, "presets">,
): AppearanceConfig {
  const defaults = DEFAULT_APPEARANCE_CONFIG;
  switch (section) {
    case "colors":
      return {
        ...config,
        themeMode: defaults.themeMode,
        presetId: defaults.presetId,
        systemDarkPresetId: defaults.systemDarkPresetId,
        systemLightPresetId: defaults.systemLightPresetId,
        customAccent: null,
        customColors: {},
        logoMode: defaults.logoMode,
        logoBgColor: defaults.logoBgColor,
        logoFgColor: defaults.logoFgColor,
        logoFontFamily: defaults.logoFontFamily,
        logoRadius: defaults.logoRadius,
      };
    case "typography":
      return {
        ...config,
        uiScale: defaults.uiScale,
        chatFontSize: defaults.chatFontSize,
        fontFamily: defaults.fontFamily,
        radiusPreset: defaults.radiusPreset,
        avatarShape: defaults.avatarShape,
        messageStyle: defaults.messageStyle,
        chatWidth: defaults.chatWidth,
        timeFormat: defaults.timeFormat,
        groupedTimestamps: defaults.groupedTimestamps,
      };
    case "background":
      return {
        ...config,
        backgroundType: defaults.backgroundType,
        backgroundGradientId: defaults.backgroundGradientId,
        backgroundPatternId: defaults.backgroundPatternId,
        backgroundDim: defaults.backgroundDim,
        backgroundBlur: defaults.backgroundBlur,
        backgroundScope: defaults.backgroundScope,
        glassOpacity: defaults.glassOpacity,
        motionPreference: defaults.motionPreference,
      };
    case "notifications":
      return {
        ...config,
        notificationLayout: defaults.notificationLayout,
        notificationWidth: defaults.notificationWidth,
        notificationOpacity: defaults.notificationOpacity,
        notificationAccentBar: defaults.notificationAccentBar,
        notificationHighlightMentions: defaults.notificationHighlightMentions,
        notificationShowAvatar: defaults.notificationShowAvatar,
        notificationShowProgress: defaults.notificationShowProgress,
        notificationAnimation: defaults.notificationAnimation,
      };
  }
}

export function areAppearanceConfigsEqual(a: AppearanceConfig, b: AppearanceConfig): boolean {
  const keysA = Object.keys(a.customColors) as (keyof ThemePaletteTokens)[];
  const keysB = Object.keys(b.customColors) as (keyof ThemePaletteTokens)[];
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a.customColors[key] !== b.customColors[key]) return false;
  }
  return (
    a.themeMode === b.themeMode
    && a.presetId === b.presetId
    && a.systemDarkPresetId === b.systemDarkPresetId
    && a.systemLightPresetId === b.systemLightPresetId
    && a.customAccent === b.customAccent
    && a.uiScale === b.uiScale
    && a.chatFontSize === b.chatFontSize
    && a.fontFamily === b.fontFamily
    && a.radiusPreset === b.radiusPreset
    && a.avatarShape === b.avatarShape
    && a.messageStyle === b.messageStyle
    && a.chatWidth === b.chatWidth
    && a.timeFormat === b.timeFormat
    && a.groupedTimestamps === b.groupedTimestamps
    && a.backgroundType === b.backgroundType
    && a.backgroundGradientId === b.backgroundGradientId
    && a.backgroundPatternId === b.backgroundPatternId
    && a.backgroundDim === b.backgroundDim
    && a.backgroundBlur === b.backgroundBlur
    && a.backgroundScope === b.backgroundScope
    && a.glassOpacity === b.glassOpacity
    && a.motionPreference === b.motionPreference
    && a.logoMode === b.logoMode
    && a.logoBgColor === b.logoBgColor
    && a.logoFgColor === b.logoFgColor
    && a.logoFontFamily === b.logoFontFamily
    && a.logoRadius === b.logoRadius
    && a.notificationLayout === b.notificationLayout
    && a.notificationWidth === b.notificationWidth
    && a.notificationOpacity === b.notificationOpacity
    && a.notificationAccentBar === b.notificationAccentBar
    && a.notificationHighlightMentions === b.notificationHighlightMentions
    && a.notificationShowAvatar === b.notificationShowAvatar
    && a.notificationShowProgress === b.notificationShowProgress
    && a.notificationAnimation === b.notificationAnimation
  );
}
