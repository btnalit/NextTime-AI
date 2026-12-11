import { ATTACHMENT_PARSER_LIMITS } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { ParseFailure, overLimit } from '../failure.js';
import { type ZipEntry, zip } from '../testing/zip.js';
import { type OfficeZip, openOfficeZip } from './zip.js';

const reasonOf = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ParseFailure) return error.reason;
    throw error;
  }
  return 'resolved';
};

const readAll = async (archive: OfficeZip, partName: string): Promise<string> => {
  const chunks: Buffer[] = [];
  await archive.read(partName, (chunk) => {
    chunks.push(chunk);
  });
  return Buffer.concat(chunks).toString('utf8');
};

const open = (entries: ZipEntry[]) => openOfficeZip(zip(entries));

describe('an Office file’s ZIP container (design §6.3)', () => {
  it('reads a part by its OPC name: leading slash, any case, percent-encoded', async () => {
    const archive = await open([
      { name: 'word/document.xml', data: 'deflated 中文' },
      { name: 'Stored Part.xml', data: 'stored', deflate: false },
    ]);
    expect(await readAll(archive, '/word/document.xml')).toBe('deflated 中文');
    expect(await readAll(archive, '/WORD/Document.XML')).toBe('deflated 中文');
    expect(await readAll(archive, '/Stored%20Part.xml')).toBe('stored');
    expect(archive.has('/word/document.xml')).toBe(true);
    expect(archive.has('word/DOCUMENT.xml')).toBe(true);
    expect(archive.has('/word/styles.xml')).toBe(false);
    archive.close();
  });

  it('is damaged for a part that is missing, marked encrypted, or badly percent-encoded', async () => {
    const archive = await open([
      { name: 'a.xml', data: 'a' },
      { name: 'secret.xml', data: 'not really encrypted', encrypted: true },
    ]);
    expect(await reasonOf(archive.read('/b.xml', () => undefined))).toBe('damaged');
    expect(await reasonOf(archive.read('/secret.xml', () => undefined))).toBe('damaged');
    expect(await reasonOf((async () => archive.read('/a%zz', () => undefined))())).toBe('damaged');
  });

  it('is damaged when a part gives more than it declared, or less', async () => {
    const more = await open([{ name: 'a.xml', data: 'x'.repeat(4096), declaredSize: 100 }]);
    expect(await reasonOf(readAll(more, '/a.xml'))).toBe('damaged');
    const less = await open([{ name: 'a.xml', data: 'x'.repeat(100), declaredSize: 4096 }]);
    expect(await reasonOf(readAll(less, '/a.xml'))).toBe('damaged');
  });

  it('is over_limit for a part declared past partBytes, before unpacking any of it', async () => {
    const archive = await open([
      { name: 'a.xml', data: 'x', declaredSize: ATTACHMENT_PARSER_LIMITS.partBytes + 1 },
    ]);
    let unpacked = 0;
    expect(
      await reasonOf(
        archive.read('/a.xml', (chunk) => {
          unpacked += chunk.length;
        }),
      ),
    ).toBe('over_limit');
    expect(unpacked).toBe(0);
  });

  it('is over_limit when the parts read together are declared past partsTotalBytes', async () => {
    const half = ATTACHMENT_PARSER_LIMITS.partsTotalBytes / 2;
    const archive = await open([
      { name: 'a.xml', data: 'x', declaredSize: half },
      { name: 'b.xml', data: 'x', declaredSize: half },
      { name: 'c.xml', data: 'x', declaredSize: 1 },
    ]);
    // Each is checked as it is asked for, its declared size counted before it is unpacked.
    expect(await reasonOf(archive.read('/a.xml', () => undefined))).toBe('damaged');
    expect(await reasonOf(archive.read('/b.xml', () => undefined))).toBe('damaged');
    expect(await reasonOf(archive.read('/c.xml', () => undefined))).toBe('over_limit');
  });

  it('is over_limit past zipEntries, read from the central directory', async () => {
    const entries = Array.from({ length: ATTACHMENT_PARSER_LIMITS.zipEntries + 1 }, (_, n) => ({
      name: `p${n}`,
      data: '',
      deflate: false,
    }));
    expect(await reasonOf(open(entries))).toBe('over_limit');
    expect(await reasonOf(open(entries.slice(1)))).toBe('resolved');
  });

  it('is damaged for two entries whose names differ only in case', async () => {
    expect(
      await reasonOf(
        open([
          { name: 'word/document.xml', data: 'a' },
          { name: 'Word/Document.xml', data: 'b' },
        ]),
      ),
    ).toBe('damaged');
  });

  it('is damaged when it is not a ZIP, or is cut short', async () => {
    expect(await reasonOf(openOfficeZip(Buffer.from('not a zip')))).toBe('damaged');
    const whole = zip([{ name: 'a.xml', data: 'abc' }]);
    expect(await reasonOf(openOfficeZip(whole.subarray(0, whole.length - 10)))).toBe('damaged');
  });

  it('passes on what a reader threw, and stops unpacking', async () => {
    const archive = await open([{ name: 'a.xml', data: 'x'.repeat(200_000) }]);
    let chunks = 0;
    expect(
      await reasonOf(
        archive.read('/a.xml', () => {
          chunks += 1;
          throw overLimit();
        }),
      ),
    ).toBe('over_limit');
    expect(chunks).toBe(1);
    expect(
      await reasonOf(
        archive.read('/a.xml', () => {
          throw new Error('a library said something about the file');
        }),
      ),
    ).toBe('damaged');
  });
});
