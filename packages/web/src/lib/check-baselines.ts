import type {
  AcceptanceCheck,
  AcceptanceCheckIntent,
  GoalCheckBaselineWire,
  GoalDetailWire,
  GoalPlan,
} from '@nexttime/shared';
import type { Translate } from './i18n.js';

/**
 * lib/check-baselines (RS2, docs/pre-work-baseline-design-2026-12-23.md): in the reader's words, what
 * a goal's own checks say of the time before the work (`intent`), what the platform saw of them when
 * it looked (`get_goal` `acceptance.checkBaselines`), and what a goal that paused on that waits for.
 * Everything is read off the fields; the kernel's sentence of the pause is never parsed.
 */

/** A check of the goal's own that the platform looks at before the work and that says its `intent`. */
export type IntentCheck = Extract<
  AcceptanceCheck,
  { readonly kind: 'observe_predicate' | 'fact_predicate' }
>;

export function isIntentCheck(check: AcceptanceCheck): check is IntentCheck {
  return check.kind === 'observe_predicate' || check.kind === 'fact_predicate';
}

/** What a check of the plan says of the time before the work; `null` for one it is not asked of. That
 *  something is gone is always a change (`observe_absent`). */
export function checkIntent(check: AcceptanceCheck): AcceptanceCheckIntent | null {
  if (check.kind === 'observe_absent') return 'change';
  return isIntentCheck(check) ? (check.intent ?? 'change') : null;
}

export function checkIntentLabel(intent: AcceptanceCheckIntent, t: Translate): string {
  return intent === 'hold' ? t('要求保持', 'Must stay so') : t('期望变化', 'Expects a change');
}

/** What the label asks of the time before and after the work. */
export function checkIntentMeaning(intent: AcceptanceCheckIntent, t: Translate): string {
  return intent === 'hold'
    ? t(
        '开工前就应当成立，做完仍然成立',
        'should hold already before the work, and still hold after it',
      )
    : t(
        '开工前应当还不成立，做完才成立',
        'should not hold yet before the work, and hold once it is done',
      );
}

/** What a revision changes in what the checks it keeps say of the time before the work, a line each —
 *  the sentence of a check does not tell it. */
export function intentChangeLines(before: GoalPlan, after: GoalPlan, t: Translate): string[] {
  const old = new Map(intentChecks(before).map((check) => [check.key, check]));
  return intentChecks(after).flatMap((check) => {
    const was = old.get(check.key);
    const line = was === undefined ? null : intentChangeLine(was, check, t);
    return line === null ? [] : [line];
  });
}

/** {@link intentChangeLines} for one check; `null` when it says the same, or either says nothing. */
export function intentChangeLine(
  before: AcceptanceCheck,
  after: AcceptanceCheck,
  t: Translate,
): string | null {
  if (!isIntentCheck(before) || !isIntentCheck(after)) return null;
  const from = before.intent ?? 'change';
  const to = after.intent ?? 'change';
  if (from === to) return null;
  return t(
    `验收检查 ${after.key} 从「${checkIntentLabel(from, t)}」改成「${checkIntentLabel(to, t)}」`,
    `Acceptance check ${after.key} goes from “${checkIntentLabel(from, t)}” to “${checkIntentLabel(to, t)}”`,
  );
}

/** The plan's checks the platform looks at before the work, but for the absence checks, which the
 *  confirm card lists with what their "not there" rests on (`AbsenceChecksBasis`). */
export function intentChecks(plan: GoalPlan): readonly IntentCheck[] {
  return (plan.acceptance ?? []).filter(isIntentCheck);
}

/** What the platform saw of the check `checkKey` before the work: get_goal lists the latest look at
 *  the check as the plan in force makes it. */
export function checkBaselineOf(
  detail: Pick<GoalDetailWire, 'acceptance'>,
  checkKey: string,
): GoalCheckBaselineWire | undefined {
  return detail.acceptance.checkBaselines.find((baseline) => baseline.checkKey === checkKey);
}

/** Whether a goal that was confirmed runs without its checks having been looked at first: an earlier
 *  release confirmed it, and nothing was recorded of them. */
