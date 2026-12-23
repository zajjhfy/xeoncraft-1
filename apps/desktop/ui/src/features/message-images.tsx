import { ImageIcon, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { messageImageTypes } from "../api/client";
import { Button } from "../components/ui/button";
import { MAX_MESSAGE_IMAGE_BYTES, MAX_MESSAGE_IMAGES, MAX_MESSAGE_IMAGES_BYTES } from "../generated/protocol";
import type { MessageImage, ServerProfile } from "../generated/protocol";
import { messageImageCache } from "./message-image-cache";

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

export function DraftImagePreview({ image, disabled, remove }: {
  image: DraftImage;
  disabled: boolean;
  remove: () => void;
}) {
  const preview = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const url = URL.createObjectURL(image.file);
    if (preview.current) preview.current.src = url;
    return () => URL.revokeObjectURL(url);
  }, [image.file]);
  return (
    <li className="draft-image">
      <img ref={preview} alt="" title={image.file.name} />
      <Button variant="ghost" aria-label={`Убрать ${image.file.name}`} title="Убрать изображение" disabled={disabled} onClick={remove}>
        <X size={14} aria-hidden="true" />
      </Button>
      <span className="truncate">{image.file.name}</span>
    </li>
  );
}

export function ChatImages({ images, profile, token }: {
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
          maxHeight={single ? 350 : 260} />
      ))}
    </div>
  );
}

function ChatImage({ image, index, profile, token, maxHeight }: {
  image: MessageImage;
  index: number;
  profile: ServerProfile;
  token: string;
  maxHeight: number;
}) {
  const tile = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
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
        data-error={failed || undefined}
        data-loaded={Boolean(url && decoded?.key === cacheKey) || undefined}
        style={failed ? undefined : { aspectRatio: ratio, maxWidth: Math.min(size.width, maxHeight * ratio) }}
        aria-label={failed ? "Повторить загрузку изображения" : label}
        aria-haspopup={url ? "dialog" : undefined}
        aria-disabled={!url && !failed}
        onClick={() => {
          if (url) {
            setDialogOpen(true);
            dialog.current?.showModal();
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
          : <><ImageIcon size={20} aria-hidden="true" />{failed && <span>Повторить загрузку</span>}</>}
      </button>
      {url && (
        <dialog ref={dialog} className="chat-image-dialog" aria-label={label}
          onClose={() => setDialogOpen(false)}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}
          onClick={(event) => { if (event.target === event.currentTarget) dialog.current?.close(); }}>
          <Button variant="ghost" aria-label="Закрыть изображение" onClick={() => dialog.current?.close()}>
            <X size={20} aria-hidden="true" />
          </Button>
          <img src={url} alt={label} />
        </dialog>
      )}
    </>
  );
}
