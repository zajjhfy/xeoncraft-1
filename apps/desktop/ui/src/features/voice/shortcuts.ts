import type { VoiceShortcuts } from "../../generated/protocol";

export type ShortcutAction = "mute" | "deafen";

const STORAGE_KEY = "xeoncraft.voice.shortcuts";

const MODIFIER_CODES = new Set([
  "ControlLeft", "ControlRight",
  "ShiftLeft", "ShiftRight",
  "AltLeft", "AltRight",
  "MetaLeft", "MetaRight",
]);

const STANDALONE_CODES = new Set([
  "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
  "F13", "F14", "F15", "F16", "F17", "F18", "F19", "F20", "F21", "F22", "F23", "F24",
  "Numpad0", "Numpad1", "Numpad2", "Numpad3", "Numpad4",
  "Numpad5", "Numpad6", "Numpad7", "Numpad8", "Numpad9",
  "NumpadAdd", "NumpadSubtract", "NumpadMultiply", "NumpadDivide", "NumpadDecimal",
  "Pause", "ScrollLock", "Insert",
]);

const EXTRA_CODE_LABELS: Record<string, string> = {
  Space: "Space",
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Insert: "Insert",
  Delete: "Delete",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Pause: "Pause",
  ScrollLock: "ScrollLock",
  NumpadAdd: "Num +",
  NumpadSubtract: "Num -",
  NumpadMultiply: "Num *",
  NumpadDivide: "Num /",
  NumpadDecimal: "Num .",
};

export type ParsedShortcut = {
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
  code: string;
};

export function isMacPlatform(): boolean {
  return typeof navigator !== "undefined" && navigator.userAgent.includes("Macintosh");
}

export function defaultVoiceShortcuts(mac = isMacPlatform()): VoiceShortcuts {
  return mac
    ? { mute: "Meta+Shift+KeyM", deafen: "Meta+Shift+KeyD" }
    : { mute: "Ctrl+Shift+KeyM", deafen: "Ctrl+Shift+KeyD" };
}

export function isSupportedCode(code: string): boolean {
  if (/^Key[A-Z]$/.test(code) || /^Digit[0-9]$/.test(code)) return true;
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return true;
  if (/^Numpad[0-9]$/.test(code)) return true;
  return Object.hasOwn(EXTRA_CODE_LABELS, code);
}

export function parseShortcut(spec: string | null | undefined): ParsedShortcut | null {
  if (!spec) return null;
  let ctrl = false;
  let shift = false;
  let alt = false;
  let meta = false;
  let code: string | null = null;
  for (const part of spec.split("+").map((value) => value.trim()).filter(Boolean)) {
    if (part === "Ctrl" || part === "Control") ctrl = true;
    else if (part === "Shift") shift = true;
    else if (part === "Alt") alt = true;
    else if (part === "Meta" || part === "Super" || part === "Cmd") meta = true;
    else {
      if (code !== null || !isSupportedCode(part)) return null;
      code = part;
    }
  }
  if (!code) return null;
  return { ctrl, shift, alt, meta, code };
}

function buildSpec(parsed: ParsedShortcut): string {
  const parts: string[] = [];
  if (parsed.ctrl) parts.push("Ctrl");
  if (parsed.alt) parts.push("Alt");
  if (parsed.shift) parts.push("Shift");
  if (parsed.meta) parts.push("Meta");
  parts.push(parsed.code);
  return parts.join("+");
}

export function formatCode(code: string): string {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return `Num ${code.slice(6)}`;
  return EXTRA_CODE_LABELS[code] ?? code;
}

