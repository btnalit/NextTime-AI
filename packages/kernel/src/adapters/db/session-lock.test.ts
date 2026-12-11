import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPool } from './pool.js';
import type { PoolLike } from './pool.js';
import {
  isSessionAdvisoryLockTaken,
  trySessionAdvisoryLock,
  withSessionAdvisoryLock,
} from './session-lock.js';

/**
 * adapters/db/session-lock: a session advisory lock held on a pool connection with no transaction
 * open (legacy 1074, docs/kernel-transactions.md §1). The first suite needs no database: what is
 * pinned is the connection handling — a lock that did not come back released never returns to the
 * pool on its connection (lock-take error, unlock error, unlock saying it was not held), and a try
 * that did not get the lock returns its connection normally. The second runs against Postgres: the
 * probe and the holder name one lock.
 */

type Take = 'ok' | 'throws' | 'busy';
type Unlock = 'released' | 'not_held' | 'throws';

function fakePool(options: { take?: Take; unlock?: Unlock } = {}): {
  pool: PoolLike;
  queries: Array<{ text: string; values: unknown[] | undefined }>;
  release: ReturnType<typeof vi.fn>;
} {
  const take = options.take ?? 'ok';
  const unlock = options.unlock ?? 'released';
  const queries: Array<{ text: string; values: unknown[] | undefined }> = [];
  const release = vi.fn();
  const client = {
    query: vi.fn(async (text: string, values?: unknown[]) => {
      queries.push({ text, values });
      if (text.includes('pg_advisory_unlock')) {
        if (unlock === 'throws') throw new Error('connection terminated');
        return { rows: [{ unlocked: unlock === 'released' }] };
      }
      if (text.includes('pg_try_advisory_xact_lock')) return { rows: [{ free: true }] };
      if (text.includes('pg_try_advisory_lock') || text.includes('pg_advisory_lock')) {
        if (take === 'throws') throw new Error('connection terminated');
        return { rows: [{ held: take === 'ok' }] };
      }
      return { rows: [] };
    }),
    release,
  } as unknown as PoolClient;
  return { pool: { connect: async () => client }, queries, release };
}

const destroyed = (release: ReturnType<typeof vi.fn>) => {
  expect(release).toHaveBeenCalledTimes(1);
  expect(release.mock.calls[0]?.[0]).toBeInstanceOf(Error);
};
const returned = (release: ReturnType<typeof vi.fn>) => {
  expect(release).toHaveBeenCalledTimes(1);
  // Returned to the pool: released with no error (pg destroys the connection when given one).
  expect(release.mock.calls[0]?.[0]).toBeUndefined();
};

describe('withSessionAdvisoryLock (waits)', () => {
  it('takes the lock, runs fn, releases the lock and returns the connection', async () => {
    const { pool, queries, release } = fakePool();
    await expect(withSessionAdvisoryLock(pool, 'k:1', async () => 'done')).resolves.toBe('done');
    expect(queries).toEqual([
      { text: 'select pg_advisory_lock(hashtext($1::text))', values: ['k:1'] },
      { text: 'select pg_advisory_unlock(hashtext($1::text)) as unlocked', values: ['k:1'] },
    ]);
    returned(release);
  });

  it('releases the lock when fn throws', async () => {
    const { pool, queries, release } = fakePool();
    await expect(
      withSessionAdvisoryLock(pool, 'k:1', async () => {
        throw new Error('stop failed');
      }),
    ).rejects.toThrow('stop failed');
    expect(queries.at(-1)?.text).toContain('pg_advisory_unlock');
    returned(release);
  });

  it('destroys the connection when taking the lock fails, and never runs fn', async () => {
    const { pool, queries, release } = fakePool({ take: 'throws' });
    const fn = vi.fn(async () => 'done');
    await expect(withSessionAdvisoryLock(pool, 'k:1', fn)).rejects.toThrow('connection terminated');
    expect(fn).not.toHaveBeenCalled();
    expect(queries.some((query) => query.text.includes('unlock'))).toBe(false);
    destroyed(release);
  });

  it('destroys the connection when unlock says the lock was not held', async () => {
    const { pool, release } = fakePool({ unlock: 'not_held' });
    await expect(withSessionAdvisoryLock(pool, 'k:1', async () => 'done')).resolves.toBe('done');
    destroyed(release);
  });

  it('destroys the connection when unlock fails, keeping the error fn threw', async () => {
    const { pool, release } = fakePool({ unlock: 'throws' });
    await expect(
      withSessionAdvisoryLock(pool, 'k:1', async () => {
        throw new Error('stop failed');
      }),
    ).rejects.toThrow('stop failed');
    destroyed(release);
  });
});

