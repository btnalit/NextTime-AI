import { describe, expect, it } from 'vitest';
import { imagePictureOnly } from './image-metadata.js';

/**
 * application/attachment/image-metadata (C-005 AT3, design 4.16): a model is given only the parts
 * of an image's file that draw the picture — its text (PNG text chunks and `eXIf`, JPEG `COM` and
 * `APPn`, WebP `EXIF` and `XMP `) never. The files here are built part by part; what a part holds
 * is filler, never a picture. Every text in them is fake.
 */

const TEXT = 'FAKE-TEXT about a place and a person';
const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));
const u16be = (value: number) => [(value >> 8) & 0xff, value & 0xff];
const u32be = (value: number) => [
  (value >>> 24) & 0xff,
  (value >> 16) & 0xff,
  (value >> 8) & 0xff,
  value & 0xff,
];
const u32le = (value: number) => [
  value & 0xff,
  (value >> 8) & 0xff,
  (value >> 16) & 0xff,
  (value >>> 24) & 0xff,
];
const filler = (length: number, from = 1) =>
  Array.from({ length }, (_, i) => ((from + i) % 0xfe) + 1);
const bytes = (...parts: number[][]) => Uint8Array.from(parts.flat());
const holdsText = (image: Uint8Array | null) =>
  image !== null && Buffer.from(image).toString('latin1').includes(TEXT);

