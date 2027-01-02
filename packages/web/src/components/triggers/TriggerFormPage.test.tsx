// @vitest-environment jsdom
import { TRIGGER_PROMPT_BUDGET_DEFAULT, type TriggerDetailWire } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import {
  CREATOR,
  OWNER,
  PROCEDURE_ID,
  TRIGGER_ID,
  pendingChangeDetail,
  procedureRow,
  trigger,
  triggerDetail,
  workspaceAs,
} from '../../lib/trigger-fixtures.test-helpers.js';
import { browserTimeZone } from '../../lib/triggers.js';
import { TriggerFormPage } from './TriggerFormPage.js';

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

type Role = Parameters<typeof workspaceAs>[1];

function handlers(
  reader: { id: string; role: Role },
  extra: Record<string, (params: unknown) => unknown> = {},
) {
  return {
    get_workspace: () => workspaceAs(reader.id, reader.role),
    list_procedures: () => ({ items: [procedureRow()] }),
    preview_trigger_schedule: () => ({
      nextRunsAt: ['2026-12-05T01:00:00.000Z', '2026-12-06T01:00:00.000Z'],
      minIntervalMinutes: 15,
      promptBudget: TRIGGER_PROMPT_BUDGET_DEFAULT,
    }),
    ...extra,
  };
}

function renderForm(http: CapabilityCaller, triggerId?: string) {
  const onSaved = vi.fn();
  render(
    <PermissionsProvider>
      <TriggerFormPage http={http} triggerId={triggerId} onSaved={onSaved} />
    </PermissionsProvider>,
  );
  return onSaved;
}

const asCreator = { id: CREATOR, role: 'builder' as const };
const asMember = { id: CREATOR, role: 'member' as const };

const PROMPT_ACTION = {
  kind: 'prompt',
  text: '看一下各主机的磁盘使用',
  workerDefinitionId: '00000000-0000-4000-8000-0000000000f9',
  workerVersion: 1,
} as const;

const callsOf = (http: { calls: { name: string; params: unknown }[] }, name: string) =>
  http.calls.filter((call) => call.name === name);

