import {
  ATTACHMENT_LIST_MAX_LIMIT,
  type AttachmentLimitsWire,
  type AttachmentWire,
} from '@nexttime/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ListEnvelope } from '../../hooks/useCapability.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { WsClient } from '../../lib/ws-client.js';

/** At most this many pages of a chat's files are read; a chat with more shows the newest read. */
const MAX_PAGES = 20;

export interface ChatAttachments {
  /** Off when the page has no way to upload (no transport) — nothing is read or shown. */
  readonly enabled: boolean;
  /** Every file of the chat the reader may see, oldest first (upload order). */
  readonly list: readonly AttachmentWire[];
  readonly byId: ReadonlyMap<string, AttachmentWire>;
  /** Files by the message that carried them. */
  readonly byMessage: ReadonlyMap<string, readonly AttachmentWire[]>;
  /** `get_attachment_limits`, `null` until read or when it could not be. */
  readonly limits: AttachmentLimitsWire | null;
  /** Why the list or the limits could not be read, when they could not. */
  readonly loadError: unknown | null;
  /** Takes in a file as an answer, a push or a removal returned it. */
  readonly upsert: (attachment: AttachmentWire) => void;
  /** Reads the limits again (the workspace's used bytes move with every upload and removal). */
  readonly reloadLimits: () => void;
}

/**
 * components/chat/useChatAttachments (C-005): the files of one chat — `list_chat_attachments`,
 * every page, then kept current by the chat's `chat.attachment` pushes and by what an upload or a
 * removal answers; read again after a reconnect, which does not replay missed pushes. Also the
 * limits an upload and a message are held to (`get_attachment_limits`).
 *
 * The list is what the reader may see: the uploader's own, every reader's of the chat, and a
 * workspace owner's (metadata only — `read_attachment` and the download stay the uploader's).
 */
export function useChatAttachments(
  http: CapabilityCaller,
  client: WsClient,
  chatId: string,
  enabled: boolean,
): ChatAttachments {
  const [byId, setById] = useState<ReadonlyMap<string, AttachmentWire>>(() => new Map());
  const [limits, setLimits] = useState<AttachmentLimitsWire | null>(null);
  const [loadError, setLoadError] = useState<unknown | null>(null);
  const generation = useRef(0);
  // Both reads wait for the reader's role (every role may make them today; the registry decides).
  const can = useRoleCan(http);

  const upsert = useCallback(
    (attachment: AttachmentWire) => {
      if (attachment.chatId !== chatId) return;
      setById((current) => {
        // An upload's answer can land after the push that it became ready: keep the later state.
        const known = current.get(attachment.id);
        if (known !== undefined && isNewer(known, attachment)) return current;
        const next = new Map(current);
        next.set(attachment.id, attachment);
        return next;
      });
    },
    [chatId],
  );

  const readLimits = useCallback(async () => {
    if (can('get_attachment_limits') !== true) return;
    try {
      setLimits(await http.call<AttachmentLimitsWire>('get_attachment_limits', {}));
    } catch (err) {
      setLoadError(err);
    }
  }, [http, can]);

  // Stable, so a page may read the limits again from an effect (when the model changes, AT3).
  const reloadLimits = useCallback(() => void readLimits(), [readLimits]);

  const readList = useCallback(async () => {
    if (can('list_chat_attachments') !== true) return;
    const mine = ++generation.current;
    const read = new Map<string, AttachmentWire>();
    let cursor: string | undefined;
    try {
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const envelope: ListEnvelope<AttachmentWire> = await http.call('list_chat_attachments', {
          chatId,
          limit: ATTACHMENT_LIST_MAX_LIMIT,
          ...(cursor === undefined ? {} : { cursor }),
        });
        for (const attachment of envelope.items) read.set(attachment.id, attachment);
        cursor = envelope.nextCursor ?? undefined;
        if (cursor === undefined) break;
      }
    } catch (err) {
      if (mine === generation.current) setLoadError(err);
      return;
    }
    if (mine !== generation.current) return;
    setLoadError(null);
    // A push that came while the pages were read is newer than the page it is on.
    setById((current) => {
      const next = new Map(read);
      for (const [id, attachment] of current) {
        const listed = next.get(id);
        if (listed === undefined || isNewer(attachment, listed)) next.set(id, attachment);
      }
      return next;
    });
  }, [http, chatId, can]);

  useEffect(() => {
    setById(new Map());
    setLimits(null);
    setLoadError(null);
    if (!enabled) return;
    void readList();
    void readLimits();
    const offPush = client.onChatAttachment((event) => {
      if (event.chatId === chatId) upsert(event.attachment);
    });
    const offResync = client.onResynced(() => {
      void readList();
    });
    return () => {
      generation.current += 1;
      offPush();
      offResync();
    };
  }, [enabled, client, chatId, readList, readLimits, upsert]);

  const list = useMemo(
    () =>
      [...byId.values()].sort((a, b) =>
        a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt < b.createdAt ? -1 : 1,
      ),
    [byId],
  );
  const byMessage = useMemo(() => {
    const grouped = new Map<string, AttachmentWire[]>();
    for (const attachment of list) {
      if (attachment.messageId === null) continue;
      const group = grouped.get(attachment.messageId) ?? [];
      group.push(attachment);
      grouped.set(attachment.messageId, group);
    }
    return grouped;
  }, [list]);

  return {
    enabled,
    list,
    byId,
    byMessage,
    limits,
    loadError,
    upsert,
    reloadLimits,
  };
}

/** Whether `a` is a later state of the same file than `b`: a file only moves forward (processing
 *  → ready → carried → removed/expired, or to refused), so the one further along is newer. */
function isNewer(a: AttachmentWire, b: AttachmentWire): boolean {
  return progress(a) > progress(b);
}

function progress(attachment: AttachmentWire): number {
  switch (attachment.status) {
    case 'processing':
      return attachment.stage === 'parsing' ? 1 : 0;
    case 'ready':
      return attachment.messageId === null ? 2 : 3;
    case 'rejected':
    case 'failed':
      return 4;
    case 'removed':
    case 'expired':
      return 5;
  }
}
