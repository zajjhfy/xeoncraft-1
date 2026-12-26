import type { AppIconId } from "../../generated/protocol";
import { mixHex, relativeLuminance } from "./appearance-color";

export interface AppIconColors {
  bg: string;
  border?: string;
  fg: string;
}

export interface AppIconPreset extends AppIconColors {
  id: AppIconId;
  name: string;
}

export const APP_ICON_PRESETS: readonly AppIconPreset[] = [
  { id: "forest", name: "Тёмная · Лес", bg: "#d0f789", fg: "#172112" },
  { id: "contrast", name: "Контрастная", bg: "#090c0a", border: "#d0f789", fg: "#d0f789" },
  { id: "oled", name: "OLED · Ночь", bg: "#000000", border: "#2f3a32", fg: "#c8f57c" },
  { id: "graphite", name: "Графит", bg: "#212327", border: "#484e5a", fg: "#93c5fd" },
  { id: "midnight", name: "Полночь", bg: "#172033", border: "#384c72", fg: "#7dd3fc" },
  { id: "amber", name: "Янтарь", bg: "#261f19", border: "#5c4a3a", fg: "#f6be68" },
  { id: "light-forest", name: "Светлая · Лес", bg: "#2d6a32", fg: "#ffffff" },
  { id: "light-contrast", name: "Светлая · Контраст", bg: "#ffffff", border: "#1b5922", fg: "#1b5922" },
];

export function resolveCustomAppIconColors(bg: string, fg: string): AppIconColors {
  const lum = relativeLuminance(bg);
  const border = lum < 0.04 || lum > 0.72 ? mixHex(bg, fg, 0.55) : undefined;
  return { bg, border, fg };
}

export function AppIconGlyph({ preset, size = 34 }: { preset: AppIconColors; size?: number }) {
  return (
    <svg
      className="appearance-app-icon-svg"
      width={size}
      height={size}
      viewBox="0 0 38 38"
      fill="none"
      aria-hidden="true"
    >
      <rect
        x={preset.border ? 1.1 : 0}
        y={preset.border ? 1.1 : 0}
        width={preset.border ? 35.8 : 38}
        height={preset.border ? 35.8 : 38}
        rx={preset.border ? 8.9 : 10}
        fill={preset.bg}
        stroke={preset.border}
        strokeWidth={preset.border ? 2.2 : undefined}
      />
      <path
        transform="translate(9.031 9.031)"
        d="M0 0L5.438 0L5.438 3.625L9.063 3.625L9.063 7.25L12.688 7.25L12.688 10.875L16.313 10.875L16.313 14.5L19.938 14.5L19.938 19.938L14.5 19.938L14.5 16.313L10.875 16.313L10.875 12.688L7.25 12.688L7.25 9.063L3.625 9.063L3.625 5.438L0 5.438L0 0Z"
        fill={preset.fg}
      />
      <path
        transform="translate(9.031 9.031)"
        d="M19.938 0L14.5 0L14.5 3.625L10.875 3.625L10.875 7.25L7.25 7.25L7.25 10.875L3.625 10.875L3.625 14.5L0 14.5L0 19.938L5.438 19.938L5.438 16.313L9.063 16.313L9.063 12.688L12.688 12.688L12.688 9.063L16.313 9.063L16.313 5.438L19.938 5.438L19.938 0Z"
        fill={preset.fg}
      />
    </svg>
  );
}
