import { ArrowUpRight, CornerDownRight, Pin, PinOff, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { Button } from "../components/ui/button";
import type { AccountProfile, MemberSummary, Message, ServerProfile } from "../generated/protocol";
import { canUnpinMessage } from "./chat-model";
import { MentionText } from "./mention-text";
import { ChatImages } from "./message-images";
import { ServerAvatar } from "./server-avatar";
import type { OpenProfile } from "./profile-dialog";

const time = new Intl.DateTimeFormat("ru", { hour: "2-digit", minute: "2-digit" });
const date = new Intl.DateTimeFormat("ru", { dateStyle: "medium" });

function resolveUser(
  user: Message["author"],
  members?: ReadonlyMap<string, MemberSummary>,
  self?: AccountProfile,
) {
  return members?.get(user.id) ?? (self?.id === user.id ? self : user);
}

export function PinnedMessagesPopover({
  id,
  pins,
  profile,
  token,
  loading,
  error,
  disabled,
  unpinningIds,
  canJump,
  members,
  mentionsByNickname,
  self,
  onJump,
  onUnpin,
  openProfile,
  close,
}: {
  id: string;
  pins: readonly Message[];
  profile: ServerProfile;
  token: string;
  loading: boolean;
  error: string;
  disabled: boolean;
  unpinningIds: ReadonlySet<string>;
  canJump: boolean;
  members?: ReadonlyMap<string, MemberSummary>;
  mentionsByNickname: ReadonlyMap<string, MemberSummary>;
  self?: AccountProfile;
  onJump: (messageId: string) => void;
  onUnpin: (message: Message) => void;
  openProfile: OpenProfile;
  close: () => void;
}) {
  const panelRef = useRef<HTMLElement>(null);

  useEffect(() => {
    panelRef.current?.focus();
  }, []);

  return (
    <>
      <button
        type="button"
        className="pins-scrim"
        tabIndex={-1}
        aria-label="Закрыть закреплённые сообщения"
        onClick={close}
      />
      <section
        ref={panelRef}
        id={id}
        className="pins-popover"
        role="dialog"
        aria-label="Закреплённые сообщения"
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !event.nativeEvent.isComposing) {
            event.stopPropagation();
            close();
          }
        }}
      >
        <header className="pins-popover-header">
          <div className="pins-popover-title">
            <Pin size={15} aria-hidden="true" />
            <h2>Закреплённые сообщения</h2>
            {pins.length > 0 && <span className="pins-popover-count">{pins.length}</span>}
          </div>
          <Button
            variant="ghost"
            className="server-icon pins-popover-close"
            aria-label="Закрыть закреплённые сообщения"
            onClick={close}
          >
            <X size={16} aria-hidden="true" />
          </Button>
        </header>

        <div className="pins-popover-body">
          {error && <p className="error" role="alert">{error}</p>}
          {loading && pins.length === 0 && (
            <p className="pins-empty" role="status">Загружаем закреплённые сообщения…</p>
          )}
          {!loading && !error && pins.length === 0 && (
            <p className="pins-empty">В этом канале пока нет закреплённых сообщений.</p>
          )}
          {pins.length > 0 && (
            <ul className="pins-list">
              {pins.map((message) => {
                const author = resolveUser(message.author, members, self);
                const pinnedBy = message.pinned_by ? resolveUser(message.pinned_by, members, self) : undefined;
                const created = new Date(message.created_at);
                const isUnpinning = unpinningIds.has(message.id);
                return (
                  <li key={message.id} className="pin-card">
                    {message.reply_to && (
                      <div className={message.reply_to.status === "deleted" ? "pin-reply is-deleted" : "pin-reply"}>
                        <CornerDownRight size={12} aria-hidden="true" />
                        {message.reply_to.status === "deleted" ? (
                          <span>Оригинальное сообщение удалено</span>
                        ) : (
                          <span>
                            <strong>{resolveUser(message.reply_to.author, members, self).display_name}:</strong>{" "}
                            {message.reply_to.body.trim() || "Изображение"}
                          </span>
                        )}
                      </div>
                    )}
                    <div className="pin-card-head">
                      <button type="button" className="profile-avatar-button" aria-haspopup="dialog"
                        aria-label={`Открыть профиль ${author.display_name}`}
                        onClick={(event) => openProfile(author.id, event.currentTarget)}>
                        <ServerAvatar user={author} />
                      </button>
                      <div className="pin-card-meta">
                        <strong>
                          <button type="button" className="profile-name-button" aria-haspopup="dialog"
                            onClick={(event) => openProfile(author.id, event.currentTarget)}>
                            {author.display_name}
                          </button>
                        </strong>
                        <time dateTime={message.created_at}>
                          {date.format(created)}, {time.format(created)}
                        </time>
                        {message.edited_at && <span className="chat-message-edited">(изменено)</span>}
                      </div>
                    </div>
                    {message.body.trim() && (
                      <p className="pin-card-text">
                        <MentionText body={message.body} directory={mentionsByNickname} openProfile={openProfile} />
                      </p>
                    )}
                    <ChatImages images={message.images} profile={profile} token={token}
                      author={author} createdAt={message.created_at} />
                    <footer className="pin-card-footer">
                      {pinnedBy && (
                        <span className="pin-card-by" title={pinnedBy.display_name}>
                          Закрепил(а) {pinnedBy.display_name}
                        </span>
                      )}
                      <div className="pin-card-actions">
                        <button
                          type="button"
                          className="pin-action-button"
                          disabled={!canJump}
                          onClick={() => {
                            close();
                            onJump(message.id);
                          }}
                        >
                          <ArrowUpRight size={13} aria-hidden="true" />Перейти
                        </button>
                        {canUnpinMessage(message, self?.id, self?.role) && <button
                          type="button"
                          className="pin-action-button is-danger"
                          disabled={disabled || isUnpinning}
                          onClick={() => onUnpin(message)}
                        >
                          <PinOff size={13} aria-hidden="true" />{isUnpinning ? "Открепляем…" : "Открепить"}
                        </button>}
                      </div>
                    </footer>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>
    </>
  );
}
