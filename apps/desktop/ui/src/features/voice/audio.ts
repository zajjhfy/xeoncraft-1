import { Room, supportsAudioOutputSelection } from "livekit-client";
import type { LocalAudioTrack, RemoteTrack } from "livekit-client";

type DeviceKind = "audioinput" | "audiooutput";
type Device = { id: string; label: string };
const DEFAULT = "default";

export type AudioView = {
  muted: boolean;
  deafened: boolean;
  busy: boolean;
  input: string;
  output: string;
  inputs: Device[];
  outputs: Device[];
  outputSelectable: boolean;
  error?: string;
};

function choices(devices: MediaDeviceInfo[], kind: DeviceKind): Device[] {
  const noun = kind === "audioinput" ? "Микрофон" : "Выход";
  const available = devices.filter((device) => device.kind === kind && device.deviceId && device.deviceId !== DEFAULT);
  return [{ id: DEFAULT, label: "Системное устройство по умолчанию" }, ...available.map((device, index) => ({
    id: device.deviceId, label: device.label || `${noun} ${index + 1}`,
  }))];
}

export class VoiceAudio {
  private readonly elements = new Map<RemoteTrack, HTMLMediaElement>();
  private microphone?: LocalAudioTrack;
  private desiredMuted = false;
  private operations = Promise.resolve();
  private pending = 0;
  private deviceRevision = 0;
  private view: AudioView = {
    muted: false, deafened: false, busy: false,
    input: DEFAULT, output: DEFAULT,
    inputs: choices([], "audioinput"),
    outputs: choices([], "audiooutput"),
    outputSelectable: false,
  };

  constructor(
    private readonly room: Room,
    private readonly signal: AbortSignal,
    private readonly report: (view: AudioView) => void,
  ) {}

  start(microphone: LocalAudioTrack) {
    this.microphone = microphone;
    this.desiredMuted = microphone.isMuted;
    this.update({
      muted: microphone.isMuted,
      outputSelectable: supportsAudioOutputSelection()
        && typeof HTMLMediaElement !== "undefined" && typeof HTMLMediaElement.prototype.setSinkId === "function",
    });
    void this.refreshDevices();
  }

  attach(track: RemoteTrack) {
    if (this.signal.aborted || this.elements.has(track)) return;
    const element = track.attach();
    element.muted = this.view.deafened;
    this.elements.set(track, element);
    document.body.append(element);
  }

  detach(track: RemoteTrack) {
    const element = this.elements.get(track);
    if (!element) return;
    track.detach(element);
    element.remove();
    this.elements.delete(track);
  }

  stop() {
    for (const track of this.elements.keys()) this.detach(track);
  }

  toggleDeafen() {
    if (!this.microphone || this.signal.aborted) return;
    const deafened = !this.view.deafened;
    for (const element of this.elements.values()) element.muted = deafened;
    this.update({ deafened });
  }

  toggleMute() {
    if (!this.microphone || this.signal.aborted) return;
    this.desiredMuted = !this.desiredMuted;
    return this.enqueue(async () => {
      try {
        await this.applyMute();
      } catch (error) {
        this.desiredMuted = this.microphone?.isMuted ?? false;
        throw error;
      }
    }, "Не удалось переключить микрофон. Проверьте доступ к выбранному устройству.");
  }

  reconnect() {
    if (!this.microphone || this.signal.aborted) return;
    return this.enqueue(async () => {
      await this.applyMute();
      if (this.view.outputSelectable && this.view.output !== DEFAULT) {
        await this.setOutput(this.view.output);
      }
      for (const element of this.elements.values()) element.muted = this.view.deafened;
      void this.refreshDevices();
    }, "Не удалось восстановить настройки звука.");
  }

  select(kind: DeviceKind, id: string) {
    if (!this.microphone || this.signal.aborted) return;
    const devices = kind === "audioinput" ? this.view.inputs : this.view.outputs;
    if (kind === "audiooutput" && !this.view.outputSelectable) return;
    if (!devices.some((device) => device.id === id)) return;
    return this.enqueue(
      async () => {
        if (kind === "audioinput") {
          await this.setInput(id);
        } else {
          await this.setOutput(id);
        }
      },
      kind === "audioinput"
        ? "Не удалось переключить микрофон. Проверьте разрешения и подключение."
        : "Не удалось переключить устройство вывода.",
    );
  }

  async refreshDevices() {
    if (!this.microphone || this.signal.aborted) return;
    const revision = ++this.deviceRevision;
    try {
      const devices = await Room.getLocalDevices(undefined, false);
      if (this.signal.aborted || revision !== this.deviceRevision) return;
      const inputs = choices(devices, "audioinput");
      const outputs = choices(devices, "audiooutput");
      this.update({ inputs, outputs });
      if (!inputs.some(({ id }) => id === this.view.input)) {
        void this.select("audioinput", DEFAULT);
      }
      if (this.view.outputSelectable && !outputs.some(({ id }) => id === this.view.output)) {
        void this.select("audiooutput", DEFAULT);
      }
    } catch {
      if (!this.signal.aborted && revision === this.deviceRevision) {
        this.update({ error: "Не удалось получить список аудиоустройств." });
      }
    }
  }

  private enqueue(operation: () => Promise<void>, message: string): Promise<void> {
    this.pending++;
    this.update({ busy: true, error: undefined });
    const done = this.operations.then(async () => {
      if (this.signal.aborted) return;
      try {
        await operation();
      } catch {
        this.update({ error: message });
      } finally {
        if (this.signal.aborted) this.microphone?.stop();
      }
    }).finally(() => {
      this.pending--;
      this.update({ busy: this.pending !== 0, muted: this.microphone?.isMuted ?? false });
    });
    this.operations = done;
    return done;
  }

  private async applyMute() {
    const microphone = this.microphone;
    if (!microphone || this.signal.aborted) return;
    if (this.desiredMuted) await microphone.mute();
    else await microphone.unmute();
    this.update({ muted: microphone.isMuted });
  }

  private async setOutput(id: string) {
    // Validate the route even if nobody else is publishing audio yet.
    const probe = document.createElement("audio");
    try {
      await probe.setSinkId(id === DEFAULT ? "" : id);
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotSupportedError") {
        this.update({ outputSelectable: false, output: DEFAULT });
        await this.room.switchActiveDevice("audiooutput", "").catch(() => undefined);
        return;
      }
      throw error;
    }
    if (this.signal.aborted) return;
    try {
      if (!await this.room.switchActiveDevice("audiooutput", id === DEFAULT ? "" : id)) {
        throw new Error("Audio output not selected");
      }
      this.update({ output: id });
    } catch (error) {
      if (!this.signal.aborted) {
        const previous = this.view.output === DEFAULT ? "" : this.view.output;
        await this.room.switchActiveDevice("audiooutput", previous).catch(() => undefined);
      }
      throw error;
    }
  }

  private async setInput(id: string) {
    const previous = this.view.input;
    try {
      if (!await this.room.switchActiveDevice("audioinput", id) && id !== DEFAULT) {
        throw new Error("Requested microphone was not selected");
      }
      await this.applyMute();
      this.update({ input: id });
    } catch (error) {
      if (!this.signal.aborted) {
        await this.room.switchActiveDevice("audioinput", previous).catch(() => undefined);
        await this.applyMute().catch(() => undefined);
      }
      throw error;
    }
  }

  private update(patch: Partial<AudioView>) {
    if (this.signal.aborted) return;
    this.view = { ...this.view, ...patch };
    this.report(this.view);
  }
}
