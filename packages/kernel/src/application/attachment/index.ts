/**
 * application/attachment (C-005; docs/console-backend-followup-design-2026-12-03.md §4): files a
 * person puts into their own Chat. AT0 is the contract alone — the capability rows answer 501
 * until AT1 (`gateway/contract-only.ts`), and a message naming an attachment is refused as naming
 * an unknown one, since none can exist yet.
 *
 *   - `errors.ts`: why a call on one is refused.
 */

export {
  type AttachmentCallErrorCode,
  type AttachmentCallErrorStatus,
  AttachmentError,
  attachmentNotFound,
} from './errors.js';
