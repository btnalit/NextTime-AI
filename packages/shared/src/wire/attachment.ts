import { z } from 'zod';
import {
  AttachmentFailureReasonSchema,
  AttachmentLimitsSchema,
  AttachmentLocatorSchema,
  AttachmentRefusalSchema,
} from '../attachment.js';
import {
  ATTACHMENT_CATEGORY_VALUES,
  AttachmentCategorySchema,
  AttachmentStageSchema,
  type AttachmentStatus,
  AttachmentStatusSchema,
} from '../enums.js';

/**
 * wire/attachment (C-005, AT0 contract; docs/console-backend-followup-design-2026-12-03.md §4,
 * §4.10, §4.12): a file a person put into their own Chat, as every read returns it, the upload
 * answers it and the `chat.attachment` push carries it (`events.ts`); what one read of it returns;
 * the limits a client reads; and what a Turn read (`TurnAttributionWire.usedAttachments`).
 *
 * Metadata only: no wire shape here carries a file's bytes. The content is read through
 * `read_attachment` (text, its uploader only) or downloaded (`GET /api/attachments/:id/content`,
 * its uploader only). Nor does any carry the content's digest: the kernel finds a duplicate itself,
 * and a digest shown to a workspace owner would let them confirm a guess at the content of a file
 * they may not read (I-AT1, I-AT2).
 */

/**
 * What reading the file found (`ready`, and kept once it is removed or expires). Every count is
 * `null` where it does not apply to the category:
 *   - `chars`: characters of text read from it (`null` for an image);
 *   - `lines`: a text's lines;
 *   - `pages`: a PDF's pages (AT4);
 *   - `sheets`, `rows`: a table's worksheets, and their rows together (AT4);
 *   - `width`, `height`: an image's size in pixels, read from its header (at most
 *     `ATTACHMENT_IMAGE_MAX_PIXELS` together);
 *   - `ocr`: some of its text was recognized from a picture of it (AT5).
 */
export const AttachmentSummaryWireSchema = z
  .object({
    chars: z.number().int().nonnegative().nullable(),
    lines: z.number().int().nonnegative().nullable(),
    pages: z.number().int().nonnegative().nullable(),
    sheets: z.number().int().nonnegative().nullable(),
    rows: z.number().int().nonnegative().nullable(),
    width: z.number().int().positive().nullable(),
    height: z.number().int().positive().nullable(),
    ocr: z.boolean(),
  })
  .strict();
export type AttachmentSummaryWire = z.infer<typeof AttachmentSummaryWireSchema>;

/** Why an attachment was refused or could not be read (`rejected` / `failed`). `location` says
 *  where a suspected credential is — a line or a page, never its text, a worksheet by its place
 *  (`#<n>`), never its name — and is `null` for every other refusal. `reason`: why it could not
 *  be read, so a person knows what to do next — only with `parse_failed`, and `null` when the
 *  platform kept none (kept since AT4c). */
export const AttachmentErrorWireSchema = z
  .object({
    code: AttachmentRefusalSchema,
    location: AttachmentLocatorSchema.nullable(),
    reason: AttachmentFailureReasonSchema.nullable(),
  })
  .strict();
export type AttachmentErrorWire = z.infer<typeof AttachmentErrorWireSchema>;

/** The statuses an attachment keeps what reading it found, and a message may refer to it in. */
const READ_STATUSES: ReadonlySet<AttachmentStatus> = new Set(['ready', 'removed', 'expired']);

/**
 * One attachment (§4.2). `chatId`: the Chat it belongs to; `messageId`: the message that carried
 * it — `null` until one does (a message carries it at most once, and only while it is `ready`);
 * `uploadedBy`: the Principal who uploaded it, the only one who may read its content.
 * `category` and `mediaType` are judged from the content. `stage`: set exactly while
 * `processing`. `summary`: what reading it found — set once it is `ready`, kept when it is removed
 * or expires. `error`: set exactly when it is `rejected` or `failed`. `removedAt`: when it was
 * removed or expired; `removedBy`: who removed it (its uploader or a workspace owner; `null` when
 * it expired).
 */
export const AttachmentWireSchema = z
  .object({
    id: z.string(),
    chatId: z.string(),
    messageId: z.string().nullable(),
    uploadedBy: z.string(),
    filename: z.string(),
    category: AttachmentCategorySchema,
    mediaType: z.string(),
    sizeBytes: z.number().int().nonnegative(),
    status: AttachmentStatusSchema,
    stage: AttachmentStageSchema.nullable(),
    summary: AttachmentSummaryWireSchema.nullable(),
    error: AttachmentErrorWireSchema.nullable(),
    createdAt: z.string(),
    removedAt: z.string().nullable(),
    removedBy: z.string().nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [path], message });
    if ((value.stage !== null) !== (value.status === 'processing')) {
      issue('stage', 'a stage exactly while processing');
    }
    if ((value.error !== null) !== (value.status === 'rejected' || value.status === 'failed')) {
      issue('error', 'an error exactly when rejected or failed');
    }
    if (value.error !== null) {
      if ((value.status === 'failed') !== (value.error.code === 'parse_failed')) {
        issue('error', 'parse_failed exactly when failed');
      }
      if (value.error.location !== null && value.error.code !== 'credential_suspected') {
        issue('error', 'a location only for a suspected credential');
      }
      if (value.error.reason !== null && value.error.code !== 'parse_failed') {
        issue('error', 'a reason only when it could not be read');
      }
    }
    if (value.status === 'ready' && value.summary === null) {
      issue('summary', 'a ready attachment says what reading it found');
    }
    if (value.summary !== null && !READ_STATUSES.has(value.status)) {
      issue('summary', 'a summary only once it was read');
    }
    if (value.messageId !== null && !READ_STATUSES.has(value.status)) {
      issue('messageId', 'only a ready attachment is carried by a message');
    }
    if ((value.removedAt !== null) !== (value.status === 'removed' || value.status === 'expired')) {
      issue('removedAt', 'a removal time exactly when removed or expired');
    }
    if (value.removedBy !== null && value.status !== 'removed') {
      issue('removedBy', 'only a removed attachment names who removed it');
    }
  });
