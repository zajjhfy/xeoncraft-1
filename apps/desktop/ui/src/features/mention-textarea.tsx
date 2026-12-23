import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ComponentPropsWithoutRef, KeyboardEvent, RefObject } from "react";
import type { MemberSummary } from "../generated/protocol";
import { activeMention, insertMention, mentionCandidates, updateDraft } from "./mentions";
import type { MentionDraft } from "./mentions";
import { ServerAvatar } from "./server-avatar";

type Props = Omit<ComponentPropsWithoutRef<"textarea">, "value" | "onChange" | "onSelect" | "onBlur"> & {
  value: MentionDraft;
  members: readonly MemberSummary[];
  onValueChange: (value: MentionDraft) => void;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  focusOnMount?: boolean;
};

export function MentionTextarea({ value, members, onValueChange, inputRef, focusOnMount, onKeyDown, ...props }: Props) {
  const ownInput = useRef<HTMLTextAreaElement>(null);
  const input = inputRef ?? ownInput;
  const listId = useId();
  const selectedNode = useRef<HTMLLIElement>(null);
  const nextCursor = useRef<number | null>(null);
  const [cursor, setCursor] = useState<number>();
  const [selected, setSelected] = useState(0);
  const [dismissed, setDismissed] = useState(false);

  const query = props.disabled || props.readOnly || dismissed || cursor === undefined
    ? undefined : activeMention(value.text, cursor);
  const range = query && !value.mentions.some((mention) => mention.start <= query.start && query.start < mention.end)
    ? query : undefined;
  const options = range ? mentionCandidates(members, range.query) : [];
  const current = options[selected] ? selected : 0;
  const activeId = options[current]?.id;

  useEffect(() => {
    const textarea = input.current;
    if (!focusOnMount || !textarea) return;
    textarea.focus();
    const end = textarea.value.length;
    textarea.setSelectionRange(end, end);
  }, [focusOnMount, input]);

  useLayoutEffect(() => {
    if (nextCursor.current === null) return;
    input.current?.setSelectionRange(nextCursor.current, nextCursor.current);
    nextCursor.current = null;
  }, [input, value]);

  useEffect(() => {
    const option = selectedNode.current;
    const list = option?.parentElement;
    if (!option || !list) return;
    const item = option.getBoundingClientRect();
    const viewport = list.getBoundingClientRect();
    if (item.top < viewport.top) list.scrollTop += item.top - viewport.top;
    else if (item.bottom > viewport.bottom) list.scrollTop += item.bottom - viewport.bottom;
  }, [current, activeId]);

  function choose(member: MemberSummary) {
    if (!range || !member.nickname) return;
    const next = insertMention(value, range, { ...member, nickname: member.nickname });
    input.current?.focus();
    if (next.draft.text === value.text) input.current?.setSelectionRange(next.cursor, next.cursor);
    else nextCursor.current = next.cursor;
    setCursor(next.cursor);
    setDismissed(true);
    onValueChange(next.draft);
  }

  function handleKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!event.nativeEvent.isComposing && options.length > 0) {
      switch (event.key) {
        case "ArrowUp":
        case "ArrowDown": {
          event.preventDefault();
          const direction = event.key === "ArrowDown" ? 1 : -1;
          setSelected((current + direction + options.length) % options.length);
          return;
        }
        case "Tab":
          if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) break;
          event.preventDefault();
          choose(options[current]);
          return;
        case "Escape":
          event.preventDefault();
          event.stopPropagation();
          setDismissed(true);
          return;
      }
    }
    onKeyDown?.(event);
  }

  return (
    <div className="mention-field">
      {options.length > 0 && (
        <div className="mention-popup">
          <div className="mention-heading" id={`${listId}-heading`}>Участники</div>
          <ul id={listId} role="listbox" aria-labelledby={`${listId}-heading`}>
            {options.map((member, index) => (
              <li
                key={member.id} id={`${listId}-${index}`} role="option" aria-selected={current === index}
                ref={current === index ? selectedNode : undefined}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(member)}
              >
                <ServerAvatar user={member} />
                <span className="truncate">{member.display_name}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <textarea
        {...props}
        ref={input}
        value={value.text}
        aria-autocomplete="list"
        aria-controls={options.length > 0 ? listId : undefined}
        aria-activedescendant={options.length > 0 ? `${listId}-${current}` : undefined}
        onChange={(event) => {
          setSelected(0);
          setDismissed(false);
          setCursor(event.currentTarget.selectionStart);
          onValueChange(updateDraft(value, event.currentTarget.value, event.currentTarget.selectionStart));
        }}
        onSelect={(event) => {
          const { selectionStart, selectionEnd } = event.currentTarget;
          const next = selectionStart === selectionEnd ? selectionStart : undefined;
          if (next === cursor) return;
          setCursor(next);
          setSelected(0);
          setDismissed(false);
        }}
        onBlur={() => setCursor(undefined)}
        onKeyDown={handleKey}
      />
    </div>
  );
}
