import { describe, expect, it } from 'vitest';
import { type DailyUsageCell, type DailyUsageCounts, assembleDailyUsage, daysOf } from './daily.js';

/**
 * governance/llm-usage/daily (CB8, design §3.1): how per-day cells are laid out — every day of the
 * window, the groups that cost most named and the rest added up, and each day's groups adding up
 * to the day.
 */

function counts(costMicroUsd: number, calls = 1): DailyUsageCounts {
  return {
    calls,
    refusedCalls: 0,
    inputTokens: calls * 10,
    outputTokens: calls * 2,
    costMicroUsd,
    unpricedCalls: 0,
    memoryCalls: 0,
    memoryCostMicroUsd: 0,
  };
}

function cell(
  day: string,
  key: string,
  micro: number,
  calls = 1,
): DailyUsageCell<{ name: string }> {
  return { day, key, group: { name: key }, counts: counts(micro, calls) };
}

function sum(list: readonly DailyUsageCounts[]): DailyUsageCounts {
  return list.reduce(
    (a, b) => ({
      calls: a.calls + b.calls,
      refusedCalls: a.refusedCalls + b.refusedCalls,
      inputTokens: a.inputTokens + b.inputTokens,
      outputTokens: a.outputTokens + b.outputTokens,
      costMicroUsd: a.costMicroUsd + b.costMicroUsd,
      unpricedCalls: a.unpricedCalls + b.unpricedCalls,
      memoryCalls: a.memoryCalls + b.memoryCalls,
      memoryCostMicroUsd: a.memoryCostMicroUsd + b.memoryCostMicroUsd,
    }),
    counts(0, 0),
  );
}

const WINDOW = { from: '2026-02-27', to: '2026-03-02' };

describe('daysOf', () => {
  it('lists every UTC day of the window, both ends included, across a month end', () => {
    expect(daysOf('2026-02-27', '2026-03-02')).toEqual([
      '2026-02-27',
      '2026-02-28',
      '2026-03-01',
      '2026-03-02',
    ]);
    expect(daysOf('2026-03-02', '2026-03-02')).toEqual(['2026-03-02']);
  });
});

