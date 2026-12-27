import { describe, expect, it } from "vitest";
import {
  areAppearanceConfigsEqual,
  DEFAULT_APPEARANCE_CONFIG,
  MAX_PRESET_NAME_LENGTH,
  normalizeAppearanceConfig,
  normalizeHexColor,
  resetAppearanceSection,
  sanitizePresetName,
} from "./appearance-model";

describe("appearance-model", () => {
  it("normalizes 3-digit and 6-digit hex colors and rejects invalid strings", () => {
    expect(normalizeHexColor("#ABC")).toBe("#aabbcc");
    expect(normalizeHexColor("d0f789")).toBe("#d0f789");
    expect(normalizeHexColor("  #123456 ")).toBe("#123456");
    expect(normalizeHexColor("red")).toBeNull();
    expect(normalizeHexColor("url(javascript:alert(1))")).toBeNull();
    expect(normalizeHexColor("#12345")).toBeNull();
  });

  it("clamps stepped numbers, validates enums, and ignores unknown fields", () => {
    const normalized = normalizeAppearanceConfig({
      themeMode: "system",
      presetId: "unknown-theme",
      uiScale: 200,
      chatFontSize: 10.4,
      backgroundDim: 42,
      backgroundBlur: -5,
      glassOpacity: 93,
      customAccent: "#F00",
      customColors: { bg: "#111", invalidKey: "#222", text: "not-a-color" },
      logoMode: "invalid-mode",
      logoBgColor: "#123",
      logoFgColor: "not-hex",
      notificationLayout: "giant",
      notificationWidth: 999,
      notificationOpacity: 40,
      notificationAccentBar: false,
      notificationHighlightMentions: "nope",
      notificationShowAvatar: false,
      notificationShowProgress: false,
      notificationAnimation: "bounce",
      injectedCss: "body { display: none }",
    });

    expect(normalized.themeMode).toBe("system");
    expect(normalized.presetId).toBe(DEFAULT_APPEARANCE_CONFIG.presetId);
    expect(normalized.uiScale).toBe(125);
    expect(normalized.chatFontSize).toBe(12);
    expect(normalized.backgroundDim).toBe(40);
    expect(normalized.backgroundBlur).toBe(0);
    expect(normalized.glassOpacity).toBe(95);
    expect(normalized.customAccent).toBe("#ff0000");
    expect(normalized.customColors).toEqual({ bg: "#111111" });
    expect(normalized.logoMode).toBe("accent");
    expect(normalized.logoBgColor).toBe("#112233");
    expect(normalized.logoFgColor).toBe(DEFAULT_APPEARANCE_CONFIG.logoFgColor);
    expect(normalized.notificationLayout).toBe("standard");
    expect(normalized.notificationWidth).toBe(420);
    expect(normalized.notificationOpacity).toBe(65);
    expect(normalized.notificationAccentBar).toBe(false);
    expect(normalized.notificationHighlightMentions).toBe(true);
    expect(normalized.notificationShowAvatar).toBe(false);
    expect(normalized.notificationShowProgress).toBe(false);
    expect(normalized.notificationAnimation).toBe("slide");
    expect("injectedCss" in normalized).toBe(false);
  });

  it("sanitizes preset names and caps length at 40 characters", () => {
    expect(sanitizePresetName("  Мой   пресет \n 1  ")).toBe("Мой пресет 1");
    expect(sanitizePresetName("А".repeat(60))).toHaveLength(MAX_PRESET_NAME_LENGTH);
  });

  it("resets individual sections without touching unrelated settings", () => {
    const customized = {
      ...DEFAULT_APPEARANCE_CONFIG,
      presetId: "midnight" as const,
      customAccent: "#60a5fa",
      logoMode: "custom-color" as const,
      logoBgColor: "#112233",
      logoFgColor: "#ffffff",
      uiScale: 115,
      fontFamily: "inter" as const,
      backgroundType: "pattern" as const,
      backgroundDim: 70,
    };

    const resetColors = resetAppearanceSection(customized, "colors");
    expect(resetColors.presetId).toBe("forest");
    expect(resetColors.customAccent).toBeNull();
    expect(resetColors.logoMode).toBe("accent");
    expect(resetColors.logoBgColor).toBe(DEFAULT_APPEARANCE_CONFIG.logoBgColor);
    expect(resetColors.logoFgColor).toBe(DEFAULT_APPEARANCE_CONFIG.logoFgColor);
    expect(resetColors.uiScale).toBe(115);
    expect(resetColors.backgroundType).toBe("pattern");

    const resetTypo = resetAppearanceSection(customized, "typography");
    expect(resetTypo.uiScale).toBe(100);
    expect(resetTypo.fontFamily).toBe("golos");
    expect(resetTypo.presetId).toBe("midnight");

    const resetBg = resetAppearanceSection(customized, "background");
    expect(resetBg.backgroundType).toBe("theme");
    expect(resetBg.backgroundDim).toBe(40);
    expect(resetBg.uiScale).toBe(115);

    const withNotif = {
      ...customized,
      notificationLayout: "compact" as const,
      notificationWidth: 400,
      notificationOpacity: 75,
      notificationAccentBar: false,
      notificationHighlightMentions: false,
      notificationShowAvatar: false,
      notificationShowProgress: false,
      notificationAnimation: "fade" as const,
    };
    const resetNotif = resetAppearanceSection(withNotif, "notifications");
    expect(resetNotif.notificationLayout).toBe("standard");
    expect(resetNotif.notificationWidth).toBe(340);
    expect(resetNotif.notificationOpacity).toBe(95);
    expect(resetNotif.notificationAccentBar).toBe(true);
    expect(resetNotif.notificationHighlightMentions).toBe(true);
    expect(resetNotif.notificationShowAvatar).toBe(true);
    expect(resetNotif.notificationShowProgress).toBe(true);
    expect(resetNotif.notificationAnimation).toBe("slide");
    expect(resetNotif.presetId).toBe("midnight");
  });

  it("compares configs deeply including customColors and notification fields", () => {
    const a = { ...DEFAULT_APPEARANCE_CONFIG, customColors: { bg: "#101010" } };
    const b = { ...DEFAULT_APPEARANCE_CONFIG, customColors: { bg: "#101010" } };
    const c = { ...DEFAULT_APPEARANCE_CONFIG, customColors: { bg: "#202020" } };
    const d = { ...DEFAULT_APPEARANCE_CONFIG, customColors: { bg: "#101010" }, notificationWidth: 380 };
    expect(areAppearanceConfigsEqual(a, b)).toBe(true);
    expect(areAppearanceConfigsEqual(a, c)).toBe(false);
    expect(areAppearanceConfigsEqual(a, d)).toBe(false);
  });
});
