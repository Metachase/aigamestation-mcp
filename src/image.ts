import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import type { CoverFormat } from './manifest.js';

/**
 * Small, dependency-light image pipeline for uploads: decode PNG/JPEG, centre
 * crop to 16:9, downscale and re-encode as JPEG. WebP cannot be decoded
 * without native code, so those pass through unchanged (subject to the 2 MB
 * output limit).
 *
 * Used for the cover image (1280x720 store artwork) and for screenshots inside
 * a build, so creators can hand over any normal screenshot and the upload is
 * still small.
 */

export interface RgbaImage {
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel. */
  data: Buffer;
}

export const COVER_WIDTH = 1280;
export const COVER_HEIGHT = 720;

export function decodeImage(buffer: Buffer, format: CoverFormat): RgbaImage | null {
  try {
    if (format === 'jpg') {
      const decoded = jpeg.decode(buffer, { useTArray: true, formatAsRGBA: true });
      if (!decoded.width || !decoded.height) return null;
      return { width: decoded.width, height: decoded.height, data: Buffer.from(decoded.data) };
    }
    if (format === 'png') {
      const png = PNG.sync.read(buffer);
      if (!png.width || !png.height) return null;
      return { width: png.width, height: png.height, data: Buffer.from(png.data) };
    }
  } catch {
    return null;
  }
  return null;
}

export function encodeJpeg(image: RgbaImage, quality = 82): Buffer {
  // JPEG has no alpha: anything transparent becomes the dark page colour.
  const data = Buffer.from(image.data);
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3];
    if (alpha === 255) continue;
    const ratio = alpha / 255;
    data[i] = Math.round(data[i] * ratio + 11 * (1 - ratio));
    data[i + 1] = Math.round(data[i + 1] * ratio + 11 * (1 - ratio));
    data[i + 2] = Math.round(data[i + 2] * ratio + 14 * (1 - ratio));
    data[i + 3] = 255;
  }
  const encoded = jpeg.encode({ data, width: image.width, height: image.height }, Math.max(30, Math.min(95, Math.round(quality))));
  return Buffer.from(encoded.data);
}

/** Centre-crops an image to the target aspect ratio. */
export function centreCrop(image: RgbaImage, aspect: number): RgbaImage {
  const current = image.width / image.height;
  if (Math.abs(current - aspect) < 0.001) return image;
  let cropW = image.width;
  let cropH = image.height;
  if (current > aspect) cropW = Math.max(1, Math.round(image.height * aspect));
  else cropH = Math.max(1, Math.round(image.width / aspect));
  const x0 = Math.floor((image.width - cropW) / 2);
  const y0 = Math.floor((image.height - cropH) / 2);
  const data = Buffer.alloc(cropW * cropH * 4);
  for (let y = 0; y < cropH; y++) {
    const sourceStart = ((y0 + y) * image.width + x0) * 4;
    image.data.copy(data, y * cropW * 4, sourceStart, sourceStart + cropW * 4);
  }
  return { width: cropW, height: cropH, data };
}

/**
 * Box-filter downscale (alpha-weighted so edges stay clean). Upscaling returns
 * the image untouched: a small cover is better than a blurry big one.
 */
export function resizeImage(image: RgbaImage, targetW: number, targetH: number): RgbaImage {
  const dstW = Math.max(1, Math.min(image.width, Math.round(targetW)));
  const dstH = Math.max(1, Math.min(image.height, Math.round(targetH)));
  if (dstW === image.width && dstH === image.height) return image;
  const src = image.data;
  const dst = Buffer.alloc(dstW * dstH * 4);
  const xRatio = image.width / dstW;
  const yRatio = image.height / dstH;
  for (let dy = 0; dy < dstH; dy++) {
    const sy0 = Math.floor(dy * yRatio);
    const sy1 = Math.max(sy0 + 1, Math.floor((dy + 1) * yRatio));
    for (let dx = 0; dx < dstW; dx++) {
      const sx0 = Math.floor(dx * xRatio);
      const sx1 = Math.max(sx0 + 1, Math.floor((dx + 1) * xRatio));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        let offset = (sy * image.width + sx0) * 4;
        for (let sx = sx0; sx < sx1; sx++) {
          const alpha = src[offset + 3];
          r += src[offset] * alpha;
          g += src[offset + 1] * alpha;
          b += src[offset + 2] * alpha;
          a += alpha;
          count++;
          offset += 4;
        }
      }
      const out = (dy * dstW + dx) * 4;
      if (a === 0 || count === 0) {
        dst[out] = dst[out + 1] = dst[out + 2] = dst[out + 3] = 0;
      } else {
        dst[out] = Math.round(r / a);
        dst[out + 1] = Math.round(g / a);
        dst[out + 2] = Math.round(b / a);
        dst[out + 3] = Math.round(a / count);
      }
    }
  }
  return { width: dstW, height: dstH, data: dst };
}

