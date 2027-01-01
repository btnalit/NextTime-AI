import {
  ATTACHMENT_CATEGORY_EXTENSIONS,
  ATTACHMENT_CATEGORY_VALUES,
  ATTACHMENT_ERROR_CODE_VALUES,
  type AttachmentCategory,
  type AttachmentCategoryAvailabilityWire,
  type AttachmentErrorCode,
  type AttachmentErrorWire,
  type AttachmentFailureReason,
  type AttachmentLimitsWire,
  type AttachmentLocator,
  type AttachmentUnavailableReason,
  type AttachmentUploadResultWire,
  type AttachmentWire,
  type PlatformStatusAttachmentProcessingWire,
  type ServiceHealthWire,
  type UsedAttachmentWire,
  readAttachmentSheetRef,
} from '@nexttime/shared';
import { formatDuration } from './format.js';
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
        '入口智能体现在用的模型看不了图片。在对话上方的模型选择里换一个标了「能看图」的模型再传；列表里没有的话，需要工作区所有者在「模型与配额」里放开一个。',
        'The model the entry agent uses now cannot see images. Pick a model marked “takes images” in the model picker above the chat and upload it again; if none is listed, a workspace owner can allow one under Models & quotas.',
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
    return {
      code: 'unsupported_type',
      text: unavailableKindText(
        unavailable?.category,
        unavailable?.unavailableReason,
        availableCategories(limits),
        t,
      ),
    };
  }
  const limit = available.every((entry) => entry.category === 'image')
    ? limits.limits.maxImageBytes
    : limits.limits.maxFileBytes;
  if (file.size > limit) return { code: 'too_large', text: tooLargeText(limit, t) };
  return null;
}

/** The categories a parser reads (AT4): documents, tables and PDFs, behind one switch of their own
 *  (`attachmentDocumentsEnabled`) and only where the platform has a parser. */
const PARSED_CATEGORIES: ReadonlySet<string> = new Set<AttachmentCategory>([
  'document',
  'table',
  'pdf',
]);

function isParsedCategory(category: string | undefined): boolean {
  return category !== undefined && PARSED_CATEGORIES.has(category);
}

/** A category as a person names it, with the extensions the picker offers for it. */
function categoryWithExtensions(category: AttachmentCategory, t: Translate): string {
  const extensions = ATTACHMENT_CATEGORY_EXTENSIONS[category];
  const name = (() => {
    switch (category) {
      case 'text':
        return t('文本文件', 'text files');
      case 'image':
        return t('图片', 'images');
      case 'document':
        return t('文档', 'documents');
      case 'table':
        return t('表格', 'workbooks');
      case 'pdf':
        return t('PDF', 'PDFs');
    }
  })();
  return t(`${name}（${extensions.join('、')}）`, `${name} (${extensions.join(', ')})`);
}

/** What a message can carry now, as a sentence to follow a refusal: the categories available, in
 *  the contract's order. Empty when the caller does not know them (a refusal said without the
 *  page's limits) or none is: never a fixed list that may not be true here. */
function carriedNowText(
  available: readonly AttachmentCategory[] | undefined,
  t: Translate,
): string {
  if (available === undefined) return '';
  const names = ATTACHMENT_CATEGORY_VALUES.filter((category) => available.includes(category)).map(
    (category) => categoryWithExtensions(category, t),
  );
  if (names.length === 0) return '';
  const english =
    names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return t(`现在能带的是${names.join('、')}。`, ` For now a message can carry ${english}.`);
}

/** Why a picked kind of file is not taken now: `category` is its category, `reason` why that one
 *  is unavailable (`undefined` when its name names no category at all), `carried` what can go. */
function unavailableKindText(
  category: AttachmentCategory | undefined,
  reason: AttachmentUnavailableReason | undefined,
  carried: readonly AttachmentCategory[],
  t: Translate,
): string {
  if (reason === 'turned_off') {
    // A category's own switch is off while other files can be sent (images; or documents, tables
    // and PDFs): say it is that kind, not every attachment, and what can be sent instead. With
    // nothing available it is the platform's switch, said as such.
    if (carried.length > 0 && category === 'image') return imagesTurnedOffText(carried, t);
    if (carried.length > 0 && isParsedCategory(category)) return documentsTurnedOffText(carried, t);
    return unavailableReasonText('turned_off', t);
  }
  if (reason === 'not_supported_yet' && isParsedCategory(category)) {
    return documentsNotReadText(carried, t);
  }
  if (reason === undefined || reason === 'not_supported_yet')
    return unsupportedTypeText(carried, t);
  return unavailableReasonText(reason, t);
}

