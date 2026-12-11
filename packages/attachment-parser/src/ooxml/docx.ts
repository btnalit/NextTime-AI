import type { AttachmentParseUnit } from '@nexttime/shared';
import { type TextBudget, cellLine, newlinesAsLf } from '../failure.js';
import { mainPart, readXmlPart, relationshipsOf } from './package.js';
import type { XmlElement } from './xml.js';
import type { OfficeZip } from './zip.js';

/**
 * A `.docx` file's text (design §7.3, §8): what a person sees when they open it.
 *
 * Read: all the text of the main document part in the order it comes — paragraphs, tables, text
 * boxes, content controls, hyperlinks, field results, inserted revisions (as if accepted) — then
 * the footnotes and the endnotes. One paragraph is one line, and a manual line break inside one
 * starts another; one table row is one line, its cells separated by tabs, a cell's paragraphs
 * joined by single spaces and any break or tab inside a cell a space. A text box's paragraphs come
 * before the paragraph it is anchored in.
 *
 * Not read: deleted revisions (text, and table rows deleted as a whole) and text moved away, hidden
 * text (`vanish`, set on the run, by its character or paragraph style, or by the document's
 * defaults), comments, field codes, headers and footers, document properties, embedded objects,
 * macros, the fallback copy Word keeps of a text box for older readers, and phonetic guides above
 * East Asian text. Numbering is not in the file's text, so it is not read either.
 */

/** Elements whose whole content is skipped: deleted and moved-away revisions (their tabs and
 *  breaks too), the second copy of alternate content, a paragraph's recorded old formatting (its
 *  old style would count as the paragraph's), and ruby (phonetic guide) text. Field codes
 *  (`instrText`), deleted text (`delText`) and a content control's properties are never read
 *  anyway — text is a run's `t` alone — nor is a run's recorded old formatting taken for its own:
 *  only the `rPr` right in a run is. */
const SKIPPED = new Set(['del', 'moveFrom', 'Fallback', 'pPrChange', 'rt']);

/** Footnotes and endnotes that are only the separator lines Word draws above the notes. */
const SEPARATOR_NOTES = new Set(['separator', 'continuationSeparator', 'continuationNotice']);

/** An on/off property (`w:vanish`, `w:default`): on unless its value says off. */
const isOn = (element: XmlElement, attribute = 'val'): boolean => {
  const value = (element.attr(attribute) ?? 'true').toLowerCase();
  return value !== '0' && value !== 'false' && value !== 'off';
};

const newlineCount = (text: string): number => {
  let count = 0;
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) count += 1;
  return count;
};

interface StyleEntry {
  basedOn: string | undefined;
  hidden: boolean | undefined;
}

/** Which styles hide their text: a character or paragraph style whose run properties (or those of
 *  a style it is based on) set `vanish`; whether the document's defaults do; and which paragraph
 *  style a paragraph without one has. */
class Styles {
  readonly #styles = new Map<string, StyleEntry>();
  readonly #resolved = new Map<string, boolean | undefined>();
  defaultHidden: boolean | undefined;
  defaultParagraph: string | undefined;

  set(id: string, entry: StyleEntry): void {
    this.#styles.set(id, entry);
  }

