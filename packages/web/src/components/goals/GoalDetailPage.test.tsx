// @vitest-environment jsdom
import type {
  AcceptanceCheck,
  GoalAbsenceBaselineWire,
  GoalAcceptanceCheckWire,
  GoalDetailWire,
  GoalReviewWire,
  PlanRevisionWire,
  PlanStep,
  StepApprovalWire,
  WorkerPlanStep,
} from '@nexttime/shared';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import { type CapabilityCaller, type PushSource, SILENT_PUSH_SOURCE } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { hrefs } from '../../lib/router.js';
import type { TaskUpdatedPush } from '../../lib/ws-client.js';
import { stepApproval, stepApprovalCard } from '../checkpoints/checkpoint-fixtures.test-helpers.js';
import { tipOf } from '../kit/info-tip.test-helpers.js';
import { GoalDetailPage } from './GoalDetailPage.js';
import {
  GATE_ID,
  WORKER_ID,
  checkBaseline,
  goalDetail,
  idleStep,
  stepRun,
} from './goal-fixtures.test-helpers.js';

afterEach(cleanup);

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown>,
): CapabilityCaller & { readonly calls: { name: string; params: unknown }[] } {
  const calls: { name: string; params: unknown }[] = [];
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push({ name, params });
      const handler = handlers[name];
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler(params);
    }) as CapabilityCaller['call'],
  };
}

function baseHandlers(detail: GoalDetailWire, unresolved: unknown[] = []) {
  return {
    get_goal: () => detail,
    list_goal_unresolved_actions: () => ({ items: unresolved }),
    list_gatekeepers: () => ({ items: [{ id: GATE_ID, name: 'cert-gate' }] }),
    resolve_refs: () => ({ items: [] }),
  };
}

function renderPage(http: CapabilityCaller, pushes: PushSource = SILENT_PUSH_SOURCE) {
  return render(
    <PermissionsProvider>
      <GoalDetailPage http={http} pushes={pushes} goalRunId="goal-1" />
    </PermissionsProvider>,
  );
}

const FIELD = 'report';

const reader = (id: string, role: string) => () => ({
  id: 'ws-1',
  name: 'Acme',
  createdAt: '2026-01-01T00:00:00Z',
  principalCount: 2,
  gatekeeperCount: 1,
  caller: { id, role, displayName: id, kind: 'human' },
});