describe('TriggerFormPage (S11 TR2b)', () => {
  it('新建: says what is still needed, previews the schedule, and sends the whole definition', async () => {
    const http = scriptedHttp(handlers(asCreator, { create_trigger: () => trigger() }));
    const onSaved = renderForm(http);

    const submit = (await screen.findByTestId('trigger-form-submit')) as HTMLButtonElement;
    expect(submit.textContent).toBe('建好并生效');
    expect(submit.disabled).toBe(true);
    expect(screen.getByTestId('trigger-form-missing').textContent).toContain('填写名字');
    expect(screen.getByTestId('trigger-form-no-internet').textContent).toContain(
      '不能直接访问公网',
    );

    // RS2: a run that waits for a person takes the times after it with it.
    expect(screen.getByTestId('trigger-form-paused-run').textContent).toMatch(
      /之后每个时间点都会跳过，直到你处理完那一次；开工前的检查和流程写的不一样，也会让它停在第一步之前。$/,
    );

    fireEvent.change(screen.getByTestId('trigger-form-name'), { target: { value: '每日巡检' } });
    await waitFor(() =>
      expect(
        within(screen.getByTestId('trigger-form-procedure')).getByRole('option', {
          name: `${procedureRow().name} · v${procedureRow().version}`,
        }),
      ).toBeTruthy(),
    );
    fireEvent.change(screen.getByTestId('trigger-form-procedure'), {
      target: { value: PROCEDURE_ID },
    });
    // The kernel reads the schedule, once typing settles.
    expect(await screen.findAllByTestId('trigger-form-preview-time')).toHaveLength(2);
    expect(callsOf(http, 'preview_trigger_schedule').at(-1)?.params).toEqual({
      schedule: { kind: 'cron', expression: '0 9 * * *', timezone: browserTimeZone() },
      count: 5,
    });

    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(callsOf(http, 'create_trigger')[0]?.params).toEqual({
      name: '每日巡检',
      schedule: { kind: 'cron', expression: '0 9 * * *', timezone: browserTimeZone() },
      action: { kind: 'procedure', procedureId: PROCEDURE_ID },
      readOnly: false,
      budget: { maxTokens: 100000, maxSteps: 10, maxRevisions: 0, maxWallClockSeconds: 3600 },
      pauseAfterFailures: 3,
    });
  });

  it('修改 sends only what changed, with the revision it was opened at', async () => {
    const http = scriptedHttp(
      handlers(asCreator, {
        get_trigger: () => triggerDetail(),
        update_trigger: () => trigger({ name: '每晚巡检', revision: 2 }),
      }),
    );
    const onSaved = renderForm(http, TRIGGER_ID);

    const name = (await screen.findByTestId('trigger-form-name')) as HTMLInputElement;
    expect(name.value).toBe('每日巡检');
    const submit = screen.getByTestId('trigger-form-submit');
    expect(submit.textContent).toBe('保存改动');
    // As it is: nothing to send.
    fireEvent.click(submit);
    expect(await screen.findByTestId('trigger-form-unchanged')).toBeTruthy();
    expect(callsOf(http, 'update_trigger')).toHaveLength(0);

    fireEvent.change(name, { target: { value: '每晚巡检' } });
    expect(screen.queryByTestId('trigger-form-unchanged')).toBeNull();
    fireEvent.click(submit);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(callsOf(http, 'update_trigger')[0]?.params).toEqual({
      triggerId: TRIGGER_ID,
      revision: 1,
      name: '每晚巡检',
    });
  });

  it('says a proposal of the entry agent’s still waiting lapses once a change is saved (S11 TR3c)', async () => {
    renderForm(
      scriptedHttp(handlers(asCreator, { get_trigger: () => pendingChangeDetail() })),
      TRIGGER_ID,
    );
    expect((await screen.findByTestId('trigger-form-pending-proposal')).textContent).toContain(
      '第 2 版还在等你确认。你保存改动后，那份提议就作废',
    );
    cleanup();
    renderForm(
      scriptedHttp(handlers(asCreator, { get_trigger: () => triggerDetail() })),
      TRIGGER_ID,
    );
    await screen.findByTestId('trigger-form-name');
    expect(screen.queryByTestId('trigger-form-pending-proposal')).toBeNull();
  });

  it('a change refused because it moved on shows it as it now is and says so', async () => {
    let changed = false;
    const http = scriptedHttp(
      handlers(asCreator, {
        get_trigger: (): TriggerDetailWire =>
          changed ? triggerDetail({ name: '周报', revision: 2 }) : triggerDetail(),
        update_trigger: () => {
          changed = true;
          throw new HttpError('capability_error', 'revision 1 is not current', 'trigger_changed');
        },
      }),
    );
    const onSaved = renderForm(http, TRIGGER_ID);
    fireEvent.change(await screen.findByTestId('trigger-form-name'), {
      target: { value: '每晚巡检' },
    });
    fireEvent.click(screen.getByTestId('trigger-form-submit'));
    expect((await screen.findByTestId('trigger-form-stale')).textContent).toContain(
      '你的改动没有保存',
    );
    await waitFor(() =>
      expect((screen.getByTestId('trigger-form-name') as HTMLInputElement).value).toBe('周报'),
    );
    expect(onSaved).not.toHaveBeenCalled();
  });

  // A Procedure with nothing but a question: it makes no goal (#1718 UX P2).
  const manual = () =>
    procedureRow({
      id: '00000000-0000-4000-8000-000000000093',
      name: '手动巡检',
      steps: [{ kind: 'approval', description: '找值班的人批' }],
    });

  it('a Procedure that makes no goal is offered greyed out, saying why (#1718 UX P2)', async () => {
    const http = scriptedHttp(
      handlers(asCreator, { list_procedures: () => ({ items: [procedureRow(), manual()] }) }),
    );
    renderForm(http);
    // Options are looked for in the Procedure list only: a role query over the whole form is slow.
    const procedures = within(await screen.findByTestId('trigger-form-procedure'));
    const option = (await procedures.findByRole('option', {
      name: '手动巡检 · v2（没有运行 Worker 或执行动作的步骤，不能定时运行）',
    })) as HTMLOptionElement;
    expect(option.disabled).toBe(true);
    expect(
      (procedures.getByRole('option', { name: `${procedureRow().name} · v2` }) as HTMLOptionElement)
        .disabled,
    ).toBe(false);
    expect(screen.getByTestId('trigger-form-no-plan-hint').textContent).toMatch(
      /^灰掉的流程现在建不成目标/,
    );
  });

  // GO19b: a Procedure that acts by itself, with a checkpoint one of its actions does not wait for.
  const GATE = '00000000-0000-4000-8000-0000000000aa';
  const acting = (overrides: Parameters<typeof procedureRow>[0] = {}) => {
    const act = { kind: 'operation', gatekeeperId: GATE, operationName: 'svc.restart' } as const;
    return procedureRow({
      steps: [
        { kind: 'approval', description: '现在重启吗？', key: 'ask', timeoutSeconds: 7200 },
        { ...act, key: 'act', params: { site: 'east' } },
        { ...act, key: 'again', dependsOn: [] },
      ],
      operations: [
        { stepIndex: 1, operationVersion: 1, acts: true },
        { stepIndex: 2, operationVersion: 1, acts: true },
      ],
      ...overrides,
    });
  };
  const withActing = (extra: Record<string, (params: unknown) => unknown> = {}) =>
    scriptedHttp(
      handlers(asCreator, {
        list_procedures: () => ({ items: [acting()] }),
        list_gatekeepers: () => ({ items: [{ id: GATE, name: 'web-gate' }] }),
        ...extra,
      }),
    );

  it('GO19b: says what each run does by itself, and that its checkpoints may outwait a run', async () => {
    renderForm(withActing({ get_trigger: () => triggerDetail() }), TRIGGER_ID);
    const runs = await screen.findByTestId('trigger-form-runs');
    await waitFor(() => expect(runs.textContent).toContain('web-gate'));
    expect(
      within(within(runs).getByTestId('trigger-form-runs-actions'))
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual([
      expect.stringMatching(/^步骤 act：在门「web-gate」上执行 svc\.restart，参数 .*east/),
      '步骤 again：在门「web-gate」上执行 svc.restart，不带参数',
    ]);
    expect(within(runs).getByTestId('trigger-form-runs-unheld').textContent).toMatch(
      /^步骤 again 不等检查点 ask/,
    );
    expect(within(runs).getByTestId('trigger-form-runs-waits').textContent).toMatch(
      /^它有 1 个检查点要等人回答。.*下一次到点会跳过。$/,
    );

    // Two hours for the answer, an hour for the run: raised, both fit.
    expect(screen.getByTestId('trigger-form-wait-over').textContent).toMatch(
      /检查点最多会等 2 小时/,
    );
    fireEvent.click(screen.getByTestId('trigger-form-raise-wall-clock'));
    expect(screen.queryByTestId('trigger-form-wait-over')).toBeNull();
    const limit = document.activeElement as HTMLInputElement;
    expect(limit.value).toBe('180');
  });

  it('GO19b: runs that only read cannot use a Procedure that acts: said before it is sent', async () => {
    const http = withActing({ get_trigger: () => triggerDetail({ readOnly: false }) });
    renderForm(http, TRIGGER_ID);
    await screen.findByTestId('trigger-form-runs');
    expect(screen.queryByTestId('trigger-form-read-only-acts')).toBeNull();
    fireEvent.click(screen.getByTestId('trigger-form-read-only'));
    expect(screen.getByTestId('trigger-form-read-only-acts').textContent).toMatch(
      /^这个流程会执行动作/,
    );
    expect(screen.getByTestId('trigger-form-missing').textContent).toContain(
      '取消勾选「每次运行只读」，或者换一个流程',
    );
    expect((screen.getByTestId('trigger-form-submit') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('trigger-form-read-only'));
    expect((screen.getByTestId('trigger-form-submit') as HTMLButtonElement).disabled).toBe(false);
  });

  it('GO19b: one that keeps an earlier version is told that what it does cannot be listed, until it moves to the latest', async () => {
    renderForm(
      withActing({
        list_procedures: () => ({ items: [acting({ version: 3 })] }),
        get_trigger: () => triggerDetail(),
      }),
      TRIGGER_ID,
    );
    const older = await screen.findByTestId('trigger-form-older-version');
    expect(older.textContent).toBe(
      '它现在用的 v2 每次运行会不会执行动作，在这里看不到；勾上改用 v3，就按那一版列。',
    );
    expect(screen.queryByTestId('trigger-form-runs')).toBeNull();
    fireEvent.click(screen.getByTestId('trigger-form-move-to-latest'));
    expect(screen.queryByTestId('trigger-form-older-version')).toBeNull();
    expect(await screen.findByTestId('trigger-form-runs')).toBeTruthy();
  });

  it('GO19b: a Procedure that only runs Workers says nothing of this', async () => {
    renderForm(
      scriptedHttp(handlers(asCreator, { get_trigger: () => triggerDetail() })),
      TRIGGER_ID,
    );
    await screen.findByTestId('trigger-form-name');
    await waitFor(() =>
      expect(
        within(screen.getByTestId('trigger-form-procedure')).getAllByRole('option').length,
      ).toBeGreaterThan(1),
    );
    expect(screen.queryByTestId('trigger-form-runs')).toBeNull();
    expect(screen.queryByTestId('trigger-form-older-version')).toBeNull();
    expect(screen.queryByTestId('trigger-form-wait-over')).toBeNull();
  });

  it('one it runs already (made before this was checked) stays chosen, and says why it cannot save (#1718 UX P2)', async () => {
    const pinned = manual();
    const pinnedToManual = scriptedHttp(
      handlers(asCreator, {
        list_procedures: () => ({ items: [procedureRow(), pinned] }),
        get_trigger: () =>
          triggerDetail({
            action: {
              kind: 'procedure',
              procedureId: pinned.id,
              procedureName: pinned.name,
              version: 2,
              parameters: null,
            },
          } as Partial<TriggerDetailWire>),
      }),
    );
    renderForm(pinnedToManual, TRIGGER_ID);
    expect((await screen.findByTestId('trigger-form-no-plan')).textContent).toMatch(
      /没有运行 Worker 或执行动作的步骤.*换一个流程才能保存/,
    );
    expect(
      (
        within(screen.getByTestId('trigger-form-procedure')).getByRole('option', {
          name: /^手动巡检/,
        }) as HTMLOptionElement
      ).disabled,
    ).toBe(false);
  });

  it('a refusal that names fields lands on them; the rest is listed above the button', async () => {
    const http = scriptedHttp(
      handlers(asCreator, {
        get_trigger: () => triggerDetail(),
        update_trigger: () => {
          throw new HttpError('capability_error', 'invalid', 'invalid_params', {
            problems: [
              'schedule.expression: this expression matches no date (like 30 February)',
              'budget: above the workspace limit',
              'Procedure step 2 calls "svc.status", which is observe-class — an operation step acts; what only looks is the check of a verify step, or a worker step\'s',
              'something the form does not place',
            ],
          });
        },
      }),
    );
    renderForm(http, TRIGGER_ID);
    fireEvent.change(await screen.findByTestId('trigger-form-expression'), {
      target: { value: '0 9 30 2 *' },
    });
    fireEvent.click(screen.getByTestId('trigger-form-submit'));
    // The rest above the button, in the person's words; the kernel's own text only under 技术细节
    // where the sentence cannot say what it does (#1718 UX P2).
    const rest = await screen.findByTestId('trigger-form-problems');
    expect(
      within(rest)
        .getAllByRole('listitem')
        .map((item) => item.firstChild?.textContent),
    ).toEqual([
      '不能用这个版本生成目标：第 2 步（svc.status）只查看，不改动系统，而目标里的动作步骤是要动手的。要查看，改用「验证」步骤的检查，或者交给 Worker 步骤。',
      '这个流程现在建不成目标',
    ]);
    expect(within(rest).getByTestId('trigger-form-problem-detail').textContent).toBe(
      'something the form does not place',
    );
    const expression = screen.getByTestId('trigger-form-expression');
    const describedBy = expression.getAttribute('aria-describedby') ?? '';
    const errorId = describedBy.split(' ').find((part) => part.endsWith('-error'));
    expect(errorId).toBeDefined();
    expect(document.getElementById(errorId as string)?.textContent).toBe(
      '这个表达式匹配不到任何日期（比如 2 月 30 日）',
    );
    expect(within(screen.getByTestId('trigger-form-budget')).getByRole('alert').textContent).toBe(
      'budget: above the workspace limit',
    );
    // Typing again clears what the kernel said.
    fireEvent.change(expression, { target: { value: '0 9 * * *' } });
    expect(screen.queryByTestId('trigger-form-problems')).toBeNull();
  });

  it('an auditor cannot make one; no one but its creator changes one', async () => {
    renderForm(scriptedHttp(handlers({ id: CREATOR, role: 'auditor' as Role })));
    expect((await screen.findByTestId('trigger-form-forbidden')).textContent).toContain(
      '要有成员或以上的角色',
    );
    cleanup();

    renderForm(
      scriptedHttp(handlers({ id: OWNER, role: 'owner' }, { get_trigger: () => triggerDetail() })),
      TRIGGER_ID,
    );
    expect((await screen.findByTestId('trigger-form-not-editable')).textContent).toContain(
      '只有它的创建人能修改它',
    );
    cleanup();

    renderForm(
      scriptedHttp(
        handlers(asCreator, {
          get_trigger: () => triggerDetail({ status: 'deleted', nextRunAt: null }),
        }),
      ),
      TRIGGER_ID,
    );
    expect((await screen.findByTestId('trigger-form-not-editable')).textContent).toContain(
      '它已经结束、删除或还在等确认',
    );
  });
});

describe('TriggerFormPage: a scheduled task that hands over a sentence (S11 TR3b)', () => {
  it('a member makes one: no Procedure to pick, always read-only, the platform’s budget unless lowered', async () => {
    const http = scriptedHttp(
      handlers(asMember, { create_trigger: () => trigger({ action: PROMPT_ACTION }) }),
    );
    const onSaved = renderForm(http);

    const text = await screen.findByTestId('trigger-form-prompt');
    // A member runs no Procedure: neither the choice nor the list is offered.
    expect(screen.queryByTestId('trigger-form-action-kind')).toBeNull();
    expect(screen.queryByTestId('trigger-form-procedure')).toBeNull();
    const readOnly = screen.getByTestId('trigger-form-read-only') as HTMLInputElement;
    expect(readOnly.checked).toBe(true);
    expect(readOnly.disabled).toBe(true);
    expect(screen.getByTestId('trigger-form-missing').textContent).toContain('写这段话');
    expect(screen.getByTestId('trigger-form-no-internet').textContent).toContain(
      '不能直接访问公网',
    );

    fireEvent.change(screen.getByTestId('trigger-form-name'), { target: { value: '磁盘巡检' } });
    fireEvent.change(text, { target: { value: '看一下各主机的磁盘使用' } });
    // The platform's budget comes with the schedule's preview: a member cannot read the settings.
    await waitFor(() =>
      expect(screen.getByTestId('trigger-form-prompt-budget').textContent).toContain(
        'Token 200000、步骤尝试 3、计划修订 0、用时 30 分钟',
      ),
    );
    expect(screen.queryByTestId('trigger-form-budget-maxTokens')).toBeNull();

    const submit = screen.getByTestId('trigger-form-submit') as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(callsOf(http, 'create_trigger')[0]?.params).toEqual({
      name: '磁盘巡检',
      schedule: { kind: 'cron', expression: '0 9 * * *', timezone: browserTimeZone() },
      action: { kind: 'prompt', text: '看一下各主机的磁盘使用' },
      pauseAfterFailures: 3,
    });
    expect(callsOf(http, 'list_procedures')).toHaveLength(0);
  });

  it('a builder picks it instead of a Procedure, and may lower its budget, never above the platform’s', async () => {
    const http = scriptedHttp(
      handlers(asCreator, { create_trigger: () => trigger({ action: PROMPT_ACTION }) }),
    );
    const onSaved = renderForm(http);
    fireEvent.click(await screen.findByTestId('trigger-form-action-prompt'));
    expect(screen.queryByTestId('trigger-form-procedure')).toBeNull();
    fireEvent.change(screen.getByTestId('trigger-form-name'), { target: { value: '磁盘巡检' } });
    fireEvent.change(screen.getByTestId('trigger-form-prompt'), {
      target: { value: '看一下各主机的磁盘使用' },
    });
    await waitFor(() =>
      expect(screen.getByTestId('trigger-form-prompt-budget').textContent).toContain(
        'Token 200000',
      ),
    );

    // Unticked, it starts from the platform's.
    fireEvent.click(screen.getByTestId('trigger-form-prompt-budget-default'));
    const tokens = screen.getByTestId('trigger-form-budget-maxTokens') as HTMLInputElement;
    expect(tokens.value).toBe('200000');
    fireEvent.change(tokens, { target: { value: '300000' } });
    expect(within(screen.getByTestId('trigger-form-budget')).getByRole('alert').textContent).toBe(
      '不能超过平台给「一段话」定的上限：Token 最多 200000',
    );
    expect((screen.getByTestId('trigger-form-submit') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(tokens, { target: { value: '50000' } });
    fireEvent.click(screen.getByTestId('trigger-form-submit'));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(callsOf(http, 'create_trigger')[0]?.params).toEqual({
      name: '磁盘巡检',
      schedule: { kind: 'cron', expression: '0 9 * * *', timezone: browserTimeZone() },
      action: { kind: 'prompt', text: '看一下各主机的磁盘使用' },
      budget: { maxTokens: 50000, maxSteps: 3, maxRevisions: 0, maxWallClockSeconds: 1800 },
      pauseAfterFailures: 3,
    });
  });

  it('one whose pinned Worker is gone says so, and saving it as it is re-pins', async () => {
    const http = scriptedHttp(
      handlers(asCreator, {
        get_trigger: () =>
          triggerDetail({
            action: PROMPT_ACTION,
            budget: { maxTokens: 50000, maxSteps: 2, maxRevisions: 0, maxWallClockSeconds: 600 },
            status: 'paused',
            pauseReason: 'procedure_unpublished',
            pausedByAuthority: null,
            nextRunAt: null,
          } as Partial<TriggerDetailWire>),
        update_trigger: () => trigger({ action: PROMPT_ACTION, revision: 2 }),
      }),
    );
    const onSaved = renderForm(http, TRIGGER_ID);
    expect((await screen.findByTestId('trigger-form-pin-gone')).textContent).toContain(
      '保存一次就会换成工作区现在可用的只读 Worker，之后再恢复它',
    );
    expect((screen.getByTestId('trigger-form-prompt') as HTMLTextAreaElement).value).toBe(
      '看一下各主机的磁盘使用',
    );
    fireEvent.click(screen.getByTestId('trigger-form-submit'));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(callsOf(http, 'update_trigger')[0]?.params).toEqual({
      triggerId: TRIGGER_ID,
      revision: 1,
      action: { kind: 'prompt', text: '看一下各主机的磁盘使用' },
    });
  });

  it('one made with the platform’s budget reads as taking it, and stays as the person leaves the box (#1724 UX)', async () => {
    const http = scriptedHttp(
      handlers(asMember, {
        get_trigger: () =>
          triggerDetail({ action: PROMPT_ACTION, budget: TRIGGER_PROMPT_BUDGET_DEFAULT }),
        // Each read answers its own copy, as one off the wire does.
        preview_trigger_schedule: () => ({
          nextRunsAt: ['2026-12-05T01:00:00.000Z'],
          minIntervalMinutes: 15,
          promptBudget: { ...TRIGGER_PROMPT_BUDGET_DEFAULT },
        }),
      }),
    );
    renderForm(http, TRIGGER_ID);
    const box = (await screen.findByTestId(
      'trigger-form-prompt-budget-default',
    )) as HTMLInputElement;
    await waitFor(() => expect(box.checked).toBe(true));
    expect(screen.queryByTestId('trigger-form-budget-maxTokens')).toBeNull();
    expect(screen.getByTestId('trigger-form-prompt-budget').textContent).toContain(
      '保存时按平台现在的数值记下',
    );

    // Unticked, it stays unticked when the schedule is read again.
    fireEvent.click(box);
    expect(box.checked).toBe(false);
    const previews = callsOf(http, 'preview_trigger_schedule').length;
    fireEvent.change(screen.getByTestId('trigger-form-expression'), {
      target: { value: '0 10 * * *' },
    });
    await waitFor(() =>
      expect(callsOf(http, 'preview_trigger_schedule').length).toBeGreaterThan(previews),
    );
    expect(box.checked).toBe(false);
    expect((screen.getByTestId('trigger-form-budget-maxTokens') as HTMLInputElement).value).toBe(
      '200000',
    );
  });

  it('one whose budget is above a lowered ceiling says so; taking the platform’s sends it', async () => {
    const http = scriptedHttp(
      handlers(asMember, {
        get_trigger: () => triggerDetail({ action: PROMPT_ACTION }),
        update_trigger: () => trigger({ action: PROMPT_ACTION, revision: 2 }),
      }),
    );
    const onSaved = renderForm(http, TRIGGER_ID);
    // The fixture's 10 steps and 60 minutes are above the platform's 3 and 30.
    await waitFor(() =>
      expect(within(screen.getByTestId('trigger-form-budget')).getByRole('alert').textContent).toBe(
        '不能超过平台给「一段话」定的上限：步骤尝试最多 3、用时最多 30 分钟',
      ),
    );
    expect((screen.getByTestId('trigger-form-submit') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('trigger-form-prompt-budget-default'));
    fireEvent.click(screen.getByTestId('trigger-form-submit'));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(callsOf(http, 'update_trigger')[0]?.params).toEqual({
      triggerId: TRIGGER_ID,
      revision: 1,
      budget: TRIGGER_PROMPT_BUDGET_DEFAULT,
    });
  });

  it('a Procedure whose Worker is missing names the step by its place, the kernel’s words under 技术细节 (#1720 UX P3)', async () => {
    const missing =
      'step "step-1": WorkerDefinition 00000000-0000-4000-8000-0000000000f9@1 does not exist';
    const http = scriptedHttp(
      handlers(asCreator, {
        create_trigger: () => {
          throw new HttpError('capability_error', 'invalid', 'invalid_params', {
            problems: [missing],
          });
        },
      }),
    );
    renderForm(http);
    fireEvent.change(await screen.findByTestId('trigger-form-name'), {
      target: { value: '每日巡检' },
    });
    await screen.findByRole('option', { name: `${procedureRow().name} · v2` });
    fireEvent.change(screen.getByTestId('trigger-form-procedure'), {
      target: { value: PROCEDURE_ID },
    });
    const submit = screen.getByTestId('trigger-form-submit') as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    const rest = await screen.findByTestId('trigger-form-problems');
    expect(within(rest).getByRole('listitem').firstChild?.textContent).toBe(
      '这个流程的第 1 步要运行的 Worker 版本在这个工作区里没有：换一个流程，或先在「能力目录」里把那个 Worker 发布出来',
    );
    expect(within(rest).getByTestId('trigger-form-problem-detail').textContent).toBe(missing);
  });
});
