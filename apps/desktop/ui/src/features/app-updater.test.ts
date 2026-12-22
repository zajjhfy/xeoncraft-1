import { describe, expect, it, vi } from "vitest";
import type { UpdateProgress } from "../generated/protocol";
import { AppUpdater, formatUpdateBytes } from "./app-updater";
import type { AppUpdaterAdapter } from "./app-updater";

function makeAdapter(overrides: Partial<AppUpdaterAdapter> = {}) {
  let progressListener: ((progress: UpdateProgress) => void) | null = null;
  const unlisten = vi.fn();
  const adapter: AppUpdaterAdapter = {
    appVersion: vi.fn().mockResolvedValue("0.1.0"),
    checkUpdate: vi.fn().mockResolvedValue({ current_version: "0.1.0", available: null }),
    downloadUpdate: vi.fn().mockResolvedValue(undefined),
    installUpdate: vi.fn().mockResolvedValue(undefined),
    onUpdateProgress: vi.fn().mockImplementation((listener: (progress: UpdateProgress) => void) => {
      progressListener = listener;
      return Promise.resolve(unlisten);
    }),
    ...overrides,
  };
  return {
    adapter,
    unlisten,
    emitProgress: (progress: UpdateProgress) => progressListener?.(progress),
  };
}

describe("AppUpdater", () => {
  it("silently ignores startup check failure without showing an error", async () => {
    const { adapter } = makeAdapter({
      checkUpdate: vi.fn().mockRejectedValue("update_check_failed"),
    });
    const updater = new AppUpdater("main", adapter, 0);
    updater.start();
    await vi.waitFor(() => {
      expect(updater.getState().currentVersion).toBe("0.1.0");
    });
    expect(updater.getState().phase).toBe("idle");
    expect(updater.getState().error).toBeNull();
    updater.dispose();
  });

  it("reports available update on startup and tracks download and install progress", async () => {
    let resolveDownload!: () => void;
    const { adapter, emitProgress, unlisten } = makeAdapter({
      checkUpdate: vi.fn().mockResolvedValue({
        current_version: "0.1.0",
        available: {
          current_version: "0.1.0",
          version: "0.2.0",
          notes: "Новый дизайн уведомлений",
          published_at: "2026-12-18T17:00:00Z",
        },
      }),
      downloadUpdate: vi.fn().mockImplementation(() => new Promise<void>((resolve) => {
        resolveDownload = resolve;
      })),
    });

    const updater = new AppUpdater("main", adapter, 0);
    updater.start();
    await vi.waitFor(() => {
      expect(updater.getState().phase).toBe("downloading");
    });
    expect(updater.getState().available?.version).toBe("0.2.0");

    await expect(updater.install()).resolves.toBe(false);
    expect(updater.getState().phase).toBe("downloading");

    emitProgress({
      stage: "downloading",
      downloaded_bytes: 5_242_880,
      total_bytes: 10_485_760,
      percent: 50,
    });
    expect(updater.getState().progress?.percent).toBe(50);

    resolveDownload();
    await vi.waitFor(() => expect(updater.getState().phase).toBe("downloaded"));
    await updater.check();
    expect(adapter.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(adapter.installUpdate).not.toHaveBeenCalled();
    await expect(updater.install()).resolves.toBe(true);
    expect(adapter.installUpdate).toHaveBeenCalledWith("0.2.0");

    updater.dispose();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("shows localized error on manual check failure and install failure", async () => {
    const checkUpdate = vi.fn()
      .mockRejectedValueOnce("update_check_failed")
      .mockResolvedValueOnce({
        current_version: "0.1.0",
        available: {
          current_version: "0.1.0",
          version: "0.2.0",
          notes: null,
          published_at: null,
        },
      });
    const installUpdate = vi.fn().mockRejectedValue("update_install_failed");
    const { adapter } = makeAdapter({ checkUpdate, installUpdate });
    const updater = new AppUpdater("main", adapter, 0);

    await updater.check();
    expect(updater.getState().phase).toBe("error");
    expect(updater.getState().error).toBe("Не удалось проверить наличие обновлений.");

    await updater.check();
    expect(updater.getState().phase).toBe("downloaded");

    await expect(updater.install()).resolves.toBe(false);
    expect(updater.getState().phase).toBe("downloaded");
    expect(updater.getState().error).toBe("Не удалось скачать или установить обновление.");
    expect(updater.getState().available?.version).toBe("0.2.0");
    updater.dispose();
  });

  it("polls every two minutes without overlapping silent requests or leaking timers", async () => {
    vi.useFakeTimers();
    const checkUpdate = vi.fn().mockReturnValueOnce(new Promise(() => {}));
    const { adapter } = makeAdapter({ checkUpdate });
    const updater = new AppUpdater("main", adapter);
    try {
      updater.start();
      updater.start();
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(240000);
      await updater.check();
      expect(checkUpdate).toHaveBeenCalledTimes(1);
      updater.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("retries a failed download at 120 seconds and reuses the native cache", async () => {
    vi.useFakeTimers();
    const result = { current_version: "1", available: { version: "2" }, downloaded: false };
    const { adapter } = makeAdapter({
      checkUpdate: vi.fn().mockResolvedValueOnce(result).mockResolvedValue({ ...result, downloaded: true }),
      downloadUpdate: vi.fn().mockRejectedValue("offline"),
    });
    const updater = new AppUpdater("main", adapter);
    try {
      updater.start();
      await vi.advanceTimersByTimeAsync(119999);
      expect(updater.getState().phase).toBe("error");
      await vi.advanceTimersByTimeAsync(1);
      expect(updater.getState().phase).toBe("downloaded");
      expect(adapter.downloadUpdate).toHaveBeenCalledTimes(1);
      updater.openMenu();
      expect(updater.getState().menuOpen).toBe(true);
    } finally { updater.dispose(); vi.useRealTimers(); }
  });

  it("waits for the background download and installs once when opening the server fails", async () => {
    let finishDownload!: () => void;
    const { adapter } = makeAdapter({
      checkUpdate: vi.fn().mockResolvedValue({
        current_version: "0.1.0", available: { version: "0.2.0" }, downloaded: false,
      }),
      downloadUpdate: vi.fn().mockReturnValue(new Promise<void>((resolve) => {
        finishDownload = resolve;
      })),
    });
    const updater = new AppUpdater("main", adapter, 0);
    updater.start();
    await vi.waitFor(() => expect(updater.getState().phase).toBe("downloading"));

    const first = updater.recoverConnection("Сервер недоступен.");
    const second = updater.recoverConnection("Не удалось войти.");
    expect(adapter.installUpdate).not.toHaveBeenCalled();
    finishDownload();

    await expect(Promise.all([first, second])).resolves.toEqual(["", ""]);
    expect(adapter.checkUpdate).toHaveBeenCalledTimes(1);
    expect(adapter.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(adapter.installUpdate).toHaveBeenCalledExactlyOnceWith("0.2.0");
    updater.dispose();
  });

  it("keeps the connection error when the client is up to date", async () => {
    const { adapter } = makeAdapter();
    const updater = new AppUpdater("main", adapter, 0);
    await expect(updater.recoverConnection("Сервер недоступен."))
      .resolves.toBe("Сервер недоступен. Обновлений для клиента нет.");
    expect(adapter.installUpdate).not.toHaveBeenCalled();
  });

  it("reports a failed background check when a connection failure is waiting for it", async () => {
    const { adapter } = makeAdapter({
      checkUpdate: vi.fn().mockRejectedValue("update_check_failed"),
    });
    const updater = new AppUpdater("main", adapter, 0);
    updater.start();
    await expect(updater.recoverConnection("Сервер недоступен."))
      .resolves.toBe("Сервер недоступен. Не удалось проверить наличие обновлений.");
    expect(adapter.installUpdate).not.toHaveBeenCalled();
    updater.dispose();
  });

  it("keeps the connection error alongside an automatic installation failure", async () => {
    const { adapter } = makeAdapter({
      checkUpdate: vi.fn().mockResolvedValue({
        current_version: "0.1.0", available: { version: "0.2.0" }, downloaded: true,
      }),
      installUpdate: vi.fn().mockRejectedValue("update_install_failed"),
    });
    const updater = new AppUpdater("main", adapter, 0);
    await expect(updater.recoverConnection("Сервер недоступен."))
      .resolves.toBe("Сервер недоступен. Не удалось скачать или установить обновление.");
    expect(adapter.downloadUpdate).not.toHaveBeenCalled();
    expect(adapter.installUpdate).toHaveBeenCalledExactlyOnceWith("0.2.0");
  });

  it("formats byte sizes cleanly", () => {
    expect(formatUpdateBytes(512)).toBe("512 Б");
    expect(formatUpdateBytes(2048)).toBe("2 КБ");
    expect(formatUpdateBytes(15 * 1024 * 1024)).toBe("15,0 МБ");
  });
});