describe('PNG', () => {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  /** A chunk: its length, type, data, and a CRC (not checked: nothing is decoded). */
  const chunk = (type: string, data: number[]) => [
    ...u32be(data.length),
    ...ascii(type),
    ...data,
    0xde,
    0xad,
    0xbe,
    0xef,
  ];
  const ihdr = chunk('IHDR', [...u32be(640), ...u32be(480), 8, 6, 0, 0, 0]);
  const idat = chunk('IDAT', filler(40));
  const iend = chunk('IEND', []);

  it('keeps the chunks that draw it, in order; leaves out its text, Exif, profile, time, animation and private chunks, and what follows IEND', () => {
    const drawn = [
      ihdr,
      chunk('sRGB', [0]),
      chunk('gAMA', u32be(45455)),
      chunk('cHRM', filler(32)),
      chunk('sBIT', [8, 8, 8, 8]),
      chunk('PLTE', filler(9)),
      chunk('tRNS', [0]),
      chunk('bKGD', [0, 0]),
      chunk('pHYs', [...u32be(2835), ...u32be(2835), 1]),
      idat,
      chunk('IDAT', filler(12, 50)),
      iend,
    ];
    const file = bytes(
      signature,
      ihdr,
      chunk('tEXt', ascii(`Comment\0${TEXT}`)),
      chunk('sRGB', [0]),
      chunk('iCCP', ascii(`${TEXT}\0\0`)),
      chunk('gAMA', u32be(45455)),
      chunk('cHRM', filler(32)),
      chunk('sBIT', [8, 8, 8, 8]),
      chunk('acTL', [...u32be(2), ...u32be(0)]),
      chunk('PLTE', filler(9)),
      chunk('tRNS', [0]),
      chunk('bKGD', [0, 0]),
      chunk('pHYs', [...u32be(2835), ...u32be(2835), 1]),
      chunk('eXIf', ascii(`MM\0*${TEXT}`)),
      chunk('fcTL', filler(26)),
      idat,
      chunk('zTXt', ascii(`Author\0\0${TEXT}`)),
      chunk('IDAT', filler(12, 50)),
      chunk('fdAT', filler(16)),
      chunk('iTXt', ascii(`Description\0\0\0\0\0${TEXT}`)),
      chunk('tIME', filler(7)),
      chunk('prVt', ascii(TEXT)),
      iend,
      // After IEND, even a chunk that would draw.
      chunk('IDAT', ascii(TEXT)),
      ascii(TEXT),
    );
    expect(holdsText(file)).toBe(true);
    const picture = imagePictureOnly(file, 'image/png');
    expect(picture).toEqual(bytes(signature, ...drawn));
    expect(holdsText(picture)).toBe(false);
  });

  it('a file that is all picture comes back as it is', () => {
    const file = bytes(signature, ihdr, idat, iend);
    expect(imagePictureOnly(file, 'image/png')).toEqual(file);
  });

  it('a chunk kept for its numbers goes when it is longer than its numbers (#1737 review)', () => {
    // pHYs is 9 bytes: one carrying text after them holds more than numbers.
    const pHYsWithText = chunk('pHYs', [...u32be(2835), ...u32be(2835), 1, ...ascii(TEXT)]);
    const file = bytes(signature, ihdr, pHYsWithText, idat, iend);
    expect(holdsText(file)).toBe(true);
    expect(imagePictureOnly(file, 'image/png')).toEqual(bytes(signature, ihdr, idat, iend));
    // Each kept chunk at a length its numbers cannot have.
    for (const wrong of [
      chunk('tRNS', []),
      chunk('tRNS', filler(257)),
      chunk('gAMA', filler(5)),
      chunk('cHRM', filler(31)),
      chunk('sRGB', [0, 0]),
      chunk('sBIT', filler(5)),
      chunk('bKGD', filler(3)),
      chunk('pHYs', filler(8)),
    ]) {
      expect(imagePictureOnly(bytes(signature, ihdr, wrong, idat, iend), 'image/png')).toEqual(
        bytes(signature, ihdr, idat, iend),
      );
    }
    // And at each length they can: kept.
    const right = [
      chunk('tRNS', filler(256)),
      chunk('tRNS', filler(6)),
      chunk('sBIT', [8]),
      chunk('bKGD', [3]),
      chunk('bKGD', filler(6)),
    ];
    expect(imagePictureOnly(bytes(signature, ihdr, ...right, idat, iend), 'image/png')).toEqual(
      bytes(signature, ihdr, ...right, idat, iend),
    );
  });

  it('a chunk that does not fit, or is not named in letters, ends the file there — and one ended before IEND is not given', () => {
    const cut = chunk('tEXt', ascii(`Comment\0${TEXT}`)).slice(0, 20);
    expect(imagePictureOnly(bytes(signature, ihdr, idat, cut), 'image/png')).toBeNull();
    expect(imagePictureOnly(bytes(signature, ihdr, idat, iend, cut), 'image/png')).toEqual(
      bytes(signature, ihdr, idat, iend),
    );
    const unnamed = [...u32be(4), 0, 0, 0, 0, ...ascii('ABCD'), 0, 0, 0, 0];
    expect(imagePictureOnly(bytes(signature, ihdr, unnamed, idat, iend), 'image/png')).toBeNull();
  });

  it('nothing that draws a picture: not given (#1737 review)', () => {
    // Its header only, an image ended before its data (a chunk named with a digit after IHDR),
    // data and no end, or no header first: a broken file, which a provider may refuse with the
    // whole call.
    expect(imagePictureOnly(bytes(signature, ihdr), 'image/png')).toBeNull();
    expect(
      imagePictureOnly(bytes(signature, ihdr, chunk('t3Xt', ascii(TEXT)), idat, iend), 'image/png'),
    ).toBeNull();
    expect(imagePictureOnly(bytes(signature, ihdr, idat), 'image/png')).toBeNull();
    expect(imagePictureOnly(bytes(signature, ihdr, iend), 'image/png')).toBeNull();
    expect(
      imagePictureOnly(bytes(signature, chunk('sRGB', [0]), ihdr, idat, iend), 'image/png'),
    ).toBeNull();
  });

  it('a critical chunk it does not know, or no PNG signature: not given', () => {
    expect(
      imagePictureOnly(bytes(signature, ihdr, chunk('ABCD', [1]), idat, iend), 'image/png'),
    ).toBeNull();
    expect(imagePictureOnly(bytes([0x89, 0x50, 0x4e, 0x47], ihdr), 'image/png')).toBeNull();
  });
});

