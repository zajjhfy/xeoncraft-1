import { ChevronDown, RotateCcw, Volume2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import type { VoiceShortcuts } from "../../generated/protocol";
import type { VolumeLevels } from "./audio";
import type { VoiceCall } from "./call";
import { noiseSuppressionModes } from "./noise-suppression";
import {
  captureShortcutFromEvent, defaultVoiceShortcuts, formatShortcut,
} from "./shortcuts";
import type { ShortcutAction } from "./shortcuts";

const levels: { kind: keyof VolumeLevels; label: string }[] = [
  { kind: "microphone", label: "Громкость микрофона" },
  { kind: "output", label: "Громкость звука" },
];
const noiseLabels = { rnnoise: "RNNoise", standard: "Стандарт", off: "Выкл" };
const shortcutRows: { action: ShortcutAction; label: string }[] = [
  { action: "deafen", label: "Мьют наушников" },
  { action: "mute", label: "Мьют микрофона" },
];

export function AudioControls({
  view, call, shortcuts, setShortcuts, shortcutStorageError, onShortcutRecordingChange, disabled,
}: {
  view: ReturnType<VoiceCall["getView"]>;
  call: VoiceCall;
  shortcuts: VoiceShortcuts;
  setShortcuts: (next: VoiceShortcuts) => void;
  shortcutStorageError: boolean;
  onShortcutRecordingChange: (recording: boolean) => void;
  disabled: boolean;
}) {
  const {
    audio, input, output, inputs, outputs, outputSelectable, deviceError,
    volumes, noiseSuppression, noiseSuppressionStorageError, volumeStorageError,
  } = view;
  const [recording, setRecording] = useState<ShortcutAction | null>(null);
  const [preview, setPreview] = useState<string>("");
  const [shortcutError, setShortcutError] = useState("");

  useEffect(() => {
    void call.refreshDevices();
  }, [call]);

  useEffect(() => {
    onShortcutRecordingChange(recording !== null);
    return () => { onShortcutRecordingChange(false); };
  }, [recording, onShortcutRecordingChange]);

  useEffect(() => {
    if (!recording) return;
    const activeAction: ShortcutAction = recording;
    function onKeyDown(event: KeyboardEvent) {
      event.preventDefault();
      event.stopPropagation();
      if (event.code === "Escape") {
        setRecording(null);
        setPreview("");
        setShortcutError("");
        return;
      }
      if (event.repeat) return;
      const result = captureShortcutFromEvent(event);
      if (result.kind === "pending") {
        setPreview(result.preview);
        setShortcutError("");
        return;
      }
      if (result.kind === "invalid") {
        setShortcutError(result.reason);
        return;
      }
      const otherAction: ShortcutAction = activeAction === "mute" ? "deafen" : "mute";
      if (shortcuts[otherAction] === result.spec) {
        setShortcutError("Эта комбинация уже назначена на другое действие.");
        return;
      }
      setShortcuts({ ...shortcuts, [activeAction]: result.spec });
      setRecording(null);
      setPreview("");
      setShortcutError("");
    }
    function onKeyUp() {
      setPreview("");
    }
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
    };
  }, [recording, shortcuts, setShortcuts]);

  const defaults = defaultVoiceShortcuts();

  return (
    <div className="settings-voice">
      <label className="field">
        Устройство ввода (микрофон)
        <div className="select-wrap">
          <select value={input} disabled={disabled || audio?.busy}
            onChange={(event) => { void call.selectAudio("audioinput", event.target.value); }}>
            {inputs.map(({ id, label }) => <option value={id} key={id}>{label}</option>)}
          </select>
          <ChevronDown size={15} className="select-chevron" aria-hidden="true" />
        </div>
      </label>
      <label className="field">
        Устройство вывода (наушники / динамики)
        <div className="select-wrap">
          <select value={output} disabled={disabled || audio?.busy || !outputSelectable}
            onChange={(event) => { void call.selectAudio("audiooutput", event.target.value); }}>
            {outputSelectable ? outputs.map(({ id, label }) => <option value={id} key={id}>{label}</option>)
              : <option value="default">Системный выход по умолчанию</option>}
          </select>
          <ChevronDown size={15} className="select-chevron" aria-hidden="true" />
        </div>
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
      {(audio?.error || deviceError) && <p className="error" role="alert">{audio?.error ?? deviceError}</p>}
      <div className="field">
        Горячие клавиши
        <dl className="audio-shortcuts">
          {shortcutRows.map(({ action, label }) => {
            const isRecording = recording === action;
            const current = shortcuts[action];
            const isCustom = current !== defaults[action];
            return (
              <div key={action}>
                <dt>{label}</dt>
                <dd className="shortcut-actions">
                  <button
                    type="button"
                    className="shortcut-recorder"
                    data-recording={isRecording ? "true" : undefined}
                    aria-label={`${label}: ${isRecording ? "нажмите клавиши" : formatShortcut(current)}`}
                    onClick={() => {
                      setShortcutError("");
                      setPreview("");
                      setRecording(isRecording ? null : action);
                    }}
                  >
                    {isRecording ? (preview || "Нажмите клавиши…") : <kbd>{formatShortcut(current)}</kbd>}
                  </button>
                  {isCustom && !isRecording && (
                    <button
                      type="button"
                      className="shortcut-reset"
                      aria-label={`Сбросить «${label}» по умолчанию`}
                      title="Сбросить по умолчанию"
                      onClick={() => {
                        const fallback = defaults[action];
                        const otherAction: ShortcutAction = action === "mute" ? "deafen" : "mute";
                        if (fallback && shortcuts[otherAction] === fallback) {
                          setShortcutError("Комбинация по умолчанию уже занята другим действием.");
                          return;
                        }
                        setShortcutError("");
                        setShortcuts({ ...shortcuts, [action]: fallback });
                      }}
                    >
                      <RotateCcw size={13} aria-hidden="true" />
                    </button>
                  )}
                </dd>
              </div>
            );
          })}
        </dl>
        {recording && (
          <span className="field-hint">Нажмите новую комбинацию клавиш или Escape для отмены.</span>
        )}
        {shortcutError && <p className="error" role="alert">{shortcutError}</p>}
        {shortcutStorageError && <p className="error" role="alert">Не удалось сохранить горячие клавиши.</p>}
      </div>
      <AudioTest view={view} call={call} />
    </div>
  );
}

