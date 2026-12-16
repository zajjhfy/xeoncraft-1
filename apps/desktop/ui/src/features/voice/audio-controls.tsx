import type { AudioView } from "./audio";
import type { VoiceCall } from "./call";

export function AudioControls({ audio, call, shortcut }: {
  audio: AudioView;
  call: VoiceCall;
  shortcut: string | null;
}) {
  return (
    <div className="voice-controls">
      <p className="voice-status">
        {shortcut ? <>Глобальный мьют <kbd>{shortcut}</kbd></> : "Глобальный хоткей недоступен. Используйте кнопку микрофона."}
      </p>
      <label className="voice-device">
        Микрофон
        <select
          value={audio.input} disabled={audio.busy}
          onChange={(event) => { void call.selectAudio("audioinput", event.target.value); }}
        >
          {audio.inputs.map(({ id, label }) => <option value={id} key={id}>{label}</option>)}
        </select>
      </label>
      {audio.outputSelectable ? (
        <label className="voice-device">
          Аудиовыход
          <select
            value={audio.output} disabled={audio.busy}
            onChange={(event) => { void call.selectAudio("audiooutput", event.target.value); }}
          >
            {audio.outputs.map(({ id, label }) => <option value={id} key={id}>{label}</option>)}
          </select>
        </label>
      ) : <p className="voice-status">Системный выход по умолчанию</p>}
      {audio.error && <p className="error voice-error" role="alert">{audio.error}</p>}
    </div>
  );
}
