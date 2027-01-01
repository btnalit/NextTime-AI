import {
  ATTACHMENT_CATEGORY_VALUES,
  ATTACHMENT_ERROR_CODE_VALUES,
  ATTACHMENT_LIMITS_DEFAULT,
  type AttachmentCategory,
  type AttachmentErrorWire,
  type AttachmentLimitsWire,
  type AttachmentUnavailableReason,
  type AttachmentWire,
  AttachmentWireSchema,
} from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import {
  acceptedExtensions,
  attachmentContentPath,
  attachmentContentsText,
  attachmentErrorText,
  attachmentRefusalText,
  attachmentStatusText,
  attachmentStatusTone,
  categoriesOfFilename,
  formatFileSize,
  isAttachmentErrorCode,
  isLiveAttachment,
  locatorStartText,
  locatorText,
  messageTooLargeText,
  preflightFile,
  refusalLocationText,
  uploadsUnavailableReason,
  usedAttachmentText,
} from './attachments.js';
import type { Translate } from './i18n.js';

const zh: Translate = (a) => a;
const en: Translate = (_a, b) => b;
const MIB = 1024 * 1024;
const AT = '2026-12-05T10:00:00.000Z';
const SUMMARY = {
  chars: 12,
  lines: 1,
  pages: null,
  sheets: null,
  rows: null,
  width: null,
  height: null,
  ocr: false,
};

/** The limits with each category's availability as given (the rest unavailable as `others`). */
function limits(
  available: readonly AttachmentCategory[],
  others: AttachmentUnavailableReason = 'not_supported_yet',
): AttachmentLimitsWire {
  return {
    limits: ATTACHMENT_LIMITS_DEFAULT,
    retentionDaysAfterArchive: 30,
    categories: ATTACHMENT_CATEGORY_VALUES.map((category) =>
      available.includes(category)
        ? { category, available: true, unavailableReason: null }
        : { category, available: false, unavailableReason: others },
    ),
    storage: { usedBytes: 0, limitBytes: 2 * 1024 ** 3 },
  };
}

/** `base` with `categories` unavailable for `reason`. */
function withReason(
  base: AttachmentLimitsWire,
  categories: readonly AttachmentCategory[],
  reason: AttachmentUnavailableReason,
): AttachmentLimitsWire {
  return {
    ...base,
    categories: base.categories.map((entry) =>
      categories.includes(entry.category)
        ? { category: entry.category, available: false, unavailableReason: reason }
        : entry,
    ),
  };
}

function attachment(overrides: Partial<AttachmentWire> = {}): AttachmentWire {
  return AttachmentWireSchema.parse({
    id: 'att-1',
    chatId: 'chat-1',
    messageId: null,
    uploadedBy: 'principal-1',
    filename: 'notes.txt',
    category: 'text',
    mediaType: 'text/plain; charset=utf-8',
    sizeBytes: 12,
    status: 'processing',
    stage: 'screening',
    summary: null,
    error: null,
    createdAt: AT,
    removedAt: null,
    removedBy: null,
    ...overrides,
  });
}

describe('lib/attachments — where a file goes and what may be picked (C-005)', () => {
  it('the download path encodes the id as one segment', () => {
    expect(attachmentContentPath('att-1')).toBe('/api/attachments/att-1/content');
    expect(attachmentContentPath('a/b?c')).toBe('/api/attachments/a%2Fb%3Fc/content');
  });

  it("a name's extension picks its categories, case aside; no extension, or only a leading dot, picks none", () => {
    expect(categoriesOfFilename('notes.TXT')).toEqual(['text']);
    expect(categoriesOfFilename('sheet.csv')).toEqual(['text']);
    expect(categoriesOfFilename('book.XLSX')).toEqual(['table']);
    expect(categoriesOfFilename('photo.jpeg')).toEqual(['image']);
    expect(categoriesOfFilename('archive.tar.gz')).toEqual([]);
    expect(categoriesOfFilename('README')).toEqual([]);
    expect(categoriesOfFilename('.md')).toEqual([]);
  });

  it('the picker accepts the extensions of the categories available now, each once', () => {
    expect(acceptedExtensions(limits(['text']))).toBe('.txt,.md,.log,.json,.csv');
    expect(acceptedExtensions(limits(['text', 'table']))).toBe('.txt,.md,.log,.json,.csv,.xlsx');
    expect(acceptedExtensions(limits([], 'turned_off'))).toBe('');
  });

  it('nothing can be uploaded: the platform switch is named first, else the categories’ own reason', () => {
    expect(uploadsUnavailableReason(limits(['text']))).toBeNull();
    expect(uploadsUnavailableReason(limits([], 'turned_off'))).toBe('turned_off');
    expect(uploadsUnavailableReason(limits([], 'not_supported_yet'))).toBe('not_supported_yet');
    const mixed = limits([], 'not_supported_yet');
    const withSwitch: AttachmentLimitsWire = {
      ...mixed,
      categories: mixed.categories.map((entry, index) =>
        index === mixed.categories.length - 1
          ? { ...entry, unavailableReason: 'turned_off' as const }
          : entry,
      ),
    };
    expect(uploadsUnavailableReason(withSwitch)).toBe('turned_off');
  });
});

