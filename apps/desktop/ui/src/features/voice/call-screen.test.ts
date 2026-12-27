import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteVideoTrack } from "livekit-client";
import type { MemberSummary, VoiceSnapshot } from "../../generated/protocol";
import { VoiceCall } from "./call";
import type { RoomParticipantState, ScreenShareStream } from "./call";
import { attachSingleScreenTrack, buildCallParticipants, VoiceCallScreen } from "./call-screen";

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

describe("VoiceCallScreen stream viewing", () => {
  beforeEach(() => vi.stubGlobal("document", { createElement: () => ({}) }));

  const self = { id: "self", nickname: "self", display_name: "Антон" };
  const peer = { id: "author", nickname: "boris", display_name: "Борис" };
  const stream: ScreenShareStream = {
    id: "session:video", participantIdentity: "session", userId: peer.id,
    isLocal: false, isNativePreview: false, viewing: false, hasAudio: true,
    audio: { volume: 100, muted: false },
  };
  const track = {} as RemoteVideoTrack;

  function render(
    screen: ScreenShareStream,
    focusedStreamId: string | null = null,
    screenShareNotice?: string,
  ) {
    const call = new VoiceCall({ origin: "https://server.example", server_id: "fixture" }, "test", vi.fn());
    return renderToStaticMarkup(createElement(VoiceCallScreen, {
      channel: { id: "voice", slug: "voice", name: "Голос", kind: "voice", position: 0 },
      voice: {
        call, stale: false, snapshot: undefined,
        callView: {
          ...call.getView(), phase: "connected", screenShares: [screen], screenShareNotice,
          screenSharingUserIds: new Set([screen.userId]),
          roomParticipants: [{
            userId: peer.id, screenSharing: !screen.isLocal, microphoneMuted: false,
            deafened: false, speaking: false, isLocal: false,
          }],
        },
      },
      self, members: new Map([[peer.id, peer]]), disabled: false, toolbar: null,
      focusedStreamId, setFocusedStreamId: vi.fn(), openProfile: vi.fn(), closeProfile: vi.fn(),
    }));
  }

  it("shows failed audio capture as an error while the screen share stays visible", () => {
    const notice = "Не удалось захватить звук.";
    const localStream = { ...stream, userId: self.id, isLocal: true, isNativePreview: true };
    const html = render(localStream, null, notice);

    expect(html).toContain(`class="error voice-call-banner" role="alert">${notice}</p>`);
    expect(html).toContain("Вы демонстрируете экран");
  });

  it("shows LIVE and watch actions before subscribing and after opting out of a focused stream", () => {
    const preview = render(stream);
    expect(preview).toContain("LIVE");
    expect(preview).toContain('aria-label="Смотреть стрим"');
    expect(preview).toContain('aria-label="Смотреть стрим Борис"');
    expect(preview).toContain('aria-label="Со звуком"');
    expect(preview).not.toContain("<video");
    expect(preview).not.toContain('aria-label="Громкость стрима"');
    expect(render(stream, stream.id)).toBe(preview);
  });

  it("shares mute, volume and opt-out controls between grid and Stage and restores focused video", () => {
    const watching = { ...stream, viewing: true, track, audio: { volume: 35, muted: true } };
    const grid = render(watching);
    const stage = render(watching, stream.id);
    const paused = render({ ...watching, track: undefined }, stream.id);
    for (const markup of [grid, stage, paused]) {
      expect(markup).toContain('aria-label="Отключиться от просмотра"');
      expect(markup).toContain('aria-label="Включить звук стрима"');
      expect(markup).toContain('aria-label="Громкость стрима"');
      expect(markup).toContain('aria-valuetext="35%"');
      expect(markup).toContain('max="100"');
    }
    expect(grid.match(/<video\b/g)).toHaveLength(1);
    expect(grid).toContain('aria-label="Открыть стрим на весь экран"');
    expect(paused).toContain('class="voice-stage"');
    expect(paused).not.toContain("<video");
    expect(stage).toContain('class="voice-stage-video"');
    expect(stage).toContain('aria-label="Открыть на весь экран"');
    expect(stage.match(/<video\b/g)).toHaveLength(1);
    const zeroVolume = render({ ...stream, viewing: true, track, audio: { volume: 0, muted: false } });
    expect(zeroVolume).toContain('aria-label="Включить звук стрима"');
    expect(zeroVolume).toContain('aria-valuetext="0%"');
  });

  it("gates native self-preview while displaying local WebView capture immediately and hides fullscreen for own streams", () => {
    const native = { ...stream, userId: self.id, isLocal: true, isNativePreview: true };
    const disabled = render(native);
    expect(disabled).toContain("Вы демонстрируете экран");
    expect(disabled).toContain('aria-label="Показать предпросмотр"');
    expect(disabled).not.toContain("<video");
    const enabled = render({ ...native, viewing: true, track });
    expect(enabled).toContain('aria-label="Скрыть предпросмотр"');
    expect(enabled).not.toContain('aria-label="Громкость стрима"');
    expect(enabled).not.toContain('aria-label="Открыть стрим на весь экран"');
    const enabledStage = render({ ...native, viewing: true, track }, native.id);
    expect(enabledStage).not.toContain('aria-label="Открыть на весь экран"');
    const fallback = render({ ...native, isNativePreview: false, viewing: true, track });
    expect(fallback).toContain("<video");
    expect(fallback).not.toContain("предпросмотр");
    expect(fallback).not.toContain('aria-label="Открыть стрим на весь экран"');
  });

  it("truncates long local display names without clipping the Вы badge", () => {
    const html = render(stream);
    expect(html).toContain('<span class="voice-tile-name" title="Антон">');
    expect(html).toContain('<span class="voice-tile-name-text truncate">Антон</span>');
    expect(html).toContain('<span class="voice-tile-self">Вы</span>');
    expect(html).not.toContain('class="voice-tile-name truncate"');
  });

  it("renders activity grid cards, dock button, and focuses activity in Stage mutually exclusively with streams", () => {
    const call = new VoiceCall({ origin: "https://server.example", server_id: "fixture" }, "test", vi.fn());
    const activity = {
      id: "act-chess-1",
      channel_id: "voice",
      kind: "chess" as const,
      phase: "lobby" as const,
      created_by: self.id,
      created_at: "2026-12-28T00:00:00Z",
      player_ids: [self.id],
      max_players: 2,
      spectator_count: 1,
      revision: 1,
      meta: "Blitz 3+0",
    };
    const commonProps = {
      channel: { id: "voice", slug: "voice", name: "Голос", kind: "voice" as const, position: 0 },
      voice: {
        call, stale: false, snapshot: undefined,
        callView: {
          ...call.getView(), phase: "connected" as const, screenShares: [{ ...stream, viewing: true, track }],
          screenSharingUserIds: new Set([peer.id]),
          roomParticipants: [{
            userId: peer.id, screenSharing: true, microphoneMuted: false,
            deafened: false, speaking: false, isLocal: false,
          }],
        },
      },
      self, members: new Map([[self.id, self], [peer.id, peer]]), disabled: false, toolbar: null,
      activities: [activity],
      onOpenLauncher: vi.fn(),
      setFocusedStreamId: vi.fn(), setFocusedActivityId: vi.fn(),
      openProfile: vi.fn(), closeProfile: vi.fn(),
    };

    const grid = renderToStaticMarkup(createElement(VoiceCallScreen, {
      ...commonProps,
      focusedStreamId: null,
      focusedActivityId: null,
    }));
    expect(grid).toContain("voice-activities-grid");
    expect(grid).toContain("Шахматы");
    expect(grid).toContain('aria-label="Активности"');

    const stage = renderToStaticMarkup(createElement(VoiceCallScreen, {
      ...commonProps,
      focusedStreamId: stream.id,
      focusedActivityId: activity.id,
    }));
    expect(stage).toContain("activity-stage");
    expect(stage).toContain("Подключаемся к активности…");
    expect(stage).not.toContain("voice-stage-video");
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

  it("always calls attach/detach for RemoteVideoTrack and adaptiveStream tracks even when isLocal is true", () => {
    class FakeMediaStream {
      readonly tracks: MediaStreamTrack[];
      constructor(tracks: MediaStreamTrack[]) {
        this.tracks = tracks;
      }
    }
    vi.stubGlobal("MediaStream", FakeMediaStream);

    const mediaTrack = {
      readyState: "live",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as MediaStreamTrack;

    const remoteInstance = Object.create(RemoteVideoTrack.prototype) as RemoteVideoTrack;
    Object.defineProperty(remoteInstance, "mediaStreamTrack", { value: mediaTrack });
    Object.assign(remoteInstance, {
      attach: vi.fn((element: HTMLVideoElement) => {
        element.srcObject = { remote: true } as unknown as MediaStream;
        return element;
      }),
      detach: vi.fn((element: HTMLVideoElement) => {
        element.srcObject = null;
        return element;
      }),
    });
    const el1 = fakeVideo();
    const release1 = attachSingleScreenTrack(remoteInstance, el1, true);
    expect(remoteInstance.attach).toHaveBeenCalledWith(el1);
    expect(el1.srcObject).toEqual({ remote: true });
    release1();
    expect(remoteInstance.detach).toHaveBeenCalledWith(el1);
    expect(el1.srcObject).toBeNull();

    const adaptiveTrack = {
      isAdaptiveStream: true,
      mediaStreamTrack: mediaTrack,
      attach: vi.fn((element: HTMLVideoElement) => {
        element.srcObject = { adaptive: true } as unknown as MediaStream;
        return element;
      }),
      detach: vi.fn((element: HTMLVideoElement) => {
        element.srcObject = null;
        return element;
      }),
    };
    const el2 = fakeVideo();
    const release2 = attachSingleScreenTrack(adaptiveTrack, el2, true);
    expect(adaptiveTrack.attach).toHaveBeenCalledWith(el2);
    expect(el2.srcObject).toEqual({ adaptive: true });
    release2();
    expect(adaptiveTrack.detach).toHaveBeenCalledWith(el2);
    expect(el2.srcObject).toBeNull();
  });
});
