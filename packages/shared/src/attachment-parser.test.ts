import { describe, expect, it } from 'vitest';
import {
  ATTACHMENT_PARSER_CATEGORY_VALUES,
  ATTACHMENT_PARSER_LIMITS,
  ATTACHMENT_PARSER_PROTOCOL_VERSION,
  ATTACHMENT_PARSER_UNIT_KIND,
  ATTACHMENT_PARSE_READ_MARGIN_MS,
  ATTACHMENT_PARSE_TIMEOUT_DEFAULT_MS,
  ATTACHMENT_PARSE_TIMEOUT_ENV,
  ATTACHMENT_PARSE_TIMEOUT_MAX_MS,
  ATTACHMENT_PARSE_TIMEOUT_MIN_MS,
  type AttachmentParseResult,
  AttachmentParseResultSchema,
  attachmentParseReadTimeoutMs,
  attachmentParseResultSchemaFor,
  attachmentParseTimeoutMs,
  isAttachmentSheetName,
} from './attachment-parser.js';
import { ATTACHMENT_FILE_BYTES_CEILING } from './attachment.js';
import { ATTACHMENT_CATEGORY_VALUES } from './enums.js';

/**
 * attachment-parser (C-005, AT4a; docs/attachment-parser-design-2026-12-11.md §6.2, §6.3): the
 * protocol the kernel and the attachment parser share. The parser's answer is not trusted (I-AP3):
 * the schema is where the kernel refuses one that breaks a rule of the protocol, so each rule is
 * pinned here with an answer that breaks only it.
 */

const MIB = 1024 * 1024;

const pdf: AttachmentParseResult = {
  protocol: 1,
  outcome: 'parsed',
  reason: null,
  units: [
    { kind: 'page', number: 1, text: 'first page\n' },
    { kind: 'page', number: 2, text: '' },
    { kind: 'page', number: 3, text: 'third page\n' },
  ],
};

const table: AttachmentParseResult = {
  protocol: 1,
  outcome: 'parsed',
  reason: null,
  units: [
    { kind: 'sheet', ordinal: 1, name: 'Q4', text: 'a\tb\n1\t2\n' },
    { kind: 'sheet', ordinal: 2, name: '#3', text: '' },
  ],
};

const document: AttachmentParseResult = {
  protocol: 1,
  outcome: 'parsed',
  reason: null,
  units: [{ kind: 'body', text: 'one paragraph\nanother\n' }],
};

function issuePaths(value: unknown): string[] {
  return (AttachmentParseResultSchema.safeParse(value).error?.issues ?? []).map((issue) =>
    issue.path.join('.'),
  );
}

