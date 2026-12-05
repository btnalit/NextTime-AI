import { ATTACHMENT_SEND_ERROR_STATUS } from '@nexttime/shared';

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
  readonly details: Readonly<Record<string, unknown>> | undefined;
  constructor(
    code: AttachmentCallErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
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
