import { ATTACHMENT_CATEGORY_EXTENSIONS, type AttachmentCategory } from '@nexttime/shared';

/**
 * application/attachment/sniff (C-005 AT1; docs/console-backend-followup-design-2026-12-03.md
 * §4.2): what a file is, judged from its bytes — the extension is only a hint (it decides between
 * the two readings of a text, and a text must carry one of the text extensions, or none). The
 * kernel is the authority: a client filters by extension only to tell a person early.
 *
 *   - PDF (`%PDF-`), PNG, JPEG and WebP by their signatures;
 *   - an Office Open XML file (`.docx` / `.xlsx`, a ZIP) by the ZIP signature plus its extension —
 *     which of the two it really is, and whether it carries macros, is the parser's to read (AT4);
 *   - an OLE compound file named `.docx` / `.xlsx` likewise (AT4c, docs/attachment-parser-design-
 *     2026-12-11.md 7.1): a password-protected Office file is one, holding the encrypted package.
 *     The parser tells it from an old binary file renamed (`encrypted`, or `damaged`);
 *   - a text: valid UTF-8 (a byte-order mark allowed) with no NUL and no control character but tab,
 *     line feed, form feed and carriage return, named `.txt`, `.md`, `.log`, `.json`, `.csv` or
 *     with no extension at all. A text named anything else (`.html`, `.svg`, `.js`) is refused: a
 *     reader of it may run or render what it holds.
 *
 * Everything else — the old binary Office formats (`.doc`, `.xls`), archives, audio, video,
 * executables, SVG — is refused (`unsupported_type`). Nothing here decodes an image or opens an
 * archive: no image or archive library comes into the kernel (§4.7 item 4).
 */

export interface JudgedFile {
  readonly category: AttachmentCategory;
  /** The media type the download answers with — never one a browser renders as a page. */
  readonly mediaType: string;
}

const TEXT_MEDIA_TYPE = 'text/plain; charset=utf-8';

const startsWith = (bytes: Uint8Array, signature: readonly number[], at = 0): boolean =>
  bytes.length >= at + signature.length && signature.every((byte, i) => bytes[at + i] === byte);

const PDF = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];
const RIFF = [0x52, 0x49, 0x46, 0x46]; // RIFF....WEBP
const WEBP = [0x57, 0x45, 0x42, 0x50];
const ZIP = [0x50, 0x4b, 0x03, 0x04];
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

/** An Office Open XML file by its extension, or `null` for any other. */
function officeFileOf(extension: string): JudgedFile | null {
  if (extension === '.docx') {
    return {
      category: 'document',
      mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    };
  }
  if (extension === '.xlsx') {
    return {
      category: 'table',
      mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    };
  }
  return null;
}

/** The extension of `filename`, lower case with its dot (`.md`), or `''` when it has none. */
export function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot <= 0 || dot === filename.length - 1 ? '' : filename.slice(dot).toLowerCase();
}

/** A text the platform reads: valid UTF-8, no NUL, no control character but tab, LF, FF, CR. */
export function isPlainText(bytes: Uint8Array): boolean {
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return false;
  }
  for (let i = 0; i < decoded.length; i += 1) {
    const code = decoded.charCodeAt(i);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0c && code !== 0x0d) {
      return false;
    }
    if (code === 0x7f) return false;
  }
  return true;
}

/** What `bytes`, uploaded as `filename`, is; `null` when the platform does not take it at all. */
export function judgeFile(bytes: Uint8Array, filename: string): JudgedFile | null {
  const extension = extensionOf(filename);
  if (startsWith(bytes, PDF)) return { category: 'pdf', mediaType: 'application/pdf' };
  if (startsWith(bytes, PNG)) return { category: 'image', mediaType: 'image/png' };
  if (startsWith(bytes, JPEG)) return { category: 'image', mediaType: 'image/jpeg' };
  if (startsWith(bytes, RIFF) && startsWith(bytes, WEBP, 8)) {
    return { category: 'image', mediaType: 'image/webp' };
  }
  if (startsWith(bytes, ZIP) || startsWith(bytes, OLE)) return officeFileOf(extension);
  if (extension !== '' && !ATTACHMENT_CATEGORY_EXTENSIONS.text.includes(extension)) return null;
  if (!isPlainText(bytes)) return null;
  return { category: 'text', mediaType: TEXT_MEDIA_TYPE };
}
