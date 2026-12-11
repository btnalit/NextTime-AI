import { z } from 'zod';
import type { AttachmentCategory } from './enums.js';

/**
 * attachment (C-005, AT0 contract; docs/console-backend-followup-design-2026-12-03.md §4, §4.10,
 * §4.12): what a person sends with a file they put into their own Chat — the limits the platform
 * holds every upload and every message to, the error codes a refusal names, and the locator that
 * says which part of a file was read. The kernel is the authority on all of it: it judges a file's
 * category from its content (the extension is a hint), counts its size, checks it and reads it; a
 * client filters by extension only so a person is told early (`ATTACHMENT_CATEGORY_EXTENSIONS`).
 *
 * An attachment is context for the Chat it belongs to, not knowledge: uploading or reading one
 * writes no Fact (I-AT8). Its content is its uploader's alone (I-AT1); a workspace owner sees its
 * metadata and may remove it, never read it.
 */

const MIB = 1024 * 1024;

/** A file's name as uploaded, at most this many characters (a common file system's own bound). */
export const ATTACHMENT_FILENAME_MAX_CHARS = 255;

/**
 * The kind of the Source the platform keeps for a file once it is ready (AT2, design 4.14): named
 * by the attachment's id, private to its uploader, observed by the platform alone — each read the
 * entry agent makes of it in a Turn, which is that Turn's `usedAttachments`. One of the platform's
 * own kinds (`PLATFORM_SOURCE_KINDS`, source-kinds.ts): `register_source` refuses it (400) and
 * `submit_observations` refuses such a Source (403), so no caller takes a file's Source name before
 * the platform does, nor observes through it.
 */
export const ATTACHMENT_SOURCE_KIND = 'attachment';

/**
 * The platform's limits on attachments (`PlatformSettingsWire.attachmentLimits`; an administrator
 * changes them with `update_platform_settings`, a client only reads them — `get_attachment_limits`):
 *   - `maxFileBytes`: one file (20 MiB unless configured);
 *   - `maxImageBytes`: one image (5 MiB) — at most `maxFileBytes`;
 *   - `maxFilesPerMessage`: files one message carries (5);
 *   - `maxImagesPerMessage`: images among them (4) — at most `maxFilesPerMessage`;
 *   - `maxBytesPerMessage`: their sizes together (40 MiB) — at least `maxFileBytes`;
 *   - `inlineMaxChars`: a text this long or shorter goes into the prompt whole, after the list of a
 *     message's files; a longer one is read on demand (`read_attachment`, §4.7). 0 inlines none.
 */
export const ATTACHMENT_LIMITS_DEFAULT = {
  maxFileBytes: 20 * MIB,
  maxImageBytes: 5 * MIB,
  maxFilesPerMessage: 5,
  maxImagesPerMessage: 4,
  maxBytesPerMessage: 40 * MIB,
  inlineMaxChars: 8000,
} as const satisfies AttachmentLimits;

/** The most an administrator may set each limit to: content is stored in the database (§4.6), and
 *  the kernel receives a whole file before it answers. */
export const ATTACHMENT_FILE_BYTES_CEILING = 50 * MIB;
export const ATTACHMENT_MESSAGE_BYTES_CEILING = 200 * MIB;
export const ATTACHMENT_FILES_PER_MESSAGE_CEILING = 20;
export const ATTACHMENT_INLINE_MAX_CHARS_CEILING = 32_000;

/**
 * The most pixels an image may have (width × height, read from its header — AT3): one with more is
 * `failed` (`parse_failed`) when it is processed. The kernel never decodes an image, but the agent's
 * runtime does, to fit it to its model before giving it (pi decodes it whole in memory, four bytes a
 * pixel), and a small file can say it is a very large picture. 25 million pixels is a 24-megapixel
 * photograph with room to spare, about 100 MB decoded.
 */
export const ATTACHMENT_IMAGE_MAX_PIXELS = 25_000_000;

/** How long a ready attachment outlives the archiving of its Chat before it expires
 *  (`PlatformSettingsWire.attachmentRetentionDaysAfterArchive`): 30 days unless configured. */
export const ATTACHMENT_RETENTION_DEFAULT_DAYS = 30;
export const ATTACHMENT_RETENTION_MAX_DAYS = 3650;

/** The workspace quota on the bytes its attachments hold (I-AT10): a quota key its owner sets like
 *  the others (`set_quota`, registered by AT1), 2 GiB unless set. An upload past it is refused
 *  (`quota_exceeded`). */
