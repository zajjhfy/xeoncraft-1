import { ArrowRight, Server, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { Button } from "../components/ui/button";
import type { ProbeResult, SetupInfo } from "../generated/protocol";
import { activateServer, nativeMessage, probeServer, setupInfo } from "../native/desktop";

export function Setup() {
  const [settings, setSettings] = useState<SetupInfo>();
  const [url, setUrl] = useState("");
  const [verified, setVerified] = useState<ProbeResult>();
  const [error, setError] = useState("");
  const [waiting, setWaiting] = useState(false);

  useEffect(() => {
    void setupInfo().then((info) => {
      setSettings(info);
      setUrl(info.origin ?? "");
      if (info.startup_error) setError(nativeMessage(info.startup_error));
    }).catch((failure: unknown) => setError(nativeMessage(failure)));
  }, []);

  async function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setWaiting(true);
    setError("");
    try {
      if (verified) {
        await activateServer(verified.origin);
      } else {
        setVerified(await probeServer(url.trim()));
      }
    } catch (failure) {
      setError(nativeMessage(failure));
      setVerified(undefined);
    } finally {
      setWaiting(false);
    }
  }

  return (
    <main className="dialog-page">
      <section className="dialog-card" aria-labelledby="setup-title">
        <div className="dialog-icon"><Server size={23} aria-hidden="true" /></div>
        <h1 id="setup-title">Подключение к серверу</h1>
        <p>Введите HTTPS-адрес, который выдал администратор.</p>
        <form onSubmit={check} className="mt-7 space-y-4">
          <label className="field">
            Адрес сервера
            <input
              type="url" required spellCheck={false} autoComplete="url"
              placeholder="https://host.example.ts.net" value={url}
              disabled={!settings || settings.locked || waiting}
              onChange={(event) => {
                setUrl(event.target.value);
                setVerified(undefined);
                setError("");
              }}
            />
          </label>
          {verified && (
            <div className="notice text-[#bce2cc]" role="status">
              <ShieldCheck aria-hidden="true" size={18} />
              <span>Сервер подтверждён<br /><strong>{verified.origin}</strong></span>
            </div>
          )}
          {error && <p className="error" role="alert">{error}</p>}
          <Button type="submit" className="w-full" disabled={waiting || !settings || !url.trim()}>
            {waiting ? "Подключаемся…" : verified ? "Продолжить" : "Проверить адрес"}
            {!waiting && <ArrowRight size={17} aria-hidden="true" />}
          </Button>
        </form>
      </section>
    </main>
  );
}
