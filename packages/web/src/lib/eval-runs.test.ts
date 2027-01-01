import type { EvalBudgetWire, EvalTrialCallWire } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import {
  budgetStanding,
  callAnswerText,
  callTargetText,
  formatUsd,
  reportSummary,
  runOutcomeStatus,
  trialErrorText,
  trialOutcomeStatus,
  trialStartErrors,
} from './eval-runs.js';
import type { Translate } from './i18n.js';

const zhT: Translate = (zh) => zh;
const GATE = '22222222-2222-4222-8222-222222222222';

function budget(extra: Partial<EvalBudgetWire> = {}): EvalBudgetWire {
  return {
    monthlyBudgetUsd: 10,
    spentUsd: 2.5,
    periodStart: '2026-10-01T00:00:00.000Z',
    periodEnd: '2026-11-01T00:00:00.000Z',
    trialCostUsd: 0.4,
    unpricedTrials: 0,
    committedUsd: 0,
    ...extra,
  };
}

function trialCall(extra: Partial<EvalTrialCallWire> = {}): EvalTrialCallWire {
  return {
    seq: 1,
    gatekeeperId: GATE,
    gate: 'inventory',
    operation: 'hosts.get',
    mode: 'observe',
    params: { host: 'web-1' },
    ruleIndex: 0,
    answer: 'data',
    at: '2026-10-30T00:00:00.000Z',
    ...extra,
  };
}

