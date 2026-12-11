import { describe, expect, it } from 'vitest';
import { ATTACHMENT_PARSE_FAILURE_VALUES } from './attachment-parser.js';
import {
  ATTACHMENT_CATEGORY_EXTENSIONS,
  ATTACHMENT_ERROR_CODE_VALUES,
  ATTACHMENT_FAILURE_REASON_VALUES,
  ATTACHMENT_FILES_PER_MESSAGE_CEILING,
  ATTACHMENT_LIMITS_DEFAULT,
  ATTACHMENT_REFUSAL_VALUES,
  ATTACHMENT_SEND_ERROR_STATUS,
  ATTACHMENT_UPLOAD_ERROR_STATUS,
  type AttachmentLimits,
  AttachmentLimitsSchema,
  AttachmentLocatorSchema,
  attachmentSheetOrdinalRef,
  readAttachmentSheetRef,
} from './attachment.js';
import { getCapability } from './capabilities.js';
import { ATTACHMENT_CATEGORY_VALUES, ATTACHMENT_STATUS_VALUES } from './enums.js';
import { ATTACHMENT_EDGES } from './transitions.js';
import {
  type AttachmentLimitsWire,
  AttachmentLimitsWireSchema,
  type AttachmentWire,
  AttachmentWireSchema,
} from './wire/attachment.js';
import {
  type PlatformStatusAttachmentProcessingWire,
  PlatformStatusWireSchema,
} from './wire/platform.js';

/**
 * attachment (C-005, AT0 contract): the limits, the locator, the error codes and the attachment's
 * shape hold the rules the design sets (docs/console-backend-followup-design-2026-12-03.md §4.4,
 * §4.10, §4.12) — at the schema, so a kernel result that breaks one fails its own tests
 * (`KERNEL_VALIDATE_RESULTS`) and a client never has to guess.
 */

const ready: AttachmentWire = {
  id: 'a1',
  chatId: 'c1',
  messageId: 'm1',
  uploadedBy: 'p1',
  filename: 'notes.md',
  category: 'text',
  mediaType: 'text/markdown',
  sizeBytes: 1200,
  status: 'ready',
  stage: null,
  summary: {
    chars: 1180,
    lines: 40,
    pages: null,
    sheets: null,
    rows: null,
    width: null,
    height: null,
    ocr: false,
  },
  error: null,
  createdAt: '2026-12-05T00:00:00.000Z',
  removedAt: null,
  removedBy: null,
};

/** One attachment in each status, as the kernel would answer it. */
const byStatus: Record<(typeof ATTACHMENT_STATUS_VALUES)[number], AttachmentWire> = {
  processing: {
    ...ready,
    messageId: null,
    status: 'processing',
    stage: 'screening',
    summary: null,
  },
  ready,
  rejected: {
    ...ready,
    messageId: null,
    status: 'rejected',
    summary: null,
    error: {
      code: 'credential_suspected',
      location: { kind: 'lines', from: 3, to: 3 },
      reason: null,
    },
  },
  failed: {
    ...ready,
    messageId: null,
    status: 'failed',
    summary: null,
    error: { code: 'parse_failed', location: null, reason: null },
  },
  removed: {
    ...ready,
    status: 'removed',
    removedAt: '2026-12-06T00:00:00.000Z',
    removedBy: 'p1',
  },
  expired: { ...ready, status: 'expired', removedAt: '2026-12-06T00:00:00.000Z' },
};

function refuses(value: unknown, path: string) {
  const result = AttachmentWireSchema.safeParse(value);
  expect(result.success, path).toBe(false);
  expect(result.error?.issues.map((issue) => issue.path.join('.'))).toContain(path);
}

