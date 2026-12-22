import type { UpdateCheckResult, UpdateInfo, UpdateProgress } from "../generated/protocol";
import {
  appVersion, checkUpdate, downloadUpdate, installUpdate, nativeMessage, onUpdateProgress,
} from "../native/desktop";

export type AppUpdatePhase =
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "downloaded"
  | "installing"
  | "error";

export interface AppUpdateState {
  currentVersion: string | null;
  phase: AppUpdatePhase;
  menuOpen: boolean;
  available: UpdateInfo | null;
  progress: UpdateProgress | null;
  error: string | null;
}

export interface AppUpdaterAdapter {
  appVersion: () => Promise<string>;
  checkUpdate: () => Promise<UpdateCheckResult>;
  downloadUpdate: (version: string) => Promise<void>;
  installUpdate: (version: string) => Promise<void>;
  onUpdateProgress: (listener: (progress: UpdateProgress) => void) => Promise<() => void>;
}

const DEFAULT_POLL_INTERVAL_MS = 120_000;

export function formatUpdateBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 Б";
  if (bytes < 1024) return `${Math.round(bytes)} Б`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} КБ`;
  const mb = kb / 1024;
  return `${mb.toFixed(1).replace(".", ",")} МБ`;
}

export class AppUpdater {
  private readonly adapter: AppUpdaterAdapter;
  private readonly pollIntervalMs: number;
  private readonly listeners = new Set<() => void>();
  private state: AppUpdateState = {
    currentVersion: null,
    phase: "idle",
    menuOpen: false,
    available: null,
    progress: null,
    error: null,
  };
  private started = false;
  private disposed = false;
  private unlistenProgress: (() => void) | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pendingCheck: Promise<UpdateInfo | null> | null = null;
  private pendingInstall: Promise<boolean> | null = null;
  private recovery: Promise<boolean> | null = null;

  constructor(
    webview: "main" | "setup" = "main",
    adapter?: AppUpdaterAdapter,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  ) {
    this.adapter = adapter ?? {
      appVersion,
      checkUpdate,
      downloadUpdate,
      installUpdate,
      onUpdateProgress: (listener) => onUpdateProgress(listener, webview),
    };
    this.pollIntervalMs = pollIntervalMs;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getState = (): AppUpdateState => this.state;

  private update(patch: Partial<AppUpdateState>) {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  openMenu = () => this.update({ menuOpen: true });
  closeMenu = () => this.update({ menuOpen: false });

  start() {
    if (this.started || this.disposed) return;
    this.started = true;

    void this.adapter.appVersion().then(
      (version) => this.update({ currentVersion: version }),
      () => undefined,
    );

    void this.adapter.onUpdateProgress((progress) => {
      if (this.state.phase === "downloading" && progress.stage === "downloading") this.update({ progress });
    }).then(
      (unlisten) => {
        if (this.disposed) unlisten();
        else this.unlistenProgress = unlisten;
      },
      () => undefined,
    );

    void this.check({ silent: true });

    if (this.pollIntervalMs > 0) {
      this.pollTimer = setInterval(() => {
        void this.check({ silent: true });
      }, this.pollIntervalMs);
    }
  }

  check = async ({ silent = false }: { silent?: boolean } = {}): Promise<UpdateInfo | null> => {
    if (this.disposed) return null;
    if (
      this.state.phase === "checking"
      || this.state.phase === "downloading"
      || this.state.phase === "installing"
    ) {
      return this.state.available;
    }

    this.pendingCheck = this.checkAndDownload(silent).finally(() => { this.pendingCheck = null; });
    return this.pendingCheck;
  };

  private async checkAndDownload(silent: boolean): Promise<UpdateInfo | null> {
    const previous = this.state;
    this.update({ phase: "checking", error: null });
    let result: UpdateCheckResult;
    try {
      result = await this.adapter.checkUpdate();
    } catch (failure) {
      this.update(silent && !this.recovery ? { phase: previous.phase, error: previous.error } : {
        phase: previous.phase === "downloaded" ? "downloaded" : "error",
        error: nativeMessage(failure),
      });
      return previous.available;
    }
    if (this.disposed) return null;
    const available = result.available;
    const cached = available && (result.downloaded ||
      (previous.phase === "downloaded" && previous.available?.version === available.version));
    this.update({
      currentVersion: result.current_version, available, progress: null,
      phase: !available ? "up-to-date" : cached ? "downloaded" : "available",
    });
    if (available && !cached) {
      this.update({ phase: "downloading" });
      try {
        await this.adapter.downloadUpdate(available.version);
        this.update({ phase: "downloaded", progress: null });
      } catch {
        this.update({ phase: "error", progress: null, error: "Не удалось загрузить обновление. Повторите попытку." });
      }
    }
    return available;
  }

  async recoverConnection(message: string): Promise<string> {
    this.recovery ??= this.installAfterCheck().finally(() => { this.recovery = null; });
    if (await this.recovery) return "";
    if (this.state.error) return `${message} ${this.state.error}`;
    return `${message} Обновлений для клиента нет.`;
  }

  private async installAfterCheck(): Promise<boolean> {
    await (this.pendingCheck ?? this.check());
    return this.install();
  }

  install = async (): Promise<boolean> => {
    if (this.pendingInstall) return this.pendingInstall;
    const { available, phase } = this.state;
    if (this.disposed || !available || phase !== "downloaded") return false;
    this.pendingInstall = this.installVersion(available.version).finally(() => { this.pendingInstall = null; });
    return this.pendingInstall;
  };

  private async installVersion(version: string): Promise<boolean> {
    this.update({ phase: "installing", error: null });
    try {
      await this.adapter.installUpdate(version);
      return true;
    } catch (failure) {
      this.update({ phase: "downloaded", error: nativeMessage(failure) });
      return false;
    }
  }

  dispose() {
    this.disposed = true;
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.unlistenProgress?.();
    this.unlistenProgress = null;
    this.listeners.clear();
  }
}
