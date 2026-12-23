import { ArrowRight, Hash, Settings, ShieldCheck, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import serverMark from "../assets/xeoncraft-mark.svg?no-inline";
import { Button } from "../components/ui/button";
import type { ProbeResult, SetupInfo } from "../generated/protocol";
import { activateServer, cancelSwitch, nativeMessage, probeServer, setupInfo } from "../native/desktop";
import type { AppUpdater } from "./app-updater";
import { SettingsDialog } from "./settings-dialog";
import { UpdateCompactBanner, useTrayUpdateCheck } from "./update-controls";

type ServerChoice = "main" | "test" | "custom";

function initialChoice(info: SetupInfo): ServerChoice {
  if (!info.origin || info.origin === info.main_origin) return "main";
  if (info.origin === info.test_origin) return "test";
  return "custom";
}

function connectionError(updater: AppUpdater, failure: unknown) {
  const message = nativeMessage(failure);
  return failure === "unreachable" || failure === "invalid_response" || failure === "incompatible_version"
    ? updater.recoverConnection(message)
    : message;
}

export function Setup({ updater }: { updater: AppUpdater }) {
  const [settings, setSettings] = useState<SetupInfo>();
  const [url, setUrl] = useState("");
  const [choice, setChoice] = useState<ServerChoice>("main");
  const [verified, setVerified] = useState<ProbeResult>();
  const [error, setError] = useState("");
  const [waiting, setWaiting] = useState(true);
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const openUpdateSettings = useCallback(() => setUpdatesOpen(true), []);
  useTrayUpdateCheck(updater, "setup", openUpdateSettings);

  useEffect(() => {
    void setupInfo().then(async (info) => {
      setSettings(info);
      setUrl(info.origin ?? "");
      setChoice(initialChoice(info));
      if (info.startup_error) setError(await connectionError(updater, info.startup_error));
    }).catch((failure: unknown) => setError(nativeMessage(failure)))
      .finally(() => setWaiting(false));
  }, [updater]);

  const custom = choice === "custom";

  async function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!settings || waiting) return;
    setWaiting(true);
    setError("");
    try {
      if (verified) {
        await activateServer(verified.origin);
      } else {
        const target = choice === "main"
          ? settings.main_origin
          : choice === "test"
            ? settings.test_origin
            : url.trim();
        const result = await probeServer(target);
        if (custom || settings.startup_error === "server_changed") setVerified(result);
        else await activateServer(result.origin);
      }
    } catch (failure) {
      setError(await connectionError(updater, failure));
      setVerified(undefined);
    } finally {
      setWaiting(false);
    }
  }

  async function goBack() {
    setWaiting(true);
    setError("");
    try {
      await cancelSwitch();
    } catch (failure) {
      setError(nativeMessage(failure));
    } finally {
      setWaiting(false);
    }
  }

  function choose(next: ServerChoice) {
    setChoice(next);
    setVerified(undefined);
    setError("");
  }

  return (
    <main className="dialog-page">
      <section className="dialog-card access-card" aria-labelledby="setup-title">
        <header className="access-header">
          <div className="dialog-icon"><Settings size={19} aria-hidden="true" /></div>
          {settings?.can_return && (
            <Button className="access-action" variant="ghost" aria-label="Вернуться ко входу" disabled={waiting}
              onClick={() => { void goBack(); }}>
              <X size={18} aria-hidden="true" />
            </Button>
          )}
          <h1 id="setup-title">Выбор сервера</h1>
          <p>Выберите сервер для подключения клиента</p>
        </header>
        <form onSubmit={check} className="access-body space-y-3">
          <UpdateCompactBanner updater={updater} disabled={waiting} />
          <button type="button" className="server-choice" aria-pressed={choice === "main"}
            disabled={!settings || waiting || (settings.locked && settings.origin !== settings.main_origin)}
            onClick={() => choose("main")}>
            <img src={serverMark} alt="" width={36} height={36} />
            <span><strong>Основной сервер</strong><small>xeoncraft.tech</small></span>
            <span className="server-radio" aria-hidden="true" />
          </button>
          <button type="button" className="server-choice" aria-pressed={choice === "test"}
            disabled={!settings || waiting || (settings.locked && settings.origin !== settings.test_origin)}
            onClick={() => choose("test")}>
            <span className="server-choice-icon"><Hash size={18} aria-hidden="true" /></span>
            <span><strong>Тестовый сервер</strong><small>Подключение через Tailscale</small></span>
            <span className="server-radio" aria-hidden="true" />
          </button>
          {settings && !settings.locked && (
            <button type="button" className="custom-server" aria-expanded={custom} disabled={waiting}
              onClick={() => choose(custom ? "main" : "custom")}>Другой адрес</button>
          )}
          {custom && (
            <label className="field">
              Адрес сервера
              <input
                type="url" required spellCheck={false} autoComplete="url"
                placeholder="https://xeoncraft.tech" value={url}
                disabled={settings?.locked || waiting}
                onChange={(event) => {
                  setUrl(event.target.value);
                  setVerified(undefined);
                  setError("");
                }}
              />
            </label>
          )}
          {verified && (
            <div className="notice text-[#bce2cc]" role="status">
              <ShieldCheck aria-hidden="true" size={18} />
              <span>Сервер подтверждён<br /><strong>{verified.origin}</strong></span>
            </div>
          )}
          {error && <p className="error" role="alert">{error}</p>}
          <Button type="submit" className="w-full" disabled={waiting || !settings || (custom && !url.trim())}>
            {waiting ? "Подключаемся…" : custom && !verified ? "Проверить адрес" : "Продолжить"}
            {!waiting && <ArrowRight size={17} aria-hidden="true" />}
          </Button>
        </form>
      </section>
      {updatesOpen && <SettingsDialog updater={updater} close={() => setUpdatesOpen(false)} />}
    </main>
  );
}
