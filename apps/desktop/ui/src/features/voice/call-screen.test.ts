import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemberSummary, VoiceSnapshot } from "../../generated/protocol";
import type { RoomParticipantState } from "./call";
import { attachSingleScreenTrack, buildCallParticipants } from "./call-screen";

afterEach(() => vi.unstubAllGlobals());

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

  it("ignores stale snapshot LIVE badges and departed participants once live room state is active", () => {
    const staleSnapshot: VoiceSnapshot = {
      observed_at: "2026-12-21T00:00:00Z",
      stale: false,
      rooms: [
        {
          channel_id: "voice-1",
          participants: [
            { id: "u-self", display_name: "Антон", microphone_muted: false, deafened: false, screen_sharing: true },
            { id: "u-bob", display_name: "Борис", microphone_muted: false, deafened: false, screen_sharing: true },
            { id: "u-anna", display_name: "Анна", microphone_muted: false, deafened: false, screen_sharing: true },
          ],
        },
      ],
    };
    const roomParticipants: RoomParticipantState[] = [
      {
        userId: "u-self",
        microphoneMuted: false,
        deafened: false,
        screenSharing: false,
        speaking: false,
        isLocal: true,
      },
      {
        userId: "u-bob",
        microphoneMuted: false,
        deafened: false,
        screenSharing: false,
        speaking: false,
        isLocal: false,
      },
    ];

    const cards = buildCallParticipants({
      channelId: "voice-1",
      self,
      members,
      snapshot: staleSnapshot,
      roomParticipants,
      speakingUserIds: new Set(),
      screenSharingUserIds: new Set(),
      localMuted: false,
      localDeafened: false,
      localScreenSharing: false,
    });

    expect(cards.map((card) => card.user.id)).toEqual(["u-self", "u-bob"]);
    expect(cards.every((card) => !card.screenSharing)).toBe(true);
  });
});

describe("attachSingleScreenTrack", () => {
  function fakeVideo(): HTMLVideoElement {
    return {
      srcObject: null,
      muted: false,
      playsInline: false,
      play: vi.fn(async () => {}),
      pause: vi.fn(),
    } as unknown as HTMLVideoElement;
  }

  it("uses direct local MediaStreamTrack preview, enforces a single active video element per track, and clears on ended", () => {
    class FakeMediaStream {
      readonly tracks: MediaStreamTrack[];
      constructor(tracks: MediaStreamTrack[]) {
        this.tracks = tracks;
      }
    }
    vi.stubGlobal("MediaStream", FakeMediaStream);

    const endedListeners = new Set<() => void>();
    const mediaTrack = {
      readyState: "live",
      addEventListener: vi.fn((event: string, listener: () => void) => {
        if (event === "ended") endedListeners.add(listener);
      }),
      removeEventListener: vi.fn((event: string, listener: () => void) => {
        if (event === "ended") endedListeners.delete(listener);
      }),
    } as unknown as MediaStreamTrack;
    const attachSpy = vi.fn();
    const detachSpy = vi.fn();
    const localTrack = {
      mediaStreamTrack: mediaTrack,
      attach: attachSpy,
      detach: detachSpy,
    };

    const thumbVideo = fakeVideo();
    const stageVideo = fakeVideo();

    const detachThumb = attachSingleScreenTrack(localTrack, thumbVideo, true);
    expect(attachSpy).not.toHaveBeenCalled();
    expect((thumbVideo.srcObject as unknown as FakeMediaStream).tracks).toEqual([mediaTrack]);

    // Attaching the same track to the stage video automatically detaches the thumbnail video first.
    const detachStage = attachSingleScreenTrack(localTrack, stageVideo, true);
    expect(thumbVideo.srcObject).toBeNull();
    expect(thumbVideo.pause).toHaveBeenCalled();
    expect((stageVideo.srcObject as unknown as FakeMediaStream).tracks).toEqual([mediaTrack]);

    // System track ended event immediately clears srcObject.
    for (const listener of [...endedListeners]) listener();
    expect(stageVideo.srcObject).toBeNull();
    expect(stageVideo.pause).toHaveBeenCalled();

    detachThumb();
    detachStage();
  });

  it("attaches and detaches remote tracks cleanly and ensures exclusive video ownership", () => {
    const remoteTrack = {
      attach: vi.fn((element: HTMLVideoElement) => {
        element.srcObject = { remote: true } as unknown as MediaStream;
        return element;
      }),
      detach: vi.fn((element: HTMLVideoElement) => {
        element.srcObject = null;
        return element;
      }),
    };
    const first = fakeVideo();
    const second = fakeVideo();

    attachSingleScreenTrack(remoteTrack, first, false);
    expect(remoteTrack.attach).toHaveBeenCalledWith(first);
    expect(first.srcObject).not.toBeNull();

    const releaseSecond = attachSingleScreenTrack(remoteTrack, second, false);
    expect(remoteTrack.detach).toHaveBeenCalledWith(first);
    expect(first.srcObject).toBeNull();
    expect(second.srcObject).not.toBeNull();

    releaseSecond();
    expect(remoteTrack.detach).toHaveBeenCalledWith(second);
    expect(second.srcObject).toBeNull();
  });
});
