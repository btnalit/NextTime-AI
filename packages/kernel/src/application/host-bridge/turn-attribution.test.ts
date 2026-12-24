import type { PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RECENT_TURN_WINDOW_MINUTES,
  findAttributableTurn,
  findAttributableTurnForSession,
} from './turn-attribution.js';

/**
 * Unit tests (fake `pg` client, no Postgres) for `findAttributableTurn` /
 * `findAttributableTurnForSession` — mirrors the fake-client pattern already used throughout this
 * package (e.g. application/chat/recovery.test.ts, application/outbox/dispatcher.test.ts): a
 * `client.query` mock that records each call and returns canned rows in call order, so these tests
 * assert on exactly what SQL/params this module issues without touching Postgres. Which Turn the
 * query picks is covered against a real Postgres by application/chat/turn-queue.integration.test.ts,
 * and through its two callers by `egress-observations.integration.test.ts` and
 * interfaces/http/internal/llm-usage.integration.test.ts.
 */

interface QueryCall {
  readonly text: string;
  readonly values?: readonly unknown[];
}

function fakeClient(responses: readonly { rows: unknown[] }[]): {
  client: PoolClient;
  calls: QueryCall[];
} {
  const calls: QueryCall[] = [];
  let call = 0;
  const client = {
    query: vi.fn(async (text: string, values?: unknown[]) => {
      calls.push({ text: text.trim(), values });
      const response = responses[call] ?? { rows: [] };
      call++;
      return { rows: response.rows, rowCount: response.rows.length };
    }),
  };
  return { client: client as unknown as PoolClient, calls };
}

const OWNER = { workspaceId: 'ws-1', principalId: 'p-1' };

describe('findAttributableTurn', () => {
  it('asks once for the Turn that had begun last at `at`, among the entry agent’s', async () => {
    const { client, calls } = fakeClient([
      { rows: [{ id: 'turn-running', running: true, recent: true }] },
    ]);
    const at = new Date('2026-09-01T00:00:00.000Z');

    const result = await findAttributableTurn(client, { ...OWNER, at });

    expect(result).toEqual({ id: 'turn-running', wasRunning: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toContain("a.started_at < $3::timestamptz + interval '1 millisecond'");
    expect(calls[0]?.text).toContain('order by a.started_at desc');
    // S11 AA4c: no admin session named — the entry agent's Turns.
    expect(calls[0]?.values).toEqual([
      'ws-1',
      'p-1',
      at.toISOString(),
      DEFAULT_RECENT_TURN_WINDOW_MINUTES,
      false,
      null,
    ]);
  });

  it('without `at` it is happening now, by the database’s clock', async () => {
    const { client, calls } = fakeClient([
      { rows: [{ id: 'turn-running', running: true, recent: true }] },
    ]);

    await findAttributableTurn(client, OWNER);

    expect(calls[0]?.values?.[2]).toBeNull();
  });

  it('a Turn that had ended counts within the window only', async () => {
    const recent = fakeClient([{ rows: [{ id: 'turn-recent', running: false, recent: true }] }]);
    expect(
      await findAttributableTurn(recent.client, { ...OWNER, recentTurnWindowMinutes: 7 }),
    ).toEqual({ id: 'turn-recent', wasRunning: false });
    expect(recent.calls[0]?.values?.[3]).toBe(7);

    const older = fakeClient([{ rows: [{ id: 'turn-old', running: false, recent: false }] }]);
    expect(await findAttributableTurn(older.client, OWNER)).toBeUndefined();
  });

  it('a running Turn counts however long ago it began', async () => {
    const { client } = fakeClient([{ rows: [{ id: 'turn-long', running: true, recent: false }] }]);
    expect(await findAttributableTurn(client, OWNER)).toEqual({
      id: 'turn-long',
      wasRunning: true,
    });
  });

  it('returns undefined when no Turn had begun', async () => {
    const { client } = fakeClient([{ rows: [] }]);
    expect(await findAttributableTurn(client, OWNER)).toBeUndefined();
  });
});

describe('findAttributableTurnForSession', () => {
  it('resolves sessionId to principalId, re-points app.principal_id, then applies the same rule', async () => {
    const { client, calls } = fakeClient([
      { rows: [{ principal_id: 'p-1' }] }, // sessions lookup
      { rows: [] }, // set_config
      { rows: [{ id: 'turn-running', running: true, recent: true }] },
    ]);
    const at = new Date('2026-09-01T00:00:00.000Z');

    const result = await findAttributableTurnForSession(client, {
      workspaceId: 'ws-1',
      sessionId: 'session-1',
      at,
    });

    expect(result).toEqual({ id: 'turn-running', wasRunning: true });
    expect(calls).toHaveLength(3);
    expect(calls[0]?.text).toContain('from sessions');
    expect(calls[0]?.values).toEqual(['ws-1', 'session-1']);
    expect(calls[1]?.text).toContain("set_config('app.principal_id'");
    expect(calls[1]?.values).toEqual(['p-1']);
    expect(calls[2]?.values).toEqual(['ws-1', 'p-1', at.toISOString(), 5, false, null]);
  });

  it("S11 AA4c: an admin agent's session attributes to the Turns of that session alone", async () => {
    const { client, calls } = fakeClient([
      { rows: [{ principal_id: 'p-1', kind: 'admin_agent' }] }, // sessions lookup
      { rows: [] }, // set_config
      { rows: [{ id: 'turn-admin', running: true, recent: true }] },
    ]);

    const result = await findAttributableTurnForSession(client, {
      workspaceId: 'ws-1',
      sessionId: 'admin-session-1',
    });

    expect(result).toEqual({ id: 'turn-admin', wasRunning: true });
    expect(calls[2]?.text).toContain("metadata ->> 'sessionId'");
    expect(calls[2]?.values).toEqual(['ws-1', 'p-1', null, 5, true, 'admin-session-1']);
  });

  it('returns undefined without querying activities when the session does not resolve', async () => {
    const { client, calls } = fakeClient([{ rows: [] }]);

    const result = await findAttributableTurnForSession(client, {
      workspaceId: 'ws-1',
      sessionId: 'missing-session',
    });

    expect(result).toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});