describe('trySessionAdvisoryLock (does not wait)', () => {
  it('runs fn holding the lock and says so', async () => {
    const { pool, queries, release } = fakePool();
    await expect(trySessionAdvisoryLock(pool, 'k:1', async () => 'done')).resolves.toEqual({
      held: true,
      value: 'done',
    });
    expect(queries).toEqual([
      { text: 'select pg_try_advisory_lock(hashtext($1::text)) as held', values: ['k:1'] },
      { text: 'select pg_advisory_unlock(hashtext($1::text)) as unlocked', values: ['k:1'] },
    ]);
    returned(release);
  });

  it('a lock another session holds: fn never runs, nothing is unlocked, the connection goes back', async () => {
    const { pool, queries, release } = fakePool({ take: 'busy' });
    const fn = vi.fn(async () => 'done');
    await expect(trySessionAdvisoryLock(pool, 'k:1', fn)).resolves.toEqual({ held: false });
    expect(fn).not.toHaveBeenCalled();
    expect(queries.map((query) => query.text)).toEqual([
      'select pg_try_advisory_lock(hashtext($1::text)) as held',
    ]);
    returned(release);
  });

  it('destroys the connection when trying the lock fails', async () => {
    const { pool, release } = fakePool({ take: 'throws' });
    await expect(trySessionAdvisoryLock(pool, 'k:1', async () => 'done')).rejects.toThrow(
      'connection terminated',
    );
    destroyed(release);
  });

  it('destroys the connection when unlock says the lock was not held, or fails', async () => {
    for (const unlock of ['not_held', 'throws'] as const) {
      const { pool, release } = fakePool({ unlock });
      await expect(trySessionAdvisoryLock(pool, 'k:1', async () => 'done')).resolves.toEqual({
        held: true,
        value: 'done',
      });
      destroyed(release);
    }
  });
});

describe('isSessionAdvisoryLockTaken', () => {
  it('only tries the lock for its own statement, and returns the connection', async () => {
    const { pool, queries, release } = fakePool();
    await expect(isSessionAdvisoryLockTaken(pool, 'k:1')).resolves.toBe(false);
    expect(queries).toEqual([
      { text: 'select pg_try_advisory_xact_lock(hashtext($1::text)) as free', values: ['k:1'] },
    ]);
    returned(release);
  });
});

describe.runIf(process.env.DATABASE_URL !== undefined)(
  'session advisory lock (real Postgres)',
  () => {
    let pool: Pool;
    beforeAll(() => {
      pool = createPool();
    });
    afterAll(async () => {
      await pool.end();
    });

    it('the probe, a waiting holder and a try all name the same lock for one key', async () => {
      const key = `session-lock-test:${Math.random()}`;
      expect(await isSessionAdvisoryLockTaken(pool, key)).toBe(false);
      const inside = await trySessionAdvisoryLock(pool, key, async () => ({
        probed: await isSessionAdvisoryLockTaken(pool, key),
        again: await trySessionAdvisoryLock(pool, key, async () => 'never'),
        other: await isSessionAdvisoryLockTaken(pool, `${key}:other`),
      }));
      expect(inside).toEqual({
        held: true,
        value: { probed: true, again: { held: false }, other: false },
      });
      const waited = await withSessionAdvisoryLock(pool, key, async () =>
        isSessionAdvisoryLockTaken(pool, key),
      );
      expect(waited).toBe(true);
      expect(await isSessionAdvisoryLockTaken(pool, key)).toBe(false);
    });
  },
);
