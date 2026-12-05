import { describe, expect, it } from 'vitest';
import { imageSize, imageSummary } from './image.js';

/**
 * application/attachment/image (C-005 AT3): an image's size comes from its header — PNG's `IHDR`,
 * JPEG's first start-of-frame segment, WebP's first chunk — and `null` when the header does not
 * say. Every image here is a header and nothing else.
 */

const bytes = (...values: number[]) => Uint8Array.from(values);
const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));
const u16be = (value: number) => [(value >> 8) & 0xff, value & 0xff];
const u16le = (value: number) => [value & 0xff, (value >> 8) & 0xff];
const u24le = (value: number) => [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff];
const u32be = (value: number) => [
  (value >>> 24) & 0xff,
  (value >> 16) & 0xff,
  (value >> 8) & 0xff,
  value & 0xff,
];

function png(width: number, height: number): Uint8Array {
  return bytes(
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...u32be(13),
    ...ascii('IHDR'),
    ...u32be(width),
    ...u32be(height),
    8,
    6,
    0,
    0,
    0,
  );
}

/** A segment: marker, then its length (which counts itself) and `body`. */
const segment = (marker: number, body: number[]) => [
  0xff,
  marker,
  ...u16be(body.length + 2),
  ...body,
];
/** A start-of-frame body: precision, height, width, one component. */
const frame = (width: number, height: number) => [
  8,
  ...u16be(height),
  ...u16be(width),
  1,
  1,
  0x11,
  0,
];

function jpeg(...segments: number[][]): Uint8Array {
  return bytes(0xff, 0xd8, ...segments.flat());
}

const riff = (chunk: number[]) => [...ascii('RIFF'), ...u32be(0), ...ascii('WEBP'), ...chunk];

function webpLossy(width: number, height: number): Uint8Array {
  // `VP8 `, its size, the frame tag (3), the start code, then the size (2 bits of scale above).
  return bytes(
    ...riff([
      ...ascii('VP8 '),
      ...u32be(0),
      0,
      0,
      0,
      0x9d,
      0x01,
      0x2a,
      ...u16le(width | 0x4000),
      ...u16le(height | 0x8000),
    ]),
  );
}

function webpLossless(width: number, height: number): Uint8Array {
  const w = width - 1;
  const h = height - 1;
  return bytes(
    ...riff([
      ...ascii('VP8L'),
      ...u32be(0),
      0x2f,
      w & 0xff,
      ((w >> 8) & 0x3f) | ((h & 0x03) << 6),
      (h >> 2) & 0xff,
      (h >> 10) & 0x0f,
    ]),
  );
}

function webpExtended(width: number, height: number): Uint8Array {
  return bytes(
    ...riff([
      ...ascii('VP8X'),
      ...u32be(0),
      0x10,
      0,
      0,
      0,
      ...u24le(width - 1),
      ...u24le(height - 1),
    ]),
  );
}

describe('imageSize — PNG', () => {
  it('reads IHDR', () => {
    expect(imageSize(png(640, 480), 'image/png')).toEqual({ width: 640, height: 480 });
    expect(imageSize(png(1, 0x7fffffff), 'image/png')).toEqual({ width: 1, height: 0x7fffffff });
  });

  it('is null for a size of 0, a first chunk that is not IHDR, or a cut header', () => {
    expect(imageSize(png(0, 480), 'image/png')).toBeNull();
    const notIhdr = png(640, 480);
    notIhdr.set(ascii('IDAT'), 12);
    expect(imageSize(notIhdr, 'image/png')).toBeNull();
    expect(imageSize(png(640, 480).slice(0, 23), 'image/png')).toBeNull();
  });
});

describe('imageSize — JPEG', () => {
  it('reads the first start-of-frame segment, walking those before it', () => {
    const app0 = segment(0xe0, [...ascii('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
    const dqt = segment(0xdb, new Array(65).fill(1));
    expect(imageSize(jpeg(app0, dqt, segment(0xc0, frame(1024, 768))), 'image/jpeg')).toEqual({
      width: 1024,
      height: 768,
    });
    // Progressive (SOF2).
    expect(imageSize(jpeg(segment(0xc2, frame(3, 2))), 'image/jpeg')).toEqual({
      width: 3,
      height: 2,
    });
  });

  it('skips DHT, JPG and DAC, which sit among the start-of-frame markers', () => {
    const dht = segment(0xc4, new Array(29).fill(0));
    const dac = segment(0xcc, [0, 0]);
    expect(imageSize(jpeg(dht, dac, segment(0xc1, frame(50, 60))), 'image/jpeg')).toEqual({
      width: 50,
      height: 60,
    });
  });

  it('steps over fill bytes and markers with no segment', () => {
    const image = bytes(0xff, 0xd8, 0xff, 0xff, 0xff, 0x01, ...segment(0xc0, frame(7, 9)));
    expect(imageSize(image, 'image/jpeg')).toEqual({ width: 7, height: 9 });
  });

  it('is null when scan data or the end comes first, for a height left to DNL, and when cut', () => {
    expect(imageSize(jpeg(segment(0xda, [1, 2, 3])), 'image/jpeg')).toBeNull();
    expect(imageSize(jpeg([0xff, 0xd9]), 'image/jpeg')).toBeNull();
    expect(imageSize(jpeg(segment(0xc0, frame(100, 0))), 'image/jpeg')).toBeNull();
    expect(imageSize(jpeg(segment(0xc0, frame(100, 100))).slice(0, 10), 'image/jpeg')).toBeNull();
    expect(imageSize(jpeg([0x00, 0x00]), 'image/jpeg')).toBeNull();
    expect(imageSize(jpeg([0xff, 0xe0, 0x00, 0x01]), 'image/jpeg')).toBeNull();
  });
});

describe('imageSize — WebP', () => {
  it('reads a lossy, a lossless and an extended one', () => {
    expect(imageSize(webpLossy(800, 600), 'image/webp')).toEqual({ width: 800, height: 600 });
    expect(imageSize(webpLossless(16383, 3), 'image/webp')).toEqual({ width: 16383, height: 3 });
    expect(imageSize(webpLossless(1, 16384), 'image/webp')).toEqual({ width: 1, height: 16384 });
    expect(imageSize(webpExtended(20000, 1), 'image/webp')).toEqual({ width: 20000, height: 1 });
  });

  it('is null without the start code or signature, for an unknown chunk, and when cut', () => {
    const noStart = webpLossy(800, 600);
    noStart[23] = 0;
    expect(imageSize(noStart, 'image/webp')).toBeNull();
    const noSignature = webpLossless(10, 10);
    noSignature[20] = 0;
    expect(imageSize(noSignature, 'image/webp')).toBeNull();
    const unknown = webpExtended(10, 10);
    unknown.set(ascii('ALPH'), 12);
    expect(imageSize(unknown, 'image/webp')).toBeNull();
    expect(imageSize(webpLossy(800, 600).slice(0, 29), 'image/webp')).toBeNull();
    expect(imageSize(webpExtended(10, 10).slice(0, 29), 'image/webp')).toBeNull();
  });
});

describe('imageSize — other types', () => {
  it('is null for a media type it does not read', () => {
    expect(imageSize(png(640, 480), 'image/gif')).toBeNull();
    expect(imageSize(png(640, 480), 'application/pdf')).toBeNull();
  });
});

describe('imageSummary', () => {
  it('gives the size and nothing of text', () => {
    expect(imageSummary({ width: 3, height: 4 })).toEqual({
      chars: null,
      lines: null,
      pages: null,
      sheets: null,
      rows: null,
      width: 3,
      height: 4,
      ocr: false,
    });
  });
});
