import type { PoolLike } from '../../adapters/db/pool.js';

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
 * The lock stores nothing. If the connection holding it dies, Postgres drops the lock with it.
 */

/** The advisory-lock key, per person (the principal whose entry container it is). */
export function entryContainerRollingLockKey(principalId: string): string {
  return `roll_entry_containers:${principalId}`;
}

/** Whether a roll is stopping `principalId`'s entry container right now: the lock cannot be had.
 *  One autocommit statement, so the transaction-level lock it takes when free goes with it at
 *  once — this only looks, it never waits and never holds. */
export async function isEntryContainerRolling(
  pool: PoolLike,
  principalId: string,
): Promise<boolean> {
  const client = await pool.connect();
  try {
    const { rows } = await client.query<{ free: boolean }>(
      'select pg_try_advisory_xact_lock(hashtext($1::text)) as free',
      [entryContainerRollingLockKey(principalId)],
    );
    return rows[0]?.free !== true;
  } finally {
    client.release();
  }
}

/**
 * Runs `fn` holding `principalId`'s rolling lock, taken session-scoped on a pool connection with no
 * transaction open (a second roll of the same person waits here for the first, in no transaction).
 * `fn` opens what transactions it needs on other connections.
 *
 * The lock must never go back to the pool held: every later delivery of this person's entry Turns
 * would then be deferred until the row dead-letters. So when releasing it fails, or Postgres says
 * this session did not hold it, the connection is destroyed instead of returned — the lock goes
 * with the session.
 */
export async function withEntryContainerRollingLock<T>(
  pool: PoolLike,
  principalId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = entryContainerRollingLockKey(principalId);
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    try {
      await client.query('select pg_advisory_lock(hashtext($1::text))', [key]);
    } catch (err) {
      broken = asError(err);
      throw err;
    }
    try {
      return await fn();
    } finally {
      broken = await unlock(client, key);
    }
  } finally {
    client.release(broken);
  }
}

/** Releases `key`; what went wrong, if it did not come back released. */
async function unlock(
  client: Awaited<ReturnType<PoolLike['connect']>>,
  key: string,
): Promise<Error | undefined> {
  try {
    const { rows } = await client.query<{ unlocked: boolean }>(
      'select pg_advisory_unlock(hashtext($1::text)) as unlocked',
      [key],
    );
    return rows[0]?.unlocked === true
      ? undefined
      : new Error('application/platform: the entry-container rolling lock was not held at unlock');
  } catch (err) {
    return asError(err);
  }
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}
