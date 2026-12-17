import { ImageIcon, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { messageImageTypes, readMessageImage } from "../api/client";
import { Button } from "../components/ui/button";
import { MAX_MESSAGE_IMAGE_BYTES, MAX_MESSAGE_IMAGES, MAX_MESSAGE_IMAGES_BYTES } from "../generated/protocol";
import type { MessageImage, ServerProfile } from "../generated/protocol";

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

export function ChatImage({ image, index, profile, token }: {
  image: MessageImage;
  index: number;
  profile: ServerProfile;
  token: string;
}) {
  const tile = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [visit, setVisit] = useState(0);
  const [result, setResult] = useState<{ visit: number; url?: string }>();
  const [attempt, setAttempt] = useState(0);
  const label = `Изображение ${index + 1}`;
  const current = visit !== 0 && result?.visit === visit ? result : undefined;
  const url = current?.url;
  const failed = current && !url;

  useEffect(() => {
    if (!tile.current) return;
    let visits = 0;
    const observer = new IntersectionObserver(([entry]) => {
      setVisit(entry.isIntersecting ? ++visits : 0);
    }, { root: tile.current.closest(".chat-history"), rootMargin: "200px 0px" });
    observer.observe(tile.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (visit === 0) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void readMessageImage(profile, token, image.id, controller.signal).then((blob) => {
      if (controller.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      setResult({ visit, url: objectUrl });
    }, () => {
      if (!controller.signal.aborted) setResult({ visit });
    });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [attempt, image.id, profile, token, visit]);

  return (
    <>
      <button type="button" className="chat-image" ref={tile}
        style={{ aspectRatio: image.width / image.height }}
        aria-label={failed ? "Повторить загрузку изображения" : label}
        aria-haspopup={url ? "dialog" : undefined}
        aria-disabled={!url && !failed}
        onClick={() => {
          if (url) dialog.current?.showModal();
          else if (failed) {
            setResult(undefined);
            setAttempt(attempt + 1);
          }
        }}>
        {url ? <img src={url} alt={label} decoding="async" />
          : <><ImageIcon size={20} aria-hidden="true" />{failed && <span>Повторить загрузку</span>}</>}
      </button>
      {url && (
        <dialog ref={dialog} className="chat-image-dialog" aria-label={label}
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
