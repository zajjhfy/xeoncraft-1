import { Volume2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import type { VolumeLevels } from "./audio";
import type { VoiceCall } from "./call";
import { noiseSuppressionModes } from "./noise-suppression";

const levels: { kind: keyof VolumeLevels; label: string }[] = [
  { kind: "microphone", label: "Громкость микрофона" },
  { kind: "output", label: "Громкость звука" },
];
const noiseLabels = { rnnoise: "RNNoise", standard: "Стандарт", off: "Выкл" };

export function AudioControls({ view, call, shortcut, deafenShortcut, disabled }: {
  view: ReturnType<VoiceCall["getView"]>;
  call: VoiceCall;
  shortcut: string | null;
  deafenShortcut: string;
  disabled: boolean;
}) {
  const { audio, volumes, noiseSuppression, noiseSuppressionStorageError, volumeStorageError } = view;
  return (
    <div className="settings-voice">
      <label className="field">
        Микрофон
        <select value={audio?.input ?? "default"} disabled={disabled || audio?.busy || !audio}
          onChange={(event) => { void call.selectAudio("audioinput", event.target.value); }}>
          {audio ? audio.inputs.map(({ id, label }) => <option value={id} key={id}>{label}</option>)
            : <option value="default">Системный микрофон по умолчанию</option>}
        </select>
      </label>
      <label className="field">
        Аудиовыход
        <select value={audio?.output ?? "default"} disabled={disabled || audio?.busy || !audio?.outputSelectable}
          onChange={(event) => { void call.selectAudio("audiooutput", event.target.value); }}>
          {audio?.outputSelectable ? audio.outputs.map(({ id, label }) => <option value={id} key={id}>{label}</option>)
            : <option value="default">Системный выход по умолчанию</option>}
        </select>
      </label>
      {levels.map(({ kind, label }) => (
        <label className="volume-control" key={kind}>
          <span>{label}</span>
          <output>{volumes[kind]}%</output>
          <input type="range" min={0} max={100} value={volumes[kind]} aria-label={label}
            onChange={(event) => call.setVolume(kind, event.currentTarget.valueAsNumber)} />
        </label>
      ))}
      <fieldset className="settings-options">
        <legend>Шумоподавление микрофона</legend>
        <div className="settings-option-row">
          {[...noiseSuppressionModes].reverse().map(({ value, label }) => (
            <Button key={value} variant="ghost" title={label} aria-pressed={noiseSuppression === value}
              disabled={disabled || audio?.busy} onClick={() => { void call.selectNoiseSuppression(value); }}>
              {noiseLabels[value]}
            </Button>
          ))}
        </div>
      </fieldset>
      {noiseSuppressionStorageError && <p className="error" role="alert">Не удалось сохранить шумоподавление.</p>}
      {volumeStorageError && <p className="error" role="alert">Не удалось сохранить громкость.</p>}
      {audio?.noiseSuppressionError && <p className="notice" role="status">{audio.noiseSuppressionError}</p>}
      {audio?.error && <p className="error" role="alert">{audio.error}</p>}
      <div className="field">
        Горячие клавиши
        <dl className="audio-shortcuts">
          <div><dt>Мьют наушников</dt><dd><kbd>{deafenShortcut}</kbd></dd></div>
          <div><dt>Мьют микрофона</dt><dd>{shortcut ? <kbd>{shortcut}</kbd> : "Используйте кнопку микрофона"}</dd></div>
        </dl>
      </div>
      <AudioTest view={view} />
    </div>
  );
}

function AudioTest({ view }: { view: ReturnType<VoiceCall["getView"]> }) {
  const active = useRef<AbortController>(null);
  const [testing, setTesting] = useState(false);
  const [meter, setMeter] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => () => active.current?.abort(), []);

  async function test() {
    if (active.current) {
      active.current.abort();
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setTesting(true);
    setError("");
    let context: AudioContext | undefined;
    let stream: MediaStream | undefined;
    let frame = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      context = new AudioContext();
      await context.resume();
      const input = view.audio?.input;
      stream = await navigator.mediaDevices.getUserMedia({ audio: {
        deviceId: input && input !== "default" ? { exact: input } : undefined,
        noiseSuppression: view.noiseSuppression === "standard",
      } });
      signal.throwIfAborted();
      const output = view.audio?.output;
      if (output && output !== "default" && "setSinkId" in context && typeof context.setSinkId === "function") {
        await context.setSinkId(output);
      }
      signal.throwIfAborted();
      const analyser = context.createAnalyser();
      const gain = context.createGain();
      gain.gain.value = view.volumes.microphone / 100;
      context.createMediaStreamSource(stream).connect(gain).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      function measure() {
        analyser.getFloatTimeDomainData(samples);
        const rms = Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
        setMeter(Math.min(1, rms * 6));
        frame = requestAnimationFrame(measure);
      }
      measure();
      const tone = context.createOscillator();
      const volume = context.createGain();
      const now = context.currentTime;
      volume.gain.setValueAtTime(0, now);
      volume.gain.linearRampToValueAtTime(view.volumes.output / 1000, now + 0.03);
      volume.gain.linearRampToValueAtTime(0, now + 0.35);
      tone.connect(volume).connect(context.destination);
      tone.start(now);
      tone.stop(now + 0.35);
      await new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 4000);
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    } catch {
      if (!signal.aborted) setError("Не удалось проверить звук. Проверьте устройства и разрешение микрофона.");
    } finally {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      stream?.getTracks().forEach((track) => track.stop());
      if (context) void context.close().catch(() => undefined);
      active.current = null;
      setTesting(false);
      setMeter(0);
    }
  }

  return (
    <>
      <div className="audio-test">
        <meter min={0} max={1} value={meter} aria-label="Уровень микрофона" />
        <span>Проверка микрофона и вывода</span>
        <Button variant="ghost" onClick={() => { void test(); }}>
          <Volume2 size={17} aria-hidden="true" />{testing ? "Остановить" : "Проверить звук"}
        </Button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </>
  );
}