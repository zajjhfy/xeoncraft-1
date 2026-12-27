import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Channel } from "../../generated/protocol";
import { canAdjustParticipantVolume, pingQuality, trayVoiceState, VoiceCallStatus, voiceStatusText } from "./channels";
import type { VoiceRooms } from "./channels";

const voiceChannels: Channel[] = [
  { id: "voice-1", kind: "voice", name: "Основной", slug: "general", position: 0 },
];

function makeVoice(overrides: Partial<VoiceRooms["callView"]> = {}): VoiceRooms {
  return {
    call: {
      leave: vi.fn(),
      play: vi.fn(),
      toggleScreenShare: vi.fn(),
      selectNoiseSuppression: vi.fn(),
    } as unknown as VoiceRooms["call"],
    callView: {
      phase: "connected",
      channelId: "voice-1",
      muted: false,
      deafened: false,
      pingMs: 24,
      playbackBlocked: false,
      noiseSuppression: "rnnoise",
      noiseSuppressionStorageError: false,
      screenSharing: false,
      screenShareBusy: false,
      screenSharePickerOpen: false,
      screenShareError: undefined,
      screenShareNotice: undefined,
      screenShares: [],
      screenSharingUserIds: new Set(),
      speakingUserIds: new Set(),
      roomParticipants: [],
      input: "default",
      output: "default",
      inputs: [],
      outputs: [],
      outputSelectable: true,
      deviceError: undefined,
      volumes: { microphone: 100, output: 100 },
      participantVolumeStorageError: false,
      ...overrides,
    } as VoiceRooms["callView"],
    snapshot: undefined,
    stale: false,
  };
}

describe("voiceStatusText and pingQuality", () => {
  it("formats connection status labels", () => {
    expect(voiceStatusText("connected")).toBe("Голосовая связь подключена");
    expect(voiceStatusText("joining")).toBe("Подключение…");
    expect(voiceStatusText("reconnecting")).toBe("Переподключение…");
    expect(voiceStatusText("leaving")).toBe("Отключение…");
    expect(voiceStatusText("idle")).toBe("");
  });

  it("classifies ping quality", () => {
    expect(pingQuality(false, 20)).toBe("pending");
    expect(pingQuality(true, undefined)).toBe("pending");
    expect(pingQuality(true, 24)).toBe("good");
    expect(pingQuality(true, 120)).toBe("fair");
    expect(pingQuality(true, 250)).toBe("poor");
  });
});

describe("VoiceCallStatus", () => {
  it("renders nothing while idle", () => {
    const html = renderToStaticMarkup(createElement(VoiceCallStatus, {
      voice: makeVoice({ phase: "idle" }),
      channels: voiceChannels,
      disabled: false,
      viewingCall: false,
      onOpenCallScreen: vi.fn(),
    }));
    expect(html).toBe("");
  });

  it("renders connected status header, inline ping, noise toggle, disconnect, and screen share button", () => {
    const html = renderToStaticMarkup(createElement(VoiceCallStatus, {
      voice: makeVoice(),
      channels: voiceChannels,
      disabled: false,
      viewingCall: false,
      onOpenCallScreen: vi.fn(),
    }));

    expect(html).toContain("Голосовая связь подключена");
    expect(html).toContain("Основной");
    expect(html).toContain("· 24 мс");
    expect(html).toContain('data-quality="good"');
    expect(html).toContain('aria-label="Шумоподавление: Усиленное (RNNoise)"');
    expect(html).toContain('aria-label="Отключиться"');
    expect(html).toContain("Демонстрация экрана");
    expect(html).not.toContain('data-off="true"');
  });

  it("marks noise icon as slashed when noise suppression is off", () => {
    const html = renderToStaticMarkup(createElement(VoiceCallStatus, {
      voice: makeVoice({ noiseSuppression: "off" }),
      channels: voiceChannels,
      disabled: false,
      viewingCall: false,
      onOpenCallScreen: vi.fn(),
    }));

    expect(html).toContain('data-off="true"');
    expect(html).toContain('aria-label="Шумоподавление: Выкл"');
  });

  it("renders active screen sharing state", () => {
    const html = renderToStaticMarkup(createElement(VoiceCallStatus, {
      voice: makeVoice({ screenSharing: true }),
      channels: voiceChannels,
      disabled: false,
      viewingCall: false,
      onOpenCallScreen: vi.fn(),
    }));

    expect(html).toContain("Остановить демонстрацию");
    expect(html).toContain('aria-pressed="true"');
  });

  it("shows failed audio capture as an error away from the call screen", () => {
    const notice = "Не удалось захватить звук.";
    const props = {
      voice: makeVoice({ screenSharing: true, screenShareNotice: notice }),
      channels: voiceChannels,
      disabled: false,
      onOpenCallScreen: vi.fn(),
    };

    const sidebar = renderToStaticMarkup(createElement(VoiceCallStatus, { ...props, viewingCall: false }));
    const call = renderToStaticMarkup(createElement(VoiceCallStatus, { ...props, viewingCall: true }));
    expect(sidebar).toContain(`class="error voice-call-inline-error" role="alert">${notice}</p>`);
    expect(call).not.toContain(notice);
  });

  it("shows return-to-stream button when watching a remote stream in background", () => {
    const html = renderToStaticMarkup(createElement(VoiceCallStatus, {
      voice: makeVoice({
        screenShares: [{
          id: "stream-1",
          participantIdentity: "screen:session-bob",
          userId: "u-bob",
          name: "Борис",
          isLocal: false,
          viewing: true,
          hasAudio: false,
          isNativePreview: false,
          audio: { volume: 100, muted: false },
        }],
      }),
      channels: voiceChannels,
      disabled: false,
      viewingCall: false,
      onOpenCallScreen: vi.fn(),
    }));

    expect(html).toContain("К просмотру стрима");
  });
});

