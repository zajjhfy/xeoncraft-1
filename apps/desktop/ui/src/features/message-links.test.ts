import { describe, expect, it } from "vitest";
import { splitMessageLinks } from "./message-links";

describe("message links", () => {
  it("keeps punctuation and surrounding text outside the link", () => {
    expect(splitMessageLinks("Смотри (https://example.com/wiki/Article_(name)).\nwww.example.org!")).toEqual([
      "Смотри (",
      { text: "https://example.com/wiki/Article_(name)", url: "https://example.com/wiki/Article_(name)" },
      ").\n",
      { text: "www.example.org", url: "https://www.example.org/" },
      "!",
    ]);
  });

  it("preserves mentions and query parameters within URLs", () => {
    expect(splitMessageLinks("@anna http://example.com/@anna?q=test#result")).toEqual([
      "@anna ",
      { text: "http://example.com/@anna?q=test#result", url: "http://example.com/@anna?q=test#result" },
    ]);
  });

  it("leaves non-web targets, email addresses and URLs with credentials as text", () => {
    const text = "file:///tmp/test ftp://example.com user@www.example.org https://user:pass@example.com/";
    expect(splitMessageLinks(text)).toEqual([text]);
  });
});
