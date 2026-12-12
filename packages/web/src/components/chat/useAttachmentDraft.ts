import type { AttachmentCategory, AttachmentWire } from '@nexttime/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import {
  type AttachmentTransport,
  attachmentErrorText,
  availableCategories,
  isAttachmentErrorCode,
  messageTooLargeText,
  preflightFile,
} from '../../lib/attachments.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { errorToastText } from '../../lib/errors.js';
import { HttpError, isAbortError } from '../../lib/http-client.js';
import type { Translate } from '../../lib/i18n.js';
import type { ChatAttachments } from './useChatAttachments.js';

/** One file in the message box: being uploaded, refused by the page before it left, or one of the
 *  chat's files (checked, ready, or refused once checked). */
export type DraftFile =
  | {
      readonly kind: 'uploading';
      readonly key: string;
      readonly filename: string;
      readonly sizeBytes: number;
    }
  | {
      readonly kind: 'refused';
      readonly key: string;
      readonly filename: string;
      readonly sizeBytes: number;
      readonly text: string;
    }
  | { readonly kind: 'attachment'; readonly key: string; readonly attachment: AttachmentWire };

export interface AttachmentDraft {
  readonly files: readonly DraftFile[];
  /** The ready files the next message carries. */
  readonly readyIds: readonly string[];
  /** A file is still being uploaded or checked: sending now would leave it out. */
  readonly waiting: boolean;
  /** Takes picked or dropped files: each is checked by the page, then uploaded. */
  readonly add: (files: readonly File[]) => void;
  /** 「不带上」: cancels an upload, forgets a refusal, removes a ready file; a file still being
   *  checked is removed once it is ready. */
  readonly leaveOut: (file: DraftFile) => void;
  /** The message carrying `ids` went out: they leave the box (their push follows). */
  readonly sent: (ids: readonly string[]) => void;
}

interface LocalFile {
  readonly key: string;
  readonly filename: string;
  readonly sizeBytes: number;
  readonly controller: AbortController | null;
  readonly refusal: string | null;
}

/**
 * components/chat/useAttachmentDraft (C-005): the files the message being written will carry.
 *
 * What is in the box: uploads under way; files the page refused before sending a byte (with
 * why); and the reader's own files of this chat that no message carries yet and that are being
 * checked or are ready — so a reload, or another tab, finds them again. A file refused once
 * checked stays (with why) until left out, but only in the page that uploaded it.
 *
 * Leaving a ready file out removes it (`remove_attachment`): nothing else would ever use it, and it
 * holds the workspace's space. One still being checked cannot be removed yet (409); it is hidden
 * at once and removed when its push says it is ready.
 */
