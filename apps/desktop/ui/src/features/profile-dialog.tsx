import { Settings } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { HttpError, readProfile } from "../api/client";
import type { ChatConnection } from "../api/realtime";
import { Button } from "../components/ui/button";
import type { AccountProfile, Role, ServerProfile } from "../generated/protocol";
import type { ActivityStatus } from "./activity-status";
import { ServerAvatar } from "./server-avatar";
import { useSession } from "./session";

export const roleNames: Record<Role, string> = { admin: "Админ", member: "Участник" };
export type OpenProfile = (id: string, anchor: HTMLButtonElement) => void;

export function ProfileDialog({ id, anchor, activity, profile, token, connection, close, settings }: {
  id: string;
  anchor: HTMLButtonElement;
  activity?: ActivityStatus;
  profile: ServerProfile;
  token: string;
  connection: ChatConnection;
  close: () => void;
  settings?: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [user, setUser] = useState<AccountProfile | null>();
  const expireSession = useSession((state) => state.expireSession);

  useLayoutEffect(() => {
    const element = panel.current;
    if (!element) return;
    function position() {
      if (!element || !anchor.isConnected) return;
      const bounds = anchor.getBoundingClientRect();
      const { offsetWidth: width, offsetHeight: height } = element;
      const left = bounds.right + width + 8 <= window.innerWidth ? bounds.right + 8 : bounds.left - width - 8;
      element.style.left = Math.max(8, Math.min(left, window.innerWidth - width - 8)) + "px";
      element.style.top = Math.max(8, Math.min(bounds.top, window.innerHeight - height - 8)) + "px";
    }
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !element?.contains(event.target) && !anchor.contains(event.target)) close();
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing) return;
      event.stopPropagation();
      anchor.focus();
      close();
    }
    position();
    element.focus();
    const observer = new ResizeObserver(position);
    observer.observe(element);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape, true);
    };
  }, [anchor, close]);

  useEffect(() => {
    let activeRead: AbortController | undefined;
    function refresh() {
      activeRead?.abort();
      const request = new AbortController();
      activeRead = request;
      void readProfile(profile, token, id, request.signal).then(
        (record) => { if (!request.signal.aborted) setUser(record); },
        (failure: unknown) => {
          if (request.signal.aborted) return;
          if (failure instanceof HttpError && failure.status === 401) void expireSession(token);
          setUser((previous) => previous ?? null);
        },
      );
    }
    const unsubscribe = connection.subscribe((update) => {
      if (update.type === "ready") {
        refresh();
      } else if (update.type === "member.updated" && update.member.id === id) {
        if (update.profile) {
          activeRead?.abort();
          setUser(update.profile);
        } else {
          refresh();
        }
      }
    });
    refresh();
    return () => {
      unsubscribe();
      activeRead?.abort();
    };
  }, [connection, expireSession, id, profile, token]);

  return (
    <div ref={panel} className="profile-popover" role="dialog" aria-label="Профиль участника" tabIndex={-1}>
      <div className="profile-banner">
        {settings && (
          <Button variant="ghost" className="profile-gear" aria-label="Настройки профиля" onClick={settings}>
            <Settings size={17} aria-hidden="true" />
          </Button>
        )}
      </div>
      <div className="profile-card-details">
        {user ? (
          <>
            <ServerAvatar user={user} activity={activity} />
            <h2>{user.display_name}</h2>
            <p className="profile-role">@{user.nickname} · {roleNames[user.role]}</p>
            {user.status && <p className="profile-status">{user.status}</p>}
            {user.bio && <p className="profile-bio">{user.bio}</p>}
          </>
        ) : user === undefined
          ? <p role="status">Загружаем профиль…</p>
          : <p className="error" role="alert">Не удалось открыть профиль.</p>}
      </div>
    </div>
  );
}