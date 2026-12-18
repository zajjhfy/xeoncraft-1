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
    let resolveInstall!: () => void;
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
      installUpdate: vi.fn().mockImplementation(() => new Promise<void>((resolve) => {
        resolveInstall = resolve;
      })),
    });

    const updater = new AppUpdater("main", adapter, 0);
    updater.start();
    await vi.waitFor(() => {
      expect(updater.getState().phase).toBe("available");
    });
    expect(updater.getState().available?.version).toBe("0.2.0");

    const installPromise = updater.install();
    expect(updater.getState().phase).toBe("downloading");

    emitProgress({
      stage: "downloading",
      downloaded_bytes: 5_242_880,
      total_bytes: 10_485_760,
      percent: 50,
    });
    expect(updater.getState().progress?.percent).toBe(50);

    emitProgress({
      stage: "installing",
      downloaded_bytes: 10_485_760,
      total_bytes: 10_485_760,
      percent: 100,
    });
    expect(updater.getState().phase).toBe("installing");

    resolveInstall();
    await expect(installPromise).resolves.toBe(true);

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
    expect(updater.getState().phase).toBe("available");

    await expect(updater.install()).resolves.toBe(false);
    expect(updater.getState().phase).toBe("error");
    expect(updater.getState().error).toBe("Не удалось скачать или установить обновление.");
    expect(updater.getState().available?.version).toBe("0.2.0");
    updater.dispose();
  });

  it("formats byte sizes cleanly", () => {
    expect(formatUpdateBytes(512)).toBe("512 Б");
    expect(formatUpdateBytes(2048)).toBe("2 КБ");
    expect(formatUpdateBytes(15 * 1024 * 1024)).toBe("15,0 МБ");
  });
});
