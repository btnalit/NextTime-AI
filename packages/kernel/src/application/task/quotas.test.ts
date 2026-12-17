import type { PoolClient } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_QUOTA_VALUES,
  HARD_MAX_DEPTH,
  InvalidQuotaValueError,
  QUOTA_KEY_VALUES,
  UnknownQuotaKeyError,
  listQuotas,
  resolveQuotas,
  setQuotaValue,
  taskTokenBudget,
} from './quotas.js';

/**
 * application/task/quotas.test: pure/no-real-DB unit tests — a fake `PoolClient` (a `.query()`
 * stub returning canned rows) stands in for Postgres, matching the "unit with fakes" style
 * docs/development-tasks.md S2.7 calls for (quota depth clamping, set_quota validation).
 */

function fakeClient(rows: readonly { key: string; value: unknown }[]): PoolClient {
  return {
    query: async () => ({ rows, rowCount: rows.length }),
  } as unknown as PoolClient;
}

describe('resolveQuotas', () => {
  it('falls back to compiled-in defaults when the workspace has no overrides', async () => {
    const resolved = await resolveQuotas(fakeClient([]), 'ws1');
    expect(resolved).toEqual({
      maxDepth: DEFAULT_QUOTA_VALUES['task.max_depth'],
      maxConcurrentWorkerRunsPerUser:
        DEFAULT_QUOTA_VALUES['task.max_concurrent_worker_runs_per_user'],
      defaultTokenBudget: DEFAULT_QUOTA_VALUES['task.default_token_budget'],
      defaultDurationLimitSec: DEFAULT_QUOTA_VALUES['task.default_duration_limit_sec'],
      dailyCostBudgetUsd: DEFAULT_QUOTA_VALUES['task.daily_cost_budget_usd'],
      evaluationMonthlyCostBudgetUsd: DEFAULT_QUOTA_VALUES['evaluation.monthly_cost_budget_usd'],
      attachmentStorageBytes: DEFAULT_QUOTA_VALUES['attachment.storage_bytes'],
      maxContinuations: DEFAULT_QUOTA_VALUES['task.max_continuations'],
      maxTokenBudget: DEFAULT_QUOTA_VALUES['task.max_token_budget'],
    });
  });

  it('caps a declared Task budget at 2,000,000 by default; an explicit null is no cap (legacy 967 stage 4)', async () => {
    expect(DEFAULT_QUOTA_VALUES['task.max_token_budget']).toBe(2_000_000);
    expect((await resolveQuotas(fakeClient([]), 'ws1')).maxTokenBudget).toBe(2_000_000);
    expect(
      (await resolveQuotas(fakeClient([{ key: 'task.max_token_budget', value: 600_000 }]), 'ws1'))
        .maxTokenBudget,
    ).toBe(600_000);
    expect(
      (await resolveQuotas(fakeClient([{ key: 'task.max_token_budget', value: null }]), 'ws1'))
        .maxTokenBudget,
    ).toBeNull();
  });

  it('continues a Task at most three times by default; 0 turns continuation off (legacy 967 stage 3, W3-2)', async () => {
    expect(DEFAULT_QUOTA_VALUES['task.max_continuations']).toBe(3);
    expect((await resolveQuotas(fakeClient([]), 'ws1')).maxContinuations).toBe(3);
    expect(
      (await resolveQuotas(fakeClient([{ key: 'task.max_continuations', value: 0 }]), 'ws1'))
        .maxContinuations,
    ).toBe(0);
  });

  it('applies a workspace override for one key, leaving the rest at defaults', async () => {
    const resolved = await resolveQuotas(
      fakeClient([{ key: 'task.max_concurrent_worker_runs_per_user', value: 2 }]),
      'ws1',
    );
    expect(resolved.maxConcurrentWorkerRunsPerUser).toBe(2);
    expect(resolved.maxDepth).toBe(HARD_MAX_DEPTH);
  });

  it('clamps task.max_depth to HARD_MAX_DEPTH even if a stored override somehow exceeds it', async () => {
    const resolved = await resolveQuotas(fakeClient([{ key: 'task.max_depth', value: 99 }]), 'ws1');
    expect(resolved.maxDepth).toBe(HARD_MAX_DEPTH);
  });

  it('a workspace override may tighten max_depth below the hard ceiling', async () => {
    const resolved = await resolveQuotas(fakeClient([{ key: 'task.max_depth', value: 1 }]), 'ws1');
    expect(resolved.maxDepth).toBe(1);
  });

  it('an explicit null override for a nullable key means unlimited', async () => {
    const resolved = await resolveQuotas(
      fakeClient([{ key: 'task.default_token_budget', value: null }]),
      'ws1',
    );
    expect(resolved.defaultTokenBudget).toBeNull();
  });

  // M2: a new workspace's daily cost is capped at $10; one that existed before M2 holds an explicit
  // null row (migrations/task/0017), which still reads as unlimited.
  it('caps the daily cost at $10 by default; an explicit null row is unlimited', async () => {
    expect(DEFAULT_QUOTA_VALUES['task.daily_cost_budget_usd']).toBe(10);
    expect((await resolveQuotas(fakeClient([]), 'ws1')).dailyCostBudgetUsd).toBe(10);
    const unlimited = await resolveQuotas(
      fakeClient([{ key: 'task.daily_cost_budget_usd', value: null }]),
      'ws1',
    );
    expect(unlimited.dailyCostBudgetUsd).toBeNull();
  });
});

