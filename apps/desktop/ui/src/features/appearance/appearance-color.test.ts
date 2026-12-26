import { describe, expect, it } from "vitest";
import {
  adjustColorForContrast,
  contrastRatio,
  pickContrastingInk,
  resolveEffectivePalette,
} from "./appearance-color";
import { DEFAULT_APPEARANCE_CONFIG, THEME_PRESETS } from "./appearance-model";

describe("appearance-color", () => {
  it("computes exact WCAG 2.1 contrast ratios", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 2);
    expect(contrastRatio("#123456", "#123456")).toBeCloseTo(1, 5);
  });

  it("picks high-contrast ink for light and dark accent colors", () => {
    expect(pickContrastingInk("#d0f789")).toBe("#111611");
    expect(pickContrastingInk("#2d6a32")).toBe("#ffffff");
  });

  it("adjusts low-contrast foreground colors to meet WCAG AA (4.5:1)", () => {
    const fixedOnDark = adjustColorForContrast("#333333", "#141916", 4.5);
    expect(contrastRatio(fixedOnDark, "#141916")).toBeGreaterThanOrEqual(4.5);

    const fixedOnLight = adjustColorForContrast("#cccccc", "#ffffff", 4.5);
    expect(contrastRatio(fixedOnLight, "#ffffff")).toBeGreaterThanOrEqual(4.5);
  });

  it("ensures every built-in preset meets AA contrast on primary text and accent ink", () => {
    for (const preset of THEME_PRESETS) {
      const palette = resolveEffectivePalette(
        { ...DEFAULT_APPEARANCE_CONFIG, presetId: preset.id },
        preset.colorScheme === "dark",
      );
      expect(palette.colorScheme).toBe(preset.colorScheme);
      for (const check of palette.contrastChecks) {
        expect(check.ratio, `${preset.id} ${check.id}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("preserves exact legacy forest and contrast tokens when uncustomized", () => {
    const forest = resolveEffectivePalette(DEFAULT_APPEARANCE_CONFIG, true);
    expect(forest.base.bg).toBe("#141916");
    expect(forest.derived.selected).toBe("#283721");
    expect(forest.derived.ink).toBe("#172112");

    const contrast = resolveEffectivePalette(
      { ...DEFAULT_APPEARANCE_CONFIG, presetId: "contrast" },
      true,
    );
    expect(contrast.base.bg).toBe("#090c0a");
    expect(contrast.derived.selectedBorder).toBe("#91aa7f");
  });

  it("derives backdrop tint from active theme base.bg", () => {
    const oled = resolveEffectivePalette({ ...DEFAULT_APPEARANCE_CONFIG, presetId: "oled" }, true);
    expect(oled.derived.backdrop).toBe("rgba(0, 0, 0, 0.72)");

    const midnight = resolveEffectivePalette({ ...DEFAULT_APPEARANCE_CONFIG, presetId: "midnight" }, true);
    const midnightChannels = midnight.derived.backdrop.match(/\d+/g)?.slice(0, 3).map(Number) ?? [];
    expect(midnightChannels[2]).toBeGreaterThan(midnightChannels[1]);
    expect(midnightChannels[1]).toBeGreaterThan(midnightChannels[0]);

    const amber = resolveEffectivePalette({ ...DEFAULT_APPEARANCE_CONFIG, presetId: "amber" }, true);
    const amberChannels = amber.derived.backdrop.match(/\d+/g)?.slice(0, 3).map(Number) ?? [];
    expect(amberChannels[0]).toBeGreaterThan(amberChannels[1]);
    expect(amberChannels[1]).toBeGreaterThan(amberChannels[2]);

    const lightContrast = resolveEffectivePalette(
      { ...DEFAULT_APPEARANCE_CONFIG, presetId: "light-contrast" },
      false,
    );
    const lightChannels = lightContrast.derived.backdrop.match(/\d+/g)?.slice(0, 3).map(Number) ?? [];
    expect(lightChannels[0]).toBe(lightChannels[1]);
    expect(lightChannels[1]).toBe(lightChannels[2]);
  });
});