export function formatShortcut(spec: string | null | undefined, mac = isMacPlatform()): string {
  const parsed = parseShortcut(spec);
  if (!parsed) return "Не назначено";
  const key = formatCode(parsed.code);
  if (mac) {
    let prefix = "";
    if (parsed.ctrl) prefix += "⌃";
    if (parsed.alt) prefix += "⌥";
    if (parsed.shift) prefix += "⇧";
    if (parsed.meta) prefix += "⌘";
    return `${prefix}${key}`;
  }
  const parts: string[] = [];
  if (parsed.ctrl) parts.push("Ctrl");
  if (parsed.alt) parts.push("Alt");
  if (parsed.shift) parts.push("Shift");
  if (parsed.meta) parts.push("Win");
  parts.push(key);
  return parts.join("+");
}

export type ShortcutCaptureResult =
  | { kind: "pending"; preview: string }
  | { kind: "captured"; spec: string }
  | { kind: "invalid"; reason: string };

export function captureShortcutFromEvent(
  event: Pick<KeyboardEvent, "code" | "ctrlKey" | "shiftKey" | "altKey" | "metaKey">,
  mac = isMacPlatform(),
): ShortcutCaptureResult {
  if (MODIFIER_CODES.has(event.code)) {
    const parts: string[] = [];
    if (event.ctrlKey) parts.push(mac ? "⌃" : "Ctrl");
    if (event.altKey) parts.push(mac ? "⌥" : "Alt");
    if (event.shiftKey) parts.push(mac ? "⇧" : "Shift");
    if (event.metaKey) parts.push(mac ? "⌘" : "Win");
    const separator = mac ? "" : "+";
    return { kind: "pending", preview: parts.length ? `${parts.join(separator)}${separator}…` : "Нажмите клавиши…" };
  }
  if (!isSupportedCode(event.code)) {
    return { kind: "invalid", reason: "Эта клавиша не поддерживается для горячих клавиш." };
  }
  const hasPrimaryModifier = event.ctrlKey || event.altKey || event.metaKey;
  if (!hasPrimaryModifier && !STANDALONE_CODES.has(event.code)) {
    return { kind: "invalid", reason: "Добавьте Ctrl, Alt или Win (либо используйте F1–F24 / Numpad)." };
  }
  return {
    kind: "captured",
    spec: buildSpec({
      ctrl: event.ctrlKey,
      alt: event.altKey,
      shift: event.shiftKey,
      meta: event.metaKey,
      code: event.code,
    }),
  };
}

export function matchesShortcut(
  event: Pick<KeyboardEvent, "code" | "ctrlKey" | "shiftKey" | "altKey" | "metaKey">,
  spec: string | null | undefined,
): boolean {
  const parsed = parseShortcut(spec);
  if (!parsed) return false;
  return event.code === parsed.code
    && event.ctrlKey === parsed.ctrl
    && event.shiftKey === parsed.shift
    && event.altKey === parsed.alt
    && event.metaKey === parsed.meta;
}

export function readVoiceShortcuts(storage?: Pick<Storage, "getItem">, mac = isMacPlatform()): VoiceShortcuts {
  const defaults = defaultVoiceShortcuts(mac);
  try {
    const store = storage ?? localStorage;
    const raw = store.getItem(STORAGE_KEY);
    if (!raw) return defaults;
    const saved: Partial<VoiceShortcuts> | null = JSON.parse(raw);
    const normalize = (value: unknown, fallback: string | null): string | null => {
      if (value === null) return null;
      if (typeof value === "string") {
        const parsed = parseShortcut(value);
        if (parsed) return buildSpec(parsed);
      }
      return fallback;
    };
    const mute = normalize(saved?.mute, defaults.mute);
    let deafen = normalize(saved?.deafen, defaults.deafen);
    if (mute && deafen && mute === deafen) deafen = null;
    return { mute, deafen };
  } catch {
    return defaults;
  }
}

export function saveVoiceShortcuts(shortcuts: VoiceShortcuts, storage?: Pick<Storage, "setItem">): boolean {
  try {
    const store = storage ?? localStorage;
    store.setItem(STORAGE_KEY, JSON.stringify(shortcuts));
    return true;
  } catch {
    return false;
  }
}
