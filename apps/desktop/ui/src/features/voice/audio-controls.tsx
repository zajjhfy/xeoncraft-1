import type { AudioView } from "./audio";
import type { VoiceCall } from "./call";
import { noiseSuppressionModes } from "./noise-suppression";
import type { NoiseSuppressionMode } from "./noise-suppression";

export function AudioControls({ audio, call, shortcut, disabled, noiseSuppression, storageError }: {
  audio?: AudioView;
  call: VoiceCall;
  shortcut: string | null;
  disabled: boolean;
  noiseSuppression: NoiseSuppressionMode;
  storageError: boolean;
}) {
  return (
    <div className="voice-controls">
      <label className="voice-device">
        Шумоподавление микрофона
        <select
          value={noiseSuppression} disabled={disabled || audio?.busy}
          onChange={(event) => {
            const mode = noiseSuppressionModes.find(({ value }) => value === event.target.value);
            if (mode) void call.selectNoiseSuppression(mode.value);
          }}
        >
          {noiseSuppressionModes.map(({ value, label }) => <option value={value} key={value}>{label}</option>)}
        </select>
      </label>
      {storageError && <p className="error voice-error" role="alert">Не удалось сохранить режим на устройстве.</p>}
      {audio?.noiseSuppressionError && <p className="voice-status" role="status">{audio.noiseSuppressionError}</p>}
      {audio && <DeviceControls audio={audio} call={call} shortcut={shortcut} disabled={disabled} />}
    </div>
  );
}

function DeviceControls({ audio, call, shortcut, disabled }: {
  audio: AudioView;
  call: VoiceCall;
  shortcut: string | null;
  disabled: boolean;
}) {
  return (
    <>
      <p className="voice-status">
        {shortcut ? <>Глобальный мьют <kbd>{shortcut}</kbd></> : "Глобальный хоткей недоступен. Используйте кнопку микрофона."}
      </p>
      <label className="voice-device">
        Микрофон
        <select
          value={audio.input} disabled={disabled || audio.busy}
          onChange={(event) => { void call.selectAudio("audioinput", event.target.value); }}
        >
          {audio.inputs.map(({ id, label }) => <option value={id} key={id}>{label}</option>)}
        </select>
      </label>
      {audio.outputSelectable ? (
        <label className="voice-device">
          Аудиовыход
          <select
            value={audio.output} disabled={disabled || audio.busy}
            onChange={(event) => { void call.selectAudio("audiooutput", event.target.value); }}
          >
            {audio.outputs.map(({ id, label }) => <option value={id} key={id}>{label}</option>)}
          </select>
        </label>
      ) : <p className="voice-status">Системный выход по умолчанию</p>}
      {audio.error && <p className="error voice-error" role="alert">{audio.error}</p>}
    </>
  );
}
