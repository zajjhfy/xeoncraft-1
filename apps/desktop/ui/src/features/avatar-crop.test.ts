import { describe, expect, it } from "vitest";
import {
  AVATAR_ZOOM_MAX,
  AVATAR_ZOOM_MIN,
  clampCropTransform,
  computePreviewLayout,
  computeSourceRect,
  DEFAULT_CROP_TRANSFORM,
  detectStaticAvatarFormat,
  maxPanBounds,
  panCropTransform,
  zoomCropTransform,
} from "./avatar-crop";

function asciiBytes(text: string): number[] {
  return Array.from(text, (ch) => ch.charCodeAt(0));
}

function uint32BE(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function uint32LE(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

function pngChunk(type: string, dataLength: number): number[] {
  return [...uint32BE(dataLength), ...asciiBytes(type), ...new Array<number>(dataLength + 4).fill(0)];
}

describe("detectStaticAvatarFormat", () => {
  it("accepts static PNG, JPEG, and WebP signatures", () => {
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ...pngChunk("IHDR", 13),
      ...pngChunk("IDAT", 4),
      ...pngChunk("IEND", 0),
    ]);
    expect(detectStaticAvatarFormat(png)).toBe("png");

    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    expect(detectStaticAvatarFormat(jpeg)).toBe("jpeg");

    const webp = new Uint8Array([
      ...asciiBytes("RIFF"), ...uint32LE(20), ...asciiBytes("WEBP"),
      ...asciiBytes("VP8 "), ...uint32LE(4), 0, 0, 0, 0,
    ]);
    expect(detectStaticAvatarFormat(webp)).toBe("webp");

    const staticVp8xWebp = new Uint8Array([
      ...asciiBytes("RIFF"), ...uint32LE(26), ...asciiBytes("WEBP"),
      ...asciiBytes("VP8X"), ...uint32LE(10), 0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ]);
    expect(detectStaticAvatarFormat(staticVp8xWebp)).toBe("webp");
  });

  it("rejects animated PNG, animated WebP, GIF, and unknown files", () => {
    const apng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ...pngChunk("IHDR", 13),
      ...pngChunk("acTL", 8),
      ...pngChunk("IDAT", 4),
    ]);
    expect(detectStaticAvatarFormat(apng)).toBe("animated");

    const animatedWebp = new Uint8Array([
      ...asciiBytes("RIFF"), ...uint32LE(26), ...asciiBytes("WEBP"),
      ...asciiBytes("VP8X"), ...uint32LE(10), 0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ]);
    expect(detectStaticAvatarFormat(animatedWebp)).toBe("animated");

    const gif = new Uint8Array([...asciiBytes("GIF89a"), 0, 0, 0, 0]);
    expect(detectStaticAvatarFormat(gif)).toBe("animated");

    const text = new Uint8Array(asciiBytes("<svg></svg>"));
    expect(detectStaticAvatarFormat(text)).toBe("unsupported");
  });
});

describe("avatar crop geometry", () => {
  it("prevents panning past image edges at 1x for square and rectangular images", () => {
    expect(maxPanBounds(500, 500, 1)).toEqual({ maxPanX: 0, maxPanY: 0 });
    expect(clampCropTransform(500, 500, { zoom: 1, panX: 0.5, panY: -0.5 })).toEqual(DEFAULT_CROP_TRANSFORM);

    // 1000x500 landscape at 1x has 2:1 ratio => maxPanX = 0.5, maxPanY = 0
    expect(maxPanBounds(1000, 500, 1)).toEqual({ maxPanX: 0.5, maxPanY: 0 });
    const pannedRight = panCropTransform(1000, 500, DEFAULT_CROP_TRANSFORM, 999, 999, 256);
    expect(pannedRight).toEqual({ zoom: 1, panX: 0.5, panY: 0 });
    expect(computeSourceRect(1000, 500, pannedRight)).toEqual({ sx: 0, sy: 0, size: 500 });

    const pannedLeft = panCropTransform(1000, 500, DEFAULT_CROP_TRANSFORM, -999, -999, 256);
    expect(pannedLeft).toEqual({ zoom: 1, panX: -0.5, panY: 0 });
    expect(computeSourceRect(1000, 500, pannedLeft)).toEqual({ sx: 500, sy: 0, size: 500 });
  });

  it("re-clamps pan when zooming out so no blank space enters the crop circle", () => {
    // Square 600x600 zoomed to 3x => maxPan = (3 - 1) / 2 = 1.0
    const zoomedIn = clampCropTransform(600, 600, { zoom: AVATAR_ZOOM_MAX, panX: 1, panY: -1 });
    expect(zoomedIn).toEqual({ zoom: 3, panX: 1, panY: -1 });
    expect(computeSourceRect(600, 600, zoomedIn)).toEqual({ sx: 0, sy: 400, size: 200 });

    // Zooming back to 1.5x => maxPan = 0.25, keeps source inside [0, 600]
    const mid = zoomCropTransform(600, 600, zoomedIn, 1.5);
    expect(mid.zoom).toBe(1.5);
    expect(mid.panX).toBeCloseTo(0.25);
    expect(mid.panY).toBeCloseTo(-0.25);
    const rect = computeSourceRect(600, 600, mid);
    expect(rect.sx).toBeGreaterThanOrEqual(0);
    expect(rect.sy).toBeGreaterThanOrEqual(0);
    expect(rect.sx + rect.size).toBeLessThanOrEqual(600 + 1e-6);
    expect(rect.sy + rect.size).toBeLessThanOrEqual(600 + 1e-6);

    // Zooming back to 1x resets pan to 0
    const backToMin = zoomCropTransform(600, 600, mid, AVATAR_ZOOM_MIN);
    expect(backToMin).toEqual({ zoom: 1, panX: 0, panY: 0 });
  });

  it("keeps preview dimensions aligned with crop diameter", () => {
    const layout = computePreviewLayout(800, 400, 260, { zoom: 2, panX: 0.5, panY: -0.25 });
    expect(layout.width).toBeCloseTo(1040);
    expect(layout.height).toBeCloseTo(520);
    expect(layout.offsetX).toBeCloseTo(130);
    expect(layout.offsetY).toBeCloseTo(-65);
  });
});
