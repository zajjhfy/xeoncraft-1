const webLinks = /(?<![\p{L}\p{N}_@./:-])(?:https?:\/\/|www\.(?=[\p{L}\p{N}]))[^\s<>"'\x60“”‘’«»]+/giu;
const closingPairs: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };

function trimLink(candidate: string): string {
  let end = candidate.length;
  const unmatched = new Map<string, number>();
  while (end > 0) {
    const last = candidate[end - 1];
    if (/[.,;:!?…]/u.test(last)) {
      end--;
      continue;
    }
    const opening = closingPairs[last];
    if (!opening) break;
    let balance = unmatched.get(last);
    if (balance === undefined) {
      balance = 0;
      for (let index = 0; index < end; index++) {
        if (candidate[index] === last) balance++;
        else if (candidate[index] === opening) balance--;
      }
    }
    if (balance <= 0) break;
    unmatched.set(last, balance - 1);
    end--;
  }
  return candidate.slice(0, end);
}

export function splitMessageLinks(body: string): Array<string | { text: string; url: string }> {
  const parts: Array<string | { text: string; url: string }> = [];
  let offset = 0;
  for (const match of body.matchAll(webLinks)) {
    const text = trimLink(match[0]);
    let url: URL;
    try {
      url = new URL(/^www\./i.test(text) ? `https://${text}` : text);
    } catch {
      continue;
    }
    if (!url.hostname || url.username || url.password) continue;
    if (match.index > offset) parts.push(body.slice(offset, match.index));
    parts.push({ text, url: url.href });
    offset = match.index + text.length;
  }
  if (offset < body.length) parts.push(body.slice(offset));
  return parts;
}
