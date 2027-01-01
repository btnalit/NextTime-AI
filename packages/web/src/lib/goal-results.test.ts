import { describe, expect, it } from 'vitest';
import { BUSY_STATS, goalStats, originStats } from '../components/goals/goal-stats.test-helpers.js';
import {
  NOT_CHECKABLE_KEYS,
  checkShapeName,
  endedText,
  goalStatsParams,
  noGoalsEnded,
  notCheckableLines,
  platformCheckedLines,
  shareFigure,
  sumLines,
} from './goal-results.js';
import type { Translate } from './i18n.js';

const zh: Translate = (text) => text;
const en: Translate = (_, text) => text;
const words = { of: ['目标', 'goal', 'goals'], none: ['没有', 'none'] } as const;

describe('goalStatsParams', () => {
  const now = Date.parse('2027-01-01T23:30:00-08:00');

  it('asks for whole UTC days, today’s among them', () => {
    expect(goalStatsParams('30', now)).toEqual({ from: '2026-12-04', before: '2027-01-03' });
    expect(goalStatsParams('90', now)).toEqual({ from: '2026-10-05', before: '2027-01-03' });
  });

  it('asks for everything with neither end', () => {
    expect(goalStatsParams('all', now)).toEqual({});
  });
});

describe('shareFigure', () => {
  it('gives a percentage from ten on, with the counts behind it', () => {
    expect(shareFigure(7, 10, words, zh)).toEqual({ value: '70%', sub: '7 / 10 个目标' });
  });

  it('gives the two counts below ten, and says why', () => {
    expect(shareFigure(9, 9, words, zh)).toEqual({
      value: '9 / 9',
      sub: '目标只有 9 个，不到 10 个不给百分比',
    });
    expect(shareFigure(1, 1, words, en).sub).toBe('Only 1 goal; no percentage below 10');
  });

  it('says all or none only when it is', () => {
    const value = (part: number, whole: number, t: Translate = zh) =>
      shareFigure(part, whole, words, t).value;
    expect(value(1000, 1000)).toBe('100%');
    expect(value(998, 1000)).toBe('超过 99%');
    expect(value(994, 1000)).toBe('99%');
    expect(value(0, 10000)).toBe('0%');
    expect(value(3, 10000)).toBe('不到 1%');
    expect(value(3, 10000, en)).toBe('Under 1%');
    expect(value(9999, 10000, en)).toBe('Over 99%');
  });

  it('says there is nothing to count rather than 0%', () => {
    expect(shareFigure(0, 0, words, zh)).toEqual({ value: '—', sub: '没有' });
  });
});

describe('the classes of goals', () => {
  const { platformChecked } = BUSY_STATS.requested;

  it('add up to the goals the platform could check', () => {
    expect(sumLines(platformCheckedLines(platformChecked, zh))).toBe(platformChecked.total);
  });

  it('name every reason the kernel counts, once each, and leave out the empty ones', () => {
    const one = Object.fromEntries(NOT_CHECKABLE_KEYS.map((key) => [key, 1]));
    const lines = notCheckableLines(one as unknown as typeof platformChecked.notCheckable, zh);
    expect(lines.map((line) => line.key).sort()).toEqual(
      Object.keys(platformChecked.notCheckable).sort(),
    );
    expect(new Set(lines.map((line) => line.label)).size).toBe(lines.length);
    expect(notCheckableLines(platformChecked.notCheckable, zh).map((line) => line.key)).toEqual([
      'noPlatformCheckActing',
      'noPlatformCheck',
      'holdOnly',
      'alreadyTrue',
      'notSeen',
      'notLookedAt',
    ]);
  });
});

it('endedText names how goals ended, the empty ways left out', () => {
  expect(endedText(BUSY_STATS.requested.goals, zh)).toBe('达成 43 · 没达成 7 · 取消 6 · 失败 2');
  expect(endedText(BUSY_STATS.scheduled.goals, zh)).toBe('达成 6 · 没达成 1 · 只报告 23');
});

it('a check is named by what it looks at; a gate or relation that is gone is said in words', () => {
  const [first, second, third] = BUSY_STATS.checkShapes;
  if (!first || !second || !third) throw new Error('three shapes');
  expect(checkShapeName(first, zh)).toEqual({ name: 'http_status', code: true, on: '主站监控' });
  expect(checkShapeName(second, zh).on).toBe('已移除的系统');
  expect(checkShapeName(third, zh)).toEqual({
    name: '其他关系',
    code: false,
    on: '图谱里的事实',
  });
  expect(checkShapeName({ ...third, linkType: 'runs_on' }, zh)).toMatchObject({
    name: 'runs_on',
    code: true,
  });
});

it('noGoalsEnded looks at both origins', () => {
  const ended = originStats({ goals: { ...originStats().goals, ended: 1, cancelled: 1 } });
  expect(noGoalsEnded(goalStats())).toBe(true);
  expect(noGoalsEnded(goalStats({ requested: ended }))).toBe(false);
  expect(noGoalsEnded(goalStats({ scheduled: ended }))).toBe(false);
});
