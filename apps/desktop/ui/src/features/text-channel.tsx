import { Hash, RefreshCw, Send } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { HttpError, readMessages, sendMessage } from "../api/client";
import { Button } from "../components/ui/button";
import { MAX_MESSAGE_BODY_BYTES } from "../generated/protocol";
import type { Channel, Message, SendMessageRequest, ServerProfile } from "../generated/protocol";
import { canSendMessage, mergeMessages, messageAttempt, messageBytes, replaceLatest } from "./chat-model";
import { useSession } from "./session";

type History = { messages: Message[]; nextBefore: string | null };
type ScrollTarget = "bottom" | { height: number; top: number };
const timestamp = new Intl.DateTimeFormat("ru", { dateStyle: "short", timeStyle: "short" });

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

export function TextChannel({ channel, profile, token, active, disabled }: {
  channel: Channel;
  profile: ServerProfile;
  token: string;
  active: boolean;
  disabled: boolean;
}) {
  const expireSession = useSession((state) => state.expireSession);
  const [history, setHistory] = useState<History | null>(null);
  const [loading, setLoading] = useState<"latest" | "earlier" | null>(null);
  const [historyError, setHistoryError] = useState("");
  const [draft, setDraft] = useState("");
  const [sendError, setSendError] = useState("");
  const [sending, setSending] = useState(false);
  const [previousAttempt, setPreviousAttempt] = useState<SendMessageRequest | null>(null);
  const historyInFlight = useRef(false);
  const sendInFlight = useRef(false);
  const viewport = useRef<HTMLDivElement>(null);
  const scrollTarget = useRef<ScrollTarget | null>(null);
  const bytes = messageBytes(draft);

  const load = useCallback(async (before?: string) => {
    if (historyInFlight.current) return;
    historyInFlight.current = true;
    setLoading(before === undefined ? "latest" : "earlier");
    setHistoryError("");
    try {
      const page = await readMessages(profile, token, channel.id, { before });
      scrollTarget.current = before !== undefined && viewport.current
        ? { height: viewport.current.scrollHeight, top: viewport.current.scrollTop }
        : "bottom";
      setHistory((previous) => ({
        messages: before === undefined
          ? replaceLatest(previous?.messages ?? [], page)
          : mergeMessages(previous?.messages ?? [], page.messages),
        nextBefore: page.next_before,
      }));
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        await expireSession(token);
      } else {
        setHistoryError(chatError(error, "Не удалось загрузить сообщения. Повторите запрос."));
      }
    } finally {
      historyInFlight.current = false;
      setLoading(null);
    }
  }, [channel.id, expireSession, profile, token]);

  useEffect(() => {
    if (!active) return;
    const queued = window.setTimeout(() => { void load(); }, 0);
    return () => window.clearTimeout(queued);
  }, [active, load]);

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
    setSendError("");
    try {
      const message = await sendMessage(profile, token, channel.id, request);
      setPreviousAttempt(null);
      setDraft("");
      scrollTarget.current = "bottom";
      setHistory((previous) => ({
        messages: mergeMessages(previous?.messages ?? [], [message]),
        nextBefore: previous?.nextBefore ?? null,
      }));
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        await expireSession(token);
      } else {
        if (error instanceof HttpError && error.status === 409) setPreviousAttempt(null);
        setSendError(chatError(error, "Отправка не подтверждена. Повторите её с тем же текстом."));
      }
    } finally {
      sendInFlight.current = false;
      setSending(false);
    }
  }

  return (
    <section className="chat-panel" hidden={!active} aria-labelledby={`chat-${channel.id}`}>
      <header className="chat-header">
        <h1 id={`chat-${channel.id}`}><Hash size={21} aria-hidden="true" />{channel.name}</h1>
        <Button variant="ghost" disabled={disabled || loading !== null} onClick={() => load()}>
          <RefreshCw size={16} aria-hidden="true" /> Обновить
        </Button>
      </header>

      <div className="chat-history" ref={viewport} aria-busy={loading !== null}>
        {history?.nextBefore && (
          <Button
            variant="ghost" className="chat-older" disabled={disabled || loading !== null}
            onClick={() => load(history.nextBefore ?? undefined)}
          >
            {loading === "earlier" ? "Загрузка…" : "Загрузить предыдущие"}
          </Button>
        )}
        {historyError && <p className="error" role="alert">{historyError}</p>}
        {!history && !historyError && <p className="chat-placeholder" role="status">Загружаем сообщения…</p>}
        {history && history.messages.length === 0 && (
          <p className="chat-placeholder">В этом канале пока нет сообщений.</p>
        )}
        <ol className="chat-messages">
          {history?.messages.map((message) => (
            <li key={message.id}>
              <div className="chat-message-meta">
                <strong>{message.author.display_name}</strong>
                <time dateTime={message.created_at}>{timestamp.format(new Date(message.created_at))}</time>
              </div>
              <p>{message.body}</p>
            </li>
          ))}
        </ol>
      </div>

      <form className="chat-composer" onSubmit={submit}>
        <label className="field">
          Сообщение
          <textarea
            rows={2} value={draft} disabled={disabled || sending}
            onChange={(event) => {
              setDraft(event.target.value);
              setSendError("");
            }}
          />
        </label>
        {sendError && <p className="error" role="alert">{sendError}</p>}
        <div className="chat-composer-actions">
          <span className={bytes > MAX_MESSAGE_BODY_BYTES ? "chat-limit-exceeded" : "chat-limit"}>
            {bytes} / {MAX_MESSAGE_BODY_BYTES} байт
          </span>
          <Button type="submit" disabled={disabled || sending || !canSendMessage(draft, bytes)}>
            <Send size={16} aria-hidden="true" />
            {sending ? "Отправляем…" : sendError && previousAttempt ? "Повторить отправку" : "Отправить"}
          </Button>
        </div>
      </form>
    </section>
  );
}
