import { forgetDraft, loadDraftValue, saveDraftValue } from './drafts.js';
import type { ChatMessage } from './ws-client.js';

/**
 * lib/pending-send (legacy 673): the chat message box's send that has not been answered yet.
 *
 * A send can time out, or lose its socket, after the kernel already took it: the request arrives
 * late (TCP retransmits it once the network is back), runs, and the message turns up in the chat
 * while the page still says it failed. Sending the draft again used to start a second, identical
 * Turn — with its own tool calls and approvals. So every draft gets an `idempotencyKey`: trying
 * the same text again reuses it, and the kernel answers a second try with the first message
 * (`changed: false`) instead of writing another. Editing the text, or a send that went through,
 * gives the next one a new key.
 *
 * Kept next to the draft (`lib/drafts.ts`, same `sessionStorage` rules and scope) so a reload
 * keeps the key too — the restored draft sent again is still the same message.
 *
 * C-005: a message is its text and the files it carries. The kernel answers a second try with the
 * first message only when both are the same (the files as a set), and refuses anything else under
 * the key (`idempotency_key_reused`) — so a file added or left out is a new message, with a new key.
 */
export interface PendingSend {
  /** The text as sent (trimmed). */
  readonly text: string;
  readonly idempotencyKey: string;
  /** The files it carries (`send_chat_message.attachmentIds`), sorted. */
  readonly attachmentIds: readonly string[];
  /** The highest `sequence` the chat showed when this text was first sent: the message, if it
   *  landed, is after it. */
  readonly afterSequence: number;
}

/** 128 random bits as hex. `crypto.getRandomValues`, not `randomUUID`: the console is also served
 *  over plain HTTP on a LAN, where `randomUUID` does not exist. */
export function newIdempotencyKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function storageScope(draftScope: string): string {
  return `${draftScope}#send`;
}

export function loadPendingSend(draftScope: string): PendingSend | null {
  const value = loadDraftValue(storageScope(draftScope));
  if (!value || typeof value !== 'object') return null;
  const { text, idempotencyKey, attachmentIds, afterSequence } = value as Record<string, unknown>;
  if (
    typeof text !== 'string' ||
    typeof idempotencyKey !== 'string' ||
    typeof afterSequence !== 'number'
  ) {
    return null;
  }
  // Kept before messages carried files: it carried none.
  const ids =
    Array.isArray(attachmentIds) && attachmentIds.every((id) => typeof id === 'string')
      ? sortedIds(attachmentIds as string[])
      : [];
  return { text, idempotencyKey, attachmentIds: ids, afterSequence };
}

export function savePendingSend(draftScope: string, pending: PendingSend | null): void {
  if (pending === null) forgetDraft(storageScope(draftScope));
  else saveDraftValue(storageScope(draftScope), pending);
}

/** The send to make for `text` carrying `attachmentIds`: the same key again when it is the message
 *  last tried (the same text and the same files), else a new one counted from the chat as it is
 *  now. */
export function pendingSendFor(
  text: string,
  attachmentIds: readonly string[],
  previous: PendingSend | null,
  messages: readonly ChatMessage[],
): PendingSend {
  const ids = sortedIds(attachmentIds);
  if (previous !== null && isSameSend(previous, text, ids)) return previous;
  return {
    text,
    idempotencyKey: newIdempotencyKey(),
    attachmentIds: ids,
    afterSequence: lastSequence(messages),
  };
}

/** Whether `pending` is the message `text` carrying `attachmentIds` (in any order). */
export function isSameSend(
  pending: PendingSend,
  text: string,
  attachmentIds: readonly string[],
): boolean {
  if (pending.text !== text || pending.attachmentIds.length !== attachmentIds.length) return false;
  const ids = sortedIds(attachmentIds);
  return pending.attachmentIds.every((id, at) => id === ids[at]);
}

function sortedIds(ids: readonly string[]): readonly string[] {
  return [...ids].sort();
}

/** Whether the chat now shows the message `pending` tried to send. */
export function pendingSendLanded(pending: PendingSend, messages: readonly ChatMessage[]): boolean {
  return messages.some(
    (message) =>
      message.role === 'user' &&
      message.sequence > pending.afterSequence &&
      message.text.trim() === pending.text,
  );
}

function lastSequence(messages: readonly ChatMessage[]): number {
  let last = 0;
  for (const message of messages) last = Math.max(last, message.sequence);
  return last;
}
