import type { NotesSection } from "./changelog";

function inline(text: string) {
  return text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g).map((part, index) => {
    if (index % 2 === 0) return part;
    return part.startsWith("`")
      ? <code key={index}>{part.slice(1, -1)}</code>
      : <strong key={index}>{part.slice(2, -2)}</strong>;
  });
}

export function ChangelogContent({ sections }: { sections: NotesSection[] }) {
  return (
    <div className="changelog-content">
      {sections.map(({ heading, paragraphs, items }, index) => (
        <div key={index}>
          {heading && <h3>{inline(heading)}</h3>}
          {paragraphs?.map((text, i) => <p key={i}>{inline(text)}</p>)}
          {items.length > 0 && <ul>{items.map((text, i) => <li key={i}>{inline(text)}</li>)}</ul>}
        </div>
      ))}
    </div>
  );
}
