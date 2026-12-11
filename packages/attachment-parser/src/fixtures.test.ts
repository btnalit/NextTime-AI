import { readFileSync, readdirSync, statSync } from 'node:fs';
import { ATTACHMENT_PARSER_LIMITS, type AttachmentParserCategory } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { readAttachment } from './read.js';
import { docx, wordDocument, xlsx } from './testing/office.js';
import { pdf } from './testing/pdf.js';
import { zip } from './testing/zip.js';

const FIXTURES = new URL('../test/fixtures/', import.meta.url);
const fixture = (name: string): Buffer => readFileSync(new URL(name, FIXTURES));

/** The text of every unit, for checks that must hold whatever the snapshot says. */
const allText = async (name: string, category: AttachmentParserCategory): Promise<string> => {
  const answer = await readAttachment(fixture(name), category);
  return answer.units.map((unit) => unit.text).join('\n');
};

describe('files made with an office suite (design §6.5; test/fixtures/README.md)', () => {
  it('are each 50 KB or less', () => {
    for (const name of readdirSync(FIXTURES)) {
      expect(statSync(new URL(name, FIXTURES)).size, name).toBeLessThanOrEqual(50 * 1024);
    }
  });

  it.each([
    ['sample.docx', 'document'],
    ['sample.xlsx', 'table'],
    ['sample.pdf', 'pdf'],
    ['encrypted.pdf', 'pdf'],
    ['owner-password.pdf', 'pdf'],
  ] as const)('%s reads as its snapshot', async (name, category) => {
    expect(await readAttachment(fixture(name), category)).toMatchSnapshot();
  });

  it('a document: inserted text, not deleted text, comments or hidden text; footnotes after', async () => {
    const text = await allText('sample.docx', 'document');
    expect(text).toContain('新增的文字');
    expect(text).not.toContain('删掉的文字');
    expect(text).not.toContain('批注内容不读');
    expect(text).not.toContain('隐藏文字');
    expect(text).toContain('合并的两格\t\t多行 单元格');
    expect(text.endsWith('脚注正文')).toBe(true);
  });

  it('a workbook: visible worksheets only, dates as dates, formulas as their values', async () => {
    const answer = await readAttachment(fixture('sample.xlsx'), 'table');
    expect(answer.units.map((unit) => (unit.kind === 'sheet' ? unit.name : unit.kind))).toEqual([
      '数据',
      'Second',
    ]);
    const text = await allText('sample.xlsx', 'table');
    expect(text).not.toContain('不应读到');
    expect(text).toContain('苹果\t2024-03-05\t3\t6');
    expect(text).toContain('1999-12-31T13:45:00');
    expect(text).toContain('08:30:00');
  });
});

describe('malformed files (design §6.5): each ends unreadable within the limits', () => {
  const valid = docx({ document: wordDocument('<w:p><w:r><w:t>x</w:t></w:r></w:p>') });
  const document = (body: string) =>
    docx({
      document: `<?xml version="1.0"?>${body}`,
    });
  const cases: [string, Buffer, AttachmentParserCategory, string][] = [
    ['a .docx cut short', valid.subarray(0, valid.length - 30), 'document', 'damaged'],
    [
      'a .xlsx cut short',
      xlsx({ sheets: [{ name: 'S', rows: '' }] }).subarray(0, 200),
      'table',
      'damaged',
    ],
    ['a PDF cut short', fixture('sample.pdf').subarray(0, 4000), 'pdf', 'damaged'],
    [
      'a ZIP entry larger than it declares',
      zip([{ name: '[Content_Types].xml', data: '<Types/>'.repeat(1000), declaredSize: 10 }]),
      'document',
      'damaged',
    ],
    [
      'a ZIP past zipEntries',
      zip(
        Array.from({ length: ATTACHMENT_PARSER_LIMITS.zipEntries + 1 }, (_, n) => ({
          name: `p${n}`,
          data: '',
          deflate: false,
        })),
      ),
      'document',
      'over_limit',
    ],
    [
      'XML with DTD entities',
      document('<!DOCTYPE d [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;">]><d>&b;</d>'),
      'document',
      'damaged',
    ],
    [
      'XML nested 300 deep',
      document(`${'<w:p>'.repeat(300)}${'</w:p>'.repeat(300)}`),
      'document',
      'damaged',
    ],
    ['random bytes after a ZIP signature', withSignature('PK\u0003\u0004'), 'document', 'damaged'],
    ['random bytes after a PDF signature', withSignature('%PDF-1.7\n'), 'pdf', 'damaged'],
    [
      'random bytes after a compound file signature',
      withSignature('ÐÏ\u0011à¡±\u001aá'),
      'table',
      'damaged',
    ],
  ];

  it.each(cases)('%s', async (_, bytes, category, reason) => {
    expect(await readAttachment(bytes, category)).toEqual({
      protocol: 1,
      outcome: 'unreadable',
      reason,
      units: [],
    });
  });

  it('a PDF claiming a million pages: read as the pages it has, which pdf.js counts', async () => {
    expect(
      await readAttachment(pdf([{ lines: ['one'] }], { claimedCount: 1_000_000 }), 'pdf'),
    ).toEqual({
      protocol: 1,
      outcome: 'parsed',
      reason: null,
      units: [{ kind: 'page', number: 1, text: 'one' }],
    });
  });
});

/** 64 KiB of fixed pseudo-random bytes (the same on every run) after `signature`. */
function withSignature(signature: string): Buffer {
  const bytes = Buffer.alloc(64 * 1024);
  let state = 0x2545f491;
  for (let at = 0; at < bytes.length; at += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    bytes[at] = state & 0xff;
  }
  return Buffer.concat([Buffer.from(signature, 'latin1'), bytes]);
}