describe('JPEG', () => {
  const soi = [0xff, 0xd8];
  const eoi = [0xff, 0xd9];
  const segment = (marker: number, data: number[]) => [
    0xff,
    marker,
    ...u16be(data.length + 2),
    ...data,
  ];
  const dqt = segment(0xdb, filler(65));
  const sof0 = segment(0xc0, [8, ...u16be(480), ...u16be(640), 3, ...filler(9)]);
  const dht = segment(0xc4, filler(30));
  const dri = segment(0xdd, u16be(4));
  const sos = segment(0xda, [3, ...filler(6), 0, 63, 0]);
  // Scan data with a stuffed zero (FF 00) and a restart (FF D0) in it: both part of the scan.
  const scan = [...filler(20), 0xff, 0x00, ...filler(10), 0xff, 0xd0, ...filler(10)];

  it('keeps the frame, its tables and every scan with its data; leaves out APP0–APP15, comments and what follows EOI', () => {
    const file = bytes(
      soi,
      segment(0xe0, ascii('JFIF\0\x01\x02\0\0\x01\0\x01\0\0')),
      segment(0xe1, ascii(`Exif\0\0MM\0*${TEXT}`)),
      segment(0xe1, ascii(`http://ns.adobe.com/xap/1.0/\0${TEXT}`)),
      segment(0xe2, ascii(`ICC_PROFILE\0\x01\x01${TEXT}`)),
      segment(0xfe, ascii(TEXT)),
      dqt,
      sof0,
      segment(0xed, ascii(`Photoshop 3.0\0${TEXT}`)),
      dht,
      dri,
      sos,
      scan,
      // Between the scans of a progressive file.
      segment(0xfe, ascii(TEXT)),
      [0xff, 0xff],
      dht,
      sos,
      scan,
      eoi,
      ascii(TEXT),
    );
    expect(holdsText(file)).toBe(true);
    const picture = imagePictureOnly(file, 'image/jpeg');
    expect(picture).toEqual(bytes(soi, dqt, sof0, dht, dri, sos, scan, dht, sos, scan, eoi));
    expect(holdsText(picture)).toBe(false);
  });

  it("keeps Adobe's colour transform (APP14, 12 bytes of numbers), and no other APP14", () => {
    const adobe = segment(0xee, [...ascii('Adobe'), 0, 100, 0, 0, 0, 0, 2]);
    const file = bytes(soi, adobe, segment(0xee, ascii(`Adobe${TEXT}`)), dqt, sof0, sos, scan, eoi);
    expect(imagePictureOnly(file, 'image/jpeg')).toEqual(
      bytes(soi, adobe, dqt, sof0, sos, scan, eoi),
    );
  });

  it('a segment that does not fit ends the file there; no EOI is no matter', () => {
    const cut = segment(0xfe, ascii(TEXT)).slice(0, 10);
    expect(imagePictureOnly(bytes(soi, dqt, sof0, sos, scan, cut), 'image/jpeg')).toEqual(
      bytes(soi, dqt, sof0, sos, scan),
    );
    expect(imagePictureOnly(bytes(soi, dqt, sof0, sos, scan), 'image/jpeg')).toEqual(
      bytes(soi, dqt, sof0, sos, scan),
    );
  });

  it('no frame or no scan — nothing that draws a picture: not given (#1737 review)', () => {
    const cut = segment(0xfe, ascii(TEXT)).slice(0, 10);
    expect(imagePictureOnly(bytes(soi, dqt, sof0, cut), 'image/jpeg')).toBeNull();
    expect(imagePictureOnly(bytes(soi, dqt, sof0, eoi), 'image/jpeg')).toBeNull();
    expect(imagePictureOnly(bytes(soi, dqt, dht, sos, scan, eoi), 'image/jpeg')).toBeNull();
    expect(imagePictureOnly(bytes(soi, segment(0xfe, ascii(TEXT)), eoi), 'image/jpeg')).toBeNull();
  });

  it('a marker it does not know, bytes that are not a marker, or no SOI: not given', () => {
    expect(imagePictureOnly(bytes(soi, segment(0xc8, [1, 2]), sof0, eoi), 'image/jpeg')).toBeNull();
    expect(imagePictureOnly(bytes(soi, segment(0xf0, [1, 2]), sof0, eoi), 'image/jpeg')).toBeNull();
    expect(imagePictureOnly(bytes(soi, dqt, [0x12, 0x34], sof0), 'image/jpeg')).toBeNull();
    expect(imagePictureOnly(bytes(dqt, sof0, eoi), 'image/jpeg')).toBeNull();
  });
});