export const ATTACHMENT_STORAGE_QUOTA_KEY = 'attachment.storage_bytes';
export const ATTACHMENT_STORAGE_QUOTA_DEFAULT_BYTES = 2048 * MIB;

/** `read_attachment`: the most text one read returns; a longer part ends early and says where to
 *  continue (`AttachmentReadWire.next`). */
export const ATTACHMENT_READ_MAX_CHARS = 20_000;

/** `list_chat_attachments`: page size when `limit` is absent, and its ceiling. */
export const ATTACHMENT_LIST_DEFAULT_LIMIT = 50;
export const ATTACHMENT_LIST_MAX_LIMIT = 200;

/** A worksheet's name in a locator (a spreadsheet's own bound is 31; room for other formats). */
export const ATTACHMENT_SHEET_NAME_MAX_CHARS = 100;

/** `#` and digits: a worksheet's place in its file, never a name (AT4, design 7.4). */
const SHEET_ORDINAL_REF = /^#[0-9]+$/;
/** The one way the kernel writes a place: no leading zero. */
const SHEET_ORDINAL_CANONICAL = /^#[1-9][0-9]*$/;

/**
 * How a locator's `rows.sheet` names a worksheet (AT4, docs/attachment-parser-design-2026-12-11.md
 * 7.4): `#` and a number always names the worksheet in that place, counted from 1 among the ones
 * read; anything else is a worksheet's name, matched exactly. A worksheet named like a place
 * (`#3`) is found by its place alone. A place written another way (`#0`, `#03`, past the safest
 * integer) names no worksheet: `ordinal` is `null`.
 *
 * The platform writes a worksheet by its place wherever someone other than its uploader may read
 * it — an error's location, the audit, the kernel's logs — because a name is content the uploader
 * wrote (design D-P7).
 */
export type AttachmentSheetRef =
  | { readonly kind: 'ordinal'; readonly ordinal: number | null }
  | { readonly kind: 'name'; readonly name: string };

/** Reads `rows.sheet` (see {@link AttachmentSheetRef}). */
export function readAttachmentSheetRef(sheet: string): AttachmentSheetRef {
  if (!SHEET_ORDINAL_REF.test(sheet)) return { kind: 'name', name: sheet };
  const ordinal = Number(sheet.slice(1));
  return {
    kind: 'ordinal',
    ordinal: SHEET_ORDINAL_CANONICAL.test(sheet) && Number.isSafeInteger(ordinal) ? ordinal : null,
  };
}

/** The worksheet in place `ordinal` (from 1), as `rows.sheet` writes it: `#<ordinal>`. */
export function attachmentSheetOrdinalRef(ordinal: number): string {
  if (!Number.isSafeInteger(ordinal) || ordinal < 1) {
    throw new RangeError('a worksheet place is a whole number from 1');
  }
  return `#${ordinal}`;
}

/**
 * The file name extensions a client offers in its picker for each category, lower case (§4.2;
 * console request C-005). Only a hint: the kernel judges the category from the content and refuses
 * what it does not support (`unsupported_type`) — `.doc`, `.xls`, macro-enabled Office files, SVG,
 * archives, audio, video and executables among them. Each extension is under one category. `.csv`
 * is read as text, also once tables are read (AT4, docs/attachment-parser-design-2026-12-11.md
 * D-P4): reading it as a table would mean guessing its separator and encoding, for no gain as
 * context for a Chat.
 */
export const ATTACHMENT_CATEGORY_EXTENSIONS: Readonly<
  Record<AttachmentCategory, readonly string[]>
> = {
  text: ['.txt', '.md', '.log', '.json', '.csv'],
  image: ['.png', '.jpg', '.jpeg', '.webp'],
  document: ['.docx'],
  table: ['.xlsx'],
  pdf: ['.pdf'],
};

/** One limit's value. */
const bytes = (ceiling: number) => z.number().int().min(1).max(ceiling);

