import { AVATAR_SIZE, MAX_AVATAR_SOURCE_BYTES, MIN_AVATAR_DIMENSION } from "../generated/protocol";

export const AVATAR_ACCEPTED_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export const AVATAR_ZOOM_MIN = 1;
export const AVATAR_ZOOM_MAX = 3;
export const AVATAR_ZOOM_STEP = 0.01;
export const AVATAR_WHEEL_SENSITIVITY = 0.0015;

export type AvatarFormatCheck = "png" | "jpeg" | "webp" | "animated" | "unsupported";

export type ValidatedAvatarSource = {
  file: File;
  bitmap: ImageBitmap;
  width: number;
  height: number;
  objectUrl: string;
};

export type AvatarCropTransform = {
  zoom: number;
  panX: number;
  panY: number;
};

export const DEFAULT_CROP_TRANSFORM: AvatarCropTransform = {
  zoom: AVATAR_ZOOM_MIN,
  panX: 0,
  panY: 0,
};

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min === 0 ? 0 : min;
  const clamped = Math.min(max, Math.max(min, value));
  return clamped === 0 ? 0 : clamped;
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let result = "";
  for (let i = 0; i < length; i++) {
    result += String.fromCharCode(bytes[offset + i]);
  }
  return result;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) >>> 0)
    + (bytes[offset + 1] << 16)
    + (bytes[offset + 2] << 8)
    + bytes[offset + 3]
  );
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]
    + (bytes[offset + 1] << 8)
    + (bytes[offset + 2] << 16)
    + ((bytes[offset + 3] << 24) >>> 0)
  );
}

export function detectStaticAvatarFormat(bytes: Uint8Array): AvatarFormatCheck {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    let offset = 8;
    while (offset + 12 <= bytes.length) {
      const chunkLength = readUint32BE(bytes, offset);
      const chunkType = readAscii(bytes, offset + 4, 4);
      if (chunkType === "acTL") return "animated";
      if (chunkType === "IDAT" || chunkType === "IEND") break;
      const next = offset + 12 + chunkLength;
      if (next <= offset || next > bytes.length) break;
      offset = next;
    }
    return "png";
  }

  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpeg";
  }

  if (bytes.length >= 16 && readAscii(bytes, 0, 4) === "RIFF" && readAscii(bytes, 8, 4) === "WEBP") {
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      const chunkType = readAscii(bytes, offset, 4);
      const chunkSize = readUint32LE(bytes, offset + 4);
      if (chunkType === "VP8X" && offset + 9 <= bytes.length) {
        if ((bytes[offset + 8] & 0x02) !== 0) return "animated";
      }
      if (chunkType === "ANIM" || chunkType === "ANMF") return "animated";
      const paddedSize = chunkSize + (chunkSize & 1);
      const next = offset + 8 + paddedSize;
      if (next <= offset || next > bytes.length) break;
      offset = next;
    }
    return "webp";
  }

  if (bytes.length >= 6 && (readAscii(bytes, 0, 6) === "GIF87a" || readAscii(bytes, 0, 6) === "GIF89a")) {
    return "animated";
  }

  return "unsupported";
}

export async function validateAvatarFile(file: File): Promise<ValidatedAvatarSource> {
  if (file.size === 0) {
    throw new Error("Не удалось открыть изображение. Возможно, файл повреждён.");
  }
  if (file.size > MAX_AVATAR_SOURCE_BYTES) {
    throw new Error("Размер файла не должен превышать 8 МБ.");
  }

  const buffer = await file.arrayBuffer().catch(() => {
    throw new Error("Не удалось прочитать выбранный файл.");
  });
  const format = detectStaticAvatarFormat(new Uint8Array(buffer));
  if (format === "animated") {
    throw new Error("Анимированные изображения не поддерживаются. Выберите статичный PNG, JPEG или WebP.");
  }
  if (format === "unsupported") {
    throw new Error("Поддерживаются только статичные форматы PNG, JPEG и WebP.");
  }

  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error("Не удалось открыть изображение. Возможно, файл повреждён.");
  });

  if (bitmap.width < MIN_AVATAR_DIMENSION || bitmap.height < MIN_AVATAR_DIMENSION) {
    bitmap.close();
    throw new Error(`Минимальный размер изображения — ${MIN_AVATAR_DIMENSION} × ${MIN_AVATAR_DIMENSION} пикселей.`);
  }

  return {
    file,
    bitmap,
    width: bitmap.width,
    height: bitmap.height,
    objectUrl: URL.createObjectURL(file),
  };
}