describe('AttachmentWire (C-005, AT0)', () => {
  it('accepts an attachment in every status, as the kernel answers it', () => {
    for (const status of ATTACHMENT_STATUS_VALUES) {
      expect(AttachmentWireSchema.parse(byStatus[status]), status).toEqual(byStatus[status]);
    }
  });

  it('has a stage exactly while it is processing', () => {
    refuses({ ...byStatus.processing, stage: null }, 'stage');
    refuses({ ...ready, stage: 'parsing' }, 'stage');
  });

  it('names why exactly when it was refused or failed — parse_failed exactly when failed', () => {
    refuses({ ...byStatus.rejected, error: null }, 'error');
    refuses({ ...ready, error: { code: 'encrypted', location: null, reason: null } }, 'error');
    refuses(
      { ...byStatus.failed, error: { code: 'encrypted', location: null, reason: null } },
      'error',
    );
    refuses(
      { ...byStatus.rejected, error: { code: 'parse_failed', location: null, reason: null } },
      'error',
    );
  });

  it('says where only a suspected credential is: never for content held back for evaluation', () => {
    refuses(
      {
        ...byStatus.rejected,
        error: {
          code: 'evaluation_content_withheld',
          location: { kind: 'lines', from: 3, to: 3 },
          reason: null,
        },
      },
      'error',
    );
    expect(
      AttachmentWireSchema.safeParse({
        ...byStatus.rejected,
        error: { code: 'evaluation_content_withheld', location: null, reason: null },
      }).success,
    ).toBe(true);
  });

  it('says why a file could not be read only when it could not be read (AT4a)', () => {
    // Every reason a failed one may carry, or none (AT2 and AT3 failures from before the reason).
    for (const reason of [...ATTACHMENT_FAILURE_REASON_VALUES, null]) {
      const failed = {
        ...byStatus.failed,
        error: { code: 'parse_failed', location: null, reason },
      };
      expect(AttachmentWireSchema.safeParse(failed).success, String(reason)).toBe(true);
    }
    expect([...ATTACHMENT_FAILURE_REASON_VALUES].sort()).toEqual([
      'damaged',
      'over_limit',
      'timed_out',
      'unavailable',
    ]);
    // The parser's reasons are among them; `unavailable` is the kernel's alone (it never got an
    // answer).
    for (const reason of ATTACHMENT_PARSE_FAILURE_VALUES) {
      expect(ATTACHMENT_FAILURE_REASON_VALUES).toContain(reason);
    }
    expect(ATTACHMENT_PARSE_FAILURE_VALUES).not.toContain('unavailable');
    // A refusal is no failure to read: it has none.
    for (const code of ['credential_suspected', 'evaluation_content_withheld', 'encrypted']) {
      refuses(
        {
          ...byStatus.rejected,
          error: { ...byStatus.rejected.error, code, location: null, reason: 'damaged' },
        },
        'error',
      );
    }
    refuses(
      { ...byStatus.failed, error: { code: 'parse_failed', location: null, reason: 'slow' } },
      'error.reason',
    );
    // Always said, even when there is none.
    refuses(
      { ...byStatus.failed, error: { code: 'parse_failed', location: null } },
      'error.reason',
    );
  });

  it('says what reading found once ready, and only once it was read', () => {
    refuses({ ...ready, summary: null }, 'summary');
    refuses({ ...byStatus.processing, summary: ready.summary }, 'summary');
    refuses({ ...byStatus.rejected, summary: ready.summary }, 'summary');
  });

  it('is carried by a message only once it was ready', () => {
    refuses({ ...byStatus.processing, messageId: 'm1' }, 'messageId');
    refuses({ ...byStatus.failed, messageId: 'm1' }, 'messageId');
  });

  it('has a removal time exactly when removed or expired, and a remover only when removed', () => {
    refuses({ ...byStatus.removed, removedAt: null }, 'removedAt');
    refuses({ ...ready, removedAt: '2026-12-06T00:00:00.000Z' }, 'removedAt');
    refuses({ ...byStatus.expired, removedBy: 'p2' }, 'removedBy');
  });

  it('carries no content and no digest of it', () => {
    expect(Object.keys(AttachmentWireSchema.shape)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/content|digest|hash|sha/i)]),
    );
    expect(AttachmentWireSchema.safeParse({ ...ready, contentDigest: 'sha256:00' }).success).toBe(
      false,
    );
  });
});

