/**
 * application/attachment/image-metadata (C-005 AT3; design 4.16): what a model is given of an
 * image — the parts of its file that draw the picture, and nothing else. An image file can carry
 * text beside its picture: PNG's `tEXt`, `zTXt`, `iTXt` and `eXIf` chunks, JPEG's `COM` and `APPn`
 * segments (Exif, XMP), WebP's `EXIF` and `XMP ` chunks — a place, a device, an author, anything
 * a tool wrote. None of it is screened as a text attachment is (`screening.ts`), and the person
 * sees none of it, so none of it goes: each part is kept only when it is one of those that draw.
 * Pure, no database, nothing decoded; the stored file is not changed.
 *
 * Kept, by kind:
 *   - PNG: `IHDR`, `PLTE`, `IDAT`, `IEND`, and the ancillary chunks that only hold numbers about the
 *     pixels — `tRNS`, `gAMA`, `cHRM`, `sRGB`, `sBIT`, `bKGD`, `pHYs` — each only at a length its
 *     numbers can have (`pHYs` 9 bytes, …: {@link PNG_KEPT_ANCILLARY}); one longer holds more than
 *     numbers and goes. Not `iCCP` (a profile can hold text; the picture reads as sRGB), nor an
 *     animation's chunks (its first image is drawn).
 *   - JPEG: the frame (`SOFn`), its tables (`DQT`, `DHT`, `DAC`, `DRI`, `DNL`), each scan with its
 *     data, and an `APP14` that is Adobe's 12-byte colour transform (numbers that say how to read
 *     the colours); not `APP0`–`APP15` otherwise (JFIF, Exif, XMP, ICC), nor `COM`.
 *   - WebP: `VP8 `, `VP8L`, `ALPH`, `ANIM`, `ANMF` (its frames' own `ALPH`, `VP8 ` and `VP8L`), and
 *     `VP8X` with only its alpha and animation flags; not `ICCP`, `EXIF` or `XMP `.
 * A part that does not fit in what is left of the file ends it there, and anything after the end
 * of the image goes too. `null` — such an image is not given — when the file has a part no reader
 * may skip and this one does not know (an unknown critical PNG chunk, a JPEG marker outside the
 * kept and left-out ones), does not begin as its kind does, or what is kept has nothing that draws
 * a picture: a PNG without `IHDR` first, an `IDAT` and its `IEND`; a JPEG without a frame and a
 * scan; a WebP without a `VP8 ` or `VP8L` image, on its own or in a frame. A file like that is
 * broken, and a model's provider may refuse the whole call it is in — then every call after it in
 * the conversation, which gives the model its images again (#1737 review).
 */

const u16be = (bytes: Uint8Array, at: number): number =>
  ((bytes[at] as number) << 8) | (bytes[at + 1] as number);
const u32be = (bytes: Uint8Array, at: number): number =>
  (((bytes[at] as number) << 24) >>> 0) +
  (((bytes[at + 1] as number) << 16) |
    ((bytes[at + 2] as number) << 8) |
    (bytes[at + 3] as number));
const u32le = (bytes: Uint8Array, at: number): number =>
  ((bytes[at] as number) |
    ((bytes[at + 1] as number) << 8) |
    ((bytes[at + 2] as number) << 16) |
    (((bytes[at + 3] as number) << 24) >>> 0)) >>>
  0;

const ascii = (bytes: Uint8Array, at: number, text: string): boolean =>
  bytes.length >= at + text.length &&
  [...text].every((char, i) => bytes[at + i] === char.charCodeAt(0));
const fourcc = (bytes: Uint8Array, at: number): string =>
  String.fromCharCode(...bytes.subarray(at, at + 4));

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_CRITICAL = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND']);
/** The ancillary chunks kept, each with the lengths its numbers can have (PNG 3rd edition §11.3):
 *  `tRNS` one value per palette entry (at most 256) or a 2- or 6-byte colour; `gAMA` 4; `cHRM`
 *  32; `sRGB` 1; `sBIT` 1 to 4; `bKGD` 1, 2 or 6; `pHYs` 9. */