/** 16:9 centre crop then downscale to at most 1280x720. */
export function toCoverImage(image: RgbaImage): RgbaImage {
  const cropped = centreCrop(image, COVER_WIDTH / COVER_HEIGHT);
  const scale = Math.min(COVER_WIDTH / cropped.width, COVER_HEIGHT / cropped.height, 1);
  return resizeImage(cropped, Math.round(cropped.width * scale), Math.round(cropped.height * scale));
}

export interface OptimisedImage {
  buffer: Buffer;
  format: CoverFormat;
  /** What was done, for the MCP response (e.g. "resized 3024x4032 -> 1280x720 JPEG"). */
  note?: string;
}

const COVER_KEEP_BYTES = 350 * 1024;

/**
 * Normalises a cover for upload: PNG/JPEG is centre-cropped to 16:9 and
 * downscaled to 1280x720 as a JPEG, unless it is already a small 16:9 image.
 * WebP and unreadable files are returned unchanged.
 */
export function optimiseCover(buffer: Buffer, format: CoverFormat): OptimisedImage {
  if (format === 'webp') return { buffer, format };
  const image = decodeImage(buffer, format);
  if (!image) return { buffer, format };
  const aspect = image.width / image.height;
  const wrongShape = Math.abs(aspect - COVER_WIDTH / COVER_HEIGHT) > 0.02;
  if (!wrongShape && buffer.length <= COVER_KEEP_BYTES && image.width <= COVER_WIDTH + 1 && image.height <= COVER_HEIGHT + 1) {
    return { buffer, format };
  }
  const resized = toCoverImage(image);
  const jpeg = encodeJpeg(resized, 82);
  if (!wrongShape && jpeg.length >= buffer.length) return { buffer, format };
  return {
    buffer: jpeg,
    format: 'jpg',
    note: `cover resized ${image.width}x${image.height} -> ${resized.width}x${resized.height} JPEG (${Math.round(buffer.length / 1024)} KB -> ${Math.round(jpeg.length / 1024)} KB)`,
  };
}

function detectFormat(buffer: Uint8Array): CoverFormat | undefined {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  const head = Buffer.from(buffer.subarray(0, 12)).toString('latin1');
  if (buffer.length >= 12 && head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'webp';
  return undefined;
}

/** Downscales a screenshot to at most 1280px wide, as a JPEG (keeps the upload small). */
export function optimiseScreenshot(buffer: Buffer, maxWidth = COVER_WIDTH): OptimisedImage | null {
  const format = detectFormat(buffer);
  if (!format || format === 'webp') return null;
  const image = decodeImage(buffer, format);
  if (!image) return null;
  if (image.width <= maxWidth && buffer.length <= COVER_KEEP_BYTES) return null;
  const scale = Math.min(maxWidth / image.width, 1);
  const resized = resizeImage(image, Math.round(image.width * scale), Math.round(image.height * scale));
  const jpeg = encodeJpeg(resized, 82);
  if (jpeg.length >= buffer.length) return null;
  return {
    buffer: jpeg,
    format: 'jpg',
    note: `screenshot resized ${image.width}x${image.height} -> ${resized.width}x${resized.height} JPEG (${Math.round(buffer.length / 1024)} KB -> ${Math.round(jpeg.length / 1024)} KB)`,
  };
}
