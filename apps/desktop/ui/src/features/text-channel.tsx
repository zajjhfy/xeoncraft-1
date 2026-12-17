import { Copy, CornerDownRight, Hash, LoaderCircle, Paperclip, Pencil, Pin, PinOff, Reply, Send, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { deleteMessage, HttpError, listPins, pinMessage, readMessages, sendMessage, setMessageReaction, unpinMessage, updateMessage } from "../api/client";
import type { ChatConnection } from "../api/realtime";
import { Button } from "../components/ui/button";
import { MAX_MESSAGE_BODY_BYTES, MAX_MESSAGE_IMAGES, MAX_MESSAGE_REACTIONS } from "../generated/protocol";
import type { Channel, MemberSummary, Message, MessagePage, SendMessageRequest, ServerProfile } from "../generated/protocol";
import { ChannelTimeline } from "./channel-timeline";
import { applyMessageChange, applyPinChange, canDeleteMessage, canEditMessage, canSendMessage, canUnpinMessage, mergeMessages, messageAttempt, messageBytes } from "./chat-model";
import type { MessageChange } from "./chat-model";
import type { ChatNotifications } from "./chat-notifications";
import { DeleteMessageDialog } from "./delete-message-dialog";
import { EmojiButton } from "./emoji-button";
import { MentionText } from "./mention-text";
import { MentionTextarea } from "./mention-textarea";
import { draftBody, draftFromBody, mentionsUser, replaceDraft } from "./mentions";
import type { MentionDraft } from "./mentions";
import { ChatImage, checkImageFiles, DraftImagePreview, encodeImage, imageFileAccept } from "./message-images";
import type { DraftImage } from "./message-images";
import { PinnedMessagesPopover } from "./pinned-messages-popover";
import { ServerAvatar } from "./server-avatar";
import type { OpenProfile } from "./profile-dialog";
import { useSession } from "./session";
import { useTemporaryError } from "./use-temporary-error";

type History = { messages: Message[]; nextBefore: string | null };
type ScrollTarget = "bottom" | { height: number; top: number } | { messageId: string };
const time = new Intl.DateTimeFormat("ru", { hour: "2-digit", minute: "2-digit" });
const date = new Intl.DateTimeFormat("ru", { dateStyle: "long" });
const dayAndMonth = new Intl.DateTimeFormat("ru", { day: "numeric", month: "long" });
const RECONCILE_INTERVAL = 20_000;

function chatError(error: unknown, fallback: string): string {
  if (error instanceof HttpError) {
    switch (error.code) {
      case "INVALID_REQUEST": return "Сервер отклонил данные сообщения или страницы.";
      case "CHANNEL_NOT_FOUND": return "Канал больше недоступен.";
      case "CHANNEL_NOT_TEXT": return "В этот канал нельзя отправлять текстовые сообщения.";
      case "ORIGIN_FORBIDDEN": return "Сервер отклонил запрос из этой сборки клиента.";
      case "MESSAGE_CONFLICT": return "Эта попытка отправки больше недоступна. Попробуйте отправить ещё раз.";
      case "MESSAGE_NOT_FOUND": return "Сообщение больше недоступно.";
      case "MESSAGE_FORBIDDEN": return "У вас нет прав для этого действия.";
    }
  }
  return fallback;
}

export function TextChannel({ channel, profile, token, members, active, disabled, connection, notifications, toolbar, openProfile }: {
  channel: Channel;
  profile: ServerProfile;
  token: string;
  members?: ReadonlyMap<string, MemberSummary>;
  active: boolean;
  disabled: boolean;
  connection: ChatConnection;
  notifications: ChatNotifications;
  toolbar: ReactNode;
  openProfile: OpenProfile;
}) {
  const expireSession = useSession((state) => state.expireSession);
  const self = useSession((state) => state.data?.user);
  const mentionMembers = useMemo(() => Array.from(members?.values() ?? []), [members]);
  const mentionsByNickname = useMemo(() => {
    const directory = new Map<string, MemberSummary>();
    for (const member of mentionMembers) {
      if (member.nickname) directory.set(member.nickname, member);
    }
    return directory;
  }, [mentionMembers]);
  const [history, setHistory] = useState<History | null>(null);
  const [checking, setChecking] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [draft, setDraft] = useState<MentionDraft>({ text: "", mentions: [] });
  const [images, setImages] = useState<DraftImage[]>([]);
  const [sendError, setSendError] = useTemporaryError();
  const [sending, setSending] = useState(false);
  const [previousAttempt, setPreviousAttempt] = useState<{ request: SendMessageRequest; images: DraftImage[] }>();
  const [replyId, setReplyId] = useState<string>();
  const [editing, setEditing] = useState<{ id: string; body: MentionDraft }>();
  const [deleting, setDeleting] = useState<Message>();
  const [deleteError, setDeleteError] = useTemporaryError();
  const [actionError, setActionError] = useTemporaryError();
  const [copied, setCopied] = useState(false);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());
  const [pinsOpen, setPinsOpen] = useState(false);
  const [pins, setPins] = useState<Message[]>([]);
  const [pinsLoading, setPinsLoading] = useState(false);
  const [pinsError, setPinsError] = useState("");
  const [pinActionError, setPinActionError] = useTemporaryError();
  const [timeline] = useState(() => new ChannelTimeline());
  const historyInFlight = useRef(false);
  const sendInFlight = useRef(false);
  const lifetime = useRef<AbortController | null>(null);
  const acceptMessage = useRef<((message: Message) => void) | null>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const composerCursor = useRef<number | null>(null);
  const pinsToggle = useRef<HTMLButtonElement>(null);
  const oldestCursor = useRef<string | null>(null);
  const scrollTarget = useRef<ScrollTarget | null>(null);
  const body = draftBody(draft);
  const bytes = messageBytes(body);
  const tooLarge = bytes > MAX_MESSAGE_BODY_BYTES;
  const replyTarget = history?.messages.find((message) => message.id === replyId);
  const editingId = history?.messages.find((message) => message.id === editing?.id)?.id;
  const resolveAuthor = (author: Message["author"]) => members?.get(author.id) ?? (self?.id === author.id ? self : author);

  useEffect(() => {
    const scope = new AbortController();
    lifetime.current = scope;
    return () => scope.abort();
  }, []);

  const append = useCallback((
    messages: Message[], initial?: MessagePage, rewind?: string, changes: readonly MessageChange[] = [],
  ) => {
    if (!initial && rewind === undefined && messages.length === 0) return;
    if (initial) oldestCursor.current = initial.next_before;
    const element = viewport.current;
    if (initial || (element && element.scrollHeight - element.scrollTop - element.clientHeight < 72)) {
      scrollTarget.current = "bottom";
    }
    setHistory((previous) => {
      const current = previous?.messages ?? [];
      const kept = rewind === undefined ? current : current.filter((message) => BigInt(message.seq) <= BigInt(rewind));
      return {
        messages: changes.reduce(applyMessageChange, mergeMessages(kept, messages)),
        nextBefore: initial ? initial.next_before : previous?.nextBefore ?? null,
      };
    });
  }, []);

  const loadEarlier = async (before: string, targetId?: string) => {
    if (historyInFlight.current) return;
    const signal = lifetime.current?.signal;
    historyInFlight.current = true;
    setLoadingEarlier(true);
    setHistoryError("");
    try {
      await timeline.trackChanges(async (changes) => {
        let nextBefore: string | null = before;
        const messages: Message[] = [];
        let found = false;
        do {
          const page = await readMessages(profile, token, channel.id, { before: nextBefore }, signal);
          signal?.throwIfAborted();
          messages.push(...page.messages);
          nextBefore = page.next_before;
          found = targetId !== undefined && page.messages.some((message) => message.id === targetId);
        } while (targetId && !found && nextBefore !== null);
        const loaded = changes.reduce(applyMessageChange, messages);
        if (targetId && loaded.some((message) => message.id === targetId)) {
          scrollTarget.current = { messageId: targetId };
        } else {
          if (targetId) setHistoryError("Сообщение больше недоступно.");
          scrollTarget.current = viewport.current
            ? { height: viewport.current.scrollHeight, top: viewport.current.scrollTop } : "bottom";
        }
        oldestCursor.current = nextBefore;
        setHistory((previous) => ({
          messages: changes.reduce(applyMessageChange, mergeMessages(previous?.messages ?? [], loaded)),
          nextBefore,
        }));
      });
    } catch (error) {
      if (signal?.aborted) return;
      if (error instanceof HttpError && error.status === 401) {
        await expireSession(token);
      } else {
        setHistoryError(chatError(error, "Не удалось загрузить сообщения. Повторите запрос."));
      }
    } finally {
      historyInFlight.current = false;
      if (!signal?.aborted) setLoadingEarlier(false);
    }
  };

  const applyChange = useCallback((change: MessageChange) => {
    if (!timeline.change(change)) return;
    setHistory((previous) => previous && { ...previous, messages: applyMessageChange(previous.messages, change) });
    setPins((previous) => applyPinChange(previous, change));
    if ("deletedId" in change) {
      setEditing((previous) => previous?.id === change.deletedId ? undefined : previous);
    }
  }, [timeline]);

  useEffect(() => connection.subscribe((update) => {
    if (update.type === "message.updated" && update.message.channel_id === channel.id) {
      applyChange({ message: update.message });
    } else if (update.type === "message.deleted" && update.channel_id === channel.id) {
      applyChange({ deletedId: update.message_id });
    }
  }), [applyChange, channel.id, connection]);

  useEffect(() => {
    if (!active) return;
    const scope = new AbortController();
    let running = false;
    let queued = false;
    let queuedRefresh = false;
    const recovered = (messages: Message[], initial?: MessagePage, rewind?: string, changes?: readonly MessageChange[]) => {
      const last = messages.at(-1);
      if (last) notifications.observe(last, "history");
      append(messages, initial, rewind, changes);
    };

    async function sync(refresh = false, recheckGap = true) {
      if (running) {
        queued = true;
        queuedRefresh ||= refresh;
        return;
      }
      running = true;
      setChecking(true);
      let success = false;
      try {
        const rewind = refresh && timeline.initialized
          ? oldestCursor.current === null ? "0" : (BigInt(oldestCursor.current) - 1n).toString()
          : undefined;
        await timeline.trackChanges((changes) => timeline.reconcile(
          (page) => readMessages(profile, token, channel.id, rewind === undefined ? page : { ...page, limit: 100 }, scope.signal),
          (messages, initial) => recovered(messages, initial, rewind, changes),
          scope.signal, rewind,
        ));
        setHistoryError("");
        success = true;
      } catch (error) {
        if (scope.signal.aborted) return;
        if (error instanceof HttpError && error.status === 401) {
          void expireSession(token);
          return;
        }
        setHistoryError(chatError(error, "Не удалось сверить историю. Клиент попробует снова автоматически."));
      } finally {
        running = false;
        if (!scope.signal.aborted) setChecking(false);
      }
      if (scope.signal.aborted) return;
      recovered(timeline.drain());
      const rerun = queued || (success && recheckGap && timeline.hasGap);
      const refreshAgain = queuedRefresh;
      queued = false;
      queuedRefresh = false;
      if (rerun) void sync(refreshAgain, false);
    }

    const offer = (message: Message) => {
      const overflow = timeline.offer(message);
      if (!running) {
        append(timeline.drain());
      }
      if (overflow || (!running && timeline.hasGap)) void sync();
    };
    const unsubscribe = connection.subscribe((update) => {
      if (update.type === "message.created") {
        if (update.message.channel_id === channel.id) offer(update.message);
      } else if (update.type === "ready" || update.type === "wake") {
        void sync(true);
      }
    });
    acceptMessage.current = offer;
    // Load over REST even when WebSocket is unavailable.
    const first = window.setTimeout(() => { if (!running) void sync(true); }, 0);
    const periodic = window.setInterval(() => { if (!running) void sync(true); }, RECONCILE_INTERVAL);
    return () => {
      scope.abort();
      unsubscribe();
      timeline.clearPending();
      acceptMessage.current = null;
      window.clearTimeout(first);
      window.clearInterval(periodic);
    };
  }, [active, append, channel.id, connection, expireSession, notifications, profile, timeline, token]);

  useEffect(() => {
    if (!active || !pinsOpen) return;
    const scope = new AbortController();
    let running = false;
    async function refreshPins() {
      if (running) return;
      running = true;
      setPinsLoading(true);
      setPinsError("");
      try {
        await timeline.trackChanges(async (changes) => {
          const snapshot = await listPins(profile, token, channel.id, scope.signal);
          scope.signal.throwIfAborted();
          setPins(changes.reduce(applyPinChange, snapshot));
        });
      } catch (error) {
        if (scope.signal.aborted) return;
        if (error instanceof HttpError && error.status === 401) void expireSession(token);
        else setPinsError(chatError(error, "Не удалось загрузить закреплённые сообщения."));
      } finally {
        running = false;
        if (!scope.signal.aborted) setPinsLoading(false);
      }
    }
    const unsubscribe = connection.subscribe((update) => {
      if (update.type === "ready" || update.type === "wake") void refreshPins();
    });
    const first = window.setTimeout(() => void refreshPins(), 0);
    const periodic = window.setInterval(() => void refreshPins(), RECONCILE_INTERVAL);
    return () => {
      scope.abort();
      unsubscribe();
      window.clearTimeout(first);
      window.clearInterval(periodic);
    };
  }, [active, channel.id, connection, expireSession, pinsOpen, profile, timeline, token]);

  useLayoutEffect(() => {
    const element = viewport.current;
    const target = scrollTarget.current;
    if (!active || !element || !target) return;
    scrollTarget.current = null;
    if (target === "bottom") element.scrollTop = element.scrollHeight;
    else if ("messageId" in target) focusMessage(target.messageId);
    else element.scrollTop = target.top + element.scrollHeight - target.height;
  }, [active, history, sending]);

  useLayoutEffect(() => {
    if (composerCursor.current !== null) {
      composer.current?.setSelectionRange(composerCursor.current, composerCursor.current);
      composerCursor.current = null;
    }
  }, [draft]);

  function focusMessage(id: string) {
    const element = document.getElementById(`message-${id}`);
    element?.focus({ preventScroll: true });
    element?.scrollIntoView({ block: "center" });
  }

  function jumpToMessage(id: string) {
    if (history?.messages.some((message) => message.id === id)) focusMessage(id);
    else if (history?.nextBefore) void loadEarlier(history.nextBefore, id);
    else setHistoryError("Сообщение больше недоступно.");
  }

  function closePins() {
    setPinsOpen(false);
    pinsToggle.current?.focus();
  }

  async function mutateMessage(
    message: Message, mutate: (signal?: AbortSignal) => Promise<Message | void>, fallback: string,
    reportError = setActionError,
  ) {
    if (disabled || busyIds.has(message.id)) return false;
    const signal = lifetime.current?.signal;
    reportError("");
    setBusyIds((ids) => new Set(ids).add(message.id));
    try {
      await timeline.trackChanges(async (changes) => {
        const saved = await mutate(signal);
        signal?.throwIfAborted();
        if (!saved) {
          applyChange({ deletedId: message.id });
          return;
        }
        const [current] = changes.reduce(applyMessageChange, [saved]);
        if (current) applyChange({ message: current });
      });
      return true;
    } catch (error) {
      if (signal?.aborted) return false;
      if (error instanceof HttpError && error.status === 401) {
        await expireSession(token);
      } else {
        if (error instanceof HttpError && error.code === "MESSAGE_NOT_FOUND") applyChange({ deletedId: message.id });
        reportError(chatError(error, fallback));
      }
      return false;
    } finally {
      if (!signal?.aborted) {
        setBusyIds((ids) => new Set([...ids].filter((id) => id !== message.id)));
      }
    }
  }

  function removeMessage(message: Message, reportError = setActionError) {
    return mutateMessage(message, async (signal) => {
      try {
        await deleteMessage(profile, token, channel.id, message.id, signal);
      } catch (error) {
        if (!(error instanceof HttpError && error.code === "MESSAGE_NOT_FOUND")) throw error;
      }
    }, message.kind === "pin_notice" ? "Не удалось удалить оповещение." : "Не удалось удалить сообщение.", reportError);
  }

  function togglePin(message: Message, reportError = setActionError) {
    if (message.pinned_at && !canUnpinMessage(message, self?.id, self?.role)) return;
    const operation = message.pinned_at ? unpinMessage : pinMessage;
    void mutateMessage(message, (signal) => operation(profile, token, channel.id, message.id, signal),
      message.pinned_at ? "Не удалось открепить сообщение." : "Не удалось закрепить сообщение.",
      reportError);
  }

  async function copyMessage(message: Message) {
    setActionError("");
    setCopied(false);
    try {
      await navigator.clipboard.writeText(message.body);
      setCopied(true);
    } catch {
      setActionError("Не удалось скопировать сообщение.");
    }
  }

  function addImages(files: FileList | readonly File[]) {
    if (disabled || sendInFlight.current || files.length === 0) return;
    const selected = Array.from(files);
    const error = checkImageFiles(images.map(({ file }) => file), selected);
    setSendError(error ?? "");
    if (error) return;
    setImages([...images, ...selected.map((file) => ({ id: crypto.randomUUID(), file }))]);
    composer.current?.focus();
  }

  function insertEmoji(emoji: string) {
    const input = composer.current;
    if (!input || input.disabled || input.readOnly) return;
    const { selectionStart, selectionEnd } = input;
    composerCursor.current = selectionStart + emoji.length;
    input.focus();
    setDraft(replaceDraft(draft, selectionStart, selectionEnd, emoji));
    setSendError("");
  }

  function changeReaction(message: Message, emoji: string, active: boolean) {
    if (!self) return;
    void mutateMessage(message, (signal) => setMessageReaction(profile, token, channel.id, message.id,
      { emoji, active }, signal), "Не удалось изменить реакцию.");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || sendInFlight.current || !canSend) return;
    sendInFlight.current = true;
    setSending(true);
    setSendError("");
    const signal = lifetime.current?.signal;
    try {
      const uploads = (images === previousAttempt?.images ? previousAttempt.request.images
        : await Promise.all(images.map(({ file }) => encodeImage(file)))) ?? [];
      signal?.throwIfAborted();
      const request = messageAttempt(body, previousAttempt?.request ?? null, replyId, uploads);
      setPreviousAttempt({ request, images });
      await timeline.trackChanges(async (changes) => {
        const message = await sendMessage(profile, token, channel.id, request, signal);
        signal?.throwIfAborted();
        const [current] = changes.reduce(applyMessageChange, [message]);
        scrollTarget.current = "bottom";
        if (current) acceptMessage.current?.(current);
      });
      setPreviousAttempt(undefined);
      setImages([]);
      setDraft({ text: "", mentions: [] });
      setReplyId(undefined);
    } catch (error) {
      if (signal?.aborted) return;
      if (error instanceof HttpError && error.status === 401) {
        await expireSession(token);
      } else {
        if (error instanceof HttpError && error.status === 409) setPreviousAttempt(undefined);
        if (error instanceof HttpError && error.code === "MESSAGE_NOT_FOUND" && replyId) applyChange({ deletedId: replyId });
        const invalidImage = images.length > 0 && error instanceof HttpError && error.code === "INVALID_REQUEST";
        setSendError(invalidImage ? "Сервер отклонил сообщение. Проверьте формат и размеры изображений."
          : chatError(error, "Отправка не подтверждена. Попробуйте ещё раз."));
      }
    } finally {
      sendInFlight.current = false;
      if (!signal?.aborted) setSending(false);
    }
  }

  const today = date.format(new Date());
  const canSend = (!replyId || !!replyTarget) && canSendMessage(body, bytes, images.length > 0);
  const canRetry = previousAttempt?.request.body === body && previousAttempt.request.reply_to_id === replyId
    && previousAttempt.images === images;
  const sendLabel = sending ? "Отправляем…" : canRetry ? "Повторить отправку" : "Отправить";
  return (
    <section className="chat-panel" hidden={!active} aria-labelledby={`chat-${channel.id}`}>
      <header className="chat-header">
        <h1 id={`chat-${channel.id}`}>
          <span className="channel-type"><Hash size={20} aria-hidden="true" /></span>
          <span className="truncate" title={channel.name}>{channel.name}</span>
        </h1>
        <div className="chat-header-actions">
          <div className="channel-pins">
            <Button
              ref={pinsToggle} variant="ghost" className="server-icon" disabled={disabled}
              aria-label="Закреплённые сообщения" title="Закреплённые сообщения" aria-expanded={pinsOpen}
              aria-haspopup="dialog" aria-controls={pinsOpen ? `channel-pins-${channel.id}` : undefined}
              onClick={() => pinsOpen ? closePins() : setPinsOpen(true)}
            >
              <Pin size={16} aria-hidden="true" />
            </Button>
            {active && pinsOpen && (
              <PinnedMessagesPopover
                id={`channel-pins-${channel.id}`} pins={pins} loading={pinsLoading} error={pinActionError || pinsError}
                disabled={disabled} unpinningIds={busyIds} canJump={!!history && !loadingEarlier}
                members={members} mentionsByNickname={mentionsByNickname} self={self}
                onJump={jumpToMessage} onUnpin={(message) => togglePin(message, setPinActionError)}
                openProfile={openProfile} close={closePins}
              />
            )}
          </div>
          {toolbar}
        </div>
      </header>

      <div className="chat-panel-body">
        <div className="chat-history" ref={viewport} aria-busy={!history && checking || loadingEarlier}>
          {history?.nextBefore != null && (
            <Button
              variant="ghost" className="chat-older" disabled={disabled || loadingEarlier}
              onClick={() => { if (history.nextBefore !== null) void loadEarlier(history.nextBefore); }}
            >
              {loadingEarlier ? "Загрузка…" : "Загрузить предыдущие"}
            </Button>
          )}
          {historyError && <p className="error" role="alert">{historyError}</p>}
          {!history && !historyError && <p className="chat-placeholder" role="status">Загружаем сообщения…</p>}
          {history && history.messages.length === 0 && (
            <p className="chat-placeholder">В этом канале пока нет сообщений.</p>
          )}
          <ol className="chat-messages" aria-label="Сообщения">
            {history?.messages.map((message, index, messages) => {
              const author = resolveAuthor(message.author);
              const reply = message.reply_to;
              const pinned = !!message.pinned_at;
              const busy = busyIds.has(message.id);
              const edit = editing?.id === message.id ? editing : undefined;
              const editBody = edit ? draftBody(edit.body) : "";
              const pinLabel = pinned ? "Открепить" : "Закрепить";
              const created = new Date(message.created_at);
              const day = date.format(created);
              const sameDay = index > 0 && date.format(new Date(messages[index - 1].created_at)) === day;
              const dateLabel = !sameDay && <p className="chat-day">{day === today ? `Сегодня, ${dayAndMonth.format(created)}` : day}</p>;
              if (message.kind === "pin_notice") {
                return (
                  <li key={message.id}>
                    {dateLabel}
                    <div id={`message-${message.id}`} className="chat-pin-notice" tabIndex={-1}>
                      <Pin size={15} aria-hidden="true" />
                      <p>
                        <button type="button" className="profile-name-button" aria-haspopup="dialog"
                          onClick={(event) => openProfile(author.id, event.currentTarget)}>
                          {author.display_name}
                        </button>
                        {" закрепляет "}
                        {reply?.status === "available" ? (
                          <button type="button" className="chat-pin-notice-link" disabled={loadingEarlier} onClick={() => jumpToMessage(reply.id)}>
                            сообщение
                          </button>
                        ) : "сообщение (удалено)"}
                      </p>
                      <time dateTime={message.created_at} title={day}>{time.format(created)}</time>
                      {canDeleteMessage(message, self?.id, self?.role) && (
                        <Button variant="ghost" className="pin-notice-delete" aria-label="Удалить оповещение о закреплении"
                          title="Удалить оповещение о закреплении" disabled={disabled || busy} onClick={(event) => {
                            if (event.shiftKey) void removeMessage(message);
                            else {
                              setDeleteError("");
                              setDeleting(message);
                            }
                          }}>
                          <Trash2 size={14} aria-hidden="true" />
                        </Button>
                      )}
                    </div>
                  </li>
                );
              }
              const mentioned = self !== undefined && mentionsUser(message, self);
              return (
                <li key={message.id}>
                  {dateLabel}
                  <article id={`message-${message.id}`}
                    className={mentioned ? "chat-message chat-message-mentioned" : "chat-message"} tabIndex={-1}>
                    <button type="button" className="profile-avatar-button" aria-haspopup="dialog"
                      aria-label={`Открыть профиль ${author.display_name}`}
                      onClick={(event) => openProfile(author.id, event.currentTarget)}>
                      <ServerAvatar user={author} />
                    </button>
                    <div>
                      {reply?.status === "deleted" && (
                        <div className="chat-reply is-deleted">
                          <CornerDownRight size={13} aria-hidden="true" />Оригинальное сообщение удалено
                        </div>
                      )}
                      {reply?.status === "available" && (
                        <button type="button" className="chat-reply" disabled={loadingEarlier} onClick={() => jumpToMessage(reply.id)}>
                          <CornerDownRight size={13} aria-hidden="true" />
                          <span><strong>{resolveAuthor(reply.author).display_name}</strong> {reply.body.trim() || "Изображение"}</span>
                        </button>
                      )}
                      <div className="chat-message-meta">
                        {mentioned && <span className="sr-only">Вас упомянули</span>}
                        <strong>
                          <button type="button" className="profile-name-button" aria-haspopup="dialog"
                            onClick={(event) => openProfile(author.id, event.currentTarget)}>
                            {author.display_name}
                          </button>
                        </strong>
                        <time dateTime={message.created_at} title={day}>{time.format(created)}</time>
                        {message.edited_at && <span className="chat-message-edited">(изменено)</span>}
                        {pinned && <span className="chat-pin-label"><Pin size={12} aria-hidden="true" />Закреплено</span>}
                      </div>
                      {edit ? (
                        <form className="chat-edit" onSubmit={(event) => {
                          event.preventDefault();
                          if (disabled || busy || !canSendMessage(editBody, messageBytes(editBody), !!message.images?.length)) return;
                          void mutateMessage(message, (signal) => updateMessage(profile, token, channel.id, message.id,
                            { body: editBody }, signal), "Не удалось сохранить сообщение.").then((saved) => {
                            if (saved) setEditing((current) => current?.id === message.id ? undefined : current);
                          });
                        }}>
                          <MentionTextarea
                            focusOnMount members={mentionMembers}
                            aria-label="Редактировать сообщение" value={edit.body} rows={2} readOnly={busy || disabled}
                            onValueChange={(body) => setEditing({ id: message.id, body })}
                            onKeyDown={(event) => {
                              if (event.nativeEvent.isComposing) return;
                              if (event.key === "Escape" && !busy) {
                                event.stopPropagation();
                                setEditing(undefined);
                                focusMessage(message.id);
                              }
                              if (event.key === "Enter" && !event.shiftKey) {
                                event.preventDefault();
                                event.currentTarget.form?.requestSubmit();
                              }
                            }}
                          />
                          <div className="chat-edit-actions">
                            <Button type="button" variant="ghost" disabled={busy} onClick={() => {
                              setEditing(undefined);
                              focusMessage(message.id);
                            }}>Отмена</Button>
                            <Button type="submit" disabled={disabled || busy || !canSendMessage(editBody, messageBytes(editBody), !!message.images?.length)}>
                              {busy ? "Сохраняем…" : "Сохранить"}
                            </Button>
                          </div>
                        </form>
                      ) : message.body && (
                        <p className="chat-message-text">
                          <MentionText body={message.body} directory={mentionsByNickname} openProfile={openProfile} />
                        </p>
                      )}
                      {!!message.images?.length && (
                        <div className="chat-image-grid" data-single={message.images.length === 1}>
                          {message.images.map((image, index) => (
                            <ChatImage key={image.id} image={image} index={index} profile={profile} token={token} />
                          ))}
                        </div>
                      )}
                      {!!message.reactions?.length && (
                        <div className="chat-reactions" role="group" aria-label="Реакции">
                          {message.reactions.map(({ emoji, user_ids }) => {
                            const selected = !!self && user_ids.includes(self.id);
                            return (
                              <button type="button" className="chat-reaction" key={emoji}
                                aria-pressed={selected} aria-label={`Реакция ${emoji}, ${user_ids.length}`}
                                title={user_ids.map((id) => members?.get(id)?.display_name ?? (id === self?.id ? self.display_name : "Участник")).join(", ")}
                                disabled={disabled || busy} onClick={() => changeReaction(message, emoji, !selected)}>
                                <span className="emoji-glyph">{emoji}</span><span>{user_ids.length}</span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                    <div className="chat-message-actions" role="group" aria-label="Действия с сообщением">
                      {active && <EmojiButton label="Добавить реакцию" disabled={disabled || busy || (message.reactions?.length ?? 0) >= MAX_MESSAGE_REACTIONS}
                        onSelect={(emoji) => changeReaction(message, emoji, true)} />}
                      <Button type="button" variant="ghost" aria-label="Ответить" title="Ответить" disabled={disabled || sending} onClick={() => {
                        setReplyId(message.id);
                        setSendError("");
                        composer.current?.focus();
                      }}><Reply size={15} aria-hidden="true" /></Button>
                      <Button type="button" variant="ghost" aria-label="Копировать текст" title="Копировать текст" disabled={!message.body.trim()} onClick={() => void copyMessage(message)}>
                        <Copy size={15} aria-hidden="true" />
                      </Button>
                      {(!pinned || canUnpinMessage(message, self?.id, self?.role)) && (
                        <Button type="button" variant="ghost" aria-label={pinLabel} title={pinLabel} disabled={disabled || busy} onClick={() => togglePin(message)}>
                          {pinned ? <PinOff size={15} aria-hidden="true" /> : <Pin size={15} aria-hidden="true" />}
                        </Button>
                      )}
                      {canEditMessage(message, self?.id) && (
                        <Button type="button" variant="ghost" aria-label="Редактировать" title="Редактировать"
                          disabled={disabled || busy || editingId !== undefined} onClick={() => {
                            setActionError("");
                            setEditing({ id: message.id, body: draftFromBody(message.body, mentionsByNickname) });
                          }}>
                          <Pencil size={15} aria-hidden="true" />
                        </Button>
                      )}
                      {canDeleteMessage(message, self?.id, self?.role) && (
                        <Button type="button" variant="ghost" className="is-danger" aria-label="Удалить"
                          title="Удалить (Shift+клик без подтверждения)" disabled={disabled || busy}
                          onClick={(event) => {
                            if (event.shiftKey) {
                              void removeMessage(message);
                            } else {
                              setDeleteError("");
                              setDeleting(message);
                            }
                          }}>
                          <Trash2 size={15} aria-hidden="true" />
                        </Button>
                      )}
                    </div>
                  </article>
                </li>
              );
            })}
          </ol>
        </div>

        <form className="chat-composer" onSubmit={submit}>
          {actionError && <p className="error" role="alert">{actionError}</p>}
          {sendError && <p className="error" role="alert">{sendError}</p>}
          <p className="chat-composer-status" role="status">
            {sending && <><LoaderCircle className="server-spinner" size={13} aria-hidden="true" />Отправляем…</>}
            {copied && <span>Текст скопирован</span>}
          </p>
          {tooLarge && <p id={`chat-size-error-${channel.id}`} className="error" role="alert">Сообщение слишком длинное.</p>}
          {replyId && (
            <div className="chat-composer-reply">
              <Reply size={15} aria-hidden="true" />
              <span className="truncate">{replyTarget
                ? <><strong>Ответ для {resolveAuthor(replyTarget.author).display_name}</strong> · {replyTarget.body.trim() || "Изображение"}</>
                : "Оригинальное сообщение удалено"}</span>
              <Button type="button" variant="ghost" aria-label="Отменить ответ" title="Отменить ответ" disabled={sending} onClick={() => {
                setReplyId(undefined);
                setSendError("");
                composer.current?.focus();
              }}><X size={15} aria-hidden="true" /></Button>
            </div>
          )}
          {images.length > 0 && (
            <ul className="chat-draft-images" aria-label={`Изображения к сообщению, ${images.length} из ${MAX_MESSAGE_IMAGES}`}>
              {images.map((image) => (
                <DraftImagePreview key={image.id} image={image} disabled={disabled || sending} remove={() => {
                  setImages((current) => current.filter(({ id }) => id !== image.id));
                  setSendError("");
                }} />
              ))}
            </ul>
          )}
          <div className="chat-composer-field">
            <input ref={fileInput} type="file" multiple accept={imageFileAccept} hidden onChange={(event) => {
              const { files } = event.currentTarget;
              if (files) addImages(files);
              event.currentTarget.value = "";
            }} />
            <Button variant="ghost" className="composer-attachment" aria-label="Прикрепить изображения" title="Прикрепить изображения"
              disabled={disabled || sending || images.length >= MAX_MESSAGE_IMAGES} onClick={() => fileInput.current?.click()}>
              <Paperclip size={18} aria-hidden="true" />
            </Button>
            <MentionTextarea
              inputRef={composer} members={mentionMembers} rows={1} value={draft} disabled={disabled} readOnly={sending}
              aria-label="Сообщение" placeholder={`Написать в #${channel.name}`}
              aria-invalid={tooLarge} aria-describedby={tooLarge ? `chat-size-error-${channel.id}` : undefined}
              onPaste={(event) => {
                const { files } = event.clipboardData;
                if (files.length === 0) return;
                event.preventDefault();
                addImages(files);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
              onValueChange={(body) => {
                setDraft(body);
                setSendError("");
              }}
            />
            {active && <EmojiButton label="Эмодзи" className="composer-emoji" disabled={disabled || sending} onSelect={insertEmoji} />}
            <Button
              type="submit" className="composer-send" aria-label={sendLabel} title={sendLabel}
              disabled={disabled || sending || !canSend}
            >
              {sending ? <LoaderCircle className="server-spinner" size={17} aria-hidden="true" /> : <Send size={17} aria-hidden="true" />}
            </Button>
          </div>
        </form>
      </div>
      {deleting && (
        <DeleteMessageDialog
          message={deleting} author={resolveAuthor(deleting.author)} isOwn={canEditMessage(deleting, self?.id)}
          busy={busyIds.has(deleting.id)} error={deleteError}
          onConfirm={() => removeMessage(deleting, setDeleteError)} close={() => setDeleting(undefined)}
        />
      )}
    </section>
  );
}
