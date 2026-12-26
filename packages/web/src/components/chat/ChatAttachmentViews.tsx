import type { AttachmentWire, UsedAttachmentWire } from '@nexttime/shared';
import { useId, useState } from 'react';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import {
  type AttachmentTransport,
  attachmentContentsText,
  attachmentStatusText,
  attachmentStatusTone,
  formatFileSize,
  imageDimensionsText,
  usedAttachmentText,
} from '../../lib/attachments.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { formatDateTime } from '../../lib/format.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { Button } from '../kit/button.js';
import { Confirm } from '../kit/confirm.js';
import { Icon } from '../kit/icon.js';
import { InfoTip } from '../kit/info-tip.js';
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '../kit/sheet.js';
import { AttachmentPreview } from './AttachmentPreview.js';
import { AttachmentThumbnail } from './AttachmentThumbnail.js';
import { refusedWhy } from './ComposerAttachments.js';

/**
 * components/chat/ChatAttachmentViews (C-005): a chat's files where they were sent — under the
 * message that carried them, in the 附件 sheet, and the line under a Turn that says which ones its
 * agent read.
 *
 * The original downloads only for its uploader (the kernel answers anyone else 403, a workspace
 * owner included), and only once it is ready (409 while it is checked, or once refused), so only
 * then do they get the link — and only signed in with an account: a download is a plain navigation,
 * which an API-key sign-in has no credential for. A removed or expired file keeps its place under
 * the message it went with, as 「已移除」/「已过期」: the message still says it carried a file.
 * An image (AT3) is also drawn small above its name where its name is a download link, and its
 * width × height follow its size.
 */

export interface MessageFilesProps {
  readonly attachments: readonly AttachmentWire[];
  readonly viewerId: string | null;
  readonly transport: AttachmentTransport;
}