  hidden(id: string | undefined): boolean | undefined {
    if (id === undefined) return undefined;
    if (this.#resolved.has(id)) return this.#resolved.get(id);
    let found: boolean | undefined;
    const seen = new Set<string>();
    for (let current: string | undefined = id; current !== undefined && !seen.has(current); ) {
      seen.add(current);
      const style = this.#styles.get(current);
      if (style === undefined) break;
      if (style.hidden !== undefined) {
        found = style.hidden;
        break;
      }
      current = style.basedOn;
    }
    this.#resolved.set(id, found);
    return found;
  }
}

async function readStyles(zip: OfficeZip, partName: string | undefined): Promise<Styles> {
  const styles = new Styles();
  if (partName === undefined || !zip.has(partName)) return styles;
  const stack: string[] = [];
  let style: ({ id: string } & StyleEntry) | undefined;
  await readXmlPart(zip, partName, {
    open(element) {
      const parent = stack[stack.length - 1];
      stack.push(element.name);
      if (element.name === 'style') {
        const id = element.attr('styleId');
        style = id === undefined ? undefined : { id, basedOn: undefined, hidden: undefined };
        // `w:default` absent is off (unlike `w:vanish`, whose bare element is on).
        const isDefault = element.attr('default') !== undefined && isOn(element, 'default');
        if (id !== undefined && element.attr('type') === 'paragraph' && isDefault) {
          styles.defaultParagraph ??= id;
        }
      } else if (style !== undefined && element.name === 'basedOn' && parent === 'style') {
        style.basedOn = element.attr('val');
      } else if (element.name === 'vanish' && parent === 'rPr') {
        const owner = stack[stack.length - 3];
        if (style !== undefined && owner === 'style') style.hidden = isOn(element);
        else if (owner === 'rPrDefault') styles.defaultHidden = isOn(element);
      }
    },
    close(name) {
      stack.pop();
      if (name === 'style' && style !== undefined) {
        styles.set(style.id, { basedOn: style.basedOn, hidden: style.hidden });
        style = undefined;
      }
    },
  });
  return styles;
}

interface Paragraph {
  text: string;
  style: string | undefined;
  /** `vanish` on the paragraph mark: an empty paragraph whose mark is hidden is no line at all. */
  markHidden: boolean | undefined;
  /** A page or column break came after some text: the next text starts a line. */
  breakPending: boolean;
}
interface Run {
  hidden: boolean | undefined;
  style: string | undefined;
}
interface Cell {
  paragraphs: string[];
  span: number;
}
interface Row {
  cells: string[];
  deleted: boolean;
}

/**
 * Reads one WordprocessingML part (the document, the footnotes or the endnotes) onto `lines`.
 *
 * Characters are counted against the budget as they are read, so a file far past the limit stops
 * early; what a line adds when it is finished (its `\n`, the tabs and spaces that join cells and
 * paragraphs) is counted then.
 */
async function readBody(
  zip: OfficeZip,
  partName: string,
  styles: Styles,
  budget: TextBudget,
  lines: string[],
): Promise<void> {
  const stack: string[] = [];
  let skipFrom: number | undefined;
  const paragraphs: Paragraph[] = [];
  const runs: Run[] = [];
  /** Complex fields open around this point: `true` while in a field's code, before its result. */
  const fields: boolean[] = [];
  const tables: Row[][] = [];
  const cells: Cell[] = [];

  const currentRow = (): Row | undefined => {
    const table = tables[tables.length - 1];
    return table?.[table.length - 1];
  };
  const paragraphStyle = (paragraph: Paragraph) => paragraph.style ?? styles.defaultParagraph;

  /** A finished paragraph: lines of the body, or one more paragraph of the cell it is in. */
  const emit = (text: string): void => {
    const cell = cells[cells.length - 1];
    if (cell !== undefined) {
      const line = cellLine(text);
      if (line === '') return;
      // Each break becomes a space; a paragraph after the first is joined by one.
      budget.chars(newlineCount(text) + (cell.paragraphs.length > 0 ? 1 : 0));
      cell.paragraphs.push(line);
      return;
    }
    for (const line of text.split('\n')) {
      budget.newline();
      lines.push(line);
    }
  };

  /** The paragraph that text read now goes in: none in a field's code or a hidden run. */
  const visibleParagraph = (): Paragraph | undefined => {
    const paragraph = paragraphs[paragraphs.length - 1];
    const run = runs[runs.length - 1];
    if (paragraph === undefined || run === undefined || fields.includes(true)) return undefined;
    const hidden =
      run.hidden ??
      styles.hidden(run.style) ??
      styles.hidden(paragraphStyle(paragraph)) ??
      styles.defaultHidden ??
      false;
    return hidden ? undefined : paragraph;
  };

  const append = (text: string): void => {
    const paragraph = visibleParagraph();
    if (paragraph === undefined) return;
    let added = text;
    if (paragraph.breakPending) {
      paragraph.breakPending = false;
      if (!added.startsWith('\n')) added = `\n${added}`;
    }
    budget.chars(added.length - newlineCount(added));
    paragraph.text += added;
  };

  await readXmlPart(zip, partName, {
    open(element) {
      const parent = stack[stack.length - 1];
      const grandparent = stack[stack.length - 2];
      stack.push(element.name);
      if (skipFrom !== undefined) return;
      const name = element.name;
      if (name === 'del' && parent === 'trPr') {
        const row = currentRow();
        if (row !== undefined) row.deleted = true;
      }
      if (
        SKIPPED.has(name) ||
        ((name === 'footnote' || name === 'endnote') &&
          SEPARATOR_NOTES.has(element.attr('type') ?? ''))
      ) {
        skipFrom = stack.length;
        return;
      }
      const run = runs[runs.length - 1];
      const runProperties = parent === 'rPr' && grandparent === 'r' ? run : undefined;
      switch (name) {
        case 'p':
          paragraphs.push({
            text: '',
            style: undefined,
            markHidden: undefined,
            breakPending: false,
          });
          return;
        case 'pStyle':
          if (parent === 'pPr') {
            const paragraph = paragraphs[paragraphs.length - 1];
            if (paragraph !== undefined) paragraph.style = element.attr('val');
          }
          return;
        case 'r':
          runs.push({ hidden: undefined, style: undefined });
          return;
        case 'rStyle':
          if (runProperties !== undefined) runProperties.style = element.attr('val');
          return;
        case 'vanish':
        case 'specVanish':
          if (runProperties !== undefined) {
            runProperties.hidden = isOn(element) || runProperties.hidden === true;
          } else if (parent === 'rPr' && grandparent === 'pPr') {
            const paragraph = paragraphs[paragraphs.length - 1];
            if (paragraph !== undefined) paragraph.markHidden = isOn(element);
          }
          return;
        case 'fldChar': {
          const type = element.attr('fldCharType');
          if (type === 'begin') fields.push(true);
          else if (type === 'separate' && fields.length > 0) fields[fields.length - 1] = false;
          else if (type === 'end') fields.pop();
          return;
        }
        case 'tab':
        case 'ptab':
          if (parent === 'r') append('\t');
          return;
        case 'br': {
          if (parent !== 'r') return;
          const type = element.attr('type');
          if (type === 'page' || type === 'column') {
            // Where a page or column ends is layout (Word's pages are not in the file): it
            // separates the text around it, and adds nothing at either end of a paragraph.
            const paragraph = visibleParagraph();
            if (
              paragraph !== undefined &&
              paragraph.text !== '' &&
              !paragraph.text.endsWith('\n')
            ) {
              paragraph.breakPending = true;
            }
          } else {
            append('\n');
          }
          return;
        }
        case 'cr':
          if (parent === 'r') append('\n');
          return;
        case 'noBreakHyphen':
          if (parent === 'r') append('-');
          return;
        case 'tbl':
          tables.push([]);
          return;
        case 'tr':
          tables[tables.length - 1]?.push({ cells: [], deleted: false });
          return;
        case 'tc':
          cells.push({ paragraphs: [], span: 1 });
          return;
        case 'gridSpan':
          if (parent === 'tcPr') {
            const cell = cells[cells.length - 1];
            const span = Number(element.attr('val'));
            if (cell !== undefined && Number.isInteger(span) && span > 1 && span <= 64) {
              cell.span = span;
            }
          }
          return;
        default:
          return;
      }
    },
    text(text) {
      if (skipFrom !== undefined) return;
      if (stack[stack.length - 1] === 't' && stack[stack.length - 2] === 'r') {
        append(newlinesAsLf(text));
      }
    },
    close(name) {
      if (skipFrom !== undefined) {
        if (stack.length === skipFrom) skipFrom = undefined;
        stack.pop();
        return;
      }
      stack.pop();
      switch (name) {
        case 'r':
          runs.pop();
          return;
        case 'p': {
          const paragraph = paragraphs.pop();
          if (paragraph === undefined) return;
          const markHidden =
            paragraph.markHidden ??
            styles.hidden(paragraphStyle(paragraph)) ??
            styles.defaultHidden ??
            false;
          if (paragraph.text === '' && markHidden) return;
          emit(paragraph.text);
          return;
        }
        case 'tc': {
          const cell = cells.pop();
          const row = currentRow();
          if (cell === undefined || row === undefined) return;
          row.cells.push(cell.paragraphs.join(' '));
          for (let more = 1; more < cell.span; more += 1) row.cells.push('');
          return;
        }
        case 'tr': {
          const row = tables[tables.length - 1]?.pop();
          if (row === undefined || row.deleted) return;
          const values = row.cells;
          while (values.length > 0 && values[values.length - 1] === '') values.pop();
          // The tabs (or, in a cell, the spaces) between its cells.
          budget.chars(Math.max(0, values.length - 1));
          if (cells.length > 0) {
            // A table inside a cell: its row is one more paragraph of that cell.
            emit(values.join(' '));
          } else {
            budget.newline();
            lines.push(values.join('\t'));
          }
          return;
        }
        case 'tbl':
          tables.pop();
          return;
        default:
          return;
      }
    },
  });
}

export async function readDocx(zip: OfficeZip, budget: TextBudget): Promise<AttachmentParseUnit[]> {
  const main = await mainPart(zip, 'document');
  const relationships = await relationshipsOf(zip, main);
  const target = (kind: string) => relationships.find((r) => r.kind === kind)?.target;
  const styles = await readStyles(zip, target('styles'));
  const lines: string[] = [];
  await readBody(zip, main, styles, budget, lines);
  for (const kind of ['footnotes', 'endnotes']) {
    const part = target(kind);
    if (part !== undefined && zip.has(part)) await readBody(zip, part, styles, budget, lines);
  }
  return [{ kind: 'body', text: lines.join('\n') }];
}