describe("canAdjustParticipantVolume", () => {
  it("allows adjusting another participant only when connected or reconnecting in the same channel", () => {
    expect(canAdjustParticipantVolume({
      callPhase: "connected",
      callChannelId: "voice-1",
      targetChannelId: "voice-1",
      participantId: "u-bob",
      selfId: "u-self",
    })).toBe(true);
    expect(canAdjustParticipantVolume({
      callPhase: "reconnecting",
      callChannelId: "voice-1",
      targetChannelId: "voice-1",
      participantId: "u-bob",
      selfId: "u-self",
    })).toBe(true);
  });

  it("denies adjusting volume outside the voice channel, in another channel, during join/leave, or for self", () => {
    for (const callPhase of ["idle", "joining", "leaving"] as const) {
      expect(canAdjustParticipantVolume({
        callPhase,
        callChannelId: "voice-1",
        targetChannelId: "voice-1",
        participantId: "u-bob",
        selfId: "u-self",
      })).toBe(false);
    }
    expect(canAdjustParticipantVolume({
      callPhase: "connected",
      callChannelId: undefined,
      targetChannelId: "voice-1",
      participantId: "u-bob",
      selfId: "u-self",
    })).toBe(false);
    expect(canAdjustParticipantVolume({
      callPhase: "connected",
      callChannelId: "voice-2",
      targetChannelId: "voice-1",
      participantId: "u-bob",
      selfId: "u-self",
    })).toBe(false);
    expect(canAdjustParticipantVolume({
      callPhase: "connected",
      callChannelId: "voice-1",
      targetChannelId: "voice-1",
      participantId: "u-self",
      selfId: "u-self",
    })).toBe(false);
  });
});

describe("trayVoiceState", () => {
  it("returns null when not connected or reconnecting", () => {
    for (const phase of ["idle", "joining", "leaving"] as const) {
      expect(trayVoiceState({
        phase,
        muted: false,
        deafened: false,
        speakingUserIds: new Set(["u-self"]),
      }, "u-self")).toBeNull();
    }
  });

  it("reports speaking only when connected, unmuted, undeafened, and self is speaking", () => {
    expect(trayVoiceState({
      phase: "connected",
      muted: false,
      deafened: false,
      speakingUserIds: new Set(["u-self"]),
    }, "u-self")).toEqual({ muted: false, deafened: false, speaking: true });

    expect(trayVoiceState({
      phase: "reconnecting",
      muted: false,
      deafened: false,
      speakingUserIds: new Set(["u-self"]),
    }, "u-self")).toEqual({ muted: false, deafened: false, speaking: false });

    expect(trayVoiceState({
      phase: "connected",
      muted: true,
      deafened: false,
      speakingUserIds: new Set(["u-self"]),
    }, "u-self")).toEqual({ muted: true, deafened: false, speaking: false });

    expect(trayVoiceState({
      phase: "connected",
      muted: false,
      deafened: true,
      speakingUserIds: new Set(["u-self"]),
    }, "u-self")).toEqual({ muted: false, deafened: true, speaking: false });

    expect(trayVoiceState({
      phase: "connected",
      muted: false,
      deafened: false,
      speakingUserIds: new Set(["u-other"]),
    }, "u-self")).toEqual({ muted: false, deafened: false, speaking: false });
  });
});