describe('AttachmentLocator', () => {
  it('reads a range that ends where it starts, and refuses one that ends before', () => {
    expect(AttachmentLocatorSchema.safeParse({ kind: 'lines', from: 4, to: 4 }).success).toBe(true);
    expect(AttachmentLocatorSchema.safeParse({ kind: 'pages', from: 4, to: 3 }).success).toBe(
      false,
    );
    expect(
      AttachmentLocatorSchema.safeParse({ kind: 'rows', sheet: 'Q4', from: 0, to: 3 }).success,
    ).toBe(false);
  });

  it('names a worksheet for rows, and nothing else for the whole', () => {
    expect(AttachmentLocatorSchema.safeParse({ kind: 'rows', from: 1, to: 40 }).success).toBe(
      false,
    );
    expect(AttachmentLocatorSchema.safeParse({ kind: 'whole', from: 1 }).success).toBe(false);
  });
});

describe('attachment limits', () => {
  it('the defaults are limits the schema accepts', () => {
    expect(AttachmentLimitsSchema.parse(ATTACHMENT_LIMITS_DEFAULT)).toEqual(
      ATTACHMENT_LIMITS_DEFAULT,
    );
  });

  it('holds an image to a file, a message to at least one file, its images among its files', () => {
    const issues = (patch: Partial<AttachmentLimits>) =>
      AttachmentLimitsSchema.safeParse({
        ...ATTACHMENT_LIMITS_DEFAULT,
        ...patch,
      }).error?.issues.map((issue) => issue.path.join('.'));
    expect(issues({ maxImageBytes: ATTACHMENT_LIMITS_DEFAULT.maxFileBytes + 1 })).toEqual([
      'maxImageBytes',
    ]);
    expect(issues({ maxBytesPerMessage: ATTACHMENT_LIMITS_DEFAULT.maxFileBytes - 1 })).toEqual([
      'maxBytesPerMessage',
    ]);
    expect(
      issues({ maxImagesPerMessage: ATTACHMENT_LIMITS_DEFAULT.maxFilesPerMessage + 1 }),
    ).toEqual(['maxImagesPerMessage']);
  });

  it('update_platform_settings takes them whole, not field by field', () => {
    const params = getCapability('update_platform_settings')?.paramsSchema;
    expect(params?.safeParse({ attachmentLimits: ATTACHMENT_LIMITS_DEFAULT }).success).toBe(true);
    expect(params?.safeParse({ attachmentLimits: { maxFileBytes: 1024 } }).success).toBe(false);
    expect(params?.safeParse({ attachmentRetentionDaysAfterArchive: 0 }).success).toBe(false);
    expect(params?.safeParse({ attachmentsEnabled: true }).success).toBe(true);
    expect(params?.safeParse({ attachmentsEnabled: 'yes' }).success).toBe(false);
    // Images have a switch of their own (AT3), and documents, tables and PDFs one more (AT4a).
    expect(params?.safeParse({ attachmentImagesEnabled: true }).success).toBe(true);
    expect(params?.safeParse({ attachmentImagesEnabled: 1 }).success).toBe(false);
    expect(params?.safeParse({ attachmentDocumentsEnabled: true }).success).toBe(true);
    expect(params?.safeParse({ attachmentDocumentsEnabled: 'on' }).success).toBe(false);
  });

  it('get_attachment_limits lists every category, with a reason exactly when one is not taken', () => {
    const limits: AttachmentLimitsWire = {
      limits: { ...ATTACHMENT_LIMITS_DEFAULT },
      retentionDaysAfterArchive: 30,
      categories: ATTACHMENT_CATEGORY_VALUES.map((category) =>
        category === 'text'
          ? { category, available: true, unavailableReason: null }
          : { category, available: false, unavailableReason: 'not_supported_yet' as const },
      ),
      storage: { usedBytes: 0, limitBytes: 2 * 1024 ** 3 },
    };
    expect(AttachmentLimitsWireSchema.safeParse(limits).success).toBe(true);
    expect(
      AttachmentLimitsWireSchema.safeParse({ ...limits, categories: limits.categories.slice(1) })
        .success,
    ).toBe(false);
    expect(
      AttachmentLimitsWireSchema.safeParse({
        ...limits,
        categories: limits.categories.map((row) => ({ ...row, unavailableReason: null })),
      }).success,
    ).toBe(false);
  });

  it('a client knows each category’s extensions, lower case', () => {
    for (const category of ATTACHMENT_CATEGORY_VALUES) {
      expect(ATTACHMENT_CATEGORY_EXTENSIONS[category].length, category).toBeGreaterThan(0);
      for (const extension of ATTACHMENT_CATEGORY_EXTENSIONS[category]) {
        expect(extension).toMatch(/^\.[a-z0-9]+$/);
      }
    }
  });

  it('offers each extension under one category: a .csv is text, also once tables are read (AT4, D-P4)', () => {
    const all = ATTACHMENT_CATEGORY_VALUES.flatMap((category) => [
      ...ATTACHMENT_CATEGORY_EXTENSIONS[category],
    ]);
    expect(new Set(all).size).toBe(all.length);
    expect(ATTACHMENT_CATEGORY_EXTENSIONS.text).toContain('.csv');
    expect(ATTACHMENT_CATEGORY_EXTENSIONS.table).toEqual(['.xlsx']);
  });
});

