import { describe, expect, it } from "vitest";
import {
  decodeThemeCode,
  encodeThemeCode,
  exportThemeJson,
  importThemeJson,
  MAX_IMPORT_BYTES,
  THEME_CODE_PREFIX,
} from "./appearance-codec";
import { DEFAULT_APPEARANCE_CONFIG } from "./appearance-model";

describe("appearance-codec", () => {
  it("round-trips a customized appearance config via theme code", () => {
    const custom = {
      ...DEFAULT_APPEARANCE_CONFIG,
      presetId: "midnight" as const,
      customAccent: "#7dd3fc",
      uiScale: 110,
      chatFontSize: 17,
      fontFamily: "jetbrains-mono" as const,
      messageStyle: "cards" as const,
      timeFormat: "12h" as const,
      backgroundType: "pattern" as const,
      backgroundPatternId: "diamonds" as const,
      logoMode: "custom-color" as const,
      logoBgColor: "#1e293b",
      logoFgColor: "#7dd3fc",
      logoFontFamily: "nunito" as const,
      logoRadius: 40,
      notificationLayout: "compact" as const,
      notificationWidth: 380,
      notificationOpacity: 80,
      notificationAccentBar: false,
      notificationHighlightMentions: false,
      notificationShowAvatar: false,
      notificationShowProgress: false,
      notificationAnimation: "fade" as const,
    };

    const { code, strippedWallpaper, strippedLogo } = encodeThemeCode(custom);
    expect(code.startsWith(THEME_CODE_PREFIX)).toBe(true);
    expect(strippedWallpaper).toBe(false);
    expect(strippedLogo).toBe(false);

    const decoded = decodeThemeCode(code);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.config).toEqual(custom);
    }
  });

  it("strips local wallpaper and logo image modes during export", () => {
    const withImages = {
      ...DEFAULT_APPEARANCE_CONFIG,
      backgroundType: "image" as const,
      logoMode: "image" as const,
      logoFontFamily: "inter" as const,
      logoRadius: 8,
    };
    const codeResult = encodeThemeCode(withImages);
    expect(codeResult.strippedWallpaper).toBe(true);
    expect(codeResult.strippedLogo).toBe(true);
    const decoded = decodeThemeCode(codeResult.code);
    expect(decoded.ok && decoded.config.backgroundType).toBe("theme");
    expect(decoded.ok && decoded.config.logoMode).toBe("accent");

    const jsonResult = exportThemeJson(withImages, "Моя тема");
    expect(jsonResult.strippedWallpaper).toBe(true);
    expect(jsonResult.strippedLogo).toBe(true);
    const imported = importThemeJson(jsonResult.json);
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      expect(imported.name).toBe("Моя тема");
      expect(imported.config.backgroundType).toBe("theme");
      expect(imported.config.logoMode).toBe("accent");
      expect(imported.config.logoFontFamily).toBe("inter");
      expect(imported.config.logoRadius).toBe(8);
    }
  });

  it("rejects invalid prefixes, corrupt base64, unsupported versions, and oversized JSON", () => {
    expect(decodeThemeCode("").ok).toBe(false);
    expect(decodeThemeCode("invalid:abc").ok).toBe(false);
    expect(decodeThemeCode(`${THEME_CODE_PREFIX}!!!`).ok).toBe(false);

    expect(importThemeJson("not json").ok).toBe(false);
    expect(importThemeJson(JSON.stringify({ format: "other", version: 1 })).ok).toBe(false);
    expect(importThemeJson(JSON.stringify({ format: "xeoncraft-theme", version: 99 })).ok).toBe(false);
    expect(importThemeJson(" ".repeat(MAX_IMPORT_BYTES + 10)).ok).toBe(false);
  });

  it("decodes legacy v1 theme codes and JSON without notification fields using defaults", () => {
    const legacyPayload = { version: 1, presetId: "graphite", uiScale: 105 };
    const legacyCode = `${THEME_CODE_PREFIX}${btoa(JSON.stringify(legacyPayload)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")}`;
    const fromCode = decodeThemeCode(legacyCode);
    expect(fromCode.ok).toBe(true);
    if (fromCode.ok) {
      expect(fromCode.config.presetId).toBe("graphite");
      expect(fromCode.config.notificationLayout).toBe("standard");
      expect(fromCode.config.notificationWidth).toBe(340);
      expect(fromCode.config.notificationOpacity).toBe(95);
      expect(fromCode.config.notificationAnimation).toBe("slide");
    }

    const fromJson = importThemeJson(JSON.stringify({
      format: "xeoncraft-theme",
      version: 1,
      config: legacyPayload,
    }));
    expect(fromJson.ok).toBe(true);
    if (fromJson.ok) {
      expect(fromJson.config.notificationShowAvatar).toBe(true);
      expect(fromJson.config.notificationShowProgress).toBe(true);
      expect(fromJson.config.notificationAccentBar).toBe(true);
    }
  });

  it("ignores unknown fields and clamps invalid values inside imported payloads", () => {
    const json = JSON.stringify({
      format: "xeoncraft-theme",
      version: 1,
      config: {
        presetId: "amber",
        uiScale: 999,
        logoFontFamily: "original",
        logoRadius: 100,
        evilField: "javascript:alert(1)",
        customColors: { accent: "red", bg: "#010203" },
      },
    });
    const result = importThemeJson(json);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.presetId).toBe("amber");
      expect(result.config.uiScale).toBe(125);
      expect(result.config.logoRadius).toBe(50);
      expect(result.config.logoFontFamily).toBe("golos");
      expect(result.config.customColors).toEqual({ bg: "#010203" });
      expect("evilField" in result.config).toBe(false);
    }
  });
});
