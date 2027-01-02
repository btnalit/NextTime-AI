// @vitest-environment jsdom
import type {
  AcceptanceCheck,
  ApprovalPlanStep,
  GoalDetailWire,
  OperationPlanStep,
  PlanRevisionWire,
  PlanningRoundWire,
  StepRunWire,
  WorkerPlanStep,
} from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import { type CapabilityCaller, SILENT_PUSH_SOURCE } from '../../lib/clients.js';
import { GoalDetailPage } from './GoalDetailPage.js';
import { GATE_ID, goalDetail, stepRun } from './goal-fixtures.test-helpers.js';

afterEach(cleanup);

const OTHER_WORKER = '33333333-3333-4333-8333-333333333333';

function workspace(id: string, role: 'owner' | 'member') {
  return {
    id: 'ws-1',
    name: 'Acme',
    createdAt: '2026-01-01T00:00:00Z',
    principalCount: 2,
    gatekeeperCount: 1,
    caller: { id, role, displayName: id, kind: 'human' },
  };
}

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

function round(overrides: Partial<PlanningRoundWire> = {}): PlanningRoundWire {
  return {
    id: 'round-1',
    status: 'proposed',
    kind: 'proposal',
    basedOnRevision: 1,
    point: 'step_failure',
    stepRunId: 'sr-fetch',
    stepKey: 'fetch',
    stepAttempt: 2,
    failureCategory: 'transient',
    acceptanceRound: null,
    taskId: 'task-plan-1',
    revision: 2,
    outcomeReason: null,
    detail: null,
    createdAt: '2026-10-20T00:05:00.000Z',
    settledAt: '2026-10-20T00:06:00.000Z',
    revisionClass: 'minor',
    classReasons: [],
    ...overrides,
  };
}

/** A paused run whose planner proposed revision 2: `fetch` replaced by `fetch-other`. */
function proposedDetail(overrides: Partial<GoalDetailWire> = {}): GoalDetailWire {
  const base = goalDetail({
    status: 'paused',
    pauseReason: 'needs_decision',
    planner: 'propose',
    planningRounds: [round()],
  });
  return {
    ...base,
    revisions: [
      ...base.revisions,
      {
        id: 'rev-2',
        goalRunId: base.id,
        revision: 2,
        status: 'proposed',
        basedOnRevision: 1,
        proposedBy: 'p-planner',
        proposer: 'planner',
        acceptedBy: null,
        reason: 'The first Worker lost its run twice; another Worker renews the same way.',
        decidedBy: null,
        decidedAt: null,
        createdAt: '2026-10-20T00:06:00.000Z',
        removals: {},
        fromProcedure: null,
        citedPrecedents: [],
      },
    ],
    ...overrides,
  };
}

function proposedPlan(detail: GoalDetailWire): PlanRevisionWire {
  const plan = detail.planRevision.plan;
  return {
    ...detail.planRevision,
    id: 'rev-2',
    revision: 2,
    status: 'proposed',
    basedOnRevision: 1,
    proposedBy: 'p-planner',
    proposer: 'planner',
    acceptedBy: null,
    decidedBy: null,
    decidedAt: null,
    plan: {
      ...plan,
      steps: [
        {
          key: 'fetch-other',
          worker: { definitionId: OTHER_WORKER, version: 1 },
          input: { hosts: 3 },
        },
        ...plan.steps.filter((step) => step.key !== 'fetch'),
      ],
    },
    hints: [],
  };
}

function handlers(
  detail: GoalDetailWire,
  as: ReturnType<typeof workspace>,
  extra: Record<string, (params: unknown) => unknown> = {},
) {
  return {
    get_goal: () => detail,
    get_goal_revision: () => proposedPlan(detail),
    list_goal_unresolved_actions: () => ({ items: [] }),
    list_gatekeepers: () => ({ items: [{ id: GATE_ID, name: 'cert-gate' }] }),
    resolve_refs: () => ({ items: [] }),
    get_workspace: () => as,
    ...extra,
  };
}

function renderPage(http: CapabilityCaller) {
  return render(
    <PermissionsProvider>
      <GoalDetailPage http={http} pushes={SILENT_PUSH_SOURCE} goalRunId="goal-1" />
    </PermissionsProvider>,
  );
}

const confirmed = () => ({
  goalRunId: 'goal-1',
  status: 'running',
  changed: true,
  createdStepRunIds: [],
});

const decided = (resumed: boolean) => ({
  goalRunId: 'goal-1',
  status: resumed ? 'running' : 'paused',
  changed: true,
  revision: 2,
  planRevisionId: 'rev-2',
  supersededStepRunIds: ['sr-fetch'],
  createdStepRunIds: ['sr-fetch-other'],
  withdrawnActionRequestIds: [],
  releasedActionRequestIds: [],
  hints: [],
  decision: 'accept',
  resumed,
});

