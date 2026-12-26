import { Sparkles, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import markdown from "virtual:changelog";
import { version as packageVersion } from "../../package.json";
import { Button } from "../components/ui/button";
import { normalizeVersion, parseChangelog } from "./changelog";
import { ChangelogContent } from "./changelog-content";
import { createWhatsNewSession } from "./whats-new";

const releases = parseChangelog(markdown);
const session = createWhatsNewSession();

export function WhatsNewDialog({ currentVersion }: { currentVersion: string | null }) {
  const current = normalizeVersion(currentVersion ?? "") ?? packageVersion;
  const pending = useMemo(() => session.pending(current, releases), [current]);
  const [closed, setClosed] = useState(false);
  const panel = useRef<HTMLDialogElement>(null);
  const insidePress = useRef(false);

  useEffect(() => {
    if (!pending.length) session.acknowledge(current);
    else if (panel.current && !panel.current.open) panel.current.showModal();
  }, [current, pending]);

  if (!pending.length || closed) return null;
  const oldest = pending[pending.length - 1].version;
  const close = () => panel.current?.close();

  return (
    <dialog ref={panel} className="dialog-card profile-dialog whats-new-dialog"
      aria-labelledby="whats-new-title" aria-describedby="whats-new-version"
      onClose={() => {
        session.acknowledge(current);
        setClosed(true);
      }}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => event.stopPropagation()}
      onPointerDown={(event) => { insidePress.current = event.target !== event.currentTarget; }}
      onClick={(event) => {
        const startedInside = insidePress.current;
        insidePress.current = false;
        if (!startedInside && event.target === event.currentTarget) close();
      }}>
      <header>
        <div className="dialog-icon"><Sparkles size="1.25rem" aria-hidden="true" /></div>
        <div className="whats-new-title">
          <h1 id="whats-new-title">Что нового</h1>
          <p id="whats-new-version">{oldest !== current && `v${oldest} — `}v{current}</p>
        </div>
        <Button variant="ghost" className="profile-close" aria-label="Закрыть" onClick={close}>
          <X size="1.125rem" aria-hidden="true" />
        </Button>
      </header>
      <div className="whats-new-body" tabIndex={0} role="region" aria-label="Список изменений">
        {pending.map(({ version, date, sections }) => (
          <section key={version}>
            <h2>v{version}{date && <time dateTime={date}>{date}</time>}</h2>
            <ChangelogContent sections={sections} />
          </section>
        ))}
      </div>
      <footer><Button onClick={close}>Понятно</Button></footer>
    </dialog>
  );
}
