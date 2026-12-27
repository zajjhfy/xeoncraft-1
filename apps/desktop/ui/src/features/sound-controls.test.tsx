import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SoundControls } from "./sound-controls";
import { defaultSoundVolumes, SoundEffects } from "./sound-effects";
import type { SoundSettingsView } from "./sound-effects";

function makeSounds(overrides: Partial<SoundSettingsView> = {}): SoundEffects {
  const settings: SoundSettingsView = {
    volumes: defaultSoundVolumes(),
    outputVolume: 100,
    storageError: false,
    customSounds: {},
    customSoundError: null,
    busyEffect: null,
    ...overrides,
  };
  return {
    subscribe: () => () => undefined,
    getSettings: () => settings,
    setMasterVolume: vi.fn(),
    setEffectVolume: vi.fn(),
    resetVolumes: vi.fn(),
    preview: vi.fn(async () => true),
    setCustomSound: vi.fn(async () => true),
    resetCustomSound: vi.fn(async () => true),
    resetAllCustomSounds: vi.fn(async () => true),
    clearCustomSoundError: vi.fn(),
  } as unknown as SoundEffects;
}

function findResetButton(html: string, label: string): string {
  const buttons = html.match(/<button\b[\s\S]*?<\/button>/g) ?? [];
  return buttons.find((button) => button.includes(label)) ?? "";
}

describe("SoundControls", () => {
  it("always renders both reset buttons disabled when defaults are active", () => {
    const html = renderToStaticMarkup(createElement(SoundControls, { sounds: makeSounds() }));
    const customButton = findResetButton(html, "Сбросить все пользовательские звуки");
    const volumeButton = findResetButton(html, "Сбросить громкость");

    expect(customButton).toContain('disabled=""');
    expect(volumeButton).toContain('disabled=""');
  });

  it("enables custom-sound reset when a custom sound exists and volume reset when volumes change", () => {
    const customOnly = renderToStaticMarkup(createElement(SoundControls, {
      sounds: makeSounds({
        customSounds: {
          notification: { name: "ding.mp3", mime: "audio/mpeg", size: 1024, updatedAt: 1 },
        },
      }),
    }));
    expect(findResetButton(customOnly, "Сбросить все пользовательские звуки")).not.toContain('disabled=""');
    expect(findResetButton(customOnly, "Сбросить громкость")).toContain('disabled=""');

    const volumeOnly = renderToStaticMarkup(createElement(SoundControls, {
      sounds: makeSounds({
        volumes: { ...defaultSoundVolumes(), master: 60 },
      }),
    }));
    expect(findResetButton(volumeOnly, "Сбросить все пользовательские звуки")).toContain('disabled=""');
    expect(findResetButton(volumeOnly, "Сбросить громкость")).not.toContain('disabled=""');
  });
});
