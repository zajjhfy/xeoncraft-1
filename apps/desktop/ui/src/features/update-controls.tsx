import { ArrowDownToLine, CheckCircle2, Loader2, RefreshCw } from "lucide-react";
import { useSyncExternalStore } from "react";
import { Button } from "../components/ui/button";
import { showToast } from "../components/ui/toast";
import { formatUpdateBytes } from "./app-updater";
import type { AppUpdater } from "./app-updater";

export function UpdateToolbarButton({
  updater,
  disabled,
}: {
  updater: AppUpdater;
  disabled?: boolean;
}) {
  const state = useSyncExternalStore(updater.subscribe, updater.getState);
  const busy = state.phase === "downloading" || state.phase === "installing";
  if (!state.available && !busy) return null;

  const version = state.available?.version;
  const percent = state.progress?.percent;
  const label = state.phase === "installing"
    ? "Устанавливаем…"
    : state.phase === "downloading"
      ? percent !== null && percent !== undefined ? `Загрузка ${percent}%` : "Загружаем…"
      : "Обновить";
  const tooltip = busy
    ? label
    : version
      ? `Доступна версия v${version} — нажмите, чтобы обновить`
      : "Обновить клиент";

  async function runInstall() {
    const ok = await updater.install();
    if (!ok) {
      const message = updater.getState().error ?? "Не удалось установить обновление.";
      showToast(message, { variant: "error" });
    }
  }

  return (
    <button
      type="button"
      className="update-toolbar-button"
      data-busy={busy ? "true" : undefined}
      aria-label={tooltip}
      title={tooltip}
      disabled={disabled || busy}
      onClick={() => { void runInstall(); }}
    >
      {busy
        ? <Loader2 size={15} className="server-spinner" aria-hidden="true" />
        : <ArrowDownToLine size={15} aria-hidden="true" />}
      <span>{label}</span>
    </button>
  );
}

export function UpdateCompactBanner({
  updater,
  disabled,
}: {
  updater: AppUpdater;
  disabled?: boolean;
}) {
  const state = useSyncExternalStore(updater.subscribe, updater.getState);
  const busy = state.phase === "downloading" || state.phase === "installing";
  if (!state.available && !busy) return null;

  const version = state.available?.version;
  const percent = state.progress?.percent;

  return (
    <div className="update-banner" role="status">
      <div className="update-banner-copy">
        <strong>{version ? `Доступна версия v${version}` : "Доступно обновление"}</strong>
        <span>
          {state.phase === "installing"
            ? "Устанавливаем обновление и перезапускаем клиент…"
            : state.phase === "downloading"
              ? percent !== null && percent !== undefined
                ? `Загрузка обновления: ${percent}%`
                : "Загружаем обновление…"
              : "Установите актуальную версию клиента"}
        </span>
      </div>
      <Button
        className="update-banner-action"
        disabled={disabled || busy}
        onClick={() => { void updater.install(); }}
      >
        {busy
          ? <Loader2 size={15} className="server-spinner" aria-hidden="true" />
          : <ArrowDownToLine size={15} aria-hidden="true" />}
        {busy ? "Обновляем…" : "Обновить"}
      </Button>
    </div>
  );
}

export function UpdateControls({ updater }: { updater: AppUpdater }) {
  const state = useSyncExternalStore(updater.subscribe, updater.getState);
  const busy = state.phase === "checking" || state.phase === "downloading" || state.phase === "installing";
  const installing = state.phase === "downloading" || state.phase === "installing";
  const percent = state.progress?.percent;

  const statusText = state.phase === "checking"
    ? "Проверяем наличие обновлений…"
    : state.phase === "installing"
      ? "Устанавливаем обновление…"
      : state.phase === "downloading"
        ? percent !== null && percent !== undefined
          ? `Загрузка обновления · ${percent}%`
          : "Загружаем обновление…"
        : state.available
          ? `Доступна новая версия v${state.available.version}`
          : state.phase === "up-to-date"
            ? "Установлена актуальная версия"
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
            <p className="update-notes-body">{state.available.notes}</p>
          </div>
        )}

        <div className="update-card-actions">
          {state.available && (
            <Button disabled={busy} onClick={() => { void updater.install(); }}>
              {installing
                ? <Loader2 size={15} className="server-spinner" aria-hidden="true" />
                : <ArrowDownToLine size={15} aria-hidden="true" />}
              {installing ? "Обновляем…" : `Обновить до v${state.available.version}`}
            </Button>
          )}
          <Button variant="ghost" disabled={busy} onClick={() => { void updater.check(); }}>
            <RefreshCw size={15} className={state.phase === "checking" ? "server-spinner" : undefined} aria-hidden="true" />
            {state.phase === "checking" ? "Проверяем…" : "Проверить обновления"}
          </Button>
        </div>
      </div>

      {state.error && <p className="error" role="alert">{state.error}</p>}
    </div>
  );
}
