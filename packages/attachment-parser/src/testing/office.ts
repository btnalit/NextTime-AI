import { type ZipEntry, zip } from './zip.js';

/** `.docx` and `.xlsx` files built part by part for tests (design §6.5). */

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const PKG_RELS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const OFFICE_RELS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
export const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
export const S_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';

export const DOCX_MAIN_TYPE =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
export const XLSX_MAIN_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml';

const contentTypes = (overrides: readonly [string, string][]): string =>
  `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.map(([part, type]) => `<Override PartName="${part}" ContentType="${type}"/>`).join('')}</Types>`;

const relationships = (rels: readonly [string, string, string][]): string =>
  `${XML}<Relationships xmlns="${PKG_RELS}">${rels
    .map(
      ([id, kind, target]) =>
        `<Relationship Id="${id}" Type="${OFFICE_RELS}/${kind}" Target="${target}"/>`,
    )
    .join('')}</Relationships>`;

/** A `w:document` whose body is `body` (namespaces `w`, `mc`, `wps`, `v` declared). */
export const wordDocument = (body: string): string =>
  `${XML}<w:document xmlns:w="${W_NS}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:r="${OFFICE_RELS}"><w:body>${body}</w:body></w:document>`;

/** A paragraph of one run of `text`. */
export const p = (text: string, runProperties = '', paragraphProperties = ''): string =>
  `<w:p>${paragraphProperties ? `<w:pPr>${paragraphProperties}</w:pPr>` : ''}<w:r>${
    runProperties ? `<w:rPr>${runProperties}</w:rPr>` : ''
  }<w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

export interface DocxParts {
  /** The document part's whole XML (see {@link wordDocument}). */
  document: string;
  styles?: string;
  footnotes?: string;
  endnotes?: string;
  /** Other parts, by name (no leading `/`). */
  extra?: Record<string, string | Buffer>;
  /** Content type overrides in place of the plain document's. */
  overrides?: [string, string][];
  /** The main part's name (default `word/document.xml`). */
  mainName?: string;
}

export function docx(parts: DocxParts): Buffer {
  const main = parts.mainName ?? 'word/document.xml';
  const rels: [string, string, string][] = [];
  const entries: ZipEntry[] = [{ name: main, data: parts.document }];
  for (const kind of ['styles', 'footnotes', 'endnotes'] as const) {
    const xml = parts[kind];
    if (xml === undefined) continue;
    rels.push([`r${kind}`, kind, `${kind}.xml`]);
    entries.push({ name: `word/${kind}.xml`, data: xml });
  }
  const dir = main.slice(0, main.lastIndexOf('/'));
  const base = main.slice(main.lastIndexOf('/') + 1);
  entries.push(
    {
      name: '[Content_Types].xml',
      data: contentTypes(parts.overrides ?? [[`/${main}`, DOCX_MAIN_TYPE]]),
    },
    { name: '_rels/.rels', data: relationships([['rId1', 'officeDocument', main]]) },
    { name: `${dir}/_rels/${base}.rels`, data: relationships(rels) },
  );
  for (const [name, data] of Object.entries(parts.extra ?? {})) entries.push({ name, data });
  return zip(entries);
}

export interface SheetSpec {
  name: string;
  /** The `sheetData` element's content. */
  rows?: string;
  /** The whole worksheet part, in place of one built from `rows`. */
  xml?: string;
  state?: 'visible' | 'hidden' | 'veryHidden';
  kind?: 'worksheet' | 'chartsheet';
  /** The `r:id` the sheet element names, when it is not its relationship's. */
  rid?: string;
  /** Leave the sheet's part out of the file. */
  omitPart?: boolean;
  /** The name is written into the attribute as is (character references stay references). */
  rawName?: boolean;
}

export interface XlsxParts {
  sheets: SheetSpec[];
  /** The shared strings, each an `si` element's content, or the whole part. */
  sharedStrings?: string[] | string;
  /** The `cellXfs` formats as `numFmtId`s, with custom formats by id; or the whole part. */
  styles?: { cellXfs: number[]; numFmts?: Record<number, string> } | string;
  date1904?: boolean;
  overrides?: [string, string][];
  /** Text placed in the workbook element before `sheets` (to test the workbook's own reading). */
  workbookExtra?: string;
  extra?: Record<string, string | Buffer>;
}

export const worksheet = (rows: string): string =>
  `${XML}<worksheet xmlns="${S_NS}"><sheetData>${rows}</sheetData></worksheet>`;

const escapeAttr = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

export function xlsx(parts: XlsxParts): Buffer {
  const rels: [string, string, string][] = [];
  const entries: ZipEntry[] = [];
  const sheetElements = parts.sheets
    .map((sheet, index) => {
      const id = `rs${index + 1}`;
      const kind = sheet.kind ?? 'worksheet';
      const folder = kind === 'worksheet' ? 'worksheets' : 'chartsheets';
      rels.push([id, kind, `${folder}/sheet${index + 1}.xml`]);
      if (!sheet.omitPart) {
        entries.push({
          name: `xl/${folder}/sheet${index + 1}.xml`,
          data: sheet.xml ?? worksheet(sheet.rows ?? ''),
        });
      }
      const state = sheet.state ? ` state="${sheet.state}"` : '';
      return `<sheet name="${sheet.rawName ? sheet.name : escapeAttr(sheet.name)}" sheetId="${index + 1}"${state} r:id="${sheet.rid ?? id}"/>`;
    })
    .join('');
  const workbook = `${XML}<workbook xmlns="${S_NS}" xmlns:r="${OFFICE_RELS}">${
    parts.date1904 ? '<workbookPr date1904="1"/>' : '<workbookPr/>'
  }${parts.workbookExtra ?? ''}<sheets>${sheetElements}</sheets></workbook>`;
  if (parts.sharedStrings !== undefined) {
    rels.push(['rss', 'sharedStrings', 'sharedStrings.xml']);
    entries.push({
      name: 'xl/sharedStrings.xml',
      data:
        typeof parts.sharedStrings === 'string'
          ? parts.sharedStrings
          : `${XML}<sst xmlns="${S_NS}">${parts.sharedStrings.map((s) => `<si>${s}</si>`).join('')}</sst>`,
    });
  }
  if (parts.styles !== undefined) {
    rels.push(['rst', 'styles', 'styles.xml']);
    const styles = parts.styles;
    entries.push({
      name: 'xl/styles.xml',
      data:
        typeof styles === 'string'
          ? styles
          : `${XML}<styleSheet xmlns="${S_NS}"><numFmts>${Object.entries(styles.numFmts ?? {})
              .map(([id, code]) => `<numFmt numFmtId="${id}" formatCode="${escapeAttr(code)}"/>`)
              .join('')}</numFmts><cellXfs>${styles.cellXfs
              .map((id) => `<xf numFmtId="${id}"/>`)
              .join('')}</cellXfs></styleSheet>`,
    });
  }
  entries.push(
    { name: 'xl/workbook.xml', data: workbook },
    {
      name: '[Content_Types].xml',
      data: contentTypes(parts.overrides ?? [['/xl/workbook.xml', XLSX_MAIN_TYPE]]),
    },
    { name: '_rels/.rels', data: relationships([['rId1', 'officeDocument', 'xl/workbook.xml']]) },
    { name: 'xl/_rels/workbook.xml.rels', data: relationships(rels) },
  );
  for (const [name, data] of Object.entries(parts.extra ?? {})) entries.push({ name, data });
  return zip(entries);
}
