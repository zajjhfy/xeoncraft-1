import { ArrowUpRight, ChevronDown, CornerDownRight, Hash, Search, X } from "lucide-react";
import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from "react";
import { useStore } from "zustand";
import type { StoreApi } from "zustand";
import { Button } from "../components/ui/button";
import { MAX_SEARCH_FILTERS, MAX_SEARCH_QUERY_BYTES } from "../generated/protocol";
import type { Channel, MemberSummary, Message, MessageSearchQuery, MessageSearchSort, ServerProfile } from "../generated/protocol";
import { useAppearanceStore } from "./appearance/appearance-store";
import { formatShortDateTime } from "./appearance/time-format";
import { MentionText } from "./mention-text";
import { ChatImages } from "./message-images";
import type { OpenProfile } from "./profile-dialog";
import { ServerAvatar } from "./server-avatar";
import {
  activeSearchFilter, addSearchFilter, newSearchDraft, removeSearchFilterOnBackspace, searchFilterCandidates, searchHighlights,
  searchKeyAction, searchSort,
} from "./server-search-model";
import type { SearchFilter, ServerSearchDraft } from "./server-search-model";
import { useMessageSearch } from "./use-message-search";

type SearchProps = {
  profile: ServerProfile;
  token: string;
  channels: readonly Channel[];
  members?: ReadonlyMap<string, MemberSummary>;
  openProfile: OpenProfile;
  onJump: (message: Message) => void;
};

const filterTypes = [
  { kind: "author", prefix: "от:", label: "пользователь" },
  { kind: "channel", prefix: "в:", label: "канал" },
] as const;
const emptyDraft = newSearchDraft();

export function ServerSearch({ textChannelId, store, ...props }: SearchProps & {
  textChannelId?: string;
  store: StoreApi<ServerSearchDraft | null>;
}) {
  const open = useStore(store, (draft) => draft !== null);
  const anchor = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const close = (restoreFocus = false) => {
    store.setState(null, true);
    if (restoreFocus) trigger.current?.focus();
  };

  const onShortcut = useEffectEvent((event: KeyboardEvent) => {
    const action = searchKeyAction(event, {
      modal: !!document.querySelector("dialog[open]"), open: !!open, suggestions: false, textChannelId,
    });
    if (action?.type === "focus" || action?.type === "open") {
      event.preventDefault();
      event.stopPropagation();
      if (action.type === "open") store.setState(newSearchDraft(action.channelId), true);
      else if (document.activeElement === input.current) input.current?.select();
      else input.current?.focus();
    }
  });
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => onShortcut(event);
    window.addEventListener("keydown", shortcut, true);
    return () => window.removeEventListener("keydown", shortcut, true);
  }, []);

  return (
    <div className="server-search-anchor" ref={anchor}>
      <Button ref={trigger} variant="ghost" className="server-search" aria-label="Поиск по серверу"
        title="Поиск по серверу" aria-haspopup="dialog" aria-expanded={!!open} aria-controls={open ? id : undefined}
        onClick={() => open ? close(true) : store.setState(newSearchDraft(), true)}>
        <Search size={16} aria-hidden="true" /><span>Поиск по серверу</span>
      </Button>
      {open && <SearchPopover {...props} store={store} id={id} anchor={anchor} input={input} close={close} />}
    </div>
  );
}

