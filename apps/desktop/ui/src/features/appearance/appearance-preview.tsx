import { Hash, Send } from "lucide-react";
import { useAppearanceStore } from "./appearance-store";
import { ServerLogo } from "./server-logo";
import { formatMessageTime } from "./time-format";

const FIRST_SAMPLE_TIME = new Date("2026-12-26T14:20:00Z");
const SECOND_SAMPLE_TIME = new Date("2026-12-26T14:22:00Z");

export function AppearancePreview() {
  const config = useAppearanceStore((state) => state.config);
  const wallpaperUrl = useAppearanceStore((state) => state.wallpaperUrl);

  const effectiveBgType = config.backgroundType === "image" && !wallpaperUrl
    ? "theme"
    : config.backgroundType;
  const compact = config.messageStyle === "compact";
  const firstTime = formatMessageTime(FIRST_SAMPLE_TIME, config.timeFormat);
  const secondTime = formatMessageTime(SECOND_SAMPLE_TIME, config.timeFormat);

  return (
    <div
      className="appearance-preview"
      aria-label="Предпросмотр оформления интерфейса"
      data-bg-type={effectiveBgType}
      data-bg-scope={config.backgroundScope}
      data-message-style={config.messageStyle}
      data-avatar-shape={config.avatarShape}
      data-grouped-timestamps={config.groupedTimestamps}
    >
      <div className="appearance-preview-bg" aria-hidden="true" />
      <div className="appearance-preview-dim" aria-hidden="true" />
      <div className="appearance-preview-sidebar" aria-hidden="true">
        <div className="appearance-preview-brand">
          <ServerLogo size={18} />
          <span className="server-wordmark">xeoncraft</span>
        </div>
        <div className="appearance-preview-channels">
          <div className="appearance-preview-channel" data-active="true">
            <Hash size={12} />
            <span>общий</span>
          </div>
          <div className="appearance-preview-channel">
            <Hash size={12} />
            <span>анонсы</span>
            <span className="appearance-preview-badge">3</span>
          </div>
        </div>
      </div>

      <div className="appearance-preview-chat" aria-hidden="true">
        <div className="appearance-preview-messages">
          <div className="appearance-preview-msg">
            {compact ? (
              <span className="appearance-preview-rail-time">{firstTime}</span>
            ) : (
              <span className="appearance-preview-avatar">А</span>
            )}
            <div className="appearance-preview-msg-body">
              {!compact && (
                <div className="appearance-preview-meta">
                  <strong>Антон</strong>
                  <time>{firstTime}</time>
                </div>
              )}
              <div className="appearance-preview-text">
                {compact && <strong>Антон </strong>}
                Новая тема выглядит отлично!
              </div>
            </div>
          </div>

          <div className="appearance-preview-msg">
            <span className="appearance-preview-rail-time appearance-preview-hover-time">
              {secondTime}
            </span>
            <div className="appearance-preview-msg-body">
              <div className="appearance-preview-text">
                {compact && <strong>Антон </strong>}
                Сгруппированные сообщения и акценты работают сразу.
              </div>
            </div>
          </div>
        </div>

        <div className="appearance-preview-composer">
          <span>Написать в #общий</span>
          <span className="appearance-preview-send">
            <Send size={11} />
          </span>
        </div>
      </div>
    </div>
  );
}
