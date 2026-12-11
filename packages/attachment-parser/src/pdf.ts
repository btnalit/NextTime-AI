import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { ATTACHMENT_PARSER_LIMITS, type AttachmentParseUnit } from '@nexttime/shared';
import {
  EncryptedFile,
  ParseFailure,
  type TextBudget,
  damaged,
  newlinesAsLf,
  overLimit,
} from './failure.js';

/**
 * A PDF's text layer, page by page (design §5, §6.4, §7.3, §8): each page's text as pdf.js lays it
 * out, a line ending wherever pdf.js marks one. Annotations, form field values, bookmarks, document
 * information and XMP, embedded files and JavaScript are not read; nothing in the file is run. A
 * file that needs a password to open is `encrypted` (one with only an owner password opens and is
 * read). pdf.js is only loaded here, in the child process that reads one file.
 *
 * The design's `isEvalSupported: false` (the mitigation for CVE-2024-4367) is gone from pdf.js 6:
 * it no longer turns anything in a file into code — its PostScript functions compile to an array
 * that is interpreted — so the option no longer exists. The child is started with
 * `--disallow-code-generation-from-strings`, which refuses `eval` and `new Function` outright, and
 * a test pins that the installed build calls neither.
 */

const require = createRequire(import.meta.url);
/** The package's own data: the CMaps that map CJK font encodings to text, and the metrics of the
 *  14 standard fonts. Read from the application directory, the one place the child may read. */
const PDFJS_ROOT = dirname(require.resolve('pdfjs-dist/package.json'));
const CMAP_DIR = `${join(PDFJS_ROOT, 'cmaps')}/`;
const STANDARD_FONT_DIR = `${join(PDFJS_ROOT, 'standard_fonts')}/`;

interface TextItem {
  str: string;
  hasEOL: boolean;
}
const isTextItem = (item: unknown): item is TextItem =>
  typeof item === 'object' &&
  item !== null &&
  typeof (item as TextItem).str === 'string' &&
  typeof (item as TextItem).hasEOL === 'boolean';

export async function readPdf(bytes: Buffer, budget: TextBudget): Promise<AttachmentParseUnit[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
  const task = pdfjs.getDocument({
    // pdf.js may take the buffer over; it gets its own copy.
    data: new Uint8Array(bytes),
    disableFontFace: true,
    useSystemFonts: false,
    enableXfa: false,
    stopAtErrors: true,
    cMapUrl: CMAP_DIR,
    cMapPacked: true,
    standardFontDataUrl: STANDARD_FONT_DIR,
    verbosity: pdfjs.VerbosityLevel.ERRORS,
  });
  // No password is ever given (no `onPassword`): pdf.js rejects a file that asks for one with a
  // `PasswordException`, answered `encrypted`.
  let document: Awaited<typeof task.promise>;
  try {
    document = await task.promise;
  } catch (error) {
    if (error instanceof pdfjs.PasswordException) throw new EncryptedFile();
    throw damaged();
  }
  try {
    if (document.numPages > ATTACHMENT_PARSER_LIMITS.pdfPages) throw overLimit();
    if (document.numPages < 1) throw damaged();
    const units: AttachmentParseUnit[] = [];
    for (let number = 1; number <= document.numPages; number += 1) {
      const page = await document.getPage(number);
      const content = await page.getTextContent();
      let text = '';
      for (const item of content.items) {
        if (!isTextItem(item)) continue;
        const piece = newlinesAsLf(item.str);
        budget.text(piece);
        text += piece;
        if (item.hasEOL) {
          budget.newline();
          text += '\n';
        }
      }
      if (text.endsWith('\n')) text = text.slice(0, -1);
      else if (text !== '') budget.newline();
      units.push({ kind: 'page', number, text });
      page.cleanup();
    }
    return units;
  } catch (error) {
    if (error instanceof ParseFailure) throw error;
    throw damaged();
  } finally {
    await task.destroy().catch(() => undefined);
  }
}
