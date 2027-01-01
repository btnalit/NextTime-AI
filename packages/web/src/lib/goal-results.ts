import {
  type DecisionTimesWire,
  type GoalCheckShapeStatsWire,
  type GoalNotCheckableWire,
  type GoalOriginStatsWire,
  type GoalPlatformCheckedWire,
  type GoalStatsWire,
  STATS_MINIMUM_SAMPLE,
  sampleShare,
} from '@nexttime/shared';
import type { Translate } from './i18n.js';
import type { GoalResultsPeriod } from './router.js';

/**
 * lib/goal-results (RS4-1, docs/goal-stats-read-models-design-2027-01-01.md): what 目标 → 成效 says
 * of `get_goal_stats` — the period it asks for, when a count is enough for a percentage, and the
 * words for each class. Every class the kernel counts has a line here, so that the lines of a card
 * add up to the figure above them.
 */

const DAY_MS = 86_400_000;

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The whole UTC days a period stands for, today among them; nothing for everything. */
export function goalStatsParams(
  period: GoalResultsPeriod,
  now: number = Date.now(),
): { readonly from?: string; readonly before?: string } {
  if (period === 'all') return {};
  return { from: utcDay(now - (Number(period) - 1) * DAY_MS), before: utcDay(now + DAY_MS) };
}

/** A part of a whole as the page's large figure: a percentage once there are enough, the two counts
 *  while there are not, a dash when there is nothing to count. */
export interface ShareFigure {
  readonly value: string;
  /** The line under it: the counts behind a percentage, or why there is none. */
  readonly sub: string;
}

/** What a share is of: the goals in words — English wants the one and the many — and what to say
 *  when there is none. */
export interface ShareWords {
  readonly of: readonly [zh: string, one: string, many: string];
  readonly none: readonly [zh: string, en: string];
}

/** The percentage, or `null` below the sample that is enough for one. Rounded, but never to all or
 *  to none when it is not: the counts stand beside it. */
export function sharePercent(part: number, whole: number, t: Translate): string | null {
  const share = sampleShare(part, whole);
  if (share === null) return null;
  const percent = Math.round(share * 100);
  if (percent === 100 && part < whole) return t('超过 99%', 'Over 99%');
  if (percent === 0 && part > 0) return t('不到 1%', 'Under 1%');
  return `${percent}%`;
}

export function shareFigure(
  part: number,
  whole: number,
  words: ShareWords,
  t: Translate,
): ShareFigure {
  if (whole === 0) return { value: '—', sub: t(words.none[0], words.none[1]) };
  const [zh, one, many] = words.of;
  const percent = sharePercent(part, whole, t);
  return percent === null
    ? {
        value: `${part} / ${whole}`,
        sub: t(
          `${zh}只有 ${whole} 个，不到 ${STATS_MINIMUM_SAMPLE} 个不给百分比`,
          `Only ${whole} ${whole === 1 ? one : many}; no percentage below ${STATS_MINIMUM_SAMPLE}`,
        ),
      }
    : {
        value: percent,
        sub: t(`${part} / ${whole} 个${zh}`, `${part} of ${whole} ${many}`),
      };
}

/** One line of a breakdown: a class, what it means, and how many goals are in it. */
export interface CountLine {
  readonly key: string;
  readonly label: string;
  readonly hint?: string;
  readonly count: number;
}

const counted = (lines: readonly CountLine[]) => lines.filter((line) => line.count > 0);

/** The goals the platform could check, by what came of them: adds up to `total`. */
export function platformCheckedLines(
  checked: GoalPlatformCheckedWire,
  t: Translate,
): readonly CountLine[] {
  return counted([
    {
      key: 'achieved',
      label: t('平台看到做成了', 'The platform saw it done'),
      count: checked.achieved,
    },
    {
      key: 'notAchieved',
      label: t('没达成', 'Not achieved'),
      count: checked.notAchieved,
    },
    {
      key: 'refuted',
      label: t('记为达成，事后标为没达成', 'Recorded achieved, marked as not achieved afterwards'),
      count: checked.refuted,
    },
    {
      key: 'onRequesterWord',
      label: t(
        '检查没通过，请求人仍记为达成',
        'A check did not pass; the requester recorded it achieved',
      ),
      count: checked.onRequesterWord,
    },
    {
      key: 'notConfirmed',
      label: t('检查还没做完就记为达成', 'Recorded achieved before its checks were through'),
      count: checked.notConfirmed,
    },
  ]);
}

const NOT_CHECKABLE: Readonly<
  Record<
    keyof GoalNotCheckableWire,
    { readonly label: readonly [string, string]; readonly hint: readonly [string, string] }
  >
