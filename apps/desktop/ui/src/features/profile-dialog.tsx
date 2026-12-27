import { Check, ChevronDown, Settings } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { HttpError, readProfile } from "../api/client";
import type { ChatConnection } from "../api/realtime";
import { Button } from "../components/ui/button";
import type { AccountProfile, ActivityMode, Role, ServerProfile } from "../generated/protocol";
import { activityLabels, selectableActivityModes } from "./activity-status";
import type { ActivityStatus } from "./activity-status";
import { cacheGeneration } from "./local-cache";
import { ServerAvatar } from "./server-avatar";
import { useSession } from "./session";

export const roleNames: Record<Role, string> = { founder: "Основатель", admin: "Админ", member: "Участник" };
export type OpenProfile = (id: string, anchor: HTMLButtonElement) => void;

export function ProfileDialog({
  id, anchor, activity, ownActivityMode, onSelectActivityMode, profile, token, connection, cachedProfiles, close, settings,
}: {
  id: string;
  anchor: HTMLButtonElement;
  activity?: ActivityStatus;
  ownActivityMode?: ActivityMode;
  onSelectActivityMode?: (mode: ActivityMode) => void;
  profile: ServerProfile;
  token: string;
  connection: ChatConnection;
  cachedProfiles: Map<string, AccountProfile>;
  close: () => void;
  settings?: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const statusTrigger = useRef<HTMLButtonElement>(null);
  const [user, setUser] = useState<AccountProfile | null | undefined>(() => cachedProfiles.get(id));
  const [statusMenuOpen, setStatusMenuOpen] = useState(false);
  const statusMenuOpenRef = useRef(false);
  const expireSession = useSession((state) => state.expireSession);
  const effectiveActivity: ActivityStatus = activity ?? "offline";

  useEffect(() => {
    statusMenuOpenRef.current = statusMenuOpen;
  }, [statusMenuOpen]);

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
      if (statusMenuOpenRef.current) {
        setStatusMenuOpen(false);
        statusTrigger.current?.focus();
        return;
      }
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
    function show(record: AccountProfile, generation: number) {
      setUser(record);
      if (generation !== cacheGeneration()) return;
      cachedProfiles.delete(id);
      cachedProfiles.set(id, record);
      if (cachedProfiles.size > 64) {
        const oldest = cachedProfiles.keys().next();
        if (!oldest.done) cachedProfiles.delete(oldest.value);
      }
    }
    function refresh() {
      activeRead?.abort();
      const request = new AbortController();
      const generation = cacheGeneration();
      activeRead = request;
      void readProfile(profile, token, id, request.signal).then(
        (record) => { if (!request.signal.aborted) show(record, generation); },
        (failure: unknown) => {
          if (request.signal.aborted) return;
          if (failure instanceof HttpError && failure.status === 401) void expireSession(token);
          if (failure instanceof HttpError && failure.status === 404) {
            cachedProfiles.delete(id);
            setUser(null);
          } else {
            setUser((previous) => previous ?? null);
          }
        },
      );
    }
    const unsubscribe = connection.subscribe((update) => {
      if (update.type === "ready") {
        refresh();
      } else if (update.type === "member.updated" && update.member.id === id) {
        if (update.profile) {
          activeRead?.abort();
          show(update.profile, cacheGeneration());
        } else {
          refresh();
        }
      } else if (update.type === "member.deleted" && update.user_id === id) {
        activeRead?.abort();
        cachedProfiles.delete(id);
        setUser(null);
      }
    });
    refresh();
    return () => {
      unsubscribe();
      activeRead?.abort();
    };
  }, [cachedProfiles, connection, expireSession, id, profile, token]);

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
            {onSelectActivityMode && (
              <div className="profile-activity-section">
                <button
                  ref={statusTrigger}
                  type="button"
                  className="profile-activity-trigger"
                  aria-label="Статус активности"
                  aria-haspopup="menu"
                  aria-expanded={statusMenuOpen}
                  disabled={!ownActivityMode}
                  onClick={() => setStatusMenuOpen((open) => !open)}
                >
                  <span className="activity-dot" data-activity={effectiveActivity} aria-hidden="true" />
                  <span className="profile-activity-label">{activityLabels[effectiveActivity]}</span>
                  <ChevronDown size={14} className="profile-activity-chevron" aria-hidden="true" />
                </button>
                {statusMenuOpen && ownActivityMode && (
                  <div className="profile-activity-menu" role="menu" aria-label="Выбор статуса активности">
                    {selectableActivityModes.map((mode) => {
                      const selected = ownActivityMode === mode;
                      return (
                        <button
                          key={mode}
                          type="button"
                          className="profile-activity-option"
                          role="menuitemradio"
                          aria-checked={selected}
                          onClick={() => {
                            onSelectActivityMode(mode);
                            setStatusMenuOpen(false);
                          }}
                        >
                          <span className="activity-dot" data-activity={mode} aria-hidden="true" />
                          <span>{activityLabels[mode]}</span>
                          {selected && <Check size={14} className="profile-activity-check" aria-hidden="true" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </>
        ) : user === undefined
          ? <p role="status">Загружаем профиль…</p>
          : <p className="error" role="alert">Не удалось открыть профиль.</p>}
      </div>
    </div>
  );
}
