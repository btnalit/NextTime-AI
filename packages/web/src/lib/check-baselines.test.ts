import type {
  AcceptanceCheck,
  GoalCheckBaselineWire,
  GoalDetailWire,
  GoalPlan,
} from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import {
  GATE_ID,
  checkBaseline as baseline,
  goalDetail,
  idleStep,
  stepRun,
} from '../components/goals/goal-fixtures.test-helpers.js';
import {
  baselinePause,
  baselineReason,
  baselinesUnrecorded,
  checkIntent,
  goalWorkStarted,
  holdOnlyProblemText,
  intentChangeLines,
  unexpectedBaselines,
} from './check-baselines.js';
import type { Translate } from './i18n.js';

const zh: Translate = (zhText) => zhText;
const en: Translate = (_zhText, enText) => enText;

const observe = (key: string, intent?: 'change' | 'hold'): AcceptanceCheck => ({
  kind: 'observe_predicate',
  key,
  check: {
    gatekeeperId: GATE_ID,
    operation: 'cert.list',
    expect: { path: 'expiring', op: 'eq', value: 0 },
  },
  ...(intent ? { intent } : {}),
});

function paused(
  checkBaselines: readonly GoalCheckBaselineWire[],
  steps: GoalDetailWire['steps'] = [idleStep()],
): GoalDetailWire {
  return goalDetail({
    status: 'paused',
    pauseReason: 'needs_decision',
    steps,
    acceptance: { ...goalDetail().acceptance, checkBaselines: [...checkBaselines] },
  });
}

/** Why it paused and what can be done, as the page writes them: the ways a line each. */
function pauseText(...args: Parameters<typeof baselinePause>): string | null {
  const pause = baselinePause(...args);
  return pause === null ? null : [pause.why, ...pause.ways].join('\n');
}

const plan = (...acceptance: AcceptanceCheck[]): GoalPlan => ({
  ...goalDetail().planRevision.plan,
  acceptance,
});

