import { ChevronDown, RotateCcw, Volume2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import type { VoiceShortcuts } from "../../generated/protocol";
import type { VolumeLevels } from "./audio";
import type { VoiceCall } from "./call";
import { idleMicrophoneTestView, MicrophoneTest } from "./microphone-test";
import type { MicrophoneTestView } from "./microphone-test";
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
      <fieldset className="field settings-options" aria-labelledby="voice-noise-suppression-heading">
        <span id="voice-noise-suppression-heading">Шумоподавление</span>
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
  const sessionRef = useRef<MicrophoneTest | null>(null);
  const restoreDeafenRef = useRef(false);
  const [state, setState] = useState<MicrophoneTestView>(idleMicrophoneTestView);

  useEffect(() => () => {
    const session = sessionRef.current;
    sessionRef.current = null;
    session?.stop();
    if (restoreDeafenRef.current) {
      restoreDeafenRef.current = false;
      void call.setDeafened(false, { silent: true });
    }
  }, [call]);

  function restoreDeafen() {
    if (!restoreDeafenRef.current) return;
    restoreDeafenRef.current = false;
    void call.setDeafened(false, { silent: true });
  }

  useEffect(() => {
    sessionRef.current?.setVolumes(view.volumes);
  }, [view.volumes]);

  useEffect(() => {
    void sessionRef.current?.setNoiseSuppression(view.noiseSuppression);
  }, [view.noiseSuppression]);

  useEffect(() => {
    void sessionRef.current?.setInput(view.input);
  }, [view.input]);

  useEffect(() => {
    void sessionRef.current?.setOutput(view.output);
  }, [view.output]);

  function toggleTest() {
    if (sessionRef.current?.isActive()) {
      sessionRef.current.stop();
      sessionRef.current = null;
      restoreDeafen();
      return;
    }
    restoreDeafenRef.current = !call.getView().deafened;
    void call.setDeafened(true, { silent: true });
    const session = new MicrophoneTest(
      {
        input: view.input,
        output: view.output,
        noiseSuppression: view.noiseSuppression,
        volumes: view.volumes,
      },
      (next) => {
        if (sessionRef.current === session) setState(next);
      },
    );
    sessionRef.current = session;
    void session.start().finally(() => {
      if (sessionRef.current === session && !session.isActive()) {
        sessionRef.current = null;
        restoreDeafen();
      }
    });
  }

  const notice = state.notice && state.notice !== view.audio?.noiseSuppressionError ? state.notice : undefined;

  return (
    <>
      <div className="audio-test">
        <meter min={0} max={1} value={state.meter} aria-label="Уровень микрофона" />
        <span>Проверка микрофона</span>
        <Button variant="ghost" onClick={toggleTest}>
          <Volume2 size={17} aria-hidden="true" />{state.active ? "Остановить" : "Проверить звук"}
        </Button>
      </div>
      {notice && <p className="notice" role="status">{notice}</p>}
      {state.error && <p className="error" role="alert">{state.error}</p>}
    </>
  );
}
