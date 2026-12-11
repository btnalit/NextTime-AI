import { ATTACHMENT_PARSER_LIMITS, type AttachmentParseUnit } from '@nexttime/shared';
import { TextBudget, cellLine, damaged, newlinesAsLf, overLimit } from '../failure.js';
import { type Relationship, mainPart, readXmlPart, relationshipsOf } from './package.js';
import type { XmlElement } from './xml.js';
import type { OfficeZip } from './zip.js';

/**
 * A `.xlsx` file's text (design §7.3, §8): each visible worksheet, in the workbook's order, as one
 * unit named as the file names it. One row of a worksheet is one line, its cells separated by tabs
 * by column (an empty cell is an empty place between two tabs), so the line number in a sheet is
 * the row number Excel shows; an empty row is an empty line, and a sheet ends at its last row with
 * a value. A cell is the value stored in it — text, a number as stored (not as shown), `TRUE` /
 * `FALSE`, an error value, a formula's last result — with a number in a date format written as an
 * ISO date (the 1900 and the 1904 date systems both); a break or tab in a cell is a space.
 *
 * Not read: formulas, hidden and very hidden sheets, chart sheets, comments, charts, pivot tables,
 * images, macros, defined names, document properties, and the phonetic guides of East Asian text.
 * Rows and columns hidden by hand or by a filter are read: they are the sheet's data.
 */

/** Excel's limits on a sheet: past them a cell reference is not one Excel wrote. */
const MAX_ROW = 1_048_576;
const MAX_COLUMN = 16_384;

/** Whether a worksheet's name holds a character it may not carry into an answer (the name is shown
 *  to the uploader and their agent, and matched exactly): a C0 or C1 control or a Unicode line
 *  separator. A char-code loop, not a regex (biome's `noControlCharactersInRegex`, as in
 *  `shared/wire/llm-admin.ts`). */