describe('the parser protocol (§6.2)', () => {
  it('is version 1, and reads only the three categories the kernel does not read itself', () => {
    expect(ATTACHMENT_PARSER_PROTOCOL_VERSION).toBe(1);
    expect([...ATTACHMENT_PARSER_CATEGORY_VALUES].sort()).toEqual(['document', 'pdf', 'table']);
    // Each one is a category the platform knows; text and images stay the kernel's own.
    for (const category of ATTACHMENT_PARSER_CATEGORY_VALUES) {
      expect(ATTACHMENT_CATEGORY_VALUES).toContain(category);
    }
    expect(ATTACHMENT_PARSER_CATEGORY_VALUES).not.toContain('text');
    expect(ATTACHMENT_PARSER_CATEGORY_VALUES).not.toContain('image');
    expect(ATTACHMENT_PARSER_UNIT_KIND).toEqual({ pdf: 'page', table: 'sheet', document: 'body' });
  });

  it('accepts a parsed answer of each kind, and the two answers that carry no text', () => {
    for (const answer of [pdf, table, document]) {
      expect(AttachmentParseResultSchema.parse(answer)).toEqual(answer);
    }
    for (const answer of [
      { protocol: 1, outcome: 'encrypted', reason: null, units: [] },
      { protocol: 1, outcome: 'unreadable', reason: 'damaged', units: [] },
      { protocol: 1, outcome: 'unreadable', reason: 'over_limit', units: [] },
      { protocol: 1, outcome: 'unreadable', reason: 'timed_out', units: [] },
    ]) {
      expect(AttachmentParseResultSchema.safeParse(answer).success, JSON.stringify(answer)).toBe(
        true,
      );
    }
  });

  it('refuses another protocol version, and any field the protocol does not name', () => {
    expect(issuePaths({ ...pdf, protocol: 2 })).toContain('protocol');
    expect(issuePaths({ ...pdf, filename: 'x.pdf' })).toEqual(['']);
    expect(
      issuePaths({ ...pdf, units: [{ kind: 'page', number: 1, text: 'a', font: 'x' }] }),
    ).toEqual(['units.0']);
  });

  it('gives a reason exactly when the file could not be read', () => {
    expect(issuePaths({ protocol: 1, outcome: 'unreadable', reason: null, units: [] })).toEqual([
      'reason',
    ]);
    expect(issuePaths({ protocol: 1, outcome: 'encrypted', reason: 'damaged', units: [] })).toEqual(
      ['reason'],
    );
    expect(issuePaths({ ...pdf, reason: 'damaged' })).toEqual(['reason']);
    // `unavailable` is the kernel's own (it never reached the parser), never the parser's answer.
    expect(
      issuePaths({ protocol: 1, outcome: 'unreadable', reason: 'unavailable', units: [] }),
    ).toContain('reason');
  });

  it('carries units only when parsed, and at least one then', () => {
    expect(
      issuePaths({ protocol: 1, outcome: 'encrypted', reason: null, units: document.units }),
    ).toEqual(['units']);
    expect(
      issuePaths({ protocol: 1, outcome: 'unreadable', reason: 'damaged', units: pdf.units }),
    ).toEqual(['units']);
    expect(issuePaths({ ...pdf, units: [] })).toEqual(['units']);
  });

  it('numbers pages and sheets from 1, one after another', () => {
    expect(
      issuePaths({
        ...pdf,
        units: [
          { kind: 'page', number: 2, text: '' },
          { kind: 'page', number: 3, text: '' },
        ],
      }),
    ).toEqual(['units.0.number', 'units.1.number']);
    expect(
      issuePaths({
        ...pdf,
        units: [
          { kind: 'page', number: 1, text: '' },
          { kind: 'page', number: 3, text: '' },
        ],
      }),
    ).toEqual(['units.1.number']);
    expect(
      issuePaths({
        ...table,
        units: [
          { kind: 'sheet', ordinal: 1, name: 'a', text: '' },
          { kind: 'sheet', ordinal: 1, name: 'b', text: '' },
        ],
      }),
    ).toEqual(['units.1.ordinal']);
    expect(issuePaths({ ...pdf, units: [{ kind: 'page', number: 0, text: '' }] })).toContain(
      'units.0.number',
    );
  });

  it('has one kind of unit in an answer, and a document exactly one body', () => {
    expect(
      issuePaths({
        ...pdf,
        units: [
          { kind: 'page', number: 1, text: '' },
          { kind: 'sheet', ordinal: 2, name: 'x', text: '' },
        ],
      }),
    ).toEqual(['units.1.kind']);
    expect(
      issuePaths({
        ...document,
        units: [
          { kind: 'body', text: 'a\n' },
          { kind: 'body', text: 'b\n' },
        ],
      }),
    ).toEqual(['units.1']);
  });

  it('for a category, takes only that category’s unit', () => {
    for (const category of ATTACHMENT_PARSER_CATEGORY_VALUES) {
      const schema = attachmentParseResultSchemaFor(category);
      for (const [answer, kind] of [
        [pdf, 'page'],
        [table, 'sheet'],
        [document, 'body'],
      ] as const) {
        const result = schema.safeParse(answer);
        expect(result.success, `${category} ← ${kind}`).toBe(
          ATTACHMENT_PARSER_UNIT_KIND[category] === kind,
        );
        if (!result.success) {
          expect(result.error.issues.map((issue) => issue.path.join('.'))).toEqual([
            'units.0.kind',
          ]);
        }
      }
      // An answer with no units says nothing about the kind: every category can be encrypted.
      expect(
        schema.safeParse({ protocol: 1, outcome: 'encrypted', reason: null, units: [] }).success,
      ).toBe(true);
    }
  });

  it('holds the text it extracted to the limits, characters and lines (§6.3)', () => {
    const half = 'x'.repeat(ATTACHMENT_PARSER_LIMITS.textChars / 2);
    expect(
      issuePaths({
        ...pdf,
        units: [
          { kind: 'page', number: 1, text: half },
          { kind: 'page', number: 2, text: half },
        ],
      }),
    ).toEqual([]);
    expect(
      issuePaths({
        ...pdf,
        units: [
          { kind: 'page', number: 1, text: half },
          { kind: 'page', number: 2, text: `${half}x` },
        ],
      }),
    ).toEqual(['units']);
    // Lines: a text that ends without a newline still has its last line.
    const lines = (n: number) => '\n'.repeat(n);
    const atLimit = ATTACHMENT_PARSER_LIMITS.lines;
    expect(
      issuePaths({
        ...document,
        units: [{ kind: 'body', text: lines(atLimit) }],
      }),
    ).toEqual([]);
    expect(
      issuePaths({
        ...document,
        units: [{ kind: 'body', text: `${lines(atLimit)}x` }],
      }),
    ).toEqual(['units']);
  });
});