export function baselinesUnrecorded(
  goal: Pick<GoalDetailWire, 'acceptance' | 'confirmedAt' | 'planRevision'>,
): boolean {
  return (
    goal.confirmedAt !== null &&
    !goal.acceptance.baselinesRequired &&
    intentChecks(goal.planRevision.plan).length > 0
  );
}

/** I-BL4: whether a step that does work ever started. A goal of which none did cannot end as
 *  achieved; a checkpoint only waits for a person, so one that was asked does not count. */
export function goalWorkStarted(goal: Pick<GoalDetailWire, 'steps'>): boolean {
  return goal.steps.some((step) => step.kind !== 'approval' && step.attemptCount > 0);
}

const BASELINE_REASON: Readonly<Record<string, readonly [string, string]>> = {
  predicate_undetermined: [
    '结果里没有要检查的值，按不成立算',
    'the result lacks the value to check, which counts as not holding',
  ],
  fact_not_observed: ['图谱里没有这条事实', 'the graph has no such fact'],
  fact_not_admissible: [
    '图谱里有符合的事实，但不能作证据：它不是平台观察到的，或者来自请求人自己的数据源，或者最后一次确认来自这个目标',
    'the graph has a fact that fits, but not one that can serve as evidence: it was not observed by the platform, comes from the requester’s own source, or was last confirmed by this goal',
  ],
};

/** What a look's `lastError` says, where a look means something else by it than a verification round
 *  does; `null` for the codes both share (`goals.ts` `checkErrorReason`). */
export function baselineReason(code: string, t: Translate): string | null {
  const known = BASELINE_REASON[code];
  return known ? t(known[0], known[1]) : null;
}

/** The kernel's refusal of a plan that acts while every check the platform makes says it holds already
 *  (I-BL3: a plan proposed, revised, or made from a Procedure), in the reader's words — `null` for
 *  another problem. It names the steps that can act: by their keys in the plan, or by their place in
 *  the Procedure the reader chose (`stepNumbers`). */
export function holdOnlyProblemText(
  problem: string,
  t: Translate,
  stepNumbers?: ReadonlyMap<string, number>,
): string | null {
  const found =
    /^acceptance\[\d+\] "[^"]+": every check the platform makes says intent "hold", .*? and ((?:step "[^"]+"(?:, )?)+) can act /.exec(
      problem,
    );
  if (!found) return null;
  const steps = [...(found[1] ?? '').matchAll(/step "([^"]+)"/g)].map((match) => match[1] ?? '');
  const one = steps.length === 1;
  const named = (key: string) => {
    const place = stepNumbers?.get(key);
    return place === undefined
      ? t(`步骤「${key}」`, `step “${key}”`)
      : t(`第 ${place} 步`, `step ${place}`);
  };
  return t(
    `平台做的检查每一条都是「要求保持」，${steps.map(named).join('、')}却会动手，做没做成就看不出来。至少要有一条「期望变化」的检查；${one ? '这一步' : '这些步骤'}其实只看不动的话，给它的 Worker 去掉会动手的能力。`,
    `Every check the platform makes says “Must stay so”, yet ${steps.map(named).join(', ')} can act, so nothing would show whether the work was done. At least one check has to say “Expects a change”; if ${one ? 'the step only looks' : 'the steps only look'}, take the capabilities that act away from ${one ? 'its Worker' : 'their Workers'}.`,
  );
}

/** The looks that keep a goal from going on: what they saw is not what the checks expect, or they saw
 *  nothing. */
export function unexpectedBaselines(
  goal: Partial<Pick<GoalDetailWire, 'acceptance'>>,
): readonly GoalCheckBaselineWire[] {
  return (goal.acceptance?.checkBaselines ?? []).filter(
    (baseline) => baseline.verdict === 'not_as_expected' || baseline.verdict === 'not_seen',
  );
}

function named(baselines: readonly GoalCheckBaselineWire[]): readonly [string, string] {
  return [
    baselines.map(({ checkKey }) => `「${checkKey}」`).join('、'),
    baselines.map(({ checkKey }) => `“${checkKey}”`).join(', '),
  ];
}

