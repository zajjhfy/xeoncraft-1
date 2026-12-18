import { RotateCcw, X, ZoomIn, ZoomOut } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { Button } from "../components/ui/button";
import { showToast } from "../components/ui/toast";
import {
  AVATAR_WHEEL_SENSITIVITY,
  AVATAR_ZOOM_MAX,
  AVATAR_ZOOM_MIN,
  AVATAR_ZOOM_STEP,
  computePreviewLayout,
  DEFAULT_CROP_TRANSFORM,
  panCropTransform,
  renderCroppedAvatarPng,
  zoomCropTransform,
} from "./avatar-crop";
import type { AvatarCropTransform, ValidatedAvatarSource } from "./avatar-crop";

const CROP_CIRCLE_RATIO = 0.8;
const DEFAULT_STAGE_SIZE = 320;
const ZOOM_BUTTON_STEP = 0.2;
const KEYBOARD_PAN_STEP = 12;

type Props = {
  source: ValidatedAvatarSource;
  onApply: (png: string) => void;
  onCancel: () => void;
};

export function AvatarCropDialog({ source, onApply, onCancel }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const insidePress = useRef(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startTransform: AvatarCropTransform;
  } | null>(null);

  const [transform, setTransform] = useState<AvatarCropTransform>(DEFAULT_CROP_TRANSFORM);
  const [stageSize, setStageSize] = useState(DEFAULT_STAGE_SIZE);
  const [dragging, setDragging] = useState(false);
  const [applying, setApplying] = useState(false);

  const cropDiameter = stageSize * CROP_CIRCLE_RATIO;
  const layout = computePreviewLayout(source.width, source.height, cropDiameter, transform);
  const isDefault = transform.zoom === DEFAULT_CROP_TRANSFORM.zoom
    && transform.panX === DEFAULT_CROP_TRANSFORM.panX
    && transform.panY === DEFAULT_CROP_TRANSFORM.panY;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const updateSize = () => {
      const measured = stage.clientWidth;
      if (measured > 0) setStageSize(measured);
    };
    updateSize();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateSize);
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    function handleWheel(event: WheelEvent) {
      event.preventDefault();
      const delta = -event.deltaY * AVATAR_WHEEL_SENSITIVITY;
      if (delta === 0) return;
      setTransform((current) => zoomCropTransform(source.width, source.height, current, current.zoom + delta));
    }
    stage.addEventListener("wheel", handleWheel, { passive: false });
    return () => stage.removeEventListener("wheel", handleWheel);
  }, [source.height, source.width]);

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (applying || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTransform: transform,
    };
    setDragging(true);
  }

  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const deltaX = event.clientX - drag.startX;
    const deltaY = event.clientY - drag.startY;
    setTransform(panCropTransform(source.width, source.height, drag.startTransform, deltaX, deltaY, cropDiameter));
  }

  function finishDrag(event: PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  function handleStageKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (applying) return;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setTransform((current) => panCropTransform(source.width, source.height, current, -KEYBOARD_PAN_STEP, 0, cropDiameter));
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setTransform((current) => panCropTransform(source.width, source.height, current, KEYBOARD_PAN_STEP, 0, cropDiameter));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setTransform((current) => panCropTransform(source.width, source.height, current, 0, -KEYBOARD_PAN_STEP, cropDiameter));
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      setTransform((current) => panCropTransform(source.width, source.height, current, 0, KEYBOARD_PAN_STEP, cropDiameter));
    } else if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      setTransform((current) => zoomCropTransform(source.width, source.height, current, current.zoom + ZOOM_BUTTON_STEP));
    } else if (event.key === "-") {
      event.preventDefault();
      setTransform((current) => zoomCropTransform(source.width, source.height, current, current.zoom - ZOOM_BUTTON_STEP));
    }
  }

  function applyCrop() {
    if (applying) return;
    setApplying(true);
    try {
      const png = renderCroppedAvatarPng(source.bitmap, source.width, source.height, transform);
      onApply(png);
    } catch (failure) {
      showToast(
        failure instanceof Error ? failure.message : "Не удалось обработать изображение.",
        { variant: "error" },
      );
      setApplying(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="avatar-crop-dialog"
      aria-labelledby="avatar-crop-title"
      onPointerDown={(event) => {
        event.stopPropagation();
        insidePress.current = event.target !== event.currentTarget;
      }}
      onClick={(event) => {
        event.stopPropagation();
        const startedInside = insidePress.current;
        insidePress.current = false;
        if (!applying && !startedInside && event.target === event.currentTarget) onCancel();
      }}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!applying) onCancel();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") event.stopPropagation();
      }}
    >
      <header className="avatar-crop-header">
        <h2 id="avatar-crop-title">Редактировать изображение</h2>
        <Button
          className="access-action"
          variant="ghost"
          aria-label="Закрыть редактор изображения"
          disabled={applying}
          onClick={onCancel}
        >
          <X size={18} aria-hidden="true" />
        </Button>
      </header>
      <div className="avatar-crop-body">
        <div
          ref={stageRef}
          className="avatar-crop-stage"
          role="application"
          tabIndex={0}
          aria-label="Область кадрирования аватара. Перетаскивайте изображение или используйте стрелки для смещения."
          data-dragging={dragging ? "true" : undefined}
          onPointerDown={startDrag}
          onPointerMove={moveDrag}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
          onKeyDown={handleStageKeyDown}
        >
          <img
            className="avatar-crop-image"
            src={source.objectUrl}
            alt=""
            draggable={false}
            style={{
              width: `${layout.width}px`,
              height: `${layout.height}px`,
              transform: `translate(calc(-50% + ${layout.offsetX}px), calc(-50% + ${layout.offsetY}px))`,
            }}
          />
          <svg className="avatar-crop-mask" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            <path
              d="M 0 0 H 100 V 100 H 0 Z M 34 10 H 66 A 24 24 0 0 1 90 34 V 66 A 24 24 0 0 1 66 90 H 34 A 24 24 0 0 1 10 66 V 34 A 24 24 0 0 1 34 10 Z"
              fillRule="evenodd"
            />
            <rect x="10" y="10" width="80" height="80" rx="24" ry="24" />
          </svg>
        </div>
        <div className="avatar-crop-zoom">
          <button
            type="button"
            className="avatar-crop-zoom-step"
            aria-label="Уменьшить масштаб"
            disabled={applying || transform.zoom <= AVATAR_ZOOM_MIN}
            onClick={() => setTransform((current) => zoomCropTransform(
              source.width, source.height, current, current.zoom - ZOOM_BUTTON_STEP,
            ))}
          >
            <ZoomOut size={16} aria-hidden="true" />
          </button>
          <input
            type="range"
            className="avatar-crop-slider"
            aria-label="Масштаб изображения"
            aria-valuetext={`${Math.round(transform.zoom * 100)}%`}
            min={AVATAR_ZOOM_MIN}
            max={AVATAR_ZOOM_MAX}
            step={AVATAR_ZOOM_STEP}
            value={transform.zoom}
            disabled={applying}
            onChange={(event) => {
              const nextZoom = event.currentTarget.valueAsNumber;
              setTransform((current) => zoomCropTransform(source.width, source.height, current, nextZoom));
            }}
          />
          <button
            type="button"
            className="avatar-crop-zoom-step"
            aria-label="Увеличить масштаб"
            disabled={applying || transform.zoom >= AVATAR_ZOOM_MAX}
            onClick={() => setTransform((current) => zoomCropTransform(
              source.width, source.height, current, current.zoom + ZOOM_BUTTON_STEP,
            ))}
          >
            <ZoomIn size={16} aria-hidden="true" />
          </button>
        </div>
      </div>
      <footer className="avatar-crop-footer">
        <Button
          variant="ghost"
          disabled={applying || isDefault}
          onClick={() => setTransform(DEFAULT_CROP_TRANSFORM)}
        >
          <RotateCcw size={14} aria-hidden="true" />
          Сбросить
        </Button>
        <div className="avatar-crop-actions">
          <Button variant="ghost" disabled={applying} onClick={onCancel}>
            Отмена
          </Button>
          <Button disabled={applying} onClick={applyCrop}>
            {applying ? "Применяем…" : "Применить"}
          </Button>
        </div>
      </footer>
    </dialog>
  );
}