function SearchPopover({
  profile, token, channels, members, openProfile, onJump, id, anchor, input, close, store,
}: SearchProps & {
  id: string;
  anchor: RefObject<HTMLDivElement | null>;
  input: RefObject<HTMLInputElement | null>;
  close: (restoreFocus?: boolean) => void;
  store: StoreApi<ServerSearchDraft | null>;
}) {
  const { filters, text, sort } = useStore(store) ?? emptyDraft;
  const [cursor, setCursor] = useState(text.length);
  const [dismissed, setDismissed] = useState(false);
  const [option, setOption] = useState(0);
  const [composing, setComposing] = useState(false);
  const pendingCursor = useRef<number | null>(null);
  const timeFormat = useAppearanceStore((state) => state.config.timeFormat);
  const channelMap = useMemo(() => new Map(channels.filter((channel) => channel.kind === "text")
    .map((channel) => [channel.id, channel])), [channels]);
  const mentions = useMemo(() => new Map([...members?.values() ?? []].flatMap((member) =>
    member.nickname ? [[member.nickname.toLowerCase(), member] as const] : [])), [members]);
  const activeFilters = useMemo(() => filters.filter((filter) => filter.kind !== "channel" || channelMap.has(filter.id)),
    [channelMap, filters]);
  useEffect(() => {
    if (activeFilters.length !== filters.length) {
      store.setState((current) => current?.filters === filters ? { ...current, filters: activeFilters } : current, true);
    }
  }, [activeFilters, filters, store]);

  const filterToken = activeSearchFilter(text, cursor);
  const q = text.trim();
  const filterHints = !q && activeFilters.length === 0;
  const suggestions = !dismissed && !composing && (!!filterToken || filterHints);
  const candidates = filterToken ? searchFilterCandidates(filterToken, channels, members, activeFilters) : [];
  const optionCount = filterToken ? candidates.length : filterTypes.length;
  const selected = Math.min(option, optionCount - 1);
  const channelIds = activeFilters.filter((filter) => filter.kind === "channel").map((filter) => filter.id).join(",");
  const authorIds = activeFilters.filter((filter) => filter.kind === "author").map((filter) => filter.id).join(",");
  const tooLong = new TextEncoder().encode(q).length > MAX_SEARCH_QUERY_BYTES;
  const criteria = useMemo<MessageSearchQuery | undefined>(() => {
    if (filterToken || composing || tooLong || (!q && !channelIds && !authorIds)) return undefined;
    return { q: q || undefined, channel_ids: channelIds || undefined, author_ids: authorIds || undefined, sort };
  }, [authorIds, channelIds, composing, filterToken, q, sort, tooLong]);
  const results = useMessageSearch(profile, token, criteria);

  useLayoutEffect(() => { input.current?.focus(); }, [input]);
  useLayoutEffect(() => {
    if (pendingCursor.current === null) return;
    input.current?.setSelectionRange(pendingCursor.current, pendingCursor.current);
    pendingCursor.current = null;
  }, [input, text]);
  useEffect(() => {
    if (suggestions && selected >= 0) document.getElementById(id + "-option-" + selected)?.scrollIntoView({ block: "nearest" });
  }, [id, selected, suggestions]);

  const onEscape = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    const inProfile = event.target instanceof Element && !!event.target.closest(".profile-popover");
    const action = searchKeyAction(event, {
      modal: inProfile || !!document.querySelector("dialog[open]"), open: true, suggestions,
    });
    if (action?.type === "dismiss" || action?.type === "close") {
      event.preventDefault();
      event.stopPropagation();
      if (action.type === "dismiss") setDismissed(true);
      else close(true);
    }
  });
  const onOutside = useEffectEvent((event: PointerEvent) => {
    if (!(event.target instanceof Node) || anchor.current?.contains(event.target)) return;
    if (event.target instanceof Element && event.target.closest(".profile-popover, dialog[open]")) return;
    close();
  });
  useEffect(() => {
    const escape = (event: KeyboardEvent) => onEscape(event);
    const outside = (event: PointerEvent) => onOutside(event);
    window.addEventListener("keydown", escape, true);
    document.addEventListener("pointerdown", outside);
    return () => {
      window.removeEventListener("keydown", escape, true);
      document.removeEventListener("pointerdown", outside);
    };
  }, []);

  function updateDraft(patch: Partial<ServerSearchDraft>) {
    store.setState((current) => current ? { ...current, ...patch } : current, true);
  }

  function updateText(value: string, caret: number, nextFilters = activeFilters) {
    updateDraft({ text: value, filters: nextFilters, sort: searchSort(sort, value) });
    setCursor(caret);
    setOption(0);
    setDismissed(false);
  }

  function choose(index: number) {
    if (!filterToken) {
      const value = filterTypes[index].prefix;
      updateText(value, value.length);
      pendingCursor.current = value.length;
    } else {
      const candidate = candidates[index];
      if (!candidate) return;
      const value = text.slice(0, filterToken.start) + text.slice(filterToken.end);
      updateText(value, filterToken.start, addSearchFilter(activeFilters, candidate));
      pendingCursor.current = filterToken.start;
    }
    input.current?.focus();
  }

  function keyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || composing) return;
    if (event.key === "Backspace") {
      const next = removeSearchFilterOnBackspace(activeFilters, event.currentTarget.selectionStart, event.currentTarget.selectionEnd);
      if (next !== activeFilters) {
        event.preventDefault();
        updateDraft({ filters: next });
        setDismissed(false);
        setOption(0);
      }
    } else if (suggestions && optionCount > 0 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      setOption((selected + (event.key === "ArrowDown" ? 1 : optionCount - 1)) % optionCount);
    } else if (suggestions && selected >= 0 && (event.key === "Enter" || (event.key === "Tab" && !event.shiftKey))) {
      event.preventDefault();
      choose(selected);
    } else if (event.key === "Enter") {
      event.preventDefault();
      results.submit();
    }
  }

  function filterLabel(filter: SearchFilter) {
    return filter.kind === "channel" ? channelMap.get(filter.id)?.name ?? filter.id
      : members?.get(filter.id)?.display_name ?? filter.id;
  }

  return (
    <section className="pins-popover server-search-popover" id={id} role="dialog" aria-label="Поиск по серверу">
      <div className="server-search-field">
        <Search size={16} aria-hidden="true" />
        {!!activeFilters.length && <div className="server-search-chips">
          {activeFilters.map((filter) => {
            const member = filter.kind === "author" ? members?.get(filter.id) : undefined;
            const prefix = filter.kind === "channel" ? "в:" : "от:";
            const label = filterLabel(filter);
            return (
              <span className="server-search-chip" key={filter.kind + filter.id} title={prefix + " " + label}>
                {prefix} {filter.kind === "channel" ? <Hash size={12} /> : member && <ServerAvatar user={member} />}
                <span className="truncate">{label}</span>
                <button type="button" aria-label={`Убрать фильтр ${prefix} ${label}`} onClick={() => {
                  updateDraft({ filters: activeFilters.filter((item) => item !== filter) });
                  setDismissed(false);
                  setOption(0);
                  input.current?.focus();
                }}><X size={12} aria-hidden="true" /></button>
              </span>
            );
          })}
        </div>}
        <input ref={input} type="text" role="combobox" aria-label="Поиск по серверу"
          aria-expanded={suggestions && optionCount > 0} aria-autocomplete="list"
          aria-controls={suggestions && optionCount > 0 ? id + "-options" : undefined}
          aria-activedescendant={suggestions && selected >= 0 ? id + "-option-" + selected : undefined}
          placeholder={activeFilters.length ? "Запрос" : "Поиск по серверу"} value={text}
          onChange={(event) => updateText(event.target.value, event.target.selectionStart ?? event.target.value.length)}
          onSelect={(event) => setCursor(event.currentTarget.selectionStart ?? text.length)}
          onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
          onKeyDown={keyDown} />
      </div>
      {criteria && (
        <header className="pins-popover-header server-search-results-header">
          <span role="status">{results.page && `Найдено: ${results.page.total_count}`}</span>
          <div className="field select-wrap server-search-sort">
            <select aria-label="Сортировка результатов поиска" value={sort}
              onChange={(event) => updateDraft({ sort: event.currentTarget.value as MessageSearchSort })}>
              <option value="newest">Новые</option>
              <option value="oldest">Старые</option>
              <option value="relevant" disabled={!q}>Релевантные</option>
            </select>
            <ChevronDown className="select-chevron" size={14} aria-hidden="true" />
          </div>
        </header>
      )}
      <div className="pins-popover-body server-search-body">
        {suggestions && optionCount > 0 && (
          <ul className="server-search-options" id={id + "-options"} role="listbox" aria-label="Фильтры поиска">
            {Array.from({ length: optionCount }, (_, index) => {
              const candidate = candidates[index];
              const member = candidate?.kind === "author" ? members?.get(candidate.id) : undefined;
              return (
                <li key={candidate?.id ?? filterTypes[index].kind} role="presentation">
                  <button type="button" role="option" tabIndex={-1} aria-selected={index === selected}
                    id={id + "-option-" + index} onMouseDown={(event) => event.preventDefault()} onClick={() => choose(index)}>
                    {candidate?.kind === "channel" && <Hash size={15} aria-hidden="true" />}
                    {member && <ServerAvatar user={member} />}
                    {candidate ? <span>{filterLabel(candidate)}</span>
                      : <span><strong>{filterTypes[index].prefix}</strong> {filterTypes[index].label}</span>}
                    {member?.nickname && <small>@{member.nickname}</small>}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {suggestions && filterToken && !optionCount && (
          <p className="pins-empty">{activeFilters.filter((filter) => filter.kind === filterToken.kind).length >= MAX_SEARCH_FILTERS
            ? "Достигнут лимит фильтров этого типа." : "Подходящих вариантов нет."}</p>
        )}
        {!suggestions && !criteria && !tooLong && <p className="pins-empty">Введите запрос или выберите фильтр.</p>}
        {tooLong && !suggestions && <p className="error" role="alert">Запрос слишком длинный.</p>}
        {results.error && <p className="error" role="alert">{results.error}</p>}
        {results.loading && !results.page && <p className="pins-empty" role="status">Ищем сообщения…</p>}
        {results.page?.messages.length === 0 && <p className="pins-empty">Ничего не найдено</p>}
        {results.page && results.page.messages.length > 0 && (
          <ul className="pins-list">
            {results.page.messages.map((message) => (
              <SearchResult key={message.id} message={message} channel={channelMap.get(message.channel_id)}
                profile={profile} token={token} query={q} timeFormat={timeFormat}
                members={members} mentions={mentions} openProfile={openProfile}
                jump={() => { close(); onJump(message); }} />
            ))}
          </ul>
        )}
        {results.page && results.page.next_offset !== null && (
          <button type="button" className="pin-action-button server-search-more" disabled={results.loading}
            onClick={results.loadMore}>{results.loading ? "Загружаем…" : "Показать ещё"}</button>
        )}
        {results.page?.has_more && results.page.next_offset === null && (
          <p className="pins-empty">Уточните запрос, чтобы увидеть остальные совпадения.</p>
        )}
        {results.error && !results.page && (
          <button type="button" className="pin-action-button server-search-more" onClick={results.submit}>Повторить поиск</button>
        )}
      </div>
    </section>
  );
}

function SearchResult({
  message, channel, profile, token, query, timeFormat, members, mentions, openProfile, jump,
}: Omit<SearchProps, "channels" | "onJump"> & {
  message: Message;
  channel?: Channel;
  query: string;
  timeFormat: Parameters<typeof formatShortDateTime>[1];
  mentions: ReadonlyMap<string, MemberSummary>;
  jump: () => void;
}) {
  const author = members?.get(message.author.id) ?? message.author;
  const reply = message.reply_to;
  const replyAuthor = reply?.status === "available" ? members?.get(reply.author.id) ?? reply.author : undefined;
  return (
    <li className="pin-card server-search-result">
      <div className="server-search-result-channel">
        <Hash size={14} aria-hidden="true" /><span>{channel?.name ?? "Удалённый канал"}</span>
        <button type="button" className="pin-action-button" disabled={!channel} onClick={jump}>
          <ArrowUpRight size={13} aria-hidden="true" /> Перейти
        </button>
      </div>
      <div className="server-search-result-message">
        <button type="button" className="profile-avatar-button" aria-haspopup="dialog"
          aria-label={`Открыть профиль ${author.display_name}`} onClick={(event) => openProfile(author.id, event.currentTarget)}>
          <ServerAvatar user={author} />
        </button>
        <div className="pin-card-content">
          {reply && (
            <div className={reply.status === "deleted" ? "pin-reply is-deleted" : "pin-reply"}>
              <CornerDownRight size={12} aria-hidden="true" />
              {reply.status === "deleted" ? <span>Оригинальное сообщение удалено</span>
                : <span><strong>{replyAuthor?.display_name}:</strong> {reply.body.trim() || "Изображение"}</span>}
            </div>
          )}
          <div className="pin-card-meta">
            <strong><button type="button" className="profile-name-button" aria-haspopup="dialog"
              onClick={(event) => openProfile(author.id, event.currentTarget)}>{author.display_name}</button></strong>
            <time dateTime={message.created_at}>{formatShortDateTime(new Date(message.created_at), timeFormat)}</time>
            {message.edited_at && <span className="chat-message-edited">(изменено)</span>}
          </div>
          {message.body.trim() && <p className="pin-card-text">
            <MentionText body={message.body} directory={mentions} openProfile={openProfile}
              highlights={searchHighlights(message.body, query)} />
          </p>}
          <ChatImages images={message.images} profile={profile} token={token} author={author} createdAt={message.created_at} />
        </div>
      </div>
    </li>
  );
}
