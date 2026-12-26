import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AccountProfile, Message, ServerProfile } from "../generated/protocol";
import { PinnedMessagesPopover } from "./pinned-messages-popover";

const profile: ServerProfile = {
  origin: "https://xeoncraft.tech",
  server_id: "00000000-0000-0000-0000-000000000001",
};

const baseSelf: AccountProfile = {
  id: "u-self",
  nickname: "self",
  display_name: "Антон",
  role: "member",
  status: null,
  bio: null,
};

const samplePin: Message = {
  id: "m-1",
  client_message_id: "c-1",
  channel_id: "ch-1",
  seq: "10",
  revision: "1",
  author: { id: "u-bob", display_name: "Борис" },
  body: "Привет, мир",
  images: [],
  reactions: [],
  created_at: "2026-12-23T16:24:00Z",
  pinned_at: "2026-12-24T10:00:00Z",
  pinned_by: { id: "u-self", display_name: "Антон" },
};

function renderPopover(overrides: Partial<Parameters<typeof PinnedMessagesPopover>[0]> = {}) {
  return renderToStaticMarkup(createElement(PinnedMessagesPopover, {
    id: "pins-1",
    pins: [samplePin],
    profile,
    token: "tok",
    loading: false,
    error: "",
    disabled: false,
    unpinningIds: new Set<string>(),
    canJump: true,
    members: new Map(),
    mentionsByNickname: new Map(),
    self: baseSelf,
    onJump: vi.fn(),
    onUnpin: vi.fn(),
    openProfile: vi.fn(),
    close: vi.fn(),
    ...overrides,
  }));
}

describe("PinnedMessagesPopover", () => {
  it("renders simplified header and empty state when there are no pins", () => {
    const html = renderPopover({ pins: [] });

    expect(html).toContain("Закреплённые сообщения");
    expect(html).toContain("В этом канале пока нет закреплённых сообщений.");
    expect(html).not.toContain("pins-popover-count");
    expect(html).not.toContain("pins-popover-close");
  });

  it("renders 2-column card with numeric date, body, jump, and unpin actions for pinner", () => {
    const html = renderPopover();

    expect(html).toContain("pin-card-content");
    expect(html).toContain("Борис");
    expect(html).toContain("Привет, мир");
    expect(html).toMatch(/\d{2}\.\d{2}\.2026, \d{2}:\d{2}/);
    expect(html).toContain("Перейти");
    expect(html).toContain('aria-label="Открепить"');
    expect(html).not.toContain("Закрепил(а)");
  });

  it("hides unpin button when user lacks permission to unpin", () => {
    const html = renderPopover({
      pins: [{ ...samplePin, pinned_by: { id: "u-other", display_name: "Другой" } }],
      self: { ...baseSelf, role: "member" },
    });

    expect(html).toContain("Перейти");
    expect(html).not.toContain('aria-label="Открепить"');
  });
});
