import english from "emojibase-data/en/compact.json";
import shortcodes from "emojibase-data/en/shortcodes/github.json";
import russian from "emojibase-data/ru/compact.json";
import { Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

const groups = ["Смайлы", "Люди", "Оттенки кожи", "Животные и природа", "Еда и напитки",
  "Путешествия", "Спорт и занятия", "Предметы", "Символы", "Флаги"];
const pageSize = 120;
const englishByCode = new Map(english.map((emoji) => [emoji.hexcode, emoji]));

function normalize(text: string) {
  return text.toLowerCase().replaceAll("ё", "е").replace(/[_:]/g, " ").trim();
}

const catalog = russian.flatMap((emoji) => {
  if (emoji.group === undefined || emoji.group === 2) return [];
  const translation = englishByCode.get(emoji.hexcode);
  const aliases = shortcodes[emoji.hexcode] ?? [];
  const entries = [emoji, ...(emoji.skins ?? [])];
  return entries.map(({ unicode, label }) => ({
    unicode, label, group: emoji.group,
    search: normalize([unicode, label, emoji.label, ...(emoji.tags ?? []), translation?.label,
      ...(translation?.tags ?? []), ...[aliases].flat()].join(" ")),
  }));
});

export default function EmojiPicker({ onSelect }: { onSelect: (emoji: string) => void }) {
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState("");
  const [limit, setLimit] = useState(pageSize);
  useEffect(() => { search.current?.focus(); }, []);
  const results = useMemo(() => {
    const terms = normalize(query).split(/\s+/).filter(Boolean);
    return catalog.filter((emoji) => (group === "" || emoji.group === Number(group))
      && terms.every((term) => emoji.search.includes(term)));
  }, [group, query]);

  return (
    <>
      <label className="emoji-search">
        <Search size={16} aria-hidden="true" />
        <input aria-label="Поиск эмодзи" placeholder="Поиск эмодзи" value={query} ref={search}
          onChange={(event) => {
            setQuery(event.target.value);
            setGroup("");
            setLimit(pageSize);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && results[0]) {
              event.preventDefault();
              onSelect(results[0].unicode);
            }
          }} />
      </label>
      <select className="emoji-category" aria-label="Категория эмодзи" value={group} onChange={(event) => {
        setGroup(event.target.value);
        setLimit(pageSize);
      }}>
        <option value="">Все категории</option>
        {groups.map((label, index) => index !== 2 && <option key={label} value={index}>{label}</option>)}
      </select>
      <div className="emoji-results">
        {results.length === 0 && <p role="status">Эмодзи не найдены</p>}
        <div className="emoji-grid">
          {results.slice(0, limit).map(({ unicode, label }) => (
            <button type="button" key={unicode} title={label} aria-label={label} onClick={() => onSelect(unicode)}>
              {unicode}
            </button>
          ))}
        </div>
        {limit < results.length && <button type="button" className="emoji-more"
          onClick={() => setLimit((count) => count + pageSize)}>Показать ещё</button>}
      </div>
    </>
  );
}