describe('a worksheet in rows.sheet (AT4, design 7.4)', () => {
  it('# and a number is always the worksheet in that place, whatever the names are', () => {
    expect(attachmentSheetOrdinalRef(1)).toBe('#1');
    expect(attachmentSheetOrdinalRef(200)).toBe('#200');
    expect(readAttachmentSheetRef('#1')).toEqual({ kind: 'ordinal', ordinal: 1 });
    expect(readAttachmentSheetRef('#200')).toEqual({ kind: 'ordinal', ordinal: 200 });
    // Written another way it still names a place, and no worksheet is in it: a worksheet named
    // "#03" or "#0" is found by its own place, never by that name.
    for (const odd of ['#0', '#03', '#00', `#${'9'.repeat(20)}`]) {
      expect(readAttachmentSheetRef(odd), odd).toEqual({ kind: 'ordinal', ordinal: null });
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => attachmentSheetOrdinalRef(bad), String(bad)).toThrow(RangeError);
    }
  });

  it('anything else is a worksheet’s name, matched exactly', () => {
    for (const name of ['Q4', '#', '# 3', '#3a', ' #3', 'Sheet #3', '＃3']) {
      expect(readAttachmentSheetRef(name), name).toEqual({ kind: 'name', name });
    }
  });

  it('an ordinal written for a place is a locator the schema accepts', () => {
    expect(
      AttachmentLocatorSchema.safeParse({
        kind: 'rows',
        sheet: attachmentSheetOrdinalRef(3),
        from: 1,
        to: 2,
      }).success,
    ).toBe(true);
  });
});