/** Images refused because their own switch is off, while the platform's attachments are on: the
 *  administrator has not turned on images, and what a message can carry instead. */
function imagesTurnedOffText(
  available: readonly AttachmentCategory[] | undefined,
  t: Translate,
): string {
  return (
    t(
      '平台管理员还没打开对话里的图片。',
      'A platform administrator has not turned on images in chats yet.',
    ) + carriedNowText(available, t)
  );
}

/** Documents, tables and PDFs refused because their own switch is off (AT4c, design 7.1). */
function documentsTurnedOffText(
  available: readonly AttachmentCategory[] | undefined,
  t: Translate,
): string {
  return (
    t(
      '平台管理员还没打开对话里的文档、表格和 PDF。',
      'A platform administrator has not turned on documents, workbooks and PDFs in chats yet.',
    ) + carriedNowText(available, t)
  );
}

/** Documents, tables and PDFs on a platform with no parser (`not_supported_yet`, design 7.1). */
function documentsNotReadText(
  available: readonly AttachmentCategory[] | undefined,
  t: Translate,
): string {
  return (
    t(
      '这个平台还读不了文档、表格和 PDF。',
      'This platform does not read documents, workbooks and PDFs yet.',
    ) + carriedNowText(available, t)
  );
}

function unsupportedTypeText(
  available: readonly AttachmentCategory[] | undefined,
  t: Translate,
): string {
  return (
    t('这种文件暂不支持。', 'This kind of file is not supported yet.') +
    carriedNowText(available, t)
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

/** What reading a document, a table or a PDF found (`summary`, AT4), in a few words beside its
 *  size: a PDF's pages — and that it has no text to read, a scan (AT5 reads those) — a table's
 *  worksheets and rows, a document's lines. `null` for text and images, and before it was read. */
export function attachmentContentsText(attachment: AttachmentWire, t: Translate): string | null {
  const summary = attachment.summary;
  if (summary === null) return null;
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  switch (attachment.category) {
    case 'pdf': {
      if (summary.pages === null) return null;
      const pages = t(`${summary.pages} 页`, count(summary.pages, 'page', 'pages'));
      return summary.chars === 0
        ? t(
            `${pages}，没有能读的文字（扫描件还不读）`,
            `${pages}, no text to read (scans are not read yet)`,
          )
        : pages;
    }
    case 'table':
      if (summary.sheets === null || summary.rows === null) return null;
      return t(
        `${summary.sheets} 个工作表，共 ${summary.rows} 行`,
        `${count(summary.sheets, 'worksheet', 'worksheets')}, ${count(summary.rows, 'row', 'rows')}`,
      );
    case 'document':
      if (summary.lines === null) return null;
      return t(`${summary.lines} 行`, count(summary.lines, 'line', 'lines'));
    case 'text':
    case 'image':
      return null;
  }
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
  /** The categories the caller may upload now (`availableCategories` of the page's limits): a
   *  refused kind says what a message can carry instead. Left out, it says nothing of that. */
  available?: readonly AttachmentCategory[],
): string {
  const number = (key: string): number | undefined => {
    const value = details?.[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  };
  switch (code) {
    case 'unsupported_type': {
      // The kernel names the category when a category's own switch is off (images; documents,
      // tables and PDFs) or the platform does not read it; the platform's switch gives `reason`
      // without one.
      const category = typeof details?.category === 'string' ? details.category : undefined;
      if (details?.reason === 'turned_off') {
        return category === 'image'
          ? imagesTurnedOffText(available, t)
          : isParsedCategory(category)
            ? documentsTurnedOffText(available, t)
            : unavailableReasonText('turned_off', t);
      }
      if (details?.reason === 'not_supported_yet' && isParsedCategory(category)) {
        return documentsNotReadText(available, t);
      }
      return unsupportedTypeText(available, t);
    }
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
        '工作区的附件空间满了。先移除旧附件；要调大空间，需要所有者在「模型与配额」里改。',
        'The workspace’s space for attachments is full. An owner can raise it under Models & quotas, or remove older attachments first.',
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

/** Why a file could not be read (`parse_failed`'s `reason`, AT4c, design §9 D-P8), and what to do
 *  next. */
export function failureReasonText(reason: AttachmentFailureReason, t: Translate): string {
  switch (reason) {
    case 'damaged':
      return t(
        '文件损坏了，或者不是扩展名说的那种文件（比如改了扩展名的 .doc、带宏的工作簿）。用做它的程序另存一份再传。',
        'The file is damaged, or not the kind its extension says (a renamed .doc, or a workbook with macros, say). Save it again from the program that made it and upload that.',
      );
    case 'over_limit':
      return t(
        '文件比平台能读的多（页数、工作表或文字）。拆成几份再传。',
        'The file holds more than the platform reads (pages, worksheets or text). Split it and upload the parts.',
      );
    case 'timed_out':
      return t(
        '读这个文件用的时间太长了。过一会儿再传一次，或者拆小一些。',
        'Reading this file took too long. Upload it again later, or split it.',
      );
    case 'unavailable':
      return t(
        '平台很长时间都没能读这个文件（读文件的服务不在）。过一会儿再传一次。',
        'The platform could not read this file for a long while (the service that reads files was not there). Upload it again later.',
      );
  }
}

/** Why a checked file was refused or could not be read — the reason when the platform kept one —
 *  with where in it when the check says. */
export function attachmentRefusalText(error: AttachmentErrorWire, t: Translate): string {
  const text =
    error.code === 'parse_failed' && error.reason !== null
      ? failureReasonText(error.reason, t)
      : attachmentErrorText(error.code, undefined, t);
  const where = refusalLocationText(error, t);
  return where === null ? text : t(`${text}（${where}）`, `${text} (${where})`);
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
    case 'rows': {
      // A worksheet named by its place (`#<n>`) — a refusal's location always, a read's when its
      // name is not shown (design 7.4) — reads as its place, never as a name in quotes.
      const ref = readAttachmentSheetRef(locator.sheet);
      const rows = span(locator.from, locator.to);
      const rowsEn = `${locator.from === locator.to ? 'row' : 'rows'} ${rows}`;
      if (ref.kind === 'ordinal' && ref.ordinal !== null) {
        return t(`第 ${ref.ordinal} 个工作表第 ${rows} 行`, `sheet no. ${ref.ordinal}, ${rowsEn}`);
      }
      return t(`工作表「${locator.sheet}」第 ${rows} 行`, `sheet “${locator.sheet}”, ${rowsEn}`);
    }
  }
}

/** Where a part begins — its first line, page or sheet row — for reading on. A read is capped by
 *  characters, so it may stop short of the `next` it was offered: the label names only its start
 *  (UX review of #1776). */
export function locatorStartText(locator: AttachmentLocator, t: Translate): string {
  if (locator.kind === 'whole') return t('开头', 'the start');
  return locatorText({ ...locator, to: locator.from }, t);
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

/** The parser's name in `platform_status`' `health` (its compose service): the kernel lists it only
 *  where one is configured (docs/attachment-parser-design-2026-12-11.md 7.6). */
export const ATTACHMENT_PARSER_SERVICE = 'attachment-parser';

/** The one line beside the parser's health chip that says what its state means for files (the
 *  kernel's `detail` is a hover only): down is not a refusal — documents, workbooks and PDFs are
 *  still taken and wait for it (design 7.1) — and unknown is the time before the kernel's first
 *  probe. `null` when it is healthy. */
export function attachmentParserHealthNote(
  status: ServiceHealthWire['status'],
  t: Translate,
): string | null {
  switch (status) {
    case 'down':
    case 'degraded':
      return t(
        '（文档、表格和 PDF 照常收下，等它恢复；上传半小时后还没读的记为没读成，可以重传）',
        '(documents, workbooks and PDFs are still taken and wait for it; one not read half an hour after its upload fails and can be uploaded again)',
      );
    case 'unknown':
      return t(
        '（内核每 30 秒问它一次，还没问过）',
        '(the kernel asks it every 30 seconds and has not asked yet)',
      );
    default:
      return null;
  }
}

/** One sentence for `platform_status.attachmentProcessing` (design 7.6): how many attachments the
 *  processor's last look found still being read, and how long the oldest had waited by then. A
 *  count and a time, nothing about any one file. */
export function attachmentProcessingText(
  processing: PlatformStatusAttachmentProcessingWire | null,
  t: Translate,
): string {
  if (processing === null) {
    return t(
      '内核还没看过：它启动时看一次，之后每分钟一次。',
      'The kernel has not looked yet: it looks when it starts and every minute after.',
    );
  }
  if (processing.processing === 0) {
    return t('没有在等着读的附件。', 'No attachment is waiting to be read.');
  }
  const waited = formatDuration(processing.oldestCreatedAt, processing.observedAt, t);
  return t(
    `${processing.processing} 个附件在等着读，最早的一个已经等了 ${waited}。`,
    `${processing.processing} attachment(s) waiting to be read; the oldest had waited ${waited}.`,
  );
}