describe('goal planner on the goal page (S11 GO9a)', () => {
  it('design review P2-1: while the proposal waits for the requester, 接受并继续 is the one primary', async () => {
    const http = scriptedHttp(handlers(proposedDetail(), workspace('p-alice', 'member')));
    renderPage(http);
    const accept = await screen.findByTestId('goal-planner-acceptResume');
    expect(accept.className).toContain('bg-primary');
    const resume = await screen.findByTestId('goal-op-resume');
    expect(resume.className).not.toContain('bg-primary');
    const primaries = screen
      .getAllByRole('button')
      .filter((button) => button.className.includes('bg-primary'));
    expect(primaries).toEqual([accept]);
  });

  it('the requester reads what the proposal changes and accepts it with a resume', async () => {
    const http = scriptedHttp(
      handlers(proposedDetail(), workspace('p-alice', 'member'), {
        decide_plan_revision: () => decided(true),
      }),
    );
    renderPage(http);
    const proposal = await screen.findByTestId('goal-planner-proposal');
    expect(proposal.getAttribute('data-revision')).toBe('2');
    expect(within(proposal).getByTestId('goal-planner-reason').textContent).toContain(
      'another Worker renews',
    );
    const changes = await within(proposal).findByTestId('goal-planner-changes');
    expect(changes.querySelector('[data-diff="added"]')?.textContent).toContain('fetch-other');
    expect(changes.querySelector('[data-diff="removed"]')?.textContent).toContain('fetch');
    expect(http.calls.find((call) => call.name === 'get_goal_revision')?.params).toEqual({
      goalRunId: 'goal-1',
      revision: 2,
    });

    fireEvent.click(within(proposal).getByTestId('goal-planner-acceptResume'));
    const confirm = await screen.findByTestId('goal-planner-acceptResume-confirm');
    const impact = within(confirm).getByTestId('confirm-impact').textContent ?? '';
    expect(impact).toMatch(/新增步骤：fetch-other/);
    expect(impact).toMatch(/去掉步骤：fetch/);
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.find((call) => call.name === 'decide_plan_revision')?.params).toEqual({
        goalRunId: 'goal-1',
        revision: 2,
        decision: 'accept',
        resume: true,
      }),
    );
    expect((await screen.findByTestId('goal-op-done')).textContent).toBe(
      '计划已改为第 2 版，目标继续执行。',
    );
  });

  it('GO19b: accepting says first what the actions of the proposal come to, and hints keep their tone', async () => {
    const detail = proposedDetail();
    const action = (key: string, name: string) => ({
      key,
      kind: 'operation' as const,
      operation: { gatekeeperId: GATE_ID, name },
      params: { host: 'web-1' },
      dependsOn: ['fetch-other'],
    });
    const base = proposedPlan(detail);
    const proposal: PlanRevisionWire = {
      ...base,
      plan: {
        ...base.plan,
        steps: [...base.plan.steps, action('reload', 'web.reload'), action('purge', 'web.purge')],
      },
      checkedStepKeys: ['fetch-other', 'reload', 'purge'],
      hints: [
        {
          code: 'step_action_unasked',
          message: 'm',
          stepKey: 'reload',
          operationName: 'web.reload',
          gatekeeperIds: [GATE_ID],
        },
        {
          code: 'step_action_needs_approval',
          message: 'm',
          stepKey: 'purge',
          operationName: 'web.purge',
          gatekeeperIds: [GATE_ID],
        },
      ],
    };
    const http = scriptedHttp(
      handlers(detail, workspace('p-alice', 'member'), { get_goal_revision: () => proposal }),
    );
    renderPage(http);
    const section = await screen.findByTestId('goal-planner-proposal');
    await within(section).findByTestId('goal-planner-changes');
    expect(
      within(section)
        .getAllByTestId('goal-planner-hint')
        .map((notice) => notice.getAttribute('data-tone')),
    ).toEqual(['warn', 'info']);

    for (const decision of ['acceptResume', 'accept']) {
      fireEvent.click(within(section).getByTestId(`goal-planner-${decision}`));
      const confirm = await screen.findByTestId(`goal-planner-${decision}-confirm`);
      const lines = [...within(confirm).getByTestId('confirm-impact').children];
      expect(lines[1]?.textContent).toBe(
        '这一版还要执行 2 个动作：1 个直接执行，不再问人；1 个执行前还要审批',
      );
      expect(lines[1]?.getAttribute('data-tone')).toBe('warn');
      expect(lines[2]?.textContent).toContain('web.reload');
      expect(lines[2]?.getAttribute('data-tone')).toBe('warn');
      expect(lines[3]?.textContent).toContain('新增步骤');
      fireEvent.click(within(confirm).getByTestId('confirm-cancel'));
    }
  });

  it('rejecting sends no resume and says what the requester can do next', async () => {
    const http = scriptedHttp(
      handlers(proposedDetail(), workspace('p-alice', 'member'), {
        decide_plan_revision: () => ({ ...decided(false), decision: 'reject', revision: 2 }),
      }),
    );
    renderPage(http);
    fireEvent.click(await screen.findByTestId('goal-planner-reject'));
    const confirm = await screen.findByTestId('goal-planner-reject-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.find((call) => call.name === 'decide_plan_revision')?.params).toEqual({
        goalRunId: 'goal-1',
        revision: 2,
        decision: 'reject',
      }),
    );
    expect((await screen.findByTestId('goal-op-done')).textContent).toContain(
      '已拒绝规划器的第 2 版修订',
    );
  });

  it('while an owner holds the run, accept-and-resume waits with the reason; accepting alone is offered', async () => {
    const http = scriptedHttp(
      handlers(
        proposedDetail({ pausedBy: 'p-owner', pausedByAuthority: 'owner' }),
        workspace('p-alice', 'member'),
      ),
    );
    renderPage(http);
    const resume = (await screen.findByTestId('goal-planner-acceptResume')) as HTMLButtonElement;
    expect(resume.disabled).toBe(true);
    expect(
      document.getElementById(resume.getAttribute('aria-describedby') ?? '')?.textContent,
    ).toContain('工作区所有者锁定了这个目标');
    expect((screen.getByTestId('goal-planner-accept') as HTMLButtonElement).disabled).toBe(false);
  });

  it('anyone but the requester reads who decides, with no buttons', async () => {
    const http = scriptedHttp(handlers(proposedDetail(), workspace('p-owner', 'owner')));
    renderPage(http);
    const proposal = await screen.findByTestId('goal-planner-proposal');
    expect(within(proposal).getByTestId('goal-planner-decider').textContent).toContain(
      '由目标的请求人决定',
    );
    expect(within(proposal).queryByTestId('goal-planner-accept')).toBeNull();
  });

  it('a running round says what the planner is doing; settled rounds say why they ended', async () => {
    const detail = goalDetail({
      status: 'paused',
      pauseReason: 'needs_decision',
      planner: 'propose',
      planningRounds: [
        round({
          id: 'round-0',
          status: 'no_revision',
          stepAttempt: 1,
          revision: null,
          detail: 'The DNS record has to be fixed by a person.',
        }),
        round({
          id: 'round-x',
          status: 'failed',
          stepAttempt: 2,
          revision: null,
          taskId: null,
          outcomeReason: 'token_budget_exhausted',
        }),
        round({
          id: 'round-2',
          status: 'running',
          stepAttempt: 3,
          revision: null,
          settledAt: null,
        }),
      ],
    });
    const http = scriptedHttp(
      handlers(detail, workspace('p-alice', 'member'), {
        // The planner's Task resolves to its Worker's English name (legacy 668).
        resolve_refs: () => ({
          items: [{ id: 'task-plan-1', kind: 'task', name: 'Goal planner' }],
        }),
      }),
    );
    renderPage(http);
    const running = await screen.findByTestId('goal-planner-running');
    expect(running.textContent).toContain('步骤 fetch 第 3 次尝试');
    // Legacy 668: the planning Task reads as what it is, in the page's language.
    expect(screen.getByTestId('goal-planner-running-task').textContent).toContain('目标规划器');
    expect(screen.getByTestId('goal-planner-running-task').textContent).not.toContain(
      'Goal planner',
    );
    expect(screen.getAllByTestId('goal-planner-round-task')[0]?.textContent).toContain(
      '目标规划器',
    );
    expect(screen.queryByTestId('goal-planner-proposal')).toBeNull();
    const items = screen.getAllByTestId('goal-planner-round');
    expect(items.map((item) => item.getAttribute('data-status'))).toEqual([
      'running',
      'failed',
      'no_revision',
    ]);
    expect(items[1]?.textContent).toContain('目标剩下的 token 不够规划器跑一轮');
    expect(items[2]?.textContent).toContain('The DNS record has to be fixed by a person.');
  });

  it('a goal confirmed without the planner shows no planner card; the confirm card offers three choices, proposals by default', async () => {
    const http = scriptedHttp(
      handlers(
        goalDetail({ status: 'proposed', currentRevision: null, confirmedAt: null }),
        workspace('p-alice', 'member'),
        { confirm_goal: confirmed },
      ),
    );
    renderPage(http);
    fireEvent.click(await screen.findByTestId('goal-op-confirm'));
    expect(screen.queryByTestId('goal-planner')).toBeNull();
    const confirm = await screen.findByTestId('goal-op-confirm-confirm');
    const choice = within(confirm).getByTestId('goal-op-confirm-planner');
    expect(within(choice).getAllByRole('radio')).toHaveLength(3);
    expect(
      (within(choice).getByTestId('goal-op-confirm-planner-propose') as HTMLInputElement).checked,
    ).toBe(true);
    fireEvent.click(within(choice).getByTestId('goal-op-confirm-planner-off'));
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.find((call) => call.name === 'confirm_goal')?.params).toEqual({
        goalRunId: 'goal-1',
        revision: 1,
      }),
    );
  });

  it('the confirm card lets the requester leave minor revisions to the platform (S11 GO9b)', async () => {
    const http = scriptedHttp(
      handlers(
        goalDetail({ status: 'proposed', currentRevision: null, confirmedAt: null }),
        workspace('p-alice', 'member'),
        { confirm_goal: confirmed },
      ),
    );
    renderPage(http);
    fireEvent.click(await screen.findByTestId('goal-op-confirm'));
    const confirm = await screen.findByTestId('goal-op-confirm-confirm');
    fireEvent.click(within(confirm).getByTestId('goal-op-confirm-planner-apply_minor'));
    const hint = within(confirm).getByTestId('goal-op-confirm-planner').textContent;
    expect(hint).toContain('同一步的工作平台最多替你改两次');
    // S11 GO10: the breaker, and the rounds the revision limit allows.
    expect(hint).toContain('连续 3 轮换路都没让任何一步成功时，目标暂停，等你决定');
    expect(hint).toContain(
      '规划器最多跑 3 轮，上限和计划修订次数相同，两者各自计数；被拒或没提出修订的轮也算一轮。',
    );
    // UX P3-2 on #870: one rule a line.
    expect(
      within(confirm).getByTestId('goal-op-confirm-planner-rules').querySelectorAll('li'),
    ).toHaveLength(8);
    fireEvent.click(within(confirm).getByTestId('goal-op-confirm-planner-propose'));
    expect(within(confirm).getByTestId('goal-op-confirm-planner').textContent).toContain(
      '规划器最多跑 3 轮，上限和计划修订次数相同',
    );
    fireEvent.click(within(confirm).getByTestId('goal-op-confirm-planner-apply_minor'));
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.find((call) => call.name === 'confirm_goal')?.params).toEqual({
        goalRunId: 'goal-1',
        revision: 1,
        planner: 'apply_minor',
      }),
    );
  });

  it('a goal that allows no revision says the planner will not run (S11 GO10)', async () => {
    const proposed = goalDetail({ status: 'proposed', currentRevision: null, confirmedAt: null });
    const http = scriptedHttp(
      handlers(
        { ...proposed, budget: { ...proposed.budget, maxRevisions: 0 } },
        workspace('p-alice', 'member'),
      ),
    );
    renderPage(http);
    fireEvent.click(await screen.findByTestId('goal-op-confirm'));
    const confirm = await screen.findByTestId('goal-op-confirm-confirm');
    expect(within(confirm).getByTestId('goal-op-confirm-planner').textContent).toContain(
      '这个目标的计划修订上限是 0，规划器不会运行，所以只能选「不用目标规划器」',
    );
    // UX P3-3 on #870: "no planner" is chosen, and the two that would not run are not offered.
    const radio = (value: string) =>
      within(confirm).getByTestId(`goal-op-confirm-planner-${value}`) as HTMLInputElement;
    expect(radio('off').checked).toBe(true);
    expect(radio('propose').disabled).toBe(true);
    expect(radio('apply_minor').disabled).toBe(true);
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.find((call) => call.name === 'confirm_goal')?.params).toEqual({
        goalRunId: 'goal-1',
        revision: 1,
      }),
    );
  });

  it('the planner card says how many rounds ran, of how many, and the tokens it used (S11 GO10)', async () => {
    const base = proposedDetail();
    const detail: GoalDetailWire = {
      ...base,
      usage: {
        ...base.usage,
        tokens: 52000,
        tokensCounted: 52000,
        plannerTokens: 31000,
        plannerRounds: 1,
      },
      planningRounds: [
        round({ id: 'round-0', status: 'failed', revision: null, taskId: null }),
        ...base.planningRounds,
      ],
    };
    const http = scriptedHttp(handlers(detail, workspace('p-alice', 'member')));
    renderPage(http);
    const card = await screen.findByTestId('goal-planner');
    // A round recorded failed before it ran a planner does not count.
    expect(within(card).getByTestId('goal-planner-spent').textContent).toBe(
      '到目前规划器跑了 1 轮（最多 3 轮，上限和计划修订次数相同），用了 31,000 token。',
    );
    const budget = await screen.findByTestId('goal-budget');
    expect(budget.textContent).toContain('52,000（其中规划器 31,000） / 100,000');
    // Coordinator on #870: the planner rounds have a row of their own, after the revisions.
    expect(within(budget).getByTestId('goal-budget-plannerRounds').textContent).toBe('1 / 3');
    expect(budget.textContent).toMatch(/计划修订.*规划器轮数.*用时/);
  });

  it('the revision list marks the planner’s proposal', async () => {
    const http = scriptedHttp(handlers(proposedDetail(), workspace('p-alice', 'member')));
    renderPage(http);
    const revisions = await screen.findAllByTestId('goal-revision');
    const second = revisions.find((item) => item.getAttribute('data-revision') === '2');
    expect(second && within(second).getByTestId('goal-revision-planner').textContent).toBe(
      '规划器提议',
    );
  });
});

