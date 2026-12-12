import { describe, expect, it } from 'vitest';
import { extensionOf, isPlainText, judgeFile } from './sniff.js';

/**
 * application/attachment/sniff (C-005 AT1): what a file is comes from its bytes. A signature
 * decides whatever the name says; a ZIP is an Office file only by its extension; a text is valid
 * UTF-8 with no control character but tab, LF, FF and CR, named with a text extension or none.
 * Everything else is refused (`null`).
 */

const bytes = (...values: number[]) => Uint8Array.from(values);
const utf8 = (text: string) => new TextEncoder().encode(text);

const PDF = utf8('%PDF-1.7\n');
const PNG = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0);
const JPEG = bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0x10);
const WEBP = bytes(0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50);
const ZIP = bytes(0x50, 0x4b, 0x03, 0x04, 0x14, 0);
const TEXT_TYPE = 'text/plain; charset=utf-8';

describe('extensionOf', () => {
  it.each([
    ['notes.TXT', '.txt'],
    ['archive.tar.gz', '.gz'],
    ['README', ''],
    ['.bashrc', ''],
    ['trailing.', ''],
  ])('%s → %s', (filename, extension) => {
    expect(extensionOf(filename)).toBe(extension);
  });
});

describe('isPlainText', () => {
  it('valid UTF-8, a byte-order mark allowed, tab, LF, FF and CR allowed', () => {
    expect(isPlainText(utf8('a\tb\nc\fd\re 中文 ✓'))).toBe(true);
    expect(isPlainText(bytes(0xef, 0xbb, 0xbf, 0x61))).toBe(true);
    expect(isPlainText(bytes())).toBe(true);
  });

  it('refuses invalid UTF-8, NUL, DEL and every other control character', () => {
    expect(isPlainText(bytes(0xff, 0xfe, 0x61))).toBe(false);
    expect(isPlainText(bytes(0xc3))).toBe(false);
    for (const code of [0x00, 0x01, 0x08, 0x0b, 0x1b, 0x1f, 0x7f]) {
      expect(isPlainText(bytes(0x61, code, 0x62)), code.toString(16)).toBe(false);
    }
  });
});

describe('judgeFile', () => {
  it('a signature decides, whatever the name says', () => {
    expect(judgeFile(PDF, 'report.txt')).toEqual({ category: 'pdf', mediaType: 'application/pdf' });
    expect(judgeFile(PNG, 'photo.jpg')).toEqual({ category: 'image', mediaType: 'image/png' });
    expect(judgeFile(JPEG, 'photo')).toEqual({ category: 'image', mediaType: 'image/jpeg' });
    expect(judgeFile(WEBP, 'x.png')).toEqual({ category: 'image', mediaType: 'image/webp' });
    // RIFF that is not WebP (a WAV, an AVI): nothing the platform takes.
    expect(judgeFile(bytes(0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x41, 0x56, 0x45), 'a')).toBe(
      null,
    );
  });

  it('a ZIP is a document or a table by its extension only, and nothing otherwise', () => {
    expect(judgeFile(ZIP, 'Plan.DOCX')?.category).toBe('document');
    expect(judgeFile(ZIP, 'sheet.xlsx')?.category).toBe('table');
    for (const name of ['archive.zip', 'book.epub', 'notes.txt', 'noext']) {
      expect(judgeFile(ZIP, name), name).toBe(null);
    }
  });

  it('an OLE compound file is a document or a table by its extension only (AT4c, design 7.1)', () => {
    // An encrypted .docx or .xlsx is a compound file holding the encrypted package: the parser
    // tells it apart from an old binary .doc renamed (encrypted, or damaged); the kernel only
    // takes the two extensions.
    const OLE = bytes(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0);
    expect(judgeFile(OLE, 'Locked.DOCX')).toEqual({
      category: 'document',
      mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    expect(judgeFile(OLE, 'locked.xlsx')).toEqual({
      category: 'table',
      mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    for (const name of ['old.doc', 'old.xls', 'deck.ppt', 'mail.msg', 'noext', 'a.txt']) {
      expect(judgeFile(OLE, name), name).toBe(null);
    }
    // Half a signature is no signature.
    expect(judgeFile(bytes(0xd0, 0xcf, 0x11, 0xe0), 'cut.docx')).toBe(null);
  });

  it('a text with a text extension or none is a text', () => {
    for (const name of ['a.txt', 'a.md', 'a.log', 'a.json', 'a.csv', 'Makefile', 'A.MD']) {
      expect(judgeFile(utf8('hello\n'), name), name).toEqual({
        category: 'text',
        mediaType: TEXT_TYPE,
      });
    }
  });

  it('refuses a text named as something a reader may run or render, and anything that is not text', () => {
    for (const name of ['page.html', 'logo.svg', 'app.js', 'x.doc', 'x.xls']) {
      expect(judgeFile(utf8('<p>hi</p>'), name), name).toBe(null);
    }
    expect(judgeFile(bytes(0x00, 0x61), 'a.txt')).toBe(null);
    expect(judgeFile(bytes(0xd0, 0xcf, 0x11, 0xe0), 'old.doc')).toBe(null);
    expect(judgeFile(bytes(0x7f, 0x45, 0x4c, 0x46), 'binary')).toBe(null);
  });
});