describe('GoalDetailPage (S11 GO6, read-only)', () => {
  describe('11d: a link into the 验收', () => {
    const check = (checkKey: string): GoalAcceptanceCheckWire => ({
      checkKey,
      kind: 'requester_confirm',
      status: 'passed',
      check: null,
      fact: null,
      prompt: 'ok?',
      review: null,
      attempts: 1,
      lastError: null,
      observationId: null,
      factId: null,
      decisionId: null,
      nextAttemptAt: null,
      settledAt: null,
      overridden: false,
    });
    const openedAt = '2026-10-20T01:00:00.000Z';
    const twoRounds = goalDetail({
      acceptance: {
        rounds: [
          { round: 1, planRevision: 1, openedAt, checks: [check('quality')] },
          { round: 2, planRevision: 1, openedAt, checks: [check('quality'), check('certs')] },
        ],
        steps: [],
        absenceBaselines: [],
        baselinesRequired: true,
        checkBaselines: [],
        overriddenChecks: [],
      },
    });
    const openAt = (hash: string) => {
      window.history.replaceState(null, '', hash);
      renderPage(scriptedHttp(baseHandlers(twoRounds)));
    };
    const roundOf = (element: Element | null) =>
      element?.closest('[data-testid="goal-acceptance-round"]')?.getAttribute('data-round');
    afterEach(() => window.history.replaceState(null, '', '#/'));

    it('focuses the check of an earlier round, which it opens', async () => {
      openAt(hrefs.goalAcceptance('goal-1', { round: 1, checkKey: 'quality' }));
      await waitFor(() =>
        expect(document.activeElement?.getAttribute('data-check-key')).toBe('quality'),
      );
      expect(roundOf(document.activeElement)).toBe('1');
      expect(document.activeElement?.closest('details')?.open).toBe(true);
    });

    it('a check named without a round is the newest round’s; earlier rounds stay folded', async () => {
      openAt(hrefs.goalAcceptance('goal-1', { checkKey: 'quality' }));
      await waitFor(() => expect(roundOf(document.activeElement)).toBe('2'));
      expect(
        screen.getByTestId('goal-acceptance').querySelector<HTMLDetailsElement>('details')?.open,
      ).toBe(false);
    });

    it('a check that is not there leads to the card', async () => {
      openAt(hrefs.goalAcceptance('goal-1', { round: 9, checkKey: 'gone' }));
      await waitFor(() =>
        expect(document.activeElement?.closest('[data-testid="goal-acceptance"]')).toBeTruthy(),
      );
      expect(document.querySelector('.goal-check-aimed')).toBeNull();
    });

    it('the goal’s own address moves nothing', async () => {
      openAt(hrefs.goal('goal-1'));
      await screen.findAllByTestId('goal-acceptance-check');
      expect(document.activeElement).toBe(document.body);
    });
  });

  it('lists the plan’s steps in order with their state, attempts and dependencies, and the plan’s checks as sentences', async () => {
    const http = scriptedHttp(baseHandlers(goalDetail()));
    renderPage(http);

    const steps = await screen.findAllByTestId('goal-step');
    expect(steps.map((step) => step.getAttribute('data-step-key'))).toEqual(['fetch', 'apply']);
    expect(steps[0]?.getAttribute('data-step-status')).toBe('running');
    expect(within(steps[0] as HTMLElement).getByTestId('goal-step-attempts').textContent).toMatch(
      /尝试 1\/3/,
    );
    expect(steps[1]?.textContent).toMatch(/在这些步骤之后：fetch/);
    expect(within(steps[1] as HTMLElement).getByTestId('goal-step-attempts').textContent).toMatch(
      /尝试 0\/2/,
    );
    await waitFor(() =>
      expect(screen.getByTestId('goal-plan-check').textContent).toMatch(
        /在门「cert-gate」上观察 cert\.list，期望 expiring 等于 0/,
      ),
    );
    // RS2: the check is looked at twice, and the page says so of both times.
    expect(screen.getByTestId('goal-acceptance-not-started').textContent).toBe(
      '还没开始验收：平台在开工前先看一次，所有步骤完成后再正式验收。',
    );
    // Who reads is not known yet (get_workspace unanswered): no operation is offered.
    expect(screen.queryByTestId('goal-operations')).toBeNull();
  });

  describe('A3: the deliverable the plan declares', () => {
    const REPORT = '# 证书巡检报告\n\n三台主机的证书在 **6 天**内到期。';
    const declared = (overrides: Partial<GoalDetailWire> = {}) =>
      goalDetail({
        status: 'completed',
        outcome: 'achieved',
        outcomeBasis: 'verified_by_check',
        planRevision: {
          ...goalDetail().planRevision,
          plan: {
            ...goalDetail().planRevision.plan,
            deliverable: { step: 'fetch', field: FIELD },
          },
        },
        steps: [stepRun({ status: 'succeeded', output: { report: REPORT, hosts: 3 } })],
        ...overrides,
      });
    const section = async () => screen.findByTestId('goal-deliverable');

    it('heads the page, read as a document, before the overview; it can be put away', async () => {
      renderPage(scriptedHttp(baseHandlers(declared())));
      const card = await section();
      expect(card.getAttribute('data-state')).toBe('ready');
      expect(await within(card).findByRole('heading', { name: '证书巡检报告' })).toBeTruthy();
      expect(card.textContent).toContain(`来自步骤「fetch」的 ${FIELD}`);
      expect(card.textContent).not.toContain('"hosts"');
      const overview = screen.getByTestId('goal-overview');
      expect(
        card.compareDocumentPosition(overview) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(within(card).queryByTestId('goal-deliverable-open')).toBeNull();
      const toggle = within(card).getByTestId('goal-deliverable-toggle');
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      fireEvent.click(toggle);
      expect(within(card).queryByTestId('output-text')).toBeNull();
    });

    it('a masked part of it is said, as on the step', async () => {
      renderPage(
        scriptedHttp(
          baseHandlers(
            declared({
              steps: [
                stepRun({
                  status: 'succeeded',
                  output: { report: '连接串：[redacted]\n\n已更新。' },
                }),
              ],
            }),
          ),
        ),
      );
      expect(within(await section()).getByTestId('goal-deliverable-redacted')).toBeTruthy();
    });

    it('a goal whose plan declares none shows none, though a step reported a report', async () => {
      renderPage(
        scriptedHttp(
          baseHandlers(
            goalDetail({ steps: [stepRun({ status: 'succeeded', output: { report: REPORT } })] }),
          ),
        ),
      );
      await screen.findByTestId('goal-overview');
      expect(screen.queryByTestId('goal-deliverable')).toBeNull();
    });

    it('before the step is done it says where that stands; a step that failed, that there is none', async () => {
      renderPage(
        scriptedHttp(
          baseHandlers(
            declared({
              status: 'running',
              outcome: null,
              outcomeBasis: null,
              steps: [stepRun({ status: 'running', output: null })],
            }),
          ),
        ),
      );
      expect((await section()).textContent).toContain(
        '步骤「fetch」做完后，这份结果会显示在这里。',
      );
      cleanup();
      renderPage(
        scriptedHttp(
          baseHandlers(
            declared({
              status: 'paused',
              pauseReason: 'needs_decision',
              outcome: null,
              outcomeBasis: null,
              steps: [stepRun({ status: 'failed', output: null })],
            }),
          ),
        ),
      );
      expect((await section()).textContent).toContain('步骤「fetch」没有交出这份结果');
    });

    it('a text is not an accepted goal: it says so while the goal runs, and when it was not achieved', async () => {
      renderPage(
        scriptedHttp(
          baseHandlers(declared({ status: 'verifying', outcome: null, outcomeBasis: null })),
        ),
      );
      expect(within(await section()).getByTestId('goal-deliverable-open')).toBeTruthy();
      cleanup();
      renderPage(
        scriptedHttp(
          baseHandlers(declared({ outcome: 'not_achieved', outcomeBasis: 'requester' })),
        ),
      );
      expect(within(await section()).getByTestId('goal-deliverable-not-achieved')).toBeTruthy();
    });

    it.each([
      ['cancelling', '目标正在取消，这份结果没有验收完。'],
      ['cancelled', '目标已经取消，这份结果没有验收完。'],
      ['failed', '目标中途失败了，这份结果没有验收完。'],
    ] as const)('a text of a goal that is %s will not be rewritten', async (status, line) => {
      renderPage(
        scriptedHttp(baseHandlers(declared({ status, outcome: null, outcomeBasis: null }))),
      );
      const note = within(await section()).getByTestId('goal-deliverable-open');
      expect(note.textContent).toBe(line);
    });

    it('a goal rejected before its step ran says the goal ended, not that the step says why', async () => {
      renderPage(
        scriptedHttp(
          baseHandlers(
            declared({ status: 'cancelled', outcome: null, outcomeBasis: null, steps: [] }),
          ),
        ),
      );
      const card = await section();
      expect(card.textContent).toContain('目标在步骤「fetch」做完之前就结束了，没有这份结果。');
      expect(card.textContent).not.toContain('原因看下面');
    });
  });

  it('a goal judged by an independent review says that is not counted toward attainment; one the platform checked does not (S11 W1a)', async () => {
    const reviewed = scriptedHttp(
      baseHandlers(
        goalDetail({ status: 'completed', outcome: 'achieved', outcomeBasis: 'reviewer_assessed' }),
      ),
    );
    renderPage(reviewed);
    const status = await screen.findByTestId('goal-status');
    expect(within(status).getByTestId('outcome-proxy-note').textContent).toContain(
      '代理指标，不计入达成率',
    );
    cleanup();

    const checked = scriptedHttp(
      baseHandlers(
        goalDetail({ status: 'completed', outcome: 'achieved', outcomeBasis: 'verified_by_check' }),
      ),
    );
    renderPage(checked);
    expect(await screen.findByText('依据平台验收检查')).toBeTruthy();
    expect(screen.queryByTestId('outcome-proxy-note')).toBeNull();
  });

  it('a review in the plan lists each criterion with its weight, how many points pass, that it is a proxy indicator and which model scores (S11 GO18b, UX acceptance of #1102)', async () => {
    const base = goalDetail();
    const review = {
      kind: 'review' as const,
      key: 'quality',
      subjects: ['apply'],
      criteria: [
        { key: 'clear', description: '报告写得清楚，非专业的人也读得懂', weight: 3 },
        { key: 'complete', description: '覆盖了每一台主机', weight: 1 },
      ],
      passAt: 75,
    };
    const detail = goalDetail({
      status: 'proposed',
      planRevision: {
        ...base.planRevision,
        plan: { ...base.planRevision.plan, acceptance: [review] },
      },
    });
    renderPage(scriptedHttp(baseHandlers(detail)));
    const check = await screen.findByTestId('goal-plan-check');
    // Whose output it scores; the line is said once, with its points, in the declaration below.
    expect(check.textContent).toContain('给 apply 的产出打分');
    expect(check.textContent).not.toContain('得分达到 75% 才算通过');
    const declaration = within(check).getByTestId('goal-review-declaration');
    // 4 points a criterion at most: 3×4 + 1×4 = 16, and 75% of it is 12.
    expect(declaration.textContent).toContain('至少 12 分（满分 16 的 75%）算通过');
    expect(
      within(declaration)
        .getAllByTestId('goal-review-criterion')
        .map((line) => line.textContent),
    ).toEqual(['报告写得清楚，非专业的人也读得懂权重 3', '覆盖了每一台主机权重 1']);
    expect(within(declaration).getByTestId('goal-review-model').textContent).toBe(
      '评审模型：请求人的模型（请求人的智能体设置来选）',
    );
    expect(within(declaration).getByTestId('goal-review-proxy').textContent).toContain('代理指标');
    // Neither the review nor the step names a model: both may run on the requester's.
    expect(within(declaration).getByTestId('goal-review-model-note').textContent).toContain(
      '可能用同一个模型',
    );
    cleanup();

    // The review names the model the step it reviews sets: a model scoring itself.
    const [fetch, apply] = base.planRevision.plan.steps as [WorkerPlanStep, WorkerPlanStep];
    const same = goalDetail({
      status: 'proposed',
      planRevision: {
        ...base.planRevision,
        plan: {
          steps: [fetch, { ...apply, spec: { model: 'model-a' } }],
          acceptance: [{ ...review, model: 'model-a' }],
        },
      },
    });
    renderPage(scriptedHttp(baseHandlers(same)));
    const sameNote = await screen.findByTestId('goal-review-model-note');
    expect(sameNote.textContent).toContain('和被评步骤的一样');
    const named = screen.getByTestId('goal-review-model').textContent ?? '';
    expect(named.startsWith('评审模型：')).toBe(true);
    expect(named.endsWith('model-a')).toBe(true);
    cleanup();

    // Another model than the step's: nothing to warn about.
    const other = goalDetail({
      status: 'proposed',
      planRevision: {
        ...base.planRevision,
        plan: {
          steps: [fetch, { ...apply, spec: { model: 'model-a' } }],
          acceptance: [{ ...review, model: 'model-b' }],
        },
      },
    });
    renderPage(scriptedHttp(baseHandlers(other)));
    await screen.findByTestId('goal-review-declaration');
    expect(screen.queryByTestId('goal-review-model-note')).toBeNull();
  });

  it('a review of a round shows its reviewer Task while it runs, then each criterion’s score, weight, points and reason, the points against the line, the verdict, the models and whether they were the same (S11 GO18b)', async () => {
    const TASK = '44444444-4444-4444-8444-444444444444';
    const criteria = [
      { key: 'clear', description: 'Reads clearly', weight: 3 },
      { key: 'complete', description: 'Covers every host', weight: 1 },
    ];
    const reviewCheck = (review: GoalAcceptanceCheckWire['review']): GoalAcceptanceCheckWire => ({
      checkKey: 'quality',
      kind: 'review',
      status: 'pending',
      check: null,
      fact: null,
      prompt: null,
      review,
      attempts: 1,
      lastError: null,
      observationId: null,
      factId: null,
      decisionId: null,
      nextAttemptAt: null,
      settledAt: null,
      overridden: false,
    });
    const roundWith = (check: GoalAcceptanceCheckWire) =>
      goalDetail({
        status: 'verifying',
        acceptance: {
          rounds: [
            { round: 1, planRevision: 1, openedAt: '2026-10-20T01:00:00.000Z', checks: [check] },
          ],
          steps: [],
          absenceBaselines: [],
          baselinesRequired: true,
          checkBaselines: [],
          overriddenChecks: [],
        },
      });
    const review = {
      subjects: ['apply'],
      criteria,
      passAt: 75,
      model: null,
      taskId: TASK,
      assessment: null,
    };

    renderPage(scriptedHttp(baseHandlers(roundWith(reviewCheck(review)))));
    const pending = await screen.findByTestId('goal-review-pending');
    expect(pending.textContent).toContain('评审任务');
    // Named for what it is, in the page's language — not the platform Worker's English name.
    expect(within(pending).getByTestId('goal-review-task').textContent).toContain('独立评审');
    expect((await screen.findByTestId('goal-acceptance-check')).textContent).toContain(
      '给 apply 的产出打分：2 条标准，得分达到 75% 才算通过',
    );
    cleanup();

    const failed = reviewCheck({
      ...review,
      subjects: ['apply', 'fetch'],
      assessment: {
        reviewTaskId: TASK,
        reviewerModel: null,
        // Not in the plan's order (fetch runs first): the page lists them the way the plan runs.
        executorModels: [
          { stepKey: 'apply', attempt: 1, model: null },
          { stepKey: 'fetch', attempt: 2, model: null },
        ],
        sameModel: true,
        lines: [
          {
            criterion: 'clear',
            weight: 3,
            score: 2,
            reason: 'Half of it is jargon.',
            points: 6,
            maxPoints: 12,
          },
          {
            criterion: 'complete',
            weight: 1,
            score: 4,
            reason: 'Every host is there.',
            points: 4,
            maxPoints: 4,
          },
        ],
        comment: 'Thorough but hard to read.',
        points: 10,
        maxPoints: 16,
        passAt: 75,
        unassessed: [],
        verdict: 'failed',
        createdAt: '2026-10-20T01:05:00.000Z',
      },
    });
    renderPage(
      scriptedHttp(
        baseHandlers(
          roundWith({ ...failed, status: 'failed', settledAt: '2026-10-20T01:05:00.000Z' }),
        ),
      ),
    );
    const outcome = await screen.findByTestId('goal-review-outcome');
    expect(outcome.getAttribute('data-verdict')).toBe('failed');
    expect(within(outcome).getByTestId('goal-review-verdict').textContent).toBe('评审没过线');
    expect(within(outcome).getByTestId('goal-review-points').textContent).toBe(
      '得分 10 / 16（62%），至少 12 分（75%）通过',
    );
    const lines = within(outcome).getAllByTestId('goal-review-line');
    expect(lines.map((line) => line.getAttribute('data-criterion'))).toEqual(['clear', 'complete']);
    expect(lines[0]?.textContent).toContain('Reads clearly');
    // What the reviewer gave and the points it makes, told apart (UX acceptance of #1111).
    expect(lines[0]?.textContent).toContain('权重 3 · 打分 2 / 4 · 得 6 / 12 分');
    // The check's row has the status chip; the outcome says its verdict once, in words.
    expect(within(outcome).queryByText('未通过')).toBeNull();
    expect(lines[0]?.textContent).toContain('Half of it is jargon.');
    expect(within(outcome).getByTestId('goal-review-comment').textContent).toContain(
      'Thorough but hard to read.',
    );
    const models = within(outcome).getByTestId('goal-review-models').textContent ?? '';
    expect(models).toContain('apply（第 1 次尝试）：默认模型');
    expect(models.indexOf('fetch（第 2 次尝试）')).toBeGreaterThan(-1);
    expect(models.indexOf('fetch（第 2 次尝试）')).toBeLessThan(
      models.indexOf('apply（第 1 次尝试）'),
    );
    expect(within(outcome).getByTestId('goal-review-same-model').textContent).toContain(
      '同一个模型',
    );
    cleanup();

    // A criterion not judged: no verdict, never a pass; the check's code reads as words.
    const unjudged = reviewCheck({
      ...review,
      assessment: {
        ...(failed.review?.assessment as NonNullable<GoalReviewWire['assessment']>),
        sameModel: false,
        reviewerModel: 'model-b',
        lines: [
          {
            criterion: 'clear',
            weight: 3,
            score: null,
            reason: 'Nothing to read.',
            points: null,
            maxPoints: 12,
          },
          {
            criterion: 'complete',
            weight: 1,
            score: 4,
            reason: 'Every host is there.',
            points: 4,
            maxPoints: 4,
          },
        ],
        points: 4,
        unassessed: ['clear'],
        verdict: 'unavailable',
      },
    });
    renderPage(
      scriptedHttp(
        baseHandlers(
          roundWith({ ...unjudged, status: 'unavailable', lastError: 'criteria_unassessed' }),
        ),
      ),
    );
    const unavailable = await screen.findByTestId('goal-review-outcome');
    expect(within(unavailable).getByTestId('goal-review-verdict').textContent).toContain(
      '有 1 条标准评审判断不了',
    );
    expect(within(unavailable).getAllByTestId('goal-review-score')[0]?.textContent).toBe(
      '判断不了',
    );
    expect(within(unavailable).getByTestId('goal-review-same-model').textContent).toContain(
      '不是同一个模型',
    );
    expect(screen.getByTestId('goal-acceptance-check').textContent).toContain(
      '有标准评审判断不了，没有结论',
    );
  });

  it('the trail ends in the goal and leads back to the list', async () => {
    renderPage(scriptedHttp(baseHandlers(goalDetail())));
    const name = (await screen.findByTestId('goal-detail')).querySelector('h1')?.textContent ?? '';
    const trail = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
    expect(name).not.toBe('');
    expect(trail.getByText(name).closest('[aria-current="page"]')).not.toBeNull();
    expect(trail.getByRole('link', { name: '目标' }).getAttribute('href')).toBe(hrefs.goals());
  });

  it('a goal it may not see reads as not found, without saying which', async () => {
    const http = scriptedHttp({
      ...baseHandlers(goalDetail()),
      get_goal: () => {
        throw new HttpError('capability_error', 'GoalRun not found', 'not_found');
      },
    });
    renderPage(http);
    expect((await screen.findByTestId('goal-not-found')).textContent).toMatch(
      /不存在，或者你看不到它/,
    );
  });

  it('a goal paused for a check: the pending platform check waits for it to go on', async () => {
    const detail = goalDetail({
      status: 'paused',
      pauseReason: 'awaiting_reconcile',
      steps: [
        stepRun({
          status: 'waiting',
          waitingReason: 'reconcile',
          actions: [
            {
              actionRequestId: 'ar-1',
              status: 'failed',
              failureKind: 'outcome_unknown',
              failureCode: null,
              reconciliation: null,
            },
          ],
        }),
      ],
    });
    const http = scriptedHttp(
      baseHandlers(detail, [
        {
          actionRequestId: 'ar-1',
          stepRunId: 'sr-fetch',
          stepKey: 'fetch',
          gatekeeperId: GATE_ID,
          actionKindTag: 'cert.replace',
          failedAt: '2026-10-20T00:05:00.000Z',
          needs: 'finding',
          platformCheck: {
            status: 'pending',
            attempts: 2,
            lastError: null,
            observationId: null,
            nextAttemptAt: null,
          },
        },
      ]),
    );
    renderPage(http);
    expect((await screen.findByTestId('goal-unresolved-check')).textContent).toBe(
      '核对已暂停，继续后再核对。',
    );
    expect(screen.getByTestId('goal-state-note').textContent).toMatch(/有动作结果不明/);
    expect(screen.getByTestId('goal-step-waiting').textContent).toMatch(/等核对动作是否生效/);
    // Whether it took effect is the open question: it reads as unknown, never as failed first.
    const stepAction = screen.getByTestId('goal-step-action');
    expect(stepAction.textContent).toMatch(/结果不明/);
    expect(stepAction.textContent).not.toMatch(/失败/);
  });

  it('once every finding is recorded, a goal paused for a check says it can go on', async () => {
    const http = scriptedHttp(
      baseHandlers(goalDetail({ status: 'paused', pauseReason: 'awaiting_reconcile' }), []),
    );
    renderPage(http);
    await waitFor(() =>
      expect(screen.getByTestId('goal-state-note').textContent).toBe('核对已记录，可以继续。'),
    );
    expect(screen.queryByTestId('goal-unresolved')).toBeNull();
  });

  it('a proposal names, step by step, what the requester could not start now — a gate by its name', async () => {
    const base = goalDetail();
    const detail = goalDetail({
      status: 'proposed',
      planRevision: {
        ...base.planRevision,
        status: 'proposed',
        hints: [
          { code: 'requester_confirm_only', message: 'only on the requester’s word' },
          {
            code: 'step_capability_not_held',
            message: 'step "fetch": …',
            stepKey: 'fetch',
            capabilityNames: ['request_action'],
          },
          {
            code: 'step_gate_not_held',
            message: 'step "apply": …',
            stepKey: 'apply',
            gatekeeperIds: [GATE_ID],
          },
        ],
      },
    });
    renderPage(scriptedHttp(baseHandlers(detail)));
    // The requester's authority over steps heads the steps card, the missing permission by name…
    const hints = await screen.findAllByTestId('goal-step-hint');
    expect(hints.map((hint) => hint.textContent)).toEqual([
      expect.stringContaining(
        '步骤「fetch」的 Worker 需要执行权限「发起动作请求」，请求人现在没有',
      ),
      expect.stringContaining('步骤「apply」'),
    ]);
    await waitFor(() => expect(hints[1]?.textContent).toContain('门「cert-gate」'));
    for (const hint of hints) expect(screen.getByTestId('goal-steps').contains(hint)).toBe(true);
    // …and each step it names carries a chip.
    const chipsOf = (key: string) =>
      within(
        screen
          .getAllByTestId('goal-step')
          .find((row) => row.dataset.stepKey === key) as HTMLElement,
      )
        .queryAllByTestId('goal-step-hint-chip')
        .map((chip) => chip.textContent);
    expect(chipsOf('fetch')).toEqual(['请求人无权限']);
    expect(chipsOf('apply')).toEqual(['请求人无权限']);
    // How the goal is verified stays with acceptance.
    expect(screen.getAllByTestId('goal-plan-hint').map((hint) => hint.textContent)).toEqual([
      expect.stringContaining('只凭请求人确认'),
    ]);
  });

  it('S11 GO13: a contract hint is a note on the steps card and an advice chip on its step, not a step that would not start', async () => {
    const base = goalDetail();
    const detail = goalDetail({
      status: 'proposed',
      planRevision: {
        ...base.planRevision,
        status: 'proposed',
        hints: [
          {
            code: 'step_output_contract_unused',
            message: 'step "fetch": …',
            stepKey: 'fetch',
          },
          {
            code: 'step_input_mismatch',
            message: 'step "apply": …',
            stepKey: 'apply',
            inputProblems: [{ path: 'input.host', message: 'required' }],
            inputProblemCount: 1,
          },
        ],
      },
    });
    renderPage(scriptedHttp(baseHandlers(detail)));
    const notes = await screen.findAllByTestId('goal-step-contract-hint');
    expect(notes.map((note) => note.textContent)).toEqual([
      expect.stringContaining('步骤「fetch」的 Worker 声明了输出约定，这一步没有设置'),
      expect.stringContaining(
        '步骤「apply」的输入和它的 Worker 声明的输入约定对不上（1 处：「host」）',
      ),
    ]);
    for (const note of notes) expect(screen.getByTestId('goal-steps').contains(note)).toBe(true);
    // Not the authority list, not acceptance.
    expect(screen.queryAllByTestId('goal-step-hint')).toEqual([]);
    expect(screen.queryAllByTestId('goal-plan-hint')).toEqual([]);
    const row = (key: string) =>
      screen
        .getAllByTestId('goal-step')
        .find((step) => step.dataset.stepKey === key) as HTMLElement;
    expect(within(row('fetch')).queryAllByTestId('goal-step-hint-chip')).toEqual([]);
    expect(
      within(row('fetch'))
        .getAllByTestId('goal-step-contract-chip')
        .map((chip) => chip.textContent),
    ).toEqual(['未用输出约定']);
    expect(
      within(row('apply'))
        .getAllByTestId('goal-step-contract-chip')
        .map((chip) => chip.textContent),
    ).toEqual(['输入与约定不符']);
  });

  it('S11 GO8a: a step with a WorkerSpec shows what it sets for its Worker, and the confirmation card what its admission says', async () => {
    const base = goalDetail();
    const OBSERVE_ID = '44444444-4444-4444-8444-444444444444';
    const detail = goalDetail({
      status: 'proposed',
      planRevision: {
        ...base.planRevision,
        status: 'proposed',
        plan: {
          ...base.planRevision.plan,
          steps: [
            {
              key: 'fetch',
              worker: {
                definitionId: (base.planRevision.plan.steps[0] as WorkerPlanStep).worker
                  .definitionId,
                version: 2,
              },
              spec: {
                instructions: 'Only the hosts in the input.',
                skills: ['cert-rotation'],
                gates: [GATE_ID],
                capabilities: ['request_action'],
                model: 'small-model',
                observeScope: [OBSERVE_ID],
                tokenBudget: 5000,
              },
            },
            ...base.planRevision.plan.steps.slice(1),
          ],
        },
        hints: [
          {
            code: 'step_skill_draft',
            message: 'step "fetch": …',
            stepKey: 'fetch',
            skillRefs: ['cert-rotation'],
          },
        ],
      },
    });
    renderPage(scriptedHttp(baseHandlers(detail)));
    const spec = await screen.findByTestId('goal-step-spec');
    expect(spec.textContent).toContain(
      '这一步对 Worker 的调整：职责说明、Skill、门、能力范围、模型、观察范围、每次尝试的 Token 上限',
    );
    expect(within(spec).getByTestId('goal-step-spec-instructions').textContent).toBe(
      'Only the hosts in the input.',
    );
    expect(within(spec).getByTestId('goal-step-spec-skills').textContent).toBe('cert-rotation');
    // A capability by its console name, never as the code; a gate by its name.
    expect(within(spec).getByTestId('goal-step-spec-capabilities').textContent).toBe(
      '发起动作请求',
    );
    await waitFor(() =>
      expect(within(spec).getByTestId('goal-step-spec-gate').textContent).toContain('cert-gate'),
    );
    expect(within(spec).getByTestId('goal-step-spec-model').textContent).toBe('small-model');
    expect(within(spec).getAllByTestId('goal-step-spec-observe-gate')).toHaveLength(1);
    expect(within(spec).getByTestId('goal-step-spec-token-budget').textContent).toBe(
      (5000).toLocaleString(),
    );
    expect(within(spec).getByTestId('goal-step-spec-combination').textContent).toBe(
      'Skill、门、能力范围、模型替换 Worker 原有的设定；职责说明加在 Worker 原有的系统提示之后；观察范围限定这一步的任务能读取哪些门；这一步能做的不会超出 Worker 能有的上限和请求人现在的权限；Token 上限取代 Worker 自己的预算，不超出工作区设的上限和目标剩下的预算。',
    );
    // The step without one shows none.
    const apply = screen
      .getAllByTestId('goal-step')
      .find((row) => row.dataset.stepKey === 'apply') as HTMLElement;
    expect(within(apply).queryByTestId('goal-step-spec')).toBeNull();
    // What its admission says heads the card — a proposal can be turned down — with a chip.
    const [hint] = screen.getAllByTestId('goal-step-hint');
    expect(hint?.textContent).toMatch(
      /^步骤「fetch」的 Worker 要用 Skill「cert-rotation」，它还只是草稿，没有发布：.*发布它再确认，或者驳回/,
    );
    const fetch = screen
      .getAllByTestId('goal-step')
      .find((row) => row.dataset.stepKey === 'fetch') as HTMLElement;
    expect(
      within(fetch)
        .getAllByTestId('goal-step-hint-chip')
        .map((chip) => chip.textContent),
    ).toEqual(['Skill 还是草稿']);
  });

  describe('S11 GO15a: a WorkerSpec against its definition, and the step’s admission', () => {
    const OBSERVE_ID = '44444444-4444-4444-8444-444444444444';
    const trial = {
      specDigest: 'sha256:spec',
      drafts: [
        {
          skillId: '00000000-0000-4000-8000-000000000001',
          version: 2,
          name: 'audit',
          draftDigest: 'sha256:draft',
          proposedBy: 'p-alice',
        },
      ],
    };
    const definition = {
      id: WORKER_ID,
      version: 2,
      kind: 'worker',
      status: 'published',
      definition: {
        systemPrompt: 'You fetch certificates.',
        name: 'cert-fetcher',
        model: 'big-model',
        skills: ['cert-rotation', 'triage'],
        gates: [GATE_ID],
      },
      proposedBy: 'p-alice',
      publishedAt: '2026-10-01T00:00:00.000Z',
      goalPlanner: false,
    };
    function proposal(spec: NonNullable<WorkerPlanStep['spec']>) {
      const base = goalDetail();
      return goalDetail({
        status: 'proposed',
        planRevision: {
          ...base.planRevision,
          status: 'proposed',
          plan: {
            ...base.planRevision.plan,
            steps: [
              { key: 'fetch', worker: { definitionId: WORKER_ID, version: 2 }, spec },
              ...base.planRevision.plan.steps.slice(1),
            ],
          },
          hints: [
            {
              code: 'step_skill_draft',
              message: 'step "fetch": …',
              stepKey: 'fetch',
              skillRefs: ['audit'],
              trial,
            },
          ],
          checkedStepKeys: ['fetch', 'apply'],
        },
      });
    }
    const stepRow = (key: string) =>
      screen.getAllByTestId('goal-step').find((row) => row.dataset.stepKey === key) as HTMLElement;
    const against = (spec: HTMLElement, field: string) =>
      within(spec)
        .getAllByTestId('goal-step-spec-base')
        .find((line) => line.dataset.field === field)?.textContent;

    it('each field says what it changes of the definition version the step names, and what it keeps', async () => {
      const http = scriptedHttp({
        ...baseHandlers(
          proposal({
            instructions: 'Only the hosts in the input.',
            skills: ['cert-rotation', 'audit'],
            model: 'small-model',
            observeScope: [OBSERVE_ID],
            tokenBudget: 5000,
          }),
        ),
        get_worker_definition: () => definition,
      });
      renderPage(http);
      const spec = await screen.findByTestId('goal-step-spec');
      await waitFor(() =>
        expect(against(spec, 'skills')).toMatch(
          /^相对定义：保留 cert-rotation，去掉 triage，加上 audit$/,
        ),
      );
      expect(http.calls.find((call) => call.name === 'get_worker_definition')?.params).toEqual({
        definitionId: WORKER_ID,
        version: 2,
      });
      expect(against(spec, 'model')).toMatch(/^定义：big-model → 这一步：small-model$/);
      expect(against(spec, 'instructions')).toBe('追加在定义的系统提示之后，不替换它 · 查看定义');
      expect(within(spec).getByTestId('goal-step-spec-definition-link').getAttribute('href')).toBe(
        hrefs.catalog('workers', `${WORKER_ID}@2`),
      );
      expect(against(spec, 'observeScope')).toBe('Worker 定义不限观察范围；这一步只读上面这些');
      expect(against(spec, 'tokenBudget')).toBe('定义没有声明预算：不调整时按工作区默认');
      await waitFor(() =>
        expect(within(spec).getByTestId('goal-step-spec-inherited').textContent).toBe(
          '其余沿用定义：门（cert-gate）',
        ),
      );
      expect(within(spec).queryByTestId('goal-step-spec-base-unreadable')).toBeNull();
    });

    // Legacy 967 stage 4: a definition that declares a budget — the step's replaces it, or the
    // step keeps it.
    it('a definition’s declared budget: what the step’s replaces, or what the step keeps', async () => {
      const budgeted = {
        ...definition,
        definition: { ...definition.definition, tokenBudget: 600_000 },
      };
      const { unmount } = renderPage(
        scriptedHttp({
          ...baseHandlers(proposal({ tokenBudget: 5000 })),
          get_worker_definition: () => budgeted,
        }),
      );
      const replaced = await screen.findByTestId('goal-step-spec');
      await waitFor(() =>
        expect(against(replaced, 'tokenBudget')).toBe(
          `定义：${(600_000).toLocaleString()} → 这一步：${(5000).toLocaleString()}`,
        ),
      );
      unmount();
      renderPage(
        scriptedHttp({
          ...baseHandlers(proposal({ instructions: 'Only the hosts in the input.' })),
          get_worker_definition: () => budgeted,
        }),
      );
      const kept = await screen.findByTestId('goal-step-spec');
      await waitFor(() =>
        expect(within(kept).getByTestId('goal-step-spec-inherited').textContent).toBe(
          `其余沿用定义：Skill（cert-rotation、triage），门（cert-gate），模型（big-model），每次尝试的 Token 上限（${(600_000).toLocaleString()}）`,
        ),
      );
    });

    it('each step the read checked says what admission concludes, and why', async () => {
      renderPage(
        scriptedHttp({
          ...baseHandlers(proposal({ skills: ['audit'] })),
          get_worker_definition: () => definition,
        }),
      );
      await screen.findByTestId('goal-step-spec');
      const fetch = within(stepRow('fetch')).getByTestId('goal-step-admission');
      expect(fetch.dataset.verdict).toBe('needs_approval');
      expect(fetch.textContent).toBe(
        '准入：要有人批准试用它的 Skill 草稿才会开始（理由：Skill 还是草稿）',
      );
      const apply = within(stepRow('apply')).getByTestId('goal-step-admission');
      expect(apply.dataset.verdict).toBe('run');
      expect(apply.textContent).toBe('准入：可以开始');
    });

    it('a definition version the reader cannot read leaves the WorkerSpec on its own, said once', async () => {
      renderPage(
        scriptedHttp({
          ...baseHandlers(proposal({ model: 'small-model' })),
          get_worker_definition: () => null,
        }),
      );
      const spec = await screen.findByTestId('goal-step-spec');
      await waitFor(() =>
        expect(within(spec).getByTestId('goal-step-spec-base-unreadable').textContent).toBe(
          '读不到这一步的 Worker 定义（v2），这里只列出这一步的调整。',
        ),
      );
      expect(within(spec).queryByTestId('goal-step-spec-base')).toBeNull();
      expect(within(spec).getByTestId('goal-step-spec-model').textContent).toBe('small-model');
    });

    it('each step that writes no facts says so in one sentence, whoever’s capabilities leave 断言事实 out (legacy 1186)', async () => {
      const SILENT_WORKER = '77777777-7777-4777-8777-777777777777';
      const HIDDEN_WORKER = '88888888-8888-4888-8888-888888888888';
      const writes = { definitionId: WORKER_ID, version: 2 };
      const silent = { definitionId: SILENT_WORKER, version: 1 };
      const hidden = { definitionId: HIDDEN_WORKER, version: 1 };
      const steps = [
        { key: 'own-list', worker: writes, spec: { capabilities: ['get_object'] } },
        { key: 'own-empty', worker: writes, spec: { capabilities: [] } },
        { key: 'kept-list', worker: silent, spec: { instructions: 'Look only.' } },
        { key: 'nothing-set', worker: silent },
        { key: 'kept-unread', worker: hidden, spec: { instructions: 'Look only.' } },
        { key: 'nothing-set-unread', worker: hidden },
        { key: 'own-writes', worker: silent, spec: { capabilities: ['assert_fact'] } },
        { key: 'default-writes', worker: writes },
      ];
      const goal = (status: 'proposed' | 'completed') => {
        const base = goalDetail();
        return goalDetail({
          status,
          steps: [],
          planRevision: {
            ...base.planRevision,
            plan: { ...base.planRevision.plan, steps },
          },
        });
      };
      const handlers = (status: 'proposed' | 'completed') => ({
        ...baseHandlers(goal(status)),
        get_worker_definition: (params: unknown) => {
          const { definitionId } = params as { definitionId: string };
          if (definitionId === HIDDEN_WORKER) return null;
          return definitionId === SILENT_WORKER
            ? { ...definition, id: SILENT_WORKER, definition: { capabilities: ['get_object'] } }
            : definition;
        },
      });
      const lines = () =>
        screen.getAllByTestId('goal-step').map((row) => [
          row.dataset.stepKey,
          ...within(row)
            .queryAllByTestId('goal-step-facts')
            .map((line) => line.textContent),
        ]);
      const none = '这一步不写事实：它的能力里没有「断言事实」，报告的事实不会进图谱。';
      const unknown = '看不出这一步写不写事实：它沿用 Worker 定义的能力，而这个版本的定义读不到。';
      const { unmount } = renderPage(scriptedHttp(handlers('proposed')));
      await waitFor(() =>
        expect(lines()).toEqual([
          ['own-list', none],
          ['own-empty', none],
          ['kept-list', none],
          ['nothing-set', none],
          ['kept-unread', unknown],
          ['nothing-set-unread', unknown],
          ['own-writes'],
          ['default-writes'],
        ]),
      );
      unmount();
      // A goal that ended may have run before the kernel went by this: nothing is claimed of it.
      renderPage(scriptedHttp(handlers('completed')));
      await waitFor(() =>
        expect(screen.getAllByTestId('goal-step-spec-base-unreadable')).toHaveLength(1),
      );
      expect(screen.queryByTestId('goal-step-facts')).toBeNull();
    });

    it('on a running goal, a step with a WorkerSpec says it was admitted when it started', async () => {
      const base = goalDetail();
      const detail = goalDetail({
        planRevision: {
          ...base.planRevision,
          plan: {
            ...base.planRevision.plan,
            steps: [
              {
                key: 'fetch',
                worker: { definitionId: WORKER_ID, version: 2 },
                spec: { model: 'small-model' },
              },
              {
                ...(base.planRevision.plan.steps[1] as WorkerPlanStep),
                spec: { model: 'small-model' },
              },
            ],
          },
        },
      });
      renderPage(
        scriptedHttp({ ...baseHandlers(detail), get_worker_definition: () => definition }),
      );
      await screen.findAllByTestId('goal-step-spec');
      expect(within(stepRow('fetch')).getByTestId('goal-step-admission').textContent).toBe(
        '准入：第 1 次尝试开始时已准入',
      );
      expect(within(stepRow('apply')).getByTestId('goal-step-admission').textContent).toBe(
        '准入：开始时由平台检查（现在不检查）',
      );
    });
  });

  it('S11 GO8a: a run paused at a step that did not start says which step and why, the step’s note worded for a plan in force', async () => {
    const detail = goalDetail({
      status: 'paused',
      pauseReason: 'needs_decision',
      steps: [
        stepRun({ status: 'ready', attemptCount: 0, attempts: [] }),
        stepRun({
          id: 'sr-apply',
          stepKey: 'apply',
          status: 'pending',
          attemptCount: 0,
          attempts: [],
        }),
      ],
      planRevision: {
        ...goalDetail().planRevision,
        hints: [
          {
            code: 'step_model_not_allowed',
            message: 'step "fetch": …',
            stepKey: 'fetch',
            model: 'big-model',
          },
        ],
      },
    });
    renderPage(scriptedHttp(baseHandlers(detail)));
    expect((await screen.findByTestId('goal-state-note')).textContent).toBe(
      '需要人决定：步骤「fetch」给 Worker 设定的模型「big-model」不在这个工作区允许的模型里，这一步没有开始。见下面「步骤」里的说明。',
    );
    const [hint] = screen.getAllByTestId('goal-step-hint');
    expect(hint?.textContent).toMatch(
      /平台管理员可以在「平台 → 工作区」里允许它，或者在「修订计划…」里改这一步对 Worker 的调整把它换掉，或者移除这一步。$/,
    );
    expect(hint?.textContent).not.toContain('驳回');
    expect(hint?.textContent).toContain('这一步不会开始，');
    // Legacy 582: its status says what the pause says, not 「可以开始」.
    const fetch = screen
      .getAllByTestId('goal-step')
      .find((row) => row.dataset.stepKey === 'fetch') as HTMLElement;
    expect(within(fetch).getByTestId('goal-step-held').textContent).toBe('没有开始（被拦下）');
    expect(fetch.textContent).not.toContain('可以开始');
    // A step still waiting for another is not held back: its status stays.
    const apply = screen
      .getAllByTestId('goal-step')
      .find((row) => row.dataset.stepKey === 'apply') as HTMLElement;
    expect(within(apply).queryByTestId('goal-step-held')).toBeNull();
  });

  it('S11 GO8a: a step waiting to be tried again is said, in the pause and in its note, not to be tried again (UX on #853)', async () => {
    const detail = goalDetail({
      status: 'paused',
      pauseReason: 'needs_decision',
      steps: [stepRun({ status: 'ready', attemptCount: 1 })],
      planRevision: {
        ...goalDetail().planRevision,
        hints: [
          {
            code: 'step_model_not_offered',
            message: 'step "fetch": …',
            stepKey: 'fetch',
            model: 'gone-model',
          },
        ],
      },
    });
    renderPage(scriptedHttp(baseHandlers(detail)));
    expect((await screen.findByTestId('goal-state-note')).textContent).toContain(
      '这一步没有再试。',
    );
    const [hint] = screen.getAllByTestId('goal-step-hint');
    expect(hint?.textContent).toContain(
      '已经不在模型目录里：这一步不会再试，目标会停在这里等人处理。',
    );
    expect(hint?.textContent).not.toContain('不会开始');
    // Legacy 582: tried before, so it was not tried again.
    expect(screen.getByTestId('goal-step-held').textContent).toBe('没有再试（被拦下）');
  });

  it('legacy 515 (UX acceptance of #1486): a step the evaluation seal kept from starting says why in the pause, on its card and on its attempt, never that it will be retried', async () => {
    const detail = goalDetail({
      status: 'paused',
      pauseReason: 'needs_decision',
      requesterAgentsPaused: true,
      steps: [
        stepRun({
          status: 'failed',
          failureCategory: 'transient',
          attemptCount: 1,
          attempts: [
            {
              attempt: 1,
              taskId: 'task-fetch-1',
              status: 'failed',
              createdAt: '2026-10-20T00:01:00.000Z',
              failureReason: 'evaluation_paused',
              rework: false,
              outputProblems: null,
              outputProblemCount: 0,
            },
          ],
        }),
      ],
    });
    renderPage(scriptedHttp(baseHandlers(detail)));
    expect((await screen.findByTestId('goal-state-note')).textContent).toBe(
      '需要人决定：步骤「fetch」第 1 次尝试没有启动。评测防泄漏暂停了代请求人行动的智能体，暂停解除之前这个目标的步骤都不会启动，按「继续」也会再停下。工作区所有者在「治理 → 评测」查看并解除暂停后才能继续；也可以修订计划或结束目标。',
    );
    const failure = screen.getByTestId('goal-step-failure');
    expect(failure.textContent).toBe(
      '智能体已暂停Worker 没有启动：评测防泄漏暂停了代请求人行动的智能体。平台不自动重试；工作区所有者在「治理 → 评测」解除暂停后，可以重试这一步。',
    );
    expect(failure.textContent).not.toContain('自动重试，');
    const attempt = screen.getByTestId('goal-step-attempt-failure');
    expect(tipOf(attempt)).toMatch(/^评测防泄漏暂停了/);
  });

  it('UX P2 on #1486: a goal stopped because the evaluation seal pauses the requester’s agents says so, and its step reads held back', async () => {
    // The attempt was refused before its Task was made: no step failed, the step is still ready.
    const detail = goalDetail({
      status: 'paused',
      pauseReason: 'needs_decision',
      requesterAgentsPaused: true,
      steps: [stepRun({ status: 'ready', attemptCount: 0, attempts: [] })],
    });
    renderPage(scriptedHttp(baseHandlers(detail)));
    const note = (await screen.findByTestId('goal-state-note')).textContent;
    expect(note).toBe(
      '需要人决定：评测防泄漏暂停了代请求人行动的智能体，暂停解除之前这个目标的步骤都不会启动，按「继续」也会再停下。工作区所有者在「治理 → 评测」查看并解除暂停后才能继续；也可以修订计划或结束目标。',
    );
    expect(note).not.toContain('现在没有失败的步骤');
    expect(screen.getByTestId('goal-step-held').textContent).toBe('没有开始（被拦下）');
  });

  it('legacy 513: a step on a gate where the requester has not connected their account says so, with where to connect it; a refused action says why', async () => {
    const base = goalDetail();
    const proposal = goalDetail({
      status: 'proposed',
      planRevision: {
        ...base.planRevision,
        status: 'proposed',
        hints: [
          {
            code: 'step_account_not_connected',
            message: 'step "apply": …',
            stepKey: 'apply',
            gatekeeperIds: [GATE_ID],
          },
        ],
      },
    });
    const { unmount } = renderPage(scriptedHttp(baseHandlers(proposal)));
    const [hint] = await screen.findAllByTestId('goal-step-hint');
    expect(hint?.textContent).toContain('请求人还没有在这个门上连接账户');
    expect(
      within(hint as HTMLElement)
        .getByTestId('goal-step-hint-connect')
        .getAttribute('href'),
    ).toBe(hrefs.systems());
    expect(
      within(
        screen
          .getAllByTestId('goal-step')
          .find((row) => row.dataset.stepKey === 'apply') as HTMLElement,
      )
        .getAllByTestId('goal-step-hint-chip')
        .map((chip) => chip.textContent),
    ).toEqual(['请求人未连接账户']);
    unmount();

    const failed = goalDetail({
      status: 'paused',
      steps: [
        stepRun({
          status: 'failed',
          actions: [
            {
              actionRequestId: 'ar-1',
              status: 'failed',
              failureKind: 'refused',
              failureCode: 'credential_unavailable',
              reconciliation: null,
            },
          ],
        }),
      ],
    });
    renderPage(scriptedHttp(baseHandlers(failed)));
    const reason = await screen.findByTestId('goal-step-action-reason');
    expect(reason.textContent).toContain('门上没有这次调用可用的凭证');
    expect(reason.textContent).not.toContain('credential_unavailable');
  });

  it('a cancel that left work running lists the leftovers', async () => {
    const http = scriptedHttp(
      baseHandlers(
        goalDetail({
          status: 'cancelled',
          cleanupPending: true,
          endedAt: '2026-10-20T01:00:00.000Z',
          leftovers: {
            liveTaskIds: ['task-left'],
            executingActions: [
              {
                actionRequestId: 'ar-left',
                stepRunId: 'sr-fetch',
                gatekeeperId: GATE_ID,
                actionKindTag: 'cert.replace',
              },
            ],
          },
        }),
      ),
    );
    renderPage(http);
    expect((await screen.findByTestId('goal-state-note')).textContent).toMatch(/有残留/);
    expect(screen.getAllByTestId('goal-leftover-task')).toHaveLength(1);
    expect(screen.getAllByTestId('goal-leftover-action')).toHaveLength(1);
  });

  it('a revision’s changes are read on demand, against the revision it was based on', async () => {
    const base = goalDetail();
    const v2Plan = {
      ...base.planRevision.plan,
      steps: [
        base.planRevision.plan.steps[0],
        { key: 'verify', worker: (base.planRevision.plan.steps[0] as WorkerPlanStep).worker },
      ],
    } as PlanRevisionWire['plan'];
    const v2: PlanRevisionWire = {
      ...base.planRevision,
      id: 'rev-2',
      revision: 2,
      basedOnRevision: 1,
      plan: v2Plan,
      proposedBy: 'p-alice',
      reason: '证书已经在另一台上换过了',
      removals: { apply: { mode: 'terminate' } },
    };
    const { plan: _plan, hints: _hints, ...v2Summary } = v2;
    const detail = goalDetail({
      currentRevision: 2,
      planRevision: v2,
      revisions: [...base.revisions, v2Summary],
    });
    const http = scriptedHttp({
      ...baseHandlers(detail),
      get_goal_revision: (params) => {
        expect(params).toEqual({ goalRunId: 'goal-1', revision: 1 });
        return base.planRevision;
      },
    });
    renderPage(http);
    const revisions = await screen.findAllByTestId('goal-revision');
    expect(revisions.map((item) => item.getAttribute('data-revision'))).toEqual(['2', '1']);
    expect(revisions[0]?.textContent).toMatch(/生效中/);
    expect(revisions[0]?.textContent).toContain('证书已经在另一台上换过了');
    expect(
      within(revisions[0] as HTMLElement).getByTestId('goal-revision-removals').textContent,
    ).toMatch(/移除apply/);
    const diff = within(revisions[0] as HTMLElement).getByTestId(
      'goal-revision-diff',
    ) as HTMLDetailsElement;
    diff.open = true;
    fireEvent(diff, new Event('toggle'));
    const body = await within(diff).findByTestId('goal-revision-diff-body');
    expect(within(body).getByText('verify')).toBeTruthy();
    expect(within(body).getByText('apply')).toBeTruthy();
    expect(http.calls.filter((call) => call.name === 'get_goal_revision')).toHaveLength(1);
  });

  it('RS2: a revision that only changes what a check asks of the time before the work says so', async () => {
    const base = goalDetail();
    const v2: PlanRevisionWire = {
      ...base.planRevision,
      id: 'rev-2',
      revision: 2,
      basedOnRevision: 1,
      plan: {
        ...base.planRevision.plan,
        acceptance: base.planRevision.plan.acceptance?.map(
          (check) => ({ ...check, intent: 'hold' }) as AcceptanceCheck,
        ),
      },
      reason: '只是确认现状',
    };
    const { plan: _plan, hints: _hints, checkedStepKeys: _checked, ...v2Summary } = v2;
    renderPage(
      scriptedHttp({
        ...baseHandlers(
          goalDetail({
            currentRevision: 2,
            planRevision: v2,
            revisions: [...base.revisions, v2Summary],
          }),
        ),
        get_goal_revision: () => base.planRevision,
      }),
    );
    const [latest] = await screen.findAllByTestId('goal-revision');
    const diff = within(latest as HTMLElement).getByTestId(
      'goal-revision-diff',
    ) as HTMLDetailsElement;
    diff.open = true;
    fireEvent(diff, new Event('toggle'));
    const body = await within(diff).findByTestId('goal-revision-diff-body');
    expect(body.querySelector('[data-diff="intent"]')?.textContent).toBe(
      '验收检查 certs 从「期望变化」改成「要求保持」',
    );
  });

  it('S11 GO15a: a revision’s changes say what changed in each step it redefined', async () => {
    const base = goalDetail();
    const [fetch, apply] = base.planRevision.plan.steps as [WorkerPlanStep, WorkerPlanStep];
    const v2: PlanRevisionWire = {
      ...base.planRevision,
      id: 'rev-2',
      revision: 2,
      basedOnRevision: 1,
      plan: {
        ...base.planRevision.plan,
        steps: [
          { ...fetch, worker: { ...fetch.worker, version: 3 } },
          { ...apply, maxAttempts: 4, filesFrom: ['fetch'], spec: { observeScope: [GATE_ID] } },
        ],
      },
      proposedBy: 'p-alice',
      reason: '换新版本',
    };
    const { plan: _plan, hints: _hints, checkedStepKeys: _checked, ...v2Summary } = v2;
    const detail = goalDetail({
      currentRevision: 2,
      planRevision: v2,
      revisions: [...base.revisions, v2Summary],
    });
    renderPage(
      scriptedHttp({
        ...baseHandlers(detail),
        get_goal_revision: () => base.planRevision,
        get_worker_definition: () => null,
      }),
    );
    const [latest] = await screen.findAllByTestId('goal-revision');
    const diff = within(latest as HTMLElement).getByTestId(
      'goal-revision-diff',
    ) as HTMLDetailsElement;
    diff.open = true;
    fireEvent(diff, new Event('toggle'));
    const steps = await within(diff).findByTestId('goal-revision-step-diff');
    const lines = (key: string) =>
      within(steps.querySelector(`[data-step-key="${key}"]`) as HTMLElement)
        .getAllByTestId('goal-step-change')
        .map((line) => line.textContent);
    expect(lines('fetch')).toEqual(['Worker 改用第 3 版（原来第 2 版）']);
    await waitFor(() =>
      expect(lines('apply')).toEqual([
        '最多尝试次数 2 → 4',
        '观察范围限定为门 cert-gate（原来不限）',
        '读取步骤 fetch 留下的文件',
      ]),
    );
  });

  it('a plan made from a Procedure says which version, linked to it — on the plan and on revision 1 (S11 GO5d-2)', async () => {
    const base = goalDetail();
    const source = {
      procedureId: 'proc-1',
      version: 3,
      name: '证书续期',
      parameters: { site: 'main' },
      confirmCheck: null,
    };
    const v2: PlanRevisionWire = {
      ...base.planRevision,
      id: 'rev-2',
      revision: 2,
      basedOnRevision: 1,
      proposedBy: 'p-alice',
      reason: '多加一步',
      fromProcedure: null,
      citedPrecedents: [],
    };
    const { plan: _plan, hints: _hints, ...v2Summary } = v2;
    const [v1Summary] = base.revisions;
    const detail = goalDetail({
      currentRevision: 2,
      planRevision: v2,
      revisions: [
        { ...(v1Summary as (typeof base.revisions)[number]), fromProcedure: source },
        v2Summary,
      ],
    });
    renderPage(scriptedHttp(baseHandlers(detail)));

    const plan = await screen.findByTestId('goal-plan-source');
    expect(plan.parentElement?.textContent).toMatch(/第 1 版 由流程 证书续期 v3 生成/);
    const sourceLink = screen.getByTestId('goal-plan-source-link');
    expect(sourceLink.getAttribute('href')).toBe('#/govern/catalog/procedures/proc-1');
    // A link inside a sentence is underlined, so it reads as one without its colour (UX on #1902).
    expect(sourceLink.className).toContain('link-inline');
    const revisions = screen.getAllByTestId('goal-revision');
    expect(
      within(revisions[1] as HTMLElement).getByTestId('goal-revision-from-procedure').textContent,
    ).toBe('由流程 证书续期 v3 生成');
    expect(
      within(revisions[0] as HTMLElement).queryByTestId('goal-revision-from-procedure'),
    ).toBeNull();
  });

  it('a revision written from precedents names them, each linked to its goal, with how it ended (S11 GO17b)', async () => {
    const base = goalDetail();
    const [v1Summary] = base.revisions;
    const cited = [
      {
        goalRunId: 'goal-before',
        statement: '续期主站证书',
        outcome: 'achieved' as const,
        outcomeBasis: 'verified_by_check' as const,
        polarity: 'positive' as const,
        refutedAt: null,
      },
      {
        goalRunId: 'goal-failed',
        statement: '续期备用站证书',
        outcome: 'not_achieved' as const,
        outcomeBasis: 'requester' as const,
        polarity: 'negative' as const,
        refutedAt: null,
      },
    ];
    const detail = goalDetail({
      revisions: [{ ...(v1Summary as (typeof base.revisions)[number]), citedPrecedents: cited }],
    });
    renderPage(scriptedHttp(baseHandlers(detail)));

    const line = await screen.findByTestId('goal-revision-precedents');
    expect(line.textContent).toBe(
      '参考了先例续期主站证书（达成，平台检查通过）续期备用站证书（未达成）',
    );
    const links = within(line).getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '#/work/goals/goal-before',
      '#/work/goals/goal-failed',
    ]);
    expect(links.every((link) => link.className.includes('link-inline'))).toBe(true);
    // One precedent a line under the label, and a negative one in the warning colour (UX P2 / P3
    // on #1087).
    const items = within(line).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([
      '续期主站证书（达成，平台检查通过）',
      '续期备用站证书（未达成）',
    ]);
    expect(items.map((item) => item.querySelector('[data-polarity]')?.className)).toEqual([
      'text-3',
      'text-warn',
    ]);
  });

  it('a revision that cites no precedent shows no such line (S11 GO17b)', async () => {
    renderPage(scriptedHttp(baseHandlers(goalDetail())));
    await screen.findAllByTestId('goal-revision');
    expect(screen.queryByTestId('goal-revision-precedents')).toBeNull();
  });

  it('a plan made from a Procedure shows its start parameters, and which steps the requester’s confirmation came from (legacy 454)', async () => {
    const base = goalDetail();
    const source = {
      procedureId: 'proc-1',
      version: 3,
      name: '证书续期',
      parameters: { site: 'main', port: 443 },
      confirmCheck: { key: 'looks-right', procedureSteps: [2, 4] },
    };
    const planRevision: PlanRevisionWire = {
      ...base.planRevision,
      plan: {
        ...base.planRevision.plan,
        acceptance: [{ kind: 'requester_confirm', key: 'looks-right', prompt: '证书看起来对' }],
      },
      fromProcedure: source,
    };
    const [v1Summary] = base.revisions;
    const detail = goalDetail({
      planRevision,
      revisions: [{ ...(v1Summary as (typeof base.revisions)[number]), fromProcedure: source }],
    });
    renderPage(scriptedHttp(baseHandlers(detail)));

    const parameters = await screen.findByTestId('goal-plan-parameters');
    expect(parameters.textContent).toBe('site = mainport = 443');
    expect(screen.getByTestId('goal-revision-parameters').textContent).toBe(
      'site = mainport = 443',
    );
    const check = screen.getByTestId('goal-plan-check');
    expect(within(check).getByTestId('goal-check-procedure-steps').textContent).toMatch(
      /^来自流程第 2、4 步/,
    );
  });

  it('a start parameter the Procedure describes reads by its description, only from the version the plan was made from (legacy 474)', async () => {
    const base = goalDetail();
    const source = {
      procedureId: 'proc-1',
      version: 3,
      name: '证书续期',
      parameters: { site: 'main', port: 443 },
      confirmCheck: null,
    };
    const [v1Summary] = base.revisions;
    const detail = goalDetail({
      planRevision: { ...base.planRevision, fromProcedure: source },
      revisions: [{ ...(v1Summary as (typeof base.revisions)[number]), fromProcedure: source }],
    });
    const procedure = (version: number) => ({
      id: 'proc-1',
      version,
      status: 'published',
      name: '证书续期',
      description: '续期一个站点的证书',
      steps: [],
      parameters: {
        type: 'object',
        properties: {
          site: { type: 'string', description: '要续期的站点' },
          port: { type: 'integer' },
        },
      },
      proposedBy: 'p-alice',
    });
    renderPage(
      scriptedHttp({
        ...baseHandlers(detail),
        list_procedures: () => ({ items: [procedure(3)] }),
      }),
    );
    const parameters = await screen.findByTestId('goal-plan-parameters');
    await waitFor(() => expect(parameters.textContent).toBe('要续期的站点 site = mainport = 443'));
    cleanup();

    // The latest version is another: its words may not be the plan's, so names alone.
    renderPage(
      scriptedHttp({
        ...baseHandlers(detail),
        list_procedures: () => ({ items: [procedure(4)] }),
      }),
    );
    expect((await screen.findByTestId('goal-plan-parameters')).textContent).toBe(
      'site = mainport = 443',
    );
  });

  it('start parameters not kept show nothing, and a confirmation not from a Procedure says no step (legacy 454)', async () => {
    const base = goalDetail();
    const source = {
      procedureId: 'proc-1',
      version: 3,
      name: '证书续期',
      parameters: null,
      confirmCheck: null,
    };
    const planRevision: PlanRevisionWire = {
      ...base.planRevision,
      plan: {
        ...base.planRevision.plan,
        acceptance: [{ kind: 'requester_confirm', key: 'looks-right', prompt: '证书看起来对' }],
      },
      fromProcedure: source,
    };
    const [v1Summary] = base.revisions;
    const detail = goalDetail({
      planRevision,
      revisions: [{ ...(v1Summary as (typeof base.revisions)[number]), fromProcedure: source }],
    });
    renderPage(scriptedHttp(baseHandlers(detail)));
    await screen.findByTestId('goal-plan-source');
    expect(screen.queryByTestId('goal-plan-parameters')).toBeNull();
    expect(screen.queryByTestId('goal-check-procedure-steps')).toBeNull();
  });

  it('a Fact check names the Object it gives by id by name and type (legacy 470)', async () => {
    const HOST = '33333333-3333-4333-8333-333333333333';
    const base = goalDetail();
    const detail = goalDetail({
      planRevision: {
        ...base.planRevision,
        plan: {
          ...base.planRevision.plan,
          acceptance: [
            {
              kind: 'fact_predicate',
              key: 'runs-on',
              fact: {
                linkType: 'runs_on',
                source: { objectType: 'Service', identity: { name: 'web' } },
                target: { objectId: HOST },
              },
            },
          ],
        },
      },
    });
    const http = scriptedHttp({
      ...baseHandlers(detail),
      get_object: () => ({
        id: HOST,
        objectType: 'Host',
        identityKey: { hostname: 'host-1' },
        properties: {},
      }),
    });
    renderPage(http);
    const acceptance = await screen.findByTestId('goal-acceptance');
    await waitFor(() =>
      expect(acceptance.textContent).toContain('到 host-1 · Host 的「runs_on」事实'),
    );
    expect(acceptance.textContent).not.toContain('对象 33333333');
    expect(http.calls.filter((call) => call.name === 'get_object')).toEqual([
      { name: 'get_object', params: { objectId: HOST } },
    ]);
  });

  it('an absence check says what its “not there” rests on: the declared answer and who confirmed it, or that nobody did (S11 「门确认不存在」 B)', async () => {
    const base = goalDetail();
    const [fetch, apply] = base.planRevision.plan.steps as [WorkerPlanStep, WorkerPlanStep];
    const detail = goalDetail({
      planRevision: {
        ...base.planRevision,
        plan: {
          steps: [
            fetch,
            {
              ...apply,
              acceptance: [
                {
                  kind: 'observe_absent',
                  key: 'step-gone',
                  check: { gatekeeperId: GATE_ID, operation: 'svc.find' },
                },
              ],
            },
          ],
          acceptance: [
            {
              kind: 'observe_absent',
              key: 'gone',
              check: {
                gatekeeperId: GATE_ID,
                operation: 'svc.lookup',
                params: { name: 'old-web' },
              },
            },
            {
              kind: 'observe_absent',
              key: 'gone-too',
              check: { gatekeeperId: GATE_ID, operation: 'svc.status' },
            },
          ],
        },
      },
    });
    const row = (name: string, extra: Record<string, unknown>) => ({
      gatekeeperId: GATE_ID,
      name,
      mode: 'observe',
      blastRadius: 'low',
      autoApprovable: true,
      version: 2,
      status: 'published',
      ...extra,
    });
    const operations = [
      row('svc.lookup', {
        absentAnswers: { statuses: [404, 410] },
        absentAnswersReview: { reviewedBy: 'p-owner', reviewedAt: '2026-10-28T00:00:00.000Z' },
      }),
      row('svc.find', { absentAnswers: { statuses: [404] } }),
      row('svc.status', {}),
    ];
    const http = scriptedHttp({
      ...baseHandlers(detail),
      list_operations: (params) => {
        const { q } = params as { q: string };
        return { items: operations.filter((candidate) => candidate.name.includes(q)) };
      },
      resolve_refs: () => ({ items: [{ id: 'p-owner', kind: 'principal', name: 'Owner' }] }),
    });
    renderPage(http);

    const acceptance = await screen.findByTestId('goal-acceptance');
    await waitFor(() =>
      expect(within(acceptance).getAllByTestId('goal-absence-basis')).toHaveLength(2),
    );
    const [lookup, status] = within(acceptance).getAllByTestId('goal-absence-basis') as [
      HTMLElement,
      HTMLElement,
    ];
    expect(lookup.getAttribute('data-basis')).toBe('confirmed');
    expect(lookup.textContent).toContain('目标系统回答 404 或 410 时，门回答“不存在”。');
    await waitFor(() => expect(lookup.textContent).toContain('Owner'));
    expect(lookup.textContent).toContain('确认于');
    expect(status.getAttribute('data-basis')).toBe('none');
    expect(status.textContent).toContain('没有声明哪些回答表示不存在');
    expect(acceptance.textContent).toContain(
      '在门「cert-gate」上以参数 {"name":"old-web"} 调用 svc.lookup，门回答“要查的东西不存在”才算通过',
    );

    const step = (await screen.findAllByTestId('goal-step'))[1] as HTMLElement;
    const stepBasis = await within(step).findByTestId('goal-absence-basis');
    expect(stepBasis.getAttribute('data-basis')).toBe('unconfirmed');
    expect(stepBasis.textContent).toContain('所以平台不做这条检查。');
    expect(within(step).getByTestId('goal-step-check').textContent).toContain('平台确认不存在');
    // One read per Operation, by gate and name.
    expect(
      http.calls
        .filter((call) => call.name === 'list_operations')
        .map((call) => (call.params as { q: string }).q)
        .sort(),
    ).toEqual(['svc.find', 'svc.lookup', 'svc.status']);
  });

  it('an Operation that could not be read says so, apart from one with no published version (review #501 on #780)', async () => {
    const base = goalDetail();
    const detail = goalDetail({
      planRevision: {
        ...base.planRevision,
        plan: {
          ...base.planRevision.plan,
          acceptance: [
            {
              kind: 'observe_absent',
              key: 'gone',
              check: { gatekeeperId: GATE_ID, operation: 'svc.lookup' },
            },
            {
              kind: 'observe_absent',
              key: 'gone-too',
              check: { gatekeeperId: GATE_ID, operation: 'svc.retired' },
            },
          ],
        },
      },
    });
    const http = scriptedHttp({
      ...baseHandlers(detail),
      list_operations: (params) => {
        const { q } = params as { q: string };
        if (q === 'svc.lookup') throw new HttpError('network', 'try again later');
        return { items: [] };
      },
    });
    renderPage(http);

    const acceptance = await screen.findByTestId('goal-acceptance');
    await waitFor(() =>
      expect(within(acceptance).getAllByTestId('goal-absence-basis')).toHaveLength(2),
    );
    const [lookup, retired] = within(acceptance).getAllByTestId('goal-absence-basis') as [
      HTMLElement,
      HTMLElement,
    ];
    expect(lookup.getAttribute('data-basis')).toBe('unreadable');
    expect(lookup.textContent).toContain('这个 Operation 没读出来');
    expect(lookup.textContent).not.toContain('平台做不了这条检查');
    expect(retired.getAttribute('data-basis')).toBe('none');
    expect(retired.textContent).toContain('没有已发布版本，平台做不了这条检查');
  });

  it('under each absence check, how the platform’s look before the goal’s work went: seen there, already not there, could not look, or not yet (S11 「门确认不存在」 B-c)', async () => {
    const base = goalDetail();
    const [fetch, apply] = base.planRevision.plan.steps as [WorkerPlanStep, WorkerPlanStep];
    const absence = (key: string) => ({
      kind: 'observe_absent' as const,
      key,
      check: { gatekeeperId: GATE_ID, operation: 'svc.lookup', params: { name: key } },
    });
    const look = (stepKey: string | null, checkKey: string, extra: Record<string, unknown>) => ({
      stepKey,
      checkKey,
      take: 1,
      look: 1,
      status: 'pending' as const,
      attempts: 0,
      lastError: null,
      observationId: null,
      createdAt: '2026-10-29T00:00:00.000Z',
      settledAt: null,
      ...extra,
    });
    const detail = goalDetail({
      status: 'paused',
      planRevision: {
        ...base.planRevision,
        plan: {
          steps: [fetch, { ...apply, acceptance: [absence('step-gone')] }],
          acceptance: [absence('seen'), absence('never'), absence('later')],
        },
      },
      // No step has started: every look came before the goal's work.
      steps: base.steps.map((step) => ({ ...step, attemptCount: 0, attempts: [] })),
      acceptance: {
        ...base.acceptance,
        absenceBaselines: [
          look(null, 'seen', {
            status: 'seen_present',
            attempts: 1,
            observationId: 'obs-seen-0001',
            settledAt: '2026-10-29T00:01:00.000Z',
          }),
          look(null, 'never', {
            take: 2,
            look: 2,
            status: 'never_seen_present',
            attempts: 1,
            observationId: 'obs-never-0001',
            settledAt: '2026-10-29T00:02:00.000Z',
          }),
          look('apply', 'step-gone', {
            status: 'unavailable',
            attempts: 1,
            lastError: 'operation_refused',
            settledAt: '2026-10-29T00:03:00.000Z',
          }),
        ],
        baselinesRequired: true,
        checkBaselines: [],
      },
    });
    renderPage(scriptedHttp({ ...baseHandlers(detail), list_operations: () => ({ items: [] }) }));

    const acceptance = await screen.findByTestId('goal-acceptance');
    const lines = within(acceptance).getAllByTestId('goal-absence-baseline') as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    expect(lines.map((line) => line.getAttribute('data-baseline'))).toEqual([
      'seen_present',
      'never_seen_present',
      'none',
    ]);
    const [seen, never, later] = lines;
    // #786 UX P2-1: a condition, not a verdict on the check beside it.
    expect(seen.textContent).toContain(
      '开始前平台看到它在。之后门回答它不在，就说明是在目标运行期间删掉的。',
    );
    expect(seen.textContent).toContain('obs-seen');
    expect(never.textContent).toContain('开始前门就回答它不在（第 2 次看）');
    expect(never.textContent).toContain('修订计划、继续运行再看一次，或者取消');
    expect(later.textContent).toContain('第一步开始前平台会先看一次它在不在，还没看。');

    const step = (await screen.findAllByTestId('goal-step'))[1] as HTMLElement;
    const stepLine = within(step).getByTestId('goal-absence-baseline');
    expect(stepLine.getAttribute('data-baseline')).toBe('unavailable');
    expect(stepLine.textContent).toContain('开始前平台没能看它在不在：门拒绝了这次调用。');
    expect(stepLine.textContent).toContain('继续运行会再看一次');
  });

  it('a look whose answer did not show the thing says so (legacy 507); a reconcile absence call names the look it goes by (S11 「门确认不存在」 reconcile)', async () => {
    const base = goalDetail();
    const [fetch, apply] = base.planRevision.plan.steps as [WorkerPlanStep, WorkerPlanStep];
    const lookup = (name: string) => ({
      gatekeeperId: GATE_ID,
      operation: 'svc.lookup',
      params: { name },
    });
    const detail = goalDetail({
      status: 'paused',
      planRevision: {
        ...base.planRevision,
        plan: {
          steps: [
            fetch,
            {
              ...apply,
              acceptance: [{ kind: 'observe_absent', key: 'removed', check: lookup('web') }],
              reconcile: [
                {
                  action: {
                    gatekeeperId: GATE_ID,
                    operation: 'svc.remove',
                    params: { name: 'web' },
                  },
                  check: lookup('web'),
                },
                {
                  action: {
                    gatekeeperId: GATE_ID,
                    operation: 'svc.remove',
                    params: { name: 'db' },
                  },
                  check: lookup('db'),
                },
              ],
            },
          ],
          acceptance: [{ kind: 'observe_absent', key: 'gone', check: lookup('db') }],
        },
      },
      steps: base.steps.map((step) => ({ ...step, attemptCount: 0, attempts: [] })),
      acceptance: {
        ...base.acceptance,
        absenceBaselines: [
          {
            stepKey: null,
            checkKey: 'gone',
            take: 2,
            look: 2,
            status: 'unavailable',
            attempts: 1,
            lastError: 'presence_not_confirmed',
            observationId: null,
            createdAt: '2026-10-29T00:00:00.000Z',
            settledAt: '2026-10-29T00:01:00.000Z',
          },
        ],
        baselinesRequired: true,
        checkBaselines: [],
      },
    });
    renderPage(scriptedHttp({ ...baseHandlers(detail), list_operations: () => ({ items: [] }) }));

    const acceptance = await screen.findByTestId('goal-acceptance');
    const line = within(acceptance).getByTestId('goal-absence-baseline');
    expect(line.getAttribute('data-baseline')).toBe('unavailable');
    expect(line.textContent).toBe(
      // The look count beside the look, not stacked on the parenthesis (#799 UX P3-1).
      '开始前平台看了（第 2 次看），门也回答了，但回答里看不出它在（空结果，或者不符合 Operation 声明的结果映射）：参数可能没指向要删的东西。所以目标暂停，步骤没有开始。核对参数后修订计划，或者继续运行再看一次。',
    );

    const step = (await screen.findAllByTestId('goal-step'))[1] as HTMLElement;
    // Each declaration: what the platform asks on one line, what "not there" counts for on the
    // next — two elements, not one run of text (#799 UX P2-1, P3-2).
    const declarations = within(step).getAllByTestId('goal-reconcile-declaration');
    await waitFor(() =>
      expect(declarations[0]?.firstElementChild?.textContent).toBe(
        '对门「cert-gate」上的 svc.remove：在门「cert-gate」上以参数 {"name":"web"} 调用 svc.lookup，看要查的东西还在不在',
      ),
    );
    expect(declarations[0]?.className).toContain('stack-s');
    expect(declarations[0]?.lastElementChild?.getAttribute('data-testid')).toBe(
      'goal-reconcile-absence',
    );
    const notes = within(step).getAllByTestId('goal-reconcile-absence');
    expect(notes.map((note) => note.textContent)).toEqual([
      '门回答它不在，就算这个动作生效了。前提是动作之前平台看到过它在：用的是这一步的验收检查「removed」那次事先查看。',
      '门回答它不在，就算这个动作生效了。前提是动作之前平台看到过它在：用的是目标的验收检查「gone」那次事先查看。',
    ]);
  });

  it('a look made once the goal’s steps had started — a revision changed the check — says so, and that a thing not there may be an earlier step’s doing (#786 review #501)', async () => {
    const base = goalDetail();
    const absence = (key: string) => ({
      kind: 'observe_absent' as const,
      key,
      check: { gatekeeperId: GATE_ID, operation: 'svc.lookup', params: { name: key } },
    });
    // Step fetch's attempt started 2026-10-20T00:01; these looks came after it.
    const look = (
      checkKey: string,
      extra: Pick<GoalAbsenceBaselineWire, 'status'> & Partial<GoalAbsenceBaselineWire>,
    ): GoalAbsenceBaselineWire => ({
      stepKey: null,
      checkKey,
      take: 1,
      look: 1,
      attempts: 1,
      lastError: null,
      observationId: null,
      createdAt: '2026-10-29T00:00:00.000Z',
      settledAt: '2026-10-29T00:01:00.000Z',
      ...extra,
    });
    const detail = goalDetail({
      status: 'paused',
      planRevision: {
        ...base.planRevision,
        plan: {
          ...base.planRevision.plan,
          acceptance: [
            absence('seen'),
            absence('never'),
            absence('refused'),
            absence('pending'),
            absence('later'),
          ],
        },
      },
      acceptance: {
        ...base.acceptance,
        absenceBaselines: [
          // Its call changed: take 2, yet the first look with this call.
          look('seen', { take: 2, status: 'seen_present', observationId: 'obs-seen-0001' }),
          look('never', { status: 'never_seen_present', observationId: 'obs-never-0001' }),
          look('refused', { status: 'unavailable', lastError: 'operation_refused' }),
          look('pending', {
            status: 'pending',
            lastError: 'gate_unreachable',
            settledAt: null,
          }),
        ],
        baselinesRequired: true,
        checkBaselines: [],
      },
    });
    renderPage(scriptedHttp({ ...baseHandlers(detail), list_operations: () => ({ items: [] }) }));

    const acceptance = await screen.findByTestId('goal-acceptance');
    const [seen, never, refused, pending, later] = within(acceptance).getAllByTestId(
      'goal-absence-baseline',
    ) as [HTMLElement, HTMLElement, HTMLElement, HTMLElement, HTMLElement];
    expect(seen.textContent).toContain(
      '目标的步骤开始之后（计划改了这条检查）平台看到它在。之后门回答它不在，就说明是在这之后删掉的。',
    );
    expect(seen.textContent).not.toContain('次看');
    expect(never.getAttribute('data-baseline')).toBe('never_seen_present');
    expect(never.textContent).toContain('平台在目标的步骤开始之后才看（计划改了这条检查）');
    expect(never.textContent).toContain('可能是前面的步骤删掉了它，也可能参数没指向要删的东西');
    expect(never.textContent).toContain('可以用「结束目标…」按你的判断结束');
    expect(never.textContent).not.toContain('开始前');
    expect(refused.textContent).toContain('平台没能看它在不在：门拒绝了这次调用。');
    expect(refused.textContent).toContain('所以目标暂停，没有往下做');
    expect(refused.textContent).not.toContain('开始前');
    expect(pending.textContent).toContain('看到它在之后，目标才往下做。');
    // #786 UX P3: the gate's failure in words, not 「上次没成功（代码 …）」 inside 「上次没看成」.
    expect(pending.textContent).toContain('上次没看成：连不上门，稍后再试。');
    expect(later.getAttribute('data-baseline')).toBe('none');
    expect(later.textContent).toContain('目标往下做之前，平台会先看一次它在不在，还没看。');
  });

  describe('RS2: how the goal’s own checks stood before its work', () => {
    const fact = (key: string): AcceptanceCheck => ({
      kind: 'fact_predicate',
      key,
      fact: {
        source: { objectType: 'Host', identity: { name: 'web-1' } },
        linkType: 'runs',
        target: { objectType: 'Service', identity: { name: 'nginx' } },
      },
    });
    const observe = (key: string, intent?: 'hold'): AcceptanceCheck => ({
      kind: 'observe_predicate',
      key,
      check: {
        gatekeeperId: GATE_ID,
        operation: 'cert.list',
        expect: { path: 'expiring', op: 'eq', value: 0 },
      },
      ...(intent ? { intent } : {}),
    });
    const goal = (over: Partial<GoalDetailWire> = {}, acceptance = [observe('certs')]) =>
      goalDetail({
        planRevision: {
          ...goalDetail().planRevision,
          plan: { ...goalDetail().planRevision.plan, acceptance },
        },
        steps: [idleStep(), idleStep({ id: 'sr-apply', stepKey: 'apply' })],
        ...over,
      });
    const looked = (
      checkBaselines: GoalDetailWire['acceptance']['checkBaselines'],
      over: Partial<GoalDetailWire> = {},
      acceptance?: AcceptanceCheck[],
    ) =>
      goal(
        {
          status: 'paused',
          pauseReason: 'needs_decision',
          acceptance: { ...goalDetail().acceptance, checkBaselines },
          ...over,
        },
        acceptance,
      );
    const show = async (detail: GoalDetailWire) => {
      renderPage(scriptedHttp(baseHandlers(detail)));
      return within(await screen.findByTestId('goal-acceptance'));
    };

    it('each check says what it asks of that time and what the platform saw then: when, and what it rests on', async () => {
      const acceptance = await show(
        looked(
          [
            checkBaseline({ checkKey: 'done', holdMayBeDeclared: true }),
            checkBaseline({ checkKey: 'stays', intent: 'hold', status: 'unsatisfied', look: 2 }),
            checkBaseline({
              checkKey: 'runs',
              kind: 'fact_predicate',
              status: 'unsatisfied',
              verdict: 'as_expected',
              lastError: 'fact_not_observed',
              observationId: null,
            }),
            checkBaseline({
              checkKey: 'blind',
              status: 'unavailable',
              verdict: 'not_seen',
              lastError: 'invalid_params',
              observationId: null,
            }),
          ],
          {},
          [observe('done'), observe('stays', 'hold'), fact('runs'), observe('blind')],
        ),
      );
      const checks = acceptance.getAllByTestId('goal-plan-check');
      expect(
        checks.map((check) => within(check).getByTestId('goal-check-intent').textContent),
      ).toEqual(['期望变化', '要求保持', '期望变化', '期望变化']);
      const lines = checks.map((check) => within(check).getByTestId('goal-check-baseline'));
      expect(lines.map((line) => line.getAttribute('data-verdict'))).toEqual([
        'not_as_expected',
        'not_as_expected',
        'as_expected',
        'not_seen',
      ]);
      const [done, stays, runs, blind] = lines.map((line) => line.textContent);
      expect(done).toContain('开工前平台看过：已经成立。计划期望由这个目标带来这个变化');
      expect(done).toContain('所以目标一步都没有开始。');
      expect(done).toContain('obs-look');
      expect(stays).toContain('开工前平台看过（第 2 次看）：不成立。计划要求它一直保持。');
      expect(runs).toContain('还不成立（图谱里没有这条事实），和计划说的一样');
      expect(blind).toContain('开工前平台看过：没看成，门认为参数不对。所以目标一步都没有开始。');
      // The way out is said once, in the page's note, not under each check.
      const noted = screen.getByTestId('goal-state-note');
      expect(noted.textContent).toContain('请求人可以：');
      expect(within(noted).getAllByRole('listitem').at(0)?.textContent).toBe(
        '先让「stays」恢复成立，再按「继续」重新看一次',
      );
      const note = noted.textContent;
      expect(note).toContain('「done」已经成立');
      expect(note).toContain('「stays」不成立');
      expect(note).toContain('「blind」没看成');
      expect(note).not.toContain('「runs」');
    });

    it('a fact links to its provenance and says when it was last confirmed: the graph may lag', async () => {
      const acceptance = await show(
        looked(
          [
            checkBaseline({
              checkKey: 'runs',
              kind: 'fact_predicate',
              observationId: null,
              factId: 'fact-1',
              factConfirmedAt: '2026-10-01T00:00:00.000Z',
            }),
          ],
          {},
          [fact('runs')],
        ),
      );
      const line = acceptance.getByTestId('goal-check-baseline');
      expect(line.textContent).toContain('这条事实最后确认于');
      expect(
        (await within(line).findByTestId('goal-check-baseline-fact')).getAttribute('href'),
      ).toContain('fact-1');
    });

    it('a look taken once a step had started is not called before the work', async () => {
      const acceptance = await show(
        looked([checkBaseline({ afterStepsStarted: true })], { steps: [stepRun()] }),
      );
      const text = acceptance.getByTestId('goal-check-baseline').textContent;
      expect(text).toContain(
        '步骤开始之后平台才看，不是开工前的样子：已经成立，可能是前面的步骤造成的',
      );
      expect(text).toContain('所以目标没有往下做。');
      expect(text).not.toContain('开工前平台看过');
    });

    it('a proposal says what will be looked for; a goal under way that it has not looked at yet, or is looking', async () => {
      const proposed = await show(
        goal({ status: 'proposed', currentRevision: null, confirmedAt: null }),
      );
      expect(proposed.getByTestId('goal-check-baseline').textContent).toBe(
        '开工前应当还不成立，做完才成立。',
      );
      expect(proposed.getByTestId('goal-baselines-ahead').textContent).toContain(
        '目标就一步都不做，停下来等请求人决定',
      );
      cleanup();
      const running = await show(goal());
      expect(running.getByTestId('goal-check-baseline').textContent).toBe(
        '第一步开始前平台会先看一次它成不成立，还没看。',
      );
      expect(running.queryByTestId('goal-baselines-ahead')).toBeNull();
      cleanup();
      const looking = await show(
        looked(
          [
            checkBaseline({
              status: 'pending',
              verdict: 'pending',
              lastError: 'operation_refused',
              observationId: null,
              settledAt: null,
            }),
          ],
          { status: 'running', pauseReason: null },
        ),
      );
      expect(looking.getByTestId('goal-check-baseline').textContent).toMatch(
        /^平台正在先看它成不成立，看完步骤才开始。上次没看成：.+，稍后再试。$/,
      );
    });

    it('that checks which hold already stop the goal is said to who confirms, not beside looks already taken', async () => {
      const hinted = (over: Partial<GoalDetailWire>) =>
        looked([checkBaseline()], {
          planRevision: {
            ...goalDetail().planRevision,
            hints: [
              {
                code: 'acceptance_change_without_execution',
                message: 'm',
                checkKeys: ['certs'],
              },
            ],
          },
          ...over,
        });
      const paused = await show(hinted({}));
      expect(paused.queryByTestId('goal-plan-hint')).toBeNull();
      cleanup();
      const proposed = await show(
        hinted({
          status: 'proposed',
          pauseReason: null,
          confirmedAt: null,
          acceptance: goalDetail().acceptance,
        }),
      );
      expect(proposed.getByTestId('goal-plan-hint').textContent).toContain(
        '目标在第一步之前就停下',
      );
    });

    it('a look the goal’s stop cut short is taken again, unless the goal has ended', async () => {
      const cut = [checkBaseline({ status: 'superseded', verdict: 'pending' })];
      const text = async (over: Partial<GoalDetailWire>) =>
        (await show(looked(cut, over))).getByTestId('goal-check-baseline').textContent;
      expect(await text({ pauseReason: 'requested' })).toContain('继续之后会再看');
      cleanup();
      expect(await text({ status: 'cancelled', pauseReason: null })).not.toContain('再看');
    });

    it('a goal an earlier release confirmed says 未记录 once, and claims nothing of its checks', async () => {
      const acceptance = await show(
        goal({ acceptance: { ...goalDetail().acceptance, baselinesRequired: false } }, [
          observe('certs'),
          observe('stays', 'hold'),
        ]),
      );
      expect(acceptance.getByTestId('goal-baselines-unrecorded').textContent).toContain(
        '开工前的情况：未记录',
      );
      expect(acceptance.queryByTestId('goal-check-baseline')).toBeNull();
      expect(acceptance.queryByTestId('goal-check-intent')).toBeNull();
      expect(acceptance.getByTestId('goal-acceptance-not-started').textContent).toBe(
        '还没开始验收：所有步骤完成后，平台才做这些检查。',
      );
    });
  });

  it('a goal not yet confirmed says the platform will look first; an ended one without a look says nothing (S11 「门确认不存在」 B-c)', async () => {
    const base = goalDetail();
    const plan = {
      ...base.planRevision.plan,
      acceptance: [
        {
          kind: 'observe_absent' as const,
          key: 'gone',
          check: { gatekeeperId: GATE_ID, operation: 'svc.lookup' },
        },
      ],
    };
    const proposed = goalDetail({
      status: 'proposed',
      planRevision: { ...base.planRevision, plan },
    });
    const first = renderPage(
      scriptedHttp({ ...baseHandlers(proposed), list_operations: () => ({ items: [] }) }),
    );
    const line = await within(await screen.findByTestId('goal-acceptance')).findByTestId(
      'goal-absence-baseline',
    );
    expect(line.getAttribute('data-baseline')).toBe('none');
    expect(line.textContent).toContain('确认后、第一步开始前，平台会用同样的参数先看一次');
    first.unmount();

    const cancelled = goalDetail({
      status: 'cancelled',
      planRevision: { ...base.planRevision, plan },
    });
    renderPage(
      scriptedHttp({ ...baseHandlers(cancelled), list_operations: () => ({ items: [] }) }),
    );
    await screen.findByTestId('goal-acceptance');
    expect(screen.queryByTestId('goal-absence-baseline')).toBeNull();
  });

  it('a plan written out says nothing of a Procedure', async () => {
    renderPage(scriptedHttp(baseHandlers(goalDetail())));
    await screen.findAllByTestId('goal-revision');
    expect(screen.queryByTestId('goal-plan-source')).toBeNull();
    expect(screen.queryByTestId('goal-revision-from-procedure')).toBeNull();
  });

  it('an update of one of its tasks re-reads the goal; another task’s does not', async () => {
    const tasks = new Set<(event: TaskUpdatedPush) => void>();
    const pushes: PushSource = {
      ...SILENT_PUSH_SOURCE,
      onTaskUpdated: (handler) => {
        tasks.add(handler);
        return () => tasks.delete(handler);
      },
    };
    const http = scriptedHttp(baseHandlers(goalDetail()));
    renderPage(http, pushes);
    await screen.findAllByTestId('goal-step');
    const reads = () => http.calls.filter((call) => call.name === 'get_goal').length;
    expect(reads()).toBe(1);
    act(() => {
      for (const fn of tasks) fn({ id: 'task-elsewhere', status: 'completed' });
    });
    expect(reads()).toBe(1);
    act(() => {
      for (const fn of tasks) fn({ id: 'task-fetch-1', status: 'completed' });
    });
    await waitFor(() => expect(reads()).toBe(2));
  });
  it('GO19: a step without a Worker shows what it is and declares; its plan is not revised here', async () => {
    const base = goalDetail();
    const detail = goalDetail({
      status: 'paused',
      pauseReason: 'needs_decision',
      planRevision: {
        ...base.planRevision,
        plan: {
          steps: [
            {
              key: 'go',
              kind: 'approval',
              prompt: '三台都换吗？',
              approver: { kind: 'gate', gatekeeperId: GATE_ID },
              timeoutSeconds: 3600,
            },
            {
              key: 'act',
              kind: 'operation',
              operation: { gatekeeperId: GATE_ID, name: 'cert.replace' },
              params: { host: 'web-1', api_token: 'should-not-show' },
              bindings: [{ to: 'serial', from: 'fetch', path: 'serial' }],
              dependsOn: ['go'],
              reconcile: {
                check: { gatekeeperId: GATE_ID, operation: 'cert.get', params: { host: 'web-1' } },
              },
            },
          ],
        },
      },
      steps: [
        stepRun({
          id: 'sr-go',
          stepKey: 'go',
          kind: 'approval',
          status: 'succeeded',
          attemptCount: 0,
          attempts: [],
        }),
        stepRun({
          id: 'sr-act',
          stepKey: 'act',
          kind: 'operation',
          status: 'ready',
          attemptCount: 0,
          attempts: [],
        }),
        // One a revision took out of the plan: its kind is still on its StepRun.
        stepRun({
          id: 'sr-old',
          stepKey: 'old',
          kind: 'approval',
          status: 'skipped',
          supersededInRevision: 1,
          attemptCount: 0,
          attempts: [],
        }),
      ],
    });
    renderPage(
      scriptedHttp({ ...baseHandlers(detail), get_workspace: reader('p-alice', 'member') }),
    );

    const steps = await screen.findAllByTestId('goal-step');
    const kinds = steps.map((step) => within(step).getByTestId('goal-step-kind').textContent);
    expect(kinds).toEqual(['检查点', '操作步', '检查点']);
    expect(steps[0]?.querySelector('[data-ref-kind="workerDefinition"]')).toBeNull();
    expect(within(steps[0] as HTMLElement).getByTestId('goal-step-approval').textContent).toMatch(
      /^三台都换吗？由请求人以外、能审批门「.+」动作的人决定，最多等 1 小时。这是计划里的检查点，不批准任何动作。$/,
    );
    expect(steps[0]?.textContent).not.toContain('尝试');
    expect(steps[1]?.textContent).toContain('尝试 0/3');
    const act = within(steps[1] as HTMLElement).getByTestId('goal-step-operation');
    expect(act.textContent).toContain('执行 cert.replace；确认计划不等于批准这个动作');
    expect(act.textContent).toContain('来自步骤 fetch 输出的');
    expect(act.textContent).toContain('结果不明时平台这样核对：');
    expect(act.textContent).toContain('web-1');
    expect(act.textContent).not.toContain('should-not-show');
    const revise = await screen.findByTestId('goal-op-revise');
    expect((revise as HTMLButtonElement).disabled).toBe(true);
    expect(
      document.getElementById(revise.getAttribute('aria-describedby') ?? '')?.textContent,
    ).toBe('修订计划…：计划里有这个版本的平台不执行的操作步，编辑器装不下它：等平台升级后再修订。');
    expect(document.body.textContent).toContain(
      '步骤「act」是操作步，这个版本的平台不执行这种步骤',
    );
  });

  it('OC-0: a step waiting on a check only a later version makes waits for the upgrade, never “being verified”', async () => {
    const base = goalDetail();
    const compare = {
      kind: 'observe_compare' as const,
      key: 'as_reported',
      reading: { path: 'expiring' },
      observe: { gatekeeperId: GATE_ID, operation: 'cert.list', path: 'length(items)' },
      relation: 'equals' as const,
    };
    const up = {
      kind: 'observe_predicate' as const,
      key: 'up',
      check: {
        gatekeeperId: GATE_ID,
        operation: 'cert.list',
        expect: { path: 'total', op: 'gt' as const, value: 0 },
      },
    };
    const [fetch] = base.planRevision.plan.steps;
    const row = (check: typeof compare | typeof up, status: 'pending' | 'superseded') => ({
      checkKey: check.key,
      kind: check.kind,
      status,
      check: check.kind === 'observe_predicate' ? check.check : null,
      fact: null,
      prompt: null,
      review: null,
      attempts: 0,
      lastError: null,
      observationId: null,
      factId: null,
      decisionId: null,
      nextAttemptAt: null,
      settledAt: null,
      overridden: false,
    });
    const shown = async (
      acceptance: readonly (typeof compare | typeof up)[],
      status: 'pending' | 'superseded',
    ) => {
      const detail = goalDetail({
        status: 'paused',
        pauseReason: 'needs_decision',
        planRevision: {
          ...base.planRevision,
          plan: { steps: [{ ...fetch, acceptance } as PlanStep] },
        },
        steps: [stepRun({ status: 'waiting', waitingReason: 'acceptance' })],
        acceptance: {
          ...base.acceptance,
          steps: [
            {
              stepRunId: 'sr-fetch',
              stepKey: 'fetch',
              attempt: 1,
              state: 'verifying',
              rounds: [
                {
                  round: 1,
                  stepAttempt: 1,
                  planRevision: 1,
                  openedAt: '2026-10-20T01:00:00.000Z',
                  checks: acceptance.map((check) => row(check, status)),
                },
              ],
            },
          ],
        },
      });
      const view = renderPage(
        scriptedHttp({ ...baseHandlers(detail), get_workspace: reader('p-alice', 'member') }),
      );
      const text = (await screen.findByTestId('goal-step')).textContent ?? '';
      const revise = (await screen.findByTestId('goal-op-revise')) as HTMLButtonElement;
      const revisable = !revise.disabled;
      view.unmount();
      return { text, revisable };
    };

    for (const status of ['pending', 'superseded'] as const) {
      const { text, revisable } = await shown([compare], status);
      expect(text).toContain(
        '这一步的验收里有这个版本的平台不做的读数对照检查：等平台升级后再验收',
      );
      expect(text, status).not.toContain('验收中');
      expect(text).not.toContain('平台正在验收这一步');
      expect(revisable).toBe(false);
    }
    // One this version makes reads as before.
    const { text, revisable } = await shown([up], 'pending');
    expect(text).toContain('平台正在验收这一步');
    expect(text).toContain('验收中');
    expect(revisable).toBe(true);
  });

  describe('GO19a-2: a goal with a checkpoint', () => {
    /** Bo's goal-1 at its checkpoint 「go」, read by `readerId`. */
    function atCheckpoint(
      approval: Partial<StepApprovalWire> = {},
      over: Partial<GoalDetailWire> = {},
      status: 'waiting' | 'failed' | 'succeeded' = 'waiting',
    ): GoalDetailWire {
      const base = goalDetail();
      return goalDetail({
        status: 'running',
        planRevision: {
          ...base.planRevision,
          plan: {
            steps: [
              {
                key: 'go',
                kind: 'approval',
                prompt: '三台都换吗？',
                approver: { kind: 'gate', gatekeeperId: GATE_ID },
                timeoutSeconds: 3600,
              },
            ],
          },
        },
        steps: [
          stepRun({
            id: 'sr-go',
            stepKey: 'go',
            kind: 'approval',
            status,
            attemptCount: 1,
            attempts: [],
            failureCategory: status === 'failed' ? 'not_approved' : null,
            approval: stepApproval({ goalRunId: 'goal-1', ...approval }),
          }),
        ],
        ...over,
      });
    }

    function notices() {
      const created = new Set<Parameters<PushSource['onNotificationCreated']>[0]>();
      const pushes: PushSource = {
        ...SILENT_PUSH_SOURCE,
        onNotificationCreated: (handler) => {
          created.add(handler);
          return () => created.delete(handler);
        },
      };
      const tell = (type: string, id: string) =>
        act(() => {
          for (const fn of created)
            fn({ notification: { subject: { type, id } } } as Parameters<typeof fn>[0]);
        });
      return { pushes, tell };
    }

    it('whoever may decide answers above the overview; the page then says it is recorded', async () => {
      let now = atCheckpoint();
      const http = scriptedHttp({
        ...baseHandlers(now),
        get_goal: () => now,
        get_workspace: reader('p-owner', 'owner'),
        get_step_approval: () => stepApprovalCard({ goalRunId: 'goal-1' }),
        decide_step_approval: () => {
          const done = {
            status: 'approved',
            mayDecide: false,
            decidedBy: { id: 'p-owner', displayName: 'Ada' },
            settledAt: '2026-12-01T07:00:00Z',
          } as const;
          now = atCheckpoint(done, {}, 'succeeded');
          return { stepApproval: stepApproval(done), changed: true };
        },
      });
      renderPage(http);
      const card = await screen.findByTestId('goal-checkpoint');
      expect(card.textContent).toContain('检查点：等你决定');
      const step = screen.getByTestId('goal-step');
      expect(within(step).getByTestId('goal-step-checkpoint').textContent).toContain('等你决定');
      fireEvent.click(await within(card).findByTestId('checkpoint-approve'));
      const answer = await screen.findByTestId('checkpoint-approve-confirm');
      fireEvent.click(within(answer).getByRole('button', { name: '同意继续' }));
      await waitFor(() => expect(screen.queryByTestId('goal-checkpoint')).toBeNull());
      expect(document.body.textContent).toContain('你的回答已经记下：同意继续');
      expect(screen.getByTestId('goal-step-checkpoint-outcome').textContent).toContain(
        '你同意继续',
      );
      expect(http.calls.find((call) => call.name === 'decide_step_approval')?.params).toEqual({
        stepApprovalId: 'cp-1',
        decision: 'approve',
        cardDigest: 'sha256:one',
      });
    });

    it('one who may not decide reads who it waits for, and the page follows the notice of the answer', async () => {
      let now = atCheckpoint({ mayDecide: false });
      const { pushes, tell } = notices();
      const http = scriptedHttp({
        ...baseHandlers(now),
        get_goal: () => now,
        get_workspace: reader('p-alice', 'operator'),
      });
      renderPage(http, pushes);
      const waiting = await screen.findByTestId('goal-step-checkpoint');
      expect(waiting.textContent).toContain('在等');
      expect(waiting.textContent).toContain('cert-gate');
      expect(screen.queryByTestId('goal-checkpoint')).toBeNull();
      expect(screen.queryByTestId('checkpoint-ask-again')).toBeNull();

      now = atCheckpoint(
        {
          status: 'rejected',
          mayDecide: false,
          decidedBy: { id: 'p-owner', displayName: 'Ada' },
          settledAt: '2026-12-01T07:00:00Z',
          rejectReason: '第三台还在用',
        },
        { status: 'paused', pauseReason: 'needs_decision' },
        'failed',
      );
      tell('goal_run', 'goal-elsewhere');
      expect(http.calls.filter((call) => call.name === 'get_goal')).toHaveLength(1);
      tell('step_approval', 'cp-1');
      const outcome = await screen.findByTestId('goal-step-checkpoint-outcome');
      expect(outcome.textContent).toContain('Ada 不同意继续');
      expect(outcome.textContent).toContain('第三台还在用');
    });

    it('legacy 1234: the top of the page says that it waits, on the reader or on whom and until when', async () => {
      const held = atCheckpoint({ mayDecide: false });
      const view = renderPage(
        scriptedHttp({
          ...baseHandlers(held),
          get_workspace: reader('p-alice', 'member'),
          get_step_approval: () => stepApprovalCard({ goalRunId: 'goal-1', mayDecide: false }),
        }),
      );
      const waits = await screen.findByTestId('goal-checkpoint-waits');
      expect(waits.textContent).toMatch(
        /^检查点「go」在等.*能审批门「cert-gate」动作的人决定，最晚 /,
      );
      expect(waits.getAttribute('data-tone')).toBe('info');
      expect(waits.textContent).not.toContain('现在没有这样的人');
      expect(screen.queryByTestId('goal-status-waits')).toBeNull();
      view.unmount();

      renderPage(
        scriptedHttp({
          ...baseHandlers(atCheckpoint()),
          get_workspace: reader('p-owner', 'owner'),
          get_step_approval: () => stepApprovalCard({ goalRunId: 'goal-1' }),
        }),
      );
      expect((await screen.findByTestId('goal-status-waits')).textContent).toBe('等你决定');
      expect(screen.queryByTestId('goal-checkpoint-waits')).toBeNull();
    });

    it('legacy 1234: when nobody may decide it any more the page says so, once it reads that again', async () => {
      let deciders = 1;
      const { pushes, tell } = notices();
      const held = atCheckpoint({
        mayDecide: false,
        requester: { id: 'p-alice', displayName: 'alice' },
      });
      renderPage(
        scriptedHttp({
          ...baseHandlers(held),
          get_goal: () => ({ ...held }),
          get_workspace: reader('p-alice', 'member'),
          get_step_approval: () =>
            stepApprovalCard({
              goalRunId: 'goal-1',
              mayDecide: false,
              deciderCount: deciders,
            }),
        }),
        pushes,
      );
      const tone = () => screen.getByTestId('goal-checkpoint-waits').getAttribute('data-tone');
      await screen.findByTestId('goal-checkpoint-waits');
      expect(tone()).toBe('info');
      deciders = 0;
      tell('goal_run', 'goal-1');
      await waitFor(() => expect(tone()).toBe('warn'));
      expect(screen.getByTestId('goal-checkpoint-waits').textContent).toContain(
        '现在没有这样的人，到期后目标会停下来。工作区所有者可以给一位成员这个权限，或者先暂停目标',
      );
    });

    it('legacy 1234: how many may decide could not be read: whom it waits for still stands', async () => {
      renderPage(
        scriptedHttp({
          ...baseHandlers(atCheckpoint({ mayDecide: false })),
          get_workspace: reader('p-alice', 'member'),
          get_step_approval: () => {
            throw new HttpError('capability_error', 'gone', 'not_found');
          },
        }),
      );
      const waits = await screen.findByTestId('goal-checkpoint-waits');
      expect(waits.getAttribute('data-tone')).toBe('info');
      expect(waits.textContent).toContain('cert-gate');
    });

    it('legacy 1234: an auditor is told whom it waits for without asking for the card; one answered since is not one nobody may decide; a paused goal says neither', async () => {
      const held = atCheckpoint({ mayDecide: false });
      const http = scriptedHttp({
        ...baseHandlers(held),
        get_workspace: reader('p-auditor', 'auditor'),
      });
      const view = renderPage(http);
      await screen.findByTestId('goal-checkpoint-waits');
      expect(http.calls.some((call) => call.name === 'get_step_approval')).toBe(false);
      view.unmount();

      const settled = vi.fn(() =>
        stepApprovalCard({ goalRunId: 'goal-1', status: 'approved', deciderCount: null }),
      );
      const other = renderPage(
        scriptedHttp({
          ...baseHandlers(held),
          get_workspace: reader('p-alice', 'member'),
          get_step_approval: settled,
        }),
      );
      await waitFor(() => expect(settled).toHaveBeenCalled());
      await act(async () => {});
      expect(screen.getByTestId('goal-checkpoint-waits').getAttribute('data-tone')).toBe('info');
      other.unmount();

      renderPage(
        scriptedHttp({
          ...baseHandlers(
            atCheckpoint({ mayDecide: false }, { status: 'paused', pauseReason: 'requested' }),
          ),
          get_workspace: reader('p-alice', 'member'),
        }),
      );
      await screen.findByTestId('goal-status');
      expect(screen.queryByTestId('goal-checkpoint-waits')).toBeNull();
    });

    it('its requester asks a checkpoint that did not pass again; nobody else is offered it', async () => {
      const refused = atCheckpoint(
        {
          status: 'rejected',
          mayDecide: false,
          decidedBy: { id: 'p-owner', displayName: 'Ada' },
          settledAt: '2026-12-01T07:00:00Z',
          rejectReason: '第三台还在用',
        },
        { status: 'paused', pauseReason: 'needs_decision' },
        'failed',
      );
      const http = scriptedHttp({
        ...baseHandlers(refused),
        get_workspace: reader(refused.onBehalfOf ?? '', 'operator'),
        resume_goal: () => ({ goalRun: refused, changed: true }),
      });
      const view = renderPage(http);
      fireEvent.click(await screen.findByTestId('checkpoint-ask-again'));
      const confirm = await screen.findByTestId('checkpoint-ask-again-confirm');
      fireEvent.click(within(confirm).getByRole('button', { name: '再问一次' }));
      await waitFor(() =>
        expect(http.calls.find((call) => call.name === 'resume_goal')?.params).toEqual({
          goalRunId: 'goal-1',
          retrySteps: ['go'],
        }),
      );
      view.unmount();

      renderPage(
        scriptedHttp({ ...baseHandlers(refused), get_workspace: reader('p-owner', 'owner') }),
      );
      await screen.findByTestId('goal-step-checkpoint-outcome');
      expect(screen.queryByTestId('checkpoint-ask-again')).toBeNull();
    });

    it('OC-0: asking again does not send its requester to a plan editor this version cannot open', async () => {
      const refused = atCheckpoint(
        { status: 'rejected', mayDecide: false, settledAt: '2026-12-01T07:00:00Z' },
        { status: 'paused', pauseReason: 'needs_decision' },
        'failed',
      );
      const { plan } = refused.planRevision;
      const operation: PlanStep = {
        key: 'act',
        kind: 'operation',
        operation: { gatekeeperId: GATE_ID, name: 'cert.replace' },
        dependsOn: ['go'],
      };
      const withLater = {
        ...refused,
        planRevision: {
          ...refused.planRevision,
          plan: { ...plan, steps: [...plan.steps, operation] },
        },
      };
      for (const [goal, offered] of [
        [refused, true],
        [withLater, false],
      ] satisfies [GoalDetailWire, boolean][]) {
        const view = renderPage(
          scriptedHttp({
            ...baseHandlers(goal),
            get_workspace: reader(goal.onBehalfOf ?? '', 'operator'),
          }),
        );
        fireEvent.click(await screen.findByTestId('checkpoint-ask-again'));
        const { textContent } = await screen.findByTestId('checkpoint-ask-again-confirm');
        expect(textContent?.includes('用「修订计划…」')).toBe(offered);
        view.unmount();
      }
    });

    it('legacy 1241: asking again says when the goal has less time left than the checkpoint may wait', async () => {
      const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
      const ask = async (confirmedAt: string) => {
        const refused = atCheckpoint(
          { status: 'expired', mayDecide: false, settledAt: '2026-12-01T07:00:00Z' },
          { status: 'paused', pauseReason: 'needs_decision', confirmedAt },
          'failed',
        );
        const goal = { ...refused, budget: { ...refused.budget, maxWallClockSeconds: 86_400 } };
        const view = renderPage(
          scriptedHttp({
            ...baseHandlers(goal),
            get_workspace: reader(goal.onBehalfOf ?? '', 'operator'),
          }),
        );
        fireEvent.click(await screen.findByTestId('checkpoint-ask-again'));
        const text = (await screen.findByTestId('checkpoint-ask-again-confirm')).textContent;
        view.unmount();
        return text;
      };
      // The fixture's checkpoint waits an hour at most.
      expect(await ask(hoursAgo(23.5))).toMatch(/目标的用时只剩 (29|30) 分钟/);
      expect(await ask(hoursAgo(25))).toContain('目标的用时已经用完');
      expect(await ask(hoursAgo(20))).not.toContain('目标的用时');
    });
  });

  it('a step’s output contract, the inputs it takes from earlier steps, its output, and its automatic rework read as sentences', async () => {
    const base = goalDetail();
    const plan = base.planRevision.plan;
    const detail = goalDetail({
      planRevision: {
        ...base.planRevision,
        plan: {
          ...plan,
          steps: [
            {
              ...(plan.steps[0] as WorkerPlanStep),
              outputSchema: {
                type: 'object',
                properties: {
                  hosts: {
                    type: 'array',
                    items: { type: 'string' },
                    description: '要换证书的主机',
                  },
                  mode: { enum: ['fast', 'safe'] },
                },
                required: ['hosts'],
              },
            },
            {
              ...(plan.steps[1] as WorkerPlanStep),
              input: { mode: 'safe' },
              bindings: [{ to: 'target.host', from: 'fetch', path: 'hosts[0]' }],
            },
          ],
        },
      },
      steps: [
        stepRun({
          status: 'succeeded',
          attemptCount: 2,
          output: { hosts: ['web-1'], api_token: 'should-not-show' },
          attempts: [
            {
              attempt: 1,
              taskId: 'task-fetch-1',
              status: 'failed',
              createdAt: '2026-10-20T00:01:00.000Z',
              failureReason: 'no_result',
              rework: false,
              outputProblems: [
                { path: 'output.hosts', message: 'required, missing' },
                { path: 'output.mode', message: 'must be one of ["fast","safe"]' },
              ],
              outputProblemCount: 3,
            },
            {
              attempt: 2,
              taskId: 'task-fetch-2',
              status: 'completed',
              createdAt: '2026-10-20T00:03:00.000Z',
              failureReason: null,
              rework: true,
              outputProblems: null,
              outputProblemCount: 0,
            },
          ],
        }),
        stepRun({
          id: 'sr-apply',
          stepKey: 'apply',
          status: 'pending',
          attemptCount: 0,
          attempts: [],
        }),
      ],
    });
    const http = scriptedHttp(baseHandlers(detail));
    renderPage(http);

    const steps = await screen.findAllByTestId('goal-step');
    const fetch = steps[0] as HTMLElement;
    const apply = steps[1] as HTMLElement;
    expect(within(apply).getByTestId('goal-step-binding').textContent).toBe(
      '输入 target.host 来自步骤 fetch 输出的 hosts[0]',
    );
    expect(within(fetch).queryByTestId('goal-step-bindings')).toBeNull();

    const fields = within(within(fetch).getByTestId('goal-step-output-contract')).getAllByTestId(
      'output-contract-field',
    );
    expect(fields.map((field) => field.textContent)).toEqual([
      'hosts列表（每项：文本）必填— 要换证书的主机',
      'mode取值之一："fast"、"safe"',
    ]);
    expect(within(apply).queryByTestId('goal-step-output-contract')).toBeNull();

    const output = within(fetch).getByTestId('goal-step-output');
    expect(output.textContent).toContain('web-1');
    expect(output.textContent).not.toContain('should-not-show');
    expect(within(output).getByTestId('goal-step-output-redacted')).toBeTruthy();

    const attempts = within(fetch).getAllByTestId('goal-step-attempt');
    expect(
      within(attempts[0] as HTMLElement).getByTestId('goal-step-attempt-failure').textContent,
    ).toBe('没有交回结果');
    expect(within(attempts[0] as HTMLElement).queryByTestId('goal-step-attempt-rework')).toBeNull();
    expect(attempts[0]?.textContent).toMatch(/最后一次被拒的报告有 3 处不符合输出约定/);
    const problems = within(attempts[0] as HTMLElement).getByTestId('goal-step-attempt-problems');
    expect(problems.textContent).toContain('output.hosts：必填，但没有');
    expect(problems.textContent).toContain('还有 1 处');
    expect(
      within(attempts[1] as HTMLElement).getByTestId('goal-step-attempt-rework').textContent,
    ).toBe('自动返工');
    // Why, in words anyone reads — not only a tooltip.
    expect(
      within(attempts[1] as HTMLElement).getByTestId('goal-step-attempt-rework-note').textContent,
    ).toMatch(/平台自动重做了这一次/);
    expect(
      within(attempts[1] as HTMLElement).queryByTestId('goal-step-attempt-problems'),
    ).toBeNull();
  });

  it('S11 GO14: a step that reads earlier steps’ files says which, and which attempt’s files its Worker gets', async () => {
    const base = goalDetail();
    const plan = base.planRevision.plan;
    const detail = goalDetail({
      planRevision: {
        ...base.planRevision,
        plan: {
          ...plan,
          steps: [
            plan.steps[0] as WorkerPlanStep,
            { ...(plan.steps[1] as WorkerPlanStep), filesFrom: ['fetch'] },
          ],
        },
      },
      steps: [
        stepRun({
          status: 'succeeded',
          attemptCount: 2,
          attempts: [
            {
              attempt: 1,
              taskId: 'task-fetch-1',
              status: 'failed',
              createdAt: '2026-10-20T00:01:00.000Z',
              failureReason: 'no_result',
              rework: false,
              outputProblems: null,
              outputProblemCount: 0,
            },
            {
              attempt: 2,
              taskId: 'task-fetch-2',
              status: 'completed',
              createdAt: '2026-10-20T00:03:00.000Z',
              failureReason: null,
              rework: false,
              outputProblems: null,
              outputProblemCount: 0,
            },
          ],
        }),
        stepRun({
          id: 'sr-apply',
          stepKey: 'apply',
          status: 'pending',
          attemptCount: 0,
          attempts: [],
        }),
      ],
    });
    const http = scriptedHttp(baseHandlers(detail));
    renderPage(http);

    const steps = await screen.findAllByTestId('goal-step');
    const fetch = steps[0] as HTMLElement;
    const apply = steps[1] as HTMLElement;
    expect(within(fetch).queryByTestId('goal-step-files-from')).toBeNull();
    const files = within(apply).getByTestId('goal-step-files-from');
    expect(files.textContent).toContain('读取步骤 fetch 留下的文件（只读）');
    const source = within(files).getByTestId('goal-step-files-source');
    expect(source.getAttribute('data-source-step')).toBe('fetch');
    // The accepted attempt — the second, not the failed first — and its Task.
    expect(source.textContent).toContain('第 2 次尝试');
    expect(source.querySelector('[data-ref-kind="task"]')?.getAttribute('data-ref-id')).toBe(
      'task-fetch-2',
    );
  });

  it('S11 GO14: before the step it reads from has succeeded, says its files come then; a skipped one left none', async () => {
    const base = goalDetail();
    const plan = base.planRevision.plan;
    const withFiles = (status: 'running' | 'skipped') =>
      goalDetail({
        planRevision: {
          ...base.planRevision,
          plan: {
            ...plan,
            steps: [
              plan.steps[0] as WorkerPlanStep,
              { ...(plan.steps[1] as WorkerPlanStep), filesFrom: ['fetch'] },
            ],
          },
        },
        steps: [
          stepRun({ status, attemptCount: status === 'running' ? 1 : 0, attempts: [] }),
          stepRun({ id: 'sr-apply', stepKey: 'apply', status: 'pending', attemptCount: 0 }),
        ],
      });
    for (const [status, says] of [
      ['running', '这一步成功后才有文件'],
      ['skipped', '这一步被跳过了，没有留下文件'],
    ] as const) {
      const http = scriptedHttp(baseHandlers(withFiles(status)));
      const { unmount } = renderPage(http);
      const steps = await screen.findAllByTestId('goal-step');
      const source = within(steps[1] as HTMLElement).getByTestId('goal-step-files-source');
      expect(source.textContent).toContain(says);
      expect(source.querySelector('[data-ref-kind="task"]')).toBeNull();
      unmount();
    }
  });

  const used = {
    calls: 2,
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.25,
    unknownCostCalls: 0,
  };

  it('the owner reads what the goal cost beside its budget; the requester has no such card (RS4-3)', async () => {
    const goal = goalDetail({ confirmedAt: '2026-12-01T06:00:00Z' });
    for (const [id, role, cards] of [
      ['p-owner', 'owner', 1],
      ['p-alice', 'member', 0],
    ] as const) {
      const http = scriptedHttp({
        ...baseHandlers(goal),
        get_workspace: reader(id, role),
        get_goal_cost: () => ({
          goalRunId: goal.id,
          totals: used,
          models: [{ provider: 'example', model: 'model-a', ...used }],
        }),
      });
      renderPage(http);
      const budget = await screen.findByTestId('goal-budget');
      if (cards === 1) await screen.findByTestId('goal-cost-total');
      expect(screen.queryAllByTestId('goal-cost')).toHaveLength(cards);
      if (cards === 1) expect(budget.nextElementSibling).toBe(screen.getByTestId('goal-cost'));
      cleanup();
    }
  });

  it('刷新 reads the cost again too, also after it could not be read', async () => {
    const goal = goalDetail({ confirmedAt: '2027-01-01T00:00:00.000Z' });
    let works = false;
    const http = scriptedHttp({
      ...baseHandlers(goal),
      get_workspace: reader('p-alice', 'owner'),
      get_goal_cost: () => {
        if (!works) throw new Error('down');
        return { goalRunId: goal.id, totals: used, models: [] };
      },
    });
    renderPage(http);
    await screen.findByTestId('goal-cost-error');
    works = true;
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await screen.findByTestId('goal-cost-total');
  });
});
