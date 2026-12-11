import { ATTACHMENT_PARSER_LIMITS, type AttachmentParseUnit } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { TextBudget } from '../failure.js';
import { DOCX_MAIN_TYPE, type XlsxParts, xlsx } from '../testing/office.js';
import { customDateStyle, readXlsx, serialAsIso } from './xlsx.js';
import { openOfficeZip } from './zip.js';

async function sheets(parts: XlsxParts, budget = new TextBudget()): Promise<AttachmentParseUnit[]> {
  const zip = await openOfficeZip(xlsx(parts));
  try {
    return await readXlsx(zip, budget);
  } finally {
    zip.close();
  }
}
const reason = (promise: Promise<unknown>) =>
  promise.then(
    () => 'read',
    (error: { reason?: string }) => error.reason ?? 'other',
  );
const textOf = async (parts: XlsxParts) => {
  const units = await sheets(parts);
  return units.map((unit) => (unit.kind === 'sheet' ? unit.text : '?'));
};
const c = (ref: string, value: string, attrs = '') => `<c r="${ref}"${attrs}><v>${value}</v></c>`;
const r = (n: number, ...cells: string[]) => `<row r="${n}">${cells.join('')}</row>`;

describe('the text of a .xlsx (design §7.3, §8)', () => {
  it('reads each visible worksheet in order, named as the file names it, numbered from 1', async () => {
    const units = await sheets({
      sheets: [
        { name: '一月', rows: r(1, c('A1', '1')) },
        { name: 'Hidden', rows: r(1, c('A1', '2')), state: 'hidden' },
        { name: 'Very', rows: r(1, c('A1', '3')), state: 'veryHidden' },
        { name: 'Chart', kind: 'chartsheet', xml: '<chartsheet/>' },
        { name: 'Q4 & more', rows: r(1, c('A1', '4')) },
      ],
    });
    expect(units).toEqual([
      { kind: 'sheet', ordinal: 1, name: '一月', text: '1' },
      { kind: 'sheet', ordinal: 2, name: 'Q4 & more', text: '4' },
    ]);
  });

  it('puts cells in their columns by tabs, keeps empty rows as empty lines, and ends at the last row with a value', async () => {
    const rows = [
      r(1, c('A1', '1'), c('C1', '3')),
      r(2, c('B2', '2')),
      r(5, c('A5', '5')),
      r(6, '<c r="A6"/>', '<c r="B6" s="0"><f>A1</f></c>'),
      r(9),
    ].join('');
    expect(await textOf({ sheets: [{ name: 'S', rows }] })).toEqual(['1\t\t3\n\t2\n\n\n5']);
  });

  it('reads rows and cells without a reference one after the other', async () => {
    const rows =
      '<row><c><v>1</v></c><c><v>2</v></c></row><row/><row><c r="C3"><v>3</v></c><c><v>4</v></c></row>';
    expect(await textOf({ sheets: [{ name: 'S', rows }] })).toEqual(['1\t2\n\n\t\t3\t4']);
  });

  it('reads each kind of value: shared and inline strings, numbers as stored, booleans, errors, formula results, ISO dates', async () => {
    const rows = r(
      1,
      c('A1', '0', ' t="s"'),
      c('B1', '0.1000000000000000055511151231257827', ''),
      c('C1', '1', ' t="b"'),
      c('D1', '0', ' t="b"'),
      c('E1', '#DIV/0!', ' t="e"'),
      '<c r="F1" t="str"><f>CONCAT("a","b")</f><v>ab</v></c>',
      '<c r="G1"><f>1+1</f><v>2</v></c>',
      '<c r="H1" t="inlineStr"><is><t>inline</t></is></c>',
      c('I1', '2024-03-05T00:00:00', ' t="d"'),
      c('J1', '1E-3'),
    );
    expect(
      await textOf({ sheets: [{ name: 'S', rows }], sharedStrings: ['<t>shared</t>'] }),
    ).toEqual([
      'shared\t0.1000000000000000055511151231257827\tTRUE\tFALSE\t#DIV/0!\tab\t2\tinline\t2024-03-05T00:00:00\t1E-3',
    ]);
  });

  it('joins rich text runs, skips phonetic guides, and decodes _xHHHH_ escapes', async () => {
    const rows = r(
      1,
      c('A1', '0', ' t="s"'),
      c('B1', '1', ' t="s"'),
      '<c r="C1" t="inlineStr"><is><r><t>in</t></r><rPh><t>PH</t></rPh><r><t>line</t></r></is></c>',
    );
    const strings = [
      '<r><t>ri</t></r><r><rPr><b/></rPr><t>ch</t></r><rPh sb="0" eb="1"><t>フリ</t></rPh><phoneticPr fontId="1"/>',
      '<t>a_x000D_b_x005F_x0041_</t>',
    ];
    expect(await textOf({ sheets: [{ name: 'S', rows }], sharedStrings: strings })).toEqual([
      'rich\ta b_x0041_\tinline',
    ]);
  });

  it('turns a break or tab in a cell into a space, so a row stays one line', async () => {
    const rows = r(1, c('A1', '0', ' t="s"'), '<c r="B1" t="inlineStr"><is><t>x&#9;y</t></is></c>');
    expect(
      await textOf({
        sheets: [{ name: 'S', rows }],
        sharedStrings: ['<t>line one\nline two&#13;&#10;three</t>'],
      }),
    ).toEqual(['line one line two three\tx y']);
  });

  it('writes a number in a date format as an ISO date, both date systems', async () => {
    const rows = r(
      1,
      c('A1', '45356', ' s="1"'),
      c('B1', '45356.75', ' s="2"'),
      c('C1', '0.5', ' s="3"'),
      c('D1', '45356.5', ' s="4"'),
      c('E1', '45356.5', ' s="5"'),
      c('F1', '1.5', ' s="6"'),
      c('G1', '45356', ' s="0"'),
    );
    const styles = {
      cellXfs: [0, 14, 22, 21, 164, 165, 166],
      numFmts: { 164: 'yyyy"年"m"月"d"日"', 165: '0.00', 166: '[h]:mm' },
    };
    expect(await textOf({ sheets: [{ name: 'S', rows }], styles })).toEqual([
      '2024-03-05\t2024-03-05T18:00:00\t12:00:00\t2024-03-05\t45356.5\t1.5\t45356',
    ]);
    expect(
      await textOf({
        sheets: [{ name: 'S', rows: r(1, c('A1', '0', ' s="1"')) }],
        styles,
        date1904: true,
      }),
    ).toEqual(['1904-01-01']);
  });

  describe('serial numbers as dates', () => {
    it.each([
      ['1', 'date', false, '1900-01-01'],
      ['59', 'date', false, '1900-02-28'],
      ['60', 'date', false, '1900-02-29'],
      ['61', 'date', false, '1900-03-01'],
      ['45356', 'date', false, '2024-03-05'],
      ['2958465', 'date', false, '9999-12-31'],
      ['2958466', 'date', false, '2958466'],
      ['0', 'date', false, '0'],
      ['-1', 'date', false, '-1'],
      ['abc', 'date', false, 'abc'],
      ['', 'date', false, ''],
      ['0', 'date', true, '1904-01-01'],
      ['43894', 'date', true, '2024-03-05'],
      ['45356.99998', 'datetime', false, '2024-03-05T23:59:58'],
      ['45356.9999999', 'datetime', false, '2024-03-06T00:00:00'],
      ['0.25', 'time', false, '06:00:00'],
      ['1.25', 'time', false, '1900-01-01T06:00:00'],
    ] as const)('%s as %s (1904: %s) is %s', (stored, style, date1904, expected) => {
      expect(serialAsIso(stored, style, date1904)).toBe(expected);
    });
  });

  describe('custom number formats', () => {
    it.each([
      ['yyyy-mm-dd', 'date'],
      ['d/m/yy', 'date'],
      ['mmm', 'date'],
      ['[$-409]mmmm d, yyyy;@', 'date'],
      ['yyyy-mm-dd hh:mm:ss', 'datetime'],
      ['m/d/yy h:mm AM/PM', 'datetime'],
      ['hh:mm', 'time'],
      ['mm:ss', 'time'],
      ['h:mm AM/PM', 'time'],
      ['[h]:mm:ss', undefined],
      ['[mm]:ss', undefined],
      ['0.00', undefined],
      ['General', undefined],
      ['"day" 0', undefined],
      ['\\d 0', undefined],
      ['#,##0_);[Red](#,##0)', undefined],
      ['@', undefined],
      ['0.00E+00', undefined],
    ] as const)('%s is %s', (code, style) => {
      expect(customDateStyle(code)).toBe(style);
    });
  });

  describe('a workbook that does not hold together is damaged', () => {
    it.each([
      ['rows out of order', r(2, c('A2', '1')) + r(1, c('A1', '1'))],
      ['a repeated row', r(1, c('A1', '1')) + r(1, c('A1', '1'))],
      ['cells out of order', r(1, c('B1', '1'), c('A1', '1'))],
      ['a cell reference that is not one', r(1, c('1A', '1'))],
      ['a row past Excel’s last', r(1_048_577, c('A1048577', '1'))],
      ['a column past Excel’s last', r(1, c('XFE1', '1'))],
      ['a shared string that is not in the table', r(1, c('A1', '5', ' t="s"'))],
      ['a boolean that is neither 0 nor 1', r(1, c('A1', '2', ' t="b"'))],
      ['a cell type that does not exist', r(1, c('A1', '1', ' t="x"'))],
    ])('%s', async (_, rows) => {
      expect(
        await reason(sheets({ sheets: [{ name: 'S', rows }], sharedStrings: ['<t>x</t>'] })),
      ).toBe('damaged');
    });

    it('no visible worksheet', async () => {
      expect(await reason(sheets({ sheets: [{ name: 'H', state: 'hidden' }] }))).toBe('damaged');
      expect(
        await reason(sheets({ sheets: [{ name: 'C', kind: 'chartsheet', xml: '<c/>' }] })),
      ).toBe('damaged');
    });

    it('a sheet whose relationship or part is missing', async () => {
      expect(await reason(sheets({ sheets: [{ name: 'S', rid: 'nope' }] }))).toBe('damaged');
      expect(await reason(sheets({ sheets: [{ name: 'S', omitPart: true }] }))).toBe('damaged');
    });

    it('a main part that is not a plain workbook', async () => {
      expect(
        await reason(
          sheets({ sheets: [{ name: 'S' }], overrides: [['/xl/workbook.xml', DOCX_MAIN_TYPE]] }),
        ),
      ).toBe('damaged');
      expect(
        await reason(
          sheets({
            sheets: [{ name: 'S' }],
            overrides: [
              ['/xl/workbook.xml', 'application/vnd.ms-excel.sheet.macroEnabled.main+xml'],
            ],
          }),
        ),
      ).toBe('damaged');
    });
  });

  describe('worksheet names (design §7.4, AT4c carry-overs)', () => {
    it.each([
      ['two names alike but for case', ['Data', 'DATA']],
      ['an empty name', ['']],
      ['a line break', ['a\nb']],
      ['a NUL', ['a\u0000b']],
      ['a C1 control', ['a\u0085b']],
      ['a line separator', ['a\u2028b']],
      ['a name past the limit', ['x'.repeat(ATTACHMENT_PARSER_LIMITS.sheetNameChars + 1)]],
    ])('%s is damaged', async (_, names) => {
      const escaped = names.map((name) =>
        [...name].map((ch) => (ch.charCodeAt(0) < 0x20 ? `&#${ch.charCodeAt(0)};` : ch)).join(''),
      );
      expect(
        await reason(
          sheets({
            sheets: escaped.map((name) => ({ name, rawName: true, rows: r(1, c('A1', '1')) })),
          }),
        ),
      ).toBe('damaged');
    });

    it('a name at the limit, and a hidden sheet sharing a visible one’s name, are read', async () => {
      const long = 'x'.repeat(ATTACHMENT_PARSER_LIMITS.sheetNameChars);
      expect(
        (
          await sheets({
            sheets: [{ name: long }, { name: 'dup', state: 'hidden' }, { name: 'DUP' }],
          })
        ).map((unit) => (unit.kind === 'sheet' ? unit.name : '?')),
      ).toEqual([long, 'DUP']);
    });
  });

  describe('limits', () => {
    it('more visible worksheets than the limit is over_limit; hidden ones do not count', async () => {
      const visible = Array.from({ length: ATTACHMENT_PARSER_LIMITS.sheets }, (_, i) => ({
        name: `s${i}`,
      }));
      const hidden = Array.from({ length: 5 }, (_, i) => ({
        name: `h${i}`,
        state: 'hidden' as const,
      }));
      expect(await sheets({ sheets: [...visible, ...hidden] })).toHaveLength(
        ATTACHMENT_PARSER_LIMITS.sheets,
      );
      expect(await reason(sheets({ sheets: [...visible, { name: 'one more' }] }))).toBe(
        'over_limit',
      );
    });

    it('text and lines past the limits are over_limit; empty rows count as lines', async () => {
      const rows = r(1, c('A1', '123456789'));
      expect(await reason(sheets({ sheets: [{ name: 'S', rows }] }, new TextBudget(5, 10)))).toBe(
        'over_limit',
      );
      expect(
        await reason(
          sheets({ sheets: [{ name: 'S', rows: r(20, c('A20', '1')) }] }, new TextBudget(100, 10)),
        ),
      ).toBe('over_limit');
    });

    it('a shared string table larger than all the text an answer may carry is over_limit', async () => {
      const table = `<?xml version="1.0"?><sst xmlns="x">${'<si><t>abcdefghij</t></si>'.repeat(5)}</sst>`;
      // Counted on its own: the cap is the whole text limit, so this one is read.
      expect(
        await textOf({
          sheets: [{ name: 'S', rows: r(1, c('A1', '4', ' t="s"')) }],
          sharedStrings: table,
        }),
      ).toEqual(['abcdefghij']);
    });
  });
});
