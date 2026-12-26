import {
  getActivePreset,
  normalizeHexColor,
  type AppearanceConfig,
  type ColorScheme,
  type ThemePaletteTokens,
} from "./appearance-model";

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

export type ContrastLevel = "AAA" | "AA" | "fail";

export interface ContrastCheck {
  id: "text-bg" | "text-surface" | "muted-sidebar" | "ink-accent";
  label: string;
  fgKey: keyof ThemePaletteTokens | "ink";
  bgKey: keyof ThemePaletteTokens;
  fg: string;
  bg: string;
  ratio: number;
  level: ContrastLevel;
}

export interface DerivedPaletteTokens {
  ink: string;
  body: string;
  dim: string;
  selected: string;
  selectedBorder: string;
  accentHover: string;
  accentSoft: string;
  hoverOverlay: string;
  mentionBg: string;
  mentionBgHover: string;
  dangerBg: string;
  dangerBgHover: string;
  dangerBorder: string;
  dangerText: string;
  dangerSolid: string;
  dangerSolidHover: string;
  dangerSolidBorder: string;
  dangerInk: string;
  noticeBg: string;
  noticeText: string;
  backdrop: string;
  scrollbar: string;
  shadowSm: string;
  shadowMd: string;
  shadowLg: string;
  messageHover: string;
}

export interface ResolvedPalette {
  presetId: string;
  colorScheme: ColorScheme;
  base: ThemePaletteTokens;
  derived: DerivedPaletteTokens;
  contrastChecks: ContrastCheck[];
}

export function parseHex(hex: string): RgbColor {
  const normalized = normalizeHexColor(hex) ?? "#000000";
  const value = Number.parseInt(normalized.slice(1), 16);
  return {
    r: (value >> 16) & 0xff,
    g: (value >> 8) & 0xff,
    b: value & 0xff,
  };
}

export function formatHex({ r, g, b }: RgbColor): string {
  const clamp = (channel: number) => Math.min(255, Math.max(0, Math.round(channel)));
  return `#${clamp(r).toString(16).padStart(2, "0")}${clamp(g).toString(16).padStart(2, "0")}${clamp(b).toString(16).padStart(2, "0")}`;
}

export function rgbaString(hex: string, alpha: number): string {
  const { r, g, b } = parseHex(hex);
  const clamped = Math.min(1, Math.max(0, alpha));
  return `rgba(${r}, ${g}, ${b}, ${Number(clamped.toFixed(3))})`;
}

export function mixHex(a: string, b: string, weightA: number): string {
  const w = Math.min(1, Math.max(0, weightA));
  const ca = parseHex(a);
  const cb = parseHex(b);
  return formatHex({
    r: ca.r * w + cb.r * (1 - w),
    g: ca.g * w + cb.g * (1 - w),
    b: ca.b * w + cb.b * (1 - w),
  });
}