describe('platform_status attachmentProcessing (AT4a, design 7.6)', () => {
  const status = {
    health: [],
    backup: {
      status: 'unknown',
      lastSuccessAt: null,
      stale: null,
      maxAgeHours: 26,
      detail: 'no backup marker',
    },
    llmUsage30d: {
      windowDays: 30,
      totalCostUsd: null,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      callCount: 0,
    },
    recentAudit: [],
    checkedAt: '2026-12-11T00:00:00.000Z',
  } as const;
  const parses = (attachmentProcessing: PlatformStatusAttachmentProcessingWire | null | object) =>
    PlatformStatusWireSchema.safeParse({ ...status, attachmentProcessing }).success;

  it('says how many wait and since when, as the last look found them, or nothing before one', () => {
    expect(parses(null)).toBe(true);
    expect(
      parses({
        processing: 3,
        oldestCreatedAt: '2026-12-10T23:00:00.000Z',
        observedAt: '2026-12-11T00:00:00.000Z',
      }),
    ).toBe(true);
    expect(
      parses({ processing: 0, oldestCreatedAt: null, observedAt: '2026-12-11T00:00:00.000Z' }),
    ).toBe(true);
    // Always present.
    expect(PlatformStatusWireSchema.safeParse(status).success).toBe(false);
  });

  it('has an oldest exactly when one waits', () => {
    expect(
      parses({
        processing: 0,
        oldestCreatedAt: '2026-12-10T23:00:00.000Z',
        observedAt: '2026-12-11T00:00:00.000Z',
      }),
    ).toBe(false);
    expect(
      parses({ processing: 2, oldestCreatedAt: null, observedAt: '2026-12-11T00:00:00.000Z' }),
    ).toBe(false);
    expect(
      parses({
        processing: -1,
        oldestCreatedAt: null,
        observedAt: '2026-12-11T00:00:00.000Z',
      }),
    ).toBe(false);
  });
});

describe('the attachment lifecycle (C-005, AT0 §4.12)', () => {
  it('has exactly its five edges, and nothing leaves a status it ends in', () => {
    expect(
      ATTACHMENT_EDGES.map((edge) => `${edge.from} -${edge.event}-> ${edge.to}`).sort(),
    ).toEqual([
      'processing -fail-> failed',
      'processing -pass-> ready',
      'processing -reject-> rejected',
      'ready -expire-> expired',
      'ready -remove-> removed',
    ]);
    const ends = ['rejected', 'failed', 'removed', 'expired'] as const;
    expect([...ATTACHMENT_STATUS_VALUES].sort()).toEqual(['processing', 'ready', ...ends].sort());
    for (const status of ends) {
      expect(
        ATTACHMENT_EDGES.filter((edge) => edge.from === status),
        status,
      ).toEqual([]);
    }
  });
});

describe('attachment error codes', () => {
  it('names each code once, and every refusal an attachment carries is one of them', () => {
    expect(new Set(ATTACHMENT_ERROR_CODE_VALUES).size).toBe(ATTACHMENT_ERROR_CODE_VALUES.length);
    expect(ATTACHMENT_ERROR_CODE_VALUES).toEqual(
      expect.arrayContaining([...ATTACHMENT_REFUSAL_VALUES]),
    );
  });

  it('every code a call answers has its HTTP status, and a refusal carried by an attachment has none', () => {
    const answered = new Set([
      ...Object.keys(ATTACHMENT_UPLOAD_ERROR_STATUS),
      ...Object.keys(ATTACHMENT_SEND_ERROR_STATUS),
    ]);
    for (const code of ATTACHMENT_ERROR_CODE_VALUES) {
      expect(
        answered.has(code) !== (ATTACHMENT_REFUSAL_VALUES as readonly string[]).includes(code),
        code,
      ).toBe(true);
    }
  });
});

describe('send_chat_message attachmentIds (C-005, AT0)', () => {
  const params = () => getCapability('send_chat_message')?.paramsSchema;

  it('a message with no attachments reads as before', () => {
    expect(params()?.safeParse({ chatId: 'c1', text: 'hello' }).success).toBe(true);
    expect(params()?.safeParse({ chatId: 'c1', text: 'hello', attachmentIds: [] }).success).toBe(
      true,
    );
  });

  it('names each attachment once, and no more than the ceiling of any setting', () => {
    expect(
      params()?.safeParse({ chatId: 'c1', text: 'hello', attachmentIds: ['a1', 'a2', 'a1'] })
        .success,
    ).toBe(false);
    const many = Array.from(
      { length: ATTACHMENT_FILES_PER_MESSAGE_CEILING + 1 },
      (_, index) => `a${index}`,
    );
    expect(params()?.safeParse({ chatId: 'c1', text: 'hello', attachmentIds: many }).success).toBe(
      false,
    );
  });
});