describe('listQuotas', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T17:30:00.000Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Answers the override read with `rows` and today's cost sum with `spent`. */
  function listingClient(
    rows: readonly { key: string; value: unknown; updated_by: string | null; updated_at: Date }[],
    spent: string,
  ): PoolClient {
    return {
      query: async (sql: string) =>
        sql.includes('from llm_usage')
          ? { rows: [{ total: spent }], rowCount: 1 }
          : { rows, rowCount: rows.length },
    } as unknown as PoolClient;
  }

  it('puts what the workspace spent today and when that starts again on the daily cost entry only (M2)', async () => {
    const entries = await listQuotas(listingClient([], '4.25'), 'ws1');
    expect(entries.map((entry) => entry.key)).toEqual([...QUOTA_KEY_VALUES]);
    const daily = entries.find((entry) => entry.key === 'task.daily_cost_budget_usd');
    expect(daily).toEqual({
      key: 'task.daily_cost_budget_usd',
      value: 10,
      isDefault: true,
      updatedBy: null,
      updatedAt: null,
      used: 4.25,
      resetsAt: '2026-12-04T00:00:00.000Z',
    });
    for (const entry of entries.filter((e) => e.key !== 'task.daily_cost_budget_usd')) {
      expect(entry, entry.key).not.toHaveProperty('used');
      expect(entry, entry.key).not.toHaveProperty('resetsAt');
    }
  });

  it('also on an override, unlimited included', async () => {
    const at = new Date('2026-12-03T00:00:00.000Z');
    const entries = await listQuotas(
      listingClient(
        [{ key: 'task.daily_cost_budget_usd', value: null, updated_by: 'p1', updated_at: at }],
        '0',
      ),
      'ws1',
    );
    expect(entries.find((entry) => entry.key === 'task.daily_cost_budget_usd')).toEqual({
      key: 'task.daily_cost_budget_usd',
      value: null,
      isDefault: false,
      updatedBy: 'p1',
      updatedAt: at.toISOString(),
      used: 0,
      resetsAt: '2026-12-04T00:00:00.000Z',
    });
  });

  it('reads an unlimited row the upgrade wrote (no one set it) as not the default', async () => {
    const at = new Date('2026-12-03T00:00:00.000Z');
    const entries = await listQuotas(
      listingClient(
        [{ key: 'task.daily_cost_budget_usd', value: null, updated_by: null, updated_at: at }],
        '1.5',
      ),
      'ws1',
    );
    expect(entries.find((entry) => entry.key === 'task.daily_cost_budget_usd')).toEqual({
      key: 'task.daily_cost_budget_usd',
      value: null,
      isDefault: false,
      updatedBy: null,
      updatedAt: at.toISOString(),
      used: 1.5,
      resetsAt: '2026-12-04T00:00:00.000Z',
    });
  });
});

