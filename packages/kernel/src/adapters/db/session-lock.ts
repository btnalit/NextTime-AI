import type { PoolLike } from './pool.js';

/**
 * adapters/db/session-lock: a session-scoped advisory lock held on a pool connection with no
 * transaction open (legacy 1074, docs/kernel-transactions.md §1) — for a step that must keep others
 * out while it waits on something outside the process, which no transaction may do. Whatever `fn`
 * writes it writes in transactions of its own, on other connections.
 *
 * The key is text, taken through one `hashtext` (space 1 of `advisory-lock-namespaces.ts`: its
 * prefix is what keeps it apart from other locks). The holder, the try and the probe below all
 * build it with {@link LOCK_KEY}, so they always name the same lock.
 *
 * The lock stores nothing. If the connection holding it dies, Postgres drops the lock with it — so
 * a lock that did not come back released never goes back to the pool on its connection: when
 * taking it fails, when releasing it fails, or when Postgres says this session did not hold it, the
 * connection is destroyed instead of returned.
 */

const LOCK_KEY = 'hashtext($1::text)';

/** What a try came to: `held: false` when another session holds the lock — `fn` did not run. */
export type SessionLockAttempt<T> =
  | { readonly held: true; readonly value: T }
  | { readonly held: false };

/** Runs `fn` holding `key`'s lock, waiting (on a connection with no transaction open) for whoever
 *  holds it now. */
export async function withSessionAdvisoryLock<T>(
  pool: PoolLike,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const attempt = await holding(pool, key, `select pg_advisory_lock(${LOCK_KEY})`, fn);
  if (!attempt.held) {
    throw new Error('adapters/db: a waiting session advisory lock came back not held');
  }
  return attempt.value;
}

/** Runs `fn` holding `key`'s lock if no other session holds it; never waits. */
export function trySessionAdvisoryLock<T>(
  pool: PoolLike,
  key: string,
  fn: () => Promise<T>,
): Promise<SessionLockAttempt<T>> {
  return holding(pool, key, `select pg_try_advisory_lock(${LOCK_KEY}) as held`, fn);
}

/** Whether another session holds `key`'s lock right now. One autocommit statement, so the
 *  transaction-level lock it takes when free goes with it at once — this only looks, it never
 *  waits and never holds. */
export async function isSessionAdvisoryLockTaken(pool: PoolLike, key: string): Promise<boolean> {
  const client = await pool.connect();
  try {
    const { rows } = await client.query<{ free: boolean }>(
      `select pg_try_advisory_xact_lock(${LOCK_KEY}) as free`,
      [key],
    );
    return rows[0]?.free !== true;
  } finally {
    client.release();
  }
}

async function holding<T>(
  pool: PoolLike,
  key: string,
  take: string,
  fn: () => Promise<T>,
): Promise<SessionLockAttempt<T>> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    let held: boolean;
    try {
      const { rows } = await client.query<{ held?: boolean }>(take, [key]);
      // `pg_advisory_lock` returns nothing: it returned, so it is held.
      held = rows[0]?.held !== false;
    } catch (err) {
      broken = asError(err);
      throw err;
    }
    if (!held) return { held: false };
    try {
      return { held: true, value: await fn() };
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
      `select pg_advisory_unlock(${LOCK_KEY}) as unlocked`,
      [key],
    );
    return rows[0]?.unlocked === true
      ? undefined
      : new Error('adapters/db: a session advisory lock was not held at unlock');
  } catch (err) {
    return asError(err);
  }
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}
