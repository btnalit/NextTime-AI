import type { PoolLike } from '../../adapters/db/pool.js';
import {
  isSessionAdvisoryLockTaken,
  withSessionAdvisoryLock,
} from '../../adapters/db/session-lock.js';

/**
 * application/platform/entry-container-rolling: the per-person advisory lock that says "this
 * person's entry container is being stopped" (leftover 64; legacy 1074 site 14,
 * docs/kernel-transactions.md §3).
 *
 * `roll_entry_containers` (runtime.ts) holds it, session-scoped and on a connection with no
 * transaction open, while it checks the person has no Turn in flight and stops their resident. An
 * entry Turn is handed to agent-host only once its `TurnStarted` is delivered
 * (host-bridge/turn-started-consumer.ts); before that, delivery tries the same lock
 * (`isEntryContainerRolling`) and, while a stop holds it, the row waits for the outbox's next retry.
 * So no new entry Turn reaches a container that is being stopped, and nothing waits on the stop
 * with a transaction open: sending a message no longer takes the lock at all.
 *
 * The lock stores nothing. If the connection holding it dies, Postgres drops the lock with it
 * (adapters/db/session-lock.ts).
 */

/** The advisory-lock key, per person (the principal whose entry container it is). */
export function entryContainerRollingLockKey(principalId: string): string {
  return `roll_entry_containers:${principalId}`;
}

/** Whether a roll is stopping `principalId`'s entry container right now: the lock cannot be had.
 *  It only looks, it never waits and never holds (`isSessionAdvisoryLockTaken`). */
export function isEntryContainerRolling(pool: PoolLike, principalId: string): Promise<boolean> {
  return isSessionAdvisoryLockTaken(pool, entryContainerRollingLockKey(principalId));
}

/**
 * Runs `fn` holding `principalId`'s rolling lock, taken session-scoped on a pool connection with no
 * transaction open (a second roll of the same person waits here for the first, in no transaction).
 * `fn` opens what transactions it needs on other connections.
 *
 * The lock must never go back to the pool held: every later delivery of this person's entry Turns
 * would then be deferred until the row dead-letters. `withSessionAdvisoryLock` destroys the
 * connection instead whenever the lock did not come back released (adapters/db/session-lock.ts).
 */
export function withEntryContainerRollingLock<T>(
  pool: PoolLike,
  principalId: string,
  fn: () => Promise<T>,
): Promise<T> {
  return withSessionAdvisoryLock(pool, entryContainerRollingLockKey(principalId), fn);
}