export function useAttachmentDraft(
  http: CapabilityCaller,
  transport: AttachmentTransport | undefined,
  chatId: string,
  viewerId: string | null,
  chatAttachments: ChatAttachments,
  t: Translate,
  notify: (tone: 'ok' | 'info' | 'danger', text: string) => void,
): AttachmentDraft {
  const [local, setLocal] = useState<readonly LocalFile[]>([]);
  // Ids uploaded by this page: a refusal shows only here.
  const [uploaded, setUploaded] = useState<ReadonlySet<string>>(() => new Set());
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const [discarding, setDiscarding] = useState<ReadonlySet<string>>(() => new Set());
  const [sentIds, setSentIds] = useState<ReadonlySet<string>>(() => new Set());
  const nextKey = useRef(0);
  const { byId, limits, upsert, reloadLimits } = chatAttachments;
  const can = useRoleCan(http);

  // Uploads still under way when the page goes are cancelled. (Another chat is another page:
  // `ChatPage` is keyed by its chat, so the box starts empty there.)
  const localRef = useRef(local);
  localRef.current = local;
  useEffect(
    () => () => {
      for (const file of localRef.current) file.controller?.abort();
    },
    [],
  );

  const remove = useCallback(
    async (attachmentId: string) => {
      if (can('remove_attachment') === false) return;
      try {
        upsert(await http.call<AttachmentWire>('remove_attachment', { attachmentId }));
        reloadLimits();
      } catch (err) {
        setHidden((current) => without(current, attachmentId));
        notify('danger', errorToastText(err, t));
      }
    },
    [http, can, upsert, reloadLimits, notify, t],
  );

  // One left out while it was checked is removed once it is ready; refused, it is just gone.
  useEffect(() => {
    for (const id of discarding) {
      const attachment = byId.get(id);
      if (attachment === undefined || attachment.status === 'processing') continue;
      setDiscarding((current) => without(current, id));
      if (attachment.status === 'ready' && attachment.messageId === null) void remove(id);
    }
  }, [byId, discarding, remove]);

  const upload = useCallback(
    async (file: File, key: string, controller: AbortController) => {
      if (transport === undefined) return;
      try {
        const result = await transport.uploadAttachment(chatId, file, file.name, controller.signal);
        upsert(result.attachment);
        setUploaded((current) => new Set(current).add(result.attachment.id));
        setHidden((current) => without(current, result.attachment.id));
        setLocal((current) => current.filter((entry) => entry.key !== key));
        reloadLimits();
        if (result.duplicate) {
          notify(
            'info',
            result.attachment.messageId === null
              ? t('这个文件刚才已经上传过。', 'This file was uploaded a moment ago already.')
              : t(
                  '这个文件已经随前面的消息发过了，智能体之后的回合都能读到它。',
                  'This file went out with an earlier message already; the agent can read it in every later turn.',
                ),
          );
        }
      } catch (err) {
        if (isAbortError(err)) return;
        setLocal((current) =>
          current.map((entry) =>
            entry.key === key
              ? {
                  ...entry,
                  controller: null,
                  refusal: uploadRefusalText(
                    err,
                    t,
                    limits === null ? undefined : availableCategories(limits),
                  ),
                }
              : entry,
          ),
        );
      }
    },
    [transport, chatId, upsert, reloadLimits, notify, t, limits],
  );

  const draftAttachments = useMemo(() => {
    // The push that a file is being checked can land before its upload's answer: until the answer
    // names it, the upload's card stands for it, so the same file never shows twice.
    const inFlight = new Set(
      local
        .filter((entry) => entry.refusal === null)
        .map((entry) => sameFileKey(entry.filename, entry.sizeBytes)),
    );
    const files: AttachmentWire[] = [];
    for (const attachment of chatAttachments.list) {
      if (attachment.uploadedBy !== viewerId || attachment.messageId !== null) continue;
      if (hidden.has(attachment.id) || sentIds.has(attachment.id)) continue;
      if (inFlight.has(sameFileKey(attachment.filename, attachment.sizeBytes))) continue;
      const live = attachment.status === 'processing' || attachment.status === 'ready';
      const refusedHere =
        (attachment.status === 'rejected' || attachment.status === 'failed') &&
        uploaded.has(attachment.id);
      if (live || refusedHere) files.push(attachment);
    }
    return files;
  }, [chatAttachments.list, viewerId, hidden, sentIds, uploaded, local]);

  const files = useMemo<readonly DraftFile[]>(
    () => [
      ...draftAttachments.map(
        (attachment): DraftFile => ({ kind: 'attachment', key: attachment.id, attachment }),
      ),
      ...local.map(
        (entry): DraftFile =>
          entry.refusal === null
            ? {
                kind: 'uploading',
                key: entry.key,
                filename: entry.filename,
                sizeBytes: entry.sizeBytes,
              }
            : {
                kind: 'refused',
                key: entry.key,
                filename: entry.filename,
                sizeBytes: entry.sizeBytes,
                text: entry.refusal,
              },
      ),
    ],
    [draftAttachments, local],
  );

  const add = useCallback(
    (picked: readonly File[]) => {
      if (transport === undefined || limits === null || picked.length === 0) return;
      const counted = files.filter((file) => file.kind !== 'refused').length;
      const room = Math.max(0, limits.limits.maxFilesPerMessage - counted);
      // The message's files together are held to `maxBytesPerMessage` too (`send_chat_message`
      // answers `too_large`): the ones the box would send, and each new one as it is taken.
      let bytes = files.reduce((sum, file) => sum + carriedBytes(file), 0);
      const entries: LocalFile[] = [];
      const starts: { file: File; key: string; controller: AbortController }[] = [];
      picked.forEach((file, index) => {
        const key = `local-${nextKey.current++}`;
        const refusal =
          index >= room
            ? attachmentErrorText(
                'too_many_files',
                { maxFilesPerMessage: limits.limits.maxFilesPerMessage },
                t,
              )
            : (preflightFile(file, limits, t)?.text ??
              (bytes + file.size > limits.limits.maxBytesPerMessage
                ? messageTooLargeText(limits.limits.maxBytesPerMessage, t)
                : null));
        if (refusal !== null) {
          entries.push({
            key,
            filename: file.name,
            sizeBytes: file.size,
            controller: null,
            refusal,
          });
          return;
        }
        bytes += file.size;
        const controller = new AbortController();
        entries.push({ key, filename: file.name, sizeBytes: file.size, controller, refusal: null });
        starts.push({ file, key, controller });
      });
      setLocal((current) => [...current, ...entries]);
      for (const start of starts) void upload(start.file, start.key, start.controller);
    },
    [transport, limits, files, upload, t],
  );

  const leaveOut = useCallback(
    (file: DraftFile) => {
      if (file.kind !== 'attachment') {
        const entry = local.find((candidate) => candidate.key === file.key);
        entry?.controller?.abort();
        setLocal((current) => current.filter((candidate) => candidate.key !== file.key));
        return;
      }
      const { attachment } = file;
      setHidden((current) => new Set(current).add(attachment.id));
      if (attachment.status === 'ready') void remove(attachment.id);
      else if (attachment.status === 'processing') {
        setDiscarding((current) => new Set(current).add(attachment.id));
      }
    },
    [local, remove],
  );

  const sent = useCallback((ids: readonly string[]) => {
    setSentIds((current) => {
      const next = new Set(current);
      for (const id of ids) next.add(id);
      return next;
    });
    // A file refused in this page goes with the message it was meant for.
    setLocal((current) => current.filter((entry) => entry.refusal === null));
    setUploaded(new Set());
  }, []);

  const readyIds = useMemo(
    () =>
      draftAttachments
        .filter((attachment) => attachment.status === 'ready')
        .map((attachment) => attachment.id),
    [draftAttachments],
  );
  const waiting = files.some(
    (file) =>
      file.kind === 'uploading' ||
      (file.kind === 'attachment' && file.attachment.status === 'processing'),
  );

  return { files, readyIds, waiting, add, leaveOut, sent };
}

