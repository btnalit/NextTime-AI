/**
 * application/attachment (C-005; docs/console-backend-followup-design-2026-12-03.md §4): files a
 * person puts into their own Chat. AT0 is the contract; AT1 stores and serves them — the upload
 * and the download of the original (HTTP routes, `interfaces/http/attachment-route.ts`), the
 * metadata reads, the removal, the limits and the retention sweep. Reading a file's text, and so
 * an attachment becoming ready, is AT2's; until then a message naming an attachment is refused
 * as naming an unknown one.
 *
 *   - `errors.ts`: why a call on one, or an upload, is refused.
 *   - `sniff.ts`: what a file is, judged from its bytes.
 *   - `image.ts`: an image's size, read from its header (AT3).
 *   - `model.ts`: whether the uploader's entry agent's model can see images (AT3).
 *   - `store.ts`: the rows (core 0067) and their wire projection.
 *   - `service.ts`: who may do what, and each change.
 */

export {
  type AttachmentCallErrorCode,
  type AttachmentCallErrorStatus,
  AttachmentError,
  AttachmentUploadError,
  type AttachmentUploadErrorCode,
  attachmentNotFound,
} from './errors.js';
export {
  ATTACHMENT_PROCESSING_PRINCIPAL_DISPLAY_NAME,
  type AttachmentProcessor,
  type AttachmentProcessorOptions,
  type ProcessingCandidate,
  type ProcessingErrorLogEntry,
  type ProcessingErrorLogFields,
  ATTACHMENT_PARSER_SERVICE,
  ATTACHMENT_PROCESSING_MAX_ERRORS,
  attachmentParserConfigured,
  attachmentParserHealth,
  attachmentProcessingReadout,
  createAttachmentProcessor,
  kickAttachmentProcessing,
  processAttachment,
  processingErrorLogEntry,
  processingErrorLogFields,
  setAttachmentProcessor,
  unsetAttachmentProcessor,
} from './processing.js';
export {
  ATTACHMENT_EXCERPT_MAX_CHARS,
  ATTACHMENT_EXCERPT_MAX_LINES,
  ATTACHMENT_PROMPT_IMAGE_BUDGET_BYTES,
  ATTACHMENT_PROMPT_INLINE_BUDGET_CHARS,
  type AttachmentPrompt,
  type AttachmentReader,
  attachmentPromptFor,
  readAttachmentPart,
} from './reads.js';
export { type ImageSize, imageSize, imageSummary } from './image.js';
export { entryAgentModel, entryAgentSeesImages, modelSeesImages } from './model.js';
export { type JudgedFile, extensionOf, isPlainText, judgeFile } from './sniff.js';
export { usedAttachmentsOf } from './used.js';
export {
  ATTACHMENT_RETENTION_PRINCIPAL_DISPLAY_NAME,
  type AttachmentActor,
  type AttachmentChange,
  type AttachmentContent,
  type AttachmentViewer,
  type UploadAttachmentInput,
  type UploadAttachmentResult,
  attachmentCategoryAvailability,
  attachmentIdsOfMessage,
  carryAttachments,
  claimMessageAttachments,
  downloadAttachment,
  expireAttachmentsOnce,
  getAttachment,
  getAttachmentLimits,
  isAttachmentFilename,
  listChatAttachments,
  pushAttachment,
  removeAttachment,
  uploadAttachment,
} from './service.js';
