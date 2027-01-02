import {
  type GoalDetailWire,
  STEP_APPROVAL_STATUS_VALUES,
  type StepApprovalActionWire,
  type StepRunWire,
} from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { stepApproval } from '../components/checkpoints/checkpoint-fixtures.test-helpers.js';
import { goalDetail, stepRun } from '../components/goals/goal-fixtures.test-helpers.js';
import type { Translate } from './i18n.js';
import {
  agreeingLines,
  approverPhrase,
  canBeAskedAgain,
  checkpointWaitText,
  checkpointsOfOthers,
  checkpointsToDecide,
  expiresInText,
  goalsWaitingOnOthers,
  nobodyDecidesText,
  outcomeSentence,
} from './step-approvals.js';

const zh: Translate = (text) => text;
const en: Translate = (_text, text) => text;

describe('lib/step-approvals', () => {
  it('GO19b: what agreeing does to the actions behind a checkpoint: first those nobody is asked about again', () => {
    const action = (
      operationName: string,
      asks: StepApprovalActionWire['asks'],
      afterOthers = false,
    ) => ({
      stepKey: operationName,
      gatekeeperId: 'gate-1',
      gatekeeperName: 'cert-gate',
      operationName,
      afterOthers,
      params: {},
      paramsCutShort: null,
      bindings: [],
      asks,
    });
    const all = agreeingLines(
      {
        actions: [
          action('renew', 'approval'),
          action('reload', 'nobody', true),
          action('restart', 'nobody'),
          action('drop', 'would_not_start'),
          action('done', null),
        ],
        elsewhere: 2,
      },
      zh,
    );
    expect(all.map(({ key, tone }) => [key, tone])).toEqual([
      ['unasked', 'warn'],
      ['unasked_later', 'warn'],
      ['elsewhere', undefined],
      ['would_not_start', undefined],
      ['approval', undefined],
    ]);
    expect(all.map(({ text }) => text)).toEqual([
      '「restart（cert-gate）」按现在的规则不需要审批：同意之后会直接执行，不再问人',
      '「reload（cert-gate）」按现在的规则也不需要审批：同意之后，计划走到那一步就直接执行，不再问人',
      '另有 2 个动作在你不能审批的门上，执行前还问不问人，这里不写',
      '「drop（cert-gate）」按现在的情况不会开始：目标会停在那一步等人处理',
      '同意只让计划往下走，不批准任何动作：「renew（cert-gate）」执行时还要单独审批',
    ]);
    // Two steps that call the same action are told apart.
    const twice = { ...action('restart', 'nobody', true), stepKey: 'again' };
    expect(
      agreeingLines({ actions: [action('restart', 'nobody'), twice], elsewhere: 0 }, zh)
        .map(({ text }) => text)
        .slice(0, 2),
    ).toEqual([
      '「restart（cert-gate，步骤 restart）」按现在的规则不需要审批：同意之后会直接执行，不再问人',
      '「restart（cert-gate，步骤 again）」按现在的规则也不需要审批：同意之后，计划走到那一步就直接执行，不再问人',
    ]);
    // No action behind it, or answered already.
    const otherwise = '同意只让计划往下走，不批准任何动作；后面的动作要不要审批，按审批规则决定';
    for (const following of [{ actions: [], elsewhere: 0 }, null]) {
      expect(agreeingLines(following, zh).map(({ text }) => text)).toEqual([otherwise]);
    }
    // Only ones the reader is told nothing of: that, and no more, is said of them.
    expect(agreeingLines({ actions: [], elsewhere: 1 }, zh).map(({ text }) => text)).toEqual([
      '后面有 1 个动作在你不能审批的门上，执行前还问不问人，这里不写',
      otherwise,
    ]);
    expect(
      agreeingLines({ actions: [action('a', 'nobody', true)], elsewhere: 0 }, zh)[0]?.text,
    ).toBe(
      '「a（cert-gate）」按现在的规则不需要审批：同意之后，计划走到那一步就直接执行，不再问人',
    );
    expect(
      agreeingLines(
        { actions: [action('a', 'nobody'), action('b', 'nobody')], elsewhere: 0 },
        en,
      )[0]?.text,
    ).toBe(
      '“a (cert-gate)”, “b (cert-gate)” need no approval by the rules in force now: once you agree, they run and nobody is asked again',
    );
  });

  it('legacy 1234: says whom a checkpoint waits for, and the ways on when nobody is left', () => {
    const own = stepApproval({ approver: { kind: 'requester' } });
    expect(checkpointWaitText(own, 'p-ada', zh)).toBe(
      ['检查点在等请求人', 'Lin', '决定'].join(' '),
    );
    expect(checkpointWaitText(own, 'p-ada', en, 'go')).toBe(
      'Checkpoint “go” waits for its requester, Lin, to decide',
    );
    expect(checkpointWaitText(stepApproval(), 'p-lin', zh, 'go')).toBe(
      '检查点「go」在等你以外、能审批门「cert-gate」动作的人决定',
    );
    expect(nobodyDecidesText(own, 'p-ada', zh)).toContain('请求人现在是停用状态');
    // Only the requester can revise the plan, and only while the goal is paused.
    expect(nobodyDecidesText(stepApproval(), 'p-ada', zh)).toContain('由请求人先暂停目标');
    expect(nobodyDecidesText(stepApproval(), 'p-lin', zh)).toContain('或者先暂停目标');
  });

  it('says who decides, from where the reader stands', () => {
    const own = stepApproval({ approver: { kind: 'requester' } });
    expect(approverPhrase(own, 'p-lin', zh)).toBe('你（目标的请求人）');
    expect(approverPhrase(own, 'p-ada', zh)).toBe(['请求人', 'Lin'].join(' '));
    expect(approverPhrase(stepApproval(), 'p-ada', zh)).toBe(
      '请求人以外、能审批门「cert-gate」动作的人',
    );
    const both = stepApproval({
      approver: {
        kind: 'gate',
        gatekeeperId: '01234567-89ab-cdef-0123-456789abcdef',
        gatekeeperName: null,
        requesterMayDecide: true,
      },
    });
    expect(approverPhrase(both, 'p-ada', zh)).toMatch(
      /^能审批门「01234567.*」动作的人（请求人有这个权限的话也算）$/,
    );
    // The requester reads it of themselves, and that the plan gives them no right on the gate.
    expect(approverPhrase(both, 'p-lin', zh)).toMatch(
      /^能审批门「01234567.*」动作的人（你有这个权限的话也算）$/,
    );
    expect(approverPhrase(stepApproval(), 'p-lin', zh)).toBe(
      '你以外、能审批门「cert-gate」动作的人',
    );
  });

  it('says what came of it, never in an action’s words', () => {
    const settled = { settledAt: '2026-12-01T07:00:00Z', rejectReason: null };
    const lin = { id: 'p-lin', displayName: 'Lin' };
    expect(
      outcomeSentence({ ...settled, status: 'pending', decidedBy: null }, null, zh),
    ).toBeNull();
    expect(
      outcomeSentence({ ...settled, status: 'approved', decidedBy: lin }, 'p-ada', zh),
    ).toMatch(/^Lin 同意继续 · /);
    expect(
      outcomeSentence({ ...settled, status: 'rejected', decidedBy: lin }, 'p-lin', zh),
    ).toMatch(/^你不同意继续 · /);
    for (const status of STEP_APPROVAL_STATUS_VALUES) {
      const decidedBy = status === 'approved' || status === 'rejected' ? lin : null;
      const outcome = { ...settled, status, decidedBy };
      expect(outcomeSentence(outcome, null, zh) ?? '').not.toMatch(/批准|拒绝|达成/);
      expect(outcomeSentence(outcome, null, en) ?? '').not.toMatch(/approv|reject/i);
    }
  });

  it('says how long it still waits', () => {
    const now = new Date('2026-12-01T06:00:00Z').getTime();
    expect(expiresInText('2026-12-01T06:30:00Z', zh, now)).toBe('30 分钟后到期');
    expect(expiresInText('2026-12-01T06:00:40Z', zh, now)).toBe('马上到期');
    expect(expiresInText('2026-12-01T05:59:59Z', zh, now)).toBe('已到期');
  });

  it('lists the checkpoints the reader may decide in the plan’s order, not a replaced one', () => {
    const asked = (stepKey: string, over: Partial<StepRunWire> = {}) =>
      stepRun({
        id: `sr-${stepKey}`,
        stepKey,
        kind: 'approval',
        status: 'waiting',
        attempts: [],
        approval: stepApproval({ id: `cp-${stepKey}`, stepKey }),
        ...over,
      });
    const base = goalDetail();
    const plan = (keys: string[]): GoalDetailWire['planRevision'] => ({
      ...base.planRevision,
      plan: {
        steps: keys.map((key) => ({
          key,
          kind: 'approval',
          prompt: '继续吗？',
          approver: { kind: 'requester' },
        })),
      },
    });
    const goal = goalDetail({
      planRevision: plan(['first', 'second', 'theirs']),
      steps: [
        asked('second'),
        asked('theirs', { approval: stepApproval({ mayDecide: false }) }),
        asked('first'),
        asked('old', { supersededInRevision: 2 }),
      ],
    });
    expect(checkpointsToDecide(goal).map((approval) => approval.id)).toEqual([
      'cp-first',
      'cp-second',
    ]);
  });

  it('legacy 1234: waiting on others is what still waits, for someone else, under the plan in force', () => {
    const held = (id: string, over = {}) => stepApproval({ id, mayDecide: false, ...over });
    const step = (approval: ReturnType<typeof held>, over: Partial<StepRunWire> = {}) =>
      stepRun({ id: `sr-${approval.id}`, kind: 'approval', attempts: [], approval, ...over });
    const goal = goalDetail({
      steps: [
        step(held('waits')),
        step(held('sooner', { expiresAt: new Date(Date.now() + 60_000).toISOString() })),
        step(held('mine', { mayDecide: true })),
        step(held('passed', { status: 'approved' })),
        step(held('replaced'), { supersededInRevision: 2 }),
      ],
    });
    expect(checkpointsOfOthers(goal).map((approval) => approval.id)).toEqual(['sooner', 'waits']);

    const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
    const byGoal = goalsWaitingOnOthers([
      held('late', { goalRunId: 'g-1', expiresAt: inHours(9) }),
      held('soon', { goalRunId: 'g-1', expiresAt: inHours(1) }),
      held('own', { goalRunId: 'g-2', mayDecide: true }),
      held('over', { goalRunId: 'g-3', status: 'expired' }),
    ]);
    expect([...byGoal].map(([goalRunId, row]) => [goalRunId, row.id])).toEqual([['g-1', 'soon']]);
  });

  it('only a checkpoint of the plan in force that did not pass can be asked again', () => {
    const failed: Partial<StepRunWire> = {
      kind: 'approval',
      status: 'failed',
      failureCategory: 'not_approved',
      attempts: [],
    };
    expect(canBeAskedAgain(stepRun(failed))).toBe(true);
    expect(canBeAskedAgain(stepRun({ ...failed, supersededInRevision: 2 }))).toBe(false);
    expect(canBeAskedAgain(stepRun({ ...failed, status: 'waiting', failureCategory: null }))).toBe(
      false,
    );
    expect(canBeAskedAgain(stepRun({ kind: 'worker', status: 'failed', attempts: [] }))).toBe(
      false,
    );
  });
});
