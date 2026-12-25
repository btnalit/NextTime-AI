import type {
  ContextEvent,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from '@earendil-works/pi-coding-agent';
import {
  cutReasoning,
  hasReasoning,
  reasoningCutAfter,
  withoutAnyReasoning,
} from './reasoning-cut.js';
import {
  type LiveStateOptions,
  type PiecePoint,
  createLiveState,
  logPrefix,
} from './session-context.js';

/**
 * The live context kept in this process (legacy 229, 1191, 1194; interactive mode).
 *
 * The same pieces as entry mode, saying the same things in the same order (`session-context.ts`:
 * the context in full once, then only what changed), and the same rule: what has been sent is
 * never taken back, moved or rewritten. Only where they are kept differs. Entry mode writes them
 * into the session file, which lies in the member's own directory on the platform; this mode's
 * session file is on the person's own computer, out of reach when they leave the workspace, so
 * nothing of the live context is written there.
 *
 * Instead each piece is kept here beside the message it was sent after, and put back there in every
 * later request. A message is only ever added at the end of what the request already holds, so a
 * request repeats the one before it to the byte, and never comes between a tool call and its
 * result: when pi builds a request, the results of the last batch are all in it.
 *
 * **They end with the process.** pi started again on a session, or switched to another one, has
 * none of them: the context is written in full once more, and the model's reasoning from before is
 * left out (`reasoning-cut.ts`), as it is when what the person may read has changed. It was written
 * over a state that is no longer sent, may repeat it, and a model that checks its history would
 * refuse it. The one trace in the session file is the mark of that cut, which holds no state.
 */

type Message = ContextEvent['messages'][number];
type Answer = Extract<SessionEntry, { type: 'message' }>;

/** What each message is recognized by from one request to the next: pi hands out a copy each time.
 *  Messages queued in the same millisecond differ in nothing else, so equal ones are numbered. */
function identitiesOf(messages: readonly Message[]): string[] {
  const seen = new Map<string, number>();
  return messages.map((message) => {
    const { role, timestamp } = message;
    const name = JSON.stringify([role, timestamp, role === 'toolResult' ? message.toolCallId : '']);
    const nth = (seen.get(name) ?? 0) + 1;
    seen.set(name, nth);
    return `${name} ${nth}`;
  });
}

function isAnswer(entry: SessionEntry): entry is Answer {
  return entry.type === 'message' && entry.message.role === 'assistant';
}

export function installLiveContext(pi: ExtensionAPI, options: LiveStateOptions): void {
  /** The pieces, by the message they were sent after. */
  const sent = new Map<string, Message[]>();
  /** The answers given in this process, by their time: what the person could read then. */
  const answers = new Map<number, string | undefined>();

  /** Leaves out the reasoning written over a state that is no longer sent. */
  function leaveOutReasoning(
    ctx: ExtensionContext,
    visibilityKey: string | undefined,
    at: PiecePoint,
  ): void {
    const entries = ctx.sessionManager.getBranch();
    const revoked = entries.findLastIndex(
      (entry) =>
        isAnswer(entry) &&
        hasReasoning(entry.message) &&
        (!answers.has(entry.message.timestamp) ||
          answers.get(entry.message.timestamp) !== visibilityKey),
    );
    const answer = entries[revoked];
    if (!answer || !isAnswer(answer) || reasoningCutAfter(entries, revoked)) return;
    const reason = answers.has(answer.message.timestamp) ? 'visibility' : 'resumed';
    cutReasoning(pi, reason);
    console.log(`${logPrefix(options)} result=reset at=${at} reason=${reason}`);
  }

  const state = createLiveState(options, {
    hasEarlier: (ctx) =>
      sent.size > 0 ||
      ctx.sessionManager
        .getBranch()
        .some((entry) => isAnswer(entry) && !answers.has(entry.message.timestamp)),
    afterRead: leaveOutReasoning,
  });

  /** `messages` with every piece where it was first sent. A piece whose message is gone (pi
   *  compacted it away, or the person went back to before it) is gone with it. */
  function withPieces(messages: readonly Message[]): Message[] {
    const identities = identitiesOf(messages);
    return messages.flatMap((message, index) => [
      message,
      ...(sent.get(identities[index] ?? '') ?? []),
    ]);
  }

  pi.on('context', async (event, ctx) => {
    const newest = event.messages.at(-1);
    if (!newest) return undefined;
    const messages = withPieces(event.messages);
    const at = newest.role === 'toolResult' ? 'tool_results' : 'run_start';
    const piece = await state.next(messages, ctx, at);
    // Not read in this process yet: what an earlier one sent is gone all the same.
    if (state.visibilityKey() === undefined) leaveOutReasoning(ctx, undefined, at);
    if (piece) {
      const message: Message = { role: 'custom', ...piece, timestamp: Date.now() };
      const identity = identitiesOf(event.messages).at(-1) ?? '';
      sent.set(identity, [...(sent.get(identity) ?? []), message]);
      messages.push(message);
    }
    const carried = state.carried(messages);
    return carried.length === event.messages.length ? undefined : { messages: carried };
  });

  pi.on('message_end', ({ message }) => {
    if (message.role === 'assistant') answers.set(message.timestamp, state.visibilityKey());
  });

  pi.on('session_before_compact', state.beforeCompact);

  // The summary of a branch the person leaves (`/tree`) is made from its entries, the reasoning in
  // words included, and is sent from then on. Changed in place, as for a compaction.
  pi.on('session_before_tree', ({ preparation: { entriesToSummarize } }) => {
    for (const [index, entry] of entriesToSummarize.entries()) {
      if (!isAnswer(entry)) continue;
      const [message] = withoutAnyReasoning([entry.message]);
      if (message?.role === 'assistant') entriesToSummarize[index] = { ...entry, message };
    }
    return undefined;
  });
}
