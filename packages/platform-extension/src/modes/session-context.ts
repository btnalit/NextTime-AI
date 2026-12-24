import { randomUUID } from 'node:crypto';
import type {
  ContextEvent,
  ExtensionAPI,
  ExtensionContext,
  SessionBeforeCompactEvent,
} from '@earendil-works/pi-coding-agent';
import {
  type EntryContextResult,
  type EntryContextSection,
  changedSectionKeys,
  joinEntryContext,
  readStoredSections,
  renderEntryContextSections,
  renderEntryContextUpdate,
} from './entry-context.js';
import { afterCut, cutReasoning, reasoningCutAfter, withoutAnyReasoning } from './reasoning-cut.js';

/**
 * The live context as messages of the session (legacy 229, 1191; entry mode): pending approvals,
 * running tasks, graph overview, recent Facts. Interactive mode says the same (`createLiveState`)
 * but keeps it in its process (`live-context.ts`): its session file is on the person's own computer.
 *
 * **What has been sent is never taken back, moved or rewritten.** Every request repeats the one
 * before it byte for byte and only adds to its end. Two things rest on that:
 *
 *   - a prefix cache serves a request up to the first byte that differs from an earlier one, on
 *     every provider, explicit breakpoints or not;
 *   - some models check that the conversation their earlier reasoning was written in is the one
 *     they are sent back, and refuse the call when it is not.
 *
 * Until 1191 the context was put into each request by pi's `context` hook and kept in this process
 * only: an update sent with one call was gone from the next, a new run moved the whole context
 * behind the new prompt, and a restarted container (or a switch to another Chat and back) moved it
 * even when nothing had changed.
 *
 * Now each piece is a message of the session itself (pi's `custom_message` entry), written once at
 * the end of the conversation as it stands:
 *
 *   - when a run starts (`before_agent_start`), after the person's message;
 *   - when a tool batch has finished and another call follows (`turn_end`), after its results.
 *
 * Both read the kernel; nothing is written when nothing changed. The first piece is the context in
 * full. Later ones carry only what changed since the state the pieces before them add up to
 * (`renderEntryContextUpdate`), until the updates together would be longer than the context itself
 * — then it is written in full again and says that it replaces everything above. So from one full
 * context to the next the pieces weigh at most twice the context, and pi's compaction bounds the
 * conversation as a whole: they count towards its threshold like any other message.
 *
 * The state the model has been told is read back from the session (`toldState`), never from this
 * process, so a restarted container and a Chat switched back to go on where the conversation is.
 *
 * **The pieces are never summarized.** Compaction leaves them out of what the summary is made from
 * (`session_before_compact`): a summary would carry approvals and Tasks on as if they were current,
 * and what the person may no longer read with them. The reasoning that no request carries any more
 * is left out of it as well, all of it until the kernel has been read. When it took the last full context with it, the
 * context is written in full again before the run's next call.
 *
 * **A piece is only good for the reader it was written for.** The kernel answers with a
 * `visibilityKey` that changes when what the person may read may have become less; each piece
 * records the one it was written under. A request carries only the pieces of the key the kernel
 * gave last, so after a demotion the older ones are gone from the next request, the model's
 * reasoning from before is left out with them (it may repeat them; `reasoning-cut.ts`), and the
 * context is written in full as it may be read now — the one change of what was already sent this
 * module makes. Until this process has read the kernel once it sends none of them: a role change
 * always starts a new process, and one that cannot reach the kernel does not know whose state it
 * holds. Nor does it with a kernel that gives no key (one older than this extension), so there each
 * process counts as a change. The text stays in the session file, which the agent's own tools can read, like the results
 * of the tools it called (legacy 1075).
 */

type Message = ContextEvent['messages'][number];

export interface LiveStateOptions {
  /** The mode's heading (`NextTime entry context`). */
  readonly title: string;
  /** The messages' `customType` (`nexttime-entry-context`). */
  readonly customType: string;
  /** Log prefix component: lines read `nexttime-<component> check=live_context ...`. */
  readonly component: string;
  /** This moment's `get_entry_context` result, or `undefined` when the read failed (the mode has
   *  logged why). */
  readonly read: () => Promise<EntryContextResult | undefined>;
}

/**
 * What a piece adds to the state, kept beside its text in the session file (`details`: never sent
 * to the model).
 *   - `full`: `sections` is the whole state.
 *   - `update`: `sections` replaces the sections of the same key; `gone` are no longer there.
 *   - `stale`: the context could not be read; the state above may be out of date.
 *   - `current`: it could be read again and nothing had changed.
 */