const PNG_KEPT_ANCILLARY: ReadonlyMap<string, (length: number) => boolean> = new Map([
  ['tRNS', (length: number) => length >= 1 && length <= 256],
  ['gAMA', (length: number) => length === 4],
  ['cHRM', (length: number) => length === 32],
  ['sRGB', (length: number) => length === 1],
  ['sBIT', (length: number) => length >= 1 && length <= 4],
  ['bKGD', (length: number) => length === 1 || length === 2 || length === 6],
  ['pHYs', (length: number) => length === 9],
]);

function isChunkType(bytes: Uint8Array, at: number): boolean {
  for (let i = 0; i < 4; i += 1) {
    const char = bytes[at + i] as number;
    if (!((char >= 0x41 && char <= 0x5a) || (char >= 0x61 && char <= 0x7a))) return false;
  }
  return true;
}

function pngPicture(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 8 || PNG_SIGNATURE.some((value, i) => bytes[i] !== value)) return null;
  const kept: Uint8Array[] = [bytes.subarray(0, 8)];
  const seen = new Set<string>();
  let at = 8;
  while (at + 12 <= bytes.length) {
    const length = u32be(bytes, at);
    const end = at + 12 + length;
    if (!isChunkType(bytes, at + 4) || end > bytes.length) break;
    const type = fourcc(bytes, at + 4);
    // Bit 5 of its first letter (lower case): a reader may skip the chunk.
    const ancillary = ((bytes[at + 4] as number) & 0x20) !== 0;
    if (!ancillary && !PNG_CRITICAL.has(type)) return null;
    if (kept.length === 1 && type !== 'IHDR') return null;
    const keptLength = PNG_KEPT_ANCILLARY.get(type);
    if (PNG_CRITICAL.has(type) || keptLength?.(length) === true) {
      kept.push(bytes.subarray(at, end));
      seen.add(type);
    }
    at = end;
    if (type === 'IEND') break;
  }
  return seen.has('IDAT') && seen.has('IEND') ? concat(kept) : null;
}

/** Start-of-frame markers: C0–CF but C4 (DHT), C8 (JPG) and CC (DAC). */
function isStartOfFrame(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

/** Segments with a length that draw the picture: frames, DHT, DAC, DQT, DNL, DRI. */
function isKeptJpegSegment(marker: number): boolean {
  return (
    isStartOfFrame(marker) ||
    marker === 0xc4 ||
    marker === 0xcc ||
    marker === 0xdb ||
    marker === 0xdc ||
    marker === 0xdd
  );
}

/** Adobe's APP14: "Adobe", version (2), flags (2 + 2), transform (1) — 12 bytes after its length. */
function isAdobeColourTransform(bytes: Uint8Array, at: number, length: number): boolean {
  return length === 14 && ascii(bytes, at + 4, 'Adobe');
}

/** Where a scan's entropy-coded data ends: at the first marker that is not a restart (D0–D7) or a
 *  stuffed zero (`FF 00`); fill bytes (`FF FF …`) belong to the marker after them. */
function scanEnd(bytes: Uint8Array, from: number): number {
  let at = from;
  while (at < bytes.length) {
    if (bytes[at] !== 0xff) {
      at += 1;
      continue;
    }
    let next = at + 1;
    while (next < bytes.length && bytes[next] === 0xff) next += 1;
    if (next >= bytes.length) return bytes.length;
    const marker = bytes[next] as number;
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) {
      at = next + 1;
      continue;
    }
    return at;
  }
  return bytes.length;
}

