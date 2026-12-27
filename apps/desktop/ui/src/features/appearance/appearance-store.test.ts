import { describe, expect, it } from "vitest";
import { DEFAULT_APPEARANCE_CONFIG } from "./appearance-model";
import {
  applyAppearanceToDocument,
  buildNotificationTheme,
  buildScreenSharePickerTheme,
  isSafeBlobUrl,
  type StyleTarget,
} from "./appearance-store";
import { formatMessageTime } from "./time-format";

function createMockTarget(): StyleTarget & { props: Map<string, string> } {
  const props = new Map<string, string>();
  return {
    props,
    style: {
      colorScheme: "",
      setProperty: (name, value) => {
        if (value === null) props.delete(name);
        else props.set(name, value);
      },
      removeProperty: (name) => {
        const previous = props.get(name) ?? "";
        props.delete(name);
        return previous;
      },
    },
    dataset: {},
  };
}

describe("appearance-store applyAppearanceToDocument", () => {
  it("applies CSS variables, color-scheme, and data-* attributes to target element", () => {
    const target = createMockTarget();
    applyAppearanceToDocument(
      {
        ...DEFAULT_APPEARANCE_CONFIG,
        themeMode: "system",
        systemLightPresetId: "light-forest",
        uiScale: 110,
        chatFontSize: 17,
        fontFamily: "inter",
        radiusPreset: "soft",
        avatarShape: "circle",
        logoFontFamily: "nunito",
        logoRadius: 5,
        messageStyle: "cards",
        chatWidth: "comfortable",
        groupedTimestamps: "always",
        backgroundType: "gradient",
        backgroundGradientId: "meadow-light",
        backgroundScope: "app",
        backgroundDim: 25,
        backgroundBlur: 8,
        glassOpacity: 85,
        motionPreference: "reduced",
      },
      {
        systemPrefersDark: false,
        systemReducedMotion: false,
        wallpaperUrl: null,
        target,
      },
    );

    expect(target.style.colorScheme).toBe("light");
    expect(target.dataset.colorScheme).toBe("light");
    expect(target.dataset.theme).toBe("light-forest");
    expect(target.dataset.avatarShape).toBe("circle");
    expect(target.dataset.messageStyle).toBe("cards");
    expect(target.dataset.chatWidth).toBe("comfortable");
    expect(target.dataset.groupedTimestamps).toBe("always");
    expect(target.dataset.bgType).toBe("gradient");
    expect(target.dataset.bgScope).toBe("app");
    expect(target.dataset.bgGradient).toBe("meadow-light");
    expect(target.dataset.reducedMotion).toBe("true");
    expect(target.props.get("--ui-scale")).toBe("1.1");
    expect(target.props.get("--chat-font-size")).toBe("17px");
    expect(target.props.get("--radius-card")).toBe("18px");
    expect(target.props.get("--app-font-family")).toContain("Inter Variable");
    expect(target.props.get("--server-logo-font")).toContain("Nunito Variable");
    expect(target.props.get("--server-logo-radius")).toBe("5%");
    expect(target.props.has("--appearance-wallpaper-url")).toBe(false);
  });

  it("only allows safe blob: URLs for wallpaper background", () => {
    expect(isSafeBlobUrl("blob:https://tauri.localhost/1234-abcd")).toBe(true);
    expect(isSafeBlobUrl("https://evil.example/a.png")).toBe(false);
    expect(isSafeBlobUrl("data:image/svg+xml,<svg/>")).toBe(false);
    expect(isSafeBlobUrl('blob:https://tauri.localhost/1") ; background: red;')).toBe(false);

    const target = createMockTarget();
    applyAppearanceToDocument(
      { ...DEFAULT_APPEARANCE_CONFIG, backgroundType: "image" },
      {
        systemPrefersDark: true,
        systemReducedMotion: false,
        wallpaperUrl: "https://evil.example/img.png",
        target,
      },
    );
    expect(target.dataset.bgType).toBe("theme");
    expect(target.props.has("--appearance-wallpaper-url")).toBe(false);

    applyAppearanceToDocument(
      { ...DEFAULT_APPEARANCE_CONFIG, backgroundType: "image" },
      {
        systemPrefersDark: true,
        systemReducedMotion: false,
        wallpaperUrl: "blob:https://tauri.localhost/safe-id",
        target,
      },
    );
    expect(target.dataset.bgType).toBe("image");
    expect(target.props.get("--appearance-wallpaper-url")).toBe('url("blob:https://tauri.localhost/safe-id")');
  });

  it("formats message time in both 24h and 12h formats", () => {
    const sample = new Date(2026, 11, 26, 15, 5);
    expect(formatMessageTime(sample, "24h")).toBe("15:05");
    expect(formatMessageTime(sample, "12h")).toMatch(/3:05\s?PM/i);
  });

  it("applies server logo CSS variables for accent, classic, and custom-color modes", () => {
    const target = createMockTarget();

    applyAppearanceToDocument(
      { ...DEFAULT_APPEARANCE_CONFIG, presetId: "midnight", logoMode: "accent" },
      { systemPrefersDark: true, systemReducedMotion: false, wallpaperUrl: null, target },
    );
    expect(target.props.get("--server-logo-bg")).toBe("#7dd3fc");
    expect(target.props.get("--server-logo-fg")).toBe("#111611");

    applyAppearanceToDocument(
      { ...DEFAULT_APPEARANCE_CONFIG, presetId: "midnight", logoMode: "classic" },
      { systemPrefersDark: true, systemReducedMotion: false, wallpaperUrl: null, target },
    );
    expect(target.props.get("--server-logo-bg")).toBe("#d0f789");
    expect(target.props.get("--server-logo-fg")).toBe("#192111");

    applyAppearanceToDocument(
      {
        ...DEFAULT_APPEARANCE_CONFIG,
        logoMode: "custom-color",
        logoBgColor: "#112233",
        logoFgColor: "#ffffff",
      },
      { systemPrefersDark: true, systemReducedMotion: false, wallpaperUrl: null, target },
    );
    expect(target.props.get("--server-logo-bg")).toBe("#112233");
    expect(target.props.get("--server-logo-fg")).toBe("#ffffff");
  });

  it("builds screen share picker theme from resolved appearance config", () => {
    const defaultTheme = buildScreenSharePickerTheme(DEFAULT_APPEARANCE_CONFIG, true);
    expect(defaultTheme.dark).toBe(true);
    expect(defaultTheme.bg).toBe("#141916");
    expect(defaultTheme.accent).toBe("#d0f789");
    expect(defaultTheme.radius_control).toBe(8);
    expect(defaultTheme.radius_panel).toBe(11);
    expect(defaultTheme.radius_card).toBe(12);
    expect(defaultTheme.font_family).toBe("golos");

    const lightTheme = buildScreenSharePickerTheme(
      {
        ...DEFAULT_APPEARANCE_CONFIG,
        themeMode: "system",
        systemLightPresetId: "light-forest",
        radiusPreset: "soft",
        fontFamily: "jetbrains-mono",
      },
      false,
    );
    expect(lightTheme.dark).toBe(false);
    expect(lightTheme.bg).not.toBe("#141916");
    expect(lightTheme.text).not.toBe("#f2f5ef");
    expect(lightTheme.radius_control).toBe(12);
    expect(lightTheme.radius_panel).toBe(16);
    expect(lightTheme.radius_card).toBe(18);
    expect(lightTheme.font_family).toBe("jetbrains-mono");

    const customTheme = buildScreenSharePickerTheme(
      {
        ...DEFAULT_APPEARANCE_CONFIG,
        customAccent: "#ff6b35",
        customColors: { bg: "#101218" },
      },
      true,
    );
    expect(customTheme.bg).toBe("#101218");
    expect(customTheme.accent).toBe("#ff6b35");
    expect(customTheme.accent_hover).not.toBe(defaultTheme.accent_hover);
    expect(customTheme.selected).not.toBe(defaultTheme.selected);
    expect(customTheme.selected_border).not.toBe(defaultTheme.selected_border);
    expect(customTheme.ink).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it("builds notification theme from appearance config and reduced motion state", () => {
    const defaultTheme = buildNotificationTheme(DEFAULT_APPEARANCE_CONFIG, true, false);
    expect(defaultTheme).toMatchObject({
      dark: true,
      bg: "#141916",
      accent: "#d0f789",
      font_family: "golos",
      radius_card: 12,
      radius_control: 8,
      radius_badge: 6,
      avatar_shape: "rounded",
      layout: "standard",
      width: 340,
      opacity: 95,
      accent_bar: true,
      highlight_mentions: true,
      show_avatar: true,
      show_progress: true,
      animation: "slide",
      reduced_motion: false,
    });

    const customized = buildNotificationTheme(
      {
        ...DEFAULT_APPEARANCE_CONFIG,
        themeMode: "system",
        systemLightPresetId: "light-forest",
        fontFamily: "jetbrains-mono",
        avatarShape: "circle",
        radiusPreset: "soft",
        motionPreference: "system",
        notificationLayout: "compact",
        notificationWidth: 400,
        notificationOpacity: 80,
        notificationAccentBar: false,
        notificationHighlightMentions: false,
        notificationShowAvatar: false,
        notificationShowProgress: false,
        notificationAnimation: "fade",
      },
      false,
      true,
    );
    expect(customized).toMatchObject({
      dark: false,
      font_family: "jetbrains-mono",
      avatar_shape: "circle",
      radius_card: 18,
      layout: "compact",
      width: 400,
      opacity: 80,
      accent_bar: false,
      highlight_mentions: false,
      show_avatar: false,
      show_progress: false,
      animation: "fade",
      reduced_motion: true,
    });
  });
});