function srgbToLinear(channel: number): number {
  const s = channel / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(hex: string): number {
  const { r, g, b } = parseHex(hex);
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

export function contrastRatio(foreground: string, background: string): number {
  const l1 = relativeLuminance(foreground);
  const l2 = relativeLuminance(background);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export function contrastLevel(ratio: number): ContrastLevel {
  if (ratio >= 7) return "AAA";
  if (ratio >= 4.5) return "AA";
  return "fail";
}

export function pickContrastingInk(background: string): string {
  const darkInk = "#111611";
  const lightInk = "#ffffff";
  return contrastRatio(darkInk, background) >= contrastRatio(lightInk, background)
    ? darkInk
    : lightInk;
}

function searchMixForContrast(
  fgHex: string,
  bgHex: string,
  targetHex: string,
  targetRatio: number,
): { color: string; weight: number; ratio: number } {
  let low = 0;
  let high = 1;
  let best = { color: targetHex, weight: 1, ratio: contrastRatio(targetHex, bgHex) };
  for (let i = 0; i < 16; i += 1) {
    const mid = (low + high) / 2;
    const candidate = mixHex(targetHex, fgHex, mid);
    const ratio = contrastRatio(candidate, bgHex);
    if (ratio >= targetRatio) {
      best = { color: candidate, weight: mid, ratio };
      high = mid;
    } else {
      low = mid;
    }
  }
  return best;
}

export function adjustColorForContrast(
  fgHex: string,
  bgHex: string,
  targetRatio = 4.5,
): string {
  const current = contrastRatio(fgHex, bgHex);
  if (current >= targetRatio) return normalizeHexColor(fgHex) ?? fgHex;

  const towardsLight = searchMixForContrast(fgHex, bgHex, "#ffffff", targetRatio);
  const towardsDark = searchMixForContrast(fgHex, bgHex, "#000000", targetRatio);

  const lightOk = towardsLight.ratio >= targetRatio;
  const darkOk = towardsDark.ratio >= targetRatio;

  if (lightOk && darkOk) {
    return towardsLight.weight <= towardsDark.weight ? towardsLight.color : towardsDark.color;
  }
  if (lightOk) return towardsLight.color;
  if (darkOk) return towardsDark.color;
  return towardsLight.ratio >= towardsDark.ratio ? "#ffffff" : "#000000";
}

export function resolveEffectivePalette(
  config: AppearanceConfig,
  systemPrefersDark: boolean,
): ResolvedPalette {
  const preset = getActivePreset(config, systemPrefersDark);
  const hasCustomAccent = config.customAccent !== null;
  const hasCustomColors = Object.keys(config.customColors).length > 0;

  const base: ThemePaletteTokens = {
    ...preset.tokens,
    ...(hasCustomAccent && config.customAccent ? { accent: config.customAccent } : {}),
    ...config.customColors,
  };

  const colorScheme: ColorScheme = config.customColors.bg
    ? (relativeLuminance(base.bg) > 0.35 ? "light" : "dark")
    : preset.colorScheme;

  const isDark = colorScheme === "dark";
  const exact = !hasCustomAccent && !hasCustomColors ? preset.exactDerived : undefined;

  const ink = exact?.ink ?? pickContrastingInk(base.accent);
  const body = exact?.body ?? mixHex(base.text, base.muted, isDark ? 0.68 : 0.72);
  const dim = exact?.dim ?? mixHex(base.muted, base.bg, isDark ? 0.84 : 0.86);
  const selected = exact?.selected ?? mixHex(base.accent, base.surface, isDark ? 0.16 : 0.14);
  const selectedBorder = exact?.selectedBorder ?? mixHex(base.accent, base.border, isDark ? 0.34 : 0.42);
  const accentHover = isDark
    ? mixHex(base.accent, "#ffffff", 0.84)
    : mixHex(base.accent, "#000000", 0.88);
  const accentSoft = rgbaString(base.accent, isDark ? 0.14 : 0.16);
  const hoverOverlay = rgbaString(base.text, isDark ? 0.08 : 0.07);
  const messageHover = rgbaString(base.text, isDark ? (preset.id === "contrast" ? 0.07 : 0.05) : 0.045);

  const mentionBg = rgbaString(base.warning, isDark ? 0.13 : 0.18);
  const mentionBgHover = rgbaString(base.warning, isDark ? 0.2 : 0.26);

  const dangerBg = mixHex(base.danger, base.surface, isDark ? 0.16 : 0.11);
  const dangerBgHover = mixHex(base.danger, base.surface, isDark ? 0.26 : 0.19);
  const dangerBorder = mixHex(base.danger, base.border, isDark ? 0.42 : 0.48);
  const dangerText = adjustColorForContrast(
    isDark ? mixHex(base.danger, "#ffffff", 0.42) : mixHex(base.danger, "#000000", 0.72),
    dangerBg,
    4.5,
  );
  const dangerSolid = isDark ? mixHex(base.danger, "#8f2027", 0.35) : base.danger;
  const dangerSolidHover = isDark ? mixHex(dangerSolid, "#ffffff", 0.86) : mixHex(dangerSolid, "#000000", 0.86);
  const dangerSolidBorder = mixHex(dangerSolid, base.border, 0.72);
  const dangerInk = pickContrastingInk(dangerSolid);

  const noticeBg = mixHex(base.success, base.surface, isDark ? 0.12 : 0.13);
  const noticeText = adjustColorForContrast(
    isDark ? mixHex(base.success, base.text, 0.42) : mixHex(base.success, "#000000", 0.62),
    noticeBg,
    4.5,
  );

  const backdropBase = mixHex(base.bg, "#000000", isDark ? 0.5 : 0.12);
  const backdrop = rgbaString(backdropBase, isDark ? 0.72 : 0.46);
  const scrollbar = isDark ? mixHex(base.border, base.muted, 0.72) : mixHex(base.border, base.muted, 0.58);
  const shadowColor = isDark ? "#000000" : mixHex(base.bg, "#000000", 0.12);
  const shadowSm = `0 4px 12px ${rgbaString(shadowColor, isDark ? 0.33 : 0.1)}`;
  const shadowMd = `0 12px 30px ${rgbaString(shadowColor, isDark ? 0.44 : 0.14)}`;
  const shadowLg = `0 18px 62px ${rgbaString(shadowColor, isDark ? 0.46 : 0.2)}`;

  const checks: ContrastCheck[] = [
    {
      id: "text-bg",
      label: "Основной текст / Фон",
      fgKey: "text",
      bgKey: "bg",
      fg: base.text,
      bg: base.bg,
      ratio: contrastRatio(base.text, base.bg),
      level: contrastLevel(contrastRatio(base.text, base.bg)),
    },
    {
      id: "text-surface",
      label: "Основной текст / Поверхность",
      fgKey: "text",
      bgKey: "surface",
      fg: base.text,
      bg: base.surface,
      ratio: contrastRatio(base.text, base.surface),
      level: contrastLevel(contrastRatio(base.text, base.surface)),
    },
    {
      id: "muted-sidebar",
      label: "Вторичный текст / Сайдбар",
      fgKey: "muted",
      bgKey: "sidebar",
      fg: base.muted,
      bg: base.sidebar,
      ratio: contrastRatio(base.muted, base.sidebar),
      level: contrastLevel(contrastRatio(base.muted, base.sidebar)),
    },
    {
      id: "ink-accent",
      label: "Текст на акценте",
      fgKey: "ink",
      bgKey: "accent",
      fg: ink,
      bg: base.accent,
      ratio: contrastRatio(ink, base.accent),
      level: contrastLevel(contrastRatio(ink, base.accent)),
    },
  ];

  return {
    presetId: preset.id,
    colorScheme,
    base,
    derived: {
      ink,
      body,
      dim,
      selected,
      selectedBorder,
      accentHover,
      accentSoft,
      hoverOverlay,
      mentionBg,
      mentionBgHover,
      dangerBg,
      dangerBgHover,
      dangerBorder,
      dangerText,
      dangerSolid,
      dangerSolidHover,
      dangerSolidBorder,
      dangerInk,
      noticeBg,
      noticeText,
      backdrop,
      scrollbar,
      shadowSm,
      shadowMd,
      shadowLg,
      messageHover,
    },
    contrastChecks: checks,
  };
}