describe('lib/check-baselines', () => {
  it('what a check says of the time before the work: a change unless it says it holds; gone is a change; the others say nothing', () => {
    expect(checkIntent(observe('a'))).toBe('change');
    expect(checkIntent(observe('a', 'hold'))).toBe('hold');
    expect(
      checkIntent({
        kind: 'observe_absent',
        key: 'gone',
        check: { gatekeeperId: GATE_ID, operation: 'svc.lookup' },
      }),
    ).toBe('change');
    expect(checkIntent({ kind: 'requester_confirm', key: 'ok', prompt: '对吗？' })).toBeNull();
  });

  it('a revision that only changes what a check asks of that time says so; the same said twice, a new check and a removed one do not', () => {
    const before = plan(observe('a'), observe('b', 'hold'), observe('removed'));
    const after = plan(observe('a', 'hold'), observe('b', 'hold'), observe('new', 'hold'));
    expect(intentChangeLines(before, after, zh)).toEqual([
      '验收检查 a 从「期望变化」改成「要求保持」',
    ]);
    expect(intentChangeLines(plan(observe('a')), plan(observe('a', 'change')), zh)).toEqual([]);
  });

  it('the kernel’s refusal of a plan whose checks all hold already, in the reader’s words, with the steps it names', () => {
    const refusal = (steps: string) =>
      `acceptance[0] "certs": every check the platform makes says intent "hold", so none can tell whether the work was done, and ${steps} can act on something outside the platform — give at least one check that expects a change (intent "change")`;
    expect(holdOnlyProblemText(refusal('step "apply"'), zh)).toBe(
      '平台做的检查每一条都是「要求保持」，步骤「apply」却会动手，做没做成就看不出来。至少要有一条「期望变化」的检查；这一步其实只看不动的话，给它的 Worker 去掉会动手的能力。',
    );
    expect(holdOnlyProblemText(refusal('step "apply", step "restart"'), en)).toContain(
      'yet step “apply”, step “restart” can act',
    );
    // Where a Procedure was chosen, its steps go by their place there.
    expect(holdOnlyProblemText(refusal('step "apply"'), zh, new Map([['apply', 2]]))).toContain(
      '，第 2 步却会动手',
    );
    expect(holdOnlyProblemText('steps[0].worker: no such definition', zh)).toBeNull();
  });

  it('“not recorded” is for a goal an earlier release confirmed, with a check there was something to look at for', () => {
    const goal = (over: Partial<GoalDetailWire> = {}) =>
      goalDetail({
        acceptance: { ...goalDetail().acceptance, baselinesRequired: false },
        ...over,
      });
    expect(baselinesUnrecorded(goal())).toBe(true);
    expect(baselinesUnrecorded(goalDetail())).toBe(false);
    expect(baselinesUnrecorded(goal({ status: 'proposed', confirmedAt: null }))).toBe(false);
    const confirmOnly = plan({ kind: 'requester_confirm', key: 'ok', prompt: '对吗？' });
    expect(
      baselinesUnrecorded(
        goal({ planRevision: { ...goalDetail().planRevision, plan: confirmOnly } }),
      ),
    ).toBe(false);
  });

  it('I-BL4: work has started once a step that is not a checkpoint had an attempt', () => {
    expect(goalWorkStarted({ steps: [] })).toBe(false);
    expect(goalWorkStarted({ steps: [idleStep()] })).toBe(false);
    expect(goalWorkStarted({ steps: [stepRun({ kind: 'approval' })] })).toBe(false);
    expect(goalWorkStarted({ steps: [stepRun({ status: 'failed' })] })).toBe(true);
  });

  it('only a look’s own reasons are worded here', () => {
    expect(baselineReason('fact_not_admissible', zh)).toMatch(/图谱里有符合的事实，但不能作证据/);
    expect(baselineReason('operation_refused', zh)).toBeNull();
  });

  describe('why the goal paused, and what can be done', () => {
    it('nothing to say while every look is as expected, still under way, or taken again', () => {
      const fine = [
        baseline({ status: 'unsatisfied', verdict: 'as_expected' }),
        baseline({ checkKey: 'b', status: 'pending', verdict: 'pending' }),
        baseline({ checkKey: 'c', status: 'superseded', verdict: 'pending' }),
      ];
      expect(unexpectedBaselines(paused(fine))).toEqual([]);
      expect(pauseText(paused(fine), zh, true)).toBeNull();
      expect(pauseText({}, zh, true)).toBeNull();
    });

    it('a check that holds already: 「要求保持」 is offered only where the kernel says it gets anywhere', () => {
      const open = pauseText(paused([baseline({ holdMayBeDeclared: true })]), zh, true);
      expect(open).toBe(
        [
          '需要人决定：平台在开工前先看了验收检查，「certs」已经成立，计划却期望由这个目标带来这个变化。所以目标一步都还没做。',
          '只是要确认现状的话，在「修订计划…」里把「certs」改成「要求保持」',
          '在「修订计划…」里移除这条检查',
          '按「继续」重新看一次',
          '取消目标，检查本身写错了就在对话里让智能体重新提一个',
        ].join('\n'),
      );
      for (const holdMayBeDeclared of [false, null]) {
        const text = pauseText(paused([baseline({ holdMayBeDeclared })]), zh, true);
        expect(text).not.toContain('要求保持');
        expect(text).toContain('移除这条检查');
      }
    });

    it('a check that was to stay so and does not: put it right first, or leave the check out', () => {
      const pause = baselinePause(
        paused([baseline({ intent: 'hold', status: 'unsatisfied' })]),
        zh,
        false,
      );
      expect(pause?.why).toContain('「certs」不成立，计划却要求它一直保持');
      expect(pause?.ways).toEqual([
        '先让「certs」恢复成立，再按「继续」重新看一次',
        '在「修订计划…」里移除这条检查',
        '取消目标，检查本身写错了就在对话里让智能体重新提一个',
      ]);
    });

    it('a check it could not look at: one that is wrong does not come out by looking again, so it can be changed too', () => {
      const pause = baselinePause(
        paused([baseline({ status: 'unavailable', verdict: 'not_seen' })]),
        zh,
        true,
      );
      expect(pause?.why).toContain('「certs」没看成');
      expect(pause?.ways).toEqual([
        '在「修订计划…」里移除这条检查',
        '按「继续」重新看一次',
        '取消目标，检查本身写错了就在对话里让智能体重新提一个',
      ]);
    });

    it('a look taken once steps had started is not called before the work, and ending is open', () => {
      const text = pauseText(
        paused([baseline({ afterStepsStarted: true })], [stepRun({ status: 'succeeded' })]),
        zh,
        true,
      );
      expect(text).toContain('平台在目标往下做之前先看了验收检查');
      expect(text).not.toContain('开工前');
      expect(text).toContain('所以目标没有往下做');
      expect(text).toContain('用「结束目标…」按自己的判断结束');
    });

    it('a goal whose requester let the planner propose says that it will not: no round opens for this pause', () => {
      const detail = paused([baseline()]);
      expect(pauseText(detail, zh, true)).not.toContain('目标规划器');
      const planned = { ...detail, planner: 'propose' as const };
      expect(baselinePause(planned, zh, true)?.why).toMatch(
        /一步都还没做。目标规划器不处理这种暂停，要你来决定。$/,
      );
      expect(baselinePause(planned, zh, false)?.why).toMatch(/要请求人来决定。$/);
      expect(baselinePause({ ...planned, planner: 'apply_minor' }, en, true)?.why).toMatch(
        /started a step\. The goal planner does not look at a pause like this: it is yours to decide\.$/,
      );
    });

    it('several at once, in English: each kind on its own', () => {
      const text = pauseText(
        paused([
          baseline({ checkKey: 'a' }),
          baseline({ checkKey: 'b' }),
          baseline({ checkKey: 'c', intent: 'hold', status: 'unsatisfied' }),
          baseline({ checkKey: 'd', status: 'unavailable', verdict: 'not_seen' }),
        ]),
        en,
        true,
      );
      expect(text).toContain('“a”, “b” already hold, though the plan expects this goal');
      expect(text).toContain('“c” does not hold, though the plan requires it to stay so');
      expect(text).toContain('“d” could not be looked at');
      expect(text).toContain('Remove the checks that are wrong under “Revise plan…”');
      expect(text).not.toContain('End goal…');
    });
  });
});
