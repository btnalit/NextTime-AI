import type { PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import type { PoolLike } from '../../adapters/db/pool.js';
import {
  entryContainerRollingLockKey,
  isEntryContainerRolling,
  withEntryContainerRollingLock,
} from './entry-container-rolling.js';

/**
 * Unit tests (no IO) for the rolling lock (legacy 1074 site 14): the stop and the delivery name the
 * same lock, one per person. How the lock's connection is handled — never back to the pool held —
 * is adapters/db/session-lock.test.ts; the lock's meaning (a stop holds it, a delivery defers on it)
 * is exercised against real Postgres in gateway/platform-runtime.integration.test.ts.
 */

function fakePool(): { pool: PoolLike; keys: unknown[]; release: ReturnType<typeof vi.fn> } {
  const keys: unknown[] = [];
  const release = vi.fn();
  const client = {
    query: vi.fn(async (text: string, values?: unknown[]) => {
      keys.push(values?.[0]);
      if (text.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }] };
      if (text.includes('pg_try_advisory_xact_lock')) return { rows: [{ free: true }] };
      return { rows: [{}] };
    }),
    release,
  } as unknown as PoolClient;
  return { pool: { connect: async () => client }, keys, release };
}

describe('entry-container rolling lock', () => {
  it('a roll holds, and a delivery looks at, the one lock of that person', async () => {
    const { pool, keys, release } = fakePool();
    await expect(withEntryContainerRollingLock(pool, 'p1', async () => 'done')).resolves.toBe(
      'done',
    );
    await expect(isEntryContainerRolling(pool, 'p1')).resolves.toBe(false);
    expect(entryContainerRollingLockKey('p1')).toBe('roll_entry_containers:p1');
    expect(keys).toEqual(Array(3).fill('roll_entry_containers:p1'));
    expect(release.mock.calls).toEqual([[undefined], []]);
  });
});
