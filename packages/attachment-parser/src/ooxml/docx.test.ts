import { describe, expect, it } from 'vitest';
import { TextBudget } from '../failure.js';
import { DOCX_MAIN_TYPE, W_NS, XLSX_MAIN_TYPE, docx, p, wordDocument } from '../testing/office.js';
import { readDocx } from './docx.js';
import { openOfficeZip } from './zip.js';

async function text(file: Buffer, budget = new TextBudget()): Promise<string> {
  const zip = await openOfficeZip(file);
  try {
    const units = await readDocx(zip, budget);
    expect(units).toHaveLength(1);
    const [unit] = units;
    if (unit?.kind !== 'body') throw new Error('a document answers one body');
    return unit.text;
  } finally {
    zip.close();
  }
}

const body = (xml: string) => text(docx({ document: wordDocument(xml) }));
const reason = (promise: Promise<unknown>) =>
  promise.then(
    () => 'read',
    (error: { reason?: string }) => error.reason ?? 'other',
  );
const styles = (xml: string) =>
  `<?xml version="1.0"?><w:styles xmlns:w="${W_NS}">${xml}</w:styles>`;
const cell = (content: string, properties = '') =>
  `<w:tc>${properties ? `<w:tcPr>${properties}</w:tcPr>` : ''}${content}</w:tc>`;
const row = (...cells: string[]) => `<w:tr>${cells.join('')}</w:tr>`;
const table = (...rows: string[]) => `<w:tbl>${rows.join('')}</w:tbl>`;
const run = (text: string, properties = '') =>
  `<w:r>${properties ? `<w:rPr>${properties}</w:rPr>` : ''}<w:t xml:space="preserve">${text}</w:t></w:r>`;

