import { readdirSync, statSync } from 'node:fs';
import type { AttachmentParserCategory } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { readAttachment } from './read.js';
import { FIXTURES, fixture, malformedCorpus } from './testing/corpus.js';
import { pdf } from './testing/pdf.js';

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
  it.each(malformedCorpus())('$name', async ({ bytes, category, reason }) => {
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
