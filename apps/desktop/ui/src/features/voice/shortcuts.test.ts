import { describe, expect, it } from "vitest";
import {
  captureShortcutFromEvent, defaultVoiceShortcuts, formatShortcut, matchesShortcut, readVoiceShortcuts,
  saveVoiceShortcuts,
} from "./shortcuts";

describe("voice shortcuts", () => {
  it("formats and matches platform shortcuts", () => {
    expect(formatShortcut("Ctrl+Shift+KeyM", false)).toBe("Ctrl+Shift+M");
    expect(formatShortcut("Meta+Shift+KeyD", true)).toBe("⇧⌘D");
    expect(formatShortcut("F9", false)).toBe("F9");
    expect(formatShortcut(null, false)).toBe("Не назначено");

    expect(matchesShortcut(
      { code: "KeyM", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false },
      "Ctrl+Shift+KeyM",
    )).toBe(true);
    expect(matchesShortcut(
      { code: "KeyM", ctrlKey: true, shiftKey: false, altKey: false, metaKey: false },
      "Ctrl+Shift+KeyM",
    )).toBe(false);
  });

  it("captures valid combinations, previews modifiers, and rejects bare typing keys", () => {
    expect(captureShortcutFromEvent(
      { code: "ControlLeft", ctrlKey: true, shiftKey: false, altKey: false, metaKey: false },
      false,
    )).toEqual({ kind: "pending", preview: "Ctrl+…" });

    expect(captureShortcutFromEvent(
      { code: "KeyM", ctrlKey: false, shiftKey: false, altKey: false, metaKey: false },
      false,
    )).toMatchObject({ kind: "invalid" });

    expect(captureShortcutFromEvent(
      { code: "KeyV", ctrlKey: false, shiftKey: false, altKey: true, metaKey: false },
      false,
    )).toEqual({ kind: "captured", spec: "Alt+KeyV" });

    expect(captureShortcutFromEvent(
      { code: "F8", ctrlKey: false, shiftKey: false, altKey: false, metaKey: false },
      false,
    )).toEqual({ kind: "captured", spec: "F8" });
  });

  it("persists and loads custom shortcuts from storage", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, value); },
    };

    expect(readVoiceShortcuts(storage, false)).toEqual(defaultVoiceShortcuts(false));

    expect(saveVoiceShortcuts({ mute: "Alt+KeyM", deafen: "F9" }, storage)).toBe(true);
    expect(readVoiceShortcuts(storage, false)).toEqual({ mute: "Alt+KeyM", deafen: "F9" });
  });
});
