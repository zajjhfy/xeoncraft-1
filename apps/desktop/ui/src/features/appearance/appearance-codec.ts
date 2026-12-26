import {
  APPEARANCE_SCHEMA_VERSION,
  DEFAULT_APPEARANCE_CONFIG,
  normalizeAppearanceConfig,
  sanitizePresetName,
  type AppearanceConfig,
  type ThemePaletteTokens,
} from "./appearance-model";

export const THEME_CODE_PREFIX = "xeoncraft-theme:v1:";
export const THEME_JSON_FORMAT = "xeoncraft-theme";
export const MAX_IMPORT_BYTES = 64 * 1024;

export interface ExportResult {
  strippedWallpaper: boolean;
  strippedLogo: boolean;
}

export type DecodeResult =
  | { ok: true; config: AppearanceConfig; name?: string }
  | { ok: false; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9\-_]+$/.test(input)) return null;
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const remainder = padded.length % 4;
  if (remainder === 1) return null;
  const base64 = remainder === 0 ? padded : padded + "=".repeat(4 - remainder);
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function stripLocalImages(config: AppearanceConfig): {
  exportable: AppearanceConfig;
  strippedWallpaper: boolean;
  strippedLogo: boolean;
} {
  const strippedWallpaper = config.backgroundType === "image";
  const strippedLogo = config.logoMode === "image";
  return {
    exportable: {
      ...config,
      backgroundType: strippedWallpaper ? "theme" : config.backgroundType,
      logoMode: strippedLogo ? "accent" : config.logoMode,
      customColors: { ...config.customColors },
    },
    strippedWallpaper,
    strippedLogo,
  };
}

function compactConfig(config: AppearanceConfig): Record<string, unknown> {
  const payload: Record<string, unknown> = { version: APPEARANCE_SCHEMA_VERSION };
  const keys = Object.keys(DEFAULT_APPEARANCE_CONFIG) as (keyof AppearanceConfig)[];
  for (const key of keys) {
    if (key === "version") continue;
    if (key === "customColors") {
      const colorKeys = Object.keys(config.customColors) as (keyof ThemePaletteTokens)[];
      if (colorKeys.length > 0) {
        payload.customColors = { ...config.customColors };
      }
      continue;
    }
    if (config[key] !== DEFAULT_APPEARANCE_CONFIG[key]) {
      payload[key] = config[key];
    }
  }
  return payload;
}

export function encodeThemeCode(config: AppearanceConfig): ExportResult & { code: string } {
  const { exportable, strippedWallpaper, strippedLogo } = stripLocalImages(normalizeAppearanceConfig(config));
  const json = JSON.stringify(compactConfig(exportable));
  const bytes = new TextEncoder().encode(json);
  return {
    code: `${THEME_CODE_PREFIX}${bytesToBase64Url(bytes)}`,
    strippedWallpaper,
    strippedLogo,
  };
}

export function decodeThemeCode(raw: string): DecodeResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "Вставьте код темы." };
  }
  if (!trimmed.startsWith(THEME_CODE_PREFIX)) {
    return { ok: false, error: "Неверный формат кода темы. Ожидается префикс xeoncraft-theme:v1:." };
  }
  const encoded = trimmed.slice(THEME_CODE_PREFIX.length);
  if (!encoded) {
    return { ok: false, error: "Код темы пуст." };
  }
  const bytes = base64UrlToBytes(encoded);
  if (!bytes || bytes.length > MAX_IMPORT_BYTES) {
    return { ok: false, error: "Код темы повреждён или слишком велик." };
  }
  let parsed: unknown;
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    parsed = JSON.parse(decoded);
  } catch {
    return { ok: false, error: "Не удалось расшифровать код темы." };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: "Неверная структура данных в коде темы." };
  }
  if (parsed.version !== undefined && parsed.version !== APPEARANCE_SCHEMA_VERSION) {
    return { ok: false, error: "Эта версия кода темы не поддерживается." };
  }
  const normalized = normalizeAppearanceConfig(parsed);
  if (normalized.backgroundType === "image") {
    normalized.backgroundType = "theme";
  }
  if (normalized.logoMode === "image") {
    normalized.logoMode = "accent";
  }
  return { ok: true, config: normalized };
}

export function exportThemeJson(
  config: AppearanceConfig,
  name?: string,
): ExportResult & { json: string } {
  const { exportable, strippedWallpaper, strippedLogo } = stripLocalImages(normalizeAppearanceConfig(config));
  const cleanName = name ? sanitizePresetName(name) : undefined;
  const payload = {
    format: THEME_JSON_FORMAT,
    version: APPEARANCE_SCHEMA_VERSION,
    ...(cleanName ? { name: cleanName } : {}),
    config: exportable,
  };
  return {
    json: JSON.stringify(payload, null, 2),
    strippedWallpaper,
    strippedLogo,
  };
}

export function importThemeJson(raw: string): DecodeResult {
  const byteLength = new TextEncoder().encode(raw).length;
  if (byteLength > MAX_IMPORT_BYTES) {
    return { ok: false, error: "Файл темы слишком большой (максимум 64 КиБ)." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "Файл не является корректным JSON." };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: "Неверная структура файла темы." };
  }
  if (parsed.format !== undefined && parsed.format !== THEME_JSON_FORMAT) {
    return { ok: false, error: "Файл не является темой Xeoncraft." };
  }
  if (parsed.version !== undefined && parsed.version !== APPEARANCE_SCHEMA_VERSION) {
    return { ok: false, error: "Эта версия файла темы не поддерживается." };
  }
  const configCandidate = isPlainObject(parsed.config) ? parsed.config : parsed;
  if (configCandidate.version !== undefined && configCandidate.version !== APPEARANCE_SCHEMA_VERSION) {
    return { ok: false, error: "Эта версия конфигурации темы не поддерживается." };
  }
  const normalized = normalizeAppearanceConfig(configCandidate);
  if (normalized.backgroundType === "image") {
    normalized.backgroundType = "theme";
  }
  if (normalized.logoMode === "image") {
    normalized.logoMode = "accent";
  }
  const name = typeof parsed.name === "string" ? sanitizePresetName(parsed.name) || undefined : undefined;
  return { ok: true, config: normalized, name };
}
