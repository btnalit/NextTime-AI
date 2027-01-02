// @vitest-environment jsdom
import type { AcceptanceCheck, GoalDetailWire, WorkerPlanStep } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import { type CapabilityCaller, SILENT_PUSH_SOURCE } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { hrefs } from '../../lib/router.js';
import { GoalDetailPage } from './GoalDetailPage.js';
import {
  GATE_ID,
  checkBaseline,
  goalDetail,
  idleStep,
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

/** 取消, then 放弃 at the question it asks once something was changed. */
async function discard(testId: string) {
  fireEvent.click(within(screen.getByTestId(testId)).getByRole('button', { name: '取消' }));
  fireEvent.click(await screen.findByRole('button', { name: /放弃/ }));
  await waitFor(() => expect(screen.queryByTestId(testId)).toBeNull());
}

const reads = (http: { calls: { name: string }[] }) =>
  http.calls.filter((call) => call.name === 'get_goal').length;

describe('goal operations on the goal page (S11 GO6)', () => {
  it('GO19a-2: the confirm says what each checkpoint asks, who decides it and how long it waits', async () => {
    const base = goalDetail();
    const http = scriptedHttp(
      handlers(
        goalDetail({
          status: 'proposed',
          currentRevision: null,
          confirmedAt: null,
          planRevision: {
            ...base.planRevision,
            plan: {
              steps: [
                ...base.planRevision.plan.steps,
                {
                  key: 'look',
                  kind: 'approval',
                  prompt: '对吗？',
                  approver: { kind: 'requester' },
                },
                {
                  key: 'go',
                  kind: 'approval',
                  prompt: '三台都换吗？\n包括 web-3。',
                  approver: { kind: 'gate', gatekeeperId: GATE_ID },
                  timeoutSeconds: 3600,
                },
              ],
            },
          },
        }),
        workspace('p-alice', 'member'),
      ),
    );
    renderPage(http);
    fireEvent.click(await screen.findByTestId('goal-op-confirm'));
    const confirm = await screen.findByTestId('goal-op-confirm-confirm');
    const lines = [...within(confirm).getByTestId('confirm-impact').querySelectorAll('li')].map(
      (line) => line.textContent,
    );
    expect(lines).toEqual(
      expect.arrayContaining([
        '检查点 look 会问「对吗？」，由你决定，最多等 24 小时',
        '检查点 go 会问「三台都换吗？ 包括 web-3。」，由你以外、能审批门「cert-gate」动作的人决定，最多等 1 小时',
        '检查点没有人同意，等它的步骤就不开始，目标暂停；它不批准任何动作',
      ]),
    );
  });

  it('the requester confirms a proposal on the revision they read, and the page reads it again', async () => {
    const field = 'report';
    const http = scriptedHttp(
      handlers(
        goalDetail({
          status: 'proposed',
          currentRevision: null,
          confirmedAt: null,
          planRevision: {
            ...goalDetail().planRevision,
            plan: { ...goalDetail().planRevision.plan, deliverable: { step: 'fetch', field } },
          },
        }),
        workspace('p-alice', 'member'),
        {
          confirm_goal: () => ({
            goalRunId: 'goal-1',
            status: 'running',
            changed: true,
            createdStepRunIds: ['a', 'b'],
          }),
        },
      ),
    );
    renderPage(http);
    fireEvent.click(await screen.findByTestId('goal-op-confirm'));
    const first = await screen.findByTestId('goal-op-confirm-confirm');
    // Leave given to the planner and then discarded is not there when the card is opened again.
    fireEvent.click(within(first).getByRole('radio', { name: /小修订由平台替我采用/ }));
    await discard('goal-op-confirm-confirm');
    fireEvent.click(await screen.findByTestId('goal-op-confirm'));
    const confirm = await screen.findByTestId('goal-op-confirm-confirm');
    const impact = within(confirm).getByTestId('confirm-impact').textContent;
    expect(impact).toMatch(/2 个步骤/);
    // A3: what they will get to read.
    expect(impact).toContain(`最后交给你读的：步骤「fetch」的 ${field}`);
    expect(screen.getByTestId('goal-op-reject')).toBeTruthy();
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.find((call) => call.name === 'confirm_goal')?.params).toEqual({
        goalRunId: 'goal-1',
        revision: 1,
        // S11 GO9a: the goal planner's leave, ticked by default on the confirm card.
        planner: 'propose',
      }),
    );
    await waitFor(() => expect(reads(http)).toBe(2));
    expect((await screen.findByTestId('goal-op-done')).textContent).toBe(
      '目标已确认，开始执行。步骤失败、需要你决定，或验收没通过时，目标规划器会先提一个修订给你看。',
    );
  });

  it('RS2: a goal that went on and is read paused again no longer says it goes on: it stopped on what the platform saw of its checks', async () => {
    const paused = (updatedAt: string) =>
      goalDetail({
        status: 'paused',
        pauseReason: 'needs_decision',
        updatedAt,
        steps: [idleStep()],
        acceptance: { ...goalDetail().acceptance, checkBaselines: [checkBaseline()] },
      });
    let detail = paused('2026-10-20T00:01:00.000Z');
    const http = scriptedHttp({
      ...handlers(detail, workspace('p-alice', 'member'), {
        resume_goal: () => {
          detail = goalDetail({ status: 'running', updatedAt: '2026-10-20T00:02:00.000Z' });
          return {
            goalRunId: 'goal-1',
            status: 'running',
            changed: true,
            retriedStepRunIds: [],
          };
        },
      }),
      get_goal: () => detail,
    });
    renderPage(http);
    fireEvent.click(await screen.findByTestId('goal-op-resume'));
    fireEvent.click(
      within(await screen.findByTestId('goal-op-resume-confirm')).getByTestId('confirm-button'),
    );
    await waitFor(() => expect(screen.getByTestId('goal-op-done').textContent).toBe('目标已继续'));
    // The platform looked again, and the page reads the goal again moments later.
    detail = paused('2026-10-20T00:03:00.000Z');
    expect(
      (await screen.findByTestId('goal-op-stopped', {}, { timeout: 5_000 })).textContent,
    ).toMatch(/^目标停下了：平台先看了验收检查，和计划说的对不上/);
    expect(screen.queryByTestId('goal-op-done')).toBeNull();
  });

  it('RS2: the confirmation card lists each check the platform looks at first, with what it asks of that time', async () => {
    const base = goalDetail();
    const [certs] = base.planRevision.plan.acceptance as [AcceptanceCheck];
    const http = scriptedHttp(
      handlers(
        goalDetail({
          status: 'proposed',
          currentRevision: null,
          confirmedAt: null,
          planRevision: {
            ...base.planRevision,
            plan: {
              ...base.planRevision.plan,
              acceptance: [
                certs,
                { ...certs, key: 'site-up', intent: 'hold' } as AcceptanceCheck,
                { kind: 'requester_confirm', key: 'ok', prompt: '对吗？' },
              ],
            },
          },
        }),
        workspace('p-alice', 'member'),
      ),
    );
    renderPage(http);
    fireEvent.click(await screen.findByTestId('goal-op-confirm'));
    const confirm = await screen.findByTestId('goal-op-confirm-confirm');
    const basis = within(confirm).getByTestId('goal-confirm-intent');
    expect(basis.textContent).toContain('目标就一步都不做，停下来等你决定');
    const checks = within(basis).getAllByTestId('goal-confirm-intent-check');
    expect(checks).toHaveLength(2);
    expect(checks[0]?.textContent).toMatch(
      /^certs期望变化开工前应当还不成立，做完才成立.*cert-gate/,
    );
    expect(checks[1]?.textContent).toMatch(/^site-up要求保持开工前就应当成立，做完仍然成立/);
  });

  it('RS2: paused on what a check showed before the first step — resuming looks again; ending as achieved is closed', async () => {
    const http = scriptedHttp(
      handlers(
        goalDetail({
          status: 'paused',
          pauseReason: 'needs_decision',
          steps: [stepRun({ status: 'pending', attemptCount: 0, attempts: [] })],
          acceptance: { ...goalDetail().acceptance, checkBaselines: [checkBaseline()] },
        }),
        workspace('p-alice', 'member'),
      ),
    );
    renderPage(http);
    fireEvent.click(await screen.findByTestId('goal-op-resume'));
    const resume = await screen.findByTestId('goal-op-resume-confirm');
    expect(within(resume).getByTestId('confirm-impact').textContent).toContain(
      '平台先重新看一次没对上的验收检查',
    );
    fireEvent.click(within(resume).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByTestId('goal-op-resume-confirm')).toBeNull());
    fireEvent.click(screen.getByTestId('goal-op-end'));
    const end = await screen.findByTestId('goal-op-end-confirm');
    const outcomes = within(end).getByTestId('goal-op-end-outcome') as HTMLSelectElement;
    expect([...outcomes.options].map((option) => option.value)).toEqual(['not_achieved']);
    expect(end.textContent).toContain('还没有步骤做过事，不能记为达成。');
  });

  it('the confirmation card lists each absence check with what its “not there” rests on (S11 「门确认不存在」 B)', async () => {
    const base = goalDetail();
    const detail = goalDetail({
      status: 'proposed',
      currentRevision: null,
      confirmedAt: null,
      planRevision: {
        ...base.planRevision,
        status: 'proposed',
        plan: {
          ...base.planRevision.plan,
          acceptance: [
            {
              kind: 'observe_absent',
              key: 'gone',
              check: { gatekeeperId: GATE_ID, operation: 'svc.lookup' },
            },
          ],
        },
      },
    });
    renderPage(
      scriptedHttp(
        handlers(detail, workspace('p-alice', 'member'), {
          list_operations: () => ({
            items: [
              {
                gatekeeperId: GATE_ID,
                name: 'svc.lookup',
                mode: 'observe',
                blastRadius: 'low',
                autoApprovable: true,
                version: 1,
                status: 'published',
                absentAnswers: { statuses: [404] },
                absentAnswersReview: {
                  reviewedBy: 'p-owner',
                  reviewedAt: '2026-10-28T00:00:00.000Z',
                },
              },
            ],
          }),
          resolve_refs: () => ({ items: [{ id: 'p-owner', kind: 'principal', name: 'Owner' }] }),
        }),
      ),
    );
    fireEvent.click(await screen.findByTestId('goal-op-confirm'));
    const confirm = await screen.findByTestId('goal-op-confirm-confirm');
    const listed = within(confirm).getByTestId('goal-confirm-absence');
    expect(within(listed).getAllByTestId('goal-confirm-absence-check')).toHaveLength(1);
    expect(listed.textContent).toContain(
      '验收检查 gone：在门「cert-gate」上调用 svc.lookup，门回答“要查的东西不存在”才算通过',
    );
    // Params naming something never there get the same "not there" (review #501); B-c: the
    // platform looks first, and such a goal pauses instead of passing.
    const params = within(listed).getByTestId('goal-confirm-absence-params').textContent;
    expect(params).toContain('要正好指向这个目标要删掉的那个东西');
    expect(params).toContain('门说它本来就不在时，目标会暂停等你处理');
    const basis = await within(listed).findByTestId('goal-absence-basis');
    expect(basis.getAttribute('data-basis')).toBe('confirmed');
    await waitFor(() => expect(basis.textContent).toContain('Owner'));
  });

  it('the confirmation card says which step the requester could not start now', async () => {
    const base = goalDetail();
    const detail = goalDetail({
      status: 'proposed',
      currentRevision: null,
      confirmedAt: null,
      planRevision: {
        ...base.planRevision,
        status: 'proposed',
        hints: [
          {
            code: 'step_gate_not_held',
            message: 'step "apply": …',
            stepKey: 'apply',
            gatekeeperIds: [GATE_ID],
          },
        ],
      },
    });
    renderPage(scriptedHttp(handlers(detail, workspace('p-alice', 'member'))));
    fireEvent.click(await screen.findByTestId('goal-op-confirm'));
    const confirm = await screen.findByTestId('goal-op-confirm-confirm');
    await waitFor(() =>
      expect(within(confirm).getByTestId('confirm-impact').textContent).toMatch(
        /注意：步骤「apply」的 Worker 要操作门「cert-gate」，请求人现在没有这个门的权限.*可以由工作区所有者在「成员」给请求人开通/,
      ),
    );
  });

  it('GO19b: the confirmation card sums up the plan’s actions, and marks the one nobody is asked about again', async () => {
    const base = goalDetail();
    const act = (key: string) => ({
      key,
      kind: 'operation' as const,
      operation: { gatekeeperId: GATE_ID, name: `cert.${key}` },
    });
    const about = (key: string) => ({
      message: 'm',
      stepKey: key,
      operationName: `cert.${key}`,
      gatekeeperIds: [GATE_ID],
    });
    const detail = goalDetail({
      status: 'proposed',
      currentRevision: null,
      confirmedAt: null,
      planRevision: {
        ...base.planRevision,
        status: 'proposed',
        plan: { ...base.planRevision.plan, steps: [act('renew'), act('reload')] },
        hints: [
          { code: 'step_action_unasked', ...about('renew') },
          {
            code: 'step_action_needs_approval',
            ...about('reload'),
            deciders: { owners: 1, operators: 0, requesterMayDecide: false },
          },
        ],
      },
    });
    renderPage(scriptedHttp(handlers(detail, workspace('p-alice', 'member'))));
    // The steps card tells them apart too.
    const notes = await screen.findAllByTestId('goal-step-hint');
    expect(notes.map((note) => note.dataset.tone)).toEqual(['warn', 'info']);
    fireEvent.click(await screen.findByTestId('goal-op-confirm'));
    const confirm = await screen.findByTestId('goal-op-confirm-confirm');
    const impact = within(confirm).getByTestId('confirm-impact');
    await waitFor(() => expect(impact.textContent).toContain('门「cert-gate」'));
    const lines = [...impact.querySelectorAll('li')].map((line) => line.textContent ?? '');
    // What nobody is asked about comes first and stands out, the count included: on a phone the
    // rest is below the fold (UX on #2066).
    expect(lines.slice(1, 3)).toEqual([
      '计划里有 2 个动作：1 个直接执行，不再问人；1 个执行前还要审批',
      expect.stringMatching(
        /^注意：步骤「renew」要在门「cert-gate」上执行 cert.renew：.*会直接执行，不再问人。$/,
      ),
    ]);
    expect(
      [...impact.querySelectorAll('[data-tone="warn"]')].map((line) => line.textContent),
    ).toEqual(lines.slice(1, 3));
    expect(lines.at(-1)).toMatch(/^步骤「reload」.*会停下来等审批，能批的人：所有者 1 人。$/);
  });

  it('GO19b: refused for an action redefined while the page was open, it reads the goal again and says which step and why (UX on #2066)', async () => {
    const base = goalDetail();
    const action = {
      key: 'renew',
      kind: 'operation' as const,
      operation: { gatekeeperId: GATE_ID, name: 'cert.renew' },
    };
    const about = {
      message: 'step "renew": …',
      stepKey: 'renew',
      gatekeeperIds: [GATE_ID],
      operationName: 'cert.renew',
    };
    const asRead = (code: 'step_action_unasked' | 'step_operation_changed') =>
      goalDetail({
        status: 'proposed',
        currentRevision: null,
        confirmedAt: null,
        steps: [],
        planRevision: {
          ...base.planRevision,
          status: 'proposed',
          plan: { ...base.planRevision.plan, steps: [action] },
          hints: [{ code, ...about }],
        },
      });
    let redefined = false;
    renderPage(
      scriptedHttp({
        ...handlers(asRead('step_action_unasked'), workspace('p-alice', 'member'), {
          confirm_goal: () => {
            redefined = true;
            throw new HttpError('capability_error', 'the plan no longer passes', 'invalid_params');
          },
        }),
        get_goal: () => asRead(redefined ? 'step_operation_changed' : 'step_action_unasked'),
      }),
    );
    fireEvent.click(await screen.findByTestId('goal-op-confirm'));
    const confirm = await screen.findByTestId('goal-op-confirm-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(confirm.textContent).toContain(
        '步骤「renew」要执行的动作换过定义，确认没有通过，这个提议不能再确认了。',
      ),
    );
    expect(confirm.textContent).not.toContain('具体问题见技术细节');
    // The step on the page says the same, not what it said before.
    const step = screen.getByTestId('goal-step');
    expect(within(step).getByTestId('goal-step-hint-chip').textContent).toBe('动作的定义换过');
    expect(screen.queryByText('直接执行，不再问人')).toBeNull();
  });

  it('GO19b: the refusal is said even when the page cannot be read again in time', async () => {
    const base = goalDetail();
    const detail = goalDetail({
      status: 'proposed',
      currentRevision: null,
      confirmedAt: null,
      steps: [],
      planRevision: { ...base.planRevision, status: 'proposed' },
    });
    let refused = false;
    renderPage(
      scriptedHttp({
        ...handlers(detail, workspace('p-alice', 'member'), {
          confirm_goal: () => {
            refused = true;
            throw new HttpError('capability_error', 'the plan no longer passes', 'invalid_params');
          },
        }),
        get_goal: () => (refused ? new Promise(() => {}) : detail),
      }),
    );
    fireEvent.click(await screen.findByTestId('goal-op-confirm'));
    const confirm = await screen.findByTestId('goal-op-confirm-confirm');
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fireEvent.click(within(confirm).getByTestId('confirm-button'));
      await vi.advanceTimersByTimeAsync(4_000);
      expect(confirm.textContent).not.toContain('计划复查没通过');
      await vi.advanceTimersByTimeAsync(1_500);
      await waitFor(() => expect(confirm.textContent).toContain('计划复查没通过'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('S11 GO8a: confirming a proposal whose model the catalog dropped since says it can be confirmed once offered again (UX on #853)', async () => {
    const base = goalDetail();
    const detail = goalDetail({
      status: 'proposed',
      currentRevision: null,
      confirmedAt: null,
      planRevision: {
        ...base.planRevision,
        status: 'proposed',
        hints: [
          {
            code: 'step_model_not_offered',
            message: 'step "apply": …',
            stepKey: 'apply',
            model: 'gone-model',
          },
        ],
      },
    });
    renderPage(
      scriptedHttp(
        handlers(detail, workspace('p-alice', 'member'), {
          confirm_goal: () => {
            throw new HttpError('capability_error', 'plan: model not offered', 'invalid_params');
          },
        }),
      ),
    );
    fireEvent.click(await screen.findByTestId('goal-op-confirm'));
    const confirm = await screen.findByTestId('goal-op-confirm-confirm');
    await waitFor(() =>
      expect(within(confirm).getByTestId('confirm-impact').textContent).toMatch(
        /注意：步骤「apply」给 Worker 设定的模型「gone-model」已经不在模型目录里：现在确认会被拒绝。/,
      ),
    );
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(confirm.textContent).toContain(
        '计划用到的模型「gone-model」现在不在模型目录里，确认没有通过。平台管理员在「平台 → 模型与供应商」里重新提供它之后，可以再确认；也可以驳回，让智能体换个做法。',
      ),
    );
    expect(confirm.textContent).not.toContain('不能再确认了');
  });

  it('the confirmation card says what a plan made from a Procedure was started with, and which check comes back to the requester (legacy 454)', async () => {
    const base = goalDetail();
    const source = {
      procedureId: 'proc-1',
      version: 3,
      name: '证书续期',
      parameters: { site: 'main', note: 'a\u202Eb' },
      confirmCheck: { key: 'looks-right', procedureSteps: [2] },
    };
    const [v1] = base.revisions;
    const detail = goalDetail({
      status: 'proposed',
      currentRevision: null,
      confirmedAt: null,
      planRevision: {
        ...base.planRevision,
        status: 'proposed',
        fromProcedure: source,
        plan: {
          ...base.planRevision.plan,
          acceptance: [
            ...(base.planRevision.plan.acceptance ?? []),
            { kind: 'requester_confirm', key: 'looks-right', prompt: '证书看起来对' },
          ],
        },
      },
      revisions: [{ ...(v1 as (typeof base.revisions)[number]), fromProcedure: source }],
    });
    renderPage(
      scriptedHttp({
        ...handlers(detail, workspace('p-alice', 'member')),
        // Legacy 474: the parameter by what the Procedure says it is.
        list_procedures: () => ({
          items: [
            {
              id: 'proc-1',
              version: 3,
              status: 'published',
              name: '证书续期',
              description: '续期证书',
              steps: [],
              parameters: {
                type: 'object',
                properties: { site: { type: 'string', description: '要续期的站点' } },
              },
              proposedBy: 'p-alice',
            },
          ],
        }),
      }),
    );
    fireEvent.click(await screen.findByTestId('goal-op-confirm'));
    const confirm = await screen.findByTestId('goal-op-confirm-confirm');
    // Each parameter on a line of its own, with what a reader cannot see shown.
    const lines = () =>
      [...within(confirm).getByTestId('confirm-impact').children]
        .map((line) => line.textContent)
        .join('\n');
    await waitFor(() =>
      expect(lines()).toMatch(
        /^从流程 证书续期 v3 生成，启动参数如下\n启动参数：要续期的站点（site） = main\n启动参数：note = a\\u\{202E\}b$/m,
      ),
    );
    expect(screen.getByTestId('goal-plan-parameters').textContent).toMatch(/note = a\\u\{202E\}b/);
    const impact = within(confirm).getByTestId('confirm-impact').textContent;
    expect(impact).toMatch(/要你亲自确认「证书看起来对」（验收检查 looks-right），来自流程第 2 步/);
  });

  it('legacy 1065 (UX P3 on #1749): a goal that waits for its requester alone says so on its chip and its check, and tells the requester it is them', async () => {
    const base = goalDetail();
    const check = (
      checkKey: string,
      kind: 'observe_predicate' | 'requester_confirm',
      status: 'passed' | 'pending',
    ) => ({
      checkKey,
      kind,
      status,
      check: null,
      fact: null,
      prompt: kind === 'requester_confirm' ? '证书看起来对' : null,
      review: null,
      attempts: status === 'passed' ? 1 : 0,
      lastError: null,
      observationId: null,
      factId: null,
      decisionId: null,
      nextAttemptAt: null,
      settledAt: status === 'passed' ? '2026-10-20T00:20:00.000Z' : null,
      overridden: false,
    });
    const waiting = (awaitingConfirmation: boolean) =>
      goalDetail({
        status: 'verifying',
        awaitingConfirmation,
        planRevision: {
          ...base.planRevision,
          plan: {
            ...base.planRevision.plan,
            acceptance: [
              ...(base.planRevision.plan.acceptance ?? []),
              { kind: 'requester_confirm', key: 'looks-right', prompt: '证书看起来对' },
            ],
          },
        },
        acceptance: {
          ...base.acceptance,
          rounds: [
            {
              round: 1,
              planRevision: 1,
              openedAt: '2026-10-20T00:15:00.000Z',
              checks: [
                check('certs', 'observe_predicate', awaitingConfirmation ? 'passed' : 'pending'),
                check('looks-right', 'requester_confirm', 'pending'),
              ],
            },
          ],
        },
      });
    const chipOf = (scope: HTMLElement) => scope.querySelector('.chip');
    const checkChip = (key: string) =>
      chipOf(
        screen
          .getAllByTestId('goal-acceptance-check')
          .find((row) => row.getAttribute('data-check-key') === key) as HTMLElement,
      );

    renderPage(scriptedHttp(handlers(waiting(true), workspace('p-alice', 'member'))));
    await screen.findByTestId('goal-op-confirmAcceptance');
    const header = chipOf(screen.getByTestId('goal-status'));
    expect(header?.textContent).toBe('等请求人确认');
    expect(header?.getAttribute('data-status')).toBe('awaiting_requester');
    expect(checkChip('looks-right')?.textContent).toBe('等请求人确认');
    expect(checkChip('certs')?.textContent).toBe('通过');
    expect(screen.getByTestId('goal-state-note').textContent).toBe(
      '平台能做的验收检查都已通过（或没有），只等你确认是否达成：用「确认达成」，或用「结束目标…」按未达成结束。',
    );
    cleanup();

    // An owner who is not the requester: the same chips, and no button they do not have.
    renderPage(scriptedHttp(handlers(waiting(true), workspace('p-owner', 'owner'))));
    await screen.findByTestId('goal-op-pause');
    expect(chipOf(screen.getByTestId('goal-status'))?.textContent).toBe('等请求人确认');
    expect(screen.getByTestId('goal-state-note').textContent).toBe(
      '平台能做的验收检查都已通过（或没有），只等请求人确认是否达成。',
    );
    expect(screen.queryByTestId('goal-op-confirmAcceptance')).toBeNull();
    cleanup();

    // Not yet (the kernel has not said it waits on them alone): the platform's own state.
    renderPage(scriptedHttp(handlers(waiting(false), workspace('p-alice', 'member'))));
    await screen.findByTestId('goal-state-note');
    expect(chipOf(screen.getByTestId('goal-status'))?.textContent).toBe('验收中');
    expect(checkChip('looks-right')?.textContent).toBe('验收中');
  });

  it('someone else’s running goal: an owner’s pause is a hold, and says so', async () => {
    const http = scriptedHttp(
      handlers(goalDetail(), workspace('p-owner', 'owner'), {
        pause_goal: () => ({ goalRunId: 'goal-1', status: 'paused', changed: true }),
      }),
    );
    renderPage(http);
    const pause = await screen.findByTestId('goal-op-pause');
    expect(pause.textContent).toBe('暂停并锁定');
    expect(screen.queryByTestId('goal-op-resume')).toBeNull();
    fireEvent.click(pause);
    const confirm = await screen.findByTestId('goal-op-pause-confirm');
    expect(within(confirm).getByTestId('confirm-impact').textContent).toMatch(/请求人不能自己继续/);
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.find((call) => call.name === 'pause_goal')?.params).toEqual({
        goalRunId: 'goal-1',
      }),
    );
  });

  it('lifting a hold says the requester revised the plan while it was held', async () => {
    const base = goalDetail();
    const v1 = base.revisions[0];
    if (!v1) throw new Error('fixture has a revision');
    const detail = goalDetail({
      status: 'paused',
      pauseReason: 'requested',
      pausedBy: 'p-owner',
      pausedByAuthority: 'owner',
      currentRevision: 2,
      revisions: [
        v1,
        {
          ...v1,
          id: 'rev-2',
          revision: 2,
          basedOnRevision: 1,
          decidedAt: '2026-10-20T13:00:00.000Z',
        },
      ],
    });
    const http = scriptedHttp(
      handlers(detail, workspace('p-owner', 'owner'), {
        audit_query: () => ({
          items: [
            {
              id: 'a1',
              actorPrincipalId: 'p-owner',
              action: 'goal_run.pause',
              resourceType: 'goal_run',
              resourceId: 'goal-1',
              payload: { pausedByAuthority: 'owner' },
              createdAt: '2026-10-20T12:00:00.000Z',
            },
          ],
        }),
        release_goal_hold: () => ({ goalRunId: 'goal-1', status: 'paused', changed: true }),
      }),
    );
    renderPage(http);
    fireEvent.click(await screen.findByTestId('goal-op-release'));
    const confirm = await screen.findByTestId('goal-op-release-confirm');
    expect((await within(confirm).findByTestId('goal-hold-plan')).textContent).toMatch(
      /锁定后请求人改过计划：第 2 版/,
    );
    // Read by action — the goal's own reads fill its trail (review #501 on #697).
    expect(
      http.calls
        .filter((call) => call.name === 'audit_query')
        .map((call) => (call.params as { filter: { action: string } }).filter.action)
        .sort(),
    ).toEqual(['goal_run.hold', 'goal_run.pause']);
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'release_goal_hold')).toBe(true),
    );
  });

  it('GO19b: continuing says first which actions it sets going, and which nobody is asked about', async () => {
    const base = goalDetail();
    const act = (key: string, name: string) => ({
      key,
      kind: 'operation' as const,
      operation: { gatekeeperId: GATE_ID, name },
      params: { host: 'web-1' },
      dependsOn: ['fetch'],
    });
    const hint = (stepKey: string, operationName: string, code: string) => ({
      code,
      message: 'm',
      stepKey,
      operationName,
      gatekeeperIds: [GATE_ID],
    });
    const planned = (hints: readonly object[]) =>
      goalDetail({
        status: 'paused',
        pauseReason: 'requested',
        // One asked for before the pause: nothing of it is set going again.
        steps: [
          stepRun({ status: 'succeeded' }),
          stepRun({
            id: 'sr-drain',
            stepKey: 'drain',
            kind: 'operation',
            status: 'waiting',
            attempts: [],
            actions: [
              {
                actionRequestId: 'ar-1',
                status: 'pending_approval',
                failureKind: null,
                failureCode: null,
                reconciliation: null,
              },
            ],
          }),
        ],
        confirmedAt: new Date(Date.now() - 60_000).toISOString(),
        planRevision: {
          ...base.planRevision,
          plan: {
            ...base.planRevision.plan,
            steps: [
              base.planRevision.plan.steps[0] as WorkerPlanStep,
              act('reload', 'web.reload'),
              act('purge', 'web.purge'),
            ],
          },
          checkedStepKeys: ['fetch', 'reload', 'purge'],
          hints,
        } as GoalDetailWire['planRevision'],
      });
    renderPage(
      scriptedHttp(
        handlers(
          planned([
            hint('reload', 'web.reload', 'step_action_unasked'),
            hint('purge', 'web.purge', 'step_action_needs_approval'),
          ]),
          workspace('p-alice', 'member'),
        ),
      ),
    );
    fireEvent.click(await screen.findByTestId('goal-op-resume'));
    const confirm = await screen.findByTestId('goal-op-resume-confirm');
    const lines = [...within(confirm).getByTestId('confirm-impact').children];
    expect(lines[0]?.textContent).toBe(
      '这一版还要执行 2 个动作：1 个直接执行，不再问人；1 个执行前还要审批',
    );
    expect(lines[0]?.getAttribute('data-tone')).toBe('warn');
    expect(lines[1]?.textContent).toContain('web.reload');
    expect(lines[1]?.getAttribute('data-tone')).toBe('warn');
    expect(lines[2]?.textContent).toBe('另有 1 个动作已经发起，还在等审批');
    expect(lines[2]?.getAttribute('data-tone')).not.toBe('warn');
  });

  it('the requester’s resume on a held goal waits, and says why', async () => {
    const http = scriptedHttp(
      handlers(
        goalDetail({
          status: 'paused',
          pauseReason: 'requested',
          pausedBy: 'p-owner',
          pausedByAuthority: 'owner',
        }),
        workspace('p-alice', 'member'),
      ),
    );
    renderPage(http);
    const resume = await screen.findByTestId('goal-op-resume');
    expect((resume as HTMLButtonElement).disabled).toBe(true);
    expect(
      screen
        .getAllByTestId('goal-op-wait')
        .map((p) => p.textContent)
        .join(),
    ).toMatch(/要等所有者解除锁定/);
    expect(screen.queryByTestId('goal-op-release')).toBeNull();
  });

  it('resuming sends back only the failed steps ticked', async () => {
    const http = scriptedHttp(
      handlers(
        goalDetail({
          status: 'paused',
          pauseReason: 'needs_decision',
          steps: [
            stepRun({ status: 'failed', failureCategory: 'transient', attempts: [] }),
            stepRun({ id: 'sr-apply', stepKey: 'apply', status: 'failed', attempts: [] }),
          ],
        }),
        workspace('p-alice', 'member'),
        {
          resume_goal: () => ({
            goalRunId: 'goal-1',
            status: 'running',
            changed: true,
            retriedStepRunIds: ['sr-apply'],
          }),
        },
      ),
    );
    renderPage(http);
    fireEvent.click(await screen.findByTestId('goal-op-resume'));
    const first = await screen.findByTestId('goal-op-resume-confirm');
    // A step ticked and discarded is not ticked when the dialog is opened again.
    fireEvent.click(within(first).getAllByRole('checkbox')[0] as HTMLElement);
    await discard('goal-op-resume-confirm');
    fireEvent.click(await screen.findByTestId('goal-op-resume'));
    const confirm = await screen.findByTestId('goal-op-resume-confirm');
    const retry = within(confirm).getByTestId('goal-op-resume-retry');
    fireEvent.click(within(retry).getByLabelText('apply'));
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.find((call) => call.name === 'resume_goal')?.params).toEqual({
        goalRunId: 'goal-1',
        retrySteps: ['apply'],
      }),
    );
  });

  it('where only checkpoints did not pass they are asked again unless unticked; beside a failed step none is ticked', async () => {
    const refused = stepRun({
      id: 'sr-go',
      stepKey: 'go',
      kind: 'approval',
      status: 'failed',
      failureCategory: 'not_approved',
      attempts: [],
    });
    const pausedWith = (steps: GoalDetailWire['steps']) =>
      scriptedHttp(
        handlers(
          goalDetail({ status: 'paused', pauseReason: 'needs_decision', steps }),
          workspace('p-alice', 'member'),
          {
            resume_goal: () => ({
              goalRunId: 'goal-1',
              status: 'running',
              changed: true,
              retriedStepRunIds: ['sr-go'],
            }),
          },
        ),
      );
    const ticks = (dialog: HTMLElement) =>
      within(dialog)
        .getAllByRole('checkbox')
        .map((box) => (box as HTMLInputElement).checked);
    const open = async () => {
      fireEvent.click(await screen.findByTestId('goal-op-resume'));
      return screen.findByTestId('goal-op-resume-confirm');
    };

    const http = pausedWith([stepRun({ status: 'succeeded' }), refused]);
    const page = renderPage(http);
    const first = await open();
    expect(ticks(first)).toEqual([true]);
    fireEvent.click(within(first).getByRole('checkbox'));
    expect(ticks(first)).toEqual([false]);
    await discard('goal-op-resume-confirm');
    const again = await open();
    expect(ticks(again)).toEqual([true]);
    fireEvent.click(within(again).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.find((call) => call.name === 'resume_goal')?.params).toEqual({
        goalRunId: 'goal-1',
        retrySteps: ['go'],
      }),
    );
    page.unmount();

    renderPage(
      pausedWith([
        stepRun({ status: 'failed', failureCategory: 'transient', attempts: [] }),
        refused,
      ]),
    );
    expect(ticks(await open())).toEqual([false, false]);
  });

  it('GO19b: trying an action’s step again says it is asked for again, or only checked when it ran', async () => {
    const base = goalDetail();
    const act = (key: string, name: string) => ({
      key,
      kind: 'operation' as const,
      operation: { gatekeeperId: GATE_ID, name },
      dependsOn: ['fetch'],
    });
    const failed = (
      key: string,
      action: Partial<GoalDetailWire['steps'][number]['actions'][number]>,
    ) =>
      stepRun({
        id: `sr-${key}`,
        stepKey: key,
        kind: 'operation',
        status: 'failed',
        failureCategory: 'action_refused',
        attempts: [],
        actions: [
          {
            actionRequestId: `ar-${key}`,
            status: 'rejected',
            failureKind: null,
            failureCode: null,
            reconciliation: null,
            ...action,
          },
        ],
      });
    renderPage(
      scriptedHttp(
        handlers(
          goalDetail({
            status: 'paused',
            pauseReason: 'needs_decision',
            steps: [
              stepRun({ status: 'failed', failureCategory: 'transient', attempts: [] }),
              failed('reload', {}),
              failed('purge', { status: 'executed' }),
              failed('drain', { failureKind: 'outcome_unknown', reconciliation: 'effect_absent' }),
            ],
            planRevision: {
              ...base.planRevision,
              plan: {
                ...base.planRevision.plan,
                steps: [
                  base.planRevision.plan.steps[0] as WorkerPlanStep,
                  act('reload', 'web.reload'),
                  act('purge', 'web.purge'),
                  act('drain', 'web.drain'),
                ],
              },
            },
          }),
          workspace('p-alice', 'member'),
        ),
      ),
    );
    fireEvent.click(await screen.findByTestId('goal-op-resume'));
    const retry = within(await screen.findByTestId('goal-op-resume-confirm')).getByTestId(
      'goal-op-resume-retry',
    );
    const rows = within(retry)
      .getAllByRole('checkbox')
      .map((box) => box.closest('label')?.textContent);
    expect(rows[0]).toBe('fetch');
    expect(rows[1]).toMatch(/^reload会再次提出动作 web\.reload，要不要人审批按门上的规则$/);
    expect(rows[2]).toMatch(/^purge动作 web\.purge 已经执行过：只重新核对，不再执行$/);
    expect(rows[3]).toMatch(/^drain会再次提出动作 web\.drain/);
  });

  it('S11 GO14 (UX P3-2, P3-3 on #884): the confirm card names a step reading another’s files; resuming a handoff pause says it may pause there again', async () => {
    const base = goalDetail();
    const plan = base.planRevision.plan;
    const withFiles = (overrides: Partial<GoalDetailWire>) =>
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
        ...overrides,
      });
    const proposed = scriptedHttp(
      handlers(
        withFiles({ status: 'proposed', currentRevision: null, confirmedAt: null }),
        workspace('p-alice', 'member'),
      ),
    );
    const first = renderPage(proposed);
    fireEvent.click(await screen.findByTestId('goal-op-confirm'));
    const confirm = await screen.findByTestId('goal-op-confirm-confirm');
    expect(within(confirm).getByTestId('confirm-impact').textContent).toContain(
      '步骤 apply 读取步骤 fetch 留下的文件（只读）',
    );
    first.unmount();

    const pausedAt = scriptedHttp(
      handlers(
        withFiles({
          status: 'paused',
          pauseReason: 'needs_decision',
          pausedBy: null,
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
        }),
        workspace('p-alice', 'member'),
      ),
    );
    renderPage(pausedAt);
    fireEvent.click(await screen.findByTestId('goal-op-resume'));
    const resume = await screen.findByTestId('goal-op-resume-confirm');
    expect(within(resume).getByTestId('confirm-impact').textContent).toContain(
      '步骤「apply」要读的文件仍然交不出去时，会在这一步再次暂停；要换一份文件，用「修订计划…」',
    );
  });

  it('legacy 1216: a run paused because a step’s input holds a suspected credential says so on the step, and resuming says it pauses there again', async () => {
    const base = goalDetail();
    const bindings = [{ to: 'items', from: 'fetch', path: 'items' }];
    const detail = goalDetail({
      status: 'paused',
      pauseReason: 'needs_decision',
      pausedBy: null,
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
      planRevision: {
        ...base.planRevision,
        plan: {
          ...base.planRevision.plan,
          steps: base.planRevision.plan.steps.map((step) =>
            step.key === 'apply'
              ? { ...(step as WorkerPlanStep), bindings, filesFrom: ['fetch'] }
              : step,
          ),
        },
        checkedStepKeys: ['apply'],
        hints: [
          {
            code: 'step_binding_unavailable',
            message: 'the kernel’s words',
            stepKey: 'apply',
            unavailableBindings: [{ reason: 'credential_redacted', ...bindings[0] }],
          },
        ] as GoalDetailWire['planRevision']['hints'],
      },
    });
    renderPage(scriptedHttp(handlers(detail, workspace('p-alice', 'member'))));
    expect((await screen.findByTestId('goal-step-hint')).textContent).toMatch(
      /^步骤「apply」的输入取不到步骤「fetch」输出的「items」（里面有疑似密钥的内容，交回时已经遮住）/,
    );
    const admission = screen
      .getAllByTestId('goal-step-admission')
      .find((line) => line.dataset.verdict === 'refused');
    expect(admission?.textContent).toContain('输入里有疑似密钥');

    fireEvent.click(await screen.findByTestId('goal-op-resume'));
    const impact = within(await screen.findByTestId('goal-op-resume-confirm')).getByTestId(
      'confirm-impact',
    ).textContent;
    expect(impact).toContain('步骤「apply」要用的输入仍然取不到，目标会在这一步再次暂停');
    // The same step's files are not what stops it.
    expect(impact).not.toContain('要读的文件');
  });

  it('a note refused for carrying a credential says how to rewrite it, and keeps the note', async () => {
    const http = scriptedHttp(
      handlers(
        goalDetail({
          status: 'paused',
          pauseReason: 'requested',
          steps: [stepRun({ status: 'succeeded' })],
        }),
        workspace('p-alice', 'member'),
        {
          end_goal: () => {
            throw new HttpError('capability_error', 'note: refused', 'credentials_in_text', {
              field: 'note',
              suspectedSecretValues: 1,
            });
          },
        },
      ),
    );
    renderPage(http);
    fireEvent.click(await screen.findByTestId('goal-op-end'));
    const confirm = await screen.findByTestId('goal-op-end-confirm');
    const note = within(confirm).getByTestId('goal-op-note') as HTMLTextAreaElement;
    fireEvent.change(note, { target: { value: 'password=hunter2' } });
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() => expect(confirm.textContent).toMatch(/比如「token 过期了」/));
    expect(note.value).toBe('password=hunter2');
    expect(http.calls.find((call) => call.name === 'end_goal')?.params).toEqual({
      goalRunId: 'goal-1',
      outcome: 'not_achieved',
      note: 'password=hunter2',
    });
    // Discarded, it is gone when the dialog is opened again, and so is the outcome picked.
    fireEvent.change(within(confirm).getByTestId('goal-op-end-outcome'), {
      target: { value: 'achieved' },
    });
    expect(confirm.textContent).toMatch(/请求人判定通过|验收检查都已通过/);
    await discard('goal-op-end-confirm');
    fireEvent.click(await screen.findByTestId('goal-op-end'));
    const again = await screen.findByTestId('goal-op-end-confirm');
    expect((within(again).getByTestId('goal-op-note') as HTMLTextAreaElement).value).toBe('');
    expect((within(again).getByTestId('goal-op-end-outcome') as HTMLSelectElement).value).toBe(
      'not_achieved',
    );
  });

  it('records that an action had no effect and runs it again, in one call', async () => {
    const http = scriptedHttp(
      handlers(
        goalDetail({ status: 'paused', pauseReason: 'awaiting_reconcile' }),
        workspace('p-alice', 'member'),
        {
          list_goal_unresolved_actions: () => ({
            items: [
              {
                actionRequestId: 'ar-1',
                stepRunId: 'sr-fetch',
                stepKey: 'fetch',
                gatekeeperId: GATE_ID,
                actionKindTag: 'cert.replace',
                failedAt: '2026-10-20T00:05:00.000Z',
                needs: 'finding',
                platformCheck: null,
              },
            ],
          }),
          reconcile_goal_action: () => ({
            goalRunId: 'goal-1',
            status: 'paused',
            changed: true,
            action: {
              actionRequestId: 'ar-1',
              status: 'failed',
              failureKind: 'outcome_unknown',
              reconciliation: 'effect_absent',
              reconciliationDecisionId: 'd1',
              reexecuteDecisionId: 'd2',
            },
          }),
        },
      ),
    );
    renderPage(http);
    fireEvent.click(await screen.findByTestId('goal-reconcile-record'));
    const first = await screen.findByTestId('goal-reconcile-record-confirm');
    fireEvent.click(within(first).getByLabelText('没有生效'));
    fireEvent.click(within(first).getByTestId('goal-reconcile-reexecute'));
    fireEvent.change(within(first).getByTestId('goal-op-note'), { target: { value: '写到一半' } });
    await discard('goal-reconcile-record-confirm');
    // Discarded, nothing of it is there when the dialog is opened again: no finding, no re-run.
    fireEvent.click(await screen.findByTestId('goal-reconcile-record'));
    const confirm = await screen.findByTestId('goal-reconcile-record-confirm');
    const button = within(confirm).getByTestId('confirm-button') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect((within(confirm).getByTestId('goal-op-note') as HTMLTextAreaElement).value).toBe('');
    fireEvent.click(within(confirm).getByLabelText('没有生效'));
    expect(
      (within(confirm).getByTestId('goal-reconcile-reexecute') as HTMLInputElement).checked,
    ).toBe(false);
    fireEvent.click(within(confirm).getByTestId('goal-reconcile-reexecute'));
    fireEvent.click(button);
    await waitFor(() =>
      expect(http.calls.find((call) => call.name === 'reconcile_goal_action')?.params).toEqual({
        goalRunId: 'goal-1',
        actionRequestId: 'ar-1',
        verdict: 'effect_absent',
        reexecute: true,
      }),
    );
  });

  it('a 409 because the goal moved on reads it again and says what it is now', async () => {
    let refused = false;
    const http = scriptedHttp(
      handlers(
        goalDetail({ status: 'paused', pauseReason: 'requested' }),
        workspace('p-alice', 'member'),
        {
          get_goal: () =>
            refused
              ? goalDetail({ status: 'cancelled', updatedAt: '2026-10-20T13:00:00.000Z' })
              : goalDetail({ status: 'paused', pauseReason: 'requested' }),
          resume_goal: () => {
            refused = true;
            throw new HttpError('capability_error', 'goal is cancelled', 'illegal_transition');
          },
        },
      ),
    );
    renderPage(http);
    fireEvent.click(await screen.findByTestId('goal-op-resume'));
    const confirm = await screen.findByTestId('goal-op-resume-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(screen.getByTestId('goal-op-done').textContent).toMatch(
        /刚才的操作没有执行。页面已经刷新：它现在是「已取消」/,
      ),
    );
  });

  it('UX P2-1 on #872: after the goal’s verification did not pass, the resume dialog says it verifies again and reruns no step', async () => {
    const failedVerification = goalDetail({
      status: 'paused',
      pauseReason: 'needs_decision',
      steps: [stepRun({ status: 'succeeded' })],
      acceptance: {
        rounds: [
          {
            round: 1,
            planRevision: 1,
            openedAt: '2026-10-20T00:04:00.000Z',
            checks: [
              {
                checkKey: 'certs',
                kind: 'observe_predicate',
                status: 'failed',
                check: {
                  gatekeeperId: GATE_ID,
                  operation: 'cert.list',
                  expect: { path: 'expiring', op: 'eq', value: 0 },
                },
                fact: null,
                prompt: null,
                review: null,
                attempts: 1,
                lastError: 'predicate_unsatisfied',
                observationId: null,
                factId: null,
                decisionId: null,
                nextAttemptAt: null,
                settledAt: '2026-10-20T00:05:00.000Z',
                overridden: false,
              },
            ],
          },
        ],
        steps: [],
        absenceBaselines: [],
        baselinesRequired: true,
        checkBaselines: [],
        overriddenChecks: [],
      },
    });
    renderPage(scriptedHttp(handlers(failedVerification, workspace('p-alice', 'member'))));
    fireEvent.click(await screen.findByTestId('goal-op-resume'));
    const confirm = await screen.findByTestId('goal-op-resume-confirm');
    expect(
      within(confirm).getByText(
        '所有步骤都已完成：继续后平台重新验收目标（第 2 轮），不会重跑步骤',
      ),
    ).toBeTruthy();
    expect(within(confirm).queryByTestId('goal-op-resume-retry')).toBeNull();
  });

  it('a 409 for something of the goal, the goal itself unchanged, says nothing moved on', async () => {
    const http = scriptedHttp(
      handlers(
        goalDetail({ status: 'paused', pauseReason: 'requested' }),
        workspace('p-alice', 'member'),
        {
          resume_goal: () => {
            throw new HttpError('capability_error', 'step has a live task', 'illegal_transition');
          },
        },
      ),
    );
    renderPage(http);
    fireEvent.click(await screen.findByTestId('goal-op-resume'));
    const confirm = await screen.findByTestId('goal-op-resume-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() => expect(reads(http)).toBe(2));
    const said = (await screen.findByTestId('goal-op-done')).textContent ?? '';
    expect(said).toMatch(/此刻不能执行，什么也没改；目标仍是「已暂停」/);
    expect(said).not.toMatch(/刚变了/);
    expect(within(confirm).getByText(/此刻不能执行，什么也没改/)).toBeTruthy();
  });

  it('a 409 whose re-read fails says nothing about where the goal stands', async () => {
    let refused = false;
    const http = scriptedHttp(
      handlers(
        goalDetail({ status: 'paused', pauseReason: 'requested' }),
        workspace('p-alice', 'member'),
        {
          get_goal: () => {
            if (refused) throw new HttpError('network', 'offline');
            return goalDetail({ status: 'paused', pauseReason: 'requested' });
          },
          resume_goal: () => {
            refused = true;
            throw new HttpError('capability_error', 'step has a live task', 'illegal_transition');
          },
        },
      ),
    );
    renderPage(http);
    fireEvent.click(await screen.findByTestId('goal-op-resume'));
    const confirm = await screen.findByTestId('goal-op-resume-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() => expect(reads(http)).toBe(2));
    await waitFor(() => expect(screen.queryByTestId('goal-op-done')).toBeNull());
  });

  it('ending as achieved lists the checks recorded as passed on the requester’s word', async () => {
    const http = scriptedHttp(
      handlers(
        goalDetail({
          status: 'paused',
          pauseReason: 'requested',
          steps: [stepRun({ status: 'succeeded' })],
        }),
        workspace('p-alice', 'member'),
      ),
    );
    renderPage(http);
    fireEvent.click(await screen.findByTestId('goal-op-end'));
    const confirm = await screen.findByTestId('goal-op-end-confirm');
    fireEvent.change(within(confirm).getByTestId('goal-op-end-outcome'), {
      target: { value: 'achieved' },
    });
    expect(within(confirm).getByTestId('confirm-impact').textContent).toMatch(
      /记为「请求人判定通过」并写进审计：certs（在门「.*」上观察 /,
    );
  });

  describe('C-006 TR3b: a scheduled task’s read-only run that is reported (UX on #1721)', () => {
    /** One step, no check declared — what a scheduled task's sentence makes (`promptPlan`). */
    const reportedRun = (overrides: Partial<GoalDetailWire> = {}): GoalDetailWire => {
      const base = goalDetail();
      return goalDetail({
        readOnly: true,
        fromTrigger: {
          triggerId: 'tr-1',
          triggerName: '每日巡检',
          triggerRunId: 'trr-1',
          chatId: 'chat-tr-1',
        },
        planRevision: {
          ...base.planRevision,
          plan: { steps: [{ key: 'prompt', worker: { definitionId: 'w-ro', version: 1 } }] },
        },
        steps: [stepRun({ id: 'sr-prompt', stepKey: 'prompt', status: 'succeeded' })],
        status: 'completed',
        outcome: 'reported',
        outcomeBasis: null,
        endedAt: '2026-10-20T00:20:00.000Z',
        ...overrides,
      });
    };

    it('its requester opens the scheduled task’s conversation from the note; the acceptance section asks no one', async () => {
      renderPage(scriptedHttp(handlers(reportedRun(), workspace('p-alice', 'member'))));
      const note = await screen.findByTestId('goal-state-note');
      await waitFor(() =>
        expect(within(note).getByTestId('goal-trigger-chat-link').getAttribute('href')).toBe(
          hrefs.chat('chat-tr-1'),
        ),
      );
      expect(note.textContent).toBe(
        '已汇报：定时任务的只读运行，步骤都已完成；没有验收，不判达成与否。结果见定时任务的对话。',
      );
      const acceptance = screen.getByTestId('goal-acceptance');
      expect(within(acceptance).getByTestId('goal-acceptance-implicit').textContent).toBe(
        '计划没有写验收检查：这是定时任务的只读运行，所有步骤完成后记为「已汇报」，不判达成与否，也不请请求人确认。',
      );
      expect(within(acceptance).queryByTestId('goal-acceptance-not-started')).toBeNull();
      expect(acceptance.textContent).not.toMatch(/由请求人确认|只凭请求人确认/);
    });

    it('anyone else reads the same sentence, not a link to a conversation that is not theirs', async () => {
      const http = scriptedHttp(handlers(reportedRun(), workspace('p-owner', 'owner')));
      renderPage(http);
      const note = await screen.findByTestId('goal-state-note');
      // Who reads is known: `get_workspace` asked, and its answer landed.
      await waitFor(() => expect(http.calls.map((call) => call.name)).toContain('get_workspace'));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(note.textContent).toMatch(/结果见定时任务的对话。$/);
      expect(within(note).queryByTestId('goal-trigger-chat-link')).toBeNull();
    });

    it('says so while it runs too; a run that may act, or was verified before, still asks the requester', async () => {
      const running = reportedRun({
        status: 'running',
        outcome: null,
        endedAt: null,
        steps: [stepRun({ id: 'sr-prompt', stepKey: 'prompt', status: 'running' })],
      });
      const { unmount } = renderPage(
        scriptedHttp(handlers(running, workspace('p-alice', 'member'))),
      );
      expect((await screen.findByTestId('goal-acceptance-implicit')).textContent).toMatch(
        /记为「已汇报」/,
      );
      expect(screen.queryByTestId('goal-acceptance-not-started')).toBeNull();
      unmount();

      renderPage(
        scriptedHttp(handlers({ ...running, readOnly: false }, workspace('p-alice', 'member'))),
      );
      expect((await screen.findByTestId('goal-acceptance-implicit')).textContent).toBe(
        '计划没有写验收检查：所有步骤完成后，由请求人确认目标是否达成。',
      );
      expect(screen.getByTestId('goal-acceptance-not-started')).toBeTruthy();
    });
  });
});
