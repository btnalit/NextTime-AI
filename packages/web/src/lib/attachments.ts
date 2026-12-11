import {
  ATTACHMENT_CATEGORY_EXTENSIONS,
  ATTACHMENT_ERROR_CODE_VALUES,
  type AttachmentCategory,
  type AttachmentCategoryAvailabilityWire,
  type AttachmentErrorCode,
  type AttachmentErrorWire,
  type AttachmentLimitsWire,
  type AttachmentLocator,
  type AttachmentUnavailableReason,
  type AttachmentUploadResultWire,
  type AttachmentWire,
  type UsedAttachmentWire,
} from '@nexttime/shared';
import type { Translate } from './i18n.js';

/**
 * lib/attachments (C-005, console after AT2; docs/console/backend-requests.md 7.1,
 * docs/console-backend-followup-design-2026-12-03.md §4): what the chat page shows of a file a
 * person sends, and how it reaches the kernel.
 *
 * The bytes go through `POST /api/attachments` (`AttachmentTransport.upload`, `HttpClient`), not a
 * capability call. Everything a client checks here is for the person's sake — the kernel judges a
 * file by its bytes and holds every limit again — so a check here only ever refuses earlier, with
 * the same sentence the kernel's refusal would get.
 */

/** How the chat page sends a file and links its download. `HttpClient` is one; a test hands a
 *  fake. */
export interface AttachmentTransport {
  /** Uploads one file into the caller's own Chat. Rejects with `HttpError` (`capability_error`
   *  with the kernel's code) when refused, and with an `AbortError` when `signal` aborts. */
  uploadAttachment(
    chatId: string,
    file: Blob,
    filename: string,
    signal?: AbortSignal,
  ): Promise<AttachmentUploadResultWire>;
  /** Where the original downloads from (its uploader alone may); `null` when this sign-in cannot
   *  download — a download is a plain navigation, which carries the console session's cookie but
   *  no API key (a key never goes in a URL). */
  attachmentContentUrl(attachmentId: string): string | null;
}

/** The path the kernel serves a file's original at (`interfaces/http/attachment-route.ts`). */
export function attachmentContentPath(attachmentId: string): string {
  return `/api/attachments/${encodeURIComponent(attachmentId)}/content`;
}

/** The categories a name's extension may be (`.csv` stays text; a table is `.xlsx`, AT4 D-P4). The kernel
 *  decides by the bytes; this only picks which limit and which refusal to say early. */
export function categoriesOfFilename(filename: string): readonly AttachmentCategory[] {
  const dot = filename.lastIndexOf('.');
  if (dot <= 0) return [];
  const extension = filename.slice(dot).toLowerCase();
  return (Object.keys(ATTACHMENT_CATEGORY_EXTENSIONS) as AttachmentCategory[]).filter((category) =>
    ATTACHMENT_CATEGORY_EXTENSIONS[category].includes(extension),
  );
}

/** The categories the caller may upload now. */
export function availableCategories(limits: AttachmentLimitsWire): readonly AttachmentCategory[] {
  return limits.categories.filter((entry) => entry.available).map((entry) => entry.category);
}

/** The file picker's `accept`: the extensions of the categories available now. */
export function acceptedExtensions(limits: AttachmentLimitsWire): string {
  const extensions = new Set<string>();
  for (const category of availableCategories(limits)) {
    for (const extension of ATTACHMENT_CATEGORY_EXTENSIONS[category]) extensions.add(extension);
  }
  return [...extensions].join(',');
}

/** Why nothing can be uploaded now, when that is so: every category's reason, the platform's
 *  switch first (it is off for all of them at once). `null` while something can be. */
export function uploadsUnavailableReason(
  limits: AttachmentLimitsWire,
): AttachmentUnavailableReason | null {
  if (limits.categories.some((entry) => entry.available)) return null;
  const reasons = limits.categories.map((entry) => entry.unavailableReason);
  if (reasons.includes('turned_off')) return 'turned_off';
  return reasons.find((reason) => reason !== null) ?? 'turned_off';
}

