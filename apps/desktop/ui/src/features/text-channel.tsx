import { ArrowDown, ArrowUp, CheckCheck, Copy, CornerDownRight, Hash, LoaderCircle, Paperclip, Pencil, Pin, PinOff, Reply, Send, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, Fragment } from "react";
import type { FormEvent, ReactNode } from "react";
import { deleteMessage, HttpError, listPins, pinMessage, readMessages, sendMessage, setMessageReaction, unpinMessage, updateMessage } from "../api/client";
import type { ChatConnection } from "../api/realtime";
import { Button } from "../components/ui/button";
import { showToast } from "../components/ui/toast";
import { MAX_CHANNEL_PINS, MAX_MESSAGE_BODY_BYTES, MAX_MESSAGE_IMAGES, MAX_MESSAGE_REACTIONS } from "../generated/protocol";
import type { Channel, MemberSummary, Message, MessagePage, SendMessageRequest, ServerProfile } from "../generated/protocol";
import { useAppearanceStore } from "./appearance/appearance-store";
import { formatMessageTime } from "./appearance/time-format";
import { ChannelTimeline } from "./channel-timeline";
import { applyMessageChange, applyPinChange, canDeleteMessage, canEditMessage, canSendMessage, canUnpinMessage, continuesMessageGroup, mergeMessages, messageAttempt, messageBytes } from "./chat-model";
import type { MessageChange } from "./chat-model";
import type { ChatNotifications } from "./chat-notifications";
import { DeleteMessageDialog } from "./delete-message-dialog";
import { EmojiButton } from "./emoji-button";
import { cacheGeneration, isCachedHistory, MAX_CACHED_HISTORY_MESSAGES, readLocalCache, writeLocalCache } from "./local-cache";
import { MentionText } from "./mention-text";
import { MentionTextarea } from "./mention-textarea";
import { MessageContextMenu, shouldOpenMessageContextMenu } from "./message-context-menu";
import type { MessageContextMenuState } from "./message-context-menu";
import { draftBody, draftFromBody, mentionsUser, replaceDraft } from "./mentions";
import type { MentionDraft } from "./mentions";
import { ChatImages, checkImageFiles, copyChatImage, downloadChatImage, DraftImagePreview, encodeImage, imageFileAccept } from "./message-images";
import type { DraftImage } from "./message-images";
import { PinnedMessagesPopover } from "./pinned-messages-popover";
import { formatUnreadCount } from "./read-states";
import type { ChannelUnreadState } from "./read-states";
import { ServerAvatar } from "./server-avatar";
import type { OpenProfile } from "./profile-dialog";
import { getSessionCacheScope, useSession } from "./session";
import { formatTypingUsers, TypingSender } from "./typing";
import type { TypingTracker } from "./typing";
import { useTemporaryError } from "./use-temporary-error";

type History = { messages: Message[]; nextBefore: string | null; generation: number };
type MessageJump = { messageId: string; highlight: boolean };
type ScrollTarget = "bottom" | "unread" | { height: number; top: number } | MessageJump;
const date = new Intl.DateTimeFormat("ru", { dateStyle: "long" });
const dayAndMonth = new Intl.DateTimeFormat("ru", { day: "numeric", month: "long" });
const RECONCILE_INTERVAL = 20_000;
const BOTTOM_THRESHOLD = 72;
const MAX_UNREAD_JUMP_PAGES = 50;
const MAX_MESSAGE_JUMP_PAGES = 50;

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

export type TextChannelDraft = {
  draft: MentionDraft;
  images: DraftImage[];
  replyId?: string;
};
export type TextChannelJump = { messageId: string; nonce: number };

