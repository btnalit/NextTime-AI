// @vitest-environment jsdom
import type {
  AcceptanceCheck,
  ApprovalPlanStep,
  GoalDetailWire,
  OperationPlanStep,
  PlanStep,
  StepRunWire,
  WorkerPlanStep,
} from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import { type CapabilityCaller, SILENT_PUSH_SOURCE } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { stepApproval } from '../checkpoints/checkpoint-fixtures.test-helpers.js';
import { GoalDetailPage } from './GoalDetailPage.js';
import { GoalPlanEditor } from './GoalPlanEditor.js';
import {
  GATE_ID,
  WORKER_ID,
  checkBaseline,
  goalDetail,
  stepRun,
} from './goal-fixtures.test-helpers.js';

afterEach(cleanup);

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

const WORKERS = {
  items: [
    {
      id: WORKER_ID,
      version: 3,
      kind: 'worker',
      status: 'published',
      definition: { name: 'cert-worker' },
    },
    {
      id: WORKER_ID,
      version: 2,
      kind: 'worker',
      status: 'published',
      definition: { name: 'cert-worker' },
    },
  ],
};

function handlers(
  detail: GoalDetailWire,
  as: ReturnType<typeof workspace>,
  extra: Record<string, (params: unknown) => unknown> = {},
) {
  return {
    get_goal: () => detail,
    list_goal_unresolved_actions: () => ({ items: [] }),
    list_gatekeepers: () => ({ items: [{ id: GATE_ID, name: 'cert-gate' }] }),
    resolve_refs: () => ({ items: [] }),
    get_workspace: () => as,
    list_worker_definitions: () => WORKERS,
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

/** Paused by its requester, nothing running: every step may still change. */
const paused = (overrides: Partial<GoalDetailWire> = {}) =>
  goalDetail({
    status: 'paused',
    pauseReason: 'requested',
    pausedBy: 'p-alice',
    // A few minutes ago, so the wall-clock budget is not spent yet.
    confirmedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    steps: [
      stepRun({ status: 'pending', attemptCount: 0, attempts: [] }),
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

/** The plan with `fetch`'s input masked on read, as the kernel returns it. */
const masked = () =>
  paused({
    planRevision: {
      ...goalDetail().planRevision,
      plan: {
        ...goalDetail().planRevision.plan,
        steps: [
          {
            key: 'fetch',
            worker: { definitionId: WORKER_ID, version: 2 },
            input: { hosts: 3, auth: '[redacted]' },
          },
          ...goalDetail().planRevision.plan.steps.slice(1),
        ],
      },
    },
  });

const step = (key: string) =>
  screen
    .getAllByTestId('goal-plan-step')
    .find((element) => element.getAttribute('data-step-key') === key) as HTMLElement;

const alerts = (element: HTMLElement) =>
  within(element)
    .queryAllByRole('alert')
    .map((alert) => alert.textContent)
    .join('\n');

/** The error `kit/field` shows under the control with this test id. */
const errorOf = (testId: string) =>
  document.getElementById(`${screen.getByTestId(testId).id}-error`)?.textContent ?? '';

async function openEditor() {
  fireEvent.click(await screen.findByTestId('goal-op-revise'));
  return screen.findByTestId('goal-plan-editor');
}

async function send() {
  const submit = screen.getByTestId('goal-plan-submit') as HTMLButtonElement;
  await waitFor(() => expect(submit.disabled).toBe(false));
  fireEvent.click(submit);
  const confirm = await screen.findByTestId('goal-plan-confirm');
  fireEvent.click(within(confirm).getByTestId('confirm-button'));
}

describe('the plan editor while the goal planner has a say (UX P2-1, P2-4 on #864)', () => {
  const PLANNER_ID = '44444444-4444-4444-8444-444444444444';
  const withProposal = () => {
    const base = paused({ pauseReason: 'needs_decision', pausedBy: null, planner: 'propose' });
    return {
      ...base,
      planningRounds: [
        {
          id: 'round-1',
          kind: 'proposal' as const,
          status: 'proposed' as const,
          basedOnRevision: 1,
          point: 'step_failure' as const,
          stepRunId: 'sr-fetch',
          stepKey: 'fetch',
          stepAttempt: 1,
          failureCategory: 'transient' as const,
          acceptanceRound: null,
          taskId: 'task-plan-1',
          revision: 2,
          revisionClass: 'minor' as const,
          classReasons: [],
          outcomeReason: null,
          detail: null,
          createdAt: '2026-10-20T00:05:00.000Z',
          settledAt: '2026-10-20T00:06:00.000Z',
        },
      ],
      revisions: [
        ...base.revisions,
        {
          ...base.revisions[0],
          id: 'rev-2',
          revision: 2,
          status: 'proposed' as const,
          basedOnRevision: 1,
          proposedBy: 'p-planner',
          proposer: 'planner' as const,
          acceptedBy: null,
          reason: 'another Worker',
          decidedBy: null,
          decidedAt: null,
        },
      ],
    } as GoalDetailWire;
  };

  it('says the planner’s proposal is rejected by this revision, and offers no planner Worker for a step', async () => {
    const http = scriptedHttp(
      handlers(withProposal(), workspace('p-alice', 'member'), {
        list_worker_definitions: () => ({
          items: [
            ...WORKERS.items.map((row) => ({ ...row, goalPlanner: false })),
            {
              id: PLANNER_ID,
              version: 1,
              kind: 'worker',
              status: 'published',
              goalPlanner: true,
              definition: { name: 'goal-planner' },
            },
          ],
        }),
      }),
    );
    renderPage(http);
    await openEditor();
    expect((await screen.findByTestId('goal-plan-planner')).textContent).toContain(
      '规划器提的第 2 版修订会被拒绝',
    );
    const fetch = step('fetch');
    const select = within(fetch).getByTestId('goal-plan-step-worker') as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe(WORKER_ID));
    const values = [...select.options].map((option) => option.value);
    expect(values).toContain(WORKER_ID);
    expect(values).not.toContain(PLANNER_ID);
  });
});

describe('the plan editor on the goal page (S11 GO6, revise_goal)', () => {
  it('is offered to the requester of a paused goal only', async () => {
    renderPage(scriptedHttp(handlers(paused(), workspace('p-alice', 'member'))));
    expect(await screen.findByTestId('goal-op-revise')).toBeTruthy();
    cleanup();

    renderPage(scriptedHttp(handlers(paused(), workspace('p-bob', 'owner'))));
    await screen.findByTestId('goal-op-hold');
    expect(screen.queryByTestId('goal-op-revise')).toBeNull();
    cleanup();

    renderPage(scriptedHttp(handlers(goalDetail(), workspace('p-alice', 'member'))));
    await screen.findByTestId('goal-op-pause');
    expect(screen.queryByTestId('goal-op-revise')).toBeNull();
  });

  it('#1785 UX P3 (legacy 967 stage 2): the budget card puts the counted tokens against the limit, the full amount and the weight under the bar; the editor names what is counted', async () => {
    const detail = paused({
      usage: {
        tokens: 90_000,
        tokensCounted: 12_000,
        steps: 0,
        revisions: 0,
        plannerTokens: 4000,
        plannerRounds: 1,
      },
    });
    renderPage(scriptedHttp(handlers(detail, workspace('p-alice', 'member'))));
    const tokens = await screen.findByTestId('goal-budget-tokens');
    expect(within(tokens).getByTestId('goal-budget-tokens-amount').textContent).toBe(
      '12,000 / 100,000',
    );
    expect(within(tokens).getByTestId('goal-budget-tokens-note').textContent).toBe(
      '实际用量 90,000（其中规划器 4,000）；缓存重读按 10% 计入预算',
    );
    // A dimension counted as it is used has no note.
    expect(
      within(screen.getByTestId('goal-budget-steps')).queryByTestId('goal-budget-steps-note'),
    ).toBeNull();
    await openEditor();
    const hintOf = (testId: string) =>
      screen.getByTestId(testId).closest('.field')?.querySelector('.field-hint')?.textContent;
    expect(hintOf('goal-plan-budget-maxTokens')).toBe('已计入预算 12,000');
    expect(hintOf('goal-plan-budget-maxSteps')).toBe('已用 0');
  });

  it('legacy 582: a ready step the pause held back reads as the pause says, not 「可以开始」', async () => {
    const detail = paused({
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
    renderPage(scriptedHttp(handlers(detail, workspace('p-alice', 'member'))));
    await openEditor();
    const [fetch, apply] = screen.getAllByTestId('goal-plan-step') as [HTMLElement, HTMLElement];
    expect(within(fetch).getByTestId('goal-plan-step-held').textContent).toBe('没有开始（被拦下）');
    expect(fetch.textContent).not.toContain('可以开始');
    expect(within(apply).queryByTestId('goal-plan-step-held')).toBeNull();
  });

  it('starts from the plan in force, chosen fields chosen, and sends only what changed', async () => {
    const http = scriptedHttp(
      handlers(paused(), workspace('p-alice', 'member'), {
        revise_goal: () => ({
          goalRunId: 'goal-1',
          status: 'paused',
          changed: true,
          revision: 2,
          planRevisionId: 'rev-2',
          supersededStepRunIds: ['sr-apply'],
          createdStepRunIds: ['sr-apply-2'],
          withdrawnActionRequestIds: [],
          releasedActionRequestIds: [],
          // The plan's own hint stays with the acceptance card; the requester's authority over a
          // step still to start is only in this result.
          hints: [
            { code: 'requester_confirm_only', message: 'no check' },
            {
              code: 'step_gate_not_held',
              message: 'step "apply": …',
              stepKey: 'apply',
              gatekeeperIds: [GATE_ID],
            },
          ],
        }),
      }),
    );
    renderPage(http);
    await openEditor();
    const fetch = step('fetch');
    await waitFor(() =>
      expect((within(fetch).getByTestId('goal-plan-step-worker') as HTMLSelectElement).value).toBe(
        WORKER_ID,
      ),
    );
    expect((within(fetch).getByTestId('goal-plan-step-version') as HTMLSelectElement).value).toBe(
      '2',
    );
    expect(
      JSON.parse((within(fetch).getByTestId('goal-plan-step-input') as HTMLTextAreaElement).value),
    ).toEqual({ hosts: 3 });
    expect(screen.getByTestId('goal-plan-wait').textContent).toMatch(/还没有改动/);

    fireEvent.change(within(step('apply')).getByTestId('goal-plan-step-version'), {
      target: { value: '3' },
    });
    fireEvent.change(screen.getByTestId('goal-plan-reason'), {
      target: { value: '换用新版本' },
    });
    await send();
    await waitFor(() =>
      expect(http.calls.find((call) => call.name === 'revise_goal')?.params).toEqual({
        goalRunId: 'goal-1',
        basedOnRevision: 1,
        reason: '换用新版本',
        plan: {
          steps: [
            { key: 'fetch', worker: { definitionId: WORKER_ID, version: 2 }, input: { hosts: 3 } },
            {
              key: 'apply',
              worker: { definitionId: WORKER_ID, version: 3 },
              dependsOn: ['fetch'],
              maxAttempts: 2,
            },
          ],
          acceptance: goalDetail().planRevision.plan.acceptance,
        },
      }),
    );
    const done = await screen.findByTestId('goal-op-done');
    expect(done.textContent).toMatch(/计划已改为第 2 版/);
    const notes = screen.getAllByTestId('goal-op-note');
    expect(notes.map((note) => note.textContent)).toEqual([
      expect.stringMatching(
        /^步骤「apply」的 Worker 要操作门「cert-gate」.*或者再修订计划，换掉或移除这一步。$/,
      ),
    ]);
    expect(screen.queryByTestId('goal-plan-editor')).toBeNull();
    await waitFor(() => expect(document.activeElement?.contains(done)).toBe(true));
  });

  it('S11 GO8a / GO15b: a step’s WorkerSpec left alone rides along as it is, whatever else changes', async () => {
    const spec = { instructions: 'Only the hosts in the input.', skills: ['cert-rotation'] };
    const withSpec = paused({
      planRevision: {
        ...goalDetail().planRevision,
        plan: {
          ...goalDetail().planRevision.plan,
          steps: [
            {
              key: 'fetch',
              worker: { definitionId: WORKER_ID, version: 2 },
              input: { hosts: 3 },
              spec,
            },
            ...goalDetail().planRevision.plan.steps.slice(1),
          ],
        },
      },
    });
    const http = scriptedHttp(
      handlers(withSpec, workspace('p-alice', 'member'), {
        revise_goal: () => ({
          goalRunId: 'goal-1',
          status: 'paused',
          changed: true,
          revision: 2,
          planRevisionId: 'rev-2',
          supersededStepRunIds: ['sr-fetch'],
          createdStepRunIds: ['sr-fetch-2'],
          withdrawnActionRequestIds: [],
          releasedActionRequestIds: [],
          hints: [],
        }),
      }),
    );
    renderPage(http);
    await openEditor();
    const fetch = step('fetch');
    // S11 GO15b: no longer among what stays as it is — it is edited under 「对 Worker 的调整」, open
    // since the step sets some of it.
    expect(fetch.textContent).not.toContain('这一步对 Worker 的调整保持不变');
    const section = within(fetch).getByTestId('goal-plan-step-spec');
    expect((section as HTMLDetailsElement).open).toBe(true);
    expect(within(section).getByTestId('goal-plan-step-spec-summary').textContent).toMatch(
      /^调整了：职责说明、Skill$/,
    );
    await waitFor(() =>
      expect((within(fetch).getByTestId('goal-plan-step-worker') as HTMLSelectElement).value).toBe(
        WORKER_ID,
      ),
    );
    fireEvent.change(within(fetch).getByTestId('goal-plan-step-version'), {
      target: { value: '3' },
    });
    fireEvent.change(screen.getByTestId('goal-plan-reason'), { target: { value: '换用新版本' } });
    await send();
    await waitFor(() =>
      expect(
        (
          http.calls.find((call) => call.name === 'revise_goal')?.params as {
            plan: GoalDetailWire['planRevision']['plan'];
          }
        ).plan.steps[0],
      ).toEqual({
        key: 'fetch',
        worker: { definitionId: WORKER_ID, version: 3 },
        input: { hosts: 3 },
        spec,
      }),
    );
  });

  it('S11 GO13: 沿用 Worker 的输出约定 takes the picked version’s contract onto a step without one, and only there', async () => {
    const REPORT = {
      type: 'object',
      properties: { summary: { type: 'string', description: 'What was done' } },
      required: ['summary'],
    };
    const withContract = {
      items: [
        { ...WORKERS.items[0], definition: { name: 'cert-worker', outputSchema: REPORT } },
        WORKERS.items[1],
      ],
    };
    const [fetchStep, applyStep] = goalDetail().planRevision.plan.steps as [
      WorkerPlanStep,
      WorkerPlanStep,
    ];
    const withOwn = paused({
      planRevision: {
        ...goalDetail().planRevision,
        plan: {
          ...goalDetail().planRevision.plan,
          steps: [
            fetchStep,
            {
              ...applyStep,
              worker: { definitionId: WORKER_ID, version: 3 },
              outputSchema: { type: 'object' },
            },
          ],
        },
      },
    });
    const http = scriptedHttp(
      handlers(withOwn, workspace('p-alice', 'member'), {
        list_worker_definitions: () => withContract,
        revise_goal: () => ({
          goalRunId: 'goal-1',
          status: 'paused',
          changed: true,
          revision: 2,
          planRevisionId: 'rev-2',
          supersededStepRunIds: ['sr-fetch'],
          createdStepRunIds: ['sr-fetch-2'],
          withdrawnActionRequestIds: [],
          releasedActionRequestIds: [],
          hints: [],
        }),
      }),
    );
    renderPage(http);
    await openEditor();
    const fetch = step('fetch');
    await waitFor(() =>
      expect((within(fetch).getByTestId('goal-plan-step-worker') as HTMLSelectElement).value).toBe(
        WORKER_ID,
      ),
    );
    // v2 declares no contract: nothing to adopt.
    expect(within(fetch).queryByTestId('goal-plan-step-adopt-output')).toBeNull();
    // A step with its own contract keeps it, and is offered none.
    const apply = step('apply');
    expect(within(apply).queryByTestId('goal-plan-step-adopt-output')).toBeNull();
    expect(apply.textContent).toContain('这一步的输出约定保持不变');
    fireEvent.change(within(fetch).getByTestId('goal-plan-step-version'), {
      target: { value: '3' },
    });
    fireEvent.click(await within(fetch).findByTestId('goal-plan-step-adopt-output'));
    const adopted = within(fetch).getByTestId('goal-plan-step-adopted-output');
    expect(adopted.textContent).toContain('summary');
    await waitFor(() =>
      expect(document.activeElement).toBe(within(fetch).getByTestId('goal-plan-step-drop-output')),
    );
    // Not adopting again, then picking another version, leaves nothing taken.
    fireEvent.click(within(fetch).getByTestId('goal-plan-step-drop-output'));
    await waitFor(() =>
      expect(document.activeElement).toBe(within(fetch).getByTestId('goal-plan-step-adopt-output')),
    );
    // Let go by hand: nothing to explain.
    expect(within(fetch).queryByTestId('goal-plan-step-adoption-dropped')).toBeNull();
    fireEvent.click(within(fetch).getByTestId('goal-plan-step-adopt-output'));
    fireEvent.change(within(fetch).getByTestId('goal-plan-step-version'), {
      target: { value: '2' },
    });
    expect(within(fetch).queryByTestId('goal-plan-step-adopted-output')).toBeNull();
    // Let go by the version change (UX on #880): the step says so, and that v2 declares none.
    expect(within(fetch).getByTestId('goal-plan-step-adoption-dropped').textContent).toContain(
      '原来沿用的输出约定已去掉（那是原来版本的约定）。现在选的版本没有声明输出约定',
    );
    fireEvent.change(within(fetch).getByTestId('goal-plan-step-version'), {
      target: { value: '3' },
    });
    expect(within(fetch).getByTestId('goal-plan-step-adoption-dropped').textContent).toContain(
      '要用现在这个版本的，再沿用一次',
    );
    fireEvent.click(within(fetch).getByTestId('goal-plan-step-adopt-output'));
    expect(within(fetch).queryByTestId('goal-plan-step-adoption-dropped')).toBeNull();
    fireEvent.change(screen.getByTestId('goal-plan-reason'), { target: { value: '检查输出' } });
    // The confirmation says what the revision adopts (UX on #880); nothing is left unused here.
    const submit = screen.getByTestId('goal-plan-submit') as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    const confirm = await screen.findByTestId('goal-plan-confirm');
    expect(confirm.textContent).toContain('沿用 Worker 的输出约定：fetch（输出按约定检查');
    expect(confirm.textContent).not.toContain('声明了输出约定，步骤里没有设置');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(
        (
          http.calls.find((call) => call.name === 'revise_goal')?.params as {
            plan: GoalDetailWire['planRevision']['plan'];
          }
        ).plan.steps[0],
      ).toEqual({
        key: 'fetch',
        worker: { definitionId: WORKER_ID, version: 3 },
        input: { hosts: 3 },
        outputSchema: REPORT,
      }),
    );
  });

  it('keeps a masked input left alone, and holds one changed with the mark still in it', async () => {
    const http = scriptedHttp(
      handlers(masked(), workspace('p-alice', 'member'), {
        revise_goal: () => ({
          goalRunId: 'goal-1',
          status: 'paused',
          changed: true,
          revision: 2,
          planRevisionId: 'rev-2',
          supersededStepRunIds: [],
          createdStepRunIds: [],
          withdrawnActionRequestIds: [],
          releasedActionRequestIds: [],
          hints: [],
        }),
      }),
    );
    renderPage(http);
    await openEditor();
    const input = within(step('fetch')).getByTestId('goal-plan-step-input') as HTMLTextAreaElement;
    expect(input.value).toContain('[redacted]');
    expect(alerts(step('fetch'))).toBe('');
    expect(step('fetch').textContent).toMatch(/不改这一项，提交时原文原样保留/);

    fireEvent.change(input, { target: { value: '{"hosts": 4, "auth": "[redacted]"}' } });
    expect(alerts(step('fetch'))).toMatch(/此处原文已遮蔽，请重新填写/);
    expect((screen.getByTestId('goal-plan-submit') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('goal-plan-wait').textContent).toMatch(/还有 1 处要改/);

    // Back as read: nothing to fix, nothing changed. A change elsewhere sends the input as read.
    fireEvent.change(input, {
      target: { value: JSON.stringify({ hosts: 3, auth: '[redacted]' }, null, 2) },
    });
    expect(alerts(step('fetch'))).toBe('');
    fireEvent.change(within(step('apply')).getByTestId('goal-plan-step-attempts'), {
      target: { value: '3' },
    });
    await send();
    await waitFor(() =>
      expect(
        (
          http.calls.find((call) => call.name === 'revise_goal')?.params as {
            plan: { steps: { input?: unknown }[] };
          }
        ).plan.steps[0]?.input,
      ).toEqual({ hosts: 3, auth: '[redacted]' }),
    );
  });

  it('a refusal stays on its field while another field changes', async () => {
    const http = scriptedHttp(
      handlers(paused(), workspace('p-alice', 'member'), {
        revise_goal: () => {
          throw new HttpError('capability_error', 'reason: refused', 'credentials_in_text', {
            field: 'reason',
            suspectedSecretValues: 1,
          });
        },
      }),
    );
    renderPage(http);
    await openEditor();
    fireEvent.change(within(step('apply')).getByTestId('goal-plan-step-attempts'), {
      target: { value: '3' },
    });
    fireEvent.change(screen.getByTestId('goal-plan-reason'), {
      target: { value: 'token=not-a-real-value' },
    });
    await send();
    await waitFor(() => expect(errorOf('goal-plan-reason')).toMatch(/用 deploy 账号的令牌/));
    fireEvent.change(within(step('apply')).getByTestId('goal-plan-step-attempts'), {
      target: { value: '4' },
    });
    expect(errorOf('goal-plan-reason')).toMatch(/用 deploy 账号的令牌/);
  });

  it('shows credentials_in_text on the field it names, with a way to write it instead', async () => {
    const http = scriptedHttp(
      handlers(paused(), workspace('p-alice', 'member'), {
        revise_goal: () => {
          throw new HttpError('capability_error', 'reason: refused', 'credentials_in_text', {
            field: 'reason',
            suspectedSecretValues: 1,
          });
        },
      }),
    );
    renderPage(http);
    await openEditor();
    fireEvent.change(within(step('apply')).getByTestId('goal-plan-step-attempts'), {
      target: { value: '3' },
    });
    fireEvent.change(screen.getByTestId('goal-plan-reason'), {
      target: { value: 'token=not-a-real-value' },
    });
    await send();
    await waitFor(() => expect(errorOf('goal-plan-reason')).toMatch(/用 deploy 账号的令牌/));
    expect(screen.getByTestId('goal-plan-refused')).toBeTruthy();
    expect(screen.queryByTestId('goal-plan-confirm')).toBeNull();
    expect(screen.getByTestId('goal-plan-editor')).toBeTruthy();
    expect(http.calls.filter((call) => call.name === 'get_goal')).toHaveLength(1);

    fireEvent.change(screen.getByTestId('goal-plan-reason'), {
      target: { value: '令牌见运维手册' },
    });
    expect(errorOf('goal-plan-reason')).toBe('');
    expect(screen.queryByTestId('goal-plan-refused')).toBeNull();
  });

  it('shows redacted_text_submitted on the step input it names', async () => {
    const http = scriptedHttp(
      handlers(paused(), workspace('p-alice', 'member'), {
        revise_goal: () => {
          throw new HttpError('capability_error', 'masked text', 'redacted_text_submitted', {
            field: 'plan.steps.0.input',
          });
        },
      }),
    );
    renderPage(http);
    await openEditor();
    fireEvent.change(within(step('fetch')).getByTestId('goal-plan-step-attempts'), {
      target: { value: '3' },
    });
    await send();
    await waitFor(() => expect(alerts(step('fetch'))).toMatch(/此处原文已遮蔽，请重新填写/));
    expect(alerts(step('apply'))).toBe('');
    expect(screen.getByTestId('goal-plan-refused')).toBeTruthy();
  });

  it('puts every place a refusal lists on its own field', async () => {
    const http = scriptedHttp(
      handlers(paused(), workspace('p-alice', 'member'), {
        revise_goal: () => {
          throw new HttpError('capability_error', 'plan: refused', 'credentials_in_text', {
            field: 'plan.steps.0.input.password',
            suspectedSecretPaths: [
              'plan.steps.0.input.password',
              'plan.steps.1.reconcile.0.check.params.token',
            ],
            suspectedSecretValues: 2,
          });
        },
      }),
    );
    renderPage(http);
    await openEditor();
    fireEvent.change(within(step('apply')).getByTestId('goal-plan-step-attempts'), {
      target: { value: '3' },
    });
    await send();
    await waitFor(() => expect(alerts(step('fetch'))).toMatch(/用 deploy 账号的令牌/));
    expect(within(step('apply')).getByTestId('goal-plan-step-problem').textContent).toMatch(
      /这里改不了：把这一步移除/,
    );
  });

  it('stays made against the revision it opened on while the goal is read again', async () => {
    const http = scriptedHttp(
      handlers(paused(), workspace('p-alice', 'member'), {
        revise_goal: () => ({
          goalRunId: 'goal-1',
          status: 'paused',
          changed: true,
          revision: 2,
          planRevisionId: 'rev-2',
          supersededStepRunIds: [],
          createdStepRunIds: [],
          withdrawnActionRequestIds: [],
          releasedActionRequestIds: [],
          hints: [],
        }),
      }),
    );
    const editor = (goal: GoalDetailWire) => (
      <PermissionsProvider>
        <GoalPlanEditor
          goal={goal}
          http={http}
          gateNames={new Map()}
          onCancel={vi.fn()}
          onDone={vi.fn()}
        />
      </PermissionsProvider>
    );
    const { rerender } = render(editor(paused()));
    const attempts = () =>
      within(step('apply')).getByTestId('goal-plan-step-attempts') as HTMLSelectElement;
    await waitFor(() => expect(attempts()).toBeTruthy());
    fireEvent.change(attempts(), { target: { value: '3' } });

    // Read again, same revision, a step moved on: the draft stays, the base stays.
    rerender(
      editor(
        paused({
          updatedAt: '2026-10-20T00:20:00.000Z',
          steps: [
            stepRun({ status: 'failed', attemptCount: 1 }),
            stepRun({ id: 'sr-apply', stepKey: 'apply', status: 'pending', attempts: [] }),
          ],
        }),
      ),
    );
    expect(attempts().value).toBe('3');
    expect(screen.queryByTestId('goal-plan-newer')).toBeNull();

    // Read again after someone else's revision 2: refused here, never sent over it.
    const v2 = {
      ...goalDetail().planRevision,
      id: 'rev-2',
      revision: 2,
      basedOnRevision: 1,
      plan: {
        steps: [{ key: 'other', worker: { definitionId: WORKER_ID, version: 2 } }],
      },
    };
    rerender(editor(paused({ currentRevision: 2, planRevision: v2 })));
    expect(screen.getByTestId('goal-plan-newer').textContent).toMatch(
      /你在改的是第 1 版，这期间计划已经改成第 2 版/,
    );
    expect(screen.getByTestId('goal-plan-editor').textContent).toMatch(/基于第 1 版/);
    expect(attempts().value).toBe('3');
    expect((screen.getByTestId('goal-plan-submit') as HTMLButtonElement).disabled).toBe(true);
    expect(http.calls.some((call) => call.name === 'revise_goal')).toBe(false);
  });

  it('takes the focus to its title, and asks before throwing away a changed draft', async () => {
    const http = scriptedHttp(handlers(paused(), workspace('p-alice', 'member')));
    renderPage(http);
    const editor = await openEditor();
    await waitFor(() =>
      expect(document.activeElement?.textContent).toMatch(/修订计划（基于第 1 版）/),
    );
    expect(editor.contains(document.activeElement)).toBe(true);

    fireEvent.change(within(step('apply')).getByTestId('goal-plan-step-attempts'), {
      target: { value: '3' },
    });
    fireEvent.click(screen.getByTestId('goal-plan-cancel'));
    const discard = await screen.findByTestId('goal-plan-discard');
    expect(discard.textContent).toMatch(/改动不会保存/);
    expect(screen.getByTestId('goal-plan-editor')).toBeTruthy();
    fireEvent.click(within(discard).getByTestId('confirm-button'));
    await waitFor(() => expect(screen.queryByTestId('goal-plan-editor')).toBeNull());
  });

  it('moves focus on when 移除 turns into 恢复, a new item is taken out, or a button goes (UX P3-5 on #738)', async () => {
    const http = scriptedHttp(handlers(paused(), workspace('p-alice', 'member')));
    renderPage(http);
    await openEditor();
    const focusedId = () => (document.activeElement as HTMLElement).dataset.testid;

    fireEvent.click(within(step('apply')).getByTestId('goal-plan-step-remove'));
    expect(focusedId()).toBe('goal-plan-step-restore');
    fireEvent.click(document.activeElement as HTMLElement);
    expect(focusedId()).toBe('goal-plan-step-remove');
    expect(step('apply').contains(document.activeElement)).toBe(true);

    fireEvent.click(screen.getByTestId('goal-plan-add-step'));
    const added = screen.getAllByTestId('goal-plan-step').at(-1) as HTMLElement;
    fireEvent.click(within(added).getByTestId('goal-plan-step-remove'));
    expect(focusedId()).toBe('goal-plan-add-step');

    const [observe] = screen.getAllByTestId('goal-plan-check') as [HTMLElement];
    fireEvent.click(within(observe).getByTestId('goal-plan-check-remove'));
    expect(focusedId()).toBe('goal-plan-check-restore');
    fireEvent.click(document.activeElement as HTMLElement);
    expect(focusedId()).toBe('goal-plan-check-remove');

    // 加一条请求人确认 goes once there is one: what the requester is asked takes the focus.
    fireEvent.click(screen.getByTestId('goal-plan-add-confirm'));
    expect(document.activeElement?.tagName).toBe('TEXTAREA');
    const confirm = screen.getAllByTestId('goal-plan-check').at(-1) as HTMLElement;
    expect(confirm.contains(document.activeElement)).toBe(true);
    fireEvent.click(within(confirm).getByTestId('goal-plan-check-remove'));
    expect(focusedId()).toBe('goal-plan-add-confirm');
  });

  describe('RS2: what a check asks of the time before the work', () => {
    const held = (over: Parameters<typeof checkBaseline>[0] = {}, intent?: 'hold') => {
      const base = goalDetail();
      return paused({
        pauseReason: 'needs_decision',
        pausedBy: null,
        planRevision: {
          ...base.planRevision,
          plan: {
            ...base.planRevision.plan,
            acceptance: base.planRevision.plan.acceptance?.map(
              (check) => ({ ...check, ...(intent ? { intent } : {}) }) as AcceptanceCheck,
            ),
          },
        },
        acceptance: { ...base.acceptance, checkBaselines: [checkBaseline(over)] },
      });
    };
    const sentCheck = (http: { calls: { name: string; params: unknown }[] }) =>
      (
        http.calls.filter((call) => call.name === 'revise_goal').at(-1)?.params as {
          plan: { acceptance: unknown[] };
        }
      ).plan.acceptance[0];
    const accepted = {
      revise_goal: () => ({ goalRunId: 'goal-1', revision: 2, status: 'accepted', hints: [] }),
    };

    it('要求保持 alone is a revision: the impact says so and the check is sent with it', async () => {
      const detail = held({ holdMayBeDeclared: true });
      const http = scriptedHttp(handlers(detail, workspace('p-alice', 'member'), accepted));
      renderPage(http);
      await openEditor();
      const select = screen.getByTestId('goal-plan-check-intent') as HTMLSelectElement;
      expect([...select.options].map((option) => option.textContent)).toEqual([
        '期望变化',
        '要求保持',
      ]);
      expect(select.value).toBe('change');
      expect(screen.getByText('开工前应当还不成立，做完才成立。')).toBeTruthy();
      fireEvent.change(select, { target: { value: 'hold' } });
      expect(screen.getByText('开工前就应当成立，做完仍然成立。')).toBeTruthy();
      const submit = screen.getByTestId('goal-plan-submit') as HTMLButtonElement;
      await waitFor(() => expect(submit.disabled).toBe(false));
      fireEvent.click(submit);
      const confirm = await screen.findByTestId('goal-plan-confirm');
      expect(within(confirm).getByTestId('confirm-impact').textContent).toContain(
        '验收检查 certs 从「期望变化」改成「要求保持」',
      );
      fireEvent.click(within(confirm).getByTestId('confirm-button'));
      await waitFor(() =>
        expect(http.calls.some((call) => call.name === 'revise_goal')).toBe(true),
      );
      expect(sentCheck(http)).toEqual({
        ...detail.planRevision.plan.acceptance?.[0],
        intent: 'hold',
      });
    });

    it('back to 期望变化 is sent as the check that says none; put back as it was, nothing has changed', async () => {
      const http = scriptedHttp(
        handlers(
          held({ intent: 'hold', status: 'unsatisfied' }, 'hold'),
          workspace('p-alice', 'member'),
          accepted,
        ),
      );
      renderPage(http);
      await openEditor();
      const select = screen.getByTestId('goal-plan-check-intent') as HTMLSelectElement;
      expect(select.value).toBe('hold');
      const submit = screen.getByTestId('goal-plan-submit') as HTMLButtonElement;
      fireEvent.change(select, { target: { value: 'change' } });
      await waitFor(() => expect(submit.disabled).toBe(false));
      fireEvent.change(select, { target: { value: 'hold' } });
      await waitFor(() => expect(submit.disabled).toBe(true));
      fireEvent.change(select, { target: { value: 'change' } });
      await send();
      await waitFor(() =>
        expect(http.calls.some((call) => call.name === 'revise_goal')).toBe(true),
      );
      expect(sentCheck(http)).toEqual(goalDetail().planRevision.plan.acceptance?.[0]);
    });

    it('a plan that acts is refused with nothing but 要求保持: warned at the choice, and the refusal reads in the reader’s words until something changes', async () => {
      const http = scriptedHttp(
        handlers(held({ holdMayBeDeclared: false }), workspace('p-alice', 'member'), {
          revise_goal: () => {
            throw new HttpError('capability_error', 'plan: invalid', 'invalid_params', {
              problems: [
                'acceptance[0] "certs": every check the platform makes says intent "hold", so none can tell whether the work was done, and step "apply" can act on something outside the platform — give at least one check that expects a change',
              ],
            });
          },
        }),
      );
      renderPage(http);
      await openEditor();
      const select = screen.getByTestId('goal-plan-check-intent');
      expect(select.closest('li, div')?.parentElement?.textContent).toContain(
        '所以改成「要求保持」会被拒绝',
      );
      fireEvent.change(select, { target: { value: 'hold' } });
      await send();
      const problem = await screen.findByTestId('goal-plan-acceptance-problem');
      expect(problem.textContent).toContain('步骤「apply」却会动手');
      expect(problem.textContent).not.toContain('intent');
      fireEvent.change(within(step('apply')).getByTestId('goal-plan-step-attempts'), {
        target: { value: '3' },
      });
      await waitFor(() => expect(screen.queryByTestId('goal-plan-acceptance-problem')).toBeNull());
    });

    it('of two checks that both hold already, one can say 要求保持: only the last that expects a change is warned of', async () => {
      const detail = held({ holdMayBeDeclared: false });
      const [certs] = detail.planRevision.plan.acceptance as [AcceptanceCheck];
      const http = scriptedHttp(
        handlers(
          {
            ...detail,
            planRevision: {
              ...detail.planRevision,
              plan: {
                ...detail.planRevision.plan,
                acceptance: [certs, { ...certs, key: 'site' } as AcceptanceCheck],
              },
            },
          },
          workspace('p-alice', 'member'),
        ),
      );
      renderPage(http);
      await openEditor();
      const checks = screen.getAllByTestId('goal-plan-check') as [HTMLElement, HTMLElement];
      const warned = () =>
        checks.map((check) => /这个计划会动手，[^。]*。/.exec(check.textContent ?? '')?.[0]);
      const say = (index: 0 | 1, value: 'change' | 'hold') =>
        fireEvent.change(within(checks[index]).getByTestId('goal-plan-check-intent'), {
          target: { value },
        });
      expect(warned()).toEqual([undefined, undefined]);
      say(0, 'hold');
      expect(warned()).toEqual([
        undefined,
        '这个计划会动手，没有别的检查期望变化，所以改成「要求保持」会被拒绝。',
      ]);
      say(1, 'hold');
      const refused = '这个计划会动手，现在没有一条检查期望变化，这样提交会被拒绝。';
      expect(warned()).toEqual([refused, refused]);
      say(0, 'change');
      expect(warned()).toEqual([
        '这个计划会动手，没有别的检查期望变化，所以改成「要求保持」会被拒绝。',
        undefined,
      ]);
    });

    it('is not asked on a goal an earlier release confirmed: nothing was looked at, nor will be', async () => {
      const detail = paused();
      const http = scriptedHttp(
        handlers(
          { ...detail, acceptance: { ...detail.acceptance, baselinesRequired: false } },
          workspace('p-alice', 'member'),
        ),
      );
      renderPage(http);
      await openEditor();
      expect(screen.getAllByTestId('goal-plan-check')).toHaveLength(1);
      expect(screen.queryByTestId('goal-plan-check-intent')).toBeNull();
    });
  });

  it('A3: the deliverable is picked from what the steps declare; changing it alone is a revision, and says so', async () => {
    const base = goalDetail();
    const contract = {
      type: 'object',
      properties: { report: { type: 'string' }, note: { type: 'string' }, n: { type: 'integer' } },
      required: ['report', 'n'],
    } as const;
    const detail = paused({
      planRevision: {
        ...base.planRevision,
        plan: {
          ...base.planRevision.plan,
          steps: base.planRevision.plan.steps.map((item) => ({ ...item, outputSchema: contract })),
          deliverable: { step: 'fetch', field: 'report' },
        } as GoalDetailWire['planRevision']['plan'],
      },
    });
    const http = scriptedHttp(
      handlers(detail, workspace('p-alice', 'member'), {
        revise_goal: () => ({ goalRunId: 'goal-1', revision: 2, status: 'accepted', hints: [] }),
      }),
    );
    renderPage(http);
    await openEditor();
    const select = screen.getByTestId('goal-plan-deliverable') as HTMLSelectElement;
    const named = (step: string) =>
      `步骤「${step}」的 ${detail.planRevision.plan.deliverable?.field}`;
    const texts = [...select.options].map((option) => option.textContent);
    expect(texts).toEqual(['不声明', named('fetch'), named('apply')]);
    expect(select.selectedOptions[0]?.textContent).toBe(named('fetch'));
    expect((screen.getByTestId('goal-plan-submit') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(select, { target: { value: select.options[2]?.value } });
    const submit = screen.getByTestId('goal-plan-submit') as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    const confirm = await screen.findByTestId('goal-plan-confirm');
    expect(confirm.textContent).toContain(`交付物从${named('fetch')} 改为${named('apply')}`);
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() => expect(http.calls.some((call) => call.name === 'revise_goal')).toBe(true));
    const sent = http.calls.find((call) => call.name === 'revise_goal')?.params as {
      plan: { deliverable?: unknown };
    };
    expect(sent.plan.deliverable).toEqual({ step: 'apply', field: 'report' });
  });

  it('S11 GO14 (UX P2-1 on #884): after a handoff pause, a new step makes the files again and the step reads its files instead', async () => {
    const base = goalDetail();
    const plan = base.planRevision.plan;
    const detail = paused({
      pauseReason: 'needs_decision',
      pausedBy: null,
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
        stepRun({ status: 'succeeded', attemptCount: 1, attempts: [] }),
        stepRun({
          id: 'sr-apply',
          stepKey: 'apply',
          status: 'ready',
          attemptCount: 0,
          attempts: [],
        }),
      ],
    });
    const http = scriptedHttp(
      handlers(detail, workspace('p-alice', 'member'), {
        revise_goal: () => ({
          goalRunId: 'goal-1',
          status: 'paused',
          changed: true,
          revision: 2,
          planRevisionId: 'rev-2',
          supersededStepRunIds: ['sr-apply'],
          createdStepRunIds: ['sr-fetch-2', 'sr-apply-2'],
          withdrawnActionRequestIds: [],
          releasedActionRequestIds: [],
          hints: [],
        }),
      }),
    );
    renderPage(http);
    await openEditor();
    const files = () => within(step('apply')).getByTestId('goal-plan-step-files-from');
    const option = (key: string) =>
      within(files())
        .queryAllByTestId('goal-plan-step-files-from-option')
        .find((input) => input.getAttribute('data-source-step') === key) as
        | HTMLInputElement
        | undefined;
    expect(option('fetch')?.checked).toBe(true);
    expect(step('apply').textContent).not.toContain('留下的文件保持不变');

    fireEvent.click(screen.getByTestId('goal-plan-add-step'));
    const added = screen.getAllByTestId('goal-plan-step').at(-1) as HTMLElement;
    fireEvent.change(within(added).getByTestId('goal-plan-step-key'), {
      target: { value: 'fetch-2' },
    });
    await waitFor(() =>
      expect(
        within(added)
          .getByTestId('goal-plan-step-worker')
          .querySelector(`option[value="${WORKER_ID}"]`),
      ).not.toBeNull(),
    );
    fireEvent.change(within(added).getByTestId('goal-plan-step-worker'), {
      target: { value: WORKER_ID },
    });
    fireEvent.change(within(added).getByTestId('goal-plan-step-version'), {
      target: { value: '2' },
    });
    // Only a step it comes after can be read: fetch-2 is offered once ticked there.
    expect(option('fetch-2')).toBeUndefined();
    const depends = within(step('apply')).getByTestId('goal-plan-step-depends');
    fireEvent.click(within(depends).getByLabelText('fetch-2'));
    fireEvent.click(option('fetch-2') as HTMLInputElement);
    // Unticking fetch there stops reading its files too.
    fireEvent.click(within(depends).getByLabelText('fetch'));
    expect(option('fetch')).toBeUndefined();
    expect(option('fetch-2')?.checked).toBe(true);

    fireEvent.change(screen.getByTestId('goal-plan-reason'), {
      target: { value: '重新取证书，apply 改读新的' },
    });
    // S11 GO15a: the confirm says what changed in the step it redefines.
    const submit = screen.getByTestId('goal-plan-submit') as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    const confirm = await screen.findByTestId('goal-plan-confirm');
    expect(within(confirm).getByTestId('confirm-impact').textContent).toContain(
      '改动 apply：前置步骤加上 fetch-2，去掉 fetch；改读 fetch-2 留下的文件（原来读 fetch）；按新定义重新开始',
    );
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(
        (
          http.calls.find((call) => call.name === 'revise_goal')?.params as {
            plan: GoalDetailWire['planRevision']['plan'];
          }
        ).plan.steps,
      ).toEqual([
        { key: 'fetch', worker: { definitionId: WORKER_ID, version: 2 }, input: { hosts: 3 } },
        {
          key: 'apply',
          worker: { definitionId: WORKER_ID, version: 2 },
          dependsOn: ['fetch-2'],
          maxAttempts: 2,
          filesFrom: ['fetch-2'],
        },
        { key: 'fetch-2', worker: { definitionId: WORKER_ID, version: 2 } },
      ]),
    );
  });

  it('leaves without sending anything', async () => {
    const http = scriptedHttp(handlers(paused(), workspace('p-alice', 'member')));
    renderPage(http);
    await openEditor();
    fireEvent.click(screen.getByTestId('goal-plan-cancel'));
    expect(screen.queryByTestId('goal-plan-editor')).toBeNull();
    expect(await screen.findByTestId('goal-op-revise')).toBeTruthy();
    expect(http.calls.some((call) => call.name === 'revise_goal')).toBe(false);
  });
});

describe('S11 GO15b: a step’s adjustments to its Worker, edited in the plan editor', () => {
  const directories: Record<string, (params: unknown) => unknown> = {
    get_worker_definition: (params) => ({
      id: WORKER_ID,
      version: (params as { version: number }).version,
      kind: 'worker',
      status: 'published',
      definition: {
        name: 'cert-worker',
        systemPrompt: 'You renew certificates.',
        skills: ['cert-rotation'],
        model: 'model-a',
        capabilities: ['get_task'],
      },
    }),
    list_skills: () => ({
      items: [
        {
          id: '55555555-5555-4555-8555-555555555555',
          version: 2,
          status: 'published',
          name: 'cert-rotation',
          description: '',
        },
        {
          id: '66666666-6666-4666-8666-666666666666',
          version: 1,
          status: 'published',
          name: 'audit',
          description: '',
        },
        {
          id: '77777777-7777-4777-8777-777777777777',
          version: 1,
          status: 'draft',
          name: 'renew-draft',
          description: '',
        },
        {
          id: '88888888-8888-4888-8888-888888888888',
          version: 3,
          status: 'deprecated',
          name: 'legacy-scan',
          description: '',
        },
      ],
    }),
    list_capability_names: () => ({
      items: [
        { name: 'get_task', mode: 'observe' },
        { name: 'propose_action', mode: 'propose' },
      ],
    }),
    list_models: () => ({
      items: [
        { id: 'model-a', provider: 'p', model: 'a' },
        { id: 'model-b', provider: 'p', model: 'b' },
        { id: 'model-c', provider: 'p', model: 'c' },
      ],
    }),
    get_agent_policy: () => ({
      workspaceId: 'ws-1',
      allowedModels: ['model-a', 'model-b'],
      defaultModel: null,
      memberCanEditProfile: true,
      maxPromptAddendumChars: 1000,
      allowedSkills: [],
      allowedGatekeepers: [],
      allowMemberAutoApproveLow: false,
      updatedAt: null,
      updatedBy: null,
    }),
  };
  const revised = {
    revise_goal: () => ({
      goalRunId: 'goal-1',
      status: 'paused',
      changed: true,
      revision: 2,
      planRevisionId: 'rev-2',
      supersededStepRunIds: ['sr-fetch'],
      createdStepRunIds: ['sr-fetch-2'],
      withdrawnActionRequestIds: [],
      releasedActionRequestIds: [],
      hints: [],
    }),
  };
  const withSpec = (spec: Record<string, unknown>) =>
    paused({
      planRevision: {
        ...goalDetail().planRevision,
        plan: {
          ...goalDetail().planRevision.plan,
          steps: [
            {
              key: 'fetch',
              worker: { definitionId: WORKER_ID, version: 2 },
              input: { hosts: 3 },
              spec,
            },
            ...goalDetail().planRevision.plan.steps.slice(1),
          ],
        },
      },
    });
  const sentSteps = (http: { calls: { name: string; params: unknown }[] }) =>
    (
      http.calls.find((call) => call.name === 'revise_goal')?.params as {
        plan: { steps: WorkerPlanStep[] };
      }
    ).plan.steps;
  const openSpec = async (element: HTMLElement) => {
    const section = within(element).getByTestId('goal-plan-step-spec') as HTMLDetailsElement;
    if (!section.open) {
      section.open = true;
      fireEvent(section, new Event('toggle'));
    }
    return within(element).findByTestId('goal-plan-spec-fields');
  };
  const inherit = (element: HTMLElement, field: string) =>
    within(element)
      .getAllByTestId('goal-plan-spec-inherit')
      .find((box) => box.getAttribute('data-field') === field) as HTMLInputElement;
  const option = (element: HTMLElement, testId: string, label: string) =>
    within(within(element).getByTestId(testId))
      .getAllByRole('checkbox')
      .find((box) => box.closest('label')?.textContent === label) as HTMLInputElement;

  it('starts closed on a step that sets nothing, and reads the directories only once opened', async () => {
    const http = scriptedHttp(
      handlers(paused(), workspace('p-alice', 'member'), { ...directories }),
    );
    renderPage(http);
    await openEditor();
    const fetch = step('fetch');
    const section = within(fetch).getByTestId('goal-plan-step-spec') as HTMLDetailsElement;
    expect(section.open).toBe(false);
    expect(within(fetch).getByTestId('goal-plan-step-spec-summary').textContent).toBe(
      '沿用 Worker 定义',
    );
    expect(http.calls.some((call) => call.name === 'list_skills')).toBe(false);
    await openSpec(fetch);
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'get_worker_definition')).toBe(true),
    );
  });

  it('picks each field from what it may be, starting from the definition, and sends the WorkerSpec', async () => {
    const http = scriptedHttp(
      handlers(paused(), workspace('p-alice', 'member'), { ...directories, ...revised }),
    );
    renderPage(http);
    await openEditor();
    const fetch = step('fetch');
    await openSpec(fetch);
    // Each field says what the definition version the step names has.
    await waitFor(() =>
      expect(
        within(fetch)
          .getAllByTestId('goal-plan-spec-base')
          .map((line) => line.textContent),
      ).toEqual([
        expect.stringMatching(/^定义：cert-rotation$/),
        '定义：不作用于任何门',
        expect.stringMatching(/^定义：\S+$/),
        expect.stringMatching(/^定义：model-a$/),
      ]),
    );
    // Unticking 沿用定义 starts from the definition's list; Skills on offer are the published ones
    // and a draft, said to be one, never one only deprecated.
    fireEvent.click(inherit(fetch, 'skills'));
    await waitFor(() =>
      expect(option(fetch, 'goal-plan-spec-skills', 'cert-rotation').checked).toBe(true),
    );
    const offered = within(within(fetch).getByTestId('goal-plan-spec-skills'))
      .getAllByRole('checkbox')
      .map((box) => box.closest('label')?.textContent);
    expect(offered).toEqual([
      'cert-rotation',
      'audit',
      'renew-draft（草稿：要有人批准试用，这一步才会开始）',
    ]);
    fireEvent.click(option(fetch, 'goal-plan-spec-skills', 'audit'));
    // Models: the catalog's that the workspace allows, the definition's said in the first option.
    const model = within(fetch).getByTestId('goal-plan-spec-model') as HTMLSelectElement;
    await waitFor(() =>
      expect([...model.options].map((item) => item.value)).toEqual(['', 'model-a', 'model-b']),
    );
    expect(model.options[0]?.textContent).toBe('沿用定义（model-a）');
    fireEvent.change(model, { target: { value: 'model-b' } });
    fireEvent.change(within(fetch).getByTestId('goal-plan-spec-token-budget'), {
      target: { value: '20000' },
    });
    expect(within(fetch).getByTestId('goal-plan-step-spec-summary').textContent).toBe(
      '调整了：Skill、模型、每次尝试的 Token 上限',
    );
    fireEvent.change(screen.getByTestId('goal-plan-reason'), { target: { value: '多做一次审计' } });
    const submit = screen.getByTestId('goal-plan-submit') as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    const confirm = await screen.findByTestId('goal-plan-confirm');
    expect(confirm.textContent).toMatch(/改动 fetch：.*模型设为 model-b（原来沿用 Worker 定义）/);
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(sentSteps(http)[0]).toEqual({
        key: 'fetch',
        worker: { definitionId: WORKER_ID, version: 2 },
        input: { hosts: 3 },
        spec: { skills: ['cert-rotation', 'audit'], model: 'model-b', tokenBudget: 20000 },
      }),
    );
  });

  it('clears every adjustment, and the step runs its Worker as it is', async () => {
    const http = scriptedHttp(
      handlers(
        withSpec({ instructions: 'Only the hosts.', observeScope: [GATE_ID] }),
        workspace('p-alice', 'member'),
        { ...directories, ...revised },
      ),
    );
    renderPage(http);
    await openEditor();
    const fetch = step('fetch');
    await within(fetch).findByTestId('goal-plan-spec-fields');
    expect(inherit(fetch, 'observeScope').checked).toBe(false);
    await waitFor(() =>
      expect(option(fetch, 'goal-plan-spec-observe-scope', 'cert-gate').checked).toBe(true),
    );
    fireEvent.click(within(fetch).getByTestId('goal-plan-spec-clear'));
    expect(within(fetch).getByTestId('goal-plan-step-spec-summary').textContent).toBe(
      '沿用 Worker 定义',
    );
    await send();
    // Left out of what is sent (`undefined` does not reach the wire).
    await waitFor(() => expect(sentSteps(http)[0]?.spec).toBeUndefined());
    expect(JSON.parse(JSON.stringify(sentSteps(http)[0]))).toEqual({
      key: 'fetch',
      worker: { definitionId: WORKER_ID, version: 2 },
      input: { hosts: 3 },
    });
  });

  it('keeps a masked responsibility left alone, and holds it once another adjustment changes', async () => {
    const spec = { instructions: 'Use token [redacted] only.', skills: ['cert-rotation'] };
    const http = scriptedHttp(
      handlers(withSpec(spec), workspace('p-alice', 'member'), { ...directories, ...revised }),
    );
    renderPage(http);
    await openEditor();
    const fetch = step('fetch');
    await within(fetch).findByTestId('goal-plan-spec-fields');
    expect(fetch.textContent).toContain('这里有遮蔽的原文：不改这一步对 Worker 的调整');
    const model = within(fetch).getByTestId('goal-plan-spec-model') as HTMLSelectElement;
    await waitFor(() => expect(model.options.length).toBe(3));
    fireEvent.change(model, { target: { value: 'model-b' } });
    expect(errorOf('goal-plan-spec-instructions')).toMatch(
      /^改了这一步对 Worker 的调整，这一段说明就按新写的算.*请把它重新写成不带凭据的说明。$/,
    );
    expect((screen.getByTestId('goal-plan-submit') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(model, { target: { value: '' } });
    expect(errorOf('goal-plan-spec-instructions')).toBe('');
    // Left as it is while the Worker's version changes, it is sent as read — the kernel keeps it.
    fireEvent.change(within(fetch).getByTestId('goal-plan-step-version'), {
      target: { value: '3' },
    });
    await send();
    await waitFor(() => expect(sentSteps(http)[0]?.spec).toBe(spec));
  });

  it('UX P2-1 on #889: unticking 沿用定义 starts from the Skills a run mounts now, and holds one with no usable version', async () => {
    const definition = directories.get_worker_definition as (params: unknown) => {
      definition: Record<string, unknown>;
    };
    const http = scriptedHttp(
      handlers(withSpec({ skills: ['ghost', 'audit'] }), workspace('p-alice', 'member'), {
        ...directories,
        ...revised,
        get_worker_definition: (params) => {
          const read = definition(params);
          return {
            ...read,
            definition: {
              ...read.definition,
              skills: ['cert-rotation', 'legacy-scan', 'renew-draft'],
            },
          };
        },
      }),
    );
    renderPage(http);
    await openEditor();
    // The other steps' sections share the one directory read.
    const fetch = step('fetch');
    await within(fetch).findByTestId('goal-plan-spec-fields');
    // A reference with no published version and no draft is kept, to untick, and says so.
    const ghost = '（已弃用或不在了：留着它这一步就不会开始，取消勾选）';
    await waitFor(() =>
      expect(option(fetch, 'goal-plan-spec-skills', `ghost${ghost}`).checked).toBe(true),
    );
    const skillsField = within(fetch)
      .getAllByTestId('goal-plan-spec-field')
      .find((element) => element.getAttribute('data-field') === 'skills') as HTMLElement;
    // Kept as read, it is the kernel's to hint: nothing holds the plan.
    expect(alerts(skillsField)).toBe('');
    const model = within(fetch).getByTestId('goal-plan-spec-model') as HTMLSelectElement;
    await waitFor(() => expect(model.options.length).toBe(3));
    fireEvent.change(model, { target: { value: 'model-b' } });
    // Sent as written, it would keep the step from starting: held on its field.
    expect(alerts(skillsField)).toMatch(/^ghost 已弃用或不在了：这一步点名它就不会开始。/);
    expect((screen.getByTestId('goal-plan-submit') as HTMLButtonElement).disabled).toBe(true);
    // Back to the definition: its line says which of its Skills a run would not mount.
    fireEvent.click(inherit(fetch, 'skills'));
    expect(alerts(skillsField)).toBe('');
    const skillsLine = within(fetch)
      .getAllByTestId('goal-plan-spec-base')
      .find((line) => line.getAttribute('data-field') === 'skills');
    expect(skillsLine?.textContent).toMatch(
      /^定义：cert-rotation、legacy-scan（已弃用或不在了，沿用时不装载）、renew-draft（只有草稿，沿用时不装载）$/,
    );
    // Unticked again, the list starts from what the definition mounts now — never the deprecated
    // one, nor the draft, which stays on offer to tick.
    fireEvent.click(inherit(fetch, 'skills'));
    const ticked = within(within(fetch).getByTestId('goal-plan-spec-skills'))
      .getAllByRole('checkbox')
      .filter((box) => (box as HTMLInputElement).checked)
      .map((box) => box.closest('label')?.textContent);
    expect(ticked).toEqual(['cert-rotation']);
    expect(
      option(fetch, 'goal-plan-spec-skills', 'renew-draft（草稿：要有人批准试用，这一步才会开始）')
        .checked,
    ).toBe(false);
    expect(alerts(skillsField)).toBe('');
    await send();
    await waitFor(() =>
      expect(sentSteps(http)[0]?.spec).toEqual({ skills: ['cert-rotation'], model: 'model-b' }),
    );
  });

  it('UX P3 on #889: the model says the definition’s, a chosen one’s health, and a list ticked empty what it means', async () => {
    const http = scriptedHttp(
      handlers(paused(), workspace('p-alice', 'member'), {
        ...directories,
        list_models: () => ({
          items: [
            {
              id: 'model-a',
              provider: 'p',
              model: 'a',
              health: { status: 'ok', testedAt: '2026-11-01T00:00:00.000Z' },
            },
            {
              id: 'model-b',
              provider: 'q',
              model: 'b',
              health: { status: 'tools_failed', testedAt: '2026-11-01T00:00:00.000Z' },
            },
          ],
        }),
      }),
    );
    renderPage(http);
    await openEditor();
    const fetch = step('fetch');
    await openSpec(fetch);
    const model = within(fetch).getByTestId('goal-plan-spec-model') as HTMLSelectElement;
    await waitFor(() => expect(model.options.length).toBe(3));
    expect(within(fetch).queryByTestId('goal-plan-spec-model-health')).toBeNull();
    fireEvent.change(model, { target: { value: 'model-b' } });
    expect(within(fetch).getByTestId('goal-plan-spec-model-health').textContent).toMatch(
      /^所选模型的供应商「q」/,
    );
    // Capabilities unticked to none: what that leaves the step with.
    fireEvent.click(inherit(fetch, 'capabilities'));
    await within(fetch).findByTestId('goal-plan-spec-capabilities');
    for (const box of within(within(fetch).getByTestId('goal-plan-spec-capabilities'))
      .getAllByRole('checkbox')
      .filter((item) => (item as HTMLInputElement).checked)) {
      fireEvent.click(box);
    }
    // A list set here with something ticked says nothing more.
    fireEvent.click(inherit(fetch, 'skills'));
    await waitFor(() =>
      expect(option(fetch, 'goal-plan-spec-skills', 'cert-rotation').checked).toBe(true),
    );
    const none = within(fetch)
      .getAllByTestId('goal-plan-spec-none')
      .map((note) => note.getAttribute('data-field'));
    expect(none).toEqual(['capabilities']);
  });

  it('says a step whose capabilities leave out 断言事实 writes no facts, the definition’s as its own, until it is ticked (legacy 1186)', async () => {
    const http = scriptedHttp(
      handlers(paused(), workspace('p-alice', 'member'), {
        ...directories,
        list_capability_names: () => ({
          items: [
            { name: 'get_object', mode: 'observe' },
            { name: 'assert_fact', mode: 'write' },
          ],
        }),
      }),
    );
    renderPage(http);
    await openEditor();
    const fetch = step('fetch');
    await openSpec(fetch);
    const line = () => within(fetch).queryByTestId('goal-step-facts')?.textContent;
    const none = '这一步不写事实：它的能力里没有「断言事实」，报告的事实不会进图谱。';
    // Still the definition's, whose list leaves it out.
    await waitFor(() => expect(line()).toBe(none));
    fireEvent.click(inherit(fetch, 'capabilities'));
    const picker = await within(fetch).findByTestId('goal-plan-spec-capabilities');
    const box = (name: RegExp) =>
      within(picker).getByRole('checkbox', { name }) as HTMLInputElement;
    expect(line()).toBe(none);
    fireEvent.click(box(/^断言事实/));
    expect(line()).toBeUndefined();
    // None ticked at all is a list too.
    for (const ticked of within(picker)
      .getAllByRole('checkbox')
      .filter((item) => (item as HTMLInputElement).checked)) {
      fireEvent.click(ticked);
    }
    expect(line()).toBe(none);
  });

  it('holds a token cap that is not a whole number above 0 on its field', async () => {
    const http = scriptedHttp(
      handlers(paused(), workspace('p-alice', 'member'), { ...directories }),
    );
    renderPage(http);
    await openEditor();
    const fetch = step('fetch');
    await openSpec(fetch);
    fireEvent.change(within(fetch).getByTestId('goal-plan-spec-token-budget'), {
      target: { value: '1.5' },
    });
    expect(errorOf('goal-plan-spec-token-budget')).toBe('填一个大于 0 的整数，或者清空。');
    expect((screen.getByTestId('goal-plan-submit') as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows what the kernel found in a WorkerSpec on the field it is about', async () => {
    let refusal: HttpError = new HttpError('capability_error', 'plan: invalid', 'invalid_params', {
      problems: [
        'step "fetch": spec: skills that are not there: "audit"',
        'step "fetch": spec: model — one the llm-proxy catalog does not offer: "model-b"',
      ],
    });
    const http = scriptedHttp(
      // A Skill the directory still lists, gone by the time the kernel checks it.
      handlers(withSpec({ skills: ['audit'] }), workspace('p-alice', 'member'), {
        ...directories,
        revise_goal: () => {
          throw refusal;
        },
      }),
    );
    renderPage(http);
    await openEditor();
    const fetch = step('fetch');
    await within(fetch).findByTestId('goal-plan-spec-fields');
    await waitFor(() => expect(option(fetch, 'goal-plan-spec-skills', 'audit').checked).toBe(true));
    const model = within(fetch).getByTestId('goal-plan-spec-model') as HTMLSelectElement;
    await waitFor(() => expect(model.options.length).toBe(3));
    fireEvent.change(model, { target: { value: 'model-b' } });
    await send();
    const field = (name: string) =>
      within(fetch)
        .getAllByTestId('goal-plan-spec-field')
        .find((element) => element.getAttribute('data-field') === name) as HTMLElement;
    await waitFor(() => expect(alerts(field('skills'))).toMatch(/skills that are not there/));
    expect(errorOf('goal-plan-spec-model')).toMatch(/llm-proxy catalog does not offer/);
    expect(within(fetch).queryByTestId('goal-plan-step-problem')).toBeNull();

    // A credential in its responsibility lands there, with how to write it instead.
    refusal = new HttpError('capability_error', 'plan: refused', 'credentials_in_text', {
      field: 'plan.steps.0.spec.instructions',
      suspectedSecretValues: 1,
    });
    fireEvent.click(option(fetch, 'goal-plan-spec-skills', 'audit'));
    fireEvent.change(within(fetch).getByTestId('goal-plan-spec-instructions'), {
      target: { value: 'password=not-a-real-value' },
    });
    await send();
    await waitFor(() =>
      expect(errorOf('goal-plan-spec-instructions')).toMatch(/用 deploy 账号的令牌/),
    );
  });
});

describe('S11 GO18b: an independent review, edited in the plan editor', () => {
  const models: Record<string, (params: unknown) => unknown> = {
    list_models: () => ({
      items: [
        { id: 'model-a', provider: 'p', model: 'a' },
        { id: 'model-b', provider: 'p', model: 'b' },
        { id: 'model-c', provider: 'p', model: 'c' },
      ],
    }),
    get_agent_policy: () => ({
      workspaceId: 'ws-1',
      allowedModels: ['model-a', 'model-b'],
      defaultModel: null,
      memberCanEditProfile: true,
      maxPromptAddendumChars: 1000,
      allowedSkills: [],
      allowedGatekeepers: [],
      allowMemberAutoApproveLow: false,
      updatedAt: null,
      updatedBy: null,
    }),
  };
  const revised = {
    revise_goal: () => ({
      goalRunId: 'goal-1',
      status: 'paused',
      changed: true,
      revision: 2,
      planRevisionId: 'rev-2',
      supersededStepRunIds: [],
      createdStepRunIds: [],
      withdrawnActionRequestIds: [],
      releasedActionRequestIds: [],
      hints: [],
    }),
  };
  const REVIEW = {
    kind: 'review' as const,
    key: 'quality',
    subjects: ['apply'],
    criteria: [
      { key: 'complete', description: 'Every expiring certificate is renewed', weight: 3 },
      { key: 'clear', description: 'The report says what changed on each host', weight: 1 },
    ],
    passAt: 75,
    model: 'model-a',
  };
  /** The plan with a review of `apply`, which sets `model-a` for its Worker. */
  const reviewed = () => {
    const base = goalDetail().planRevision;
    return paused({
      planRevision: {
        ...base,
        plan: {
          steps: base.plan.steps.map((item) =>
            item.key === 'apply' ? { ...item, spec: { model: 'model-a' } } : item,
          ),
          acceptance: [...(base.plan.acceptance ?? []), REVIEW],
        },
      },
    });
  };
  const sentAcceptance = (http: { calls: { name: string; params: unknown }[] }) =>
    (
      http.calls.find((call) => call.name === 'revise_goal')?.params as {
        plan: GoalDetailWire['planRevision']['plan'];
      }
    ).plan.acceptance;
  const reviewCheck = () =>
    screen
      .getAllByTestId('goal-plan-check')
      .find((element) => within(element).queryByTestId('goal-plan-review')) as HTMLElement;
  const subject = (element: HTMLElement, key: string) =>
    within(within(element).getByTestId('goal-plan-review-subjects'))
      .getAllByRole('checkbox')
      .find((box) => box.closest('label')?.textContent === key) as HTMLInputElement;

  it('adds a review with nothing typed but what each criterion asks, and sends it', async () => {
    const http = scriptedHttp(
      handlers(paused(), workspace('p-alice', 'member'), { ...models, ...revised }),
    );
    renderPage(http);
    await openEditor();
    fireEvent.click(screen.getByTestId('goal-plan-add-review'));
    const check = reviewCheck();
    // The first thing to write takes the focus: the first criterion.
    expect(document.activeElement).toBe(
      within(check).getByTestId('goal-plan-review-criterion-description'),
    );
    // What the plan ends with is ticked; every step of the plan may be.
    expect(subject(check, 'apply').checked).toBe(true);
    expect(subject(check, 'fetch').checked).toBe(false);
    // Not the requester's confirmation: that one is still offered.
    expect(screen.getByTestId('goal-plan-add-confirm')).toBeTruthy();
    expect(alerts(check)).toMatch(/写上这条标准/);

    fireEvent.click(subject(check, 'fetch'));
    fireEvent.change(within(check).getByTestId('goal-plan-review-criterion-description'), {
      target: { value: 'Every expiring certificate is renewed' },
    });
    fireEvent.click(within(check).getByTestId('goal-plan-review-add-criterion'));
    const criteria = within(check).getAllByTestId('goal-plan-review-criterion');
    expect(criteria).toHaveLength(2);
    expect(criteria.map((element) => element.getAttribute('data-criterion'))).toEqual(['c1', 'c2']);
    const second = criteria[1] as HTMLElement;
    expect(second.contains(document.activeElement)).toBe(true);
    fireEvent.change(within(second).getByTestId('goal-plan-review-criterion-description'), {
      target: { value: 'The report says what changed on each host' },
    });
    const weights = within(check).getAllByTestId(
      'goal-plan-review-criterion-weight',
    ) as HTMLSelectElement[];
    expect([...(weights[0] as HTMLSelectElement).options].map((option) => option.value)).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
    ]);
    fireEvent.change(weights[0] as HTMLSelectElement, { target: { value: '3' } });
    const passAt = within(check).getByTestId('goal-plan-review-pass-at') as HTMLSelectElement;
    expect(passAt.value).toBe('75');
    fireEvent.change(passAt, { target: { value: '80' } });
    // The line in points, with these weights: 4 × (3 + 1) = 16, 80% of it is 13 (rounded up).
    expect(within(check).getByText(/至少 13 分（满分 16 的 80%）算通过/)).toBeTruthy();
    // The models the catalog offers and the workspace allows; the requester's by default.
    const model = within(check).getByTestId('goal-plan-review-model') as HTMLSelectElement;
    await waitFor(() =>
      expect([...model.options].map((option) => option.value)).toEqual(['', 'model-a', 'model-b']),
    );
    expect(model.value).toBe('');
    // Neither side names a model: they may well be the same one.
    expect(within(check).getByTestId('goal-plan-review-model-note').textContent).toMatch(
      /可能用同一个模型/,
    );
    fireEvent.change(model, { target: { value: 'model-b' } });
    expect(within(check).getByTestId('goal-plan-review-model-note').textContent).toMatch(
      /可能用同一个模型/,
    );
    expect(within(check).getByTestId('goal-plan-review-proxy').textContent).toMatch(/代理指标/);
    expect(alerts(check)).toBe('');

    await send();
    await waitFor(() =>
      expect(sentAcceptance(http)).toEqual([
        goalDetail().planRevision.plan.acceptance?.[0],
        {
          kind: 'review',
          key: 'review',
          // In the plan's order (fetch, then apply), not the order they were ticked in.
          subjects: ['fetch', 'apply'],
          criteria: [
            { key: 'c1', description: 'Every expiring certificate is renewed', weight: 3 },
            { key: 'c2', description: 'The report says what changed on each host', weight: 1 },
          ],
          passAt: 80,
          model: 'model-b',
        },
      ]),
    );
  });

  it('a review of the plan reads as it is, rides along untouched, and says when it would score its own step’s work', async () => {
    const http = scriptedHttp(
      handlers(reviewed(), workspace('p-alice', 'member'), { ...models, ...revised }),
    );
    renderPage(http);
    await openEditor();
    const check = reviewCheck();
    expect(check.getAttribute('data-check-key')).toBe('quality');
    expect(subject(check, 'apply').checked).toBe(true);
    expect(
      within(check)
        .getAllByTestId('goal-plan-review-criterion-description')
        .map((element) => (element as HTMLTextAreaElement).value),
    ).toEqual([
      'Every expiring certificate is renewed',
      'The report says what changed on each host',
    ]);
    await waitFor(() =>
      expect((within(check).getByTestId('goal-plan-review-model') as HTMLSelectElement).value).toBe(
        'model-a',
      ),
    );
    // `apply` sets model-a too: a model scoring its own work.
    expect(within(check).getByTestId('goal-plan-review-model-note').textContent).toMatch(
      /和被评步骤的一样.*可以给评审换一个模型/,
    );
    fireEvent.change(within(check).getByTestId('goal-plan-review-model'), {
      target: { value: 'model-b' },
    });
    // Every reviewed step sets another model: nothing to say.
    expect(within(check).queryByTestId('goal-plan-review-model-note')).toBeNull();
    fireEvent.change(within(check).getByTestId('goal-plan-review-model'), {
      target: { value: 'model-a' },
    });

    // Changed elsewhere, the review goes back as the plan has it.
    fireEvent.change(within(step('apply')).getByTestId('goal-plan-step-version'), {
      target: { value: '3' },
    });
    await send();
    await waitFor(() => expect(sentAcceptance(http)?.[1]).toEqual(REVIEW));
  });

  it('takes a criterion out, keeps the last one, and shows the kernel’s word on the field it names', async () => {
    const http = scriptedHttp(
      handlers(reviewed(), workspace('p-alice', 'member'), {
        ...models,
        revise_goal: () => {
          throw new HttpError('capability_error', 'plan: invalid', 'invalid_params', {
            problems: [
              'acceptance[1] "quality": criteria[0] "complete": the description looks like it carries a credential (1 suspected) — a plan does not carry credentials',
              'acceptance[1] "quality": model — one this workspace does not allow: "model-a"',
            ],
          });
        },
      }),
    );
    renderPage(http);
    await openEditor();
    const check = reviewCheck();
    const [, clear] = within(check).getAllByTestId('goal-plan-review-criterion') as [
      HTMLElement,
      HTMLElement,
    ];
    fireEvent.click(within(clear).getByTestId('goal-plan-review-criterion-remove'));
    const left = within(check).getAllByTestId('goal-plan-review-criterion');
    expect(left.map((element) => element.getAttribute('data-criterion'))).toEqual(['complete']);
    // Gone: focus to what is left.
    expect(left[0]?.contains(document.activeElement)).toBe(true);
    // The last criterion cannot go: a review scores something.
    expect(within(check).queryByTestId('goal-plan-review-criterion-remove')).toBeNull();
    // Leaves the plan as it is: 'quality' still passes at 75%, now 9 of 12.
    expect(within(check).getByText(/至少 9 分（满分 12 的 75%）算通过/)).toBeTruthy();

    await send();
    await waitFor(() =>
      expect(errorOf('goal-plan-review-criterion-description')).toMatch(/carries a credential/),
    );
    expect(errorOf('goal-plan-review-model')).toMatch(/does not allow/);
  });

  it('says so when the model catalog cannot be read, and reads it again on asking', async () => {
    let offline = true;
    const http = scriptedHttp(
      handlers(paused(), workspace('p-alice', 'member'), {
        ...models,
        list_models: (params) => {
          if (offline) throw new HttpError('capability_error', 'catalog down', 'internal', {});
          return models.list_models?.(params);
        },
      }),
    );
    renderPage(http);
    await openEditor();
    fireEvent.click(screen.getByTestId('goal-plan-add-review'));
    const check = reviewCheck();
    const note = await within(check).findByTestId('goal-plan-review-models-error');
    expect(note.textContent).toContain('读不到模型目录');
    // The usual "pick from the catalog" hint would contradict it: gone while the catalog is out.
    expect(check.textContent).not.toContain('从模型目录里这个工作区允许的模型中选');
    // The requester's model is still there to pick.
    expect((within(check).getByTestId('goal-plan-review-model') as HTMLSelectElement).value).toBe(
      '',
    );
    offline = false;
    fireEvent.click(within(note).getByRole('button', { name: '重新读取' }));
    await waitFor(() =>
      expect(within(check).queryByTestId('goal-plan-review-models-error')).toBeNull(),
    );
    expect(
      [...(within(check).getByTestId('goal-plan-review-model') as HTMLSelectElement).options].map(
        (option) => option.value,
      ),
    ).toEqual(['', 'model-a', 'model-b']);
    expect(check.textContent).toContain('从模型目录里这个工作区允许的模型中选');
  });

  it('removes a new review and gives the focus back to 加一条独立评审, which goes at the plan’s limit', async () => {
    const http = scriptedHttp(handlers(paused(), workspace('p-alice', 'member'), models));
    renderPage(http);
    await openEditor();
    const add = () => screen.queryByTestId('goal-plan-add-review');
    fireEvent.click(add() as HTMLElement);
    fireEvent.click(within(reviewCheck()).getByTestId('goal-plan-check-remove'));
    expect(document.activeElement).toBe(add());
    for (let n = 0; n < 4; n += 1) fireEvent.click(add() as HTMLElement);
    expect(add()).toBeNull();
    expect(
      screen
        .getAllByTestId('goal-plan-check')
        .map((element) => element.getAttribute('data-check-key')),
    ).toEqual(['certs', 'review', 'review-2', 'review-3', 'review-4']);
  });
});

describe('checkpoints in the plan editor (GO19a-2)', () => {
  const GO: ApprovalPlanStep = {
    key: 'go',
    kind: 'approval',
    prompt: '新证书对吗？',
    approver: { kind: 'requester' },
    dependsOn: ['fetch'],
  };
  const revised = () => ({
    goalRunId: 'goal-1',
    status: 'paused',
    changed: true,
    revision: 2,
    planRevisionId: 'rev-2',
    supersededStepRunIds: [],
    createdStepRunIds: [],
    withdrawnActionRequestIds: [],
    releasedActionRequestIds: [],
    hints: [],
  });
  const sentPlan = (http: ReturnType<typeof scriptedHttp>) =>
    (http.calls.find((call) => call.name === 'revise_goal')?.params as
      | { plan: GoalDetailWire['planRevision']['plan']; budget?: unknown }
      | undefined) ?? null;
  /** `fetch` done, `go` where `status` says, `apply` waiting for it. */
  const withCheckpoint = (status: 'waiting' | 'failed' | 'succeeded') => {
    const base = paused();
    const [fetch, apply] = base.planRevision.plan.steps as [WorkerPlanStep, WorkerPlanStep];
    return paused({
      planRevision: {
        ...base.planRevision,
        plan: { steps: [fetch, GO, { ...apply, dependsOn: ['go'] }] },
      },
      steps: [
        stepRun({ status: 'succeeded' }),
        stepRun({
          id: 'sr-go',
          stepKey: 'go',
          kind: 'approval',
          status,
          attemptCount: 1,
          attempts: [],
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
  };

  it('says how a checkpoint stands in a checkpoint’s words, as the goal page does', async () => {
    const goal = withCheckpoint('failed');
    const approval = stepApproval({ status: 'expired', mayDecide: false });
    const http = scriptedHttp(
      handlers(
        {
          ...goal,
          steps: goal.steps.map((run) => (run.stepKey === 'go' ? { ...run, approval } : run)),
        },
        workspace('p-alice', 'member'),
      ),
    );
    renderPage(http);
    await openEditor();
    expect(step('go').querySelector('.chip[data-status]')?.textContent).toBe('已过期');
  });

  it('adds one before a step: the question typed, who decides and the wait picked, the goal given the time', async () => {
    const http = scriptedHttp(
      handlers(paused(), workspace('p-alice', 'member'), { revise_goal: revised }),
    );
    renderPage(http);
    await openEditor();
    fireEvent.click(screen.getByTestId('goal-plan-add-checkpoint'));
    const added = step('checkpoint');
    const prompt = within(added).getByTestId('goal-plan-checkpoint-prompt') as HTMLTextAreaElement;
    // What it asks is the first thing to write.
    await waitFor(() => expect(document.activeElement).toBe(prompt));
    expect(errorOf('goal-plan-checkpoint-prompt')).toBe('写上要问什么。');
    expect((screen.getByTestId('goal-plan-submit') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(prompt, { target: { value: '新证书对吗？\n看指纹。' } });
    expect(added.textContent).toContain('你在目标页上回答');

    fireEvent.click(within(added).getByTestId('goal-plan-checkpoint-by-gate'));
    expect(added.textContent).toContain(
      '决定的人不一定看得到前面步骤的结果，要对方判断的内容请写进问题里',
    );
    expect(errorOf('goal-plan-checkpoint-gate')).toBe('选一道门。');
    const gate = within(added).getByTestId('goal-plan-checkpoint-gate') as HTMLSelectElement;
    await waitFor(() => expect([...gate.options].map((o) => o.value)).toContain(GATE_ID));
    fireEvent.change(gate, { target: { value: GATE_ID } });
    fireEvent.click(within(added).getByTestId('goal-plan-checkpoint-requester-too'));
    fireEvent.change(within(added).getByTestId('goal-plan-checkpoint-wait'), {
      target: { value: String(4 * 3600) },
    });

    // After fetch, before apply.
    const comesAfter = (key: string, other: string) =>
      fireEvent.click(
        within(within(step(key)).getByTestId('goal-plan-step-depends')).getByLabelText(other),
      );
    expect(within(added).getByTestId('goal-plan-checkpoint-holds-nothing')).toBeTruthy();
    comesAfter('checkpoint', 'fetch');
    comesAfter('apply', 'checkpoint');
    expect(within(added).queryByTestId('goal-plan-checkpoint-holds-nothing')).toBeNull();
    // It leaves no file for the step after it to read.
    expect(
      within(step('apply'))
        .queryAllByTestId('goal-plan-step-files-from-option')
        .map((option) => option.getAttribute('data-source-step')),
    ).not.toContain('checkpoint');

    // Four hours of waiting against the goal's two: raised in one press, by as much.
    const minutes = screen.getByTestId('goal-plan-budget-maxWallClockSeconds') as HTMLInputElement;
    expect(minutes.value).toBe('120');
    expect(screen.getByTestId('goal-plan-checkpoint-wait-over').textContent).toContain(
      '最多可能等 4 小时，目标的用时只剩',
    );
    fireEvent.click(screen.getByTestId('goal-plan-raise-wall-clock'));
    expect(minutes.value).toBe('360');
    expect(screen.queryByTestId('goal-plan-checkpoint-wait-over')).toBeNull();

    fireEvent.click(screen.getByTestId('goal-plan-submit'));
    const confirm = await screen.findByTestId('goal-plan-confirm');
    expect(within(confirm).getByTestId('confirm-impact').textContent).toContain(
      '检查点 checkpoint 会问「新证书对吗？ 看指纹。」，由能审批门「cert-gate」动作的人（你有这个权限的话也算）决定，最多等 4 小时',
    );
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() => expect(sentPlan(http)).not.toBeNull());
    expect(sentPlan(http)?.plan.steps).toEqual([
      expect.objectContaining({ key: 'fetch' }),
      expect.objectContaining({
        key: 'apply',
        dependsOn: expect.arrayContaining(['fetch', 'checkpoint']),
      }),
      {
        key: 'checkpoint',
        kind: 'approval',
        prompt: '新证书对吗？\n看指纹。',
        approver: { kind: 'gate', gatekeeperId: GATE_ID, requesterMayDecide: true },
        timeoutSeconds: 4 * 3600,
        dependsOn: ['fetch'],
      },
    ]);
    expect(sentPlan(http)?.budget).toMatchObject({ maxWallClockSeconds: 6 * 3600 });
  });

  it('says the checkpoints may outlast what is left of the goal, not only its whole limit', async () => {
    const goal = withCheckpoint('waiting');
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const [fetch, go, apply] = goal.steps;
    const running = {
      ...goal,
      // A day in all, twenty-three hours of it gone; `go` may wait for two more.
      confirmedAt: ago(23 * 60),
      budget: { ...goal.budget, maxWallClockSeconds: 86_400 },
      steps: [fetch, { ...go, approval: stepApproval({ expiresAt: ago(-120) }) }, apply],
    } as GoalDetailWire;
    renderPage(scriptedHttp(handlers(running, workspace('p-alice', 'member'))));
    await openEditor();
    const over = await screen.findByTestId('goal-plan-checkpoint-wait-over');
    expect(over.textContent).toMatch(
      /最多可能等 (2 小时|1 小时 59 分)，目标的用时只剩 (1 小时|59 分钟)。/,
    );
    fireEvent.click(screen.getByTestId('goal-plan-raise-wall-clock'));
    const minutes = screen.getByTestId('goal-plan-budget-maxWallClockSeconds') as HTMLInputElement;
    expect(minutes.value).toBe(String(26 * 60));
    expect(screen.queryByTestId('goal-plan-checkpoint-wait-over')).toBeNull();
    expect(document.activeElement).toBe(minutes);
    fireEvent.change(minutes, { target: { value: '600' } });
    expect(screen.getByTestId('goal-plan-checkpoint-wait-over').textContent).toContain(
      '目标的用时已经用完',
    );
  });

  it('one that waits: changing it withdraws the question, and there is no work to let finish', async () => {
    const http = scriptedHttp(
      handlers(withCheckpoint('waiting'), workspace('p-alice', 'member'), { revise_goal: revised }),
    );
    renderPage(http);
    await openEditor();
    const go = step('go');
    expect(within(go).getByTestId('goal-step-kind').textContent).toBe('检查点');
    expect(within(go).getByTestId('goal-plan-checkpoint-asked').textContent).toContain(
      '现在的问题会撤回',
    );
    expect(within(go).queryByTestId('goal-plan-step-worker')).toBeNull();
    fireEvent.change(within(go).getByTestId('goal-plan-checkpoint-prompt'), {
      target: { value: '能换吗？' },
    });
    expect(screen.queryByTestId('goal-plan-removal')).toBeNull();
    fireEvent.click(screen.getByTestId('goal-plan-submit'));
    const confirm = await screen.findByTestId('goal-plan-confirm');
    const impact = within(confirm).getByTestId('confirm-impact').textContent;
    expect(impact).toContain(
      '改动 go：改问「能换吗？」（原来问「新证书对吗？」）；在等的决定会撤回，再按新的问',
    );
    expect(impact).not.toContain('重新开始');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() => expect(sentPlan(http)).not.toBeNull());
    expect(sentPlan(http)?.plan.steps[1]).toEqual({ ...GO, prompt: '能换吗？' });
  });

  it('one that did not pass may be asked otherwise; one that has its answer may only go', async () => {
    renderPage(scriptedHttp(handlers(withCheckpoint('failed'), workspace('p-alice', 'member'))));
    await openEditor();
    expect(within(step('go')).getByTestId('goal-plan-checkpoint-asked').textContent).toContain(
      '不改，就要在目标页点「再问一次」',
    );
    expect(within(step('go')).getByTestId('goal-plan-checkpoint-prompt')).toBeTruthy();
    cleanup();

    renderPage(scriptedHttp(handlers(withCheckpoint('succeeded'), workspace('p-alice', 'member'))));
    await openEditor();
    expect(step('go').textContent).toContain('这个检查点已经有了结果，不能再改');
    expect(within(step('go')).queryByTestId('goal-plan-checkpoint-prompt')).toBeNull();
    expect(within(step('go')).getByTestId('goal-plan-step-remove')).toBeTruthy();
  });

  it('a question the kernel refuses says so on the question', async () => {
    const http = scriptedHttp(
      handlers(withCheckpoint('failed'), workspace('p-alice', 'member'), {
        revise_goal: () => {
          throw new HttpError('capability_error', 'invalid plan', 'invalid_params', {
            problems: ['step "go": the prompt looks like it carries a credential (1 suspected)'],
          });
        },
      }),
    );
    renderPage(http);
    await openEditor();
    fireEvent.change(within(step('go')).getByTestId('goal-plan-checkpoint-prompt'), {
      target: { value: '能换吗？' },
    });
    await send();
    await waitFor(() =>
      expect(errorOf('goal-plan-checkpoint-prompt')).toContain('carries a credential'),
    );
  });
});

describe('actions in the plan editor (GO19b)', () => {
  const DIGEST = `sha256:${'a'.repeat(64)}`;
  const ACT: OperationPlanStep = {
    key: 'act',
    kind: 'operation',
    operation: { gatekeeperId: GATE_ID, name: 'cert.replace', digest: DIGEST },
    params: { host: 'web-1' },
    bindings: [{ to: 'serial', from: 'fetch', path: 'serial' }],
    dependsOn: ['fetch'],
  };
  const revised = (supersededStepRunIds: string[] = []) => ({
    goalRunId: 'goal-1',
    status: 'paused',
    changed: true,
    revision: 2,
    planRevisionId: 'rev-2',
    supersededStepRunIds,
    createdStepRunIds: [],
    withdrawnActionRequestIds: [],
    releasedActionRequestIds: [],
    hints: [],
  });
  const operation = (name: string, mode: 'observe' | 'execute') => ({
    id: `op-${name}`,
    name,
    version: 1,
    status: 'published',
    mode,
    blastRadius: 'low',
    params: [
      { name: 'host', type: 'string', required: true },
      { name: 'serial', type: 'string', required: true },
      { name: 'force', type: 'boolean', required: false },
    ],
  });
  const OPERATIONS = [
    operation('cert.list', 'observe'),
    operation('cert.replace', 'execute'),
    operation('cert.revoke', 'execute'),
  ];
  const withAction = (
    run: Partial<StepRunWire> = {},
    hints: GoalDetailWire['planRevision']['hints'] = [],
  ) => {
    const base = paused();
    const [fetch, apply] = base.planRevision.plan.steps as [WorkerPlanStep, WorkerPlanStep];
    return paused({
      planRevision: {
        ...base.planRevision,
        hints,
        plan: { steps: [fetch, ACT, { ...apply, dependsOn: ['act'] }] },
      },
      steps: [
        stepRun({ status: 'succeeded' }),
        stepRun({
          id: 'sr-act',
          stepKey: 'act',
          kind: 'operation',
          status: 'pending',
          attemptCount: 0,
          attempts: [],
          ...run,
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
  };
  const action = (
    status: StepRunWire['actions'][number]['status'],
  ): StepRunWire['actions'][number] => ({
    actionRequestId: 'ar-1',
    status,
    failureKind: null,
    failureCode: null,
    reconciliation: null,
  });
  const open = async (
    goal: GoalDetailWire,
    extra: Record<string, (params: unknown) => unknown> = {},
  ) => {
    const http = scriptedHttp(
      handlers(goal, workspace('p-alice', 'member'), {
        list_operations: () => ({ items: OPERATIONS }),
        revise_goal: () => revised(),
        ...extra,
      }),
    );
    renderPage(http);
    await openEditor();
    return http;
  };
  const sentSteps = (http: ReturnType<typeof scriptedHttp>) =>
    (
      http.calls.find((call) => call.name === 'revise_goal')?.params as
        | { plan: GoalDetailWire['planRevision']['plan'] }
        | undefined
    )?.plan.steps;
  const impact = async () => {
    const submit = screen.getByTestId('goal-plan-submit') as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    return (await screen.findByTestId('confirm-impact')).textContent ?? '';
  };
  const confirm = () =>
    fireEvent.click(within(screen.getByTestId('goal-plan-confirm')).getByTestId('confirm-button'));
  /** Once the gate's actions are read, an action's params are fields. */
  const param = (key: string, name: string) =>
    waitFor(() => {
      const field = step(key).querySelector(`[id$="-params-param-${name}"]`);
      expect(field).not.toBeNull();
      return field as HTMLInputElement;
    });

  it('adds one: the gate and an action that changes something picked, its params filled in, the confirm says what it runs', async () => {
    const http = await open(paused());
    fireEvent.click(screen.getByTestId('goal-plan-add-action'));
    const added = step('action');
    expect(added.textContent).toContain('新动作');
    expect(within(added).queryByTestId('goal-plan-step-worker')).toBeNull();
    const submit = screen.getByTestId('goal-plan-submit') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    const gate = added.querySelector('[id$="-gatekeeper"]') as HTMLSelectElement;
    await waitFor(() => expect([...gate.options].map((o) => o.value)).toContain(GATE_ID));
    fireEvent.change(gate, { target: { value: GATE_ID } });
    const picker = await within(added).findByTestId('goal-plan-action-operation');
    fireEvent.focus(picker);
    fireEvent.change(picker, { target: { value: 'cert' } });
    const options = await screen.findAllByRole('option');
    // One that only reads is no step of a plan.
    expect(options.map((option) => option.textContent).join()).not.toContain('cert.list');
    fireEvent.click(options.find((o) => o.textContent?.includes('cert.replace')) as HTMLElement);

    const host = await param('action', 'host');
    // The two params the action asks for hold the send until they are filled in.
    expect(submit.disabled).toBe(true);
    fireEvent.change(host, { target: { value: 'web-1' } });
    fireEvent.change(await param('action', 'serial'), { target: { value: '01AB' } });
    expect(await impact()).toContain(
      '步骤 action 会在门「cert-gate」上执行 cert.replace，参数 {"host":"web-1","serial":"01AB"}',
    );
    confirm();
    await waitFor(() => expect(sentSteps(http)).toBeDefined());
    expect(sentSteps(http)?.at(-1)).toEqual({
      key: 'action',
      kind: 'operation',
      operation: { gatekeeperId: GATE_ID, name: 'cert.replace' },
      params: { host: 'web-1', serial: '01AB' },
    });
  });

  it('left alone it goes back as it is; a param changed is named with its values, the definition kept', async () => {
    const http = await open(withAction());
    expect(within(step('act')).getByTestId('goal-step-kind').textContent).toBe('动作步');
    // Not asked for yet: there is nothing to say of it.
    expect(within(step('act')).queryByTestId('goal-plan-step-restart')).toBeNull();
    // `serial` comes from a step: nothing to fill in there.
    const host = await param('act', 'host');
    expect((screen.getByTestId('goal-plan-submit') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(host, { target: { value: 'web-2' } });
    const said = await impact();
    expect(said).toContain('改动 act：参数 host："web-1" → "web-2"；轮到它时按新的发起');
    expect(said).not.toContain('重新开始');
    confirm();
    await waitFor(() => expect(sentSteps(http)).toBeDefined());
    expect(sentSteps(http)?.[1]).toEqual({ ...ACT, params: { host: 'web-2' } });
  });

  it('a value it takes from a step says so in its place, with nothing to fill in, until the person takes it over', async () => {
    await open(withAction());
    await param('act', 'host');
    expect(step('act').querySelector('[id$="-params-param-serial"]')).toBeNull();
    expect(within(step('act')).getByTestId('goal-plan-action-params-taken').textContent).toContain(
      'serial轮到它时取自步骤 fetch 输出的 serial，这里不用填。',
    );
    const drop = within(step('act')).getByTestId('goal-plan-action-binding-drop');
    drop.focus();
    fireEvent.click(drop);
    expect(within(step('act')).queryByTestId('goal-plan-action-binding')).toBeNull();
    const submit = screen.getByTestId('goal-plan-submit') as HTMLButtonElement;
    // Now it is the person's to give, and the keyboard is there already.
    const serial = await param('act', 'serial');
    await waitFor(() => expect(document.activeElement).toBe(serial));
    await waitFor(() => expect(submit.disabled).toBe(true));
    fireEvent.change(await param('act', 'serial'), { target: { value: '01AB' } });
    expect(await impact()).toContain('加上参数 serial："01AB"');
  });

  it('written as JSON, a value where a step’s result goes is refused in plain words', async () => {
    await open(withAction());
    await param('act', 'host');
    fireEvent.click(within(step('act')).getByTestId('goal-plan-action-params-to-json'));
    expect(within(step('act')).getByTestId('goal-plan-action-params-taken').textContent).toMatch(
      /取自步骤 fetch/,
    );
    fireEvent.change(within(step('act')).getByTestId('goal-plan-action-params'), {
      target: { value: '{"host":"web-1","serial":"01AB"}' },
    });
    expect(alerts(step('act'))).toContain('serial 取自前面步骤的结果，参数里又写了值');
    // Nor is it called a param the action does not declare; one that is not declared is.
    const jsonOnly = () =>
      within(step('act')).queryByTestId('goal-plan-action-params-json-only') !== null;
    expect(jsonOnly()).toBe(false);
    const written = within(step('act')).getByTestId('goal-plan-action-params');
    fireEvent.change(written, { target: { value: '{"host":"web-1","other":1}' } });
    expect(jsonOnly()).toBe(true);
    fireEvent.change(written, { target: { value: '{"host":"web-1","serial":"01AB"}' } });
    expect((screen.getByTestId('goal-plan-submit') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(step('act')).getByTestId('goal-plan-action-binding-drop'));
    expect(alerts(step('act'))).toBe('');
    expect(await impact()).toContain('加上参数 serial："01AB"');
  });

  it('its own checks stay with what it called before, and say so once the call changes', async () => {
    const detail = withAction();
    const steps = detail.planRevision.plan.steps.map((other) =>
      other.key === 'act'
        ? { ...other, reconcile: { check: { gatekeeperId: GATE_ID, operation: 'cert.list' } } }
        : other,
    );
    await open({
      ...detail,
      planRevision: { ...detail.planRevision, plan: { steps } } as GoalDetailWire['planRevision'],
    });
    const host = await param('act', 'host');
    expect(step('act').textContent).toContain('结果不明时怎么核对保持不变');
    expect(within(step('act')).queryByTestId('goal-plan-action-old-checks')).toBeNull();
    fireEvent.change(host, { target: { value: 'web-2' } });
    const notice = within(step('act')).getByTestId('goal-plan-action-old-checks');
    expect(notice.textContent).toContain('核对的可能还是原来的目标');
    expect(notice.getAttribute('data-tone')).toBe('warn');
  });

  it('an action its gate runs now is said to run to its end, never to have run', async () => {
    await open(withAction({ status: 'waiting', actions: [action('executing')] }));
    expect(within(step('act')).getByTestId('goal-plan-action-ran').textContent).toContain(
      '它的动作正在执行，会执行完',
    );
    fireEvent.change(await param('act', 'host'), { target: { value: 'web-2' } });
    const said = await impact();
    expect(said).toContain('它的动作正在执行，会执行完，结果只记录；轮到它时会再执行一次');
    expect(said).not.toContain('已经执行过');
  });

  it('taken out after it ran, the confirm says that undoes nothing', async () => {
    await open(withAction({ status: 'failed', actions: [action('executed')] }));
    fireEvent.click(within(step('act')).getByTestId('goal-plan-step-remove'));
    // What came after it goes on without it.
    fireEvent.click(within(step('apply')).getByRole('checkbox', { name: /^act/ }));
    expect(await impact()).toContain('移除 act：它的动作已经执行过，移除不会撤销它做的事');
  });

  it('one that ran already says it would run again; done, it may only go', async () => {
    await open(withAction({ status: 'failed', actions: [action('executed')] }));
    expect(within(step('act')).getByTestId('goal-plan-action-ran').textContent).toContain(
      '轮到它时会再执行一次',
    );
    fireEvent.change(await param('act', 'host'), { target: { value: 'web-2' } });
    expect(await impact()).toContain('它的动作已经执行过一次，会再执行一次');
    cleanup();

    await open(withAction({ status: 'succeeded', actions: [action('executed')] }));
    expect(step('act').textContent).toContain('这个动作（cert.replace）已经做完，不能再改');
    expect(step('act').querySelector('[id$="-gatekeeper"]')).toBeNull();
    fireEvent.click(within(step('act')).getByTestId('goal-plan-step-remove'));
    expect(screen.queryByTestId('goal-plan-action-removal')).toBeNull();
  });

  it('one waiting for approval is withdrawn, or let go its way — twice in all if the step stays', async () => {
    const http = await open(
      withAction({ status: 'waiting', actions: [action('pending_approval')] }),
    );
    fireEvent.change(await param('act', 'host'), { target: { value: 'web-2' } });
    expect(within(step('act')).getByTestId('goal-plan-step-restart').textContent).toContain(
      '已经发起，还没执行',
    );
    const removal = screen.getByTestId('goal-plan-action-removal');
    expect(screen.queryByTestId('goal-plan-removal')).toBeNull();
    expect(screen.queryByTestId('goal-plan-action-release-twice')).toBeNull();
    fireEvent.click(within(removal).getByTestId('goal-plan-action-release'));
    expect(screen.getByTestId('goal-plan-action-release-twice').textContent).toContain(
      '会执行两次',
    );
    const said = await impact();
    expect(said).toContain('已经发起的动作照常审批和执行，结果只记录');
    expect(said).toContain('它有了结果以后按新的再发起一次，两个都批准会执行两次');
    const change = [...screen.getByTestId('confirm-impact').children].find((line) =>
      /^改动 act/.test(line.textContent ?? ''),
    );
    expect(change?.getAttribute('data-tone')).toBe('warn');
    confirm();
    await waitFor(() => expect(sentSteps(http)).toBeDefined());
    expect(http.calls.find((call) => call.name === 'revise_goal')?.params).toMatchObject({
      removals: { act: { mode: 'let_finish', release: ['ar-1'] } },
    });
  });

  it('one whose definition was replaced goes unchanged, or changed only once the person takes the one in force', async () => {
    const http = await open(
      withAction({}, [{ code: 'step_operation_changed', message: 'act: …', stepKey: 'act' }]),
    );
    const act = step('act');
    expect(within(act).getByTestId('goal-plan-action-replaced').textContent).toContain(
      '定义在计划定下之后换过',
    );
    const submit = screen.getByTestId('goal-plan-submit') as HTMLButtonElement;
    const host = await param('act', 'host');
    fireEvent.change(host, { target: { value: 'web-2' } });
    expect(alerts(act)).toContain('就要改用现在发布的定义');
    expect(submit.disabled).toBe(true);
    fireEvent.click(within(act).getByTestId('goal-plan-action-latest'));
    expect(alerts(act)).toBe('');
    fireEvent.change(host, { target: { value: 'web-1' } });
    // The one in force alone is a change too.
    expect(await impact()).toContain('改动 act：换成这个动作后来发布的定义');
    confirm();
    await waitFor(() => expect(sentSteps(http)).toBeDefined());
    expect(sentSteps(http)?.[1]).toEqual({
      ...ACT,
      operation: { gatekeeperId: GATE_ID, name: 'cert.replace' },
    });
  });

  it('a definition replaced since the page was read is refused, and the refusal offers the one in force', async () => {
    await open(withAction(), {
      revise_goal: () => {
        throw new HttpError('capability_error', 'invalid plan', 'invalid_params', {
          problems: [
            `step "act": operation: "cert.replace" on gate ${GATE_ID} is not published in the definition the step names (digest) — leave digest out to take the one published now`,
          ],
        });
      },
    });
    expect(within(step('act')).queryByTestId('goal-plan-action-replaced')).toBeNull();
    fireEvent.change(await param('act', 'host'), { target: { value: 'web-2' } });
    await impact();
    confirm();
    const replaced = await within(step('act')).findByTestId('goal-plan-action-replaced');
    expect(replaced.textContent).toContain('就要改用现在发布的定义');
    expect(replaced.textContent).not.toContain('digest');
    // The keyboard is where the refusal is, not lost with the button that waits now.
    const latest = within(replaced).getByTestId('goal-plan-action-latest');
    await waitFor(() => expect(document.activeElement).toBe(latest));
    const submit = screen.getByTestId('goal-plan-submit') as HTMLButtonElement;
    fireEvent.click(latest);
    await waitFor(() => expect(submit.disabled).toBe(false));
    // Taken back, the choice is still there to make: the kernel would refuse it again.
    fireEvent.click(within(step('act')).getByTestId('goal-plan-action-latest'));
    expect(within(step('act')).getByTestId('goal-plan-action-replaced')).toBeTruthy();
    expect(submit.disabled).toBe(true);
    fireEvent.click(within(step('act')).getByTestId('goal-plan-action-latest'));
    expect(submit.disabled).toBe(false);
  });

  it('what the revision’s actions come to is said as loud as on the steps card', async () => {
    await open(withAction(), {
      revise_goal: () => ({
        ...revised(),
        hints: [
          {
            code: 'step_action_needs_approval',
            message: 'm',
            stepKey: 'act',
            operationName: 'cert.replace',
          },
          { code: 'step_gate_not_held', message: 'm', stepKey: 'act', gatekeeperIds: [GATE_ID] },
        ],
      }),
    });
    fireEvent.change(await param('act', 'host'), { target: { value: 'web-2' } });
    await impact();
    confirm();
    await waitFor(() => expect(screen.getAllByTestId('goal-op-note').length).toBeGreaterThan(0));
    const tones = screen
      .getAllByTestId('goal-op-note')
      .map((note) => [note.textContent?.includes('审批') ?? false, note.getAttribute('data-tone')]);
    expect(tones).toContainEqual([true, 'info']);
    expect(tones).toContainEqual([false, 'warn']);
  });

  it('hands nothing on: no file to read, nothing to review', async () => {
    await open(withAction());
    expect(
      within(step('apply'))
        .queryAllByTestId('goal-plan-step-files-from-option')
        .map((option) => option.getAttribute('data-source-step')),
    ).not.toContain('act');
    fireEvent.click(screen.getByTestId('goal-plan-add-review'));
    const review = screen.getAllByTestId('goal-plan-check').at(-1) as HTMLElement;
    expect(review.textContent).toContain('fetch');
    expect(within(review).queryByLabelText(/^act$/)).toBeNull();
  });
});

// Legacy 662: a session that expires under the plan editor unmounts the page; the requester
// signing in again lands on the goal with the editor open and their changes back.
describe('the plan editor across an unmount (legacy 662)', () => {
  const attempts = () =>
    within(step('apply')).getByTestId('goal-plan-step-attempts') as HTMLInputElement;

  it('opens again on the goal with what was changed, says so, and 放弃修改 drops it', async () => {
    const first = renderPage(scriptedHttp(handlers(paused(), workspace('p-alice', 'member'))));
    await openEditor();
    fireEvent.change(attempts(), { target: { value: '3' } });
    await waitFor(() => expect(sessionStorage.getItem('nexttime.drafts')).not.toBeNull());
    first.unmount();

    renderPage(scriptedHttp(handlers(paused(), workspace('p-alice', 'member'))));
    await screen.findByTestId('goal-plan-editor');
    // The editor reads who is editing on its own (`useWorkspaceIdentity`), so the restore lands a
    // read after the editor shows — wait for it rather than look on the first render.
    expect((await screen.findByTestId('restored-draft')).textContent).toContain(
      '已恢复上次没有提交的修改',
    );
    expect(attempts().value).toBe('3');

    fireEvent.click(screen.getByTestId('goal-plan-cancel'));
    fireEvent.click(
      within(await screen.findByTestId('goal-plan-discard')).getByTestId('confirm-button'),
    );
    await waitFor(() => expect(screen.queryByTestId('goal-plan-editor')).toBeNull());
    expect(sessionStorage.getItem('nexttime.drafts')).toBeNull();
  });

  it('not for another reader, and not once the goal can no longer be revised', async () => {
    const first = renderPage(scriptedHttp(handlers(paused(), workspace('p-alice', 'member'))));
    await openEditor();
    fireEvent.change(attempts(), { target: { value: '3' } });
    await waitFor(() => expect(sessionStorage.getItem('nexttime.drafts')).not.toBeNull());
    first.unmount();

    const owner = renderPage(scriptedHttp(handlers(paused(), workspace('p-owner', 'owner'))));
    await screen.findByTestId('goal-detail');
    await waitFor(() => expect(screen.queryByTestId('goal-plan-editor')).toBeNull());
    owner.unmount();
    expect(sessionStorage.getItem('nexttime.drafts')).not.toBeNull();

    renderPage(
      scriptedHttp(handlers(paused({ status: 'running' }), workspace('p-alice', 'member'))),
    );
    await screen.findByTestId('goal-detail');
    await waitFor(() => expect(sessionStorage.getItem('nexttime.drafts')).toBeNull());
    expect(screen.queryByTestId('goal-plan-editor')).toBeNull();
  });

  it('OC-0: nor while its plan has a check this version does not make; what was changed is kept for the upgrade', async () => {
    const first = renderPage(scriptedHttp(handlers(paused(), workspace('p-alice', 'member'))));
    await openEditor();
    fireEvent.change(attempts(), { target: { value: '3' } });
    await waitFor(() => expect(sessionStorage.getItem('nexttime.drafts')).not.toBeNull());
    first.unmount();

    const { planRevision } = goalDetail();
    const [fetch, ...rest] = planRevision.plan.steps;
    const compare = {
      kind: 'observe_compare',
      key: 'as_reported',
      reading: { path: 'expiring' },
      observe: { gatekeeperId: GATE_ID, operation: 'cert.list', path: 'length(items)' },
      relation: 'equals',
    };
    const steps = [{ ...fetch, acceptance: [compare] } as PlanStep, ...rest];
    const later = paused({ planRevision: { ...planRevision, plan: { steps } } });
    renderPage(scriptedHttp(handlers(later, workspace('p-alice', 'member'))));
    const revise = (await screen.findByTestId('goal-op-revise')) as HTMLButtonElement;
    expect(revise.disabled).toBe(true);
    expect(screen.queryByTestId('goal-plan-editor')).toBeNull();
    expect(sessionStorage.getItem('nexttime.drafts')).not.toBeNull();
  });
});