describe('lib/attachments — the page’s own check before a byte leaves', () => {
  it('a kind no available category takes is refused with the kernel’s sentence', () => {
    const refusal = preflightFile({ name: 'setup.exe', size: 10 }, limits(['text']), zh);
    expect(refusal?.code).toBe('unsupported_type');
    expect(refusal?.text).toMatch(/^这种文件暂不支持。现在能带的是文本文件/);
    expect(preflightFile({ name: 'setup.exe', size: 10 }, limits(['text']), en)?.text).toMatch(
      /^This kind of file is not supported yet\./,
    );
    // A category not supported yet reads the same.
    expect(preflightFile({ name: 'report.pdf', size: 10 }, limits(['text']), zh)?.code).toBe(
      'unsupported_type',
    );
  });

  it('a category unavailable for another reason says that reason', () => {
    expect(preflightFile({ name: 'notes.txt', size: 10 }, limits([], 'turned_off'), zh)?.text).toBe(
      '平台管理员还没打开对话附件。',
    );
    expect(
      preflightFile({ name: 'photo.png', size: 10 }, limits(['text'], 'model_no_vision'), zh)?.text,
    ).toBe(
      '入口智能体现在用的模型看不了图片。在对话上方的模型选择里换一个标了「能看图」的模型再传；列表里没有的话，需要工作区所有者在「模型与配额」里放开一个。',
    );
  });

  // Review of #1736 (UX P2): with attachments on and the image switch off, a picked image is
  // refused for images, not for every attachment, and the sentence says what can go instead. The
  // platform's own switch keeps the old sentence, for an image too.
  it('the image switch alone off says images are off and what can be sent; the platform switch off says attachments are', () => {
    const imagesOff: AttachmentLimitsWire = {
      ...limits(['text']),
      categories: limits(['text']).categories.map((entry) =>
        entry.category === 'image'
          ? { category: 'image', available: false, unavailableReason: 'turned_off' }
          : entry,
      ),
    };
    expect(preflightFile({ name: 'photo.png', size: 10 }, imagesOff, zh)?.text).toBe(
      '平台管理员还没打开对话里的图片。现在能带的是文本文件（.txt、.md、.log、.json、.csv）。',
    );
    expect(preflightFile({ name: 'photo.webp', size: 10 }, imagesOff, en)?.text).toBe(
      'A platform administrator has not turned on images in chats yet. For now a message can carry text files (.txt, .md, .log, .json, .csv).',
    );
    // The text file picked with it still goes.
    expect(preflightFile({ name: 'notes.txt', size: 10 }, imagesOff, zh)).toBeNull();
    // Attachments off: every category `turned_off`, an image too.
    expect(preflightFile({ name: 'photo.png', size: 10 }, limits([], 'turned_off'), zh)?.text).toBe(
      '平台管理员还没打开对话附件。',
    );
  });

  it('a file over its category’s limit is refused, the limit named; at the limit it goes', () => {
    const text = limits(['text']);
    expect(
      preflightFile({ name: 'big.log', size: ATTACHMENT_LIMITS_DEFAULT.maxFileBytes }, text, zh),
    ).toBeNull();
    const over = preflightFile(
      { name: 'big.log', size: ATTACHMENT_LIMITS_DEFAULT.maxFileBytes + 1 },
      text,
      zh,
    );
    expect(over?.code).toBe('too_large');
    expect(over?.text).toContain('（20 MB）');
    // An image is held to the image limit.
    const images = limits(['image']);
    expect(preflightFile({ name: 'p.png', size: 5 * MIB }, images, zh)).toBeNull();
    expect(preflightFile({ name: 'p.png', size: 5 * MIB + 1 }, images, en)?.text).toContain(
      '(5.0 MB)',
    );
  });

  it('a file that is not an image is held to the file limit, not the image one', () => {
    const textOnly = limits(['text']);
    expect(preflightFile({ name: 'rows.csv', size: 6 * MIB }, textOnly, zh)).toBeNull();
    // A document, a table and a PDF are held to the file limit too (AT4d).
    const parsed = limits(['text', 'document', 'table', 'pdf']);
    expect(preflightFile({ name: 'report.pdf', size: 6 * MIB }, parsed, zh)).toBeNull();
    expect(
      preflightFile(
        { name: 'book.xlsx', size: ATTACHMENT_LIMITS_DEFAULT.maxFileBytes + 1 },
        parsed,
        zh,
      )?.code,
    ).toBe('too_large');
  });

  // AT4d (design 7.1): documents, tables and PDFs have a switch of their own, and a platform with
  // no parser does not read them. Each refusal says which, and what a message can carry instead —
  // the categories available now, not a fixed list.
  it('the documents switch alone off says documents are off, and lists what can go now', () => {
    const docsOff = withReason(
      limits(['text', 'image']),
      ['document', 'table', 'pdf'],
      'turned_off',
    );
    expect(preflightFile({ name: 'plan.docx', size: 10 }, docsOff, zh)?.text).toBe(
      '平台管理员还没打开对话里的文档、表格和 PDF。现在能带的是文本文件（.txt、.md、.log、.json、.csv）、图片（.png、.jpg、.jpeg、.webp）。',
    );
    expect(preflightFile({ name: 'scan.pdf', size: 10 }, docsOff, en)?.text).toBe(
      'A platform administrator has not turned on documents, workbooks and PDFs in chats yet. For now a message can carry text files (.txt, .md, .log, .json, .csv) and images (.png, .jpg, .jpeg, .webp).',
    );
    // Attachments off: every category `turned_off`, a document too — the platform's sentence.
    expect(preflightFile({ name: 'plan.docx', size: 10 }, limits([], 'turned_off'), zh)?.text).toBe(
      '平台管理员还没打开对话附件。',
    );
  });

  it('a platform that does not read documents says so, and what can go now', () => {
    const noParser = limits(['text']);
    expect(preflightFile({ name: 'book.xlsx', size: 10 }, noParser, zh)?.text).toBe(
      '这个平台还读不了文档、表格和 PDF。现在能带的是文本文件（.txt、.md、.log、.json、.csv）。',
    );
    // Something no category takes still reads as not supported, with the list.
    expect(preflightFile({ name: 'old.doc', size: 10 }, noParser, zh)?.text).toBe(
      '这种文件暂不支持。现在能带的是文本文件（.txt、.md、.log、.json、.csv）。',
    );
  });

  it('every category available is listed, in the contract’s order, once', () => {
    const all = limits(['pdf', 'text', 'table', 'document']);
    expect(preflightFile({ name: 'setup.exe', size: 10 }, all, zh)?.text).toBe(
      '这种文件暂不支持。现在能带的是文本文件（.txt、.md、.log、.json、.csv）、文档（.docx）、表格（.xlsx）、PDF（.pdf）。',
    );
    expect(preflightFile({ name: 'setup.exe', size: 10 }, all, en)?.text).toBe(
      'This kind of file is not supported yet. For now a message can carry text files (.txt, .md, .log, .json, .csv), documents (.docx), workbooks (.xlsx) and PDFs (.pdf).',
    );
  });
});