/** The bytes a file in the box adds to the message: an upload under way, or one of the chat's files
 *  being checked or ready (a refused one goes nowhere). */
function carriedBytes(file: DraftFile): number {
  switch (file.kind) {
    case 'uploading':
      return file.sizeBytes;
    case 'refused':
      return 0;
    case 'attachment':
      return file.attachment.status === 'processing' || file.attachment.status === 'ready'
        ? file.attachment.sizeBytes
        : 0;
  }
}

/** A file as the page and the push can both name it before the upload's answer gives its id. */
function sameFileKey(filename: string, sizeBytes: number): string {
  return `${sizeBytes}:${filename}`;
}

function without(set: ReadonlySet<string>, id: string): ReadonlySet<string> {
  if (!set.has(id)) return set;
  const next = new Set(set);
  next.delete(id);
  return next;
}

/** Why an upload was refused, in the person's words: the contract's own sentence for an
 *  attachment code, the file name's for a name that cannot be kept, else the generic line.
 *  `available`: the categories the page may upload now, so a refused kind says what can go. */
export function uploadRefusalText(
  err: unknown,
  t: Translate,
  available?: readonly AttachmentCategory[],
): string {
  if (err instanceof HttpError && err.kind === 'capability_error' && err.code !== undefined) {
    if (isAttachmentErrorCode(err.code)) {
      return attachmentErrorText(err.code, err.details, t, available);
    }
    switch (err.code) {
      case 'credentials_in_text':
        return t(
          '文件名里像是有密钥或密码，什么也没有保存。改个名字再传。',
          'The file name looks like it holds a key or a password; nothing was kept. Rename the file and upload it again.',
        );
      case 'redacted_text_submitted':
        return t(
          '文件名里有遮罩标记（像是从别处复制来的），什么也没有保存。改个名字再传。',
          'The file name holds a masking mark (it looks copied from elsewhere); nothing was kept. Rename the file and upload it again.',
        );
      case 'invalid_params':
        return t(
          '这个文件名用不了（太长，或带看不见的控制字符）。改个名字再传。',
          'This file name cannot be used (too long, or it holds invisible control characters). Rename the file and upload it again.',
        );
      case 'chat_archived':
        return t(
          '对话已归档，不能再加文件。先恢复对话。',
          'The chat is archived; no files can be added. Restore it first.',
        );
    }
  }
  return errorToastText(err, t);
}
