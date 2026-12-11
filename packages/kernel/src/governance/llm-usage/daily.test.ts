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

  it('names the groups that cost most, then made most calls, then by key; the rest are one group', () => {
    const cells = [
      cell('2026-02-27', 'c', 300),
      cell('2026-02-28', 'a', 100, 3),
      cell('2026-02-28', 'b', 100, 1),
      cell('2026-03-01', 'd', 100, 1),
      cell('2026-03-02', 'e', 0, 9),
      cell('2026-03-02', 'c', 50),
    ];
    const out = assembleDailyUsage(WINDOW, cells, 3);
    expect(
      out.groups.map((g) => (g.kind === 'named' ? g.group.name : `others:${g.groupCount}`)),
    ).toEqual(['c', 'a', 'b', 'others:2']);
    // The window totals of a named group and of the rest.
    expect(out.groups[0]?.totals).toEqual(sum([counts(300), counts(50)]));
    expect(out.groups[3]?.totals).toEqual(sum([counts(100, 1), counts(0, 9)]));
    // Ties on cost are broken by calls (a before b), and on both by key (b before d).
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