describe('lib/attachments — sizes, refusals and parts as people read them', () => {
  it('sizes are 1024-based, one decimal under ten', () => {
    expect(formatFileSize(0)).toBe('0 B');
    expect(formatFileSize(1023)).toBe('1023 B');
    expect(formatFileSize(1024)).toBe('1.0 KB');
    expect(formatFileSize(15 * 1024)).toBe('15 KB');
    expect(formatFileSize(1.5 * MIB)).toBe('1.5 MB');
    expect(formatFileSize(20 * MIB)).toBe('20 MB');
    expect(formatFileSize(2 * 1024 * MIB)).toBe('2.0 GB');
  });

  it('every contract code has a sentence in both languages, and only those codes are taken', () => {
    for (const code of ATTACHMENT_ERROR_CODE_VALUES) {
      expect(isAttachmentErrorCode(code)).toBe(true);
      expect(attachmentErrorText(code, undefined, zh).length, code).toBeGreaterThan(0);
      expect(attachmentErrorText(code, undefined, en).length, code).toBeGreaterThan(0);
      expect(attachmentErrorText(code, undefined, zh), code).not.toBe(
        attachmentErrorText(code, undefined, en),
      );
    }
    expect(isAttachmentErrorCode('credentials_in_text')).toBe(false);
    expect(isAttachmentErrorCode('')).toBe(false);
  });

  it('a refusal names the numbers the kernel sent, and leaves out what it did not', () => {
    expect(attachmentErrorText('too_large', { limitBytes: 20 * MIB }, zh)).toContain('20 MB');
    expect(attachmentErrorText('too_large', { limitBytes: 'x' }, zh)).toBe(
      '文件太大了。可以拆开，或只传相关的部分。',
    );
    expect(attachmentErrorText('too_many_files', { maxImagesPerMessage: 4 }, zh)).toBe(
      '一条消息最多带 4 张图片。',
    );
    expect(attachmentErrorText('too_many_files', { maxFilesPerMessage: 5 }, en)).toBe(
      'A message carries at most 5 files.',
    );
    expect(attachmentErrorText('too_many_files', { maxFilesPerMessage: Number.NaN }, zh)).toBe(
      '这条消息带的文件太多了。',
    );
    expect(attachmentErrorText('unsupported_type', { reason: 'turned_off' }, zh)).toBe(
      '平台管理员还没打开对话附件。',
    );
    // Review of #1736 (UX P2): the kernel names the category when the image switch alone is off.
    // What can go instead is listed from the categories the caller passes (the page's limits);
    // without them, nothing is listed rather than a guess (AT4d).
    expect(
      attachmentErrorText('unsupported_type', { category: 'image', reason: 'turned_off' }, zh, [
        'text',
      ]),
    ).toBe(
      '平台管理员还没打开对话里的图片。现在能带的是文本文件（.txt、.md、.log、.json、.csv）。',
    );
    expect(
      attachmentErrorText('unsupported_type', { category: 'image', reason: 'turned_off' }, zh),
    ).toBe('平台管理员还没打开对话里的图片。');
    expect(
      attachmentErrorText(
        'unsupported_type',
        { category: 'image', reason: 'not_supported_yet' },
        zh,
      ),
    ).toBe('这种文件暂不支持。');
    // AT4c (design 7.1): a document, table or PDF refused for its own switch, or for no parser.
    for (const category of ['document', 'table', 'pdf']) {
      expect(
        attachmentErrorText('unsupported_type', { category, reason: 'turned_off' }, zh, [
          'text',
          'image',
        ]),
        category,
      ).toBe(
        '平台管理员还没打开对话里的文档、表格和 PDF。现在能带的是文本文件（.txt、.md、.log、.json、.csv）、图片（.png、.jpg、.jpeg、.webp）。',
      );
      expect(
        attachmentErrorText('unsupported_type', { category, reason: 'not_supported_yet' }, en),
        category,
      ).toBe('This platform does not read documents, workbooks and PDFs yet.');
    }
  });

  // Review of #1733 (kernel P3): a message's `too_large` is its files together, not one file.
  it('a message over its limit together says so — the limit when known — and not one file’s limit', () => {
    expect(messageTooLargeText(40 * MIB, zh)).toBe(
      '这条消息带的文件合计太大（上限 40 MB）。去掉一些再发。',
    );
    expect(messageTooLargeText(undefined, en)).toBe(
      'The files of this message are too large together. Leave some out, then send.',
    );
    expect(messageTooLargeText(40 * MIB, zh)).not.toContain('单个文件');
  });

  // UX review of #1776: a read is capped by characters, so it may stop short of the `next` it was
  // offered; reading on names only where it begins.
  it('where a part begins: its first line, page or row', () => {
    expect(locatorStartText({ kind: 'lines', from: 589, to: 1599 }, zh)).toBe('第 589 行');
    expect(locatorStartText({ kind: 'lines', from: 589, to: 1599 }, en)).toBe('line 589');
    expect(locatorStartText({ kind: 'pages', from: 3, to: 9 }, en)).toBe('page 3');
    expect(locatorStartText({ kind: 'rows', sheet: '预算', from: 41, to: 80 }, zh)).toBe(
      '工作表「预算」第 41 行',
    );
    expect(locatorStartText({ kind: 'rows', sheet: '#2', from: 41, to: 80 }, zh)).toBe(
      '第 2 个工作表第 41 行',
    );
    expect(locatorStartText({ kind: 'whole' }, zh)).toBe('开头');
  });

  it('parts of a file: a line or a span, a page, a sheet’s rows', () => {
    expect(locatorText({ kind: 'whole' }, zh)).toBe('全文');
    expect(locatorText({ kind: 'lines', from: 3, to: 3 }, zh)).toBe('第 3 行');
    expect(locatorText({ kind: 'lines', from: 3, to: 9 }, en)).toBe('lines 3–9');
    expect(locatorText({ kind: 'pages', from: 2, to: 2 }, en)).toBe('page 2');
    expect(locatorText({ kind: 'rows', sheet: '预算', from: 1, to: 40 }, zh)).toBe(
      '工作表「预算」第 1–40 行',
    );
    expect(locatorText({ kind: 'rows', sheet: 'Q1', from: 7, to: 7 }, en)).toBe(
      'sheet “Q1”, row 7',
    );
    // A worksheet named by its place (`#<n>`: a refusal's location, or a name not shown) reads as
    // its place, never as a name in quotes (AT4c, design 7.4).
    expect(locatorText({ kind: 'rows', sheet: '#2', from: 3, to: 3 }, zh)).toBe(
      '第 2 个工作表第 3 行',
    );
    expect(locatorText({ kind: 'rows', sheet: '#12', from: 1, to: 40 }, en)).toBe(
      'sheet no. 12, rows 1–40',
    );
  });

  it('a read file is its name, with the parts when not the whole', () => {
    expect(
      usedAttachmentText(
        { attachmentId: 'att-1', filename: 'notes.txt', locators: [{ kind: 'whole' }] },
        zh,
      ),
    ).toBe('notes.txt');
    expect(
      usedAttachmentText(
        {
          attachmentId: 'att-1',
          filename: 'app.log',
          locators: [
            { kind: 'lines', from: 1, to: 20 },
            { kind: 'whole' },
            { kind: 'lines', from: 90, to: 90 },
          ],
        },
        zh,
      ),
    ).toBe('app.log（第 1–20 行、第 90 行）');
  });

  // AT4c (design §9, D-P8): a file that could not be read says why, and what to do next; one
  // kept before reasons were has the old sentence.
  it('a file that could not be read says why and what to do next', () => {
    const failed = (reason: AttachmentErrorWire['reason']): AttachmentErrorWire => ({
      code: 'parse_failed',
      location: null,
      reason,
    });
    const texts = new Set<string>();
    for (const reason of ['damaged', 'over_limit', 'timed_out', 'unavailable'] as const) {
      const zhText = attachmentRefusalText(failed(reason), zh);
      const enText = attachmentRefusalText(failed(reason), en);
      expect(zhText, reason).not.toBe(enText);
      texts.add(zhText);
    }
    expect(texts.size).toBe(4);
    expect(attachmentRefusalText(failed('damaged'), zh)).toBe(
      '文件损坏了，或者不是扩展名说的那种文件（比如改了扩展名的 .doc、带宏的工作簿）。用做它的程序另存一份再传。',
    );
    expect(attachmentRefusalText(failed('over_limit'), en)).toBe(
      'The file holds more than the platform reads (pages, worksheets or text). Split it and upload the parts.',
    );
    expect(attachmentRefusalText(failed('timed_out'), zh)).toBe(
      '读这个文件用的时间太长了。过一会儿再传一次，或者拆小一些。',
    );
    expect(attachmentRefusalText(failed('unavailable'), zh)).toBe(
      '平台很长时间都没能读这个文件（读文件的服务不在）。过一会儿再传一次。',
    );
    expect(attachmentRefusalText(failed(null), zh)).toBe(
      attachmentErrorText('parse_failed', undefined, zh),
    );
    // A refusal with a place says it after the sentence; a worksheet by its place.
    expect(
      attachmentRefusalText(
        {
          code: 'credential_suspected',
          location: { kind: 'rows', sheet: '#3', from: 5, to: 5 },
          reason: null,
        },
        zh,
      ),
    ).toBe(
      '这个文件里像是有密钥或密码，已经拦下，智能体读不到它。去掉后再传一次。（第 3 个工作表第 5 行）',
    );
    expect(attachmentRefusalText({ code: 'encrypted', location: null, reason: null }, zh)).toBe(
      '文件有密码保护，打不开。请去掉密码后再传。',
    );
  });

  // AT4d: what reading a document, a table or a PDF found, beside its size.
  it('what a read document, table or PDF holds, in a few words', () => {
    const read = (
      category: AttachmentWire['category'],
      summary: Partial<AttachmentWire['summary'] & object>,
    ) =>
      attachment({
        category,
        status: 'ready',
        stage: null,
        summary: { ...SUMMARY, ...summary },
      });
    expect(attachmentContentsText(read('pdf', { pages: 12, chars: 3000 }), zh)).toBe('12 页');
    expect(attachmentContentsText(read('pdf', { pages: 1, chars: 30 }), en)).toBe('1 page');
    expect(attachmentContentsText(read('pdf', { pages: 3, chars: 0 }), zh)).toBe(
      '3 页，没有能读的文字（扫描件还不读）',
    );
    expect(attachmentContentsText(read('pdf', { pages: 3, chars: 0 }), en)).toBe(
      '3 pages, no text to read (scans are not read yet)',
    );
    expect(attachmentContentsText(read('table', { sheets: 3, rows: 240 }), zh)).toBe(
      '3 个工作表，共 240 行',
    );
    expect(attachmentContentsText(read('table', { sheets: 1, rows: 1 }), en)).toBe(
      '1 worksheet, 1 row',
    );
    expect(attachmentContentsText(read('document', { lines: 120, chars: 900 }), zh)).toBe('120 行');
    expect(attachmentContentsText(read('document', { lines: 2, chars: 9 }), en)).toBe('2 lines');
    // Text and images say nothing here (an image has its size in pixels); nor does a file not read.
    expect(attachmentContentsText(read('text', { lines: 9 }), zh)).toBeNull();
    expect(attachmentContentsText(attachment({ category: 'pdf' }), zh)).toBeNull();
  });

  it('a refusal’s place is said only when it has one', () => {
    const error: AttachmentErrorWire = {
      code: 'credential_suspected',
      location: null,
      reason: null,
    };
    expect(refusalLocationText(error, zh)).toBeNull();
    expect(refusalLocationText({ ...error, location: { kind: 'lines', from: 4, to: 4 } }, zh)).toBe(
      '第 4 行',
    );
  });
});

