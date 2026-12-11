import { ATTACHMENT_PARSER_LIMITS, type AttachmentParseUnit } from '@nexttime/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readAttachment } from './read.js';
import { cfb } from './testing/cfb.js';
import { docx, p, wordDocument, xlsx } from './testing/office.js';
import { pdf } from './testing/pdf.js';
import { zip } from './testing/zip.js';

/** Lets a test make the `.docx` reader give units of its choosing, or throw. */
const override = vi.hoisted(() => ({
  units: undefined as AttachmentParseUnit[] | undefined,
  error: undefined as Error | undefined,
}));
vi.mock('./ooxml/docx.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ooxml/docx.js')>();
  return {
    ...actual,
    readDocx: async (...args: Parameters<typeof actual.readDocx>) => {
      if (override.error) throw override.error;
      return override.units ?? actual.readDocx(...args);
    },
  };
});
beforeEach(() => {
  override.units = undefined;
  override.error = undefined;
});

const parsed = (units: AttachmentParseUnit[]) => ({
  protocol: 1,
  outcome: 'parsed',
  reason: null,
  units,
});
const unreadable = (reason: string) => ({ protocol: 1, outcome: 'unreadable', reason, units: [] });
const ENCRYPTED = { protocol: 1, outcome: 'encrypted', reason: null, units: [] };

const aDocx = docx({ document: wordDocument(`${p('第一段')}${p('second')}`) });
const aXlsx = xlsx({
  sheets: [
    { name: 'Sheet1', rows: '<row r="1"><c r="A1" t="inlineStr"><is><t>a</t></is></c></row>' },
  ],
});
const aPdf = pdf([{ lines: ['page one'] }]);

describe('one file’s answer (design §6.2, §8)', () => {
  it('reads each category with its own reader', async () => {
    expect(await readAttachment(aDocx, 'document')).toEqual(
      parsed([{ kind: 'body', text: '第一段\nsecond' }]),
    );
    expect(await readAttachment(aXlsx, 'table')).toEqual(
      parsed([{ kind: 'sheet', ordinal: 1, name: 'Sheet1', text: 'a' }]),
    );
    expect(await readAttachment(aPdf, 'pdf')).toEqual(
      parsed([{ kind: 'page', number: 1, text: 'page one' }]),
    );
  });

  it('is damaged when the file is not what its category says', async () => {
    expect(await readAttachment(aXlsx, 'document')).toEqual(unreadable('damaged'));
    expect(await readAttachment(aDocx, 'table')).toEqual(unreadable('damaged'));
    expect(await readAttachment(aPdf, 'document')).toEqual(unreadable('damaged'));
    expect(await readAttachment(aDocx, 'pdf')).toEqual(unreadable('damaged'));
  });

  it('is damaged for bytes that are nothing it reads, or no bytes at all', async () => {
    for (const category of ['pdf', 'document', 'table'] as const) {
      expect(await readAttachment(Buffer.from('plain text'), category)).toEqual(
        unreadable('damaged'),
      );
      expect(await readAttachment(Buffer.alloc(0), category)).toEqual(unreadable('damaged'));
    }
    expect(await readAttachment(zip([]), 'document')).toEqual(unreadable('damaged'));
  });

  it('is encrypted for an Office file in a compound file with an encrypted package', async () => {
    const encrypted = cfb(['EncryptionInfo', 'EncryptedPackage']);
    expect(await readAttachment(encrypted, 'document')).toEqual(ENCRYPTED);
    expect(await readAttachment(encrypted, 'table')).toEqual(ENCRYPTED);
    // An old binary `.doc` renamed: a compound file without it.
    expect(await readAttachment(cfb(['WordDocument']), 'document')).toEqual(unreadable('damaged'));
    expect(await readAttachment(cfb(['x'], { loopDirectory: true }), 'table')).toEqual(
      unreadable('damaged'),
    );
  });

  it('is encrypted for a PDF that needs a password to open', async () => {
    const encrypted = pdf([{ lines: ['x'] }], { encrypt: { user: 'u', owner: 'o' } });
    expect(await readAttachment(encrypted, 'pdf')).toEqual(ENCRYPTED);
  });

  it('is over_limit as a reader says', async () => {
    const big = zip([
      {
        name: '[Content_Types].xml',
        data: '<Types/>',
        declaredSize: ATTACHMENT_PARSER_LIMITS.partBytes + 1,
      },
    ]);
    expect(await readAttachment(big, 'document')).toEqual(unreadable('over_limit'));
  });

  it('keeps nothing of what a library threw: the answer is damaged and only that', async () => {
    override.error = new Error('a library quoting the file: confidential text');
    const answer = await readAttachment(aDocx, 'document');
    expect(answer).toEqual(unreadable('damaged'));
    expect(JSON.stringify(answer)).not.toContain('confidential');
  });

  it('is damaged when its own answer would not keep the protocol', async () => {
    override.units = [];
    expect(await readAttachment(aDocx, 'document')).toEqual(unreadable('damaged'));
    override.units = [
      { kind: 'body', text: 'a' },
      { kind: 'body', text: 'b' },
    ];
    expect(await readAttachment(aDocx, 'document')).toEqual(unreadable('damaged'));
    override.units = [{ kind: 'page', number: 1, text: 'a' }];
    expect(await readAttachment(aDocx, 'document')).toEqual(unreadable('damaged'));
    override.units = [{ kind: 'body', text: 'x'.repeat(ATTACHMENT_PARSER_LIMITS.textChars + 1) }];
    expect(await readAttachment(aDocx, 'document')).toEqual(unreadable('damaged'));
  });
});
