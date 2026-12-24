import type { AgentHostPromptImage } from '@nexttime/shared';
import type { DomainEvent } from '../../substrate/outbox/index.js';
import { OutboxDeliveryError, type OutboxDeliveryMeta } from '../outbox/index.js';
import type { AgentRuntime } from './agent-runtime.js';

type TurnStartedEvent = Extract<DomainEvent, { type: 'TurnStarted' }>;

/**
 * The minimal slice of `OutboxDispatcher` this module needs — a `subscribe` fixed to
 * `'TurnStarted'`, rather than depending on the dispatcher's full generic `subscribe<T>` (a real
 * `OutboxDispatcher` instance satisfies this narrower type; test fakes can implement it directly
 * without also having to be generic).
 */
export interface TurnStartedSource {
  subscribe(
    eventType: 'TurnStarted',
    consumer: (event: TurnStartedEvent, meta: OutboxDeliveryMeta) => Promise<void> | void,
  ): () => void;
}

/**
 * Resolves a `TurnStarted` event's `chatMessageId` reference to the actual prompt text (lane-1 P2
 * fix — see `TurnStartedEvent`'s own doc comment in packages/shared/src/events.ts: the outbox
 * payload itself carries only the reference, never the message body). This module deliberately
 * takes the resolver as a dependency rather than reading `chat_messages` itself — host-bridge and
 * `application/chat` never import each other directly (this file's own module doc comment) — so
 * the caller (`packages/kernel/src/index.ts`) is the one that reads the row, under
 * `withWorkspace`, and projects it with `application/chat`'s own `chatMessageText`.
 */
export type ResolveTurnPrompt = (event: TurnStartedEvent) => Promise<TurnPrompt>;

/** What a Turn's prompt is: the message's text (with its attachment list) and the images it gives
 *  the model (C-005 AT3; empty when it gives none). */
export interface TurnPrompt {
  readonly text: string;
  readonly images: readonly AgentHostPromptImage[];
}

/**
 * Whether the event's Turn is still `running` (2026-10-02 review R-55). A `TurnStarted` row can be
 * delivered after its Turn already ended: Stop pressed before delivery (`stop_agent` ends a Turn
 * the runtime has never heard of `interrupted`), or a row left undelivered by a crash and replayed
 * after `interruptStaleRunningTurns` marked its Turn `interrupted`. Starting the agent for such a
 * Turn would run it — auto-approved tools included — under a status that says it stopped. Injected
 * for the same reason as `ResolveTurnPrompt`: the caller (`packages/kernel/src/index.ts`) reads the
 * Activity row under the originating principal's own RLS context.
 */
export type IsTurnRunning = (event: TurnStartedEvent) => Promise<boolean>;

/**
 * Whether `roll_entry_containers` is stopping the event's person's entry container right now
 * (leftover 64; legacy 1074 site 14, docs/kernel-transactions.md §3): the person's rolling lock
 * is taken (application/platform/entry-container-rolling.ts). It only looks and never waits.
 * Injected like the two above: the caller (`packages/kernel/src/index.ts`) owns the pool.
 */
export type IsEntryContainerRolling = (event: TurnStartedEvent) => Promise<boolean>;

/**
 * An entry Turn's delivery while its person's entry container is being stopped: thrown so the
 * outbox keeps the row and tries it again after its retry wait (2 s, then doubling), by when the
 * stop is usually over and agent-host starts the container afresh. Never handed to a container
 * that is on its way out (leftover 64), and nobody waits for the stop with a transaction open.
 */
export class EntryContainerRollingError extends Error {
  readonly turnId: string;
  readonly principalId: string;

  constructor(event: Pick<TurnStartedEvent, 'turnId' | 'principalId'>) {
    super(
      `TurnStarted for turn ${event.turnId} deferred: principal ${event.principalId}'s entry container is being stopped`,
    );
    this.name = 'EntryContainerRollingError';
    this.turnId = event.turnId;
    this.principalId = event.principalId;
  }
}

/**
 * The kernel's log of outbox delivery failures (`createBackgroundServices`'s `onOutboxError`): a
 * `TurnStarted` deferred for a roll (`EntryContainerRollingError`) is expected and goes to `info`,
 * a handful of times per person per roll; everything else — and a deferral that dead-letters its
 * row, which no stop of at most 30 s should ever cause — goes to `error`.
 */
export function logOutboxError(
  log: { info(error: unknown): void; error(error: unknown): void },
  error: unknown,
): void {
  if (
    error instanceof OutboxDeliveryError &&
    !error.deadLettered &&
    error.cause instanceof EntryContainerRollingError
  ) {
    log.info(error);
    return;
  }
  log.error(error);
}

