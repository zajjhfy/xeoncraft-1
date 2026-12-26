export interface NotesSection {
  heading?: string;
  items: string[];
  paragraphs?: string[];
}

export interface Release {
  version: string;
  date?: string;
  sections: NotesSection[];
}

export function normalizeVersion(value: string): string | undefined {
  const version = value.trim().replace(/^v/i, "");
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?$/.exec(version);
  if (!match || match[4]?.split(".").some((id) => /^0\d+$/.test(id))) return;
  return version;
}

// Compare numeric identifiers as strings to keep arbitrarily large versions exact.
function compareIdentifier(a: string, b: string) {
  const numericA = /^\d+$/.test(a);
  const numericB = /^\d+$/.test(b);
  if (numericA !== numericB) return numericA ? -1 : 1;
  if (numericA && a.length !== b.length) return a.length - b.length;
  return a === b ? 0 : a < b ? -1 : 1;
}

export function compareSemver(a: string, b: string) {
  const left = a.replace(/^v/i, "").replace("-", ".").split(".");
  const right = b.replace(/^v/i, "").replace("-", ".").split(".");
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const order = compareIdentifier(left[i], right[i]);
    if (order) return order;
  }
  // A stable version outranks its prereleases. Otherwise, a longer prefix wins.
  return left.length === 3 || right.length === 3 ? right.length - left.length : left.length - right.length;
}

export function parseReleaseNotesBody(markdown: string): NotesSection[] {
  const sections: NotesSection[] = [];
  let section: NotesSection = { items: [] };
  let paragraph = "";
  function flushParagraph() {
    if (paragraph) (section.paragraphs ??= []).push(paragraph);
    paragraph = "";
  }
  function finish(heading?: string) {
    flushParagraph();
    if (section.items.length || section.paragraphs?.length) sections.push(section);
    section = { heading, items: [] };
  }

  for (const raw of markdown.split(/\r\n?|\n/)) {
    const line = raw.trim();
    const heading = /^###(?:\s+(.+))?$/.exec(line);
    const bullet = /^[-*](?:\s+(.+))?$/.exec(line);
    if (heading) finish(heading[1]);
    else if (bullet) {
      flushParagraph();
      if (bullet[1]) section.items.push(bullet[1]);
    } else if (!line) flushParagraph();
    else {
      // Keep paragraphs following a list in document order.
      if (section.items.length) finish();
      paragraph = paragraph ? paragraph + " " + line : line;
    }
  }
  finish();
  return sections;
}

export function parseChangelog(markdown: string): Release[] {
  const releases: Release[] = [];
  for (const block of markdown.replace(/\r\n?/g, "\n").split(/^##[ \t]+/m).slice(1)) {
    const [header, ...lines] = block.split("\n");
    const match = /^\[([^\]]+)\](?:\s+-\s+(\d{4}-\d{2}-\d{2}))?$/.exec(header.trimEnd());
    if (!match) continue;
    const version = normalizeVersion(match[1]);
    if (!version) continue;
    const sections = parseReleaseNotesBody(lines.join("\n"));
    if (sections.length) releases.push({ version, date: match[2], sections });
  }
  return releases;
}