/** The files one message carried, under it. */
export function MessageFiles({ attachments, viewerId, transport }: MessageFilesProps) {
  const t = useT();
  if (attachments.length === 0) return null;
  return (
    <ul className="message-files" data-testid="message-files" aria-label={t('附件', 'Files')}>
      {attachments.map((attachment) => {
        const gone = attachment.status === 'removed' || attachment.status === 'expired';
        const thumbnail = gone ? null : thumbnailUrl(attachment, viewerId, transport);
        // Beside its size: an image's width × height; what a document, table or PDF holds (AT4d).
        const dimensions =
          attachment.category === 'image'
            ? imageDimensionsText(attachment)
            : attachmentContentsText(attachment, t);
        return (
          <li
            key={attachment.id}
            className="message-file"
            data-status={attachment.status}
            data-kind={thumbnail !== null ? 'image' : undefined}
            data-testid="message-file"
          >
            {/* The picture only shows which image it is; its name beside it is the download. */}
            {thumbnail !== null ? (
              <span className="message-file-thumb" data-testid="message-file-thumb">
                <AttachmentThumbnail attachment={attachment} url={thumbnail} size="message" />
              </span>
            ) : null}
            <Icon name="paperclip" size="s" />
            {gone ? (
              <span className="message-file-gone">
                {attachment.status === 'removed'
                  ? t('已移除的文件', 'A removed file')
                  : t('已过期的文件', 'An expired file')}
              </span>
            ) : (
              <>
                <FileName attachment={attachment} viewerId={viewerId} transport={transport} t={t} />
                <span className="message-file-size">
                  {formatFileSize(attachment.sizeBytes)}
                  {dimensions !== null ? ` · ${dimensions}` : ''}
                </span>
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Where an image is drawn from: the address its original downloads at, for the viewer who may
 *  download it now (`FileName`'s own rule); `null` for any other file. */
export function thumbnailUrl(
  attachment: AttachmentWire,
  viewerId: string | null,
  transport: AttachmentTransport,
): string | null {
  if (attachment.category !== 'image' || attachment.status !== 'ready') return null;
  if (attachment.uploadedBy !== viewerId) return null;
  return transport.attachmentContentUrl(attachment.id);
}

function FileName({
  attachment,
  viewerId,
  transport,
  t,
}: {
  attachment: AttachmentWire;
  viewerId: string | null;
  transport: AttachmentTransport;
  t: Translate;
}) {
  const mine = attachment.uploadedBy === viewerId;
  const url =
    mine && attachment.status === 'ready' ? transport.attachmentContentUrl(attachment.id) : null;
  if (url !== null) {
    return (
      <a
        className="message-file-name link-inline"
        href={url}
        download={attachment.filename}
        title={t(`下载 ${attachment.filename}`, `Download ${attachment.filename}`)}
        data-testid="message-file-download"
      >
        {attachment.filename}
      </a>
    );
  }
  // Not ready, the state beside it says why; ready but no link, this sign-in cannot download.
  const why = !mine
    ? t('只有上传人能下载', 'Only its uploader can download it')
    : attachment.status === 'ready'
      ? t('用账号登录控制台才能下载', 'Sign in to the console with an account to download it')
      : null;
  const name = (
    <span className="message-file-name" title={attachment.filename}>
      {attachment.filename}
    </span>
  );
  if (why === null) return name;
  return (
    <>
      {name}
      <InfoTip topic={attachment.filename} className="message-file-why">
        {why}
      </InfoTip>
    </>
  );
}

/** 「读取了 …」: the files a Turn's agent read, and which parts when not the whole. */
export function TurnReadFiles({ used }: { readonly used: readonly UsedAttachmentWire[] }) {
  const t = useT();
  if (used.length === 0) return null;
  const names = used.map((entry) => usedAttachmentText(entry, t));
  return (
    <p className="turn-read-files" data-testid="turn-read-files">
      <Icon name="paperclip" size="s" />
      <span>{t(`读取了 ${names.join('、')}`, `Read ${names.join(', ')}`)}</span>
    </p>
  );
}

export interface ChatFilesSheetProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly http: CapabilityCaller;
  readonly attachments: readonly AttachmentWire[];
  readonly viewerId: string | null;
  /** A workspace owner may remove anyone's file (not read or download it). */
  readonly owner: boolean;
  readonly transport: AttachmentTransport;
  readonly onChanged: (attachment: AttachmentWire) => void;
}

/** 附件: every file of the chat, newest first — with its state, and 移除 for whoever may. */
export function ChatFilesSheet({
  open,
  onOpenChange,
  http,
  attachments,
  viewerId,
  owner,
  transport,
  onChanged,
}: ChatFilesSheetProps) {
  const t = useT();
  const newestFirst = [...attachments].reverse();
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent data-testid="chat-files-sheet">
        <SheetHeader>
          <div className="flex items-center justify-between gap-2">
            <SheetTitle>{t('对话附件', 'Chat files')}</SheetTitle>
            {/* At a phone's width the sheet fills the screen and has no overlay to tap or Esc to
             *  press (UX acceptance of #1733), so an explicit close, as the other sheets have. */}
            <SheetClose asChild>
              <Button variant="ghost" size="s" data-testid="chat-files-close">
                {t('关闭', 'Close')}
              </Button>
            </SheetClose>
          </div>
          <SheetDescription>
            {t(
              '这个对话里传过的文件。智能体只读发出的消息带上的文件，而且只替上传人读；移除后它就再也读不到了。',
              'The files put into this chat. The agent reads only files a sent message carried, and only for their uploader; once removed, it can never read them again.',
            )}
          </SheetDescription>
        </SheetHeader>
        {newestFirst.length === 0 ? (
          <p className="text-3 text-small" data-testid="chat-files-empty">
            {t('这个对话还没有文件。', 'This chat has no files yet.')}
          </p>
        ) : (
          <ul className="chat-files" data-testid="chat-files">
            {newestFirst.map((attachment) => (
              <ChatFileRow
                key={attachment.id}
                http={http}
                attachment={attachment}
                viewerId={viewerId}
                owner={owner}
                transport={transport}
                onChanged={onChanged}
              />
            ))}
          </ul>
        )}
      </SheetContent>
    </Sheet>
  );
}

function ChatFileRow({
  http,
  attachment,
  viewerId,
  owner,
  transport,
  onChanged,
}: {
  http: CapabilityCaller;
  attachment: AttachmentWire;
  viewerId: string | null;
  owner: boolean;
  transport: AttachmentTransport;
  onChanged: (attachment: AttachmentWire) => void;
}) {
  const t = useT();
  const [confirming, setConfirming] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const previewId = useId();
  const can = useRoleCan(http);
  const mine = attachment.uploadedBy === viewerId;
  const gone = attachment.status === 'removed' || attachment.status === 'expired';
  // Only a ready file is removed (`remove_attachment`): one being checked or refused answers 409
  // (a refused one holds no content already).
  const removable = (mine || owner) && attachment.status === 'ready';
  // Its text reads for its uploader alone, once ready (`read_attachment`; anyone else is 403, an
  // owner included). An image has no text until text recognition (AT5), so it offers none.
  const previewable =
    mine &&
    attachment.status === 'ready' &&
    attachment.category !== 'image' &&
    can('read_attachment') !== false;
  const why = refusedWhy(attachment, t);
  const contents = attachmentContentsText(attachment, t);
  return (
    <li className="chat-file" data-status={attachment.status} data-testid="chat-file">
      <div className="chat-file-head">
        <Icon name="paperclip" size="s" />
        {gone ? (
          <span className="chat-file-name">{attachment.filename}</span>
        ) : (
          <FileName attachment={attachment} viewerId={viewerId} transport={transport} t={t} />
        )}
        <span className={`chip chip-s chip-${attachmentStatusTone(attachment)}`}>
          {attachmentStatusText(attachment, t)}
        </span>
      </div>
      <p className="chat-file-meta">
        {formatFileSize(attachment.sizeBytes)}
        {contents !== null ? ` · ${contents}` : ''} ·{' '}
        {mine
          ? t('你上传的', 'Uploaded by you')
          : t('其他成员上传的', 'Uploaded by another member')}{' '}
        · <span data-volatile="">{formatDateTime(attachment.createdAt)}</span>
      </p>
      {why !== null ? <p className="chat-file-why">{why}</p> : null}
      {previewable ? (
        <Button
          variant="ghost"
          size="s"
          aria-expanded={previewing}
          aria-controls={previewing ? previewId : undefined}
          onClick={() => setPreviewing((open) => !open)}
          data-testid="chat-file-preview"
        >
          {previewing ? t('收起', 'Hide') : t('预览', 'Preview')}
        </Button>
      ) : null}
      {previewable && previewing ? (
        <AttachmentPreview http={http} attachment={attachment} id={previewId} />
      ) : null}
      {removable && can('remove_attachment') !== false ? (
        <Confirm
          tier="medium"
          open={confirming}
          onOpenChange={setConfirming}
          danger
          title={t('移除这个文件？', 'Remove this file?')}
          target={attachment.filename}
          impact={[
            t(
              '智能体以后读不到它；已经读过的内容仍在之前的回复里。',
              'The agent can no longer read it; what it read already stays in its earlier replies.',
            ),
            attachment.messageId === null
              ? t('它还没随消息发出。', 'No message has carried it yet.')
              : t(
                  '带过它的消息里会留下「已移除的文件」。',
                  'The message that carried it keeps 「A removed file」 in its place.',
                ),
          ]}
          confirmLabel={t('移除', 'Remove')}
          onConfirm={async () => {
            onChanged(
              await http.call<AttachmentWire>('remove_attachment', {
                attachmentId: attachment.id,
              }),
            );
          }}
          testId="chat-file-remove-confirm"
          anchor={
            <Button
              variant="ghost"
              size="s"
              onClick={() => setConfirming(true)}
              data-testid="chat-file-remove"
            >
              {t('移除', 'Remove')}
            </Button>
          }
        />
      ) : null}
    </li>
  );
}
