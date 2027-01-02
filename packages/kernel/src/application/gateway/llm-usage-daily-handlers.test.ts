import { LLM_USAGE_DAILY_MAX_GROUPS, WorkspaceLlmUsageDailyWireSchema } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import type { DailyUsageRow } from '../../governance/llm-usage/index.js';
import { workspaceLlmUsageDaily } from './llm-usage-daily-handlers.js';

/**
 * application/gateway/llm-usage-daily-handlers.test: `get_llm_usage_daily`'s layout split by
 * scheduled task (C-006 TR4c), from rows as `readDailyUsageRows` returns them — more Triggers than
 * the groups the wire names, and the calls no Trigger made, which are never added up into the rest.
 */

const WINDOW = { from: '2026-12-10', to: '2026-12-11' };

function row(
  day: string,
  triggerId: string | null,
  costMicroUsd: number,
  calls = 1,
): DailyUsageRow {
  return {
    day,
    principalId: null,
    principalKind: null,
    principalName: null,
    provider: null,
    model: null,
    triggerId,
    calls,
    refusedCalls: 0,
    inputTokens: 10 * calls,
    outputTokens: calls,
    costMicroUsd,
    unpricedCalls: 0,
    memoryCalls: 0,
    memoryCostMicroUsd: 0,
  };
}

/** Trigger `n`'s id: a uuid, as the column holds. */
const trigger = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('workspaceLlmUsageDaily split by scheduled task (C-006 TR4c)', () => {
  // 21 Triggers, each costing less than the one before, then the calls no Trigger made — the
  // cheapest of all, spread over both days.
  const triggers = Array.from({ length: 21 }, (_, i) => i + 1);
  const rows: DailyUsageRow[] = [
    ...triggers.map((n) => row('2026-12-10', trigger(n), (22 - n) * 1000)),
    row('2026-12-10', null, 100),
    row('2026-12-11', null, 50, 2),
    row('2026-12-11', trigger(1), 500),
  ];
  const names = new Map(triggers.map((n) => [trigger(n), { name: `scheduled ${n}` }]));
  names.delete(trigger(3)); // read no name: shown as the empty name, not dropped

  const out = WorkspaceLlmUsageDailyWireSchema.parse(
    workspaceLlmUsageDaily(WINDOW, rows, 'trigger', names),
  );

  it('names the costliest Triggers and no_trigger, and adds up the rest', () => {
    expect(out.groupBy).toBe('trigger');
    const named = out.groups.filter((group) => group.kind !== 'others');
    expect(named).toHaveLength(LLM_USAGE_DAILY_MAX_GROUPS);
    // no_trigger takes a slot whatever its rank, and sits last, where its cost ranks it.
    expect(named.at(-1)).toMatchObject({ kind: 'no_trigger', calls: 3 });
    expect(named.slice(0, -1).map((group) => group.kind === 'trigger' && group.triggerId)).toEqual(
      triggers.slice(0, LLM_USAGE_DAILY_MAX_GROUPS - 1).map(trigger),
    );
    expect(named[0]).toMatchObject({ kind: 'trigger', name: 'scheduled 1', calls: 2 });
    expect(named[2]).toMatchObject({ kind: 'trigger', triggerId: trigger(3), name: '' });
    // Triggers 20 and 21 (2000 and 1000 micro-dollars) are the rest.
    expect(out.groups.at(-1)).toMatchObject({ kind: 'others', groupCount: 2, calls: 2 });
    expect(out.groups.at(-1)?.costUsd).toBeCloseTo(0.003, 9);
  });

  it('puts every call in exactly one group each day, and every day of the window is there', () => {
    expect(out.days.map((day) => day.date)).toEqual(['2026-12-10', '2026-12-11']);
    for (const day of out.days) {
      expect(day.groups.reduce((sum, entry) => sum + entry.calls, 0)).toBe(day.calls);
      expect(day.groups.reduce((sum, entry) => sum + entry.costUsd, 0)).toBeCloseTo(day.costUsd, 9);
    }
    const [, second] = out.days;
    // The second day: Trigger 1 (group 0) and no_trigger (the last named group).
    expect(second?.groups.map((entry) => entry.group)).toEqual([0, LLM_USAGE_DAILY_MAX_GROUPS - 1]);
  });

  it('with no call outside a scheduled task, no no_trigger group: all 20 slots go to Triggers', () => {
    const onlyTriggers = WorkspaceLlmUsageDailyWireSchema.parse(
      workspaceLlmUsageDaily(
        WINDOW,
        rows.filter((entry) => entry.triggerId !== null),
        'trigger',
        names,
      ),
    );
    const named = onlyTriggers.groups.filter((group) => group.kind !== 'others');
    expect(named).toHaveLength(LLM_USAGE_DAILY_MAX_GROUPS);
    expect(named.every((group) => group.kind === 'trigger')).toBe(true);
    expect(onlyTriggers.groups.at(-1)).toMatchObject({ kind: 'others', groupCount: 1 });
  });
});