export const AttachmentLimitsSchema = z
  .object({
    maxFileBytes: bytes(ATTACHMENT_FILE_BYTES_CEILING),
    maxImageBytes: bytes(ATTACHMENT_FILE_BYTES_CEILING),
    maxFilesPerMessage: z.number().int().min(1).max(ATTACHMENT_FILES_PER_MESSAGE_CEILING),
    maxImagesPerMessage: z.number().int().min(1).max(ATTACHMENT_FILES_PER_MESSAGE_CEILING),
    maxBytesPerMessage: bytes(ATTACHMENT_MESSAGE_BYTES_CEILING),
    inlineMaxChars: z.number().int().min(0).max(ATTACHMENT_INLINE_MAX_CHARS_CEILING),
  })
  .strict()
  .superRefine(checkAttachmentLimits);
export type AttachmentLimits = {
  readonly maxFileBytes: number;
  readonly maxImageBytes: number;
  readonly maxFilesPerMessage: number;
  readonly maxImagesPerMessage: number;
  readonly maxBytesPerMessage: number;
  readonly inlineMaxChars: number;
};

/** The limits' rules across fields: an image is a file, so its limit is at most a file's; a
 *  message may carry at least one file of the largest size; images are among a message's files. */
export function checkAttachmentLimits(value: AttachmentLimits, ctx: z.RefinementCtx): void {
  if (value.maxImageBytes > value.maxFileBytes) {
    ctx.addIssue({
      code: 'custom',
      path: ['maxImageBytes'],
      message: 'an image limit above the file limit',
    });
  }
  if (value.maxBytesPerMessage < value.maxFileBytes) {
    ctx.addIssue({
      code: 'custom',
      path: ['maxBytesPerMessage'],
      message: 'a message limit below the file limit',
    });
  }
  if (value.maxImagesPerMessage > value.maxFilesPerMessage) {
    ctx.addIssue({
      code: 'custom',
      path: ['maxImagesPerMessage'],
      message: 'more images than files per message',
    });
  }
}

/** A range of positions, both ends counted from 1 and included. */
const range = {
  from: z.number().int().min(1),
  to: z.number().int().min(1),
};

function checkRange(value: { readonly from: number; readonly to: number }, ctx: z.RefinementCtx) {
  if (value.to < value.from) {
    ctx.addIssue({ code: 'custom', path: ['to'], message: 'a range that ends before it starts' });
  }
}

/**
 * Which part of an attachment (§4.2 附件分段, §4.7): what `read_attachment` asks for and returns,
 * what a Turn's `usedAttachments` records it read, and where a suspected credential was found.
 *   - `whole`: all of it — an image, or a text the prompt carried inline;
 *   - `lines`: lines of a text;
 *   - `pages`: pages of a PDF (AT4);
 *   - `rows`: rows of one worksheet of a table, its header row counted as 1 (AT4).
 * It is the platform's record of what was read, not the model's account of what it relied on
 * (§4.7 item 5).
 */
export const AttachmentLocatorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('whole') }).strict(),
  z
    .object({ kind: z.literal('lines'), ...range })
    .strict()
    .superRefine(checkRange),
  z
    .object({ kind: z.literal('pages'), ...range })
    .strict()
    .superRefine(checkRange),
  z
    .object({
      kind: z.literal('rows'),
      sheet: z.string().min(1).max(ATTACHMENT_SHEET_NAME_MAX_CHARS),
      ...range,
    })
    .strict()
    .superRefine(checkRange),
]);
export type AttachmentLocator = z.infer<typeof AttachmentLocatorSchema>;

/**
 * Why an attachment was refused or could not be read (`AttachmentWire.error`, with status
 * `rejected` or `failed`):
 *   - `credential_suspected` (rejected): its text looks like it holds a key or a password. Says
 *     where (`location`), never what: the person fixes the file and uploads it again;
 *   - `evaluation_content_withheld` (rejected): it holds content held back for evaluation — the
 *     code a chat message refused for it names (I-E4). No location: it would let a member find
 *     held-back content line by line;
 *   - `encrypted` (rejected): a password-protected PDF or Office file; never opened;
 *   - `parse_failed` (failed): a damaged file, or reading it failed or timed out — why, when the
 *     platform knows, is the error's `reason` ({@link ATTACHMENT_FAILURE_REASON_VALUES}).
 */
export const ATTACHMENT_REFUSAL_VALUES = [
  'credential_suspected',
  'evaluation_content_withheld',
  'encrypted',
  'parse_failed',
] as const;
export type AttachmentRefusal = (typeof ATTACHMENT_REFUSAL_VALUES)[number];
export const AttachmentRefusalSchema = z.enum(ATTACHMENT_REFUSAL_VALUES);