function hasControlCharacter(name: string): boolean {
  for (let at = 0; at < name.length; at += 1) {
    const code = name.charCodeAt(at);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

/** `_xHHHH_`: how OOXML writes a character XML cannot carry (a control) in a cell's text; `_x005F_`
 *  is a literal `_`. Excel shows the character. */
const ESCAPED_CHARACTER = /_x([0-9A-Fa-f]{4})_/g;
const unescapeCellText = (text: string): string =>
  text.includes('_x')
    ? text.replace(ESCAPED_CHARACTER, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      )
    : text;

const isOn = (element: XmlElement, attribute: string): boolean => {
  const value = (element.attr(attribute) ?? 'false').toLowerCase();
  return value === '1' || value === 'true' || value === 'on';
};

interface Sheet {
  name: string;
  part: string;
}

interface Workbook {
  date1904: boolean;
  sheets: Sheet[];
}

async function readWorkbook(
  zip: OfficeZip,
  partName: string,
  relationships: readonly Relationship[],
): Promise<Workbook> {
  const byId = new Map(relationships.map((r) => [r.id, r]));
  let date1904 = false;
  const sheets: Sheet[] = [];
  const names = new Set<string>();
  await readXmlPart(zip, partName, {
    open(element) {
      if (element.name === 'workbookPr') {
        date1904 = isOn(element, 'date1904');
        return;
      }
      if (element.name !== 'sheet') return;
      const state = element.attr('state') ?? 'visible';
      if (state !== 'visible') return;
      const name = element.attr('name');
      const relationship = byId.get(element.attr('id') ?? '');
      if (name === undefined || relationship === undefined) throw damaged();
      // A chart sheet (or an old dialog or macro sheet) is visible but holds no cells.
      if (relationship.kind !== 'worksheet') return;
      if (
        name === '' ||
        name.length > ATTACHMENT_PARSER_LIMITS.sheetNameChars ||
        hasControlCharacter(name)
      ) {
        throw damaged();
      }
      // Excel refuses two sheets whose names differ only in case; which one a name means would be
      // ambiguous.
      const key = name.toLowerCase();
      if (names.has(key)) throw damaged();
      names.add(key);
      sheets.push({ name, part: relationship.target });
      if (sheets.length > ATTACHMENT_PARSER_LIMITS.sheets) throw overLimit();
    },
  });
  if (sheets.length === 0) throw damaged();
  for (const sheet of sheets) if (!zip.has(sheet.part)) throw damaged();
  return { date1904, sheets };
}

/**
 * The shared string table: the text of each string a cell refers to by index. Its characters are
 * counted against `textChars` on their own (each string at least one), so a table far larger than
 * any answer could carry stops early instead of filling memory.
 */
async function readSharedStrings(zip: OfficeZip, partName: string | undefined): Promise<string[]> {
  const strings: string[] = [];
  if (partName === undefined || !zip.has(partName)) return strings;
  const budget = new TextBudget(ATTACHMENT_PARSER_LIMITS.textChars, Number.POSITIVE_INFINITY);
  const stack: string[] = [];
  let current: string | undefined;
  let phonetic = 0;
  await readXmlPart(zip, partName, {
    open(element) {
      stack.push(element.name);
      if (element.name === 'si') current = '';
      else if (element.name === 'rPh') phonetic += 1;
    },
    text(text) {
      if (current === undefined || phonetic > 0 || stack[stack.length - 1] !== 't') return;
      budget.chars(text.length);
      current += text;
    },
    close(name) {
      stack.pop();
      if (name === 'rPh') phonetic -= 1;
      else if (name === 'si' && current !== undefined) {
        budget.chars(1);
        strings.push(newlinesAsLf(unescapeCellText(current)));
        current = undefined;
      }
    },
  });
  return strings;
}

/** How a cell format shows a number: as a date, a date and time, a time of day, or not as one. */
type DateStyle = 'date' | 'datetime' | 'time' | undefined;

/** Built-in number formats (ECMA-376 §18.8.30, and the East Asian ones Excel uses by locale). */
function builtInDateStyle(id: number): DateStyle {
  if ((id >= 14 && id <= 17) || (id >= 27 && id <= 31) || (id >= 34 && id <= 36)) return 'date';
  if (id >= 50 && id <= 58) return 'date';
  if (id === 22) return 'datetime';
  if ((id >= 18 && id <= 21) || id === 32 || id === 33 || id === 45 || id === 47) return 'time';
  return undefined;
}

/**
 * Whether a custom number format shows a date or a time: its first section, without quoted text,
 * escaped characters, fill and padding, colors and locales, holds a date code (`d`, `y`, or `m`
 * with no `h` or `s` — then a month) or a time code (`h`, `s`). An elapsed-time format (`[h]`,
 * `[mm]`, `[ss]`) is a duration, not a date: its stored number is read.
 */
export function customDateStyle(formatCode: string): DateStyle {
  const section = formatCode.split(';')[0] ?? '';
  if (/\[(h+|m+|s+)\]/i.test(section)) return undefined;
  const codes = section
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/[_*]./g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/AM\/PM|A\/P/gi, '');
  const time = /[hs]/i.test(codes);
  const date = /[dy]/i.test(codes) || (/m/i.test(codes) && !time);
  if (date && time) return 'datetime';
  if (date) return 'date';
  if (time) return 'time';
  return undefined;
}

/** The date style of each cell format (`s` on a cell indexes `cellXfs`). */
async function readDateStyles(zip: OfficeZip, partName: string | undefined): Promise<DateStyle[]> {
  const styles: DateStyle[] = [];
  if (partName === undefined || !zip.has(partName)) return styles;
  const custom = new Map<number, string>();
  const formatIds: number[] = [];
  const stack: string[] = [];
  await readXmlPart(zip, partName, {
    open(element) {
      const parent = stack[stack.length - 1];
      stack.push(element.name);
      if (element.name === 'numFmt' && parent === 'numFmts') {
        const id = Number(element.attr('numFmtId'));
        const code = element.attr('formatCode');
        if (Number.isInteger(id) && code !== undefined) custom.set(id, code);
      } else if (element.name === 'xf' && parent === 'cellXfs') {
        formatIds.push(Number(element.attr('numFmtId') ?? '0'));
      }
    },
    close() {
      stack.pop();
    },
  });
  for (const id of formatIds) {
    const code = custom.get(id);
    styles.push(code !== undefined ? customDateStyle(code) : builtInDateStyle(id));
  }
  return styles;
}

const DAY_SECONDS = 86_400;
/** 9999-12-31, the last day Excel shows. */
const LAST_SERIAL = 2_958_465;
const pad = (value: number, width = 2) => String(value).padStart(width, '0');

/**
 * A date-formatted number as an ISO date: `YYYY-MM-DD`, `YYYY-MM-DDTHH:MM:SS`, or `HH:MM:SS` for a
 * time of day under one day. In the 1900 date system day 1 is 1900-01-01 and day 60 is the
 * 1900-02-29 Excel shows though it never was (Lotus's leap-year bug, which Excel keeps); in the
 * 1904 system day 0 is 1904-01-01. A number no date fits (negative, past 9999, day 0 of 1900, not
 * a number) is written as stored.
 */
export function serialAsIso(
  stored: string,
  style: Exclude<DateStyle, undefined>,
  date1904: boolean,
): string {
  const serial = Number(stored);
  if (stored.trim() === '' || !Number.isFinite(serial) || serial < 0 || serial > LAST_SERIAL + 1) {
    return stored;
  }
  const seconds = Math.round(serial * DAY_SECONDS);
  const day = Math.floor(seconds / DAY_SECONDS);
  const rest = seconds - day * DAY_SECONDS;
  const clock = `${pad(Math.floor(rest / 3600))}:${pad(Math.floor((rest % 3600) / 60))}:${pad(rest % 60)}`;
  if (style === 'time' && day === 0) return clock;
  if (day > LAST_SERIAL) return stored;
  let calendar: string;
  if (date1904) {
    calendar = new Date(Date.UTC(1904, 0, 1 + day)).toISOString().slice(0, 10);
  } else if (day === 0) {
    return stored;
  } else if (day === 60) {
    calendar = '1900-02-29';
  } else {
    // Day 1 is 1900-01-01; past the day that never was, one day less.
    calendar = new Date(Date.UTC(1899, 11, 31 + (day > 60 ? day - 1 : day)))
      .toISOString()
      .slice(0, 10);
  }
  return style === 'date' ? calendar : `${calendar}T${clock}`;
}

/** A cell reference's column (`AB12` → 28), or `undefined` for one that is not a reference. */
function columnOf(reference: string): number | undefined {
  const match = /^([A-Za-z]{1,3})([0-9]+)$/.exec(reference);
  if (match?.[1] === undefined) return undefined;
  let column = 0;
  for (const letter of match[1].toUpperCase()) column = column * 26 + (letter.charCodeAt(0) - 64);
  return column;
}

interface CellState {
  column: number;
  type: string;
  style: number;
  value: string | undefined;
  inline: string | undefined;
}

async function readWorksheet(
  zip: OfficeZip,
  partName: string,
  strings: readonly string[],
  dateStyles: readonly DateStyle[],
  date1904: boolean,
  budget: TextBudget,
): Promise<string> {
  const lines: string[] = [];
  const stack: string[] = [];
  let lastRow = 0;
  let row: { number: number; cells: string[]; lastColumn: number } | undefined;
  let cell: CellState | undefined;
  let valueText: string | undefined;
  let phonetic = 0;

  const cellValue = (state: CellState): string => {
    const stored = state.value;
    switch (state.type) {
      case 's': {
        if (stored === undefined) return '';
        const index = /^[0-9]+$/.test(stored.trim()) ? Number(stored.trim()) : Number.NaN;
        const text = strings[index];
        if (text === undefined) throw damaged();
        return text;
      }
      case 'inlineStr':
        return newlinesAsLf(unescapeCellText(state.inline ?? ''));
      case 'str':
        return newlinesAsLf(unescapeCellText(stored ?? ''));
      case 'b':
        if (stored === undefined) return '';
        if (stored.trim() === '1') return 'TRUE';
        if (stored.trim() === '0') return 'FALSE';
        throw damaged();
      case 'e':
      case 'd':
        return stored ?? '';
      case 'n': {
        if (stored === undefined) return '';
        const style = dateStyles[state.style];
        return style === undefined ? stored : serialAsIso(stored, style, date1904);
      }
      default:
        throw damaged();
    }
  };

  await readXmlPart(zip, partName, {
    open(element) {
      const parent = stack[stack.length - 1];
      stack.push(element.name);
      switch (element.name) {
        case 'row': {
          if (parent !== 'sheetData') return;
          const reference = element.attr('r');
          const number = reference === undefined ? lastRow + 1 : Number(reference);
          if (!Number.isInteger(number) || number <= lastRow || number > MAX_ROW) throw damaged();
          lastRow = number;
          row = { number, cells: [], lastColumn: 0 };
          return;
        }
        case 'c': {
          if (row === undefined || parent !== 'row') return;
          const reference = element.attr('r');
          const column = reference === undefined ? row.lastColumn + 1 : columnOf(reference);
          if (column === undefined || column <= row.lastColumn || column > MAX_COLUMN)
            throw damaged();
          row.lastColumn = column;
          const style = Number(element.attr('s') ?? '0');
          cell = {
            column,
            type: element.attr('t') ?? 'n',
            style: Number.isInteger(style) && style >= 0 ? style : 0,
            value: undefined,
            inline: undefined,
          };
          return;
        }
        case 'v':
          if (cell !== undefined && parent === 'c') valueText = '';
          return;
        case 'is':
          if (cell !== undefined && parent === 'c') cell.inline = '';
          return;
        case 'rPh':
          phonetic += 1;
          return;
        default:
          return;
      }
    },
    text(text) {
      if (cell === undefined) return;
      const name = stack[stack.length - 1];
      // A value is counted once it is known (a shared string's text, not its index); until then
      // one value longer than all the text an answer may carry stops the read.
      if (name === 'v' && valueText !== undefined) {
        valueText += text;
        if (valueText.length > ATTACHMENT_PARSER_LIMITS.textChars) throw overLimit();
      } else if (name === 't' && cell.inline !== undefined && phonetic === 0) {
        cell.inline += text;
        if (cell.inline.length > ATTACHMENT_PARSER_LIMITS.textChars) throw overLimit();
      }
    },
    close(name) {
      stack.pop();
      switch (name) {
        case 'v':
          if (cell !== undefined && valueText !== undefined) {
            cell.value = valueText;
            valueText = undefined;
          }
          return;
        case 'rPh':
          phonetic -= 1;
          return;
        case 'c': {
          if (cell === undefined || row === undefined) return;
          const value = cellLine(cellValue(cell));
          if (value !== '') {
            budget.chars(value.length);
            while (row.cells.length < cell.column - 1) row.cells.push('');
            row.cells.push(value);
          }
          cell = undefined;
          return;
        }
        case 'row': {
          if (row === undefined || stack[stack.length - 1] !== 'sheetData') return;
          if (row.cells.length > 0) {
            // The rows before it with no value are empty lines, so line numbers stay row numbers.
            while (lines.length < row.number - 1) {
              budget.newline();
              lines.push('');
            }
            budget.chars(row.cells.length - 1);
            budget.newline();
            lines.push(row.cells.join('\t'));
          }
          row = undefined;
          return;
        }
        default:
          return;
      }
    },
  });
  return lines.join('\n');
}

export async function readXlsx(zip: OfficeZip, budget: TextBudget): Promise<AttachmentParseUnit[]> {
  const main = await mainPart(zip, 'table');
  const relationships = await relationshipsOf(zip, main);
  const workbook = await readWorkbook(zip, main, relationships);
  const target = (kind: string) => relationships.find((r) => r.kind === kind)?.target;
  const strings = await readSharedStrings(zip, target('sharedStrings'));
  const dateStyles = await readDateStyles(zip, target('styles'));
  const units: AttachmentParseUnit[] = [];
  for (const [index, sheet] of workbook.sheets.entries()) {
    const text = await readWorksheet(
      zip,
      sheet.part,
      strings,
      dateStyles,
      workbook.date1904,
      budget,
    );
    units.push({ kind: 'sheet', ordinal: index + 1, name: sheet.name, text });
  }
  return units;
}
