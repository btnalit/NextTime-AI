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
  attachmentErrorText,
  attachmentStatusText,
  attachmentStatusTone,
  categoriesOfFilename,
  formatFileSize,
  isAttachmentErrorCode,
  isLiveAttachment,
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
      '入口智能体现在用的模型看不了图片。在对话上方的模型选择里换一个标了「能看图」的模型再传；列表里没有的话，请工作区所有者在「模型与配额」里放开一个。',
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
    expect(
      attachmentErrorText('unsupported_type', { category: 'image', reason: 'turned_off' }, zh),
    ).toBe(
      '平台管理员还没打开对话里的图片。现在能带的是文本文件（.txt、.md、.log、.json、.csv）。',
    );
    expect(
      attachmentErrorText(
        'unsupported_type',
        { category: 'image', reason: 'not_supported_yet' },
        zh,
      ),
    ).toMatch(/^这种文件暂不支持。/);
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