/**
 * Why a file could not be read (`AttachmentErrorWire.reason`, with `parse_failed` only — AT4,
 * docs/attachment-parser-design-2026-12-11.md §9), so a person is told what to do next:
 *   - `damaged`: the file is damaged, or not what its type says — save it again and upload it;
 *   - `over_limit`: it holds more than the platform reads (pages, worksheets, text, or what
 *     unpacking it takes) — split it and upload the parts;
 *   - `timed_out`: reading it took too long — upload it again later, or split it;
 *   - `unavailable`: the platform could not read it for a long while (its parser was not there) —
 *     upload it again later.
 * A failure from before reasons were kept, or one with none of these, has none (`null`).
 */
export const ATTACHMENT_FAILURE_REASON_VALUES = [
  'damaged',
  'over_limit',
  'timed_out',
  'unavailable',
] as const;
export type AttachmentFailureReason = (typeof ATTACHMENT_FAILURE_REASON_VALUES)[number];
export const AttachmentFailureReasonSchema = z.enum(ATTACHMENT_FAILURE_REASON_VALUES);

/**
 * Every error code the attachment contract answers (console request C-005's nine, plus
 * `model_no_vision` and `evaluation_content_withheld` from §4.10, and `attachment_already_sent`),
 * and the HTTP status of each that a
 * call answers rather than an attachment carrying it:
 *
 *   upload (`POST /api/attachments`; nothing is stored):
 *     `unsupported_type` 415 — a category this workspace does not take now (`get_attachment_limits`
 *       `categories`: not supported yet, or turned off — every category, or images alone), or
 *       none at all;
 *     `too_large` 413 — over `maxFileBytes`, or `maxImageBytes` for an image (`details.limitBytes`);
 *     `quota_exceeded` 409 — the workspace's attachments would pass its quota
 *       (`details.usedBytes`, `details.limitBytes`);
 *     `model_no_vision` 409 — an image, and the model the uploader's entry agent uses cannot see
 *       images (AT3): the model catalog does not mark it as taking images, or no model is set
 *       (the runtime's own default, which the platform cannot vouch for).
 *   carried by the attachment (its `error.code`): {@link ATTACHMENT_REFUSAL_VALUES}.
 *   sending (`send_chat_message` with `attachmentIds`; nothing is sent):
 *     `too_many_files` 400 — more than `maxFilesPerMessage`, or `maxImagesPerMessage` images
 *       (`details.maxFilesPerMessage` or `details.maxImagesPerMessage`);
 *     `too_large` 400 — more than `maxBytesPerMessage` together (`details.limitBytes`);
 *     `attachment_not_ready` 409 — one is still `processing`, or was refused (`details.attachmentId`);
 *     `attachment_removed` 409 — one was removed or expired (`details.attachmentId`);
 *     `attachment_already_sent` 409 — an earlier message carries it: it is in the conversation
 *       already, and every later Turn may read it (`details.attachmentId`, `details.messageId`).
 * An attachment the caller may not see, or of another Chat, is 404 `not_found`, as one that does
 * not exist.
 */
export const ATTACHMENT_ERROR_CODE_VALUES = [
  'unsupported_type',
  'too_large',
  'too_many_files',
  'quota_exceeded',
  'model_no_vision',
  ...ATTACHMENT_REFUSAL_VALUES,
  'attachment_not_ready',
  'attachment_removed',
  'attachment_already_sent',
] as const;
export type AttachmentErrorCode = (typeof ATTACHMENT_ERROR_CODE_VALUES)[number];

export const ATTACHMENT_UPLOAD_ERROR_STATUS = {
  unsupported_type: 415,
  too_large: 413,
  quota_exceeded: 409,
  model_no_vision: 409,
} as const satisfies Partial<Record<AttachmentErrorCode, number>>;

export const ATTACHMENT_SEND_ERROR_STATUS = {
  too_many_files: 400,
  too_large: 400,
  attachment_not_ready: 409,
  attachment_removed: 409,
  attachment_already_sent: 409,
} as const satisfies Partial<Record<AttachmentErrorCode, number>>;

/** `send_chat_message`'s `attachmentIds`: each at most once (400 `invalid_params` otherwise). */
export function checkDistinctAttachmentIds(
  ids: readonly string[] | undefined,
  ctx: z.RefinementCtx,
): void {
  if (ids !== undefined && new Set(ids).size !== ids.length) {
    ctx.addIssue({ code: 'custom', message: 'an attachment named twice' });
  }
}