function AudioTest({ view, call }: { view: ReturnType<VoiceCall["getView"]>; call: VoiceCall }) {
  const active = useRef<AbortController>(null);
  const micGainRef = useRef<GainNode | null>(null);
  const outputGainRef = useRef<GainNode | null>(null);
  const [testing, setTesting] = useState(false);
  const [meter, setMeter] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => () => active.current?.abort(), []);

  useEffect(() => {
    if (micGainRef.current) micGainRef.current.gain.value = view.volumes.microphone / 100;
  }, [view.volumes.microphone]);

  useEffect(() => {
    if (outputGainRef.current) outputGainRef.current.gain.value = view.volumes.output / 100;
  }, [view.volumes.output]);

  async function test() {
    if (active.current) {
      active.current.abort();
      return;
    }
    void call.setDeafened(true);
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setTesting(true);
    setError("");
    let context: AudioContext | undefined;
    let stream: MediaStream | undefined;
    let frame = 0;
    try {
      context = new AudioContext();
      await context.resume();
      const input = view.input;
      stream = await navigator.mediaDevices.getUserMedia({ audio: {
        deviceId: input && input !== "default" ? { exact: input } : undefined,
        noiseSuppression: view.noiseSuppression === "standard",
      } });
      signal.throwIfAborted();
      const output = view.output;
      if (output && output !== "default" && "setSinkId" in context && typeof context.setSinkId === "function") {
        await context.setSinkId(output);
      }
      signal.throwIfAborted();
      const source = context.createMediaStreamSource(stream);
      const micGain = context.createGain();
      micGain.gain.value = view.volumes.microphone / 100;
      const analyser = context.createAnalyser();
      const outputGain = context.createGain();
      outputGain.gain.value = view.volumes.output / 100;
      micGainRef.current = micGain;
      outputGainRef.current = outputGain;
      source.connect(micGain).connect(analyser).connect(outputGain).connect(context.destination);

      const samples = new Float32Array(analyser.fftSize);
      function measure() {
        analyser.getFloatTimeDomainData(samples);
        const rms = Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
        setMeter(Math.min(1, rms * 6));
        frame = requestAnimationFrame(measure);
      }
      measure();
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    } catch {
      if (!signal.aborted) setError("Не удалось проверить звук. Проверьте устройства и разрешение микрофона.");
    } finally {
      cancelAnimationFrame(frame);
      micGainRef.current = null;
      outputGainRef.current = null;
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
        <span>Проверка микрофона</span>
        <Button variant="ghost" onClick={() => { void test(); }}>
          <Volume2 size={17} aria-hidden="true" />{testing ? "Остановить" : "Проверить звук"}
        </Button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </>
  );
}
