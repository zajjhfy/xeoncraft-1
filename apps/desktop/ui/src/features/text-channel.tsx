import { Check, Hash, LoaderCircle, Paperclip, Send, Smile } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { HttpError, readMessages, sendMessage } from "../api/client";
import type { ChatConnection } from "../api/realtime";
import { Button } from "../components/ui/button";
import { MAX_MESSAGE_BODY_BYTES } from "../generated/protocol";
import type { Channel, MemberSummary, Message, MessagePage, SendMessageRequest, ServerProfile } from "../generated/protocol";
import { ChannelTimeline } from "./channel-timeline";
import { canSendMessage, mergeMessages, messageAttempt, messageBytes } from "./chat-model";
import type { ChatNotifications } from "./chat-notifications";
import { ServerAvatar } from "./server-avatar";
import { useSession } from "./session";

type History = { messages: Message[]; nextBefore: string | null };
type ScrollTarget = "bottom" | { height: number; top: number };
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
      case "MESSAGE_CONFLICT": return "Эта попытка уже связана с другим сообщением. Попробуйте отправить ещё раз.";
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
  openProfile: (id: string) => void;
}) {
  const expireSession = useSession((state) => state.expireSession);
  const self = useSession((state) => state.data?.user);
  const [history, setHistory] = useState<History | null>(null);
  const [checking, setChecking] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [draft, setDraft] = useState("");
  const [sendError, setSendError] = useState("");
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [previousAttempt, setPreviousAttempt] = useState<SendMessageRequest | null>(null);
  const [timeline] = useState(() => new ChannelTimeline());
  const historyInFlight = useRef(false);
  const sendInFlight = useRef(false);
  const lifetime = useRef<AbortController | null>(null);
  const acceptMessage = useRef<((message: Message) => void) | null>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const scrollTarget = useRef<ScrollTarget | null>(null);
  const bytes = messageBytes(draft);

  useEffect(() => {
    const scope = new AbortController();
    lifetime.current = scope;
    return () => scope.abort();
  }, []);

  const append = useCallback((messages: Message[], initial?: MessagePage) => {
    if (!initial && messages.length === 0) return;
    const element = viewport.current;
    if (initial || (element && element.scrollHeight - element.scrollTop - element.clientHeight < 72)) {
      scrollTarget.current = "bottom";
    }
    setHistory((previous) => ({
      messages: mergeMessages(previous?.messages ?? [], messages),
      nextBefore: initial ? initial.next_before : previous?.nextBefore ?? null,
    }));
  }, []);

  const loadEarlier = async (before: string) => {
    if (historyInFlight.current) return;
    const signal = lifetime.current?.signal;
    historyInFlight.current = true;
    setLoadingEarlier(true);
    setHistoryError("");
    try {
      const page = await readMessages(profile, token, channel.id, { before }, signal);
      signal?.throwIfAborted();
      scrollTarget.current = viewport.current
        ? { height: viewport.current.scrollHeight, top: viewport.current.scrollTop }
        : "bottom";
      setHistory((previous) => ({
        messages: mergeMessages(previous?.messages ?? [], page.messages),
        nextBefore: page.next_before,
      }));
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

  useEffect(() => {
    if (!active) return;
    const scope = new AbortController();
    let running = false;
    let queued = false;
    const recovered = (messages: Message[], initial?: MessagePage) => {
      const last = messages.at(-1);
      if (last) notifications.observe(last, "history");
      append(messages, initial);
    };

    async function sync(recheckGap = true) {
      if (running) {
        queued = true;
        return;
      }
      running = true;
      setChecking(true);
      let success = false;
      try {
        await timeline.reconcile(
          (page) => readMessages(profile, token, channel.id, page, scope.signal),
          recovered,
          scope.signal,
        );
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
      queued = false;
      if (rerun) void sync(false);
    }

    const offer = (message: Message, live = false) => {
      const overflow = timeline.offer(message);
      if (!running) {
        const applied = timeline.drain();
        for (const saved of applied) {
          notifications.observe(saved, live && saved.seq === message.seq ? "live" : "history");
        }
        append(applied);
      }
      if (overflow || (!running && timeline.hasGap)) void sync();
    };
    const unsubscribe = connection.subscribe((update) => {
      if (update.type === "message.created") {
        if (update.message.channel_id === channel.id) offer(update.message, true);
      } else if (update.type === "ready" || update.type === "wake") {
        void sync();
      }
    });
    acceptMessage.current = offer;
    // Load over REST even when WebSocket is unavailable.
    const first = window.setTimeout(() => { if (!running) void sync(); }, 0);
    const periodic = window.setInterval(() => { if (!running) void sync(); }, RECONCILE_INTERVAL);
    return () => {
      scope.abort();
      unsubscribe();
      timeline.clearPending();
      acceptMessage.current = null;
      window.clearTimeout(first);
      window.clearInterval(periodic);
    };
  }, [active, append, channel.id, connection, expireSession, notifications, profile, timeline, token]);

  useLayoutEffect(() => {
    const element = viewport.current;
    const target = scrollTarget.current;
    if (!active || !element || !target) return;
    element.scrollTop = target === "bottom"
      ? element.scrollHeight
      : target.top + element.scrollHeight - target.height;
    scrollTarget.current = null;
  }, [active, history]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || sendInFlight.current || !canSendMessage(draft, bytes)) return;
    const request = messageAttempt(draft, previousAttempt);
    setPreviousAttempt(request);
    sendInFlight.current = true;
    setSending(true);
    setSent(false);
    setSendError("");
    const signal = lifetime.current?.signal;
    try {
      const message = await sendMessage(profile, token, channel.id, request, signal);
      signal?.throwIfAborted();
      setPreviousAttempt(null);
      setDraft("");
      setSent(true);
      scrollTarget.current = "bottom";
      acceptMessage.current?.(message);
    } catch (error) {
      if (signal?.aborted) return;
      if (error instanceof HttpError && error.status === 401) {
        await expireSession(token);
      } else {
        if (error instanceof HttpError && error.status === 409) setPreviousAttempt(null);
        setSendError(chatError(error, "Отправка не подтверждена. Повторите её с тем же текстом."));
      }
    } finally {
      sendInFlight.current = false;
      if (!signal?.aborted) setSending(false);
    }
  }

  const today = date.format(new Date());
  const canSend = canSendMessage(draft, bytes);
  const sendLabel = sending ? "Отправляем…" : sendError && previousAttempt ? "Повторить отправку" : "Отправить";
  return (
    <section className="chat-panel" hidden={!active} aria-labelledby={`chat-${channel.id}`}>
      <header className="chat-header">
        <h1 id={`chat-${channel.id}`}>
          <span className="channel-type"><Hash size={20} aria-hidden="true" /></span>
          <span className="truncate" title={channel.name}>{channel.name}</span>
        </h1>
        <div className="chat-header-actions">{toolbar}</div>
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
              const author = members?.get(message.author.id) ?? (self?.id === message.author.id ? self : message.author);
              const created = new Date(message.created_at);
              const day = date.format(created);
              const sameDay = index > 0 && date.format(new Date(messages[index - 1].created_at)) === day;
              return (
                <li key={message.id}>
                  {!sameDay && <p className="chat-day">{day === today ? `Сегодня, ${dayAndMonth.format(created)}` : day}</p>}
                  <article className="chat-message">
                    <ServerAvatar user={author} />
                    <div>
                      <div className="chat-message-meta">
                        <strong>
                          <button type="button" className="profile-name-button" onClick={() => openProfile(author.id)}>
                            {author.display_name}
                          </button>
                        </strong>
                        <time dateTime={message.created_at} title={day}>{time.format(created)}</time>
                      </div>
                      <p className="chat-message-text">{message.body}</p>
                    </div>
                  </article>
                </li>
              );
            })}
          </ol>
        </div>

        <form className="chat-composer" onSubmit={submit}>
          {sendError && <p className="error" role="alert">{sendError}</p>}
          <div className="chat-composer-status">
            <p role="status">
              {sending && <><LoaderCircle className="server-spinner" size={13} aria-hidden="true" />Отправляем…</>}
              {sent && <><Check size={14} aria-hidden="true" />Сообщение отправлено</>}
            </p>
            {draft && <span className={bytes > MAX_MESSAGE_BODY_BYTES ? "chat-limit-exceeded" : "chat-limit"}>
              {bytes} / {MAX_MESSAGE_BODY_BYTES} байт
            </span>}
          </div>
          <div className="chat-composer-field">
            <Button variant="ghost" className="composer-attachment" aria-label="Прикрепить файл" title="Прикрепить файл" disabled>
              <Paperclip size={18} aria-hidden="true" />
            </Button>
            <textarea
              rows={1} value={draft} disabled={disabled} readOnly={sending}
              aria-label="Сообщение" placeholder={`Написать в #${channel.name}`}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
              onChange={(event) => {
                setDraft(event.target.value);
                setSendError("");
                setSent(false);
              }}
            />
            <Button variant="ghost" className="composer-emoji" aria-label="Эмодзи" title="Эмодзи" disabled>
              <Smile size={17} aria-hidden="true" />
            </Button>
            <Button
              type="submit" className="composer-send" aria-label={sendLabel} title={sendLabel}
              disabled={disabled || sending || !canSend}
            >
              {sending ? <LoaderCircle className="server-spinner" size={17} aria-hidden="true" /> : <Send size={17} aria-hidden="true" />}
            </Button>
          </div>
        </form>
      </div>
    </section>
  );
}