interface PieceDetails {
  readonly kind: 'full' | 'update' | 'stale' | 'current';
  /** The kernel's `visibilityKey` this was written under, or the process's own from a kernel that
   *  gives none. */
  readonly visibilityKey?: string;
  readonly sections?: readonly EntryContextSection[];
  readonly gone?: readonly string[];
}

/** The state the conversation's pieces add up to. */
interface ToldState {
  readonly sections: readonly EntryContextSection[];
  /** The last piece says the state may be out of date. */
  readonly stale: boolean;
  /** Characters written since (not counting) the last full context. */
  readonly charsSinceFull: number;
}

export interface Piece {
  readonly customType: string;
  readonly content: string;
  readonly display: false;
  readonly details: PieceDetails;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPiece(message: Message, customType: string): boolean {
  return message.role === 'custom' && message.customType === customType;
}

function detailsOf(message: Message): Partial<Record<keyof PieceDetails, unknown>> {
  return message.role === 'custom' && isRecord(message.details) ? message.details : {};
}

/** The `visibilityKey` a piece was written under. */
function keyOf(details: unknown): unknown {
  return isRecord(details) ? details.visibilityKey : undefined;
}

/**
 * The state `messages` (the conversation as the next request will carry it) already tells the
 * model, or `undefined` when it holds no full context: none was written yet, compaction summarized
 * it away, or the session file's record of it cannot be read — each time the next piece is a full
 * one, which needs nothing before it.
 */
export function toldState(messages: readonly Message[], customType: string): ToldState | undefined {
  let state: ToldState | undefined;
  for (const message of messages) {
    if (message.role !== 'custom' || !isPiece(message, customType)) continue;
    const details = detailsOf(message);
    const chars = typeof message.content === 'string' ? message.content.length : 0;
    if (details.kind === 'full') {
      const sections = readStoredSections(details.sections);
      state = sections && { sections, stale: false, charsSinceFull: 0 };
      continue;
    }
    if (!state) continue;
    const charsSinceFull = state.charsSinceFull + chars;
    if (details.kind === 'update') {
      const changed = readStoredSections(details.sections);
      if (!changed) {
        state = undefined;
        continue;
      }
      const gone = new Set(Array.isArray(details.gone) ? details.gone : []);
      const replaced = new Set<string>(changed.map((section) => section.key));
      state = {
        sections: [
          ...state.sections.filter(({ key }) => !gone.has(key) && !replaced.has(key)),
          ...changed,
        ],
        stale: false,
        charsSinceFull,
      };
    } else {
      state = { ...state, stale: details.kind === 'stale', charsSinceFull };
    }
  }
  return state;
}

type Preparation = SessionBeforeCompactEvent['preparation'];

/**
 * Takes the pieces, and the reasoning `leaveOut` leaves out, out of what pi is about to summarize,
 * by changing its `preparation` in place: the documented results of this event are only to cancel
 * or to bring a summary of one's own, but the object is the one pi summarizes from once the
 * handlers have run (1.1.0 to 1.11.0; `append-only.sdk.test.ts` fails when that ends).
 *
 * pi also takes any extension message for the start of a turn, so when it cuts one in the middle
 * the part it takes for the turn can begin at a piece, with the person's request left behind in
 * the history before it: the request goes back to its turn.
 */
function withoutPieces(
  preparation: Preparation,
  isOwn: (message: Message) => boolean,
  leaveOut: (messages: readonly Message[]) => readonly Message[],
): { compaction: { summary: string; firstKeptEntryId: string; tokensBefore: number } } | undefined {
  const { isSplitTurn, messagesToSummarize, turnPrefixMessages } = preparation;
  const history = leaveOut(messagesToSummarize).filter((message) => !isOwn(message));
  const turn = leaveOut(turnPrefixMessages).filter((message) => !isOwn(message));
  const [first] = turnPrefixMessages;
  if (isSplitTurn && first && isOwn(first)) {
    const request = history.findLastIndex(({ role }) => role === 'user');
    if (request >= 0) turn.unshift(...history.splice(request));
  }
  if (history.length + turn.length === 0) {
    // Nothing else to summarize: what the summary says already still stands.
    const { previousSummary, firstKeptEntryId, tokensBefore } = preparation;
    return {
      compaction: {
        summary: previousSummary ?? 'No prior history.',
        firstKeptEntryId,
        tokensBefore,
      },
    };
  }
  preparation.messagesToSummarize = history;
  preparation.turnPrefixMessages = turn;
  return undefined;
}

/** When a piece can be written: after the person's message, or after a tool batch. */
export type PiecePoint = 'run_start' | 'tool_results';

/** What the next piece depends on besides the conversation: how a mode keeps the earlier ones. */
export interface PieceKeeping {
  /** Whether an earlier context, or what was made of one, may still be in the conversation or in
   *  its compaction summary. */
  hasEarlier(ctx: ExtensionContext): boolean;
  /** Runs after each read, with what the person may read now: what the model reasoned about a
   *  piece it is no longer sent goes with it (`cutReasoning`). */
  afterRead(ctx: ExtensionContext, visibilityKey: string, at: PiecePoint): void;
}

/** What a conversation says about the live state, and what to add to it next. */
export interface LiveState {
  /** The kernel's last answer to what the person may read; `undefined` until there is one. */
  visibilityKey(): string | undefined;
  /** `messages` without the pieces that were not written for what the person may read now. */
  carried(messages: readonly Message[]): Message[];
  /** What to add to the conversation now, or `undefined` when it already says it all. */
  next(
    messages: readonly Message[],
    ctx: ExtensionContext,
    at: PiecePoint,
  ): Promise<Piece | undefined>;
  /** `session_before_compact`: what no request carries is not summarized either. */
  beforeCompact(event: SessionBeforeCompactEvent): ReturnType<typeof withoutPieces>;
}

function formatKeys(keys: readonly string[]): string {
  return keys.length > 0 ? keys.join(',') : '-';
}

export function logPrefix({ component }: LiveStateOptions): string {
  return `nexttime-${component} check=live_context`;
}

/** Whether the read is a usable `get_entry_context` result; anything else is a failed read. */
function isResult(value: unknown): value is EntryContextResult {
  return isRecord(value);
}

export function createLiveState(options: LiveStateOptions, keeping: PieceKeeping): LiveState {
  const { title, customType } = options;
  const prefix = logPrefix(options);
  const ownKey = randomUUID();
  let lastRead: { readonly visibilityKey: string } | undefined;

  function piece(content: string, details: PieceDetails): Piece {
    return { customType, content, display: false, details: { ...details, ...lastRead } };
  }

  function carried(messages: readonly Message[]): Message[] {
    return messages.filter(
      (message) =>
        !isPiece(message, customType) ||
        (lastRead !== undefined && keyOf(detailsOf(message)) === lastRead.visibilityKey),
    );
  }

  function full(sections: readonly EntryContextSection[], replacesEarlier: boolean): Piece {
    return piece(joinEntryContext(sections, title, { replacesEarlier }), {
      kind: 'full',
      sections,
    });
  }

  async function next(
    messages: readonly Message[],
    ctx: ExtensionContext,
    at: PiecePoint,
  ): Promise<Piece | undefined> {
    const context = await options.read();
    if (isResult(context)) {
      const visibilityKey =
        typeof context.visibilityKey === 'string' ? context.visibilityKey : ownKey;
      lastRead = { visibilityKey };
      keeping.afterRead(ctx, visibilityKey, at);
    }
    const told = toldState(carried(messages), customType);

    if (!isResult(context)) {
      // A failed read (kernel error, timeout, malformed result): what the conversation says stays,
      // so say once that it may be out of date (#575 review: without it the model took an older
      // state, or a finished Turn's items, for the current one).
      if (!told || told.stale) return undefined;
      console.error(`${prefix} result=stale at=${at}`);
      return piece(
        [
          `## ${title} — not refreshed`,
          `The live context could not be read just now. The ${title} above, with its updates, may be out of date until a newer one appears below: check with a tool before relying on an approval or task status shown there.`,
        ].join('\n\n'),
        { kind: 'stale' },
      );
    }

    const sections = renderEntryContextSections(context);
    if (!told) {
      if (sections.length === 0) {
        console.log(`${prefix} result=empty at=${at}`);
        return undefined;
      }
      const written = full(sections, keeping.hasEarlier(ctx));
      console.log(
        `${prefix} result=full at=${at} reason=none_in_conversation sections=${formatKeys(
          sections.map(({ key }) => key),
        )} chars=${written.content.length}`,
      );
      return written;
    }

    const changed = changedSectionKeys(told.sections, sections);
    if (changed.length === 0) {
      if (!told.stale) {
        console.log(`${prefix} result=unchanged at=${at}`);
        return undefined;
      }
      console.log(`${prefix} result=current at=${at}`);
      return piece(
        [
          `## ${title} — current again`,
          `Read again just now: nothing changed. The ${title} above, with its updates, is current.`,
        ].join('\n\n'),
        { kind: 'current' },
      );
    }

    const update = renderEntryContextUpdate(told.sections, sections, title);
    const whole = full(sections, true);
    const inFull =
      sections.length > 0 && told.charsSinceFull + update.length > whole.content.length;
    console.log(
      `${prefix} result=${inFull ? 'full' : 'update'} at=${at}${
        inFull ? ' reason=updates_outgrew_it' : ''
      } changed=${formatKeys(changed)} chars=${inFull ? whole.content.length : update.length}`,
    );
    if (inFull) return whole;
    const now = new Set<string>(sections.map(({ key }) => key));
    return piece(update, {
      kind: 'update',
      sections: sections.filter(({ key }) => changed.includes(key)),
      gone: changed.filter((key) => !now.has(key)),
    });
  }

  return {
    visibilityKey: () => lastRead?.visibilityKey,
    carried,
    next,
    beforeCompact: ({ preparation, branchEntries }) =>
      withoutPieces(
        preparation,
        (message) => isPiece(message, customType),
        (messages) =>
          lastRead ? afterCut(messages, branchEntries) : withoutAnyReasoning(messages),
      ),
  };
}

export function installSessionContext(pi: ExtensionAPI, options: LiveStateOptions): void {
  const { customType } = options;
  /** Another model call follows the one that just ended (its tools have run). */
  let callFollows = false;
  /** pi asks the refused call again after this compaction (`willRetry`). */
  let restate = false;

  const { carried, next, beforeCompact } = createLiveState(options, {
    hasEarlier: (ctx) =>
      ctx.sessionManager
        .getBranch()
        .some((entry) => entry.type === 'custom_message' && entry.customType === customType),
    afterRead(ctx, visibilityKey, at) {
      const entries = ctx.sessionManager.getBranch();
      const revoked = entries.findLastIndex(
        (entry) =>
          entry.type === 'custom_message' &&
          entry.customType === customType &&
          keyOf(entry.details) !== visibilityKey,
      );
      if (revoked < 0 || reasoningCutAfter(entries, revoked)) return;
      cutReasoning(pi, 'visibility');
      console.log(`${logPrefix(options)} result=reset at=${at} reason=visibility_changed`);
    },
  });

  pi.on('context', (event) => {
    const messages = carried(event.messages);
    return messages.length === event.messages.length ? undefined : { messages };
  });

  pi.on('session_before_compact', beforeCompact);

  pi.on('before_agent_start', async (_event, ctx) => {
    callFollows = false;
    restate = false;
    const message = await next(
      ctx.sessionManager.buildSessionProjection().messages,
      ctx,
      'run_start',
    );
    return message && { message };
  });

  // The last point before the next call at which something can follow the tool results without
  // coming between a tool call and its result. Never asks for a call of its own (`continue`).
  pi.on('turn_end', async (event, ctx) => {
    callFollows = event.outcome === 'completed' && event.toolResults.length > 0;
    if (!callFollows) return undefined;
    const message = await next(event.context.contextMessages, ctx, 'tool_results');
    return message && { entries: [...event.entries, { type: 'custom_message', ...message }] };
  });

  pi.on('agent_end', () => {
    callFollows = false;
  });

  /** Compaction took the last full context and the run goes on: write it before the next call. */
  async function writeAgain(ctx: ExtensionContext): Promise<void> {
    const messages = ctx.sessionManager.buildSessionProjection().messages;
    if (toldState(carried(messages), customType)) return;
    const message = await next(messages, ctx, 'tool_results');
    if (message) pi.sendMessage(message, { deliverAs: 'steer' });
  }

  // After the last call of a run nothing is written — a queued message would start a call nobody
  // asked for — and the next run's start finds no full context and writes it.
  pi.on('session_compact', async (event, ctx) => {
    if (event.willRetry) restate = true;
    else if (callFollows) await writeAgain(ctx);
  });

  // When the refused call is asked again, the run may be stopped before it starts, and pi keeps
  // what is queued then for the next run, behind the newer state that one writes. From here on the
  // queue is read by this run.
  pi.on('agent_start', (_event, ctx) => {
    if (!restate) return undefined;
    restate = false;
    return writeAgain(ctx);
  });
}
