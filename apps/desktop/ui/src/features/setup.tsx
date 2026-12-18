import { ArrowRight, Hash, Settings, ShieldCheck, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import serverMark from "../assets/xeoncraft-mark.svg?no-inline";
import { Button } from "../components/ui/button";
import type { ProbeResult, SetupInfo } from "../generated/protocol";
import { activateServer, cancelSwitch, nativeMessage, probeServer, setupInfo } from "../native/desktop";
import { AppUpdater } from "./app-updater";
import { UpdateCompactBanner } from "./update-controls";

export function Setup() {
  const [settings, setSettings] = useState<SetupInfo>();
  const [url, setUrl] = useState("");
  const [custom, setCustom] = useState(false);
  const [verified, setVerified] = useState<ProbeResult>();
  const [error, setError] = useState("");
  const [waiting, setWaiting] = useState(false);
  const [updater] = useState(() => new AppUpdater("setup"));

  useEffect(() => {
    updater.start();
    return () => updater.dispose();
  }, [updater]);

  useEffect(() => {
    void setupInfo().then((info) => {
      setSettings(info);
      setUrl(info.origin ?? "");
      setCustom(!!info.origin && info.origin !== info.test_origin);
      if (info.startup_error) setError(nativeMessage(info.startup_error));
    }).catch((failure: unknown) => setError(nativeMessage(failure)));
  }, []);

  async function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!settings || waiting) return;
    setWaiting(true);
    setError("");
    try {
      if (verified) {
        await activateServer(verified.origin);
      } else {
        const result = await probeServer(custom ? url.trim() : settings.test_origin);
        if (custom || settings.startup_error === "server_changed") setVerified(result);
        else await activateServer(result.origin);
      }
    } catch (failure) {
      setError(nativeMessage(failure));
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

  function choose(test: boolean) {
    setCustom(!test);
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
          <div className="server-choice" aria-disabled="true">
            <img src={serverMark} alt="" width={36} height={36} />
            <div><strong>Основной сервер</strong><small>Пока недоступен</small></div>
            <span className="server-radio" aria-hidden="true" />
          </div>
          <button type="button" className="server-choice" aria-pressed={!custom}
            disabled={!settings || waiting || (settings.locked && custom)} onClick={() => choose(true)}>
            <span className="server-choice-icon"><Hash size={18} aria-hidden="true" /></span>
            <span><strong>Тестовый сервер</strong><small>Подключение через Tailscale</small></span>
            <span className="server-radio" aria-hidden="true" />
          </button>
          {settings && !settings.locked && (
            <button type="button" className="custom-server" aria-expanded={custom} disabled={waiting}
              onClick={() => choose(custom)}>Другой адрес</button>
          )}
          {custom && (
            <label className="field">
              Адрес сервера
              <input
                type="url" required spellCheck={false} autoComplete="url"
                placeholder="https://host.example.ts.net" value={url}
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
    </main>
  );
}
