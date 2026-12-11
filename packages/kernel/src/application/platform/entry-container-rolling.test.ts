import type { PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import type { PoolLike } from '../../adapters/db/pool.js';
import {
  entryContainerRollingLockKey,
  isEntryContainerRolling,
  withEntryContainerRollingLock,
} from './entry-container-rolling.js';

/**
 * Unit tests (no IO) for the rolling lock's connection handling (legacy 1074 site 14). The lock's
 * meaning — a stop holds it, a delivery defers on it — is exercised against real Postgres in
 * gateway/platform-runtime.integration.test.ts; what is pinned here is that a lock that did not
 * come back released never returns to the pool on its connection.
 */

type Unlock = 'released' | 'not_held' | 'throws';

function fakePool(unlock: Unlock = 'released'): {
  pool: PoolLike;
  queries: string[];
  release: ReturnType<typeof vi.fn>;
} {
  const queries: string[] = [];
  const release = vi.fn();
  const client = {
    query: vi.fn(async (text: string) => {
      queries.push(text);
      if (text.includes('pg_advisory_unlock')) {
        if (unlock === 'throws') throw new Error('connection terminated');
        return { rows: [{ unlocked: unlock === 'released' }] };
      }
      if (text.includes('pg_try_advisory_xact_lock')) return { rows: [{ free: true }] };
      return { rows: [] };
    }),
    release,
  } as unknown as PoolClient;
  return { pool: { connect: async () => client }, queries, release };
}

describe('withEntryContainerRollingLock', () => {
  it('takes the lock, runs fn, releases the lock and returns the connection', async () => {
    const { pool, queries, release } = fakePool();
    const result = await withEntryContainerRollingLock(pool, 'p1', async () => 'done');
    expect(result).toBe('done');
    expect(queries).toEqual([
      'select pg_advisory_lock(hashtext($1::text))',
      'select pg_advisory_unlock(hashtext($1::text)) as unlocked',
    ]);
    expect(release).toHaveBeenCalledWith(undefined);
  });

  it('destroys the connection when unlock says the lock was not held', async () => {
    const { pool, release } = fakePool('not_held');
    await expect(withEntryContainerRollingLock(pool, 'p1', async () => 'done')).resolves.toBe(
      'done',
    );
    expect(release).toHaveBeenCalledTimes(1);
    expect(release.mock.calls[0]?.[0]).toBeInstanceOf(Error);
  });

  it('destroys the connection when unlock fails, keeping the error fn threw', async () => {
    const { pool, release } = fakePool('throws');
    await expect(
      withEntryContainerRollingLock(pool, 'p1', async () => {
        throw new Error('stop failed');
      }),
    ).rejects.toThrow('stop failed');
    expect(release.mock.calls[0]?.[0]).toBeInstanceOf(Error);
  });

  it('releases the lock when fn throws', async () => {
    const { pool, queries, release } = fakePool();
    await expect(
      withEntryContainerRollingLock(pool, 'p1', async () => {
        throw new Error('stop failed');
      }),
    ).rejects.toThrow('stop failed');
    expect(queries.at(-1)).toContain('pg_advisory_unlock');
    expect(release).toHaveBeenCalledWith(undefined);
  });
});

describe('isEntryContainerRolling', () => {
  it('only tries the lock, keyed per person, and returns the connection', async () => {
    const { pool, queries, release } = fakePool();
    await expect(isEntryContainerRolling(pool, 'p1')).resolves.toBe(false);
    expect(queries).toEqual(['select pg_try_advisory_xact_lock(hashtext($1::text)) as free']);
    expect(release).toHaveBeenCalledTimes(1);
    expect(entryContainerRollingLockKey('p1')).toBe('roll_entry_containers:p1');
  });
});