describe('minor revisions the platform adopts (S11 GO9b)', () => {
  it('while the goal runs, an autonomous round says no new attempt starts meanwhile', async () => {
    const detail = goalDetail({
      planner: 'apply_minor',
      planningRounds: [
        round({
          id: 'round-a',
          kind: 'autonomous',
          status: 'running',
          revision: null,
          revisionClass: null,
          settledAt: null,
        }),
      ],
    });
    const http = scriptedHttp(handlers(detail, workspace('p-alice', 'member')));
    renderPage(http);
    const card = await screen.findByTestId('goal-planner');
    expect(within(card).getByTestId('goal-planner-mode').getAttribute('data-mode')).toBe(
      'apply_minor',
    );
    expect(within(card).getByTestId('goal-planner-mode').textContent).toContain(
      '平台替自己采用小修订',
    );
    const running = within(card).getByTestId('goal-planner-running');
    expect(running.textContent).toContain('换一条路');
    expect(running.textContent).toContain('这期间不开始新的尝试');
  });

  it('a revision the platform adopted reads so, in the rounds and in the revision list', async () => {
    const base = goalDetail({
      planner: 'apply_minor',
      currentRevision: 2,
      planningRounds: [round({ kind: 'autonomous', status: 'applied', revision: 2 })],
    });
    const detail: GoalDetailWire = {
      ...base,
      revisions: [
        ...base.revisions,
        {
          id: 'rev-2',
          goalRunId: base.id,
          revision: 2,
          status: 'accepted',
          basedOnRevision: 1,
          proposedBy: 'p-planner',
          proposer: 'planner',
          acceptedBy: 'platform',
          reason: 'Another Worker renews the same way.',
          decidedBy: 'p-alice',
          decidedAt: '2026-10-20T00:06:00.000Z',
          createdAt: '2026-10-20T00:06:00.000Z',
          removals: {},
          fromProcedure: null,
          citedPrecedents: [],
        },
      ],
    };
    const http = scriptedHttp(handlers(detail, workspace('p-alice', 'member')));
    renderPage(http);
    const card = await screen.findByTestId('goal-planner');
    expect(within(card).queryByTestId('goal-planner-proposal')).toBeNull();
    const roundItem = within(card).getByTestId('goal-planner-round');
    expect(roundItem.getAttribute('data-status')).toBe('applied');
    expect(within(roundItem).getByTestId('goal-planner-round-applied').textContent).toContain(
      '平台按请求人的授权采用了它',
    );
    const revisions = await screen.findAllByTestId('goal-revision');
    const second = revisions.find((item) => item.getAttribute('data-revision') === '2');
    expect(second && within(second).getByTestId('goal-revision-platform').textContent).toBe(
      '小修订，平台按请求人的授权采用',
    );
    expect(
      within(second as HTMLElement).getByTestId('goal-revision-platform-decider').textContent,
    ).toContain('平台代为接受（授权人');
  });

  it('a revision the platform left to the requester says why', async () => {
    const detail = proposedDetail({
      planner: 'apply_minor',
      planningRounds: [
        round({
          kind: 'autonomous',
          revisionClass: 'major',
          classReasons: [
            { code: 'goal_acceptance_changed', stepKey: null },
            { code: 'execution_step', stepKey: 'fetch-other' },
          ],
        }),
      ],
    });
    const http = scriptedHttp(handlers(detail, workspace('p-alice', 'member')));
    renderPage(http);
    const reasons = await screen.findByTestId('goal-planner-major-reasons');
    expect(reasons.textContent).toContain('平台没有替请求人采用，目标为此暂停');
    expect(
      within(reasons)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual([
      '改了目标的验收',
      '新增或改动的步骤能执行动作，或能让别的 Worker 替它做事（步骤 fetch-other）',
    ]);
  });
});

describe('the planner card after the UX review of #864', () => {
  /** `fetch` failed on its 2nd attempt and the run waits for a person. */
  const failedFetch = (
    rounds: readonly PlanningRoundWire[],
    overrides: Partial<GoalDetailWire> = {},
  ) =>
    goalDetail({
      status: 'paused',
      pauseReason: 'needs_decision',
      planner: 'propose',
      planningRounds: [...rounds],
      steps: [
        stepRun({ status: 'failed', attemptCount: 2, failureCategory: 'transient' }),
        stepRun({
          id: 'sr-apply',
          stepKey: 'apply',
          status: 'pending',
          attemptCount: 0,
          attempts: [],
        }),
      ],
      ...overrides,
    });
  const placedFirst = () => {
    const planner = screen.getByTestId('goal-planner');
    const overview = screen.getByTestId('goal-overview');
    return Boolean(planner.compareDocumentPosition(overview) & Node.DOCUMENT_POSITION_FOLLOWING);
  };

  it('P2-2: a round that found no revision says so on its own, with the planner’s word, above the overview', async () => {
    const detail = failedFetch([
      round({
        status: 'no_revision',
        revision: null,
        detail: 'The DNS record has to be fixed by a person.',
      }),
    ]);
    renderPage(scriptedHttp(handlers(detail, workspace('p-alice', 'member'))));
    const conclusion = await screen.findByTestId('goal-planner-conclusion');
    expect(conclusion.textContent).toContain(
      '规划器看过步骤 fetch 第 2 次尝试（运行出错）的失败，没有可行的修订',
    );
    expect(conclusion.textContent).toContain('接下来由请求人重试失败的步骤、自己修订计划或取消');
    expect(within(conclusion).getByTestId('goal-planner-conclusion-detail').textContent).toMatch(
      /^规划器的说明：The DNS record has to be fixed by a person\.$/,
    );
    expect(placedFirst()).toBe(true);
  });

  it('P3-3: a planning Task’s own failure text stays out of the card; the outcome says what happened', async () => {
    const detail = failedFetch([
      round({
        status: 'failed',
        revision: null,
        outcomeReason: 'task_failed',
        detail: 'worker exited: SIGKILL (oom) at /srv/run/abc',
      }),
    ]);
    renderPage(scriptedHttp(handlers(detail, workspace('p-alice', 'member'))));
    const conclusion = await screen.findByTestId('goal-planner-conclusion');
    expect(conclusion.textContent).toContain(
      '规划器没能为步骤 fetch 第 2 次尝试（运行出错）的失败给出修订',
    );
    expect(within(conclusion).queryByTestId('goal-planner-conclusion-detail')).toBeNull();
    expect(conclusion.textContent).toContain('规划器的任务没有交回可用的结果');
    expect(screen.queryByTestId('goal-planner-round-detail')).toBeNull();
    expect(document.body.textContent).not.toContain('SIGKILL');
  });

  it('UX P2-1 on #870: the planner rounds used up say so with their count, on the card, in the rounds and atop the page', async () => {
    const ran = (id: string) =>
      round({ id, status: 'no_revision', stepAttempt: 1, revision: null, taskId: `task-${id}` });
    const base = failedFetch([
      ran('round-a'),
      ran('round-b'),
      ran('round-c'),
      round({
        id: 'round-d',
        status: 'failed',
        revision: null,
        taskId: null,
        outcomeReason: 'revision_budget_exhausted',
        detail: '3 of 3 planner rounds already run',
      }),
    ]);
    const detail = { ...base, usage: { ...base.usage, revisions: 1, plannerRounds: 3 } };
    renderPage(scriptedHttp(handlers(detail, workspace('p-alice', 'member'))));
    const conclusion = await screen.findByTestId('goal-planner-conclusion');
    expect(conclusion.textContent).toBe(
      '规划器轮数已用完（3/3），规划器没有为步骤 fetch 第 2 次尝试（运行出错）的失败运行。接下来由请求人重试失败的步骤、自己修订计划或取消。',
    );
    expect(screen.getByTestId('goal-planner').textContent).toContain(
      '规划器轮数已用完（3/3），这一轮没有运行规划器。',
    );
    expect(screen.getByTestId('goal-state-note').textContent).toContain(
      '需要人决定：规划器轮数已用完（3/3），平台不再为步骤「fetch」第 2 次尝试的失败运行规划器。可以重试步骤、自己修订计划或结束目标。',
    );
    // Not the revisions, which the budget card counts apart; not the kernel's own words.
    const budget = screen.getByTestId('goal-budget');
    expect(within(budget).getByTestId('goal-budget-revisions').textContent).toBe('1 / 3');
    expect(within(budget).getByTestId('goal-budget-plannerRounds').textContent).toBe('3 / 3');
    expect(document.body.textContent).not.toContain('修订次数已经用完');
    expect(document.body.textContent).not.toContain('planner rounds already run');
    expect(document.body.textContent).not.toContain('平台发现');
  });

  it('UX P2-1 on #870: the revisions used up, with planner rounds left, still say the revisions', async () => {
    const detail = failedFetch([
      round({ id: 'round-a', status: 'no_revision', stepAttempt: 1, revision: null }),
      round({
        id: 'round-b',
        status: 'failed',
        revision: null,
        taskId: null,
        outcomeReason: 'revision_budget_exhausted',
        detail: '3 of 3 revisions already made',
      }),
    ]);
    renderPage(scriptedHttp(handlers(detail, workspace('p-alice', 'member'))));
    const conclusion = await screen.findByTestId('goal-planner-conclusion');
    expect(conclusion.textContent).toContain('这个目标的修订次数已经用完，规划器不再提修订。');
    expect(screen.getByTestId('goal-state-note').textContent).toBe(
      '需要人决定：步骤「fetch」第 2 次尝试失败了，目标规划器这次没有给出修订：这个目标的修订次数已经用完，规划器不再提修订。可以重试步骤、自己修订计划或结束目标，见下面「目标规划器」。',
    );
    expect(document.body.textContent).not.toContain('规划器轮数已用完');
    expect(document.body.textContent).not.toContain('revisions already made');
  });

  it('UX P3-4 on #870: resuming a goal paused for no progress says what the planner does next', async () => {
    const paused = (plannerRounds: number) => {
      const base = failedFetch([], { pauseReason: 'no_progress', planner: 'apply_minor' });
      return { ...base, usage: { ...base.usage, plannerRounds } };
    };
    renderPage(scriptedHttp(handlers(paused(2), workspace('p-alice', 'member'))));
    fireEvent.click(await screen.findByTestId('goal-op-resume'));
    const resume = await screen.findByTestId('goal-op-resume-confirm');
    expect(within(resume).getByTestId('confirm-impact').textContent).toContain(
      '继续后重新计数：步骤再失败时，规划器还会换路，还能跑 1 轮',
    );
    cleanup();
    renderPage(scriptedHttp(handlers(paused(3), workspace('p-alice', 'member'))));
    fireEvent.click(await screen.findByTestId('goal-op-resume'));
    const spent = await screen.findByTestId('goal-op-resume-confirm');
    expect(within(spent).getByTestId('confirm-impact').textContent).toContain(
      '规划器轮数已用完（3/3）：继续后步骤再失败时，规划器不再运行，目标暂停等你决定',
    );
  });

  it('P3-7: a conclusion about an earlier attempt is not this pause’s; the card sits below the overview', async () => {
    const detail = failedFetch([
      round({ status: 'no_revision', stepAttempt: 1, revision: null, detail: 'old' }),
    ]);
    renderPage(scriptedHttp(handlers(detail, workspace('p-alice', 'member'))));
    await screen.findByTestId('goal-planner');
    expect(screen.queryByTestId('goal-planner-conclusion')).toBeNull();
    expect(placedFirst()).toBe(false);
  });

  it('P3-7: with no round yet the card says why, below the overview', async () => {
    renderPage(
      scriptedHttp(handlers(goalDetail({ planner: 'propose' }), workspace('p-alice', 'member'))),
    );
    const card = await screen.findByTestId('goal-planner');
    expect(card.textContent).toContain(
      '还没有步骤失败到要人决定，目标的验收也没有不通过，规划器还没跑过。',
    );
    expect(placedFirst()).toBe(false);
  });

  it('P3-8 and P3-4: the proposal says whose decision it waits for, and its round says what became of it', async () => {
    renderPage(scriptedHttp(handlers(proposedDetail(), workspace('p-alice', 'member'))));
    expect((await screen.findByTestId('goal-planner-proposal-state')).textContent).toBe('等你决定');
    expect(screen.getByTestId('goal-planner-round-proposed').textContent).toBe(
      '提了第 2 版修订（等请求人决定）。',
    );
    expect(placedFirst()).toBe(true);
    cleanup();

    renderPage(scriptedHttp(handlers(proposedDetail(), workspace('p-owner', 'owner'))));
    expect((await screen.findByTestId('goal-planner-proposal-state')).textContent).toBe(
      '等请求人决定',
    );
    cleanup();

    const settled = proposedDetail({ status: 'running', pauseReason: null, currentRevision: 2 });
    const rejected = {
      ...settled,
      revisions: settled.revisions.map((row) =>
        row.revision === 2 ? { ...row, status: 'rejected' as const } : row,
      ),
    };
    renderPage(scriptedHttp(handlers(rejected, workspace('p-alice', 'member'))));
    expect((await screen.findByTestId('goal-planner-round-proposed')).textContent).toBe(
      '提了第 2 版修订（已拒绝）。',
    );
  });

  it('P2-3: each step the proposal adds is shown as it would run', async () => {
    const detail = proposedDetail();
    const http = scriptedHttp(
      handlers(detail, workspace('p-alice', 'member'), {
        get_goal_revision: () => {
          const plan = proposedPlan(detail);
          return {
            ...plan,
            plan: {
              ...plan.plan,
              steps: plan.plan.steps.map((step) =>
                step.key === 'fetch-other'
                  ? {
                      ...step,
                      maxAttempts: 4,
                      input: { hosts: 3, token: 'abc' },
                      acceptance: [
                        {
                          kind: 'observe_predicate',
                          key: 'renewed',
                          check: {
                            gatekeeperId: GATE_ID,
                            operation: 'cert.list',
                            expect: { path: 'expiring', op: 'eq', value: 0 },
                          },
                        },
                      ],
                    }
                  : step,
              ),
            },
          };
        },
      }),
    );
    renderPage(http);
    const proposal = await screen.findByTestId('goal-planner-proposal');
    const added = await within(proposal).findByTestId('goal-planner-step');
    expect(added.getAttribute('data-step-key')).toBe('fetch-other');
    expect(added.textContent).toContain('没有前置步骤');
    expect(added.textContent).toContain('最多尝试 4 次');
    expect(within(added).getByTestId('goal-planner-step-checks').textContent).toContain(
      'cert-gate',
    );
    const input = within(added).getByTestId('goal-planner-step-input').textContent ?? '';
    expect(input).toContain('"hosts": 3');
    expect(input).not.toContain('abc');
  });

  it('GO19a-2: the confirm says of a checkpoint it adds what it asks, who decides and how long it waits', async () => {
    const detail = proposedDetail();
    const base = proposedPlan(detail);
    const go: ApprovalPlanStep = {
      key: 'go',
      kind: 'approval',
      prompt: '新证书对吗？',
      approver: { kind: 'gate', gatekeeperId: GATE_ID },
      timeoutSeconds: 3600,
    };
    renderPage(
      scriptedHttp(
        handlers(detail, workspace('p-alice', 'member'), {
          get_goal_revision: () => ({
            ...base,
            plan: { ...base.plan, steps: [go, ...base.plan.steps] },
          }),
        }),
      ),
    );
    await screen.findByTestId('goal-planner-changes');
    fireEvent.click(screen.getByTestId('goal-planner-accept'));
    const confirm = await screen.findByTestId('goal-planner-accept-confirm');
    expect(within(confirm).getByTestId('confirm-impact').textContent).toContain(
      '检查点 go 会问「新证书对吗？」，由你以外、能审批门「cert-gate」动作的人决定，最多等 1 小时',
    );
  });

  it('GO19b: the confirm says what an action it adds runs, and what becomes of one it changes or drops', async () => {
    const act = (key: string, params: Record<string, unknown>): OperationPlanStep => ({
      key,
      kind: 'operation',
      operation: { gatekeeperId: GATE_ID, name: 'cert.replace' },
      params,
    });
    const run = (
      stepKey: string,
      status: StepRunWire['status'],
      action: StepRunWire['actions'][number]['status'],
    ) =>
      stepRun({
        id: `sr-${stepKey}`,
        stepKey,
        kind: 'operation',
        status,
        attempts: [],
        actions: [
          {
            actionRequestId: `ar-${stepKey}`,
            status: action,
            failureKind: null,
            failureCode: null,
            reconciliation: null,
          },
        ],
      });
    const base = proposedDetail();
    const [fetch] = base.planRevision.plan.steps;
    const detail = proposedDetail({
      planRevision: {
        ...base.planRevision,
        plan: {
          ...base.planRevision.plan,
          steps: [
            fetch as WorkerPlanStep,
            act('first', { host: 'web-1' }),
            act('asked', { host: 'web-2' }),
            act('running', { host: 'web-3' }),
          ],
        },
      },
      steps: [
        stepRun({ status: 'failed' }),
        run('first', 'failed', 'executed'),
        run('asked', 'waiting', 'pending_approval'),
        run('running', 'waiting', 'executing'),
      ],
    });
    renderPage(
      scriptedHttp(
        handlers(detail, workspace('p-alice', 'member'), {
          get_goal_revision: () => ({
            ...proposedPlan(detail),
            plan: {
              ...detail.planRevision.plan,
              steps: [fetch, act('first', { host: 'web-9' }), act('more', { host: 'web-4' })],
            },
          }),
        }),
      ),
    );
    await screen.findByTestId('goal-planner-changes');
    fireEvent.click(screen.getByTestId('goal-planner-accept'));
    const confirm = await screen.findByTestId('goal-planner-accept-confirm');
    const impact = within(confirm).getByTestId('confirm-impact').textContent ?? '';
    expect(impact).toContain(
      '步骤 more 会在门「cert-gate」上执行 cert.replace，参数 {"host":"web-4"}；不等别的步骤，目标继续后就发起',
    );
    expect(impact).toContain(
      '改动步骤 first：参数 host："web-1" → "web-9"；它的动作已经执行过一次，会再执行一次',
    );
    // What may be done twice stands out from the rest.
    const loud = [...within(confirm).getByTestId('confirm-impact').children]
      .filter((line) => line.getAttribute('data-tone') === 'warn')
      .map((line) => line.textContent);
    expect(loud).toEqual([expect.stringMatching(/^改动步骤 first/)]);
    expect(impact).toContain('asked：撤回它还没执行的动作');
    expect(impact).toContain('running：它的动作正在执行，会执行完，结果只记录');
    // Neither is a Worker's work to stop.
    expect(impact).not.toContain('还在运行，会停下');
  });

  it('P3-5: the confirm names a removed step as stopping only while it still runs', async () => {
    const detail = proposedDetail({
      steps: [
        stepRun({ status: 'failed', attemptCount: 2 }),
        stepRun({
          id: 'sr-apply',
          stepKey: 'apply',
          status: 'pending',
          attemptCount: 0,
          attempts: [],
        }),
      ],
    });
    renderPage(scriptedHttp(handlers(detail, workspace('p-alice', 'member'))));
    await screen.findByTestId('goal-planner-changes');
    fireEvent.click(screen.getByTestId('goal-planner-accept'));
    const confirm = await screen.findByTestId('goal-planner-accept-confirm');
    const impact = within(confirm).getByTestId('confirm-impact').textContent ?? '';
    expect(impact).toMatch(/去掉步骤：fetch/);
    expect(impact).not.toContain('还在运行');
    cleanup();

    renderPage(scriptedHttp(handlers(proposedDetail(), workspace('p-alice', 'member'))));
    await screen.findByTestId('goal-planner-changes');
    fireEvent.click(screen.getByTestId('goal-planner-accept'));
    const running = await screen.findByTestId('goal-planner-accept-confirm');
    expect(within(running).getByTestId('confirm-impact').textContent).toContain(
      '去掉步骤：fetch（fetch 还在运行，会停下）',
    );
  });

  it('P2-1: resuming or cancelling says the planner’s proposal is rejected; the pause note points at the card', async () => {
    renderPage(scriptedHttp(handlers(proposedDetail(), workspace('p-alice', 'member'))));
    expect((await screen.findByTestId('goal-state-note')).textContent).toContain(
      '目标规划器为这次失败提了第 2 版修订',
    );
    fireEvent.click(screen.getByTestId('goal-op-resume'));
    const resume = await screen.findByTestId('goal-op-resume-confirm');
    expect(within(resume).getByTestId('confirm-impact').textContent).toContain(
      '规划器提的第 2 版修订会被拒绝',
    );
    fireEvent.click(within(resume).getByRole('button', { name: /取消|返回/ }));
    fireEvent.click(screen.getByTestId('goal-op-cancel'));
    const cancel = await screen.findByTestId('goal-op-cancel-confirm');
    expect(within(cancel).getByTestId('confirm-impact').textContent).toContain(
      '规划器提的第 2 版修订会被拒绝',
    );
  });

  it('P2-5: ending says the planner’s proposal is rejected; an ended goal’s proposal no longer waits', async () => {
    const steps = failedFetch([]).steps;
    renderPage(scriptedHttp(handlers(proposedDetail({ steps }), workspace('p-alice', 'member'))));
    fireEvent.click(await screen.findByTestId('goal-op-end'));
    const end = await screen.findByTestId('goal-op-end-confirm');
    expect(within(end).getByTestId('confirm-impact').textContent).toContain(
      '规划器提的第 2 版修订会被拒绝',
    );
    cleanup();

    // A proposal an earlier release left `proposed` on a goal that has ended since.
    renderPage(
      scriptedHttp(
        handlers(
          proposedDetail({
            steps,
            status: 'completed',
            pauseReason: null,
            outcome: 'not_achieved',
          }),
          workspace('p-alice', 'member'),
        ),
      ),
    );
    const card = await screen.findByTestId('goal-planner');
    expect(within(card).queryByTestId('goal-planner-proposal')).toBeNull();
    const listed = screen
      .getAllByTestId('goal-revision')
      .find((item) => item.getAttribute('data-revision') === '2');
    expect(listed?.textContent).toContain('目标已经不在暂停中，不能再接受。');
    expect(listed?.textContent).not.toContain('等请求人');
  });

  it('P2-5: while the planner works on the pause, ending waits for it and says why', async () => {
    const detail = failedFetch([round({ status: 'running', revision: null, settledAt: null })]);
    renderPage(scriptedHttp(handlers(detail, workspace('p-alice', 'member'))));
    const end = (await screen.findByTestId('goal-op-end')) as HTMLButtonElement;
    expect(end.disabled).toBe(true);
    expect(
      screen
        .getAllByTestId('goal-op-wait')
        .map((p) => p.textContent)
        .join(),
    ).toContain('目标规划器正在看步骤 fetch 的失败：等它给出结果再结束，或者取消目标。');
  });
});

describe('the planner card after the UX review of #866', () => {
  /** Revision 2, the planner's, adopted by the platform on the requester's leave: `fetch` gives
   *  way to `fetch-other`. */
  const adopted = () => {
    const base = goalDetail({
      planner: 'apply_minor',
      currentRevision: 2,
      planningRounds: [round({ kind: 'autonomous', status: 'applied', revision: 2 })],
    });
    const detail: GoalDetailWire = {
      ...base,
      revisions: [
        ...base.revisions,
        {
          id: 'rev-2',
          goalRunId: base.id,
          revision: 2,
          status: 'accepted',
          basedOnRevision: 1,
          proposedBy: 'p-planner',
          proposer: 'planner',
          acceptedBy: 'platform',
          reason: 'Another Worker renews the same way.',
          decidedBy: 'p-alice',
          decidedAt: '2026-10-20T00:06:00.000Z',
          createdAt: '2026-10-20T00:06:00.000Z',
          removals: {},
          fromProcedure: null,
          citedPrecedents: [],
        },
      ],
    };
    const second = {
      ...proposedPlan(detail),
      status: 'accepted' as const,
      acceptedBy: 'platform' as const,
      reason: 'Another Worker renews the same way.',
    };
    return {
      detail,
      byRevision: (params: unknown) =>
        (params as { revision: number }).revision === 2 ? second : detail.planRevision,
    };
  };

  it('P2-2: the revision the platform adopted is shown open, with what it changed and what to do', async () => {
    const { detail, byRevision } = adopted();
    const http = scriptedHttp(
      handlers(detail, workspace('p-alice', 'member'), { get_goal_revision: byRevision }),
    );
    renderPage(http);
    const shown = await screen.findByTestId('goal-planner-adopted');
    expect(shown.getAttribute('data-revision')).toBe('2');
    expect(shown.textContent).toContain('平台按请求人的授权采用了规划器的第 2 版修订');
    expect((await within(shown).findByTestId('goal-planner-adopted-reason')).textContent).toBe(
      'Another Worker renews the same way.',
    );
    const changes = within(shown).getByTestId('goal-planner-changes');
    expect(changes.querySelector('[data-diff="added"]')?.textContent).toContain('fetch-other');
    expect(changes.querySelector('[data-diff="removed"]')?.textContent).toContain('fetch');
    expect(
      within(shown)
        .getAllByTestId('goal-planner-step')
        .map((step) => step.getAttribute('data-step-key')),
    ).toEqual(['fetch-other']);
    expect(within(shown).getByTestId('goal-planner-adopted-disagree').textContent).toBe(
      '如果不同意，可以暂停目标后修订计划。',
    );
    // Both plans are read: the one adopted and the one it replaced.
    expect(
      http.calls
        .filter((call) => call.name === 'get_goal_revision')
        .map((call) => (call.params as { revision: number }).revision)
        .sort(),
    ).toEqual([1, 2]);
  });

  it('P2-2: once a later revision replaced it, the adopted one is only in the rounds', async () => {
    const { detail } = adopted();
    renderPage(
      scriptedHttp(handlers({ ...detail, currentRevision: 3 }, workspace('p-alice', 'member'))),
    );
    const card = await screen.findByTestId('goal-planner');
    expect(within(card).queryByTestId('goal-planner-adopted')).toBeNull();
    expect(within(card).getByTestId('goal-planner-round').getAttribute('data-status')).toBe(
      'applied',
    );
  });

  it('P2-1: a major revision names what made it so, on its reasons, its steps and its changed checks', async () => {
    const detail = proposedDetail({
      planner: 'apply_minor',
      planningRounds: [
        round({
          kind: 'autonomous',
          revisionClass: 'major',
          classReasons: [
            { code: 'goal_acceptance_changed', stepKey: null },
            { code: 'execution_step', stepKey: 'fetch-other', capabilities: ['request_action'] },
            { code: 'gate_added', stepKey: 'fetch-other', gates: [GATE_ID] },
          ],
        }),
      ],
    });
    const plan = proposedPlan(detail);
    const proposed: PlanRevisionWire = {
      ...plan,
      plan: {
        ...plan.plan,
        steps: plan.plan.steps.map((step) =>
          step.key === 'fetch-other'
            ? {
                ...step,
                nested: true,
                spec: { gates: [GATE_ID], capabilities: ['request_action'] },
              }
            : step,
        ),
        acceptance: [
          ...(plan.plan.acceptance ?? []),
          { kind: 'requester_confirm', key: 'looks-right', prompt: 'Do the counts look right?' },
        ],
      },
    };
    renderPage(
      scriptedHttp(
        handlers(detail, workspace('p-alice', 'member'), { get_goal_revision: () => proposed }),
      ),
    );
    const reasons = await screen.findByTestId('goal-planner-major-reasons');
    await waitFor(() =>
      expect(
        within(reasons)
          .getAllByRole('listitem')
          .map((item) => item.textContent),
      ).toEqual([
        '改了目标的验收',
        '新增或改动的步骤能执行动作，或能让别的 Worker 替它做事（步骤 fetch-other；执行类能力：发起动作请求）',
        '新增或改动的步骤用到了原来这一步没有的门，哪怕只是读取（步骤 fetch-other；门：cert-gate）',
      ]),
    );
    const diff = await screen.findByTestId('goal-planner-acceptance-diff');
    expect(diff.textContent).toContain('目标的验收新增：');
    expect(diff.textContent).toContain('Do the counts look right?');
    const step = screen.getByTestId('goal-planner-step');
    expect(step.getAttribute('data-step-key')).toBe('fetch-other');
    expect(within(step).getByTestId('goal-planner-step-reasons').textContent).toContain(
      '执行类能力：发起动作请求',
    );
    expect(within(step).getByTestId('goal-planner-step-nested').textContent).toMatch(/^可以起子/);
    fireEvent.click(screen.getByTestId('goal-planner-accept'));
    const confirm = await screen.findByTestId('goal-planner-accept-confirm');
    expect(within(confirm).getByTestId('confirm-impact').textContent).toContain('目标的验收新增：');
  });

  it('RS2: a proposal that only changes what a check asks of the time before the work says that, once', async () => {
    const detail = proposedDetail({
      planner: 'apply_minor',
      planningRounds: [
        round({
          kind: 'autonomous',
          revisionClass: 'major',
          classReasons: [{ code: 'goal_acceptance_changed', stepKey: null }],
        }),
      ],
    });
    const plan = proposedPlan(detail);
    const [certs] = plan.plan.acceptance as [AcceptanceCheck];
    const proposed = {
      ...plan,
      plan: {
        ...plan.plan,
        acceptance: [
          { ...certs, intent: 'hold' },
          { ...certs, key: 'site-up' },
        ],
      },
    } as PlanRevisionWire;
    renderPage(
      scriptedHttp(
        handlers(detail, workspace('p-alice', 'member'), { get_goal_revision: () => proposed }),
      ),
    );
    const diff = await screen.findByTestId('goal-planner-acceptance-diff');
    expect(diff.textContent).toContain('验收检查 certs 从「期望变化」改成「要求保持」：');
    expect(diff.textContent).not.toContain('原来「');
    expect(diff.textContent).toContain('目标的验收新增（期望变化）：');
  });

  it('P2-3: pausing while the planner finds another way says the round is dropped', async () => {
    const detail = goalDetail({
      planner: 'apply_minor',
      planningRounds: [
        round({
          kind: 'autonomous',
          status: 'running',
          revision: null,
          revisionClass: null,
          settledAt: null,
        }),
      ],
    });
    renderPage(scriptedHttp(handlers(detail, workspace('p-alice', 'member'))));
    fireEvent.click(await screen.findByTestId('goal-op-pause'));
    const pause = await screen.findByTestId('goal-op-pause-confirm');
    expect(within(pause).getByTestId('confirm-impact').textContent).toContain(
      '正在进行的这一轮规划会作废，它的规划任务会停下',
    );
  });

  it('P3-1 and P3-2: no planner says the goal pauses for the requester; under apply_minor the idle card says no step failed yet', async () => {
    renderPage(
      scriptedHttp(
        handlers(
          goalDetail({ status: 'proposed', currentRevision: null, confirmedAt: null }),
          workspace('p-alice', 'member'),
        ),
      ),
    );
    fireEvent.click(await screen.findByTestId('goal-op-confirm'));
    const confirm = await screen.findByTestId('goal-op-confirm-confirm');
    fireEvent.click(within(confirm).getByTestId('goal-op-confirm-planner-off'));
    expect(within(confirm).getByTestId('goal-op-confirm-planner').textContent).toContain(
      '步骤失败、需要人决定时，目标暂停，由你自己重试、修订或取消',
    );
    cleanup();

    renderPage(
      scriptedHttp(
        handlers(goalDetail({ planner: 'apply_minor' }), workspace('p-alice', 'member')),
      ),
    );
    expect((await screen.findByTestId('goal-planner-none')).textContent).toBe(
      '还没有步骤失败，目标的验收也没有不通过，规划器还没跑过。',
    );
  });
});

describe('the planner when the goal’s acceptance did not pass (S11 GO10b)', () => {
  /** Every step succeeded; the goal's verification round 1 did not pass and the run waits. */
  const verificationFailed = (
    rounds: readonly PlanningRoundWire[],
    overrides: Partial<GoalDetailWire> = {},
  ) =>
    goalDetail({
      status: 'paused',
      pauseReason: 'needs_decision',
      planner: 'propose',
      planningRounds: [...rounds],
      steps: [
        stepRun({ status: 'succeeded', attemptCount: 1 }),
        stepRun({ id: 'sr-apply', stepKey: 'apply', status: 'succeeded', attemptCount: 1 }),
      ],
      acceptance: {
        rounds: [
          {
            round: 1,
            planRevision: 1,
            openedAt: '2026-10-20T00:04:00.000Z',
            checks: [],
          },
        ],
        steps: [],
        absenceBaselines: [],
        baselinesRequired: true,
        checkBaselines: [],
        overriddenChecks: [],
      } as unknown as GoalDetailWire['acceptance'],
      ...overrides,
    });
  const acceptanceRound = (overrides: Partial<PlanningRoundWire> = {}) =>
    round({
      point: 'goal_acceptance',
      stepRunId: null,
      stepKey: null,
      stepAttempt: null,
      failureCategory: null,
      acceptanceRound: 1,
      ...overrides,
    });

  it('a running round says the goal’s verification round did not pass; ending waits for it; the page top says so', async () => {
    const detail = verificationFailed([
      acceptanceRound({ status: 'running', revision: null, settledAt: null }),
    ]);
    renderPage(scriptedHttp(handlers(detail, workspace('p-alice', 'member'))));
    const running = await screen.findByTestId('goal-planner-running');
    expect(running.textContent).toContain(
      '所有步骤都成功了，但目标第 1 轮验收没通过。规划器正在看为什么，准备提一个修订：加一步、换个方式重做，或改验收检查。',
    );
    const subject = screen.getByTestId('goal-planner-round-subject');
    expect(subject.getAttribute('data-point')).toBe('goal_acceptance');
    expect(subject.textContent).toBe('目标第 1 轮验收没通过');
    expect(screen.getByTestId('goal-state-note').textContent).toContain(
      '需要人决定：目标第 1 轮验收没通过，目标规划器正在看为什么',
    );
    expect(
      screen
        .getAllByTestId('goal-op-wait')
        .map((p) => p.textContent)
        .join(),
    ).toContain('目标规划器正在看目标第 1 轮验收为什么没通过：等它给出结果再结束，或者取消目标。');
  });

  it('a proposal for it says what it is for; accepting says the goal is verified again; rejecting says what is left', async () => {
    const base = verificationFailed([acceptanceRound()]);
    const proposed = proposedDetail();
    const detail = { ...base, revisions: proposed.revisions };
    renderPage(scriptedHttp(handlers(detail, workspace('p-alice', 'member'))));
    const proposal = await screen.findByTestId('goal-planner-proposal');
    expect(within(proposal).getByTestId('goal-planner-proposal-for').textContent).toBe(
      '针对目标第 1 轮验收没通过。',
    );
    expect(screen.getByTestId('goal-state-note').textContent).toContain(
      '需要人决定：目标第 1 轮验收没通过，目标规划器为此提了第 2 版修订',
    );
    fireEvent.click(within(proposal).getByTestId('goal-planner-acceptResume'));
    const accept = await screen.findByTestId('goal-planner-acceptResume-confirm');
    expect(within(accept).getByTestId('confirm-impact').textContent).toContain(
      '所有步骤都完成后，平台重新验收目标（新的一轮）',
    );
    fireEvent.click(within(accept).getByText('取消'));
    fireEvent.click(within(proposal).getByTestId('goal-planner-reject'));
    const reject = await screen.findByTestId('goal-planner-reject-confirm');
    expect(within(reject).getByTestId('confirm-impact').textContent).toContain(
      '规划器不会为这一轮验收再提修订：之后由你继续以再验收一次、自己修订计划或结束目标',
    );
  });

  it('a round that found no revision concludes this pause while its verification round is the latest', async () => {
    const settled = acceptanceRound({
      status: 'no_revision',
      revision: null,
      detail: 'The site reads the old certificate; a person must look.',
    });
    renderPage(
      scriptedHttp(handlers(verificationFailed([settled]), workspace('p-alice', 'member'))),
    );
    const conclusion = await screen.findByTestId('goal-planner-conclusion');
    expect(conclusion.textContent).toContain(
      '规划器看过目标第 1 轮验收为什么没通过，没有可行的修订。接下来由请求人决定：继续以再验收一次、自己修订计划，或结束目标。',
    );
    cleanup();
    // Verified again since (round 2): the round was about an earlier pause.
    const later = verificationFailed([settled], {
      acceptance: {
        rounds: [
          { round: 1, planRevision: 1, openedAt: '2026-10-20T00:04:00.000Z', checks: [] },
          { round: 2, planRevision: 1, openedAt: '2026-10-20T00:09:00.000Z', checks: [] },
        ],
        steps: [],
        absenceBaselines: [],
        baselinesRequired: true,
        checkBaselines: [],
        overriddenChecks: [],
      } as unknown as GoalDetailWire['acceptance'],
    });
    renderPage(scriptedHttp(handlers(later, workspace('p-alice', 'member'))));
    await screen.findByTestId('goal-planner');
    expect(screen.queryByTestId('goal-planner-conclusion')).toBeNull();
  });

  it('the planner rounds used up say so for the verification round, on the card and atop the page', async () => {
    const ran = (id: string) =>
      acceptanceRound({ id, status: 'no_revision', revision: null, taskId: `task-${id}` });
    const usedUp = acceptanceRound({
      id: 'r-d',
      status: 'failed',
      revision: null,
      taskId: null,
      outcomeReason: 'revision_budget_exhausted',
      detail: '3 of 3 planner rounds already run',
    });
    const detail = verificationFailed([ran('r-a'), ran('r-b'), ran('r-c'), usedUp], {
      budget: { ...goalDetail().budget, maxRevisions: 3 },
    });
    renderPage(scriptedHttp(handlers(detail, workspace('p-alice', 'member'))));
    const conclusion = await screen.findByTestId('goal-planner-conclusion');
    expect(conclusion.textContent).toContain(
      '规划器轮数已用完（3/3），目标第 1 轮验收没通过，规划器没有运行。接下来由请求人决定：继续以再验收一次、自己修订计划，或结束目标。',
    );
    expect(screen.getByTestId('goal-state-note').textContent).toBe(
      '需要人决定：规划器轮数已用完（3/3），目标第 1 轮验收没通过，平台不再为它运行规划器。可以继续以再验收一次、自己修订计划或结束目标。',
    );
  });
});

describe('what a proposal changes in each step, and what admission says of it (S11 GO15a)', () => {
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
  /** The planner adds `fetch-other` (a draft Skill) and redefines `apply`: it now follows
   *  `fetch-other`, reads its files and runs on another model the requester may not use. */
  function revised(detail: GoalDetailWire): PlanRevisionWire {
    const plan = proposedPlan(detail);
    return {
      ...plan,
      plan: {
        ...plan.plan,
        steps: plan.plan.steps.map((step) =>
          step.key === 'fetch-other'
            ? { ...step, spec: { skills: ['audit'] } }
            : step.key === 'apply'
              ? {
                  ...step,
                  dependsOn: ['fetch-other'],
                  filesFrom: ['fetch-other'],
                  spec: { model: 'big-model' },
                }
              : step,
        ),
      },
      hints: [
        {
          code: 'step_skill_draft',
          message: 'step "fetch-other": …',
          stepKey: 'fetch-other',
          skillRefs: ['audit'],
          trial,
        },
        {
          code: 'step_model_not_allowed',
          message: 'step "apply": …',
          stepKey: 'apply',
          model: 'big-model',
        },
      ],
      checkedStepKeys: ['fetch-other', 'apply'],
    };
  }

  it('lists what changed in each redefined step, in the card and in the accept confirm', async () => {
    const detail = proposedDetail();
    renderPage(
      scriptedHttp(
        handlers(detail, workspace('p-alice', 'member'), {
          get_goal_revision: () => revised(detail),
          get_worker_definition: () => null,
        }),
      ),
    );
    const proposal = await screen.findByTestId('goal-planner-proposal');
    const diff = await within(proposal).findByTestId('goal-planner-step-diff');
    const apply = diff.querySelector('[data-step-key="apply"]') as HTMLElement;
    expect(
      within(apply)
        .getAllByTestId('goal-step-change')
        .map((line) => line.textContent),
    ).toEqual([
      expect.stringMatching(/^前置步骤加上 fetch-other，去掉 fetch$/),
      '模型设为 big-model（原来沿用 Worker 定义）',
      '读取步骤 fetch-other 留下的文件',
    ]);
    // Only the step it kept the key of: the one it added is not "changed".
    expect(diff.querySelector('[data-step-key="fetch-other"]')).toBeNull();
    fireEvent.click(screen.getByTestId('goal-planner-accept'));
    const confirm = await screen.findByTestId('goal-planner-accept-confirm');
    // UX P3-5 on #888: one parenthesis, not two in a row.
    expect(confirm.textContent).toMatch(
      /改动步骤 apply，按新定义重来：前置步骤加上 fetch-other，去掉 fetch；模型设为 big-model（原来沿用 Worker 定义）；读取步骤 fetch-other 留下的文件/,
    );
    // UX P3-4 on #888: the steps it would start that would not start as they are stop the goal.
    expect(confirm.textContent).toMatch(
      /步骤 fetch-other 要有人批准试用它的 Skill 草稿才会开始，目标会停在这一步等批准/,
    );
    expect(confirm.textContent).toMatch(/步骤 apply 现在不会开始（模型不允许），目标会停在这一步/);
  });

  it('each step it adds or redefines says, while closed, whether it would start and why not', async () => {
    const detail = proposedDetail();
    renderPage(
      scriptedHttp(
        handlers(detail, workspace('p-alice', 'member'), {
          get_goal_revision: () => revised(detail),
          get_worker_definition: () => null,
        }),
      ),
    );
    const proposal = await screen.findByTestId('goal-planner-proposal');
    await within(proposal).findAllByTestId('goal-planner-step');
    const admission = (key: string) =>
      within(
        proposal.querySelector(
          `[data-testid="goal-planner-step"][data-step-key="${key}"] summary`,
        ) as HTMLElement,
      ).getByTestId('goal-step-admission');
    expect(admission('fetch-other').dataset.verdict).toBe('needs_approval');
    expect(admission('fetch-other').textContent).toBe(
      '准入：要有人批准试用它的 Skill 草稿才会开始（理由：Skill 还是草稿）',
    );
    expect(admission('apply').dataset.verdict).toBe('refused');
    expect(admission('apply').textContent).toBe('准入：现在不会开始（理由：模型不允许）');
  });

  it('a proposed step that writes no facts says so, its Worker’s list as its own (legacy 1186)', async () => {
    const detail = proposedDetail();
    renderPage(
      scriptedHttp(
        handlers(detail, workspace('p-alice', 'member'), {
          // One that sets nothing (`fetch-other`), one that sets its model (`apply`).
          get_goal_revision: () => ({
            ...revised(detail),
            plan: {
              ...revised(detail).plan,
              steps: revised(detail).plan.steps.map((step) =>
                step.key === 'fetch-other'
                  ? { key: step.key, worker: { definitionId: OTHER_WORKER, version: 1 } }
                  : step,
              ),
            },
          }),
          get_worker_definition: (params) => ({
            ...(params as object),
            kind: 'worker',
            status: 'published',
            definition: { capabilities: ['get_object'] },
          }),
        }),
      ),
    );
    const proposal = await screen.findByTestId('goal-planner-proposal');
    await waitFor(() =>
      expect(
        within(proposal)
          .getAllByTestId('goal-planner-step')
          .map((row) => [
            row.dataset.stepKey,
            within(row).queryByTestId('goal-step-facts')?.textContent,
          ]),
      ).toEqual([
        ['fetch-other', expect.stringMatching(/^这一步不写事实：/)],
        ['apply', expect.stringMatching(/^这一步不写事实：/)],
      ]),
    );
  });

  it('a proposal the read did not check says no verdict', async () => {
    const detail = proposedDetail();
    renderPage(
      scriptedHttp(
        handlers(detail, workspace('p-alice', 'member'), {
          get_goal_revision: () => ({ ...revised(detail), hints: [], checkedStepKeys: [] }),
          get_worker_definition: () => null,
        }),
      ),
    );
    const proposal = await screen.findByTestId('goal-planner-proposal');
    await within(proposal).findAllByTestId('goal-planner-step');
    expect(within(proposal).queryByTestId('goal-step-admission')).toBeNull();
  });
});