describe('what an answer may carry, as the kernel reads it (AT4c)', () => {
  it('counts a line ended by \r or \r\n against the lines limit, as the kernel reads the text', () => {
    // The kernel writes every \r\n and lone \r as \n before it counts lines (design 7.2 item 3),
    // so an answer split by \r is held to the same limit as one split by \n.
    const atLimit = ATTACHMENT_PARSER_LIMITS.lines;
    for (const end of ['\n', '\r', '\r\n']) {
      expect(
        issuePaths({ ...document, units: [{ kind: 'body', text: end.repeat(atLimit) }] }),
        JSON.stringify(end),
      ).toEqual([]);
      expect(
        issuePaths({ ...document, units: [{ kind: 'body', text: `${end.repeat(atLimit)}x` }] }),
        JSON.stringify(end),
      ).toEqual(['units']);
    }
    // A \r\n is one line end, not two.
    expect(
      issuePaths({
        ...document,
        units: [{ kind: 'body', text: '\r\n'.repeat(atLimit / 2) + '\n'.repeat(atLimit / 2) }],
      }),
    ).toEqual([]);
  });

  it('holds a PDF to its pages and a workbook to its worksheets', () => {
    const pages = (n: number) =>
      Array.from({ length: n }, (_, index) => ({ kind: 'page', number: index + 1, text: '' }));
    const sheets = (n: number) =>
      Array.from({ length: n }, (_, index) => ({
        kind: 'sheet',
        ordinal: index + 1,
        name: `s${index + 1}`,
        text: '',
      }));
    expect(issuePaths({ ...pdf, units: pages(ATTACHMENT_PARSER_LIMITS.pdfPages) })).toEqual([]);
    expect(issuePaths({ ...pdf, units: pages(ATTACHMENT_PARSER_LIMITS.pdfPages + 1) })).toEqual([
      'units',
    ]);
    expect(issuePaths({ ...table, units: sheets(ATTACHMENT_PARSER_LIMITS.sheets) })).toEqual([]);
    expect(issuePaths({ ...table, units: sheets(ATTACHMENT_PARSER_LIMITS.sheets + 1) })).toEqual([
      'units',
    ]);
  });

  it('takes a worksheet name of 1 to sheetNameChars characters with no control character', () => {
    const named = (name: string) => ({
      ...table,
      units: [{ kind: 'sheet', ordinal: 1, name, text: '' }],
    });
    for (const name of [
      'Q4',
      '#3',
      '预算 2026',
      'x'.repeat(ATTACHMENT_PARSER_LIMITS.sheetNameChars),
      // Characters nobody sees are not refused: a name is shown under the rule every free text
      // is (`shownFreeText` spells them out), and a joiner is part of many an emoji.
      'a‍b',
      'a‮b',
      'tab name',
    ]) {
      expect(isAttachmentSheetName(name), JSON.stringify(name)).toBe(true);
      expect(issuePaths(named(name)), JSON.stringify(name)).toEqual([]);
    }
    for (const name of [
      '',
      'x'.repeat(ATTACHMENT_PARSER_LIMITS.sheetNameChars + 1),
      'a\u0000b',
      'a\nb',
      'a\rb',
      'a\tb',
      'a\u007fb',
      'a\u0085b',
      'a\u009fb',
      'a b',
      'a b',
    ]) {
      expect(isAttachmentSheetName(name), JSON.stringify(name)).toBe(false);
      expect(issuePaths(named(name)), JSON.stringify(name)).toEqual(['units.0.name']);
    }
  });

  it('refuses two worksheets whose names differ only in case: which one a name means is unclear', () => {
    expect(
      issuePaths({
        ...table,
        units: [
          { kind: 'sheet', ordinal: 1, name: 'Data', text: '' },
          { kind: 'sheet', ordinal: 2, name: 'Other', text: '' },
          { kind: 'sheet', ordinal: 3, name: 'DATA', text: '' },
        ],
      }),
    ).toEqual(['units.2.name']);
  });
});

