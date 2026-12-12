import { type PlatformEvent, type PlatformEventName, PlatformEventSchema } from '@nexttime/shared';
import type { PoolClient } from 'pg';

/**
 * substrate/outbox: the transactional-outbox write side — one `enqueue(client, event)` helper
 * over the `outbox` table (migrations/core/0005_outbox.sql; design doc §7.10 "领域事件与 outbox").
 *
 * Lives in the substrate layer on purpose: every producer of a domain event sits at or above
 * substrate (graph/epistemic here; governance/approval; application/chat and /task), and §7.10's
 * one-way dependency rule lets all of them import this module. A helper under `adapters/` would
 * be importable only by application/interfaces (.dependency-cruiser.cjs
 * `kernel-adapters-imported-only-by-application-or-interfaces`) and would force the lower layers
 * to hand-write the same INSERT — a second, unvalidated write path to the same table. There must
 * be exactly one. The read side (the dispatcher that drains `outbox` and pushes to WebSocket /
 * handlers, S1.4) is application-layer and does not live here.
 *
 * Like `withWorkspace()` (adapters/db/pool.ts), this takes an already-open `PoolClient` and does
 * not open a `Pool` or manage a transaction itself — call it inside the same transaction as the
 * write whose effect the event describes, so the two commit or roll back together.
 */

/**
 * `PlatformEvent` (packages/shared/src/events.ts) is one discriminated union for two families:
 * the nine domain/outbox events (§7.10 vocabulary — `workspaceId`-bearing, this table's payload
 * shape) and the chat WebSocket push events (§9.4 — no `workspaceId`, never written to this
 * table). `DomainEvent` narrows to just the former via `PlatformEventName`
 * (`PLATFORM_EVENT_NAMES`), so `enqueue()` can't be called with a WS-only event by mistake.
 */
export type DomainEvent = Extract<PlatformEvent, { type: PlatformEventName }>;

/** The longest {@link EnqueueOptions.delayMs} `enqueue()` accepts: a day. */
export const OUTBOX_MAX_DELAY_MS = 86_400_000;

export interface EnqueueOptions {
  /**
   * Deliver the event no sooner than this many milliseconds after the enqueuing transaction
   * writes it (legacy 967 stage 3, W3-1: a Task's handoff is judged once the usage of its last
   * calls has had time to arrive). The row's `next_attempt_at` (core 0068) is set to that moment,
   * and the dispatcher's claim already skips a row whose moment has not come. A delayed row is
   * therefore delivered after rows enqueued behind it: only an event whose consumers do not rely
   * on the dispatcher's id order (application/outbox/dispatcher.ts, "Order") may be delayed.
   * A whole number from 0 to {@link OUTBOX_MAX_DELAY_MS}; 0 or absent writes the row as before.
   */
  readonly delayMs?: number;
}

/** Validates `event` against `PlatformEventSchema` (throws on shape mismatch) and appends it to
 *  `outbox` for `event.workspaceId`, claimable at once or after `options.delayMs`. */
export async function enqueue(
  client: PoolClient,
  event: DomainEvent,
  options: EnqueueOptions = {},
): Promise<void> {
  PlatformEventSchema.parse(event);
  const delayMs = options.delayMs ?? 0;
  if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > OUTBOX_MAX_DELAY_MS) {
    throw new RangeError(
      `enqueue: the delay must be a whole number of milliseconds from 0 to ${OUTBOX_MAX_DELAY_MS}`,
    );
  }
  if (delayMs === 0) {
    await client.query(
      'insert into outbox (workspace_id, event_type, payload) values ($1, $2, $3::jsonb)',
      [event.workspaceId, event.type, JSON.stringify(event)],
    );
    return;
  }
  await client.query(
    `insert into outbox (workspace_id, event_type, payload, next_attempt_at)
     values ($1, $2, $3::jsonb, now() + $4::bigint * interval '1 millisecond')`,
    [event.workspaceId, event.type, JSON.stringify(event), delayMs],
  );
}

/**
 * How many times the dispatcher (application/outbox/dispatcher.ts) attempts one outbox row before
 * it stops claiming it: a row with `dispatched_at is null and attempts >= OUTBOX_MAX_ATTEMPTS` is
 * dead-lettered — kept, never delivered again. Here rather than in the dispatcher so that
 * `ops.outbox_stuck` (substrate/audit/invariant-checks.ts), a layer below it, can name those rows.
 */
export const OUTBOX_MAX_ATTEMPTS = 10;