describe('assembleDailyUsage', () => {
  it('gives every day of the window, a day without cells as all 0 and no groups', () => {
    const out = assembleDailyUsage(WINDOW, [
      { day: '2026-03-01', key: null, group: null, counts: counts(5, 2) },
    ]);
    expect(out.days.map((day) => day.date)).toEqual(daysOf(WINDOW.from, WINDOW.to));
    expect(out.days[0]?.totals).toEqual(counts(0, 0));
    expect(out.days[2]?.totals).toEqual(counts(5, 2));
    expect(out.days.every((day) => day.groups.length === 0)).toBe(true);
    expect(out.groups).toEqual([]);
  });

  it('keeps memory learning apart inside each total, the added-up rest included', () => {
    const learning = (
      day: string,
      key: string,
      micro: number,
    ): DailyUsageCell<{ name: string }> => {
      const entry = cell(day, key, micro);
      return {
        ...entry,
        counts: { ...entry.counts, memoryCalls: 1, memoryCostMicroUsd: micro },
      };
    };
    const out = assembleDailyUsage(
      WINDOW,
      [
        cell('2026-03-01', 'a', 500),
        learning('2026-03-01', 'b', 30),
        learning('2026-03-02', 'c', 20),
      ],
      1,
    );
    expect(out.days[2]?.totals).toMatchObject({
      calls: 2,
      costMicroUsd: 530,
      memoryCalls: 1,
      memoryCostMicroUsd: 30,
    });
    expect(out.groups.at(-1)).toMatchObject({
      kind: 'others',
      totals: { calls: 2, costMicroUsd: 50, memoryCalls: 2, memoryCostMicroUsd: 50 },
    });
  });

  it('names the groups that cost most, then made most calls, then by key; the rest are one group', () => {
    const cells = [
      cell('2026-02-27', 'c', 300),
      cell('2026-02-28', 'a', 100, 1),
      cell('2026-02-28', 'b', 100, 3),
      cell('2026-03-01', 'd', 100, 1),
      cell('2026-03-02', 'e', 0, 9),
      cell('2026-03-02', 'c', 50),
    ];
    const out = assembleDailyUsage(WINDOW, cells, 3);
    expect(
      out.groups.map((g) => (g.kind === 'named' ? g.group.name : `others:${g.groupCount}`)),
    ).toEqual(['c', 'b', 'a', 'others:2']);
    // The window totals of a named group and of the rest.
    expect(out.groups[0]?.totals).toEqual(sum([counts(300), counts(50)]));
    expect(out.groups[3]?.totals).toEqual(sum([counts(100, 1), counts(0, 9)]));
    // Ties on cost are broken by calls (b before a, though a comes first by key), and on both by
    // key (a before d).
  });

  it('names the group it is told to keep whatever its rank, in its place, in one of the slots (C-006 TR4c)', () => {
    const cells = [
      cell('2026-02-27', 'a', 300),
      cell('2026-02-28', 'b', 200),
      cell('2026-02-28', 'c', 100),
      cell('2026-03-01', 'kept', 50),
      cell('2026-03-02', 'd', 10),
    ];
    const names = (out: ReturnType<typeof assembleDailyUsage<{ name: string }>>) =>
      out.groups.map((g) => (g.kind === 'named' ? g.group.name : `others:${g.groupCount}`));
    // Ranked a, b, c, kept, d: three slots hold a, b and the kept one; c and d are added up.
    const out = assembleDailyUsage(WINDOW, cells, 3, 'kept');
    expect(names(out)).toEqual(['a', 'b', 'kept', 'others:2']);
    expect(out.groups[3]?.totals).toEqual(sum([counts(100), counts(10)]));
    for (const day of out.days)
      expect(sum(day.groups.map((entry) => entry.counts))).toEqual(day.totals);
    // Ranked within the slots anyway, it changes nothing; absent, the slots are the others'.
    expect(names(assembleDailyUsage(WINDOW, cells, 5, 'kept'))).toEqual([
      'a',
      'b',
      'c',
      'kept',
      'd',
    ]);
    expect(names(assembleDailyUsage(WINDOW, cells, 3, 'absent'))).toEqual([
      'a',
      'b',
      'c',
      'others:2',
    ]);
  });

  it('adds up each day’s group entries to the day, the folded groups included', () => {
    const cells = [
      cell('2026-02-28', 'a', 7, 2),
      cell('2026-02-28', 'b', 11),
      cell('2026-02-28', 'c', 13),
      cell('2026-02-28', 'd', 17),
      cell('2026-03-02', 'a', 19),
      cell('2026-03-02', 'd', 23),
    ];
    const out = assembleDailyUsage(WINDOW, cells, 2);
    for (const day of out.days) {
      expect(sum(day.groups.map((entry) => entry.counts))).toEqual(day.totals);
      // Entries are in group order and name only groups that had a call that day.
      expect(day.groups.map((entry) => entry.group)).toEqual(
        [...day.groups.map((entry) => entry.group)].sort((x, y) => x - y),
      );
    }
    expect(out.days[1]?.groups.map((entry) => entry.group)).toEqual([0, 1, 2]);
    expect(out.days[3]?.groups.map((entry) => entry.group)).toEqual([0, 1]);
    // And the window: the groups add up to the days.
    expect(sum(out.groups.map((group) => group.totals))).toEqual(
      sum(out.days.map((d) => d.totals)),
    );
  });

  it('gives the same answer whatever order the cells come in', () => {
    const cells = [
      cell('2026-02-27', 'x', 5),
      cell('2026-02-28', 'y', 5),
      cell('2026-03-01', 'z', 5),
      cell('2026-03-02', 'x', 1),
    ];
    const forward = assembleDailyUsage(WINDOW, cells, 2);
    const backward = assembleDailyUsage(WINDOW, [...cells].reverse(), 2);
    expect(backward).toEqual(forward);
  });
});