describe('setQuotaValue', () => {
  function capturingClient(): { client: PoolClient; calls: unknown[][] } {
    const calls: unknown[][] = [];
    const client = {
      query: async (text: string, values: unknown[]) => {
        calls.push([text, values]);
        return {
          rows: [
            {
              workspace_id: 'ws1',
              key: values[1],
              value: JSON.parse(values[2] as string),
              updated_by: values[3],
              updated_at: new Date(),
            },
          ],
          rowCount: 1,
        };
      },
    } as unknown as PoolClient;
    return { client, calls };
  }

  it('rejects an unknown key', async () => {
    const { client } = capturingClient();
    await expect(
      setQuotaValue(client, 'ws1', { key: 'not_a_real_key', value: 1, updatedBy: 'p1' }),
    ).rejects.toThrow(UnknownQuotaKeyError);
  });

  it('rejects task.max_depth above the hard ceiling', async () => {
    const { client } = capturingClient();
    await expect(
      setQuotaValue(client, 'ws1', {
        key: 'task.max_depth',
        value: HARD_MAX_DEPTH + 1,
        updatedBy: 'p1',
      }),
    ).rejects.toThrow(InvalidQuotaValueError);
  });

  it('rejects a non-numeric value for a numeric key', async () => {
    const { client } = capturingClient();
    await expect(
      setQuotaValue(client, 'ws1', {
        key: 'task.max_concurrent_worker_runs_per_user',
        value: 'not-a-number',
        updatedBy: 'p1',
      }),
    ).rejects.toThrow(InvalidQuotaValueError);
  });

  it('accepts a valid value and upserts it', async () => {
    const { client, calls } = capturingClient();
    const result = await setQuotaValue(client, 'ws1', {
      key: 'task.max_depth',
      value: 2,
      updatedBy: 'p1',
    });
    expect(result.value).toBe(2);
    expect(calls).toHaveLength(1);
    const [, values] = calls[0] as [string, unknown[]];
    expect(values[1]).toBe('task.max_depth');
  });

  it('takes task.max_continuations as a whole number from 0 to 10, never null (legacy 967 stage 3, W3-2)', async () => {
    const { client } = capturingClient();
    for (const value of [null, -1, 11, 1.5, '2']) {
      await expect(
        setQuotaValue(client, 'ws1', { key: 'task.max_continuations', value, updatedBy: 'p1' }),
      ).rejects.toThrow(InvalidQuotaValueError);
    }
    for (const value of [0, 10]) {
      const result = await setQuotaValue(client, 'ws1', {
        key: 'task.max_continuations',
        value,
        updatedBy: 'p1',
      });
      expect(result.value).toBe(value);
    }
  });

  it('takes task.max_token_budget as a whole number from 1, or null for no cap (legacy 967 stage 4)', async () => {
    const { client } = capturingClient();
    for (const value of [0, -1, 1.5, '2']) {
      await expect(
        setQuotaValue(client, 'ws1', { key: 'task.max_token_budget', value, updatedBy: 'p1' }),
      ).rejects.toThrow(InvalidQuotaValueError);
    }
    for (const value of [1, 2_000_000, 50_000_000, null]) {
      const result = await setQuotaValue(client, 'ws1', {
        key: 'task.max_token_budget',
        value,
        updatedBy: 'p1',
      });
      expect(result.value).toBe(value);
    }
  });

  it('accepts an explicit null for a nullable key', async () => {
    const { client } = capturingClient();
    const result = await setQuotaValue(client, 'ws1', {
      key: 'task.daily_cost_budget_usd',
      value: null,
      updatedBy: 'p1',
    });
    expect(result.value).toBeNull();
  });
});

// Legacy 967 stage 4 (docs/tool-result-and-budget-design-2026-11-27.md §4.5): what one Task starts
// with. A declaration takes the place of the workspace default and is held to the cap; the cap
// holds declarations only, so an owner's own default (unlimited included) is what it was.
describe('taskTokenBudget', () => {
  const quotas = (defaultTokenBudget: number | null, maxTokenBudget: number | null) => ({
    defaultTokenBudget,
    maxTokenBudget,
  });

  it('takes the workspace default when nothing is declared, whatever the cap', () => {
    expect(taskTokenBudget(quotas(200_000, 2_000_000), undefined)).toBe(200_000);
    expect(taskTokenBudget(quotas(null, 2_000_000), undefined)).toBeNull();
    expect(taskTokenBudget(quotas(5_000_000, 2_000_000), undefined)).toBe(5_000_000);
  });

  it('takes what is declared in place of the default, above it or below it', () => {
    expect(taskTokenBudget(quotas(200_000, 2_000_000), 600_000)).toBe(600_000);
    expect(taskTokenBudget(quotas(200_000, 2_000_000), 50_000)).toBe(50_000);
    expect(taskTokenBudget(quotas(null, 2_000_000), 600_000)).toBe(600_000);
  });

  it('holds what is declared to the cap; no cap, what is declared', () => {
    expect(taskTokenBudget(quotas(200_000, 2_000_000), 2_000_000)).toBe(2_000_000);
    expect(taskTokenBudget(quotas(200_000, 2_000_000), 2_000_001)).toBe(2_000_000);
    expect(taskTokenBudget(quotas(200_000, 600_000), 2_000_000)).toBe(600_000);
    expect(taskTokenBudget(quotas(200_000, null), 9_000_000)).toBe(9_000_000);
  });
});
