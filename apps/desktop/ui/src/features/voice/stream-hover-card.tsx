import { EyeOff, MonitorPlay, ScreenShare, ScreenShareOff, Volume2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import type { MemberSummary, ServerProfile, User, VoiceScreenShare } from "../../generated/protocol";
import { ServerAvatar } from "../server-avatar";
import { useSession } from "../session";
import type { ScreenShareStream } from "./call";
import { streamPreviewCache } from "./stream-preview-cache";

export const HOVER_OPEN_DELAY_MS = 250;
export const HOVER_CLOSE_DELAY_MS = 200;
export const MAX_VISIBLE_VIEWERS = 5;
const VIEWPORT_MARGIN_PX = 8;
const ANCHOR_GAP_PX = 8;
const LIVE_PREVIEW_INTERVAL_MS = 150;

export class StreamHoverController<T> {
  private openTimer: ReturnType<typeof setTimeout> | undefined;
  private closeTimer: ReturnType<typeof setTimeout> | undefined;
  private current: T | null = null;
  private suppressed = false;

  constructor(private readonly onChange: (target: T | null) => void) {}

  get active() {
    return this.current;
  }

  setSuppressed(suppressed: boolean) {
    this.suppressed = suppressed;
    if (suppressed) this.closeImmediately();
  }

  enterRow(target: T) {
    if (this.suppressed) return;
    this.clearCloseTimer();
    if (this.current !== null) {
      this.clearOpenTimer();
      this.current = target;
      this.onChange(target);
      return;
    }
    this.clearOpenTimer();
    this.openTimer = setTimeout(() => {
      this.openTimer = undefined;
      if (this.suppressed) return;
      this.current = target;
      this.onChange(target);
    }, HOVER_OPEN_DELAY_MS);
  }

  leaveRow() {
    this.clearOpenTimer();
    if (this.current === null) return;
    this.scheduleClose();
  }

  enterCard() {
    if (this.suppressed) return;
    this.clearCloseTimer();
  }

  leaveCard() {
    if (this.current === null) return;
    this.scheduleClose();
  }

  closeImmediately() {
    this.clearOpenTimer();
    this.clearCloseTimer();
    if (this.current !== null) {
      this.current = null;
      this.onChange(null);
    }
  }

  dispose() {
    this.clearOpenTimer();
    this.clearCloseTimer();
  }

  private scheduleClose() {
    this.clearCloseTimer();
    this.closeTimer = setTimeout(() => {
      this.closeTimer = undefined;
      if (this.current !== null) {
        this.current = null;
        this.onChange(null);
      }
    }, HOVER_CLOSE_DELAY_MS);
  }

  private clearOpenTimer() {
    if (this.openTimer !== undefined) {
      clearTimeout(this.openTimer);
      this.openTimer = undefined;
    }
  }

  private clearCloseTimer() {
    if (this.closeTimer !== undefined) {
      clearTimeout(this.closeTimer);
      this.closeTimer = undefined;
    }
  }
}

export type StreamHoverActionKind =
  | "join-and-watch"
  | "watch"
  | "focus"
  | "show-preview"
  | "stop-watching"
  | "stop-share";

export type StreamHoverAction = {
  kind: StreamHoverActionKind;
  label: string;
};

export function resolveStreamHoverActions({
  isInChannel,
  isOwnStream,
  isWatching,
  isNativePreview,
}: {
  isInChannel: boolean;
  isOwnStream: boolean;
  isWatching: boolean;
  isNativePreview: boolean;
}): { primary: StreamHoverAction; secondary?: StreamHoverAction } {
  if (isOwnStream) {
    return {
      primary: isNativePreview && !isWatching
        ? { kind: "show-preview", label: "Показать предпросмотр" }
        : { kind: "focus", label: "Перейти к стриму" },
      secondary: { kind: "stop-share", label: "Остановить стрим" },
    };
  }
  if (!isInChannel) {
    return {
      primary: { kind: "join-and-watch", label: "Присоединиться и смотреть" },
    };
  }
  if (!isWatching) {
    return {
      primary: { kind: "watch", label: "Смотреть стрим" },
    };
  }
  return {
    primary: { kind: "focus", label: "Перейти к стриму" },
    secondary: { kind: "stop-watching", label: "Отключиться от просмотра" },
  };
}

export type RectLike = { left: number; top: number; right: number; bottom: number };

export function computeStreamHoverPosition(
  anchorRect: RectLike,
  sidebarRect: RectLike | null,
  cardSize: { width: number; height: number },
  viewport: { width: number; height: number },
): { left: number; top: number } {
  const rightEdge = Math.max(anchorRect.right, sidebarRect?.right ?? anchorRect.right);
  const preferredLeft = rightEdge + ANCHOR_GAP_PX;
  const maxLeft = Math.max(VIEWPORT_MARGIN_PX, viewport.width - cardSize.width - VIEWPORT_MARGIN_PX);
  const left = preferredLeft + cardSize.width + VIEWPORT_MARGIN_PX <= viewport.width
    ? preferredLeft
    : Math.max(VIEWPORT_MARGIN_PX, Math.min(anchorRect.left - cardSize.width - ANCHOR_GAP_PX, maxLeft));
  const maxTop = Math.max(VIEWPORT_MARGIN_PX, viewport.height - cardSize.height - VIEWPORT_MARGIN_PX);
  const top = Math.max(VIEWPORT_MARGIN_PX, Math.min(anchorRect.top, maxTop));
  return { left, top };
}

export type ViewerStack = {
  viewers: User[];
  visible: User[];
  overflowCount: number;
  label: string;
};

export function resolveViewerStack(
  viewerIds: readonly string[],
  members?: ReadonlyMap<string, MemberSummary>,
  maxVisible = MAX_VISIBLE_VIEWERS,
): ViewerStack {
  const seen = new Set<string>();
  const viewers: User[] = [];
  for (const id of viewerIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    viewers.push(members?.get(id) ?? { id, display_name: "Участник" });
  }
  const visible = viewers.slice(0, Math.max(0, maxVisible));
  const overflowCount = Math.max(0, viewers.length - visible.length);
  const label = viewers.map((viewer) => viewer.display_name).join(", ");
  return { viewers, visible, overflowCount, label };
}

export type PendingWatch = {
  channelId: string;
  userId: string;
  sawTarget: boolean;
};

export type PendingWatchResolution =
  | { type: "wait"; sawTarget?: boolean }
  | { type: "cancel" }
  | { type: "focus"; stream: ScreenShareStream };

export function resolvePendingWatch(
  pending: PendingWatch,
  callView: {
    phase: "idle" | "joining" | "connected" | "reconnecting" | "leaving";
    channelId?: string;
    error?: string;
    screenShares: readonly ScreenShareStream[];
  },
): PendingWatchResolution {
  if (callView.error && callView.channelId === pending.channelId && callView.phase === "idle") {
    return { type: "cancel" };
  }
  if (!pending.sawTarget) {
    if (callView.channelId !== pending.channelId) {
      return { type: "wait" };
    }
    if (callView.phase === "connected") {
      const stream = callView.screenShares.find(
        (entry) => entry.userId === pending.userId && !entry.isLocal,
      );
      return stream ? { type: "focus", stream } : { type: "wait", sawTarget: true };
    }
    if (callView.phase === "joining" || callView.phase === "reconnecting") {
      return { type: "wait", sawTarget: true };
    }
    return { type: "wait" };
  }
  if (callView.channelId !== pending.channelId || callView.phase === "idle" || callView.phase === "leaving") {
    return { type: "cancel" };
  }
  if (callView.phase === "connected") {
    const stream = callView.screenShares.find(
      (entry) => entry.userId === pending.userId && !entry.isLocal,
    );
    if (stream) {
      return { type: "focus", stream };
    }
  }
  return { type: "wait" };
}

type TrackWithAttachedElements = {
  attachedElements?: HTMLMediaElement[];
};

function findActiveVideoElement(track: ScreenShareStream["track"]): HTMLVideoElement | undefined {
  if (!track || typeof track !== "object") return undefined;
  const elements = (track as TrackWithAttachedElements).attachedElements;
  if (!Array.isArray(elements)) return undefined;
  for (const element of elements) {
    if (
      element
      && typeof HTMLVideoElement !== "undefined"
      && element instanceof HTMLVideoElement
      && element.readyState >= 2
      && element.videoWidth > 0
      && element.videoHeight > 0
    ) {
      return element;
    }
  }
  return undefined;
}

function LiveStreamCanvas({
  track,
  onReadyChange,
}: {
  track: ScreenShareStream["track"];
  onReadyChange: (ready: boolean) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !track) {
      onReadyChange(false);
      return;
    }
    let active = true;
    let lastReady = false;
    const setReady = (ready: boolean) => {
      if (lastReady !== ready) {
        lastReady = ready;
        onReadyChange(ready);
      }
    };
    const drawFrame = () => {
      if (!active) return;
      const video = findActiveVideoElement(track);
      if (!video) {
        setReady(false);
        return;
      }
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const scale = Math.min(1, 320 / vw, 180 / vh);
      const width = Math.max(1, Math.round(vw * scale));
      const height = Math.max(1, Math.round(vh * scale));
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      const ctx = canvas.getContext?.("2d");
      if (!ctx) {
        setReady(false);
        return;
      }
      try {
        ctx.drawImage(video, 0, 0, width, height);
        setReady(true);
      } catch {
        setReady(false);
      }
    };
    drawFrame();
    const timer = setInterval(drawFrame, LIVE_PREVIEW_INTERVAL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [track, onReadyChange]);

  return <canvas ref={canvasRef} className="voice-stream-hover-media" aria-hidden="true" />;
}

export type StreamHoverTarget = {
  channelId: string;
  user: User;
  anchor: HTMLButtonElement;
  screenShare?: VoiceScreenShare;
};

export function StreamHoverCard({
  target,
  profile,
  token,
  members,
  isInChannel,
  isOwnStream,
  liveStream,
  localTitle,
  localQuality,
  localHasAudio,
  disabled,
  onEnterCard,
  onLeaveCard,
  onAction,
}: {
  target: StreamHoverTarget;
  profile: ServerProfile;
  token: string;
  members?: ReadonlyMap<string, MemberSummary>;
  isInChannel: boolean;
  isOwnStream: boolean;
  liveStream?: ScreenShareStream;
  localTitle?: string;
  localQuality?: string;
  localHasAudio?: boolean;
  disabled: boolean;
  onEnterCard: () => void;
  onLeaveCard: () => void;
  onAction: (kind: StreamHoverActionKind) => void;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const expireSession = useSession((state) => state.expireSession);
  const [liveCanvasReady, setLiveCanvasReady] = useState(false);

  const isWatching = Boolean(liveStream?.viewing);
  const isNativePreview = Boolean(liveStream?.isNativePreview);
  const canUseLiveCanvas = Boolean(!isOwnStream && isWatching && liveStream?.track);
  const previewVersion = target.screenShare?.preview_version ?? 0;
  const slotKey = `${profile.origin}\0${token}\0${target.channelId}\0${target.user.id}`;
  const [loadedPreview, setLoadedPreview] = useState<{ key: string; url: string }>();

  useEffect(() => {
    if (previewVersion <= 0) return;
    let active = true;
    const handle = streamPreviewCache.acquire(
      profile,
      token,
      target.channelId,
      target.user.id,
      previewVersion,
      () => { void expireSession(token); },
    );
    void handle.promise.then((url) => {
      if (active && url) setLoadedPreview({ key: slotKey, url });
    });
    return () => {
      active = false;
      handle.release();
    };
  }, [expireSession, previewVersion, profile, slotKey, target.channelId, target.user.id, token]);

  useLayoutEffect(() => {
    const element = cardRef.current;
    if (!element) return;
    function position() {
      if (!element || !target.anchor.isConnected) return;
      const anchorRect = target.anchor.getBoundingClientRect();
      const sidebar = target.anchor.closest(".channel-sidebar");
      const sidebarRect = sidebar ? sidebar.getBoundingClientRect() : null;
      const { left, top } = computeStreamHoverPosition(
        anchorRect,
        sidebarRect,
        { width: element.offsetWidth || 280, height: element.offsetHeight || 260 },
        { width: window.innerWidth, height: window.innerHeight },
      );
      element.style.left = `${left}px`;
      element.style.top = `${top}px`;
    }
    position();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(position) : undefined;
    observer?.observe(element);
    window.addEventListener("resize", position);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", position);
    };
  }, [target.anchor]);

  const title = (isOwnStream ? localTitle : undefined)
    ?? target.screenShare?.title
    ?? "Экран";
  const quality = (isOwnStream ? localQuality : undefined) ?? target.screenShare?.quality;
  const hasAudio = Boolean(
    (isOwnStream ? (localHasAudio ?? liveStream?.hasAudio) : liveStream?.hasAudio)
    || target.screenShare?.has_audio,
  );
  const cachedUrl = previewVersion > 0
    ? (loadedPreview?.key === slotKey
      ? loadedPreview.url
      : streamPreviewCache.peek(profile, token, target.channelId, target.user.id))
    : undefined;
  const showLiveCanvas = canUseLiveCanvas && liveCanvasReady;
  const showServerImage = !showLiveCanvas && Boolean(cachedUrl);
  const viewerStack = resolveViewerStack(target.screenShare?.viewer_ids ?? [], members);
  const { primary, secondary } = resolveStreamHoverActions({
    isInChannel,
    isOwnStream,
    isWatching,
    isNativePreview,
  });

  return (
    <div
      ref={cardRef}
      className="voice-stream-hover-card"
      role="dialog"
      aria-label={`Превью демонстрации экрана: ${target.user.display_name}`}
      onPointerEnter={onEnterCard}
      onPointerLeave={onLeaveCard}
    >
      <button
        type="button"
        className="voice-stream-hover-preview"
        aria-label={primary.label}
        disabled={disabled}
        onClick={() => onAction(primary.kind)}
      >
        {canUseLiveCanvas && (
          <div className={showLiveCanvas ? "voice-stream-hover-canvas-wrap" : "voice-stream-hover-canvas-wrap is-hidden"}>
            <LiveStreamCanvas track={liveStream?.track} onReadyChange={setLiveCanvasReady} />
          </div>
        )}
        {showServerImage && cachedUrl && (
          <img
            src={cachedUrl}
            alt=""
            className="voice-stream-hover-media"
            decoding="async"
          />
        )}
        {!showLiveCanvas && !showServerImage && (
          <span className="voice-stream-hover-placeholder" aria-hidden="true">
            <ScreenShare size={28} />
          </span>
        )}
        <span className="voice-stream-hover-badges" aria-hidden="true">
          <span className="voice-live-badge">LIVE</span>
          {hasAudio && (
            <span className="voice-stream-hover-audio" title="Со звуком">
              <Volume2 size={12} />
            </span>
          )}
        </span>
      </button>

      <div className="voice-stream-hover-body">
        <div className="voice-stream-hover-streamer">
          <ServerAvatar user={target.user} />
          <div className="voice-stream-hover-meta">
            <strong className="truncate" title={target.user.display_name}>
              {target.user.display_name}
            </strong>
            <span className="voice-stream-hover-title truncate" title={title}>
              {title}
            </span>
            {quality && (
              <span className="voice-stream-hover-quality">{quality}</span>
            )}
          </div>
        </div>

        <div className="voice-stream-hover-viewers">
          <span className="voice-stream-hover-viewers-label">Зрители</span>
          {viewerStack.viewers.length > 0 ? (
            <div
              className="voice-stream-hover-avatar-stack"
              title={viewerStack.label}
              aria-label={`Зрители: ${viewerStack.label}`}
            >
              {viewerStack.visible.map((viewer) => (
                <span key={viewer.id} className="voice-stream-hover-viewer-avatar" title={viewer.display_name}>
                  <ServerAvatar user={viewer} />
                </span>
              ))}
              {viewerStack.overflowCount > 0 && (
                <span className="voice-stream-hover-viewer-more" aria-hidden="true">
                  +{viewerStack.overflowCount}
                </span>
              )}
            </div>
          ) : (
            <span className="voice-stream-hover-empty">Пока никто не смотрит</span>
          )}
        </div>
      </div>

      <div className="voice-stream-hover-actions">
        <Button
          type="button"
          className="voice-stream-hover-primary"
          disabled={disabled}
          onClick={() => onAction(primary.kind)}
        >
          <MonitorPlay size={14} aria-hidden="true" />
          <span className="truncate">{primary.label}</span>
        </Button>
        {secondary && (
          <Button
            type="button"
            variant="ghost"
            className="voice-stream-hover-secondary"
            aria-label={secondary.label}
            title={secondary.label}
            disabled={disabled}
            onClick={() => onAction(secondary.kind)}
          >
            {secondary.kind === "stop-share"
              ? <ScreenShareOff size={15} aria-hidden="true" />
              : <EyeOff size={15} aria-hidden="true" />}
          </Button>
        )}
      </div>
    </div>
  );
}