describe('the text of a .docx (design §7.3, §8)', () => {
  it('reads one line a paragraph, in order, and a manual break or a carriage return starts another', async () => {
    expect(
      await body(
        `${p('第一段')}<w:p>${run('line one')}<w:r><w:br/><w:t>line two</w:t><w:cr/><w:t>three</w:t></w:r></w:p>${p('')}${p('end')}`,
      ),
    ).toBe('第一段\nline one\nline two\nthree\n\nend');
  });

  it('takes a page or column break for layout: a line break between text, nothing at either end', async () => {
    const pageBreak = '<w:r><w:br w:type="page"/></w:r>';
    expect(
      await body(
        `${p('before')}<w:p>${pageBreak}${run('starts a page')}</w:p><w:p>${run('ends a page')}${pageBreak}</w:p>` +
          `<w:p>${run('left')}<w:r><w:br w:type="column"/><w:t>right</w:t></w:r></w:p>` +
          `<w:p>${run('a')}${pageBreak}<w:r><w:br/><w:t>b</w:t></w:r></w:p><w:p>${pageBreak}</w:p>${p('after')}`,
      ),
    ).toBe('before\nstarts a page\nends a page\nleft\nright\na\nb\n\nafter');
  });

  it('keeps tabs and non-breaking hyphens, and the runs of a paragraph join with nothing between them', async () => {
    expect(
      await body(
        `<w:p>${run('a')}<w:r><w:tab/><w:t>b</w:t><w:noBreakHyphen/><w:t>c</w:t></w:r>${run('d')}</w:p>`,
      ),
    ).toBe('a\tb-cd');
  });

  it('reads a table row as one line: cells by tabs, a cell’s paragraphs joined by spaces, its breaks and tabs spaces', async () => {
    const doc = table(
      row(cell(p('A1')), cell(p('B1'))),
      row(
        cell(`${p('multi')}${p('para')}`),
        cell('<w:p><w:r><w:t>x</w:t><w:tab/><w:t>y</w:t><w:br/><w:t>z</w:t></w:r></w:p>'),
      ),
    );
    expect(await body(`${p('before')}${doc}${p('after')}`)).toBe(
      'before\nA1\tB1\nmulti para\tx y z\nafter',
    );
  });

  it('keeps a merged cell’s columns, an empty cell in the middle, and drops empty cells at a row’s end', async () => {
    const doc = table(
      row(cell(p('wide'), '<w:gridSpan w:val="2"/>'), cell(p('C'))),
      row(cell(p('')), cell(p('B')), cell(p('')), cell(p(''))),
    );
    expect(await body(doc)).toBe('wide\t\tC\n\tB');
  });

  it('reads a table inside a cell as more of that cell', async () => {
    const inner = table(row(cell(p('i1')), cell(p('i2'))), row(cell(p('i3'))));
    expect(await body(table(row(cell(`${p('outer')}${inner}`), cell(p('next')))))).toBe(
      'outer i1 i2 i3\tnext',
    );
  });

  it('drops a table row deleted as a revision', async () => {
    const deleted = `<w:tr><w:trPr><w:del w:id="1" w:author="a"/></w:trPr>${cell(p('gone'))}</w:tr>`;
    expect(await body(table(row(cell(p('kept'))), deleted))).toBe('kept');
  });

  it('reads inserted and moved-to text, not deleted or moved-away text', async () => {
    expect(
      await body(
        `<w:p>${run('a ')}<w:ins w:id="1">${run('inserted ')}</w:ins><w:del w:id="2"><w:r><w:delText>deleted </w:delText><w:tab/><w:br/></w:r></w:del><w:moveFrom w:id="3">${run('moved away ')}<w:r><w:tab/></w:r></w:moveFrom><w:moveTo w:id="4">${run('moved here')}</w:moveTo></w:p>`,
      ),
    ).toBe('a inserted moved here');
  });

  it('reads a field’s result, not its code, nested fields too, and a simple field’s result', async () => {
    const complex = (code: string, result: string) =>
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>${code}</w:instrText></w:r><w:r><w:t>${code}-visible-in-code</w:t></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${result}<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
    const nested = complex(`IF ${complex('PAGE', run('9'))}`, run('outer result'));
    expect(
      await body(
        `<w:p>${run('[')}${complex('DATE', run('2024-01-02'))}${run('] [')}${nested}${run('] ')}<w:fldSimple w:instr="AUTHOR">${run('simple')}</w:fldSimple></w:p>`,
      ),
    ).toBe('[2024-01-02] [outer result] simple');
  });

  it('reads hyperlinks, content controls (not their properties), and smart tags', async () => {
    expect(
      await body(
        `<w:p><w:hyperlink r:id="x">${run('link')}</w:hyperlink><w:sdt><w:sdtPr><w:alias w:val="alias text"/><w:placeholder><w:docPart w:val="x"/></w:placeholder></w:sdtPr><w:sdtContent>${run(' control')}</w:sdtContent></w:sdt><w:smartTag>${run(' tag')}</w:smartTag></w:p>`,
      ),
    ).toBe('link control tag');
  });

  it('reads a text box once (the drawing, not its fallback copy), before the paragraph it is in', async () => {
    const box = `<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wps:txbx><w:txbxContent>${p('in the box')}</w:txbxContent></wps:txbx></w:drawing></mc:Choice><mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent>${p('in the box')}</w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r>`;
    expect(await body(`<w:p>${run('anchor ')}${box}${run('after')}</w:p>`)).toBe(
      'in the box\nanchor after',
    );
  });

  it('skips the phonetic guide of ruby text and keeps its base', async () => {
    expect(
      await body(
        `<w:p><w:r><w:ruby><w:rubyPr/><w:rt>${run('かん')}</w:rt><w:rubyBase>${run('漢')}</w:rubyBase></w:ruby></w:r></w:p>`,
      ),
    ).toBe('漢');
  });

  describe('hidden text (vanish)', () => {
    it('is not read when set on the run, and is when a run turns it off', async () => {
      expect(
        await body(
          `<w:p>${run('shown ')}${run('hidden ', '<w:vanish/>')}${run('also shown', '<w:vanish w:val="0"/>')}</w:p>`,
        ),
      ).toBe('shown also shown');
    });

    it('is not read when a character style, a paragraph style, or a style they are based on sets it', async () => {
      const file = docx({
        document: wordDocument(
          `<w:p>${run('a ')}${run('char ', '<w:rStyle w:val="Secret"/>')}${run('based ', '<w:rStyle w:val="Child"/>')}${run('b')}</w:p>${p('para', '', '<w:pStyle w:val="HiddenPara"/>')}${p('unhidden', '<w:vanish w:val="false"/>', '<w:pStyle w:val="HiddenPara"/>')}`,
        ),
        styles: styles(
          '<w:style w:type="character" w:styleId="Secret"><w:rPr><w:vanish/></w:rPr></w:style><w:style w:type="character" w:styleId="Child"><w:basedOn w:val="Secret"/></w:style><w:style w:type="paragraph" w:styleId="HiddenPara"><w:rPr><w:vanish/></w:rPr></w:style>',
        ),
      });
      expect(await text(file)).toBe('a b\nunhidden');
    });

    it('goes by the formatting a paragraph or run has now, not what a revision recorded it had', async () => {
      const file = docx({
        document: wordDocument(
          `<w:p><w:pPr><w:pStyle w:val="Plain"/><w:pPrChange w:id="1"><w:pPr><w:pStyle w:val="HiddenPara"/></w:pPr></w:pPrChange></w:pPr>${run('restyled')}</w:p>` +
            `<w:p>${run('was hidden', '<w:rPrChange w:id="2"><w:rPr><w:vanish/></w:rPr></w:rPrChange>')}</w:p>`,
        ),
        styles: styles(
          '<w:style w:type="paragraph" w:styleId="Plain"/><w:style w:type="paragraph" w:styleId="HiddenPara"><w:rPr><w:vanish/></w:rPr></w:style>',
        ),
      });
      expect(await text(file)).toBe('restyled\nwas hidden');
    });

    it('is not read when the default paragraph style or the document defaults set it', async () => {
      const byDefaultStyle = docx({
        document: wordDocument(`${p('hidden by Normal')}${p('shown', '<w:vanish w:val="0"/>')}`),
        styles: styles(
          '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:rPr><w:vanish/></w:rPr></w:style>',
        ),
      });
      expect(await text(byDefaultStyle)).toBe('shown');
      const byDefaults = docx({
        document: wordDocument(
          `${p('hidden by defaults')}${p('shown', '<w:vanish w:val="off"/>')}`,
        ),
        styles: styles(
          '<w:docDefaults><w:rPrDefault><w:rPr><w:vanish/></w:rPr></w:rPrDefault></w:docDefaults>',
        ),
      });
      expect(await text(byDefaults)).toBe('shown');
    });

    it('drops an empty paragraph whose mark is hidden, and keeps an empty one whose mark is not', async () => {
      expect(
        await body(`${p('a')}<w:p><w:pPr><w:rPr><w:vanish/></w:rPr></w:pPr></w:p><w:p/>${p('b')}`),
      ).toBe('a\n\nb');
    });

    it('a basedOn cycle ends the lookup instead of looping', async () => {
      const file = docx({
        document: wordDocument(
          run('x', '<w:rStyle w:val="A"/>').replace(/^/, '<w:p>').concat('</w:p>'),
        ),
        styles: styles(
          '<w:style w:type="character" w:styleId="A"><w:basedOn w:val="B"/></w:style><w:style w:type="character" w:styleId="B"><w:basedOn w:val="A"/></w:style>',
        ),
      });
      expect(await text(file)).toBe('x');
    });
  });

  it('appends footnotes and endnotes after the body, without their separators', async () => {
    const notes = (kind: 'footnote' | 'endnote', textOf: string) =>
      `<?xml version="1.0"?><w:${kind}s xmlns:w="${W_NS}"><w:${kind} w:type="separator" w:id="-1">${p('SEPARATOR')}</w:${kind}><w:${kind} w:type="continuationSeparator" w:id="0">${p('CONTINUATION')}</w:${kind}><w:${kind} w:id="1">${p(textOf)}</w:${kind}></w:${kind}s>`;
    const file = docx({
      document: wordDocument(`<w:p>${run('body')}<w:r><w:footnoteReference w:id="1"/></w:r></w:p>`),
      footnotes: notes('footnote', 'a footnote'),
      endnotes: notes('endnote', 'an endnote'),
    });
    expect(await text(file)).toBe('body\na footnote\nan endnote');
  });

  it('does not read comments, headers, footers, or document properties', async () => {
    const file = docx({
      document: wordDocument(
        `<w:p><w:commentRangeStart w:id="0"/>${run('text')}<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p>`,
      ),
      extra: {
        'word/comments.xml': `<?xml version="1.0"?><w:comments xmlns:w="${W_NS}"><w:comment w:id="0">${p('COMMENT')}</w:comment></w:comments>`,
        'word/header1.xml': `<?xml version="1.0"?><w:hdr xmlns:w="${W_NS}">${p('HEADER')}</w:hdr>`,
        'docProps/core.xml':
          '<?xml version="1.0"?><cp:coreProperties xmlns:cp="x"><cp:creator>AUTHOR</cp:creator></cp:coreProperties>',
      },
    });
    expect(await text(file)).toBe('text');
  });

  it('reads the ISO Strict variant: elements matched by local name, whatever the namespace', async () => {
    const strict = `<?xml version="1.0"?><x:document xmlns:x="http://purl.oclc.org/ooxml/wordprocessingml/main"><x:body><x:p><x:r><x:t>strict</x:t></x:r></x:p></x:body></x:document>`;
    expect(await text(docx({ document: strict }))).toBe('strict');
  });

  it('turns \\r\\n inside text into one line break', async () => {
    expect(
      await body('<w:p><w:r><w:t xml:space="preserve">a&#13;&#10;b&#13;c</w:t></w:r></w:p>'),
    ).toBe('a\nb\nc');
  });

  describe('the main part must be a plain document (类型核对)', () => {
    const plain = wordDocument(p('x'));
    it.each([
      [
        'a macro-enabled document',
        [['/word/document.xml', 'application/vnd.ms-word.document.macroEnabled.main+xml']],
      ],
      [
        'a template',
        [
          [
            '/word/document.xml',
            'application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml',
          ],
        ],
      ],
      ['a workbook', [['/word/document.xml', XLSX_MAIN_TYPE]]],
      [
        'two main parts',
        [
          ['/word/document.xml', DOCX_MAIN_TYPE],
          ['/word/other.xml', DOCX_MAIN_TYPE],
        ],
      ],
      ['no main part', []],
      [
        'a plain document beside a macro project',
        [
          ['/word/document.xml', DOCX_MAIN_TYPE],
          ['/word/vbaProject.bin', 'application/vnd.ms-office.vbaProject'],
        ],
      ],
    ] as [string, [string, string][]][])('%s is damaged', async (_, overrides) => {
      const file = docx({ document: plain, overrides, extra: { 'word/other.xml': plain } });
      expect(await reason(text(file))).toBe('damaged');
    });

    it('a main part the content types name but the file does not have is damaged', async () => {
      const file = docx({ document: plain, overrides: [['/word/missing.xml', DOCX_MAIN_TYPE]] });
      expect(await reason(text(file))).toBe('damaged');
    });
  });

  describe('limits', () => {
    it('text past the character limit is over_limit, not cut short', async () => {
      expect(
        await reason(
          text(docx({ document: wordDocument(p('x'.repeat(50))) }), new TextBudget(40, 100)),
        ),
      ).toBe('over_limit');
    });

    it('lines past the line limit are over_limit, a table row counting as one', async () => {
      const lines = Array.from({ length: 5 }, (_, i) => p(`l${i}`)).join('');
      expect(
        await reason(text(docx({ document: wordDocument(lines) }), new TextBudget(1000, 4))),
      ).toBe('over_limit');
      const rows = table(row(cell(p('a')), cell(p('b'))), row(cell(p('c'))));
      expect(await text(docx({ document: wordDocument(rows) }), new TextBudget(1000, 2))).toBe(
        'a\tb\nc',
      );
    });

    it('a document type declaration (an entity) is damaged, never expanded', async () => {
      const withEntity = `<?xml version="1.0"?><!DOCTYPE d [<!ENTITY e "boom">]><w:document xmlns:w="${W_NS}"><w:body><w:p><w:r><w:t>&e;</w:t></w:r></w:p></w:body></w:document>`;
      expect(await reason(text(docx({ document: withEntity })))).toBe('damaged');
    });

    it('XML nested past 256 levels is damaged', async () => {
      const deep = `${'<w:sdt><w:sdtContent>'.repeat(130)}${p('deep')}${'</w:sdtContent></w:sdt>'.repeat(130)}`;
      expect(await reason(text(docx({ document: wordDocument(deep) })))).toBe('damaged');
    });

    it('XML that is not well-formed is damaged', async () => {
      expect(
        await reason(text(docx({ document: wordDocument('<w:p><w:r><w:t>x</w:r></w:p>') }))),
      ).toBe('damaged');
    });
  });
});
