import type { SoundEffect } from "./sound-effects";

export const CUSTOM_SOUNDS_DB_NAME = "xeoncraft-sounds";
export const CUSTOM_SOUNDS_DB_VERSION = 1;
export const CUSTOM_SOUNDS_STORE_NAME = "effects";
export const MAX_CUSTOM_SOUND_BYTES = 5 * 1024 * 1024;
export const ALLOWED_CUSTOM_SOUND_TYPES: readonly string[] = [
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/ogg",
  "audio/webm",
  "audio/mp4",
  "audio/x-m4a",
  "audio/aac",
  "audio/flac",
  "audio/x-flac",
];
export const CUSTOM_SOUND_ACCEPT = "audio/mpeg,audio/wav,audio/ogg,audio/webm,audio/mp4,audio/aac,audio/flac,.mp3,.wav,.ogg,.webm,.m4a,.aac,.flac";

const ALLOWED_EXTENSION_RE = /\.(mp3|wav|ogg|webm|m4a|aac|flac)$/i;

export interface CustomSoundMeta {
  name: string;
  mime: string;
  size: number;
  updatedAt: number;
}

export interface CustomSoundRecord extends CustomSoundMeta {
  blob: Blob;
}

export interface CustomSoundStore {
  loadAll: () => Promise<Partial<Record<SoundEffect, CustomSoundRecord>>>;
  save: (effect: SoundEffect, file: File) => Promise<CustomSoundRecord>;
  remove: (effect: SoundEffect) => Promise<void>;
  clearAll: () => Promise<void>;
}

export function validateCustomSoundFile(file: File): string | null {
  const mime = file.type.toLowerCase();
  const hasAllowedMime = ALLOWED_CUSTOM_SOUND_TYPES.includes(mime);
  const hasAllowedExt = (mime === "" || mime === "application/octet-stream") && ALLOWED_EXTENSION_RE.test(file.name);
  if (!hasAllowedMime && !hasAllowedExt) {
    return "Поддерживаются аудиофайлы MP3, WAV, OGG, WebM, M4A, AAC и FLAC.";
  }
  if (file.size <= 0) {
    return "Аудиофайл пуст.";
  }
  if (file.size > MAX_CUSTOM_SOUND_BYTES) {
    return "Размер аудиофайла превышает 5 МиБ.";
  }
  return null;
}

export function inferCustomSoundMime(file: File): string {
  const mime = file.type.toLowerCase();
  if (ALLOWED_CUSTOM_SOUND_TYPES.includes(mime)) return mime;
  if (/\.wav$/i.test(file.name)) return "audio/wav";
  if (/\.ogg$/i.test(file.name)) return "audio/ogg";
  if (/\.webm$/i.test(file.name)) return "audio/webm";
  if (/\.m4a$/i.test(file.name)) return "audio/mp4";
  if (/\.aac$/i.test(file.name)) return "audio/aac";
  if (/\.flac$/i.test(file.name)) return "audio/flac";
  return "audio/mpeg";
}

export async function verifyAudioFile(file: File): Promise<void> {
  if (typeof AudioContext === "undefined") return;
  let context: AudioContext | undefined;
  try {
    context = new AudioContext();
    const buffer = await file.arrayBuffer();
    await context.decodeAudioData(buffer.slice(0));
  } finally {
    if (context && context.state !== "closed") {
      await context.close().catch(() => undefined);
    }
  }
}

function openCustomSoundsDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(CUSTOM_SOUNDS_DB_NAME, CUSTOM_SOUNDS_DB_VERSION);
    } catch (error) {
      reject(error);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(CUSTOM_SOUNDS_STORE_NAME)) {
        db.createObjectStore(CUSTOM_SOUNDS_STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Failed to open IndexedDB"));
    request.onblocked = () => reject(new Error("IndexedDB open blocked"));
  });
}

function toRecord(raw: unknown, effect: SoundEffect): CustomSoundRecord | null {
  if (typeof raw !== "object" || raw === null || !("blob" in raw)) return null;
  const candidate = raw as Partial<CustomSoundRecord>;
  if (!(candidate.blob instanceof Blob) || candidate.blob.size <= 0) return null;
  return {
    name: typeof candidate.name === "string" && candidate.name.trim() ? candidate.name : effect,
    mime: typeof candidate.mime === "string" && candidate.mime ? candidate.mime : candidate.blob.type,
    size: typeof candidate.size === "number" ? candidate.size : candidate.blob.size,
    updatedAt: typeof candidate.updatedAt === "number" ? candidate.updatedAt : Date.now(),
    blob: candidate.blob,
  };
}

export const indexedDbCustomSoundStore: CustomSoundStore = {
  async loadAll() {
    if (typeof indexedDB === "undefined") return {};
    let db: IDBDatabase;
    try {
      db = await openCustomSoundsDb();
    } catch {
      return {};
    }
    try {
      return await new Promise<Partial<Record<SoundEffect, CustomSoundRecord>>>((resolve, reject) => {
        const result: Partial<Record<SoundEffect, CustomSoundRecord>> = {};
        const tx = db.transaction(CUSTOM_SOUNDS_STORE_NAME, "readonly");
        const request = tx.objectStore(CUSTOM_SOUNDS_STORE_NAME).openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) {
            resolve(result);
            return;
          }
          if (typeof cursor.key === "string") {
            const effect = cursor.key as SoundEffect;
            const record = toRecord(cursor.value, effect);
            if (record) result[effect] = record;
          }
          cursor.continue();
        };
        request.onerror = () => reject(request.error ?? new Error("Failed to read custom sounds"));
      });
    } catch {
      return {};
    } finally {
      db.close();
    }
  },

  async save(effect, file) {
    const validationError = validateCustomSoundFile(file);
    if (validationError) throw new Error(validationError);
    const mime = inferCustomSoundMime(file);
    const record: CustomSoundRecord = {
      name: file.name || effect,
      mime,
      size: file.size,
      updatedAt: Date.now(),
      blob: file.slice(0, file.size, mime),
    };
    const db = await openCustomSoundsDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(CUSTOM_SOUNDS_STORE_NAME, "readwrite");
        tx.objectStore(CUSTOM_SOUNDS_STORE_NAME).put(record, effect);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("Failed to save custom sound"));
        tx.onabort = () => reject(tx.error ?? new Error("Custom sound save aborted"));
      });
    } finally {
      db.close();
    }
    return record;
  },

  async remove(effect) {
    const db = await openCustomSoundsDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(CUSTOM_SOUNDS_STORE_NAME, "readwrite");
        tx.objectStore(CUSTOM_SOUNDS_STORE_NAME).delete(effect);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("Failed to delete custom sound"));
        tx.onabort = () => reject(tx.error ?? new Error("Custom sound delete aborted"));
      });
    } finally {
      db.close();
    }
  },

  async clearAll() {
    const db = await openCustomSoundsDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(CUSTOM_SOUNDS_STORE_NAME, "readwrite");
        tx.objectStore(CUSTOM_SOUNDS_STORE_NAME).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("Failed to clear custom sounds"));
        tx.onabort = () => reject(tx.error ?? new Error("Custom sound clear aborted"));
      });
    } finally {
      db.close();
    }
  },
};