function jpegPicture(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 2 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const kept: Uint8Array[] = [bytes.subarray(0, 2)];
  let frame = false;
  let scan = false;
  let at = 2;
  while (at + 1 < bytes.length) {
    if (bytes[at] !== 0xff) return null;
    // Fill bytes: any number of 0xFF before a marker.
    while (at + 1 < bytes.length && bytes[at + 1] === 0xff) at += 1;
    if (at + 1 >= bytes.length) break;
    const marker = bytes[at + 1] as number;
    if (marker === 0xd9) {
      kept.push(bytes.subarray(at, at + 2));
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      // A marker with no segment (TEM, a restart outside a scan): nothing but itself.
      kept.push(bytes.subarray(at, at + 2));
      at += 2;
      continue;
    }
    if (at + 4 > bytes.length) break;
    const length = u16be(bytes, at + 2);
    const end = at + 2 + length;
    if (length < 2 || end > bytes.length) break;
    if (marker === 0xda) {
      // A scan: its header, then its data up to the next marker.
      const dataEnd = scanEnd(bytes, end);
      kept.push(bytes.subarray(at, dataEnd));
      scan = true;
      at = dataEnd;
      continue;
    }
    if (isStartOfFrame(marker)) frame = true;
    if (
      isKeptJpegSegment(marker) ||
      (marker === 0xee && isAdobeColourTransform(bytes, at, length))
    ) {
      kept.push(bytes.subarray(at, end));
    } else if (!((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe)) {
      return null;
    }
    at = end;
  }
  return frame && scan ? concat(kept) : null;
}

const WEBP_KEPT = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF']);
const WEBP_FRAME_KEPT = new Set(['ALPH', 'VP8 ', 'VP8L']);
/** The chunks that hold an image's pixels: one of them, on its own or in a frame, or nothing draws. */
const WEBP_IMAGE = new Set(['VP8 ', 'VP8L']);
/** VP8X flags kept: alpha (0x10) and animation (0x02); not ICC (0x20), EXIF (0x08), XMP (0x04). */
const VP8X_KEPT_FLAGS = 0x10 | 0x02;

/** The RIFF chunks from `from` to `to` that `keep` names, each padded to an even size as stored;
 *  a chunk that does not fit ends them. */
function riffChunks(
  bytes: Uint8Array,
  from: number,
  to: number,
  keep: (type: string, chunk: Uint8Array) => Uint8Array | undefined,
): Uint8Array[] {
  const kept: Uint8Array[] = [];
  let at = from;
  while (at + 8 <= to) {
    const size = u32le(bytes, at + 4);
    const end = at + 8 + size + (size % 2);
    if (at + 8 + size > to) break;
    const chunk = keep(fourcc(bytes, at), bytes.subarray(at, Math.min(end, to)));
    if (chunk !== undefined) kept.push(chunk);
    at = end;
  }
  return kept;
}

function webpPicture(bytes: Uint8Array): Uint8Array | null {
  if (!ascii(bytes, 0, 'RIFF') || !ascii(bytes, 8, 'WEBP')) return null;
  const riffEnd = Math.min(bytes.length, 8 + u32le(bytes, 4));
  let image = false;
  const chunks = riffChunks(bytes, 12, riffEnd, (type, chunk) => {
    if (!WEBP_KEPT.has(type)) return undefined;
    if (WEBP_IMAGE.has(type)) image = true;
    if (type === 'VP8X' && chunk.length > 8) {
      const copy = Uint8Array.from(chunk);
      copy[8] = (copy[8] as number) & VP8X_KEPT_FLAGS;
      return copy;
    }
    if (type === 'ANMF' && chunk.length >= 24) {
      // Its frame header (16 bytes), then the frame's own chunks.
      const size = u32le(chunk, 4);
      const frame = riffChunks(chunk, 24, 8 + size, (inner, part) => {
        if (!WEBP_FRAME_KEPT.has(inner)) return undefined;
        if (WEBP_IMAGE.has(inner)) image = true;
        return part;
      });
      return withRiffSize(fourccBytes('ANMF'), chunk.subarray(8, 24), frame);
    }
    return chunk;
  });
  return image ? withRiffSize(fourccBytes('RIFF'), fourccBytes('WEBP'), chunks) : null;
}

function fourccBytes(type: string): Uint8Array {
  return Uint8Array.from([...type].map((char) => char.charCodeAt(0)));
}

/** `type`, the size of what follows (little-endian), then `head` and `chunks`. */
function withRiffSize(
  type: Uint8Array,
  head: Uint8Array,
  chunks: readonly Uint8Array[],
): Uint8Array {
  const body = concat([head, ...chunks]);
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0, body.length, true);
  return concat([type, size, body]);
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** What a model is given of `bytes`, an image of `mediaType` (one `sniff.ts` judged): only the parts
 *  that draw it (see the module comment); `null` when it is not given. */
export function imagePictureOnly(bytes: Uint8Array, mediaType: string): Uint8Array | null {
  switch (mediaType) {
    case 'image/png':
      return pngPicture(bytes);
    case 'image/jpeg':
      return jpegPicture(bytes);
    case 'image/webp':
      return webpPicture(bytes);
    default:
      return null;
  }
}