/**
 * application/host-bridge/turn-started-consumer: subscribes an `AgentRuntime` to the outbox's
 * `TurnStarted` events (design doc §7.10 host-bridge row "把 pi 事件翻译为平台事件后发布"; §8.1 data
 * flow; docs/development-tasks.md S1.4 deliverable 5 "host-bridge subscribes to TurnStarted via
 * the outbox dispatcher and calls startTurn, prefixing the prompt with the
 * `<!--nexttime:turn_id=<id>-->` marker the extension expects").
 *
 * This is the one place that adds the marker (packages/platform-extension/src/modes/entry.ts's
 * `TURN_ID_MARKER` — the real S1.5 runtime's `pi` extension strips it back off before the model
 * ever sees it; `FakeAgentRuntime` just echoes it as part of the prompt, and a CI hook that acts on
 * what the person wrote takes it off with `withoutTurnIdMarker`).
 *
 * Idempotency (docs/development-tasks.md S1.4: "consumers idempotent (dedupe on the outbox row
 * id)", design doc §13 "outbox 派发器崩溃 ... 消费者幂等"): a bounded, process-lifetime `Set` of
 * already-started `outboxId`s. This is a best-effort guard, not a crash-durable one — a dispatcher
 * crash before this row's transaction commits means the row was never actually marked delivered
 * (OutboxDispatcher's own per-row-transaction design, dispatcher.ts's doc comment), so the
 * ordinary "undelivered row gets redelivered" case is not double-processing at all, just a first
 * successful attempt after a retry; this Set instead protects the narrower case of this *same*
 * process being handed the same outboxId more than once (e.g. two consumers racing a shared
 * dispatcher instance is not possible here — one dispatcher, one consumer registration — but a
 * caller that calls `registerTurnStartedConsumer` twice against the same dispatcher would
 * otherwise start every Turn twice). A crash-durable dedupe table is out of S1.4 scope.
 *
 * At-least-once dedupe (lane-4 P1 fix, docs/development-tasks.md): `seenOutboxIds` is only
 * populated *after* `runtime.startTurn` has returned — never before. `AgentRuntime.startTurn`'s
 * own contract (agent-runtime.ts) says it never throws, so this is defense in depth rather than a
 * fix for an observed failure mode here — but marking an outboxId "seen" before the call, the
 * previous shape of this function, would have silently swallowed a Turn start forever on the one
 * kind of failure that *would* make it throw (a bug, or a future runtime implementation that
 * legitimately can) — see `application/linkage/task-consumer.ts`'s own doc comment for the fuller
 * version of this same reasoning applied to a consumer that could actually fail mid-write today.
 */

const MARKER_PREFIX = '<!--nexttime:turn_id=';
const MARKER_SUFFIX = '-->\n';
/** The marker as the entry extension reads it off (packages/platform-extension/src/modes/entry.ts's
 *  `TURN_ID_MARKER`): only at the very start, its newline optional. */
const LEADING_MARKER = /^<!--nexttime:turn_id=[A-Za-z0-9_-]+-->\n?/;

/** `prompt` as handed to the runtime: the Turn-id marker first, then the person's message. */
export function withTurnIdMarker(turnId: string, prompt: string): string {
  return `${MARKER_PREFIX}${turnId}${MARKER_SUFFIX}${prompt}`;
}

/** What the person wrote, as the entry agent reads it: the prompt with its leading Turn-id marker
 *  taken off the way the entry extension takes it off, and nothing else changed. A runtime stand-in
 *  that acts on the message (the CI hooks) reads it through this. */
export function withoutTurnIdMarker(prompt: string): string {
  return prompt.replace(LEADING_MARKER, '');
}

/** Registers `runtime` to receive every `TurnStarted` domain event from `dispatcher`, resolving
 *  each event's `chatMessageId` to its prompt via `resolvePrompt` (the text, and the images it gives
 *  the model) before handing it to the runtime. An event whose Turn is no longer running
 *  (`isTurnRunning`) is acknowledged without starting anything — checked first, so a Turn stopped
 *  while its delivery was deferred is dropped. An entry Turn whose person's container is being
 *  stopped (`isEntryContainerRolling`) is deferred with `EntryContainerRollingError`; an admin
 *  agent's Turn runs in the admin container, which a roll never stops, and is never deferred.
 *  Returns an unsubscribe function (see `OutboxDispatcher.subscribe`). */
export function registerTurnStartedConsumer(
  dispatcher: TurnStartedSource,
  runtime: AgentRuntime,
  resolvePrompt: ResolveTurnPrompt,
  isTurnRunning: IsTurnRunning,
  isEntryContainerRolling: IsEntryContainerRolling,
): () => void {
  const seenOutboxIds = new Set<string>();

  return dispatcher.subscribe('TurnStarted', async (event, meta) => {
    if (seenOutboxIds.has(meta.outboxId)) return;
    if (!(await isTurnRunning(event))) {
      seenOutboxIds.add(meta.outboxId);
      return;
    }
    if (event.agentKind !== 'admin_agent' && (await isEntryContainerRolling(event))) {
      throw new EntryContainerRollingError(event);
    }

    const prompt = await resolvePrompt(event);
    await runtime.startTurn({
      workspaceId: event.workspaceId,
      chatId: event.chatId,
      turnId: event.turnId,
      principalId: event.principalId,
      prompt: withTurnIdMarker(event.turnId, prompt.text),
      ...(prompt.images.length > 0 ? { images: prompt.images } : {}),
      ...(event.startAttempt === undefined ? {} : { startAttempt: event.startAttempt }),
      ...(event.agentKind === 'admin_agent'
        ? { agentKind: event.agentKind, ...(event.sessionId ? { sessionId: event.sessionId } : {}) }
        : {}),
    });

    seenOutboxIds.add(meta.outboxId);
  });
}
