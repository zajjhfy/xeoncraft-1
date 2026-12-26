import { ArrowDownToLine, CheckCircle2, Loader2, RefreshCw, X } from "lucide-react";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { Button } from "../components/ui/button";
import { showToast } from "../components/ui/toast";
import { onCheckUpdates } from "../native/desktop";
import { formatUpdateBytes } from "./app-updater";
import type { AppUpdater } from "./app-updater";
import { parseReleaseNotesBody } from "./changelog";
import { ChangelogContent } from "./changelog-content";

function status(updater: AppUpdater) {
  const { phase, progress } = updater.getState();
  switch (phase) {
    case "downloaded": return "Готово к установке";
    case "downloading": return progress?.percent == null ? "Загрузка…" : `Загрузка · ${progress.percent}%`;
    case "installing": return "Установка…";
    case "error": return "Ошибка обновления";
    case "checking": return "Проверка…";
    default: return "Доступно обновление";
  }
}

export function useTrayUpdateCheck(updater: AppUpdater, webview: "main" | "setup", openSettings: () => void) {
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    void onCheckUpdates(() => {
      if (!active) return;
      updater.closeMenu();
      openSettings();
      void updater.check();
    }, webview).then((remove) => {
      if (active) unlisten = remove;
      else remove();
    }).catch(() => undefined);
    return () => {
      active = false;
      unlisten?.();
    };
  }, [updater, webview, openSettings]);
}

export function UpdateCenter({ updater }: { updater: AppUpdater }) {
  const { available, menuOpen } = useSyncExternalStore(updater.subscribe, updater.getState);
  const dialog = useRef<HTMLDialogElement>(null);
  const notified = useRef<string | null>(null);
  const version = available?.version;

  useEffect(() => {
    updater.start();
    return () => updater.dispose();
  }, [updater]);

  useEffect(() => {
    if (!version || notified.current === version) return;
    notified.current = version;
    try {
      if (localStorage.getItem("lastNotifiedVersion") === version) return;
      localStorage.setItem("lastNotifiedVersion", version);
    } catch { /* The in-memory guard still applies. */ }
    showToast(`Доступно обновление v${version} · Открыть`, {
      variant: "info", durationMs: 10000, onClick: updater.openMenu,
    });
  }, [version, updater]);

  useEffect(() => {
    if (menuOpen) dialog.current?.showModal();
  }, [menuOpen]);

  return menuOpen && (
    <dialog ref={dialog} className="dialog-card profile-dialog" onClose={updater.closeMenu}
      aria-labelledby="update-title" onKeyDown={(event) => event.stopPropagation()}>
      <header>
        <h1 id="update-title">Обновления {version && `· v${version}`}</h1>
        <Button variant="ghost" className="profile-close" aria-label="Закрыть" onClick={updater.closeMenu}><X size={18} /></Button>
      </header>
      <UpdateControls updater={updater} />
    </dialog>
  );
}

type UpdateProps = { updater: AppUpdater; disabled?: boolean };

export function UpdateToolbarButton({ updater, disabled }: UpdateProps) {
  const { available, phase } = useSyncExternalStore(updater.subscribe, updater.getState);
  if (!available) return null;
  const tooltip = `v${available.version} · ${status(updater)}`;
  return (
    <button type="button" className="update-toolbar-button" title={tooltip} aria-label={tooltip}
      disabled={disabled} onClick={updater.openMenu}>
      {phase === "downloading" ? <Loader2 className="server-spinner" size={18} /> : <ArrowDownToLine size={18} />}
    </button>
  );
}

export function UpdateCompactBanner({ updater, disabled }: UpdateProps) {
  const { available } = useSyncExternalStore(updater.subscribe, updater.getState);
  if (!available) return null;
  return (
    <div className="update-banner" role="status">
      <div className="update-banner-copy">
        <strong>Доступна версия v{available.version}</strong>
        <span>{status(updater)}</span>
      </div>
      <Button className="update-banner-action" disabled={disabled} onClick={updater.openMenu}>Открыть</Button>
    </div>
  );
}

export function UpdateControls({ updater }: { updater: AppUpdater }) {
  const state = useSyncExternalStore(updater.subscribe, updater.getState);
  const busy = state.phase === "checking" || state.phase === "downloading" || state.phase === "installing";
  const installing = state.phase === "downloading" || state.phase === "installing";
  const percent = state.progress?.percent;

  const statusText = state.available ? `v${state.available.version} · ${status(updater)}`
    : state.phase === "checking" ? "Проверяем наличие обновлений…"
    : state.phase === "up-to-date" ? "Установлена актуальная версия"
    : "Автоматическая проверка обновлений включена";

  return (
    <div className="settings-updates">
      <div className="update-card" data-available={state.available ? "true" : undefined}>
        <div className="update-card-header">
          <div className="update-card-icon" aria-hidden="true">
            {installing || state.phase === "checking"
              ? <Loader2 size={18} className="server-spinner" />
              : state.available
                ? <ArrowDownToLine size={18} />
                : <CheckCircle2 size={18} />}
          </div>
          <div className="update-card-info">
            <strong>
              xeoncraft {state.currentVersion ? `v${state.currentVersion}` : ""}
            </strong>
            <span>{statusText}</span>
          </div>
        </div>

        {installing && (
          <div className="update-progress" aria-live="polite">
            <div className="update-progress-track">
              <div
                className="update-progress-fill"
                data-indeterminate={percent === null || percent === undefined ? "true" : undefined}
                style={percent !== null && percent !== undefined ? { width: `${percent}%` } : undefined}
              />
            </div>
            {state.progress && (
              <div className="update-progress-meta">
                <span>
                  {state.phase === "installing"
                    ? "Подготовка установщика…"
                    : formatUpdateBytes(state.progress.downloaded_bytes)}
                  {state.phase === "downloading" && state.progress.total_bytes
                    ? ` / ${formatUpdateBytes(state.progress.total_bytes)}`
                    : ""}
                </span>
                {percent !== null && percent !== undefined && <span>{percent}%</span>}
              </div>
            )}
          </div>
        )}

        {state.available?.notes && !installing && (
          <div className="update-notes">
            <p className="update-notes-label">Что нового</p>
            <ChangelogContent sections={parseReleaseNotesBody(state.available.notes)} />
          </div>
        )}

        <div className="update-card-actions">
          {state.available && state.phase === "downloaded" && (
            <Button disabled={busy} onClick={() => { void updater.install(); }}>
              {installing
                ? <Loader2 size={15} className="server-spinner" aria-hidden="true" />
                : <ArrowDownToLine size={15} aria-hidden="true" />}
              Установить и перезапустить
            </Button>
          )}
          <Button variant="ghost" disabled={busy} onClick={() => { void updater.check(); }}>
            <RefreshCw size={15} className={state.phase === "checking" ? "server-spinner" : undefined} aria-hidden="true" />
            {state.phase === "checking" ? "Проверяем…" : state.phase === "error" ? "Повторить" : "Проверить обновления"}
          </Button>
        </div>
      </div>

      {state.error && <p className="error" role="alert">{state.error}</p>}
    </div>
  );
}