/** Why a goal paused on what the platform saw of its checks — the planner opens no round for that,
 *  so a goal whose requester let it propose says so — and each thing its requester can do now.
 *  `null` when every look is as its check expects. */
export function baselinePause(
  goal: Partial<Pick<GoalDetailWire, 'acceptance' | 'steps' | 'planner'>>,
  t: Translate,
  toRequester: boolean,
): { readonly why: string; readonly ways: readonly string[] } | null {
  const off = unexpectedBaselines(goal);
  if (off.length === 0) return null;
  const held = off.filter((b) => b.verdict === 'not_as_expected' && b.intent === 'change');
  const lost = off.filter((b) => b.verdict === 'not_as_expected' && b.intent === 'hold');
  const unseen = off.filter((b) => b.verdict === 'not_seen');
  const afterWork = off.some((baseline) => baseline.afterStepsStarted === true);

  const saw: string[] = [];
  if (held.length > 0) {
    const [zh, en] = named(held);
    saw.push(
      t(
        `${zh}已经成立，计划却期望由这个目标带来这个变化`,
        `${en} already ${held.length === 1 ? 'holds' : 'hold'}, though the plan expects this goal to bring that about`,
      ),
    );
  }
  if (lost.length > 0) {
    const [zh, en] = named(lost);
    saw.push(
      t(
        `${zh}不成立，计划却要求它一直保持`,
        `${en} ${lost.length === 1 ? 'does' : 'do'} not hold, though the plan requires ${lost.length === 1 ? 'it' : 'them'} to stay so`,
      ),
    );
  }
  if (unseen.length > 0) {
    const [zh, en] = named(unseen);
    saw.push(t(`${zh}没看成`, `${en} could not be looked at`));
  }

  const ways: string[] = [];
  if (lost.length > 0) {
    ways.push(
      t(
        `先让${named(lost)[0]}恢复成立，再按「继续」重新看一次`,
        `Make ${named(lost)[1]} hold again, then Resume to look once more`,
      ),
    );
  }
  // Whether saying 「要求保持」 gets anywhere is the kernel's to tell: a plan that acts needs a check
  // that expects a change.
  if (held.some((baseline) => baseline.holdMayBeDeclared === true)) {
    const [zh, en] = named(held);
    ways.push(
      t(
        `只是要确认现状的话，在「修订计划…」里把${zh}改成「要求保持」`,
        `If the goal only confirms how things are, set ${en} to “Must stay so” under “Revise plan…”`,
      ),
    );
  }
  // A check that is wrong itself — one a gate refuses, say — does not come out by looking again.
  ways.push(
    t(
      `在「修订计划…」里移除${off.length === 1 ? '这条检查' : '不对的检查'}`,
      `Remove the ${off.length === 1 ? 'check' : 'checks that are wrong'} under “Revise plan…”`,
    ),
  );
  if (lost.length === 0) {
    ways.push(t('按「继续」重新看一次', 'Resume to look once more'));
  }
  if (goal.steps !== undefined && goalWorkStarted({ steps: goal.steps })) {
    ways.push(t('用「结束目标…」按自己的判断结束', 'End it on your own word under “End goal…”'));
  }
  // The assistant proposes goals; it revises none, and the editor writes no check the platform makes.
  ways.push(
    t(
      '取消目标，检查本身写错了就在对话里让智能体重新提一个',
      'Cancel the goal, and have the assistant propose it again in a chat if the check itself is wrong',
    ),
  );

  const why = t(
    `需要人决定：平台在${afterWork ? '目标往下做之前' : '开工前'}先看了验收检查，${saw.join('；')}。所以目标${afterWork ? '没有往下做' : '一步都还没做'}。`,
    `A person must decide: the platform looked at the acceptance checks before ${afterWork ? 'the goal went on' : 'any work'}: ${saw.join('; ')}. So the goal ${afterWork ? 'did not go on' : 'has not started a step'}.`,
  );
  const noPlanner = t(
    `目标规划器不处理这种暂停，要${toRequester ? '你' : '请求人'}来决定。`,
    ` The goal planner does not look at a pause like this: ${toRequester ? 'it is yours to decide' : 'its requester decides'}.`,
  );
  return { why: goal.planner ? `${why}${noPlanner}` : why, ways };
}