describe('lib/attachments — a file’s state on a chip', () => {
  it('each state reads as a word or two, with its tone', () => {
    const read = { stage: null, summary: SUMMARY };
    const cases: [Partial<AttachmentWire>, string, string, boolean][] = [
      [{}, '检查中', 'neutral', true],
      [{ stage: 'parsing' }, '读取中', 'neutral', true],
      [{ status: 'ready', ...read }, '可以发送', 'ok', true],
      [{ status: 'ready', ...read, messageId: 'msg-1' }, '已发送', 'ok', true],
      [
        {
          status: 'rejected',
          stage: null,
          error: {
            code: 'credential_suspected',
            location: { kind: 'lines', from: 2, to: 2 },
            reason: null,
          },
        },
        '被拒',
        'danger',
        false,
      ],
      [
        {
          status: 'failed',
          stage: null,
          error: { code: 'parse_failed', location: null, reason: null },
        },
        '打不开',
        'danger',
        false,
      ],
      [
        { status: 'removed', ...read, removedAt: AT, removedBy: 'principal-1' },
        '已移除',
        'warn',
        false,
      ],
      [{ status: 'expired', ...read, messageId: 'msg-1', removedAt: AT }, '已过期', 'warn', false],
    ];
    for (const [overrides, text, tone, live] of cases) {
      const file = attachment(overrides);
      expect(attachmentStatusText(file, zh), text).toBe(text);
      expect(attachmentStatusTone(file), text).toBe(tone);
      expect(isLiveAttachment(file), text).toBe(live);
    }
  });
});
