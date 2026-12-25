import { UNSTORABLE_CHAR, findUnstorableText } from '@nexttime/shared';
import {
  type Dispatch,
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
  type SetStateAction,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { loadDraft, saveDraft } from '../../lib/drafts.js';
import { describeError } from '../../lib/errors.js';
import { addToDraft } from '../../lib/message-copy.js';
import {
  type PendingSend,
  isSameSend,
  loadPendingSend,
  pendingSendFor,
  pendingSendLanded,
  savePendingSend,
} from '../../lib/pending-send.js';
import { type TurnState, isTurnOpen, streamReducer } from '../../lib/streaming-reducer.js';
import {
  type ChatMessage,
  RpcTimeoutError,
  type WsClient,
  WsNotSentError,
} from '../../lib/ws-client.js';

/** Half of a surrogate pair — a high surrogate with no low one after it, or a low one with no
 *  high one before it (the same test as `@nexttime/shared` `storable-text`, legacy 849). */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** C-005: the files the message box holds (`useAttachmentDraft`), as the send needs them. */
export interface ComposerFiles {
  /** The ready files the message carries. */
  readonly ids: readonly string[];
  /** A file is still being uploaded or checked: the send waits for it. */
  readonly waiting: boolean;
  /** The message carrying `ids` went out. */
  readonly sent: (ids: readonly string[]) => void;
}

const NO_FILES: ComposerFiles = { ids: [], waiting: false, sent: () => {} };

export interface ComposerState {
  readonly composerText: string;
  readonly setComposerText: (text: string) => void;
  /** The draft holds U+0000 or half of a surrogate pair (legacy 849), which the kernel refuses to
   *  store (`unstorable_text`). */
  readonly hasUnstorableChar: boolean;
  /** Which of the two the draft holds (U+0000 first), when it holds one. */
  readonly unstorableCharacter: 'nul' | 'lone_surrogate' | undefined;
  /** Legacy 335: takes every U+0000 and every half of a surrogate pair out of the draft, clears the
   *  refusal and returns focus to the box; it does not send — the person checks the message first.
   *  Returns how many it removed. */
  readonly removeUnstorableChars: () => number;
  /** A send or a stop is waiting for its answer. */
  readonly busy: boolean;
  /** A send is waiting for its answer: what is in the box is that message, so it cannot change. */
  readonly sending: boolean;
  /** Legacy 673: the last send got no answer — it timed out, or its connection closed under it —
   *  so it may have gone through. Cleared once the message shows up in the chat, the send is
   *  tried again, or the text is edited. */
  readonly sendUncertain: boolean;
  /** Legacy 673: the box still holds the text of the send that got no answer, so sending it again
   *  reuses that send's key — it cannot come out twice. */
  readonly resendable: boolean;
  /** Legacy 673: sends the draft again (under the same key while `resendable`). */
  readonly resend: () => void;
  /** Batch 13b: puts a text (a quotation, an earlier message) into the box after what is there, and
   *  the cursor behind it. */
  readonly write: (text: string) => void;
  /** Batch 13b: sends an earlier message once more, as a message of its own; the box and its files
   *  are left alone. */
  readonly askAgain: (text: string) => void;
  /** Whether `askAgain(text)` would send: not while another message may still have gone out. */
  readonly canAskAgain: (text: string) => boolean;
  readonly textareaRef: RefObject<HTMLTextAreaElement>;
  readonly handleSubmit: (event: FormEvent<HTMLFormElement>) => void;
  readonly handleComposerKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  readonly handleStop: () => Promise<void>;
}

/**
 * components/chat/useComposer: `ChatPage`'s message box. The human channel has no "is a Turn
 * running" read (S1.8 假设与偏离); the composer starts open and learns of a foreign Turn from
 * `send_chat_message`'s -32010 (`TurnAlreadyRunningError`, surfaced via `setSendError` from the
 * caller). An archived chat is read-only *here* — the kernel does not refuse `send_chat_message` on
 * an archived chat, so this is a client-side rule. While a Turn is open the box takes text (batch
 * 13c) and nothing sends it.
 *
 * Legacy 658: the unsent text is kept under `draftScope` (`lib/drafts.ts`, who is typing in which
 * chat) as it changes, and put back into an empty box when the box opens again for the same scope —
 * after a session expired under it and the person signed in again, or after they left the chat.
 * `null` while the caller is not known yet: nothing is read or kept until it is.
 *
 * Legacy 673: each draft is sent under an idempotency key (`lib/pending-send.ts`), kept until the
 * send is answered. A send that got no answer may still have run, so the key stays: sending the
 * same text again — 「再发一次」 or the send button — reuses it, and the kernel answers with the
 * first message instead of starting a second Turn. When the message turns up in `messages` (the
 * late request ran), the draft and the note go by themselves.
 *
 * C-005: `files` are the box's files. The message carries the ready ones; while one is still being
 * uploaded or checked nothing is sent (it would go without it). The same text with other files is
 * another message, under another key.
 */
export function useComposer(
  client: WsClient,
  chatId: string,
  turnStatus: TurnState['status'],
  archived: boolean,
  setTurn: Dispatch<SetStateAction<TurnState>>,
  setSendError: Dispatch<SetStateAction<unknown | null>>,
  setFollow: (next: boolean) => void,
  draftScope: string | null,
  messages: readonly ChatMessage[],
  files: ComposerFiles = NO_FILES,
): ComposerState {
  const [composerText, setComposerText] = useState('');
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const busy = sending || stopping;
  const [sendUncertain, setSendUncertain] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pending = useRef<PendingSend | null>(null);

  function keepPending(next: PendingSend | null): void {
    pending.current = next;
    if (draftScope !== null) savePendingSend(draftScope, next);
  }

  // One effect, so the first run for a scope restores before anything is kept: keeping the empty
  // box first would throw away the very draft there is to restore. Text typed before the caller
  // was known wins over a stored draft — it is newer — and is kept from then on.
  const restoredFor = useRef<string | null>(null);
  useEffect(() => {
    if (draftScope === null) return;
    if (restoredFor.current !== draftScope) {
      restoredFor.current = draftScope;
      pending.current = loadPendingSend(draftScope);
      const stored = composerText === '' ? loadDraft(draftScope) : null;
      if (stored !== null) {
        setComposerText(stored);
        return;
      }
    }
    saveDraft(draftScope, composerText);
  }, [draftScope, composerText]);

  // Legacy 673: the send that got no answer ran after all — its message is in the chat now.
  // Not while a send is in flight: its own answer clears the box.
  useEffect(() => {
    const tried = pending.current;
    if (busy || tried === null || !pendingSendLanded(tried, messages)) return;
    keepPending(null);
    setComposerText((current) => (current.trim() === tried.text ? '' : current));
    if (sendUncertain) {
      setSendUncertain(false);
      setSendError(null);
    }
  });

  /** Of a text whose own send got no answer, asking again is that same send (its key). */
  function canAskAgain(text: string): boolean {
    if (isTurnOpen(turnStatus) || busy || archived) return false;
    return !sendUncertain || pending.current?.text === text.trim();
  }

  /** What is in the box with its files, or `again`: an earlier message's text, without files — a
   *  file goes with one message only, and stays in the chat for the agent to read. */
  async function send(again?: string): Promise<void> {
    const text = (again ?? composerText).trim();
    if (!text || isTurnOpen(turnStatus) || busy || archived) return;
    if (again === undefined ? files.waiting : !canAskAgain(again)) return;
    const ids = again === undefined ? files.ids : [];
    const attempt = pendingSendFor(text, ids, pending.current, messages);
    // The same message again after a send that got no answer: until this try is answered, what
    // the page knows is still that the first may have gone out.
    const resending = sendUncertain && attempt.idempotencyKey === pending.current?.idempotencyKey;
    keepPending(attempt);
    if (!resending) {
      setSendError(null);
      setSendUncertain(false);
    }
    setSending(true);
    try {
      const result = await client.sendChatMessage(chatId, text, attempt.idempotencyKey, ids);
      keepPending(null);
      if (again === undefined) files.sent(ids);
      setSendError(null);
      setSendUncertain(false);
      // A second try the kernel answered with the first message: its Turn may be over already,
      // and a finished Turn sends no end push — marking it running would hold the box shut.
      const status = result.turnStatus ?? 'running';
      if (status === 'queued' || status === 'running') {
        // Its first pushes may have come before this answer: the reducer keeps them.
        setTurn((prev) =>
          streamReducer(prev, { kind: 'turnStarted', turnId: result.turnId, status }),
        );
      }
      if (again === undefined) setComposerText('');
      setFollow(true);
      textareaRef.current?.focus();
    } catch (err) {
      // From here it is a draft like any other that did not go out, with the same ways on.
      if (again !== undefined) setComposerText((draft) => (draft.trim() === '' ? again : draft));
      // Refused before it left (no connection): it says nothing about the first try, so the note
      // that it may have gone out stays, and so does 「再发一次」 for when the connection is back.
      if (resending && neverLeft(err)) return;
      if (describeError(err).code === 'idempotency_key_reused') keepPending(null);
      setSendUncertain(answerLost(err));
      setSendError(err);
    } finally {
      setSending(false);
    }
  }

  const [written, setWritten] = useState(0);
  function write(text: string): void {
    setComposerText((draft) => addToDraft(draft, text));
    setWritten((count) => count + 1);
  }
  // Once the box holds it.
  useEffect(() => {
    const box = textareaRef.current;
    if (written === 0 || box === null) return;
    box.focus();
    box.setSelectionRange(box.value.length, box.value.length);
    box.scrollTop = box.scrollHeight;
  }, [written]);

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void send();
  }

  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  }

  async function handleStop(): Promise<void> {
    setStopping(true);
    try {
      await client.stopAgent(chatId);
    } catch (err) {
      setSendError(err);
    } finally {
      setStopping(false);
    }
  }

  function removeUnstorableChars(): number {
    const lone = composerText.match(LONE_SURROGATE)?.length ?? 0;
    const removed = composerText.split(UNSTORABLE_CHAR).length - 1 + lone;
    setComposerText(composerText.replaceAll(UNSTORABLE_CHAR, '').replace(LONE_SURROGATE, ''));
    setSendError(null);
    textareaRef.current?.focus();
    return removed;
  }

  const unstorableCharacter = useMemo(
    () => findUnstorableText(composerText)?.character,
    [composerText],
  );

  return {
    composerText,
    setComposerText,
    hasUnstorableChar: unstorableCharacter !== undefined,
    unstorableCharacter,
    removeUnstorableChars,
    busy,
    sending,
    sendUncertain,
    resendable:
      sendUncertain &&
      pending.current !== null &&
      isSameSend(pending.current, composerText.trim(), files.ids),
    resend: () => void send(),
    write,
    askAgain: (text) => void send(text),
    canAskAgain,
    textareaRef,
    handleSubmit,
    handleComposerKeyDown,
    handleStop,
  };
}

/** The send was refused before it left the page (no socket, or one not yet authenticated): it
 *  did not run. */
function neverLeft(err: unknown): boolean {
  return err instanceof WsNotSentError;
}

/** A send whose answer never came: the deadline passed, or the socket closed while it was out
 *  (`WsClient` rejects what is in flight with "connection closed"). A send refused before it left
 *  (`WsNotSentError`: no socket, or one not yet authenticated) or answered with an error did not
 *  run. */
function answerLost(err: unknown): boolean {
  return (
    err instanceof RpcTimeoutError ||
    (err instanceof Error && err.message === 'WsClient: connection closed')
  );
}
