import { createHash } from 'node:crypto';

/**
 * A minimal PDF writer for tests (design §6.5): pages of text lines in Helvetica, a line of CJK
 * text in a font that is not embedded (pdf.js reads it through its CMaps), a page tree that may
 * claim more pages than it has, and the standard security handler (revision 2, RC4) with a user
 * password — the file asks for it to open — or with only an owner password, which opens.
 */
export interface PdfPage {
  /** Lines of ASCII text, each its own line on the page. */
  lines?: string[];
  /** One line of text in a non-embedded Adobe-GB1 font, written as UCS-2 code units. */
  cjk?: string;
}

export interface PdfOptions {
  /** The page count the page tree claims (default: the real one). */
  claimedCount?: number;
  /** Encrypt the file: with a user password it asks for one to open; with only an owner
   *  password it opens without one. */
  encrypt?: 'user-password' | 'owner-password';
}

interface PdfObject {
  dict: string;
  stream?: Buffer;
}

const escapeText = (text: string): string => text.replace(/[\\()]/g, (c) => `\\${c}`);

const ucs2Hex = (text: string): string =>
  [...text].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0').toUpperCase()).join('');

/**
 * The standard security handler's `/O`, `/U` and 40-bit file encryption key (revision 2, `/P -44`,
 * this writer's `/ID`), worked out once with ISO 32000-1 §7.6.3.3 algorithms 2–4: from user
 * password `open-me` and owner password `own`, and from an empty user password and owner password
 * `own`. Constants, so the tests hash no passwords; pdf.test.ts opening the owner-password file
 * checks the second set, and the first was checked to open with `open-me` when it was worked out.
 */
const SECURITY = {
  'user-password': {
    o: '1e61973b4195edc80654ed636f5a922581bc399e349015e448b3ba40bb41694f',
    u: '1f25b362aa2413bf3a79fc0ca7c4027f29fe4a6c6cbac5cb4a42bd45b39bbae9',
    encryptionKey: '1ab7e38d77',
  },
  'owner-password': {
    o: '59aebc0b228d02a1dd1afd7be52ad249afdc6fd71ef9234a49bfa56eb72c801a',
    u: 'e9196a5a5338f12903c1b9eac0a3e2ce029f47bf39b7ccf121caae1950a0d35c',
    encryptionKey: '3b7d6dd56a',
  },
} as const;
const md5 = (...parts: Buffer[]): Buffer => {
  const hash = createHash('md5');
  for (const part of parts) hash.update(part);
  return hash.digest();
};

function rc4(key: Buffer, data: Buffer): Buffer {
  const state = Array.from({ length: 256 }, (_, n) => n);
  const at = (n: number): number => state[n] ?? 0;
  const swap = (a: number, b: number): void => {
    const held = at(a);
    state[a] = at(b);
    state[b] = held;
  };
  let j = 0;
  for (let i = 0; i < 256; i += 1) {
    j = (j + at(i) + (key[i % key.length] ?? 0)) & 0xff;
    swap(i, j);
  }
  const out = Buffer.alloc(data.length);
  let i = 0;
  j = 0;
  for (let n = 0; n < data.length; n += 1) {
    i = (i + 1) & 0xff;
    j = (j + at(i)) & 0xff;
    swap(i, j);
    out[n] = (data[n] ?? 0) ^ at((at(i) + at(j)) & 0xff);
  }
  return out;
}

export function pdf(pages: readonly PdfPage[], options: PdfOptions = {}): Buffer {
  const objects: PdfObject[] = [];
  const add = (dict: string, stream?: Buffer): number => {
    objects.push({ dict, stream });
    return objects.length;
  };
  const catalog = add('');
  const tree = add('');
  const helvetica = add(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  );
  const descendant = add(
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor << /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 80 >> /DW 1000 >>',
  );
  const cjkFont = add(
    `<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [${descendant} 0 R] >>`,
  );
  const kids: number[] = [];
  for (const page of pages) {
    const operations = ['BT', '/F1 12 Tf', '72 720 Td'];
    for (const [index, line] of (page.lines ?? []).entries()) {
      if (index > 0) operations.push('0 -16 Td');
      operations.push(`(${escapeText(line)}) Tj`);
    }
    if (page.cjk !== undefined) {
      if ((page.lines ?? []).length > 0) operations.push('0 -16 Td');
      operations.push('/F2 12 Tf', `<${ucs2Hex(page.cjk)}> Tj`);
    }
    operations.push('ET');
    const content = add('', Buffer.from(operations.join('\n'), 'latin1'));
    kids.push(
      add(
        `<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${helvetica} 0 R /F2 ${cjkFont} 0 R >> >> /Contents ${content} 0 R >>`,
      ),
    );
  }
  objects[catalog - 1] = { dict: `<< /Type /Catalog /Pages ${tree} 0 R >>` };
  objects[tree - 1] = {
    dict: `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${
      options.claimedCount ?? kids.length
    } >>`,
  };

  // Revision 2 of the standard security handler: a 40-bit key, every string and stream RC4'd with
  // a key of its own object's number (ISO 32000-1 §7.6.2, algorithm 1). `SECURITY` was worked out
  // for this `/ID`.
  const id = md5(Buffer.from('nexttime-attachment-parser-test'));
  let trailerExtra = '';
  if (options.encrypt !== undefined) {
    const security = SECURITY[options.encrypt];
    const encryptionKey = Buffer.from(security.encryptionKey, 'hex');
    const objectKey = (number: number): Buffer => {
      const suffix = Buffer.alloc(5);
      suffix.writeUIntLE(number, 0, 3);
      return md5(encryptionKey, suffix).subarray(0, 10);
    };
    for (const [index, object] of objects.entries()) {
      const own = objectKey(index + 1);
      object.dict = object.dict.replace(
        /\(([^()\\]*)\)/g,
        (_, text: string) => `<${rc4(own, Buffer.from(text, 'latin1')).toString('hex')}>`,
      );
      if (object.stream !== undefined) object.stream = rc4(own, object.stream);
    }
    // The encryption dictionary itself is never encrypted.
    const encryptDict = add(
      `<< /Filter /Standard /V 1 /R 2 /O <${security.o}> /U <${security.u}> /P -44 >>`,
    );
    trailerExtra = ` /Encrypt ${encryptDict} 0 R`;
  }

  const parts: Buffer[] = [];
  let length = 0;
  const push = (part: Buffer): void => {
    parts.push(part);
    length += part.length;
  };
  push(Buffer.from('%PDF-1.7\n', 'latin1'));
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(length);
    if (object.stream === undefined) {
      push(Buffer.from(`${index + 1} 0 obj\n${object.dict}\nendobj\n`, 'latin1'));
    } else {
      push(Buffer.from(`${index + 1} 0 obj\n<< /Length ${object.stream.length} >>\nstream\n`));
      push(object.stream);
      push(Buffer.from('\nendstream\nendobj\n', 'latin1'));
    }
  }
  const xref = length;
  let tail = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) tail += `${String(offset).padStart(10, '0')} 00000 n \n`;
  const hexId = id.toString('hex');
  tail += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R /ID [<${hexId}> <${hexId}>]${trailerExtra} >>\nstartxref\n${xref}\n%%EOF\n`;
  push(Buffer.from(tail, 'latin1'));
  return Buffer.concat(parts);
}
