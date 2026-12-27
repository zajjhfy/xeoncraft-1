import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChatImages } from "./message-images";

describe("ChatImages", () => {
  it("renders an accent-gradient loading placeholder without icon or text", () => {
    const html = renderToStaticMarkup(createElement(ChatImages, {
      images: [{ id: "img-1", width: 400, height: 300 }],
      profile: { origin: "https://xeoncraft.tech", server_id: "srv-1" },
      token: "tok-1",
      author: { id: "u-1", display_name: "Test User" },
      createdAt: "2026-01-01T00:00:00Z",
    }));

    expect(html).toContain('data-loading="true"');
    expect(html).toContain('aria-label="Загрузка изображения"');
    expect(html).not.toContain('data-loaded="true"');
    expect(html).not.toContain('data-error="true"');
    expect(html).not.toContain("<svg");
    expect(html).not.toContain("Повторить загрузку");
  });
});