export function releaseAvatarSource(source: ValidatedAvatarSource) {
  source.bitmap.close();
  URL.revokeObjectURL(source.objectUrl);
}

export function clampZoom(zoom: number): number {
  return clamp(zoom, AVATAR_ZOOM_MIN, AVATAR_ZOOM_MAX);
}

export function maxPanBounds(imageWidth: number, imageHeight: number, zoom: number): {
  maxPanX: number;
  maxPanY: number;
} {
  const minSide = Math.max(1, Math.min(imageWidth, imageHeight));
  const clampedZoom = clampZoom(zoom);
  return {
    maxPanX: Math.max(0, ((imageWidth / minSide) * clampedZoom - 1) / 2),
    maxPanY: Math.max(0, ((imageHeight / minSide) * clampedZoom - 1) / 2),
  };
}

export function clampCropTransform(
  imageWidth: number,
  imageHeight: number,
  transform: AvatarCropTransform,
): AvatarCropTransform {
  const zoom = clampZoom(transform.zoom);
  const { maxPanX, maxPanY } = maxPanBounds(imageWidth, imageHeight, zoom);
  return {
    zoom,
    panX: clamp(transform.panX, -maxPanX, maxPanX),
    panY: clamp(transform.panY, -maxPanY, maxPanY),
  };
}

export function panCropTransform(
  imageWidth: number,
  imageHeight: number,
  start: AvatarCropTransform,
  deltaX: number,
  deltaY: number,
  cropDiameter: number,
): AvatarCropTransform {
  if (cropDiameter <= 0) return clampCropTransform(imageWidth, imageHeight, start);
  return clampCropTransform(imageWidth, imageHeight, {
    zoom: start.zoom,
    panX: start.panX + deltaX / cropDiameter,
    panY: start.panY + deltaY / cropDiameter,
  });
}

export function zoomCropTransform(
  imageWidth: number,
  imageHeight: number,
  current: AvatarCropTransform,
  nextZoom: number,
): AvatarCropTransform {
  const previousZoom = clampZoom(current.zoom);
  const clampedNext = clampZoom(nextZoom);
  const ratio = clampedNext / previousZoom;
  return clampCropTransform(imageWidth, imageHeight, {
    zoom: clampedNext,
    panX: current.panX * ratio,
    panY: current.panY * ratio,
  });
}

export function computeSourceRect(
  imageWidth: number,
  imageHeight: number,
  transform: AvatarCropTransform,
): { sx: number; sy: number; size: number } {
  const clamped = clampCropTransform(imageWidth, imageHeight, transform);
  const minSide = Math.min(imageWidth, imageHeight);
  const size = minSide / clamped.zoom;
  const maxX = Math.max(0, imageWidth - size);
  const maxY = Math.max(0, imageHeight - size);
  const sx = clamp((imageWidth - size) / 2 - clamped.panX * size, 0, maxX);
  const sy = clamp((imageHeight - size) / 2 - clamped.panY * size, 0, maxY);
  return { sx, sy, size };
}

export function computePreviewLayout(
  imageWidth: number,
  imageHeight: number,
  cropDiameter: number,
  transform: AvatarCropTransform,
): { width: number; height: number; offsetX: number; offsetY: number } {
  const clamped = clampCropTransform(imageWidth, imageHeight, transform);
  const minSide = Math.max(1, Math.min(imageWidth, imageHeight));
  const scale = (cropDiameter / minSide) * clamped.zoom;
  return {
    width: imageWidth * scale,
    height: imageHeight * scale,
    offsetX: clamped.panX * cropDiameter,
    offsetY: clamped.panY * cropDiameter,
  };
}

export function renderCroppedAvatarPng(
  source: CanvasImageSource,
  imageWidth: number,
  imageHeight: number,
  transform: AvatarCropTransform,
): string {
  const canvas = document.createElement("canvas");
  canvas.width = AVATAR_SIZE;
  canvas.height = AVATAR_SIZE;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Не удалось подготовить изображение.");
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  const { sx, sy, size } = computeSourceRect(imageWidth, imageHeight, transform);
  context.clearRect(0, 0, AVATAR_SIZE, AVATAR_SIZE);
  context.drawImage(source, sx, sy, size, size, 0, 0, AVATAR_SIZE, AVATAR_SIZE);
  const dataUrl = canvas.toDataURL("image/png");
  const prefix = "data:image/png;base64,";
  if (!dataUrl.startsWith(prefix)) throw new Error("Не удалось сохранить изображение.");
  return dataUrl.slice(prefix.length);
}
