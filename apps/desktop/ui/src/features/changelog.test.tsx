import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import markdown from "virtual:changelog";
import { compareSemver, normalizeVersion, parseChangelog, parseReleaseNotesBody } from "./changelog";
import { ChangelogContent } from "./changelog-content";

describe("release notes", () => {
  it("loads the root file through Vite", () => {
    expect(parseChangelog(markdown)).toContainEqual(expect.objectContaining({ version: "0.9.5" }));
  });

  it("skips drafts, invalid and empty releases and normalizes CRLF and version prefixes", () => {
    const releases = parseChangelog([
      "# Changes", "## [Unreleased]", "- Future", "## [1.0.0]", "### Empty", "* ",
      "## [v0.9.6-rc.2] - 2026-12-24", "### Чат", "- **Текст**", "* `code`", "### Empty",
      "## [bad]", "invalid", "## [0.9.5]", "Plain text",
    ].join("\r\n"));
    expect(releases).toEqual([
      { version: "0.9.6-rc.2", date: "2026-12-24", sections: [
        { heading: "Чат", items: ["**Текст**", "`code`"] },
      ] },
      { version: "0.9.5", sections: [{ paragraphs: ["Plain text"], items: [] }] },
    ]);
  });

  it("preserves the order of paragraphs, headings and lists", () => {
    expect(parseReleaseNotesBody("One\nline\n\nTwo\n### More\n* Item\n- Next\n\nAfter")).toEqual([
      { items: [], paragraphs: ["One line", "Two"] },
      { heading: "More", items: ["Item", "Next"] },
      { items: [], paragraphs: ["After"] },
    ]);
    expect(parseReleaseNotesBody("  \n ### Empty\n\n - ")).toEqual([]);
  });

  it("renders a plain fallback and escapes HTML even inside formatting", () => {
    const render = (text: string) => renderToStaticMarkup(
      <ChangelogContent sections={parseReleaseNotesBody(text)} />,
    );
    expect(render("Xeoncraft v1.0.0 для Windows.")).toContain("<p>Xeoncraft v1.0.0 для Windows.</p>");
    const html = render("### **Новое**\n- **<script>** `<img onerror=alert()>` <iframe>");
    expect(html).toContain("<h3><strong>Новое</strong></h3>");
    expect(html).toContain("<li><strong>&lt;script&gt;</strong> <code>&lt;img onerror=alert()&gt;</code> &lt;iframe&gt;</li>");
    expect(html).not.toMatch(/<(script|img|iframe)|###|\*\*|`/);
  });

  it("orders SemVer prereleases, numbers and stable versions", () => {
    const versions = ["0.9.9", "0.9.10-alpha", "0.9.10-alpha.2", "0.9.10-alpha.10",
      "0.9.10-alpha.x", "0.9.10-rc.1", "v0.9.10", "0.10.0", "1.0.0"];
    expect([...versions].reverse().sort(compareSemver)).toEqual(versions);
    expect(compareSemver("v1.0.0", "1.0.0")).toBe(0);
    for (const invalid of ["0.9", "01.2.3", "0.9.5-01", "v0.9.5-rc..2"]) {
      expect(normalizeVersion(invalid)).toBeUndefined();
    }
  });
});