export function TextChannel({ channel, profile, token, members, readState, onMarkRead, onLiveReadingChange, drafts, active, disabled, connection, notifications, typing, toolbar, openProfile, jumpTarget, onJumpConsumed }: {
  channel: Channel;
  profile: ServerProfile;
  token: string;
  members?: ReadonlyMap<string, MemberSummary>;
  readState?: ChannelUnreadState;
  onMarkRead: (channelId: string, seq: bigint, immediate?: boolean) => void;
  onLiveReadingChange: (channelId: string, reading: boolean) => void;
  drafts?: Map<string, TextChannelDraft>;
  active: boolean;
  disabled: boolean;
  connection: ChatConnection;
  notifications: ChatNotifications;
  typing: TypingTracker;
  toolbar: ReactNode;
  openProfile: OpenProfile;
  jumpTarget?: TextChannelJump;
  onJumpConsumed: (nonce: number) => void;
}) {
  const expireSession = useSession((state) => state.expireSession);
  const self = useSession((state) => state.data?.user);
  const timeFormat = useAppearanceStore((state) => state.config.timeFormat);
  const messageStyle = useAppearanceStore((state) => state.config.messageStyle);
  const compactStyle = messageStyle === "compact";
  const mentionMembers = useMemo(() => Array.from(members?.values() ?? []), [members]);
  const mentionsByNickname = useMemo(() => {
    const directory = new Map<string, MemberSummary>();
    for (const member of mentionMembers) {
      if (member.nickname) directory.set(member.nickname, member);
    }
    return directory;
  }, [mentionMembers]);
  const [history, setHistory] = useState<History | null>(null);
  const [validatingCachedHistory, setValidatingCachedHistory] = useState(false);
  const [checking, setChecking] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [draft, setDraft] = useState<MentionDraft>(() => drafts?.get(channel.id)?.draft ?? { text: "", mentions: [] });
  const [images, setImages] = useState<DraftImage[]>(() => drafts?.get(channel.id)?.images ?? []);
  const [sendError, setSendError] = useTemporaryError();
  const [sending, setSending] = useState(false);
  const [sendCooldown, setSendCooldown] = useState<{ until: number; seconds: number }>();
  const [previousAttempt, setPreviousAttempt] = useState<{ request: SendMessageRequest; images: DraftImage[] }>();
  const [replyId, setReplyId] = useState<string | undefined>(() => drafts?.get(channel.id)?.replyId);
  const [editing, setEditing] = useState<{ id: string; body: MentionDraft }>();
  const [deleting, setDeleting] = useState<Message>();
  const [contextMenu, setContextMenu] = useState<MessageContextMenuState>();
  const closeContextMenu = useCallback(() => setContextMenu(undefined), []);
  const [deleteError, setDeleteError] = useTemporaryError();
  const [actionError, setActionError] = useTemporaryError();
  const [copied, setCopied] = useState(false);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());
  const [pinsOpen, setPinsOpen] = useState(false);
  const [pins, setPins] = useState<Message[]>([]);
  const [pinsLoading, setPinsLoading] = useState(false);
  const [pinsError, setPinsError] = useState("");
  const pinsFresh = useRef<number | undefined>(undefined);
  const pinsEpoch = useRef(0);
  const [pinActionError, setPinActionError] = useTemporaryError();
  const [timeline] = useState(() => new ChannelTimeline());
  const [typingSender] = useState(() => new TypingSender(
    channel.id,
    (id) => connection.sendTypingStart(id),
    (id) => connection.sendTypingStop(id),
  ));
  const typingUserIds = useSyncExternalStore(
    typing.subscribe,
    () => typing.getChannelUsers(channel.id),
  );
  const typingSegments = useMemo(
    () => formatTypingUsers(typingUserIds, members, self?.id),
    [members, self?.id, typingUserIds],
  );
  const hasTyping = typingSegments !== null;
  const unreadCount = readState?.unreadCount ?? 0;
  const lastReadSeq = readState?.lastReadSeq ?? 0n;
  const latestReadStateSeq = readState?.latestSeq ?? 0n;
  const serverFirstUnreadSeq = readState?.firstUnreadSeq ?? null;
  const [prevActive, setPrevActive] = useState(active);
  const [visitAnchorSeq, setVisitAnchorSeq] = useState<bigint | null>(
    () => (active && unreadCount > 0 ? lastReadSeq : null),
  );
  if (active !== prevActive) {
    setPrevActive(active);
    if (active) {
      setVisitAnchorSeq(unreadCount > 0 ? lastReadSeq : null);
    } else if (unreadCount === 0) {
      setVisitAnchorSeq(null);
    }
  } else if (active && unreadCount > 0 && visitAnchorSeq !== lastReadSeq) {
    setVisitAnchorSeq(lastReadSeq);
  }
  const [jumpDirection, setJumpDirection] = useState<"up" | "down" | null>(null);
  const [jumpingToUnread, setJumpingToUnread] = useState(false);
  const hasSeenUnreadStart = useRef(false);
  const unreadDividerRef = useRef<HTMLDivElement>(null);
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
  const historyVersion = useRef<string | undefined>(undefined);
  const cacheChecked = useRef(false);
  const scrollTarget = useRef<ScrollTarget | null>(null);
  const savedScrollTop = useRef<number | null>(null);
  const atBottomRef = useRef(true);
  const wasActive = useRef(active);
  const activeRef = useRef(active);
  const needsFullRefreshRef = useRef(false);
  const jumpHighlight = useRef<Animation | null>(null);
  const body = draftBody(draft);
  const bytes = messageBytes(body);
  const tooLarge = bytes > MAX_MESSAGE_BODY_BYTES;
  const replyTarget = history?.messages.find((message) => message.id === replyId);
  const editingId = history?.messages.find((message) => message.id === editing?.id)?.id;
  const resolveAuthor = (author: Message["author"]) => members?.get(author.id) ?? (self?.id === author.id ? self : author);

  const unreadAnchor = useMemo(() => {
    const messages = history?.messages;
    if (!messages || messages.length === 0) {
      return { loaded: false, messageId: undefined as string | undefined };
    }
    const oldestLoadedSeq = BigInt(messages[0].seq);
    if (unreadCount > 0) {
      if (history.nextBefore !== null && serverFirstUnreadSeq !== null && serverFirstUnreadSeq < oldestLoadedSeq) {
        return { loaded: false, messageId: undefined };
      }
      const match = messages.find(
        (message) => BigInt(message.seq) > lastReadSeq && message.author.id !== self?.id && message.kind !== "pin_notice",
      );
      return { loaded: true, messageId: match?.id };
    }
    if (visitAnchorSeq !== null) {
      const match = messages.find(
        (message) => BigInt(message.seq) > visitAnchorSeq && message.author.id !== self?.id && message.kind !== "pin_notice",
      );
      return { loaded: match !== undefined, messageId: match?.id };
    }
    return { loaded: false, messageId: undefined };
  }, [history, lastReadSeq, self?.id, serverFirstUnreadSeq, unreadCount, visitAnchorSeq]);

  const latestAvailableSeq = useMemo(() => {
    const loadedLastSeq = history && history.messages.length > 0
      ? BigInt(history.messages[history.messages.length - 1].seq)
      : 0n;
    return loadedLastSeq > latestReadStateSeq ? loadedLastSeq : latestReadStateSeq;
  }, [history, latestReadStateSeq]);

  useEffect(() => {
    if (!drafts) return;
    if (draft.text.length === 0 && draft.mentions.length === 0 && images.length === 0 && replyId === undefined) {
      drafts.delete(channel.id);
    } else {
      drafts.set(channel.id, { draft, images, replyId });
    }
  }, [channel.id, draft, drafts, images, replyId]);

  useEffect(() => {
    activeRef.current = active;
    if (!active) typingSender.stop();
  }, [active, typingSender]);

  useEffect(() => connection.subscribeDetach(() => {
    typingSender.reset();
    pinsEpoch.current += 1;
    pinsFresh.current = undefined;
  }), [connection, typingSender]);

  useEffect(() => {
    return () => { typingSender.stop(); };
  }, [typingSender]);

  useEffect(() => {
    if (!active) return;
    const stopTyping = () => typingSender.stop();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") stopTyping();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", stopTyping);
    window.addEventListener("beforeunload", stopTyping);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", stopTyping);
      window.removeEventListener("beforeunload", stopTyping);
    };
  }, [active, typingSender]);

  useEffect(() => {
    hasSeenUnreadStart.current = false;
  }, [active, visitAnchorSeq]);

  const markChannelReadNow = useCallback(() => {
    if (latestAvailableSeq > 0n) {
      onMarkRead(channel.id, latestAvailableSeq, true);
    }
    setVisitAnchorSeq(null);
    setJumpDirection(null);
    hasSeenUnreadStart.current = false;
  }, [channel.id, latestAvailableSeq, onMarkRead]);

  const evaluateUnreadViewport = useCallback(() => {
    const element = viewport.current;
    if (!active || !element || !history || validatingCachedHistory) {
      onLiveReadingChange(channel.id, false);
      return;
    }
    const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight <= BOTTOM_THRESHOLD;
    const windowActive = document.visibilityState === "visible" && document.hasFocus();
    onLiveReadingChange(channel.id, windowActive && nearBottom && unreadCount === 0);

    if (unreadCount === 0) {
      setJumpDirection(null);
      return;
    }
    if (!unreadAnchor.loaded) {
      setJumpDirection("up");
      return;
    }
    const divider = unreadDividerRef.current;
    if (!divider || !unreadAnchor.messageId) {
      return;
    }
    const elRect = element.getBoundingClientRect();
    const divRect = divider.getBoundingClientRect();
    const isAbove = divRect.bottom < elRect.top + 8;
    const isBelow = divRect.top > elRect.bottom - 8;
    const isVisible = !isAbove && !isBelow;

    if (isVisible) {
      hasSeenUnreadStart.current = true;
      setJumpDirection(null);
    } else if (isBelow) {
      setJumpDirection("down");
    } else if (!hasSeenUnreadStart.current) {
      setJumpDirection("up");
    } else {
      setJumpDirection(null);
    }

    if (windowActive && nearBottom && hasSeenUnreadStart.current && latestAvailableSeq > lastReadSeq) {
      onMarkRead(channel.id, latestAvailableSeq, true);
    }
  }, [
    active, channel.id, history, lastReadSeq, latestAvailableSeq,
    onLiveReadingChange, onMarkRead, unreadAnchor.loaded, unreadAnchor.messageId, unreadCount, validatingCachedHistory,
  ]);

  useEffect(() => {
    const scope = new AbortController();
    lifetime.current = scope;
    return () => {
      scope.abort();
      jumpHighlight.current?.cancel();
    };
  }, []);

  useEffect(() => {
    if (!sendCooldown) return;
    const { until, seconds } = sendCooldown;
    const delay = Math.max(0, until - performance.now() - (seconds - 1) * 1000);
    const timer = window.setTimeout(() => {
      const remaining = Math.ceil((until - performance.now()) / 1000);
      setSendCooldown(remaining > 0 ? { until, seconds: remaining } : undefined);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [sendCooldown]);

  const append = useCallback((
    messages: Message[], initial?: MessagePage, rewind?: string, changes: readonly MessageChange[] = [],
    generation = cacheGeneration(),
  ) => {
    if (!initial && rewind === undefined && messages.length === 0) return;
    if (initial) oldestCursor.current = initial.next_before;
    const element = viewport.current;
    if (initial || (element && element.scrollHeight - element.scrollTop - element.clientHeight < BOTTOM_THRESHOLD)) {
      scrollTarget.current = "bottom";
    }
    setHistory((previous) => {
      const current = initial ? [] : previous?.messages ?? [];
      const kept = rewind === undefined ? current : current.filter((message) => BigInt(message.seq) <= BigInt(rewind));
      return {
        messages: changes.reduce(applyMessageChange, mergeMessages(kept, messages)),
        nextBefore: initial ? initial.next_before : previous?.nextBefore ?? null,
        generation,
      };
    });
  }, []);

  useEffect(() => {
    const scope = getSessionCacheScope(profile, token);
    const cursor = timeline.checkpoint;
    if (!scope || !cursor || !history || validatingCachedHistory) return;
    const messages = history.messages.slice(-MAX_CACHED_HISTORY_MESSAGES);
    const nextBefore = messages.length < history.messages.length ? messages[0].seq : history.nextBefore;
    void writeLocalCache(scope, "history", channel.id, {
      messages, cursor, nextBefore, version: historyVersion.current,
    }, history.generation);
  }, [channel.id, history, profile, timeline, token, validatingCachedHistory]);

  function observeEarlierVersion(page: MessagePage) {
    if (historyVersion.current !== page.history_version) {
      historyVersion.current = undefined;
      needsFullRefreshRef.current = true;
    }
  }

  const loadEarlier = async (before: string, target?: MessageJump) => {
    const targetId = target?.messageId;
    if (historyInFlight.current) return;
    const signal = lifetime.current?.signal;
    const generation = cacheGeneration();
    historyInFlight.current = true;
    setLoadingEarlier(true);
    setHistoryError("");
    try {
      await timeline.trackChanges(async (changes) => {
        let nextBefore: string | null = before;
        const messages: Message[] = [];
        let found = false;
        let pages = 0;
        do {
          const page = await readMessages(profile, token, channel.id, { before: nextBefore, limit: 100 }, signal);
          signal?.throwIfAborted();
          observeEarlierVersion(page);
          messages.push(...page.messages);
          nextBefore = page.next_before;
          pages += 1;
          found = targetId !== undefined && page.messages.some((message) => message.id === targetId);
        } while (targetId && !found && nextBefore !== null && pages < MAX_MESSAGE_JUMP_PAGES);
        const loaded = changes.reduce(applyMessageChange, messages);
        if (target && loaded.some((message) => message.id === target.messageId)) {
          scrollTarget.current = target;
        } else {
          if (targetId) {
            setHistoryError(nextBefore !== null
              ? "Сообщение слишком далеко в истории. Загрузите более ранние сообщения вручную."
              : "Сообщение больше недоступно.");
          }
          scrollTarget.current = viewport.current
            ? { height: viewport.current.scrollHeight, top: viewport.current.scrollTop } : "bottom";
        }
        oldestCursor.current = nextBefore;
        setHistory((previous) => ({
          messages: changes.reduce(applyMessageChange, mergeMessages(previous?.messages ?? [], loaded)),
          nextBefore,
          generation,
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

  const loadEarlierUntilSeq = async (before: string, targetSeq: bigint) => {
    if (historyInFlight.current) return;
    const signal = lifetime.current?.signal;
    const generation = cacheGeneration();
    historyInFlight.current = true;
    setLoadingEarlier(true);
    setJumpingToUnread(true);
    setHistoryError("");
    try {
      await timeline.trackChanges(async (changes) => {
        let nextBefore: string | null = before;
        const messages: Message[] = [];
        let reached = false;
        let pages = 0;
        do {
          const page = await readMessages(profile, token, channel.id, { before: nextBefore, limit: 100 }, signal);
          signal?.throwIfAborted();
          observeEarlierVersion(page);
          messages.push(...page.messages);
          nextBefore = page.next_before;
          pages += 1;
          reached = page.messages.length === 0 || BigInt(page.messages[0].seq) <= targetSeq;
        } while (!reached && nextBefore !== null && pages < MAX_UNREAD_JUMP_PAGES);
        const loaded = changes.reduce(applyMessageChange, messages);
        scrollTarget.current = "unread";
        oldestCursor.current = nextBefore;
        setHistory((previous) => ({
          messages: changes.reduce(applyMessageChange, mergeMessages(previous?.messages ?? [], loaded)),
          nextBefore,
          generation,
        }));
      });
    } catch (error) {
      if (signal?.aborted) return;
      if (error instanceof HttpError && error.status === 401) {
        await expireSession(token);
      } else {
        setHistoryError(chatError(error, "Не удалось загрузить непрочитанные сообщения. Повторите запрос."));
      }
    } finally {
      historyInFlight.current = false;
      if (!signal?.aborted) {
        setLoadingEarlier(false);
        setJumpingToUnread(false);
      }
    }
  };

  function jumpToUnread() {
    if (unreadAnchor.loaded && unreadAnchor.messageId) {
      const element = viewport.current;
      const divider = unreadDividerRef.current;
      if (element && divider) {
        const top = divider.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop - 16;
        element.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
      }
      return;
    }
    if (!unreadAnchor.loaded && history?.nextBefore && serverFirstUnreadSeq !== null) {
      void loadEarlierUntilSeq(history.nextBefore, serverFirstUnreadSeq);
    }
  }

  const applyChange = useCallback((change: MessageChange) => {
    if (!timeline.change(change)) return;
    const generation = cacheGeneration();
    setHistory((previous) => previous && { ...previous, messages: applyMessageChange(previous.messages, change), generation });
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
    } else if (update.type === "ready" || update.type === "wake") {
      pinsEpoch.current += 1;
      pinsFresh.current = undefined;
      if (!activeRef.current) needsFullRefreshRef.current = true;
    }
  }), [applyChange, channel.id, connection]);

  useEffect(() => {
    if (!active) return;
    const scope = new AbortController();
    let running = false;
    let queued = false;
    let queuedRefresh = false;
    const recovered = (
      messages: Message[], initial?: MessagePage, rewind?: string, changes?: readonly MessageChange[], generation?: number,
    ) => {
      const last = messages.at(-1);
      if (last) notifications.observe(last, "history");
      append(messages, initial, rewind, changes, generation);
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
      const generation = cacheGeneration();
      try {
        if (!cacheChecked.current) {
          const identity = getSessionCacheScope(profile, token);
          const cached = identity && await readLocalCache(identity, "history", channel.id);
          scope.signal.throwIfAborted();
          cacheChecked.current = true;
          if (isCachedHistory(cached, channel.id)) {
            timeline.restoreCursor(cached.cursor);
            oldestCursor.current = cached.nextBefore;
            historyVersion.current = cached.version;
            needsFullRefreshRef.current = true;
            scrollTarget.current = "bottom";
            setValidatingCachedHistory(true);
            setHistory({ messages: timeline.applyRecentChanges(cached.messages), nextBefore: cached.nextBefore, generation });
          }
        }
        const nextBefore = oldestCursor.current;
        let earlierPagesAdded = false;
        const version = await timeline.trackChanges((changes) => timeline.syncHistory(
          (page) => readMessages(profile, token, channel.id, page.after === undefined ? page : { ...page, limit: 100 }, scope.signal),
          (messages, initial, rewind) => {
            earlierPagesAdded = !initial && rewind !== undefined && nextBefore !== oldestCursor.current;
            recovered(messages, initial, rewind, changes, generation);
          },
          scope.signal, { version: historyVersion.current, verify: refresh || needsFullRefreshRef.current, nextBefore },
        ));
        historyVersion.current = earlierPagesAdded ? undefined : version;
        needsFullRefreshRef.current = earlierPagesAdded;
        queued ||= earlierPagesAdded;
        queuedRefresh ||= earlierPagesAdded;
        setValidatingCachedHistory(false);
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
    // Initial load or catch-up when returning to the channel; full reread only if WS recovered while inactive.
    const first = window.setTimeout(() => { if (!running) void sync(needsFullRefreshRef.current); }, 0);
    // Fallback polling runs only while WebSocket is degraded or initial history has not loaded yet.
    const periodic = window.setInterval(() => {
      if (!running && (connection.getStatus() !== "ready" || !timeline.initialized)) {
        void sync(connection.getStatus() !== "ready");
      }
    }, RECONCILE_INTERVAL);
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
    let queued = false;
    async function refreshPins(force = false) {
      const generation = cacheGeneration();
      if (!force && connection.getStatus() === "ready" && pinsFresh.current === generation) return;
      if (running) {
        queued ||= force;
        return;
      }
      running = true;
      const epoch = pinsEpoch.current;
      setPinsLoading(true);
      setPinsError("");
      try {
        await timeline.trackChanges(async (changes) => {
          const snapshot = await listPins(profile, token, channel.id, scope.signal);
          scope.signal.throwIfAborted();
          setPins(changes.reduce(applyPinChange, snapshot));
          if (epoch === pinsEpoch.current && connection.getStatus() === "ready") pinsFresh.current = generation;
        });
      } catch (error) {
        if (scope.signal.aborted) return;
        if (error instanceof HttpError && error.status === 401) void expireSession(token);
        else setPinsError(chatError(error, "Не удалось загрузить закреплённые сообщения."));
      } finally {
        running = false;
        if (!scope.signal.aborted) {
          setPinsLoading(false);
          if (queued) {
            queued = false;
            void refreshPins(true);
          }
        }
      }
    }
    const unsubscribe = connection.subscribe((update) => {
      if (update.type === "ready" || update.type === "wake") void refreshPins(true);
    });
    const first = window.setTimeout(() => void refreshPins(), 0);
    const periodic = window.setInterval(() => {
      if (connection.getStatus() !== "ready") void refreshPins();
    }, RECONCILE_INTERVAL);
    return () => {
      scope.abort();
      unsubscribe();
      window.clearTimeout(first);
      window.clearInterval(periodic);
    };
  }, [active, channel.id, connection, expireSession, pinsOpen, profile, timeline, token]);

  useLayoutEffect(() => {
    const becameActive = active && !wasActive.current;
    wasActive.current = active;
    const element = viewport.current;
    const target = scrollTarget.current;
    if (!active || !element) return;
    if (target) {
      scrollTarget.current = null;
      if (target === "bottom") {
        element.scrollTop = element.scrollHeight;
      } else if (target === "unread") {
        const divider = unreadDividerRef.current;
        if (divider) {
          const top = divider.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop - 16;
          element.scrollTop = Math.max(0, top);
        } else {
          element.scrollTop = 0;
        }
      } else if ("messageId" in target) {
        focusMessage(target.messageId, target.highlight);
      } else {
        element.scrollTop = target.top + element.scrollHeight - target.height;
      }
      savedScrollTop.current = element.scrollTop;
      atBottomRef.current = element.scrollHeight - element.scrollTop - element.clientHeight <= BOTTOM_THRESHOLD;
    } else if (becameActive && savedScrollTop.current !== null) {
      element.scrollTop = savedScrollTop.current;
      atBottomRef.current = element.scrollHeight - element.scrollTop - element.clientHeight <= BOTTOM_THRESHOLD;
    }
    const frame = window.requestAnimationFrame(evaluateUnreadViewport);
    return () => window.cancelAnimationFrame(frame);
  }, [active, evaluateUnreadViewport, history, sending]);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!active || !hasTyping || !atBottomRef.current || !element) return;
    element.scrollTop = element.scrollHeight;
    savedScrollTop.current = element.scrollTop;
  }, [active, hasTyping]);

  useEffect(() => {
    if (!active) {
      onLiveReadingChange(channel.id, false);
      return;
    }
    const element = viewport.current;
    const onCheck = () => {
      if (element) {
        savedScrollTop.current = element.scrollTop;
        atBottomRef.current = element.scrollHeight - element.scrollTop - element.clientHeight <= BOTTOM_THRESHOLD;
      }
      evaluateUnreadViewport();
    };
    element?.addEventListener("scroll", onCheck, { passive: true });
    window.addEventListener("focus", onCheck);
    window.addEventListener("blur", onCheck);
    document.addEventListener("visibilitychange", onCheck);
    const observer = typeof ResizeObserver === "function" && element
      ? new ResizeObserver(onCheck)
      : undefined;
    if (observer && element) observer.observe(element);
    const frame = window.requestAnimationFrame(onCheck);
    return () => {
      window.cancelAnimationFrame(frame);
      element?.removeEventListener("scroll", onCheck);
      window.removeEventListener("focus", onCheck);
      window.removeEventListener("blur", onCheck);
      document.removeEventListener("visibilitychange", onCheck);
      observer?.disconnect();
      onLiveReadingChange(channel.id, false);
    };
  }, [active, channel.id, evaluateUnreadViewport, onLiveReadingChange]);

  useEffect(() => {
    if (!active || (unreadCount === 0 && visitAnchorSeq === null)) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (pinsOpen || editing || deleting || contextMenu) return;
      if (document.querySelector("dialog[open], .profile-popover, .emoji-popover, .mention-popup, .voice-quick-popover, .message-context-menu")) {
        return;
      }
      markChannelReadNow();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, contextMenu, deleting, editing, markChannelReadNow, pinsOpen, unreadCount, visitAnchorSeq]);

  useLayoutEffect(() => {
    if (composerCursor.current !== null) {
      composer.current?.setSelectionRange(composerCursor.current, composerCursor.current);
      composerCursor.current = null;
    }
  }, [draft]);

  function focusMessage(id: string, highlight = false) {
    const element = document.getElementById(`message-${id}`);
    if (!element) return;
    element.focus({ preventScroll: true });
    element.scrollIntoView({ block: "center" });
    if (highlight) {
      jumpHighlight.current?.cancel();
      const color = "color-mix(in srgb, var(--server-accent) 24%, var(--server-surface))";
      jumpHighlight.current = element.animate([
        { backgroundColor: color },
        { backgroundColor: color, offset: 0.6 },
        {},
      ], { duration: 500, easing: "ease-out" });
    }
  }

  function jumpToMessage(id: string, highlight = false) {
    if (history?.messages.some((message) => message.id === id)) focusMessage(id, highlight);
    else if (history?.nextBefore) void loadEarlier(history.nextBefore, { messageId: id, highlight });
    else setHistoryError("Сообщение больше недоступно.");
  }

  const lastSearchJump = useRef<number | null>(null);
  const runSearchJump = useEffectEvent((target: TextChannelJump) => {
    if (historyInFlight.current || lastSearchJump.current === target.nonce) return;
    lastSearchJump.current = target.nonce;
    onJumpConsumed(target.nonce);
    jumpToMessage(target.messageId, true);
  });
  useEffect(() => {
    if (active && history && !validatingCachedHistory && !loadingEarlier && jumpTarget) runSearchJump(jumpTarget);
  }, [active, history, jumpTarget, loadingEarlier, validatingCachedHistory]);

  function closePins() {
    setPinsOpen(false);
    pinsToggle.current?.focus();
  }

  async function mutateMessage(
    message: Message, mutate: (signal?: AbortSignal) => Promise<Message | void>, fallback: string,
    reportError = setActionError, formatError: (error: unknown, fallback: string) => string = chatError,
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
        reportError(formatError(error, fallback));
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
    const unpinning = Boolean(message.pinned_at);
    const operation = unpinning ? unpinMessage : pinMessage;
    void mutateMessage(message, (signal) => operation(profile, token, channel.id, message.id, signal),
      unpinning ? "Не удалось открепить сообщение." : "Не удалось закрепить сообщение.",
      reportError,
      (error, fallback) => (!unpinning && error instanceof HttpError && error.code === "INVALID_REQUEST"
        ? `В канале уже закреплено максимум ${MAX_CHANNEL_PINS} сообщений.`
        : chatError(error, fallback)));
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

  async function runImageAction(imageId: string, action: "copy" | "download") {
    setActionError("");
    try {
      if (action === "copy") {
        await copyChatImage(profile, token, imageId);
        showToast("Изображение скопировано");
      } else if (await downloadChatImage(profile, token, imageId)) {
        showToast("Изображение сохранено");
      }
    } catch {
      setActionError(action === "copy" ? "Не удалось скопировать изображение." : "Не удалось сохранить изображение.");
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
    const nextDraft = replaceDraft(draft, selectionStart, selectionEnd, emoji);
    setDraft(nextDraft);
    setSendError("");
    if (active && !disabled && !sending) {
      typingSender.notifyInput(nextDraft.text.trim().length > 0);
    }
  }

  function changeReaction(message: Message, emoji: string, active: boolean) {
    if (!self) return;
    void mutateMessage(message, (signal) => setMessageReaction(profile, token, channel.id, message.id,
      { emoji, active }, signal), "Не удалось изменить реакцию.");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || sendInFlight.current || !canSend || (sendCooldown && performance.now() < sendCooldown.until)) return;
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
      typingSender.stop();
      setImages([]);
      setDraft({ text: "", mentions: [] });
      setReplyId(undefined);
      setVisitAnchorSeq(null);
      setJumpDirection(null);
      hasSeenUnreadStart.current = false;
    } catch (error) {
      if (signal?.aborted) return;
      if (error instanceof HttpError && error.status === 401) {
        await expireSession(token);
      } else if (error instanceof HttpError && error.status === 429) {
        const delay = (error.retryAfter ?? 5) * 1000;
        setSendCooldown({ until: performance.now() + delay, seconds: Math.ceil(delay / 1000) });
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
                profile={profile} token={token}
                disabled={disabled} unpinningIds={busyIds} canJump={!!history && !loadingEarlier}
                members={members} mentionsByNickname={mentionsByNickname} self={self}
                onJump={(id) => jumpToMessage(id, true)} onUnpin={(message) => togglePin(message, setPinActionError)}
                openProfile={openProfile} close={closePins}
              />
            )}
          </div>
          {toolbar}
        </div>
      </header>

      <div className="chat-panel-body">
        {active && unreadCount > 0 && jumpDirection !== null && (
          <div className="chat-unread-jump-bar" role="region" aria-label="Навигация по непрочитанным сообщениям">
            <button
              type="button"
              className="chat-unread-jump-button"
              disabled={disabled || loadingEarlier}
              onClick={jumpToUnread}
            >
              {jumpingToUnread
                ? <LoaderCircle className="server-spinner" size={14} aria-hidden="true" />
                : jumpDirection === "up"
                  ? <ArrowUp size={14} aria-hidden="true" />
                  : <ArrowDown size={14} aria-hidden="true" />}
              <span>{jumpingToUnread ? "Загрузка…" : "К непрочитанным"}</span>
              <span className="chat-unread-jump-count">{formatUnreadCount(unreadCount)}</span>
            </button>
            <button
              type="button"
              className="chat-unread-mark-read"
              aria-label="Отметить как прочитанное"
              title="Отметить как прочитанное (Esc)"
              disabled={disabled}
              onClick={markChannelReadNow}
            >
              <CheckCheck size={14} aria-hidden="true" />
            </button>
          </div>
        )}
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
              const previous = messages[index - 1];
              const sameDay = previous && date.format(new Date(previous.created_at)) === day;
              const compact = sameDay && continuesMessageGroup(message, previous);
              const dateLabel = !sameDay && <p className="chat-day">{day === today ? `Сегодня, ${dayAndMonth.format(created)}` : day}</p>;
              const unreadDivider = message.id === unreadAnchor.messageId && (
                <div
                  id={`unread-divider-${channel.id}`}
                  ref={unreadDividerRef}
                  className="chat-unread-divider"
                  role="separator"
                  aria-label="Новые сообщения"
                >
                  <span className="chat-unread-divider-label">Новые сообщения</span>
                </div>
              );
              if (message.kind === "pin_notice") {
                return (
                  <li key={message.id}>
                    {dateLabel}
                    {unreadDivider}
                    <div
                      id={`message-${message.id}`}
                      className="chat-pin-notice"
                      tabIndex={-1}
                      onContextMenu={(event) => {
                        if (!canDeleteMessage(message, self?.id, self?.role) || disabled || busy) return;
                        if (!shouldOpenMessageContextMenu(event)) return;
                        event.preventDefault();
                        setContextMenu({ messageId: message.id, x: event.clientX, y: event.clientY });
                      }}
                    >
                      <Pin size={15} aria-hidden="true" />
                      <p>
                        <button type="button" className="profile-name-button" aria-haspopup="dialog"
                          onClick={(event) => openProfile(author.id, event.currentTarget)}>
                          {author.display_name}
                        </button>
                        {" закрепляет "}
                        {reply?.status === "available" ? (
                          <button type="button" className="chat-pin-notice-link" disabled={loadingEarlier} onClick={() => jumpToMessage(reply.id, true)}>
                            сообщение
                          </button>
                        ) : "сообщение (удалено)"}
                      </p>
                      <time dateTime={message.created_at} title={day}>{formatMessageTime(created, timeFormat)}</time>
                      {canDeleteMessage(message, self?.id, self?.role) && (
                        <div className="chat-message-actions" role="group" aria-label="Действия с оповещением о закреплении">
                          <Button type="button" variant="ghost" className="is-danger" aria-label="Удалить оповещение о закреплении"
                            title="Удалить оповещение о закреплении (Shift+клик без подтверждения)" disabled={disabled || busy} onClick={(event) => {
                              if (event.shiftKey) void removeMessage(message);
                              else {
                                setDeleteError("");
                                setDeleting(message);
                              }
                            }}>
                            <Trash2 size={15} aria-hidden="true" />
                          </Button>
                        </div>
                      )}
                    </div>
                  </li>
                );
              }
              const mentioned = self !== undefined && mentionsUser(message, self);
              return (
                <li key={message.id}>
                  {dateLabel}
                  {unreadDivider}
                  <article
                    id={`message-${message.id}`}
                    className={`chat-message${compact ? " chat-message-compact" : ""}${mentioned ? " chat-message-mentioned" : ""}`}
                    tabIndex={-1}
                    onContextMenu={(event) => {
                      const imageId = event.target instanceof Element
                        ? event.target.closest<HTMLElement>(".chat-image")?.dataset.imageId
                        : undefined;
                      if (!imageId && !shouldOpenMessageContextMenu(event)) return;
                      event.preventDefault();
                      setContextMenu({ messageId: message.id, imageId, x: event.clientX, y: event.clientY });
                    }}
                  >
                    {reply?.status === "deleted" && (
                      <div className="chat-reply is-deleted">
                        <CornerDownRight size={13} aria-hidden="true" />Оригинальное сообщение удалено
                      </div>
                    )}
                    {reply?.status === "available" && (
                      <button type="button" className="chat-reply" disabled={loadingEarlier} onClick={() => jumpToMessage(reply.id, true)}>
                        <CornerDownRight size={13} aria-hidden="true" />
                        <span><strong>{resolveAuthor(reply.author).display_name}</strong> {reply.body.trim() || "Изображение"}</span>
                      </button>
                    )}
                    {compactStyle ? (
                      <time className={compact ? "chat-message-hover-time" : "chat-message-rail-time"} dateTime={message.created_at} title={day}>
                        {formatMessageTime(created, timeFormat)}
                      </time>
                    ) : compact ? (
                      <time className="chat-message-hover-time" dateTime={message.created_at} title={day}>
                        {formatMessageTime(created, timeFormat)}
                      </time>
                    ) : (
                      <button type="button" className="profile-avatar-button" aria-haspopup="dialog"
                        aria-label={`Открыть профиль ${author.display_name}`}
                        onClick={(event) => openProfile(author.id, event.currentTarget)}>
                        <ServerAvatar user={author} />
                      </button>
                    )}
                    <div className="chat-message-body">
                      {mentioned && <span className="sr-only">Вас упомянули</span>}
                      {compact && !compactStyle && <span className="sr-only">{author.display_name}</span>}
                      {!compactStyle && (!compact || message.edited_at || pinned) && (
                        <div className="chat-message-meta">
                          {!compact && (
                            <>
                              <strong>
                                <button type="button" className="profile-name-button" aria-haspopup="dialog"
                                  onClick={(event) => openProfile(author.id, event.currentTarget)}>
                                  {author.display_name}
                                </button>
                              </strong>
                              <time dateTime={message.created_at} title={day}>{formatMessageTime(created, timeFormat)}</time>
                            </>
                          )}
                          {message.edited_at && <span className="chat-message-edited">(изменено)</span>}
                          {pinned && <span className="chat-pin-label"><Pin size={12} aria-hidden="true" />Закреплено</span>}
                        </div>
                      )}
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
                      ) : compactStyle ? (
                        <p className="chat-message-text chat-message-compact-line">
                          <strong className="chat-compact-author">
                            <button type="button" className="profile-name-button" aria-haspopup="dialog"
                              onClick={(event) => openProfile(author.id, event.currentTarget)}>
                              {author.display_name}
                            </button>
                          </strong>{" "}
                          {message.body && (
                            <MentionText body={message.body} directory={mentionsByNickname} openProfile={openProfile} />
                          )}
                          {message.edited_at && <>{" "}<span className="chat-message-edited">(изменено)</span></>}
                          {pinned && <>{" "}<span className="chat-pin-label"><Pin size={12} aria-hidden="true" />Закреплено</span></>}
                        </p>
                      ) : message.body && (
                        <p className="chat-message-text">
                          <MentionText body={message.body} directory={mentionsByNickname} openProfile={openProfile} />
                        </p>
                      )}
                      <ChatImages images={message.images} profile={profile} token={token}
                        author={author} createdAt={message.created_at} />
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
          <div className="chat-composer-meta">
            <div className="chat-typing-bar" aria-live="polite" aria-atomic="true">
              {typingSegments && (
                <>
                  <span className="chat-typing-dots" aria-hidden="true">
                    <span className="chat-typing-dot" />
                    <span className="chat-typing-dot" />
                    <span className="chat-typing-dot" />
                  </span>
                  <span className="chat-typing-text">
                    {typingSegments.map((segment, index) => (
                      segment.strong
                        ? <strong key={index}>{segment.text}</strong>
                        : <Fragment key={index}>{segment.text}</Fragment>
                    ))}
                  </span>
                </>
              )}
            </div>
            <p className="chat-composer-status" role="status">
              {sending && <><LoaderCircle className="server-spinner" size={13} aria-hidden="true" />Отправляем…</>}
              {copied && <span>Текст скопирован</span>}
            </p>
          </div>
          {actionError && <p className="error" role="alert">{actionError}</p>}
          {sendError && <p className="error" role="alert">{sendError}</p>}
          {sendCooldown && (
            <p id={`chat-send-cooldown-${channel.id}`} className="error" role="status">
              Слишком много сообщений. До следующей отправки: {sendCooldown.seconds} с.
            </p>
          )}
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
              aria-invalid={tooLarge} aria-describedby={[
                tooLarge && `chat-size-error-${channel.id}`,
                sendCooldown && `chat-send-cooldown-${channel.id}`,
              ].filter(Boolean).join(" ") || undefined}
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
                if (active && !disabled && !sending) {
                  typingSender.notifyInput(body.text.trim().length > 0);
                }
              }}
            />
            {active && <EmojiButton label="Эмодзи" className="composer-emoji" disabled={disabled || sending} onSelect={insertEmoji} />}
            <Button
              type="submit" className="composer-send" aria-label={sendLabel} title={sendLabel}
              disabled={disabled || sending || !!sendCooldown || !canSend}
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
      {active && contextMenu && (() => {
        const target = history?.messages.find((message) => message.id === contextMenu.messageId);
        if (!target) return null;
        const busy = busyIds.has(target.id);
        const pinned = Boolean(target.pinned_at);
        const isNotice = target.kind === "pin_notice";
        const image = target.images?.find(({ id }) => id === contextMenu.imageId);
        return (
          <MessageContextMenu
            message={target}
            x={contextMenu.x}
            y={contextMenu.y}
            canReact={!isNotice && !disabled && !busy && (target.reactions?.length ?? 0) < MAX_MESSAGE_REACTIONS}
            canReply={!isNotice && !disabled && !sending}
            canCopy={!isNotice && Boolean(target.body.trim())}
            canPin={!isNotice && !disabled && !busy && (!pinned || canUnpinMessage(target, self?.id, self?.role))}
            canEdit={!isNotice && !disabled && !busy && editingId === undefined && canEditMessage(target, self?.id)}
            canDelete={!disabled && !busy && canDeleteMessage(target, self?.id, self?.role)}
            imageActions={image && {
              copy: () => { void runImageAction(image.id, "copy"); },
              download: () => { void runImageAction(image.id, "download"); },
            }}
            onReact={(emoji) => changeReaction(target, emoji, true)}
            onReply={() => {
              setReplyId(target.id);
              setSendError("");
              composer.current?.focus();
            }}
            onCopy={() => { void copyMessage(target); }}
            onTogglePin={() => togglePin(target)}
            onEdit={() => {
              setActionError("");
              setEditing({ id: target.id, body: draftFromBody(target.body, mentionsByNickname) });
            }}
            onDelete={(skipConfirm) => {
              if (skipConfirm) {
                void removeMessage(target);
              } else {
                setDeleteError("");
                setDeleting(target);
              }
            }}
            close={closeContextMenu}
          />
        );
      })()}
    </section>
  );
}