export type AttachmentWire = z.infer<typeof AttachmentWireSchema>;

/** `POST /api/attachments`: the attachment, and whether it was already there — the same content
 *  uploaded by the same person into the same Chat while that one is `processing` or `ready`
 *  (I-AT2): nothing new is stored, and that one is returned (`messageId` says whether a message
 *  already carries it). */
export const AttachmentUploadResultWireSchema = z
  .object({
    attachment: AttachmentWireSchema,
    duplicate: z.boolean(),
  })
  .strict();
export type AttachmentUploadResultWire = z.infer<typeof AttachmentUploadResultWireSchema>;

/**
 * `read_attachment`: one part of an attachment's text. `locator` is the part returned — the one
 * asked for, or less when it holds more than `ATTACHMENT_READ_MAX_CHARS`; `next` is the part right
 * after it, as long as the one asked for, `null` when the file ends there. An image has no text
 * until text recognition (AT5): it reads as empty and whole.
 */
export const AttachmentReadWireSchema = z
  .object({
    attachmentId: z.string(),
    filename: z.string(),
    category: AttachmentCategorySchema,
    locator: AttachmentLocatorSchema,
    text: z.string(),
    next: AttachmentLocatorSchema.nullable(),
  })
  .strict();
export type AttachmentReadWire = z.infer<typeof AttachmentReadWireSchema>;

/**
 * Why a category is not taken now (`AttachmentLimitsWire.categories`):
 *   - `not_supported_yet`: this platform does not read it — documents, tables and PDFs while no
 *     attachment parser is configured (docs/attachment-parser-design-2026-12-11.md §7.1), said
 *     only once their switch is on. A configured parser that does not answer for now is not this:
 *     they are still taken and wait unread — half an hour after its upload at most, then one
 *     fails (`parse_failed`, `unavailable`) — and its state is `PlatformStatusWire.health`;
 *   - `model_no_vision`: an image, and the model the caller's entry agent uses cannot see images
 *     (`list_models`' `vision`; no model set counts as one that cannot);
 *   - `turned_off`: an administrator turned it off for the platform — every category while
 *     `PlatformSettingsWire.attachmentsEnabled` is off, images alone while
 *     `attachmentImagesEnabled` is off (AT3), documents, tables and PDFs alone while
 *     `attachmentDocumentsEnabled` is off (AT4c). Turned off is said before the model and before
 *     the parser.
 */
export const ATTACHMENT_UNAVAILABLE_REASON_VALUES = [
  'not_supported_yet',
  'model_no_vision',
  'turned_off',
] as const;
export const AttachmentUnavailableReasonSchema = z.enum(ATTACHMENT_UNAVAILABLE_REASON_VALUES);
export type AttachmentUnavailableReason = z.infer<typeof AttachmentUnavailableReasonSchema>;

export const AttachmentCategoryAvailabilityWireSchema = z
  .object({
    category: AttachmentCategorySchema,
    available: z.boolean(),
    unavailableReason: AttachmentUnavailableReasonSchema.nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.available === (value.unavailableReason !== null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['unavailableReason'],
        message: 'a reason exactly when not available',
      });
    }
  });
export type AttachmentCategoryAvailabilityWire = z.infer<
  typeof AttachmentCategoryAvailabilityWireSchema
>;

/**
 * `get_attachment_limits`: what a client holds an upload and a message to before it sends them
 * (the kernel holds them to the same again). `limits` and `retentionDaysAfterArchive` are the
 * platform's settings; `categories` lists every category, in `ATTACHMENT_CATEGORY_VALUES` order,
 * saying whether the caller may upload it now; `storage` is the workspace's quota on its
 * attachments' bytes and what they hold now (removed, expired and refused ones hold none).
 */
export const AttachmentLimitsWireSchema = z
  .object({
    limits: AttachmentLimitsSchema,
    retentionDaysAfterArchive: z.number().int().positive(),
    categories: z
      .array(AttachmentCategoryAvailabilityWireSchema)
      .length(ATTACHMENT_CATEGORY_VALUES.length),
    storage: z
      .object({
        usedBytes: z.number().int().nonnegative(),
        limitBytes: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();
export type AttachmentLimitsWire = z.infer<typeof AttachmentLimitsWireSchema>;

/**
 * What one Turn read of one attachment (`TurnAttributionWire.usedAttachments`, §4.7 item 5): the
 * parts the platform recorded it reading — `read_attachment` calls, and the whole of a text the
 * prompt carried inline or an image the model was given. An observation the platform made, not the
 * model's account of what it relied on. `filename` as it reads now (it outlives a removal).
 */
export const UsedAttachmentWireSchema = z
  .object({
    attachmentId: z.string(),
    filename: z.string(),
    locators: z.array(AttachmentLocatorSchema).min(1),
  })
  .strict();
export type UsedAttachmentWire = z.infer<typeof UsedAttachmentWireSchema>;
