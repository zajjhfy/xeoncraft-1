export const WALLPAPER_DB_NAME = "xeoncraft-appearance";
export const WALLPAPER_DB_VERSION = 1;
export const WALLPAPER_STORE_NAME = "wallpapers";
export const WALLPAPER_RECORD_KEY = "active";
export const LOGO_RECORD_KEY = "logo";
export const MAX_WALLPAPER_BYTES = 10 * 1024 * 1024;
export const MAX_LOGO_BYTES = 5 * 1024 * 1024;
export const ALLOWED_WALLPAPER_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/webp"];
export const WALLPAPER_ACCEPT = [...ALLOWED_WALLPAPER_TYPES, ".png", ".jpg", ".jpeg", ".webp"].join(",");

export interface WallpaperMeta {
  name: string;
  mime: string;
  size: number;
  updatedAt: number;
}

export interface WallpaperRecord extends WallpaperMeta {
  blob: Blob;
}

function validateImageFile(file: File, maxBytes: number, maxLabel: string): string | null {
  const hasAllowedMime = ALLOWED_WALLPAPER_TYPES.includes(file.type);
  const hasAllowedExt = file.type === "" && /\.(png|jpe?g|webp)$/i.test(file.name);
  if (!hasAllowedMime && !hasAllowedExt) {
    return "Поддерживаются только изображения PNG, JPEG и WebP.";
  }
  if (file.size <= 0) {
    return "Файл изображения пуст.";
  }
  if (file.size > maxBytes) {
    return `Размер файла превышает ${maxLabel}.`;
  }
  return null;
}

export function validateWallpaperFile(file: File): string | null {
  return validateImageFile(file, MAX_WALLPAPER_BYTES, "10 МиБ");
}

export function validateLogoFile(file: File): string | null {
  return validateImageFile(file, MAX_LOGO_BYTES, "5 МиБ");
}

function openWallpaperDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(WALLPAPER_DB_NAME, WALLPAPER_DB_VERSION);
    } catch (error) {
      reject(error);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(WALLPAPER_STORE_NAME)) {
        db.createObjectStore(WALLPAPER_STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Failed to open IndexedDB"));
    request.onblocked = () => reject(new Error("IndexedDB open blocked"));
  });
}

function inferWallpaperMime(file: File): string {
  if (ALLOWED_WALLPAPER_TYPES.includes(file.type)) return file.type;
  if (/\.png$/i.test(file.name)) return "image/png";
  if (/\.webp$/i.test(file.name)) return "image/webp";
  return "image/jpeg";
}

async function saveImageRecord(key: string, file: File, defaultName: string): Promise<WallpaperRecord> {
  const mime = inferWallpaperMime(file);
  const record: WallpaperRecord = {
    name: file.name || defaultName,
    mime,
    size: file.size,
    updatedAt: Date.now(),
    blob: file.slice(0, file.size, mime),
  };

  const db = await openWallpaperDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(WALLPAPER_STORE_NAME, "readwrite");
      tx.objectStore(WALLPAPER_STORE_NAME).put(record, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Failed to save image"));
      tx.onabort = () => reject(tx.error ?? new Error("Image save aborted"));
    });
  } finally {
    db.close();
  }
  return record;
}

async function loadImageRecord(key: string, defaultName: string): Promise<WallpaperRecord | null> {
  if (typeof indexedDB === "undefined") return null;
  let db: IDBDatabase;
  try {
    db = await openWallpaperDb();
  } catch {
    return null;
  }
  try {
    const raw = await new Promise<unknown>((resolve, reject) => {
      const tx = db.transaction(WALLPAPER_STORE_NAME, "readonly");
      const request = tx.objectStore(WALLPAPER_STORE_NAME).get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("Failed to read image"));
    });
    if (
      typeof raw === "object"
      && raw !== null
      && "blob" in raw
      && (raw as { blob: unknown }).blob instanceof Blob
    ) {
      const candidate = raw as WallpaperRecord;
      return {
        name: typeof candidate.name === "string" ? candidate.name : defaultName,
        mime: typeof candidate.mime === "string" ? candidate.mime : candidate.blob.type,
        size: typeof candidate.size === "number" ? candidate.size : candidate.blob.size,
        updatedAt: typeof candidate.updatedAt === "number" ? candidate.updatedAt : Date.now(),
        blob: candidate.blob,
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

async function deleteImageRecord(key: string): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  let db: IDBDatabase;
  try {
    db = await openWallpaperDb();
  } catch {
    return;
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(WALLPAPER_STORE_NAME, "readwrite");
      tx.objectStore(WALLPAPER_STORE_NAME).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Failed to delete image"));
      tx.onabort = () => reject(tx.error ?? new Error("Image delete aborted"));
    });
  } finally {
    db.close();
  }
}

export async function saveWallpaper(file: File): Promise<WallpaperRecord> {
  const validationError = validateWallpaperFile(file);
  if (validationError) throw new Error(validationError);
  return saveImageRecord(WALLPAPER_RECORD_KEY, file, "wallpaper");
}

export async function loadWallpaper(): Promise<WallpaperRecord | null> {
  return loadImageRecord(WALLPAPER_RECORD_KEY, "wallpaper");
}

export async function deleteWallpaper(): Promise<void> {
  return deleteImageRecord(WALLPAPER_RECORD_KEY);
}

export async function saveCustomLogo(file: File): Promise<WallpaperRecord> {
  const validationError = validateLogoFile(file);
  if (validationError) throw new Error(validationError);
  return saveImageRecord(LOGO_RECORD_KEY, file, "logo");
}

export async function loadCustomLogo(): Promise<WallpaperRecord | null> {
  return loadImageRecord(LOGO_RECORD_KEY, "logo");
}

export async function deleteCustomLogo(): Promise<void> {
  return deleteImageRecord(LOGO_RECORD_KEY);
}