describe('the parser limits (§6.3)', () => {
  it('takes a request as large as the largest file the platform settings allow, and no more', () => {
    expect(ATTACHMENT_PARSER_LIMITS.requestBytes).toBe(ATTACHMENT_FILE_BYTES_CEILING);
    expect(ATTACHMENT_PARSER_LIMITS).toEqual({
      requestBytes: 50 * MIB,
      childHeapMib: 512,
      zipEntries: 5_000,
      partBytes: 128 * MIB,
      partsTotalBytes: 256 * MIB,
      xmlDepth: 256,
      pdfPages: 2_000,
      sheets: 200,
      sheetNameChars: 255,
      textChars: 10_000_000,
      lines: 2_000_000,
      responseBytes: 64 * MIB,
    });
  });

  it('parses within the configured time, 60 seconds unless configured', () => {
    expect(ATTACHMENT_PARSE_TIMEOUT_ENV).toBe('ATTACHMENT_PARSE_TIMEOUT_MS');
    expect(attachmentParseTimeoutMs(undefined)).toBe(ATTACHMENT_PARSE_TIMEOUT_DEFAULT_MS);
    expect(ATTACHMENT_PARSE_TIMEOUT_DEFAULT_MS).toBe(60_000);
    expect(attachmentParseTimeoutMs('')).toBe(ATTACHMENT_PARSE_TIMEOUT_DEFAULT_MS);
    expect(attachmentParseTimeoutMs('90000')).toBe(90_000);
    expect(attachmentParseTimeoutMs(String(ATTACHMENT_PARSE_TIMEOUT_MIN_MS))).toBe(
      ATTACHMENT_PARSE_TIMEOUT_MIN_MS,
    );
    expect(attachmentParseTimeoutMs(String(ATTACHMENT_PARSE_TIMEOUT_MAX_MS))).toBe(
      ATTACHMENT_PARSE_TIMEOUT_MAX_MS,
    );
  });

  it('refuses a configured time it cannot use, naming the variable', () => {
    for (const raw of [
      '0',
      String(ATTACHMENT_PARSE_TIMEOUT_MIN_MS - 1),
      String(ATTACHMENT_PARSE_TIMEOUT_MAX_MS + 1),
      '60s',
      '6e4',
      '60000.5',
      '-60000',
      ' 60000',
    ]) {
      expect(() => attachmentParseTimeoutMs(raw), raw).toThrow(ATTACHMENT_PARSE_TIMEOUT_ENV);
    }
  });

  it('the kernel waits longer for an answer than the parser takes to give one', () => {
    for (const parse of [
      ATTACHMENT_PARSE_TIMEOUT_MIN_MS,
      ATTACHMENT_PARSE_TIMEOUT_DEFAULT_MS,
      ATTACHMENT_PARSE_TIMEOUT_MAX_MS,
    ]) {
      expect(attachmentParseReadTimeoutMs(parse)).toBe(parse + ATTACHMENT_PARSE_READ_MARGIN_MS);
      expect(attachmentParseReadTimeoutMs(parse)).toBeGreaterThan(parse);
    }
    expect(ATTACHMENT_PARSE_READ_MARGIN_MS).toBe(15_000);
  });
});
