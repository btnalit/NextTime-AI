import type {
  LlmUsageFiguresWire,
  PlatformLlmUsageDailyWire,
  WorkspaceLlmUsageDailyWire,
} from '@nexttime/shared';
import { formatUsd } from './eval-runs.js';
import type { Lang, Translate } from './i18n.js';
import { principalShownName } from './labels.js';

/**
 * lib/usage-daily (CB8-2, C-029 / C-031): what the console says about a daily model-usage read
 * (`get_llm_usage_daily`, `platform_llm_usage_daily`). No React, no capability calls
 * (`components/usage/UsageTrend.tsx` does those).
 *
 * The days are UTC days — the day the daily cost budget resets on — so a day is written from its
 * `YYYY-MM-DD` as it is, never moved into the reader's time zone.
 */

export type UsageDailyWire = WorkspaceLlmUsageDailyWire | PlatformLlmUsageDailyWire;
export type UsageGroupWire = UsageDailyWire['groups'][number];

/** What the columns measure: the cost of the priced calls, or the calls that reached a model. */
export type UsageMetric = 'cost' | 'calls';

/** `12/03` — the axis under the first and the last column. */
export function utcDayTick(date: string): string {
  return `${date.slice(5, 7)}/${date.slice(8, 10)}`;
}

/** 「12月3日」 / "Dec 3" — a day in the readout and the table. */
export function utcDayLabel(date: string, lang: Lang): string {
  const month = Number(date.slice(5, 7));
  const day = Number(date.slice(8, 10));
  if (lang === 'en') {
    const name = new Intl.DateTimeFormat('en', { month: 'short', timeZone: 'UTC' }).format(
      new Date(Date.UTC(2000, month - 1, 1)),
    );
    return `${name} ${day}`;
  }
  return `${month}月${day}日`;
}

/** A count with the reader's digit grouping (1,284). */
export function formatCount(value: number, lang: Lang): string {
  return new Intl.NumberFormat(lang === 'en' ? 'en' : 'zh-CN').format(value);
}

/** A token count, compact past ten thousand (「12.9万」 / "12.9K"). */
export function formatTokens(value: number, lang: Lang): string {
  return new Intl.NumberFormat(lang === 'en' ? 'en' : 'zh-CN', {
    notation: value >= 10_000 ? 'compact' : 'standard',
    maximumFractionDigits: 1,
  }).format(value);
}

/** A cost in the readout and the tables: cents, 「<$0.01」 for a sliver. */
export function formatCost(value: number): string {
  return formatUsd(value);
}

/** A gridline's number: as few decimals as the scale's top needs (`$0.30`, `$2.5`, `$1,500`). */
export function costTick(value: number, top: number): string {
  const digits = top < 1 ? 2 : top < 10 ? 1 : 0;
  return `$${value.toLocaleString('en', {
    minimumFractionDigits: value === 0 ? 0 : digits,
    maximumFractionDigits: digits,
  })}`;
}

/** A gridline's number on the calls scale (`1,500`, `12K`). */
export function callsTick(value: number, lang: Lang): string {
  return new Intl.NumberFormat(lang === 'en' ? 'en' : 'zh-CN', {
    notation: value >= 10_000 ? 'compact' : 'standard',
    maximumFractionDigits: 1,
  }).format(value);
}

export function metricValue(figures: LlmUsageFiguresWire, metric: UsageMetric): number {
  return metric === 'cost' ? figures.costUsd : figures.calls;
}

/**
 * The ranking in the order of the figure the chart shows (#1758 UX P3). The kernel orders the named
 * groups by cost, then by calls; by calls they are re-sorted most first, a tie kept in the kernel's
 * order. The groups folded into 「其他」 stay last either way: which ones were folded is the kernel's
 * choice by cost, so a group of many cheap calls can still sit inside it.
 */
export function rankedGroups(
  groups: readonly UsageGroupWire[],
  metric: UsageMetric,
): readonly UsageGroupWire[] {
  if (metric === 'cost') return groups;
  const named = groups.filter((group) => group.kind !== 'others');
  const others = groups.filter((group) => group.kind === 'others');
  // Array.prototype.sort is stable, so equal calls keep the kernel's order.
  return [...named.sort((a, b) => b.calls - a.calls), ...others];
}

/** The window's totals: the days added up (each day is already the sum of its groups). */
export function windowTotals(read: UsageDailyWire): LlmUsageFiguresWire {
  const totals: LlmUsageFiguresWire = {
    calls: 0,
    refusedCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    unpricedCalls: 0,
    memoryCalls: 0,
    memoryCostUsd: 0,
  };
  let costMicro = 0;
  let memoryCostMicro = 0;
  for (const day of read.days) {
    totals.calls += day.calls;
    totals.refusedCalls += day.refusedCalls;
    totals.inputTokens += day.inputTokens;
    totals.outputTokens += day.outputTokens;
    totals.unpricedCalls += day.unpricedCalls;
    totals.memoryCalls += day.memoryCalls;
    // In micro-dollars, as the kernel adds them, so thirty days of cents do not drift.
    costMicro += Math.round(day.costUsd * 1_000_000);
    memoryCostMicro += Math.round(day.memoryCostUsd * 1_000_000);
  }
  totals.costUsd = costMicro / 1_000_000;
  totals.memoryCostUsd = memoryCostMicro / 1_000_000;
  return totals;
}

/** Nothing at all happened in the window: no call reached a model and none was refused. */
export function windowIsEmpty(read: UsageDailyWire): boolean {
  return read.days.every((day) => day.calls === 0 && day.refusedCalls === 0);
}

/** A group's name in the ranking: the person (an internal service by what it is, 「评测服务」),
 *  the model as `provider/model`, the workspace's name, the scheduled task's name (TR4c), 「不是
 *  定时任务发起的」 for every other call, or 「其他 N 组」. */
export function usageGroupName(group: UsageGroupWire, t: Translate): string {
  switch (group.kind) {
    case 'member':
      return principalShownName(group.name, t) ?? group.principalId;
    case 'model':
      return `${group.provider}/${group.model}`;
    case 'workspace':
      return group.name;
    case 'trigger':
      // The kernel names every one (each has a revision in force); never a blank row.
      return group.name !== '' ? group.name : t('未命名的定时任务', 'Unnamed scheduled task');
    case 'no_trigger':
      return t('不是定时任务发起的', 'Not from a scheduled task');
    case 'others':
      return t(`其他 ${group.groupCount} 组`, `${group.groupCount} more`);
  }
}

/** A row key for the ranking: unique within one read. */
export function usageGroupKey(group: UsageGroupWire): string {
  switch (group.kind) {
    case 'member':
      return `member:${group.principalId}`;
    case 'model':
      return `model:${group.provider}/${group.model}`;
    case 'workspace':
      return `workspace:${group.workspaceId}`;
    case 'trigger':
      return `trigger:${group.triggerId}`;
    case 'no_trigger':
      return 'no_trigger';
    case 'others':
      return 'others';
  }
}