/** What the person is told when nothing can be uploaded, or a category cannot be. */
export function unavailableReasonText(reason: AttachmentUnavailableReason, t: Translate): string {
  switch (reason) {
    case 'turned_off':
      return t(
        '平台管理员还没打开对话附件。',
        'A platform administrator has not turned on chat attachments yet.',
      );
    case 'not_supported_yet':
      return t('这种文件暂不支持。', 'This kind of file is not supported yet.');
    case 'model_no_vision':
      // Review of #1738 (UX P2): say what to do next, not only that it failed. Switching the
      // chat's model reads the limits again (`ChatPage`), so the image can be picked again there.
      return t(
        '入口智能体现在用的模型看不了图片。在对话上方的模型选择里换一个标了「能看图」的模型再传；列表里没有的话，请工作区所有者在「模型与配额」里放开一个。',
        'The model the entry agent uses now cannot see images. Pick a model marked “takes images” in the model picker above the chat and upload it again; if none is listed, ask a workspace owner to allow one under Models & quotas.',
      );
  }
}

/** A refusal said before any byte leaves the page. */
export interface UploadPreflightRefusal {
  readonly code: 'unsupported_type' | 'too_large';
  readonly text: string;
}

/**
 * The page's own early check of one picked file: its extension names a category the caller may
 * upload now, and it is within that category's size limit. `null` when the kernel should judge it.
 */
export function preflightFile(
  file: { readonly name: string; readonly size: number },
  limits: AttachmentLimitsWire,
  t: Translate,
): UploadPreflightRefusal | null {
  const categories = categoriesOfFilename(file.name);
  const entries = limits.categories.filter((entry) => categories.includes(entry.category));
  const available = entries.filter((entry) => entry.available);
  if (available.length === 0) {
    const unavailable = entries.find(
      (
        entry,
      ): entry is AttachmentCategoryAvailabilityWire & {
        unavailableReason: AttachmentUnavailableReason;
      } => entry.unavailableReason !== null,
    );
    const reason = unavailable?.unavailableReason;
    // The image switch alone is off while other files can be sent: say it is images, not every
    // attachment, and what can be sent instead.
    const imagesOnlyOff =
      reason === 'turned_off' &&
      unavailable?.category === 'image' &&
      availableCategories(limits).length > 0;
    return {
      code: 'unsupported_type',
      text: imagesOnlyOff
        ? imagesTurnedOffText(t)
        : reason === undefined || reason === 'not_supported_yet'
          ? unsupportedTypeText(t)
          : unavailableReasonText(reason, t),
    };
  }
  const limit = available.every((entry) => entry.category === 'image')
    ? limits.limits.maxImageBytes
    : limits.limits.maxFileBytes;
  if (file.size > limit) return { code: 'too_large', text: tooLargeText(limit, t) };
  return null;
}

/** Images refused because their own switch is off, while the platform's attachments are on: the
 *  administrator has not turned on images, and what a message can carry instead. */
function imagesTurnedOffText(t: Translate): string {
  return t(
    '平台管理员还没打开对话里的图片。现在能带的是文本文件（.txt、.md、.log、.json、.csv）。',
    'A platform administrator has not turned on images in chats yet. For now a message can carry text files (.txt, .md, .log, .json, .csv).',
  );
}

function unsupportedTypeText(t: Translate): string {
  return t(
    '这种文件暂不支持。现在能带的是文本文件（.txt、.md、.log、.json、.csv）。',
    'This kind of file is not supported yet. For now a message can carry text files (.txt, .md, .log, .json, .csv).',
  );
}

function tooLargeText(limitBytes: number, t: Translate): string {
  const limit = formatFileSize(limitBytes);
  return t(
    `超过单个文件的上限（${limit}）。可以拆开，或只传相关的部分。`,
    `Over the limit for one file (${limit}). Split it, or send only the part that matters.`,
  );
}

/** A message's files over `maxBytesPerMessage` together (`send_chat_message`'s `too_large`, and
 *  the page's own check as files are added): the limit is for all of them, not for one. Over WS the
 *  refusal carries no `details`, so the limit is left out there. */
