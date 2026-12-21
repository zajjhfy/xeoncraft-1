import { describe, expect, it } from "vitest";
import type { MemberSummary, VoiceSnapshot } from "../../generated/protocol";
import type { RoomParticipantState } from "./call";
import { buildCallParticipants } from "./call-screen";

describe("buildCallParticipants", () => {
  const self: MemberSummary = { id: "u-self", display_name: "Антон", nickname: "anton" };
  const members = new Map<string, MemberSummary>([
    ["u-self", self],
    ["u-bob", { id: "u-bob", display_name: "Борис", nickname: "boris", avatar_id: "av-bob" }],
    ["u-anna", { id: "u-anna", display_name: "Анна", nickname: "anna" }],
  ]);

  it("includes local user immediately, merges live room state over snapshot, and suppresses speaking when muted", () => {
    const snapshot: VoiceSnapshot = {
      observed_at: "2026-12-21T00:00:00Z",
      stale: false,
      rooms: [
        {
          channel_id: "voice-1",
          participants: [
            { id: "u-bob", display_name: "Старое имя", microphone_muted: false, deafened: false, screen_sharing: false },
          ],
        },
      ],
    };
    const roomParticipants: RoomParticipantState[] = [
      {
        userId: "u-self",
        microphoneMuted: true,
        deafened: false,
        screenSharing: false,
        speaking: false,
        isLocal: true,
      },
      {
        userId: "u-bob",
        microphoneMuted: false,
        deafened: true,
        screenSharing: true,
        speaking: true,
        isLocal: false,
      },
      {
        userId: "u-anna",
        microphoneMuted: false,
        deafened: false,
        screenSharing: false,
        speaking: true,
        isLocal: false,
      },
    ];

    const cards = buildCallParticipants({
      channelId: "voice-1",
      self,
      members,
      snapshot,
      roomParticipants,
      speakingUserIds: new Set(["u-self", "u-bob", "u-anna"]),
      screenSharingUserIds: new Set(["u-bob"]),
      localMuted: true,
      localDeafened: false,
      localScreenSharing: false,
    });

    expect(cards.map((card) => card.user.id)).toEqual(["u-self", "u-anna", "u-bob"]);
    expect(cards[0]).toMatchObject({
      isLocal: true,
      microphoneMuted: true,
      speaking: false,
      screenSharing: false,
    });
    expect(cards[1]).toMatchObject({
      user: { id: "u-anna", display_name: "Анна" },
      speaking: true,
      screenSharing: false,
    });
    expect(cards[2]).toMatchObject({
      user: { id: "u-bob", display_name: "Борис", avatar_id: "av-bob" },
      deafened: true,
      speaking: true,
      screenSharing: true,
    });
  });
});