describe('WebP', () => {
  /** A chunk: its FourCC, size (little-endian), data, and a pad byte when the size is odd. */
  const chunk = (type: string, data: number[]) => [
    ...ascii(type),
    ...u32le(data.length),
    ...data,
    ...(data.length % 2 === 1 ? [0] : []),
  ];
  const riff = (...chunks: number[][]) => {
    const body = [...ascii('WEBP'), ...chunks.flat()];
    return bytes(ascii('RIFF'), u32le(body.length), body);
  };
  const vp8 = chunk('VP8 ', filler(31));
  const alph = chunk('ALPH', filler(9));
  /** VP8X: flags, 3 reserved bytes, canvas width − 1 and height − 1 (24 bits each). */
  const vp8x = (flags: number) => chunk('VP8X', [flags, 0, 0, 0, 0x7f, 0x02, 0, 0xdf, 0x01, 0]);
  const frameHeader = filler(16, 7);

  it('keeps the frames and their alpha; leaves out ICCP, EXIF and XMP, each flag of them, and a frame’s own extra chunks', () => {
    const file = riff(
      vp8x(0x20 | 0x10 | 0x08 | 0x04 | 0x02),
      chunk('ICCP', ascii(TEXT)),
      chunk('ANIM', filler(6)),
      chunk('ANMF', [...frameHeader, ...alph, ...chunk('XMP ', ascii(TEXT)), ...vp8]),
      chunk('ANMF', [...frameHeader, ...chunk('VP8L', filler(12))]),
      chunk('EXIF', ascii(`MM\0*${TEXT}`)),
      chunk('XMP ', ascii(TEXT)),
      chunk('TEXT', ascii(TEXT)),
    );
    expect(holdsText(file)).toBe(true);
    const picture = imagePictureOnly(file, 'image/webp');
    expect(picture).toEqual(
      riff(
        vp8x(0x10 | 0x02),
        chunk('ANIM', filler(6)),
        chunk('ANMF', [...frameHeader, ...alph, ...vp8]),
        chunk('ANMF', [...frameHeader, ...chunk('VP8L', filler(12))]),
      ),
    );
    expect(holdsText(picture)).toBe(false);
  });

  it('a still image with its own data only comes back as it is; what follows the RIFF size goes', () => {
    const file = riff(chunk('VP8L', filler(13)));
    expect(imagePictureOnly(file, 'image/webp')).toEqual(file);
    expect(imagePictureOnly(bytes([...file], ascii(TEXT)), 'image/webp')).toEqual(file);
    // A chunk that does not fit ends it there.
    const cut = riff(vp8, chunk('EXIF', ascii(TEXT))).slice(0, -4);
    expect(imagePictureOnly(cut, 'image/webp')).toEqual(riff(vp8));
  });

  it('a chunk after the size RIFF gives, even one that would draw, goes (#1737 review)', () => {
    const file = riff(chunk('VP8L', filler(13)));
    // A whole VP8 chunk after the RIFF: still not the picture's.
    expect(imagePictureOnly(bytes([...file], vp8), 'image/webp')).toEqual(file);
    expect(imagePictureOnly(bytes([...file], alph, vp8), 'image/webp')).toEqual(file);
  });

  it('no VP8 or VP8L image, on its own or in a frame — nothing that draws a picture: not given (#1737 review)', () => {
    expect(imagePictureOnly(riff(vp8x(0x08), chunk('EXIF', ascii(TEXT))), 'image/webp')).toBeNull();
    expect(imagePictureOnly(riff(alph), 'image/webp')).toBeNull();
    expect(
      imagePictureOnly(
        riff(vp8x(0x02), chunk('ANIM', filler(6)), chunk('ANMF', [...frameHeader, ...alph])),
        'image/webp',
      ),
    ).toBeNull();
    expect(imagePictureOnly(riff(), 'image/webp')).toBeNull();
  });

  it('not RIFF and WEBP: not given', () => {
    expect(
      imagePictureOnly(bytes(ascii('RIFX'), u32le(4), ascii('WEBP')), 'image/webp'),
    ).toBeNull();
    expect(
      imagePictureOnly(bytes(ascii('RIFF'), u32le(4), ascii('WAVE')), 'image/webp'),
    ).toBeNull();
  });
});

it('another kind of file: not given', () => {
  expect(imagePictureOnly(Uint8Array.from(ascii('GIF89a')), 'image/gif')).toBeNull();
});
