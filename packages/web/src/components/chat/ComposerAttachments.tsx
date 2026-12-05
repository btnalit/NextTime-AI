import type { AttachmentLimitsWire, AttachmentWire } from '@nexttime/shared';
import { type ChangeEvent, useId, useRef } from 'react';
import {
  acceptedExtensions,
  attachmentErrorText,
  attachmentStatusText,
  attachmentStatusTone,
  formatFileSize,
  refusalLocationText,
  unavailableReasonText,
  uploadsUnavailableReason,
} from '../../lib/attachments.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { Button } from '../kit/button.js';
import { Icon } from '../kit/icon.js';
import type { AttachmentDraft, DraftFile } from './useAttachmentDraft.js';

export interface AttachFileButtonProps {
  readonly limits: AttachmentLimitsWire | null;
  /** The limits could not be read. */
  readonly limitsFailed: boolean;
  /** The message box is closed (a Turn running, a send in flight, the chat archived). */
  readonly disabled: boolean;
  readonly onPick: (files: readonly File[]) => void;
}

/**
 * components/chat/ComposerAttachments `AttachFileButton` (C-005): 附加文件, beside the send
 * button. The picker offers the kinds of file the caller may upload now; when none can be, the
 * button stays grey and says why (the platform switch off, or none of the kinds supported yet).
 *
 * Grey for a reason is `aria-disabled`, not `disabled` (UX acceptance of #1733): a disabled button
 * takes no pointer and no focus, so its `title` reached neither a hover nor a screen reader. This
 * one still takes both, does nothing when pressed, and its reason is its description. While the
 * limits are being read, and while the box is closed, it is plainly disabled.
 */
export function AttachFileButton({
  limits,
  limitsFailed,
  disabled,
  onPick,
}: AttachFileButtonProps) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const reasonId = useId();
  const unavailable = limits === null ? null : uploadsUnavailableReason(limits);
  const reason =
    limits === null
      ? limitsFailed
        ? t(
            '读不到附件的限制，暂时不能加文件。',
            'Could not read the limits for files; no file can be added now.',
          )
        : t('正在读取附件的限制…', 'Reading the limits for files…')
      : unavailable !== null
        ? unavailableReasonText(unavailable, t)
        : undefined;
  const reading = limits === null && !limitsFailed;
  const blocked = !disabled && !reading && reason !== undefined;

  function picked(event: ChangeEvent<HTMLInputElement>): void {
    const files = Array.from(event.target.files ?? []);
    // The same file picked again after it was left out is a new pick.
    event.target.value = '';
    if (files.length > 0) onPick(files);
  }

  return (
    <>
      <input
        ref={input}
        type="file"
        multiple
        className="visually-hidden"
        tabIndex={-1}
        aria-hidden
        accept={limits === null ? undefined : acceptedExtensions(limits)}
        onChange={picked}
        data-testid="composer-file-input"
      />
      <Button
        variant="ghost"
        size="s"
        className={blocked ? 'composer-attach-unavailable' : undefined}
        aria-label={t('附加文件', 'Attach files')}
        title={reason ?? t('附加文件', 'Attach files')}
        disabled={disabled || reading}
        aria-disabled={blocked || undefined}
        aria-describedby={blocked ? reasonId : undefined}
        onClick={() => {
          if (!blocked) input.current?.click();
        }}
        data-testid="composer-attach"
      >
        <Icon name="paperclip" />
      </Button>
      {blocked ? (
        <span id={reasonId} className="visually-hidden" data-testid="composer-attach-reason">
          {reason}
        </span>
      ) : null}
    </>
  );
}

export interface DraftFilesProps {
  readonly draft: AttachmentDraft;
  /** The message box holds no text: a message carries files only with a sentence. */
  readonly textEmpty: boolean;
}

/**
 * components/chat/ComposerAttachments `DraftFiles` (C-005): the files the message being written
 * carries, above the box — each with its state and 「不带上」 — and what still holds the send.
 */
export function DraftFiles({ draft, textEmpty }: DraftFilesProps) {
  const t = useT();
  if (draft.files.length === 0) return null;
  const hint = draft.waiting
    ? t(
        '等文件检查完再发送：没检查完的文件不会随消息发出。',
        'Wait until the files are checked before sending: a file still being checked would not go with the message.',
      )
    : draft.readyIds.length > 0 && textEmpty
      ? t(
          '写一句话告诉智能体要拿这些文件做什么，再发送。',
          'Write a sentence telling the agent what to do with these files, then send.',
        )
      : null;
  return (
    <div className="composer-files" data-testid="composer-files">
      <ul className="composer-file-list">
        {draft.files.map((file) => (
          <DraftFileChip key={file.key} file={file} onLeaveOut={() => draft.leaveOut(file)} />
        ))}
      </ul>
      {hint !== null ? (
        <p className="composer-files-hint" data-testid="composer-files-hint">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

function DraftFileChip({ file, onLeaveOut }: { file: DraftFile; onLeaveOut: () => void }) {
  const t = useT();
  const view = draftFileView(file, t);
  return (
    <li className="composer-file" data-status={view.status} data-testid="composer-file">
      <Icon name="paperclip" size="s" />
      <span className="composer-file-name" title={view.filename}>
        {view.filename}
      </span>
      <span className="composer-file-size">{formatFileSize(view.sizeBytes)}</span>
      <span className={`chip chip-s chip-${view.tone}`} data-testid="composer-file-status">
        {view.statusText}
      </span>
      <Button
        variant="ghost"
        size="s"
        onClick={onLeaveOut}
        aria-label={t(`不带上 ${view.filename}`, `Leave out ${view.filename}`)}
        data-testid="composer-file-leave-out"
      >
        {t('不带上', 'Leave out')}
      </Button>
      {view.why !== null ? (
        <p className="composer-file-why" data-testid="composer-file-why">
          {view.why}
        </p>
      ) : null}
    </li>
  );
}

interface DraftFileView {
  readonly filename: string;
  readonly sizeBytes: number;
  readonly status: string;
  readonly statusText: string;
  readonly tone: 'neutral' | 'ok' | 'warn' | 'danger';
  readonly why: string | null;
}

function draftFileView(file: DraftFile, t: Translate): DraftFileView {
  switch (file.kind) {
    case 'uploading':
      return {
        filename: file.filename,
        sizeBytes: file.sizeBytes,
        status: 'uploading',
        statusText: t('上传中', 'Uploading'),
        tone: 'neutral',
        why: null,
      };
    case 'refused':
      return {
        filename: file.filename,
        sizeBytes: file.sizeBytes,
        status: 'not_uploaded',
        statusText: t('没传上', 'Not uploaded'),
        tone: 'danger',
        why: file.text,
      };
    case 'attachment':
      return {
        filename: file.attachment.filename,
        sizeBytes: file.attachment.sizeBytes,
        status: file.attachment.status,
        statusText: attachmentStatusText(file.attachment, t),
        tone: attachmentStatusTone(file.attachment),
        why: refusedWhy(file.attachment, t),
      };
  }
}

/** Why a checked file was refused, with where in it when the check says. */
export function refusedWhy(attachment: AttachmentWire, t: Translate): string | null {
  if (attachment.error === null) return null;
  const text = attachmentErrorText(attachment.error.code, undefined, t);
  const where = refusalLocationText(attachment.error, t);
  return where === null ? text : t(`${text}（${where}）`, `${text} (${where})`);
}
