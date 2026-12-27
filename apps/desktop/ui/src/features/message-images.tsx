import { Copy, Download, ImageIcon, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { messageImageTypes } from "../api/client";
import { Button } from "../components/ui/button";
import { MAX_MESSAGE_IMAGE_BYTES, MAX_MESSAGE_IMAGES, MAX_MESSAGE_IMAGES_BYTES } from "../generated/protocol";
import type { MessageImage, ServerProfile, User } from "../generated/protocol";
import { saveChatImage } from "../native/desktop";
import { useAppearanceStore } from "./appearance/appearance-store";
import { formatShortDateTime } from "./appearance/time-format";
import { messageImageCache } from "./message-image-cache";
import { ServerAvatar } from "./server-avatar";

const fileSize = new Intl.NumberFormat("ru", { maximumFractionDigits: 1 });

export const imageFileAccept = [...messageImageTypes, ".png", ".jpeg", ".jpg", ".gif", ".webp"].join(",");

export function checkImageFiles(current: readonly File[], selected: readonly File[]) {
  const all = [...current, ...selected];
  if (all.length > MAX_MESSAGE_IMAGES) return `Можно прикрепить до ${MAX_MESSAGE_IMAGES} изображений.`;
  if (selected.some((file) => !messageImageTypes.includes(file.type)
    && (file.type !== "" || !/\.(png|jpe?g|gif|webp)$/i.test(file.name)))) {
    return "Поддерживаются изображения PNG, JPEG, GIF и WebP.";
  }
  if (selected.some((file) => file.size === 0 || file.size > MAX_MESSAGE_IMAGE_BYTES)) {
    return "Выберите непустые изображения размером до 8 МиБ каждое.";
  }
  if (all.reduce((total, file) => total + file.size, 0) > MAX_MESSAGE_IMAGES_BYTES) {
    return "Общий размер изображений должен быть не больше 24 МиБ.";
  }
}

export function encodeImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",", 2)[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export type DraftImage = { id: string; file: File };

function formatDraftImageSize(bytes: number) {
  if (bytes >= 1024 ** 2) return `${fileSize.format(bytes / 1024 ** 2)} МиБ`;
  if (bytes >= 1024) return `${fileSize.format(bytes / 1024)} КиБ`;
  return `${fileSize.format(bytes)} Б`;
}

export function DraftImagePreview({ image, disabled, remove }: {
  image: DraftImage;
  disabled: boolean;
  remove: () => void;
}) {
  const preview = useRef<HTMLImageElement>(null);
  const [viewerUrl, setViewerUrl] = useState<string>();
  const size = formatDraftImageSize(image.file.size);
  useEffect(() => {
    const url = URL.createObjectURL(image.file);
    if (preview.current) preview.current.src = url;
    return () => URL.revokeObjectURL(url);
  }, [image.file]);
  return (
    <li className="draft-image">
      <button type="button" className="draft-image-open" aria-haspopup="dialog"
        aria-label={`Открыть изображение ${image.file.name}`}
        onClick={() => { if (preview.current?.src) setViewerUrl(preview.current.src); }}>
        <img ref={preview} alt="" />
      </button>
      <div className="draft-image-footer">
        <div className="draft-image-details">
          <strong className="truncate" title={image.file.name}>{image.file.name}</strong>
          <small title={`${image.file.size} байт`}>{size}</small>
        </div>
        <Button variant="ghost" aria-label={`Убрать ${image.file.name}`} title="Убрать изображение" disabled={disabled} onClick={remove}>
          <Trash2 size={15} aria-hidden="true" />
        </Button>
      </div>
      {viewerUrl && (
        <ImageViewer label={image.file.name} url={viewerUrl} onClose={() => setViewerUrl(undefined)}
          header={(
            <div className="chat-image-sender draft-image-viewer-details">
              <div className="min-w-0">
                <strong title={image.file.name}>{image.file.name}</strong>
                <small>{size}</small>
              </div>
            </div>
          )} />
      )}
    </li>
  );
}

type ImageSender = { author: User; createdAt: string };

export function ChatImages({ images, profile, token, author, createdAt }: ImageSender & {
  images?: readonly MessageImage[];
  profile: ServerProfile;
  token: string;
}) {
  if (!images?.length) return null;
  const single = images.length === 1;
  return (
    <div className="chat-image-grid" data-single={single}>
      {images.map((image, index) => (
        <ChatImage key={image.id} image={image} index={index} profile={profile} token={token}
          author={author} createdAt={createdAt} maxHeight={single ? 350 : 260} />
      ))}
    </div>
  );
}

function ChatImage({ image, index, profile, token, maxHeight, author, createdAt }: ImageSender & {
  image: MessageImage;
  index: number;
  profile: ServerProfile;
  token: string;
  maxHeight: number;
}) {
  const tile = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const active = visible || dialogOpen;
  const cacheKey = `${profile.origin}\0${token}\0${image.id}\0${attempt}`;
  const [result, setResult] = useState<{ key: string; url?: string }>();
  const [decoded, setDecoded] = useState<{ key: string; width: number; height: number }>();
  const label = `Изображение ${index + 1}`;
  const current = active && result?.key === cacheKey ? result : undefined;
  const cachedUrl = active ? messageImageCache.peek(profile, token, image.id) : undefined;
  const url = current?.url ?? cachedUrl;
  const failed = current !== undefined && !url;
  const loaded = Boolean(url && decoded?.key === cacheKey);
  const loading = !failed && !loaded;
  const size = decoded?.key === cacheKey ? decoded : image;
  const ratio = size.width / size.height;

  useEffect(() => {
    if (!tile.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      setVisible(entry.isIntersecting);
    }, { root: tile.current.closest(".chat-history, .pins-popover-body"), rootMargin: "200px 0px" });
    observer.observe(tile.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const handle = messageImageCache.acquire(profile, token, image.id);
    void handle.promise.then((loadedUrl) => {
      if (!cancelled) setResult({ key: cacheKey, url: loadedUrl });
    });
    return () => {
      cancelled = true;
      handle.release();
    };
  }, [active, cacheKey, image.id, profile, token]);

  return (
    <>
      <button type="button" className="chat-image" ref={tile}
        data-image-id={image.id}
        data-loading={loading || undefined}
        data-error={failed || undefined}
        data-loaded={loaded || undefined}
        style={failed ? undefined : { aspectRatio: ratio, maxWidth: Math.min(size.width, maxHeight * ratio) }}
        aria-label={failed ? "Повторить загрузку изображения" : !url ? "Загрузка изображения" : label}
        aria-haspopup={url ? "dialog" : undefined}
        aria-disabled={!url && !failed}
        onClick={() => {
          if (url) {
            setDialogOpen(true);
          } else if (failed) {
            setResult(undefined);
            setAttempt((value) => value + 1);
          }
        }}>
        {url ? <img src={url} alt={label} decoding="async" onLoad={(event) => {
          const { naturalWidth, naturalHeight } = event.currentTarget;
          if (naturalWidth && naturalHeight) {
            setDecoded({ key: cacheKey, width: naturalWidth, height: naturalHeight });
          }
        }} />
          : failed ? <><ImageIcon size={20} aria-hidden="true" /><span>Повторить загрузку</span></> : null}
      </button>
      {url && dialogOpen && (
        <ChatImageViewer label={label} url={url} imageId={image.id}
          profile={profile} token={token}
          author={author} createdAt={createdAt} onClose={() => setDialogOpen(false)} />
      )}
    </>
  );
}

async function clipboardImage(blob: Blob, url: string): Promise<Blob> {
  if (blob.type === "image/png") return blob;

  const preview = new Image();
  preview.src = url;
  await preview.decode();
  const canvas = document.createElement("canvas");
  canvas.width = preview.naturalWidth;
  canvas.height = preview.naturalHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas unavailable");
  context.drawImage(preview, 0, 0);
  return new Promise((resolve, reject) => {
    canvas.toBlob((png) => {
      if (png) resolve(png);
      else reject(new Error("PNG encoding failed"));
    }, "image/png");
  });
}

async function withChatImage<T>(
  profile: ServerProfile, token: string, id: string, action: (blob: Blob, url: string) => Promise<T>,
): Promise<T> {
  const handle = messageImageCache.acquire(profile, token, id);
  try {
    const url = await handle.promise;
    const blob = messageImageCache.peekBlob(profile, token, id);
    if (!url || !blob) throw new Error("Image unavailable");
    return await action(blob, url);
  } finally {
    handle.release();
  }
}

export function copyChatImage(profile: ServerProfile, token: string, id: string) {
  // Start the clipboard write during the click, even when loading or encoding is asynchronous.
  return navigator.clipboard.write([new ClipboardItem({
    "image/png": withChatImage(profile, token, id, clipboardImage),
  })]);
}

export function downloadChatImage(profile: ServerProfile, token: string, id: string) {
  return withChatImage(profile, token, id, (blob) => saveChatImage(id, blob));
}

function ChatImageViewer({ label, url, profile, token, imageId, author, createdAt, onClose }: ImageSender & {
  label: string;
  url: string;
  profile: ServerProfile;
  token: string;
  imageId: string;
  onClose: () => void;
}) {
  const [copying, setCopying] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState("");
  const timeFormat = useAppearanceStore((state) => state.config.timeFormat);

  async function copy() {
    setCopying(true);
    setFeedback("");
    try {
      await copyChatImage(profile, token, imageId);
      setFeedback("Изображение скопировано");
    } catch {
      setFeedback("Не удалось скопировать изображение");
    } finally {
      setCopying(false);
    }
  }

  async function download() {
    if (saving) return;
    setSaving(true);
    setFeedback("");
    try {
      if (await downloadChatImage(profile, token, imageId)) setFeedback("Изображение сохранено");
    } catch {
      setFeedback("Не удалось сохранить изображение");
    } finally {
      setSaving(false);
    }
  }

  return (
    <ImageViewer label={label} url={url} onClose={onClose} feedback={feedback}
      header={(
        <div className="chat-image-sender">
          <ServerAvatar user={author} />
          <div className="min-w-0">
            <strong title={author.display_name}>{author.display_name}</strong>
            <time dateTime={createdAt}>{formatShortDateTime(createdAt, timeFormat)}</time>
          </div>
        </div>
      )}
      actions={(
        <>
          <Button variant="ghost" aria-label="Копировать изображение" title="Копировать изображение"
            disabled={copying} onClick={() => void copy()}>
            <Copy size={18} aria-hidden="true" />
          </Button>
          <Button variant="ghost" aria-label="Скачать изображение" title="Скачать изображение"
            disabled={saving} onClick={() => void download()}>
            <Download size={18} aria-hidden="true" />
          </Button>
        </>
      )} />
  );
}

function ImageViewer({ label, url, header, actions, feedback, onClose }: {
  label: string;
  url: string;
  header: ReactNode;
  actions?: ReactNode;
  feedback?: string;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);

  return (
    <dialog ref={dialog} className="chat-image-dialog" aria-label={label}
      onClose={onClose}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}
      onClick={(event) => { if (event.target === event.currentTarget) dialog.current?.close(); }}>
      <header className="chat-image-viewer-header">
        {header}
        <div className="chat-image-viewer-actions">
          {actions}
          <Button variant="ghost" aria-label="Закрыть изображение" title="Закрыть изображение"
            onClick={() => dialog.current?.close()}>
            <X size={20} aria-hidden="true" />
          </Button>
        </div>
      </header>
      <div className="chat-image-stage"
        onClick={(event) => { if (event.target === event.currentTarget) dialog.current?.close(); }}>
        <img src={url} alt={label} />
      </div>
      {actions && <p className="chat-image-viewer-status" role="status">{feedback}</p>}
    </dialog>
  );
}