> = {
  noPlatformCheckActing: {
    label: ['会动手，但没有平台能自己看的检查', 'It can act, with no check the platform makes'],
    hint: [
      '计划里加一条看得见结果的检查，就能算进来。',
      'A check in the plan that looks at the result would make it count.',
    ],
  },
  noPlatformCheck: {
    label: [
      '只看不动，没有平台能自己看的检查',
      'It only reads or reports, with no check the platform makes',
    ],
    hint: [
      '写报告、查资料这类目标多半在这里，不是问题。',
      'Reports and look-ups mostly end up here; nothing is wrong.',
    ],
  },
  holdOnly: {
    label: ['检查全是「要求保持」', 'Every check says it must stay so'],
    hint: [
      '什么都不做也会通过，看不出目标做成了什么。',
      'They pass with nothing done, so they do not show what the goal did.',
    ],
  },
  alreadyTrue: {
    label: ['开工前就已经成立', 'It held before the work'],
    hint: [
      '检查期望变化，平台开工前看到它已经是要的样子。',
      'The check expects a change, and the platform saw it there already.',
    ],
  },
  holdBroken: {
    label: ['要求保持的，开工前就不成立', 'What must stay so did not hold before the work'],
    hint: [
      '这样的计划怎么做都过不了检查。',
      'Such a plan cannot pass its checks whatever it does.',
    ],
  },
  notRecorded: {
    label: ['那时平台还不在开工前看检查', 'From before the platform looked beforehand'],
    hint: [
      '旧版本确认的目标，以后不会再增加。',
      'Confirmed on an older version; no new ones come.',
    ],
  },
  notSeen: {
    label: ['开工前看了，没看成', 'Looked at beforehand, not seen'],
    hint: [
      '系统当时没有应答，或者没让平台读。',
      'The system did not answer, or would not let the platform read.',
    ],
  },
  notLookedAt: {
    label: ['还没看就结束了', 'Ended before it was looked at'],
    hint: [
      '刚开始就结束，或改了检查之后没再做事。',
      'It ended at once, or its check was changed and nothing ran after.',
    ],
  },
};

export const NOT_CHECKABLE_KEYS = Object.keys(
  NOT_CHECKABLE,
) as readonly (keyof GoalNotCheckableWire)[];

/** The goals with an outcome the platform could not check, by why. */
export function notCheckableLines(
  notCheckable: GoalNotCheckableWire,
  t: Translate,
): readonly CountLine[] {
  return counted(
    NOT_CHECKABLE_KEYS.map((key) => {
      const { label, hint } = NOT_CHECKABLE[key];
      return {
        key,
        label: t(label[0], label[1]),
        hint: t(hint[0], hint[1]),
        count: notCheckable[key],
      };
    }),
  );
}

export const sumLines = (lines: readonly CountLine[]) =>
  lines.reduce((sum, line) => sum + line.count, 0);

/** 「达成 30 · 没达成 5 · 取消 5」 — how the goals of one origin ended, the empty ones left out. */
export function endedText(goals: GoalOriginStatsWire['goals'], t: Translate): string {
  const parts: readonly (readonly [number, string, string])[] = [
    [goals.achieved, '达成', 'achieved'],
    [goals.notAchieved, '没达成', 'not achieved'],
    [goals.reported, '只报告', 'reported only'],
    [goals.cancelled, '取消', 'cancelled'],
    [goals.failed, '失败', 'failed'],
  ];
  return parts
    .filter(([count]) => count > 0)
    .map(([count, zh, en]) => t(`${zh} ${count}`, `${count} ${en}`))
    .join(' · ');
}

/** What a group of checks looks at, in words: the gate and its operation, or a kind of relation.
 *  `code`: the name is one the system was given, not words of this page. */
export function checkShapeName(
  shape: GoalCheckShapeStatsWire,
  t: Translate,
): { readonly name: string; readonly code: boolean; readonly on: string } {
  if (shape.kind === 'fact_predicate') {
    return {
      name: shape.linkType === null ? t('其他关系', 'Other relations') : shape.linkType,
      code: shape.linkType !== null,
      on: t('图谱里的事实', 'A fact in the graph'),
    };
  }
  return {
    name: shape.operation ?? t('未知操作', 'Unknown operation'),
    code: shape.operation !== null,
    on:
      shape.gateName ??
      (shape.gatekeeperId === null
        ? t('未知系统', 'Unknown system')
        : t('已移除的系统', 'A removed system')),
  };
}

export const checkShapeKey = (shape: GoalCheckShapeStatsWire) =>
  [shape.kind, shape.intent, shape.gatekeeperId, shape.operation, shape.linkType].join('|');

export const decisionsMade = (times: DecisionTimesWire) =>
  times.approved + times.rejected + times.expired;

/** Nothing ended in the period, asked for or scheduled. */
export const noGoalsEnded = (stats: GoalStatsWire) =>
  stats.requested.goals.ended === 0 && stats.scheduled.goals.ended === 0;
