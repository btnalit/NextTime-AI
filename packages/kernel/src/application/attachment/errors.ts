import {
  ATTACHMENT_SEND_ERROR_STATUS,
  ATTACHMENT_UPLOAD_ERROR_STATUS,
  type AttachmentCategory,
  type AttachmentStatus,
  type AttachmentUnavailableReason,
} from '@nexttime/shared';

/**
 * application/attachment/errors (C-005; docs/console-backend-followup-design-2026-12-03.md §4.10):
 * why a capability call on a chat attachment is refused — the attachment rows of `capabilities.ts`
 * and `send_chat_message` naming some — one class with the code each transport carries
 * (`interfaces/http/capability-route.ts`, `interfaces/ws/rpc.ts`). The codes are the AT0
 * contract's (`attachment.ts` in shared):
 *
 *   - `not_found` (404): no attachment of that id the caller may read — one they may not read is
 *     answered exactly like an unknown id, so a refusal never tells someone it exists.
 *   - `forbidden` (403): one they may read but may not do this to (read its content, remove it).
 *   - `illegal_transition` (409): its status does not allow this now.
 *   - a message's own codes, at the status the contract gives each (`ATTACHMENT_SEND_ERROR_STATUS`).
 *
 * The upload is an HTTP route of its own, not a capability, and answers its codes at their own
 * statuses (`ATTACHMENT_UPLOAD_ERROR_STATUS`: `too_large` is 413 there, 400 for a message). The
 * refusals an attachment carries (`AttachmentErrorWire.code`) are not thrown at all: the upload is
 * answered with the attachment, `rejected` or `failed`, saying why.
 */

/**
 * What a refusal's `details` may carry: the fields the contract names (`attachment.ts` in shared),
 * nothing else — both transports pass `details` on as they are, so a refusal can never echo what
 * was sent or what is stored.
 */
export interface AttachmentErrorDetails {
  /** The attachment the refusal is about. */
  readonly attachmentId?: string;
  /** The message that carries it already (`attachment_already_sent`). */
  readonly messageId?: string;
  /** To an agent, `false`: no message carried it yet, so it is not theirs to read
   *  (`attachment_not_ready`, AT2). */
  readonly sent?: boolean;
  /** Its status, when that is why (`illegal_transition`). */
  readonly status?: AttachmentStatus;
  /** The limit it would pass (`too_large`, `quota_exceeded`). */
  readonly limitBytes?: number;
  /** What the workspace's attachments hold now (`quota_exceeded`). */
  readonly usedBytes?: number;
  /** The limit on a message's files, or on its images, it would pass (`too_many_files`). */
  readonly maxFilesPerMessage?: number;
  readonly maxImagesPerMessage?: number;
  /** The category not taken now, and why (`unsupported_type`); an image's (`model_no_vision`). */
  readonly category?: AttachmentCategory;
  readonly reason?: AttachmentUnavailableReason;
}

const CALL_ERROR_STATUS = {
  not_found: 404,
  forbidden: 403,
  illegal_transition: 409,
  ...ATTACHMENT_SEND_ERROR_STATUS,
} as const;

export type AttachmentCallErrorCode = keyof typeof CALL_ERROR_STATUS;
export type AttachmentCallErrorStatus = (typeof CALL_ERROR_STATUS)[AttachmentCallErrorCode];

export class AttachmentError extends Error {
  readonly code: AttachmentCallErrorCode;
  readonly status: AttachmentCallErrorStatus;
  readonly details: AttachmentErrorDetails | undefined;
  constructor(code: AttachmentCallErrorCode, message: string, details?: AttachmentErrorDetails) {
    super(message);
    this.name = 'AttachmentError';
    this.code = code;
    this.status = CALL_ERROR_STATUS[code];
    this.details = details;
  }
}

/** One the caller cannot read: the answer an unknown id gets. */
export function attachmentNotFound(attachmentId: string): AttachmentError {
  return new AttachmentError('not_found', `attachment ${attachmentId} not found`);
}

const UPLOAD_ERROR_STATUS = {
  ...ATTACHMENT_UPLOAD_ERROR_STATUS,
  not_found: 404,
  chat_archived: 409,
} as const;

export type AttachmentUploadErrorCode = keyof typeof UPLOAD_ERROR_STATUS;

/**
 * Why an upload (`POST /api/attachments`, `interfaces/http/attachment-route.ts`) stored nothing —
 * the contract's upload codes (`ATTACHMENT_UPLOAD_ERROR_STATUS`: `too_large` is 413 here), plus
 * `not_found` (404) for a Chat that is not the uploader's own — one they may read but do not own
 * included: an upload goes into one's own Chat only — and `chat_archived` (409), the code
 * `send_chat_message` answers an archived Chat with: an archived Chat takes nothing new.
 */
export class AttachmentUploadError extends Error {
  readonly code: AttachmentUploadErrorCode;
  readonly status: (typeof UPLOAD_ERROR_STATUS)[AttachmentUploadErrorCode];
  readonly details: AttachmentErrorDetails | undefined;
  constructor(code: AttachmentUploadErrorCode, message: string, details?: AttachmentErrorDetails) {
    super(message);
    this.name = 'AttachmentUploadError';
    this.code = code;
    this.status = UPLOAD_ERROR_STATUS[code];
    this.details = details;
  }
}