export function messageTooLargeText(limitBytes: number | undefined, t: Translate): string {
  if (limitBytes === undefined) {
    return t(
      '这条消息带的文件合计太大。去掉一些再发。',
      'The files of this message are too large together. Leave some out, then send.',
    );
  }
  const limit = formatFileSize(limitBytes);
  return t(
    `这条消息带的文件合计太大（上限 ${limit}）。去掉一些再发。`,
    `The files of this message are too large together (at most ${limit}). Leave some out, then send.`,
  );
}

/** A size as people read it: bytes, KB, MB (1024-based, as the limits are set). */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib < 10 ? kib.toFixed(1) : Math.round(kib)} KB`;
  const mib = kib / 1024;
  if (mib < 1024) return `${mib < 10 ? mib.toFixed(1) : Math.round(mib)} MB`;
  const gib = mib / 1024;
  return `${gib < 10 ? gib.toFixed(1) : Math.round(gib)} GB`;
}

/** An image's width × height as its check read them (`summary`), when it did. */
export function imageDimensionsText(attachment: AttachmentWire): string | null {
  const width = attachment.summary?.width ?? null;
  const height = attachment.summary?.height ?? null;
  return width === null || height === null ? null : `${width}×${height}`;
}

/** The size a picture of `width` × `height` is drawn at to fit `box` (never larger than it is):
 *  set on the `<img>` before it loads, so the thread does not jump when it does. */
export function fitWithin(
  width: number,
  height: number,
  box: { readonly width: number; readonly height: number },
): { readonly width: number; readonly height: number } {
  const scale = Math.min(1, box.width / width, box.height / height);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** Whether `code` is one the attachment contract answers (`ATTACHMENT_ERROR_CODE_VALUES`). */
export function isAttachmentErrorCode(code: string): code is AttachmentErrorCode {
  return (ATTACHMENT_ERROR_CODE_VALUES as readonly string[]).includes(code);
}

/**
 * The sentence for an attachment refusal — the upload's, the message's that carried files, or the
 * one a file carries once it was checked (`error.code`) — per the table in
 * docs/console/backend-requests.md 7.1. `details` is the kernel's (`limitBytes`, `usedBytes`,
 * `maxFilesPerMessage`, `maxImagesPerMessage`); a missing number leaves it out of the sentence.
 */
export function attachmentErrorText(
  code: AttachmentErrorCode,
  details: Readonly<Record<string, unknown>> | undefined,
  t: Translate,
): string {
  const number = (key: string): number | undefined => {
    const value = details?.[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  };
  switch (code) {
    case 'unsupported_type':
      // The kernel names the category only when the image switch alone is off; the platform's
      // switch gives `reason` without one.
      if (details?.reason === 'turned_off') {
        return details.category === 'image'
          ? imagesTurnedOffText(t)
          : unavailableReasonText('turned_off', t);
      }
      return unsupportedTypeText(t);
    case 'too_large': {
      const limit = number('limitBytes');
      return limit === undefined
        ? t(
            '文件太大了。可以拆开，或只传相关的部分。',
            'The file is too large. Split it, or send only the part that matters.',
          )
        : tooLargeText(limit, t);
    }
    case 'too_many_files': {
      const images = number('maxImagesPerMessage');
      if (images !== undefined) {
        return t(
          `一条消息最多带 ${images} 张图片。`,
          `A message carries at most ${images} images.`,
        );
      }
      const files = number('maxFilesPerMessage');
      return files === undefined
        ? t('这条消息带的文件太多了。', 'This message carries too many files.')
        : t(`一条消息最多带 ${files} 个文件。`, `A message carries at most ${files} files.`);
    }
    case 'quota_exceeded':
      return t(
        '工作区的附件空间满了，请所有者在模型与配额里调整，或者先移除旧附件。',
        'The workspace’s space for attachments is full. Ask an owner to raise it under Models & quotas, or remove older attachments first.',
      );
    case 'model_no_vision':
      return unavailableReasonText('model_no_vision', t);
    case 'credential_suspected':
      return t(
        '这个文件里像是有密钥或密码，已经拦下，智能体读不到它。去掉后再传一次。',
        'This file looks like it holds a key or a password. It was stopped and the agent cannot read it. Take it out and upload the file again.',
      );
    case 'evaluation_content_withheld':
      return t(
        '这个文件里有评测保留的内容，已经拦下，智能体读不到它。',
        'This file holds content held back for evaluation. It was stopped and the agent cannot read it.',
      );
    case 'encrypted':
      return t(
        '文件有密码保护，打不开。请去掉密码后再传。',
        'The file is password-protected and cannot be opened. Remove the password, then upload it again.',
      );
    case 'parse_failed':
      return t(
        '打不开这个文件。可以重传，或者移除它；已经发出的消息不受影响。',
        'This file could not be opened. Upload it again, or remove it; messages already sent are not affected.',
      );
    case 'attachment_not_ready':
      return t(
        '有文件还没检查完，或者没通过检查。等它就绪，或者不带上它。',
        'A file is not checked yet, or did not pass the check. Wait until it is ready, or leave it out.',
      );
    case 'attachment_removed':
      return t('这个文件已经移除。', 'This file was removed.');
    case 'attachment_already_sent':
      return t(
        '这个文件已经随前面的消息发过了，智能体之后的回合都能读到它。',
        'This file went out with an earlier message already; the agent can read it in every later turn.',
      );
  }
}

/** Where a suspected credential was found, as a refusal names it — a line or a page, never the
 *  text. */
export function refusalLocationText(error: AttachmentErrorWire, t: Translate): string | null {
  return error.location === null ? null : locatorText(error.location, t);
}

/** A part of a file, as a person reads it. */
export function locatorText(locator: AttachmentLocator, t: Translate): string {
  const span = (from: number, to: number) => (from === to ? `${from}` : `${from}–${to}`);
  switch (locator.kind) {
    case 'whole':
      return t('全文', 'all of it');
    case 'lines':
      return t(
        `第 ${span(locator.from, locator.to)} 行`,
        locator.from === locator.to
          ? `line ${locator.from}`
          : `lines ${span(locator.from, locator.to)}`,
      );
    case 'pages':
      return t(
        `第 ${span(locator.from, locator.to)} 页`,
        locator.from === locator.to
          ? `page ${locator.from}`
          : `pages ${span(locator.from, locator.to)}`,
      );
    case 'rows':
      return t(
        `工作表「${locator.sheet}」第 ${span(locator.from, locator.to)} 行`,
        `sheet “${locator.sheet}”, ${locator.from === locator.to ? 'row' : 'rows'} ${span(locator.from, locator.to)}`,
      );
  }
}

/** One file of a Turn's `usedAttachments`: its name, and the parts read when not the whole. */
export function usedAttachmentText(used: UsedAttachmentWire, t: Translate): string {
  if (used.locators.every((locator) => locator.kind === 'whole')) return used.filename;
  const parts = used.locators
    .filter((locator) => locator.kind !== 'whole')
    .map((locator) => locatorText(locator, t));
  return t(`${used.filename}（${parts.join('、')}）`, `${used.filename} (${parts.join(', ')})`);
}

/** A file's state, in a word or two. `sent` says whether a message carries it. */
export function attachmentStatusText(attachment: AttachmentWire, t: Translate): string {
  switch (attachment.status) {
    case 'processing':
      return attachment.stage === 'parsing' ? t('读取中', 'Reading') : t('检查中', 'Checking');
    case 'ready':
      return attachment.messageId === null ? t('可以发送', 'Ready') : t('已发送', 'Sent');
    case 'rejected':
      return t('被拒', 'Refused');
    case 'failed':
      return t('打不开', 'Could not open');
    case 'removed':
      return t('已移除', 'Removed');
    case 'expired':
      return t('已过期', 'Expired');
  }
}

/** The tone of a file's state on a chip. */
export function attachmentStatusTone(
  attachment: AttachmentWire,
): 'neutral' | 'ok' | 'warn' | 'danger' {
  switch (attachment.status) {
    case 'processing':
      return 'neutral';
    case 'ready':
      return 'ok';
    case 'rejected':
    case 'failed':
      return 'danger';
    case 'removed':
    case 'expired':
      return 'warn';
  }
}

/** Whether a file still holds anything the person can act on: being checked or ready to send. */
export function isLiveAttachment(attachment: AttachmentWire): boolean {
  return attachment.status === 'processing' || attachment.status === 'ready';
}
