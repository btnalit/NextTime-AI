import type { AttachmentSummaryWire } from '@nexttime/shared';

/**
 * application/attachment/image (C-005 AT3; docs/console-backend-followup-design-2026-12-03.md §4.7
 * item 4, §4.9 "第一期不需要它：图片只读文件头判断类型与尺寸"): an image's size in pixels, read from
 * its header — pure, no database. Nothing here decodes a picture: no image library comes into the
 * kernel (the runtime that gives an image to its model fits it to the model, `processing.ts`).
 *
 * The three kinds the upload takes (`sniff.ts`):
 *   - PNG: the `IHDR` chunk, which the format puts first;
 *   - JPEG: the first start-of-frame segment (`SOF0`–`SOF15`, not `DHT`, `JPG` or `DAC`), walking
 *     the segments before it by their lengths; a frame that leaves its height to a later `DNL`
 *     segment (height 0) is not read;
 *   - WebP: its first chunk — `VP8 ` (lossy), `VP8L` (lossless) or `VP8X` (extended, the canvas).
 * `null` when the header does not say, or says a width or height of 0: the image is then not read
 * (`failed`, `parse_failed`).
 */

export interface ImageSize {
  readonly width: number;
  readonly height: number;
}

const u16be = (bytes: Uint8Array, at: number): number =>
  ((bytes[at] as number) << 8) | (bytes[at + 1] as number);
const u16le = (bytes: Uint8Array, at: number): number =>
  (bytes[at] as number) | ((bytes[at + 1] as number) << 8);
const u24le = (bytes: Uint8Array, at: number): number =>
  (bytes[at] as number) | ((bytes[at + 1] as number) << 8) | ((bytes[at + 2] as number) << 16);
const u32be = (bytes: Uint8Array, at: number): number =>
  (((bytes[at] as number) << 24) >>> 0) +
  (((bytes[at + 1] as number) << 16) |
    ((bytes[at + 2] as number) << 8) |
    (bytes[at + 3] as number));

const ascii = (bytes: Uint8Array, at: number, text: string): boolean =>
  bytes.length >= at + text.length &&
  [...text].every((char, i) => bytes[at + i] === char.charCodeAt(0));

function sized(width: number, height: number): ImageSize | null {
  return width > 0 && height > 0 ? { width, height } : null;
}

function pngSize(bytes: Uint8Array): ImageSize | null {
  // signature (8), the first chunk's length (4) and type (4), then IHDR's width and height.
  if (bytes.length < 24 || !ascii(bytes, 12, 'IHDR')) return null;
  return sized(u32be(bytes, 16), u32be(bytes, 20));
}

/** Start-of-frame markers: C0–CF but C4 (DHT), C8 (JPG) and CC (DAC). */
function isStartOfFrame(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function jpegSize(bytes: Uint8Array): ImageSize | null {
  let at = 2; // after SOI
  while (at + 1 < bytes.length) {
    if (bytes[at] !== 0xff) return null;
    // Fill bytes: any number of 0xFF before a marker.
    while (at + 1 < bytes.length && bytes[at + 1] === 0xff) at += 1;
    const marker = bytes[at + 1] as number;
    if (marker === 0xd9 || marker === 0xda) return null; // end of image, or scan data, first
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2; // a marker with no segment
      continue;
    }
    if (at + 3 >= bytes.length) return null;
    const length = u16be(bytes, at + 2);
    if (length < 2) return null;
    if (isStartOfFrame(marker)) {
      if (length < 7 || at + 8 >= bytes.length) return null;
      return sized(u16be(bytes, at + 7), u16be(bytes, at + 5));
    }
    at += 2 + length;
  }
  return null;
}

function webpSize(bytes: Uint8Array): ImageSize | null {
  if (ascii(bytes, 12, 'VP8 ')) {
    // frame tag (3), start code 9D 01 2A, then 14-bit width and height (2 bits of scale above).
    if (bytes.length < 30 || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
      return null;
    }
    return sized(u16le(bytes, 26) & 0x3fff, u16le(bytes, 28) & 0x3fff);
  }
  if (ascii(bytes, 12, 'VP8L')) {
    // signature 0x2F, then width − 1 and height − 1 in 14 bits each.
    if (bytes.length < 25 || bytes[20] !== 0x2f) return null;
    const b0 = bytes[21] as number;
    const b1 = bytes[22] as number;
    const b2 = bytes[23] as number;
    const b3 = bytes[24] as number;
    const width = 1 + (((b1 & 0x3f) << 8) | b0);
    const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
    return sized(width, height);
  }
  if (ascii(bytes, 12, 'VP8X')) {
    // flags (1), reserved (3), then canvas width − 1 and height − 1 in 24 bits each.
    if (bytes.length < 30) return null;
    return sized(1 + u24le(bytes, 24), 1 + u24le(bytes, 27));
  }
  return null;
}

/** The size `bytes` say they are, as `mediaType` (one `sniff.ts` judged); `null` when they do not
 *  say (see the module comment). */
export function imageSize(bytes: Uint8Array, mediaType: string): ImageSize | null {
  switch (mediaType) {
    case 'image/png':
      return pngSize(bytes);
    case 'image/jpeg':
      return jpegSize(bytes);
    case 'image/webp':
      return webpSize(bytes);
    default:
      return null;
  }
}

/** What reading an image found (`AttachmentSummaryWire`): its size; no text until AT5. */
export function imageSummary(size: ImageSize): AttachmentSummaryWire {
  return {
    chars: null,
    lines: null,
    pages: null,
    sheets: null,
    rows: null,
    width: size.width,
    height: size.height,
    ocr: false,
  };
}
