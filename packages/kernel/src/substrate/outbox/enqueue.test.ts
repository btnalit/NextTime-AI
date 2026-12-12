import type { PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { enqueue } from './enqueue.js';

/**
 * Unit tests (fake `pg` client, no Postgres) for substrate/outbox/enqueue.ts's `enqueue()` — mirrors
 * the fake-client pattern already used by adapters/db/pool.test.ts.
 */

function createFakeClient() {
  const calls: Array<{ text: string; values?: unknown[] }> = [];
  const client = {
    query: vi.fn(async (text: string, values?: unknown[]) => {
      calls.push({ text, values });
      return { rows: [], rowCount: 1 };
    }),
  };
  return { client: client as unknown as PoolClient, calls };
}

describe('enqueue', () => {
  it('inserts one row into outbox with workspace_id/event_type/payload from the event', async () => {
    const { client, calls } = createFakeClient();

    await enqueue(client, {
      type: 'FactAsserted',
      workspaceId: 'ws1',
      factId: 'fact1',
      objectId: 'obj1',
      epistemicStatus: 'asserted',
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toContain('insert into outbox');
    expect(calls[0]?.values).toEqual([
      'ws1',
      'FactAsserted',
      JSON.stringify({
        type: 'FactAsserted',
        workspaceId: 'ws1',
        factId: 'fact1',
        objectId: 'obj1',
        epistemicStatus: 'asserted',
      }),
    ]);
  });

  it('rejects a malformed event before issuing any query', async () => {
    const { client, calls } = createFakeClient();

    await expect(
      enqueue(client, {
        type: 'FactAsserted',
        workspaceId: 'ws1',
        factId: 'fact1',
        // @ts-expect-error — deliberately invalid epistemicStatus to exercise runtime validation
        epistemicStatus: 'not-a-real-status',
      }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it('with a delay, writes the moment before which the dispatcher leaves the row alone', async () => {
    const { client, calls } = createFakeClient();

    await enqueue(
      client,
      { type: 'TaskHandoffReported', workspaceId: 'ws1', taskId: 'task1' },
      { delayMs: 10_000 },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toContain('next_attempt_at');
    expect(calls[0]?.text).toContain("now() + $4::bigint * interval '1 millisecond'");
    expect(calls[0]?.values).toEqual([
      'ws1',
      'TaskHandoffReported',
      JSON.stringify({ type: 'TaskHandoffReported', workspaceId: 'ws1', taskId: 'task1' }),
      10_000,
    ]);
  });

  it('without a delay, or with none, writes the row as before: claimable at once', async () => {
    const { client, calls } = createFakeClient();
    const event = {
      type: 'TaskUpdated',
      workspaceId: 'ws1',
      taskId: 'task1',
      status: 'running',
    } as const;

    await enqueue(client, event);
    await enqueue(client, event, {});
    await enqueue(client, event, { delayMs: 0 });

    for (const call of calls) {
      expect(call.text).not.toContain('next_attempt_at');
      expect(call.values).toHaveLength(3);
    }
  });

  it('refuses a delay that is not a whole number of milliseconds from 0 to a day', async () => {
    const { client, calls } = createFakeClient();
    const event = { type: 'TaskHandoffReported', workspaceId: 'ws1', taskId: 'task1' } as const;

    for (const delayMs of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 86_400_001]) {
      await expect(enqueue(client, event, { delayMs })).rejects.toThrow(/delay/);
    }
    expect(calls).toHaveLength(0);
  });

  it('works for every domain event shape (TaskUpdated, a non-Fact example)', async () => {
    const { client, calls } = createFakeClient();

    await enqueue(client, {
      type: 'TaskUpdated',
      workspaceId: 'ws1',
      taskId: 'task1',
      status: 'running',
    });

    expect(calls[0]?.values?.[0]).toBe('ws1');
    expect(calls[0]?.values?.[1]).toBe('TaskUpdated');
  });
});
