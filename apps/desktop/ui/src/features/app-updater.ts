import type { UpdateCheckResult, UpdateInfo, UpdateProgress } from "../generated/protocol";
import {
  appVersion, checkUpdate, installUpdate, nativeMessage, onUpdateProgress,
} from "../native/desktop";

export type AppUpdatePhase =
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "installing"
  | "error";

export interface AppUpdateState {
  currentVersion: string | null;
  phase: AppUpdatePhase;
  available: UpdateInfo | null;
  progress: UpdateProgress | null;
  error: string | null;
}

export interface AppUpdaterAdapter {
  appVersion: () => Promise<string>;
  checkUpdate: () => Promise<UpdateCheckResult>;
  installUpdate: () => Promise<void>;
  onUpdateProgress: (listener: (progress: UpdateProgress) => void) => Promise<() => void>;
}

const DEFAULT_POLL_INTERVAL_MS = 4 * 60 * 60 * 1000;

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
    available: null,
    progress: null,
    error: null,
  };
  private started = false;
  private disposed = false;
  private unlistenProgress: (() => void) | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    webview: "main" | "setup" = "main",
    adapter?: AppUpdaterAdapter,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  ) {
    this.adapter = adapter ?? {
      appVersion,
      checkUpdate,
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

  start() {
    if (this.started || this.disposed) return;
    this.started = true;

    void this.adapter.appVersion().then(
      (version) => this.update({ currentVersion: version }),
      () => undefined,
    );

    void this.adapter.onUpdateProgress((progress) => {
      if (this.disposed) return;
      this.update({
        phase: progress.stage === "installing" ? "installing" : "downloading",
        progress,
      });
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

    const previousAvailable = this.state.available;
    if (!silent) {
      this.update({ phase: "checking", error: null });
    }

    try {
      const result = await this.adapter.checkUpdate();
      if (this.disposed) return null;
      this.update({
        currentVersion: result.current_version,
        available: result.available,
        phase: result.available ? "available" : "up-to-date",
        progress: null,
        error: null,
      });
      return result.available;
    } catch (failure) {
      if (this.disposed) return null;
      if (silent) {
        this.update({
          phase: previousAvailable ? "available" : this.state.phase === "up-to-date" ? "up-to-date" : "idle",
        });
      } else {
        this.update({
          phase: "error",
          error: nativeMessage(failure),
        });
      }
      return previousAvailable;
    }
  };

  install = async (): Promise<boolean> => {
    if (this.disposed) return false;
    if (this.state.phase === "downloading" || this.state.phase === "installing") {
      return false;
    }
    this.update({
      phase: "downloading",
      progress: {
        stage: "downloading",
        downloaded_bytes: 0,
        total_bytes: null,
        percent: 0,
      },
      error: null,
    });
    try {
      await this.adapter.installUpdate();
      return true;
    } catch (failure) {
      if (this.disposed) return false;
      this.update({
        phase: "error",
        progress: null,
        error: nativeMessage(failure),
      });
      return false;
    }
  };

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