describe('eval-runs (S10 E3-2a)', () => {
  it('a run waiting for a slot reads as queued, never as passed (batch 14d)', () => {
    const none = { running: 0, queued: 0, errored: 0, failed: 0 };
    expect(runOutcomeStatus({ ...none, queued: 1 })).toBe('queued');
    expect(runOutcomeStatus({ ...none, queued: 1, running: 1 })).toBe('running');
    expect(runOutcomeStatus({ ...none, errored: 1 })).toBe('errored');
    expect(runOutcomeStatus({ ...none, failed: 1 })).toBe('failed');
    expect(runOutcomeStatus(none)).toBe('passed');
  });

  it('formats USD to the cent, and a sliver as <$0.01', () => {
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(0.004)).toBe('<$0.01');
    expect(formatUsd(1.234)).toBe('$1.23');
    expect(formatUsd(10)).toBe('$10.00');
  });

  it('reads a trial’s outcome as one status', () => {
    const ran = { error: null, taskId: 'task-1' };
    expect(trialOutcomeStatus({ ...ran, status: 'queued', verdict: null, taskId: null })).toBe(
      'queued',
    );
    expect(trialOutcomeStatus({ ...ran, status: 'running', verdict: null })).toBe('running');
    expect(trialOutcomeStatus({ ...ran, status: 'errored', verdict: null, error: 'timeout' })).toBe(
      'errored',
    );
    expect(trialOutcomeStatus({ ...ran, status: 'scored', verdict: 'passed' })).toBe('passed');
    expect(trialOutcomeStatus({ ...ran, status: 'scored', verdict: 'failed' })).toBe('failed');
    // Cancelled while queued: it never ran — voided. Cancelled while running: it ran — errored.
    expect(
      trialOutcomeStatus({ status: 'errored', verdict: null, error: 'cancelled', taskId: null }),
    ).toBe('voided');
    expect(
      trialOutcomeStatus({ ...ran, status: 'errored', verdict: null, error: 'cancelled' }),
    ).toBe('errored');
  });

  it('says why a trial ended without a verdict', () => {
    expect(trialErrorText('cancelled', zhT)).toMatch(/被取消/);
    // Legacy 589: a spent workspace budget is the platform's doing, not the Worker's.
    expect(trialErrorText('model_refused', zhT)).toMatch(/平台拒绝了 Worker 的每一次模型调用/);
    expect(trialErrorText('model_refused', zhT)).toMatch(/所以没有判分，也不算未通过。/);
    // UX acceptance of #910: when the budgets reset on the reader's clock, who raises which, then
    // what to do — no aside inside the sentence.
    expect(trialErrorText('model_refused', zhT)).toMatch(
      /预算每天 UTC 0 点（本地 \d\d:\d\d）重置；费用预算可以由工作区所有者在「模型与配额」里调高「每工作区日成本」，token 预算由平台管理员调高。之后再跑一次。$/,
    );
    expect(trialErrorText('withheld', zhT)).toMatch(/holdout 原文或用例集的 canary/);
    expect(trialErrorText('withheld', zhT)).toMatch(/系统提示词/);
    expect(trialErrorText('no_result', zhT)).toMatch(/没有汇报结果/);
    expect(trialErrorText('paused', zhT)).toMatch(/评测防泄漏暂停了评测自己的智能体/);
    expect(trialErrorText('paused', zhT)).toMatch(/不算这一边没通过/);
    // Any other: the Task's own failure reason, short and in detail.
    expect(trialErrorText('timeout', zhT)).toContain('：');
  });

  it('says what answered each fixture call', () => {
    expect(callAnswerText(trialCall(), zhT)).toBe('规则 1 作答：返回数据');
    expect(
      callAnswerText(trialCall({ mode: 'execute', operation: 'hosts.restart', ruleIndex: 2 }), zhT),
    ).toBe('规则 3 作答：模拟执行成功（没有真的执行）');
    expect(callAnswerText(trialCall({ answer: 'absent', ruleIndex: 1 }), zhT)).toBe(
      '规则 2 作答：确认不存在',
    );
    expect(callAnswerText(trialCall({ answer: 'error' }), zhT)).toBe('规则 1 作答：返回错误');
    expect(callAnswerText(trialCall({ answer: 'unanswered', ruleIndex: null }), zhT)).toMatch(
      /没有规则匹配/,
    );
    expect(callTargetText(trialCall())).toBe('inventory · hosts.get');
  });

  it('reads the report’s summary when it has one', () => {
    expect(reportSummary({ summary: 'Restarted web-1.' })).toBe('Restarted web-1.');
    expect(reportSummary({ summary: '  ' })).toBeNull();
    expect(reportSummary({ output: {} })).toBeNull();
    expect(reportSummary(null)).toBeNull();
    expect(reportSummary(['summary'])).toBeNull();
  });

  it('stands the budget against a start: left, spent, and too little left for the estimate', () => {
    expect(budgetStanding(budget())).toEqual({
      remainingUsd: 7.5,
      freeUsd: 7.5,
      exhausted: false,
      trialEstimateUsd: 0.4,
      short: false,
    });
    // Estimates scale with the trials a run would hold.
    expect(budgetStanding(budget(), 3).trialEstimateUsd).toBeCloseTo(1.2, 9);
    expect(budgetStanding(budget({ spentUsd: 9.8 }))).toMatchObject({
      remainingUsd: expect.closeTo(0.2, 9),
      exhausted: false,
      short: true,
    });
    expect(budgetStanding(budget({ spentUsd: 10.3 }))).toMatchObject({
      remainingUsd: 0,
      exhausted: true,
      short: false,
    });
    // No estimate yet: never "short".
    expect(budgetStanding(budget({ spentUsd: 9.99, trialCostUsd: null }))).toMatchObject({
      trialEstimateUsd: null,
      short: false,
    });
    // A budget of 0 is spent before anything runs.
    expect(budgetStanding(budget({ monthlyBudgetUsd: 0, spentUsd: 0 })).exhausted).toBe(true);
    // Trials not ended yet are paid first: 0.5 left, 0.3 of it theirs, so 0.4 more is short.
    expect(budgetStanding(budget({ spentUsd: 9.5, committedUsd: 0.3 }))).toMatchObject({
      remainingUsd: expect.closeTo(0.5, 9),
      freeUsd: expect.closeTo(0.2, 9),
      exhausted: false,
      short: true,
    });
    // More held than is left: nothing free, never below 0.
    expect(budgetStanding(budget({ spentUsd: 9.5, committedUsd: 2 })).freeUsd).toBe(0);
  });

  it('words a refused start beyond the kernel’s text', () => {
    const overrides = trialStartErrors(zhT);
    expect(overrides.version_changed).toMatch(/什么也没有启动/);
    expect(overrides.conflict).toMatch(/不在用例集里/);
    expect(overrides.concurrency_exceeded).toMatch(/评测服务主体/);
    // #838 UX P3: the evaluation's own agents are paused, named, with who releases them — not
    // the generic 「智能体已暂停」 that reads as the person's own.
    expect(overrides.evaluation_probe_hold).toMatch(
      /^评测自己的智能体（替所有评测跑试跑的那些）已被评测防泄漏暂停/,
    );
    expect(overrides.evaluation_probe_hold).toContain('什么也没有启动');
    expect(overrides.evaluation_probe_hold).toContain('治理 → 评测');
  });
});
