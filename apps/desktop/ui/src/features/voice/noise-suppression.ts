export const noiseSuppressionModes = [
  { value: "off", label: "Выкл" },
  { value: "standard", label: "Стандартное (WebRTC)" },
  { value: "rnnoise", label: "Усиленное (RNNoise)" },
] as const;

export type NoiseSuppressionMode = typeof noiseSuppressionModes[number]["value"];

const storageKey = "xeoncraft.voice.noiseSuppression";

export function readNoiseSuppression(): NoiseSuppressionMode {
  try {
    const saved = localStorage.getItem(storageKey);
    return noiseSuppressionModes.find(({ value }) => value === saved)?.value ?? "standard";
  } catch {
    return "standard";
  }
}

export function saveNoiseSuppression(mode: NoiseSuppressionMode): boolean {
  try {
    localStorage.setItem(storageKey, mode);
    return true;
  } catch {
    return false;
  }
}
