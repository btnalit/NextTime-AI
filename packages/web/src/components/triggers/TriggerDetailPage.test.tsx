// @vitest-environment jsdom
import type { TriggerDetailWire } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import { type CapabilityCaller, type PushSource, SILENT_PUSH_SOURCE } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { hrefs } from '../../lib/router.js';
import {
  CHAT_ID,
  CREATOR,
  GATE_NAMES,
  GOAL_ID,
  OWNER,
  TRIGGER_ID,
  actingProcedureRow,
  pendingChangeDetail,
  procedureAction,
  proposedTriggerDetail,
  triggerDetail,
  triggerRun,
  workspaceAs,
} from '../../lib/trigger-fixtures.test-helpers.js';
import { TriggerDetailPage } from './TriggerDetailPage.js';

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
  detail: () => TriggerDetailWire,
  extra: Record<string, (params: unknown) => unknown> = {},
) {
  return {
    get_workspace: () => workspaceAs(reader.id, reader.role),
    get_trigger: detail,
    list_trigger_runs: () => ({ items: [] }),
    resolve_refs: () => ({ items: [] }),
    ...extra,
  };
}

function renderPage(http: CapabilityCaller, pushes: PushSource = SILENT_PUSH_SOURCE) {
  render(
    <PermissionsProvider>
      <TriggerDetailPage http={http} pushes={pushes} triggerId={TRIGGER_ID} />
    </PermissionsProvider>,
  );
}

const asCreator = { id: CREATOR, role: 'builder' as const };
const asOwner = { id: OWNER, role: 'owner' as const };

/** Opens one operation's confirm and confirms it. */
async function confirmOp(op: string) {
  fireEvent.click(await screen.findByTestId(`trigger-op-${op}`));
  const confirm = await screen.findByTestId(`trigger-op-${op}-confirm`);
  fireEvent.click(within(confirm).getByTestId('confirm-button'));
}

const heldDetail = () =>
  triggerDetail({
    status: 'paused',
    pauseReason: 'requested',
    pausedBy: OWNER,
    pausedByAuthority: 'owner',
    nextRunAt: null,
  });

describe('TriggerDetailPage (S11 TR2b)', () => {
  it('its creator sees what it runs and when, its runs with the goals they started, and its conversation', async () => {
    const http = scriptedHttp(
      handlers(asCreator, () => triggerDetail(), {
        list_trigger_runs: () => ({
          items: [
            triggerRun(),
            triggerRun({
              id: 'run-2',
              cause: 'manual',
              outcome: 'skipped',
              skipReason: 'overlap',
              goalRunId: null,
              goalStatus: null,
            }),
          ],
        }),
      }),
    );
    renderPage(http);

    expect(await screen.findByRole('heading', { level: 1, name: '每日巡检' })).toBeTruthy();
    const trail = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
    expect(trail.getByText('每日巡检').closest('[aria-current="page"]')).not.toBeNull();
    expect(trail.getByRole('link', { name: '定时任务' }).getAttribute('href')).toBe(
      hrefs.triggers(),
    );
    expect(screen.getByTestId('trigger-schedule').textContent).toBe('每天 09:00（Asia/Shanghai）');
    expect(screen.getByTestId('trigger-next').textContent).toBe('2026-12-05 09:00 (Asia/Shanghai)');
    expect(screen.getByTestId('trigger-action').textContent).toContain('巡检');
    expect(screen.getByTestId('trigger-no-internet').textContent).toContain('不能直接访问');
    expect(screen.getByTestId('trigger-chat-link').getAttribute('href')).toBe(hrefs.chat(CHAT_ID));
    const runs = await screen.findAllByTestId('trigger-run');
    expect(runs).toHaveLength(2);
    expect(
      within(runs[0] as HTMLElement)
        .getByTestId('trigger-run-goal')
        .getAttribute('href'),
    ).toBe(hrefs.goal(GOAL_ID));
    expect(runs[1]?.textContent).toContain('立即运行');
    expect(runs[1]?.textContent).toContain('上一次的目标还没结束');
    expect(screen.getAllByTestId('trigger-revision')).toHaveLength(1);

    // Hers to run, pause, change and delete; nothing of an owner's.
    for (const op of ['runNow', 'pause', 'edit', 'delete']) {
      expect(screen.getByTestId(`trigger-op-${op}`)).toBeTruthy();
    }
    expect(screen.getByTestId('trigger-op-pause').textContent).toBe('暂停');
    expect(screen.getByTestId('trigger-op-edit').getAttribute('href')).toBe(
      hrefs.editTrigger(TRIGGER_ID),
    );
    expect(screen.queryByTestId('trigger-op-hold')).toBeNull();
    expect(screen.queryByTestId('trigger-op-release')).toBeNull();
  });

  it('立即运行 says what the run did and reads it again', async () => {
    let outcome: 'started' | 'skipped' = 'started';
    const http = scriptedHttp(
      handlers(asCreator, () => triggerDetail(), {
        run_trigger_now: () =>
          outcome === 'started'
            ? triggerRun({ cause: 'manual' })
            : triggerRun({
                cause: 'manual',
                outcome: 'skipped',
                skipReason: 'daily_cap_unset',
                goalRunId: null,
                goalStatus: null,
              }),
      }),
    );
    renderPage(http);
    await confirmOp('runNow');
    await waitFor(() =>
      expect(screen.getByTestId('trigger-op-done').textContent).toBe(
        '已立即运行：目标已经建好，结果会写回它的对话',
      ),
    );
    expect(http.calls.find((call) => call.name === 'run_trigger_now')?.params).toEqual({
      triggerId: TRIGGER_ID,
    });
    await waitFor(() =>
      expect(http.calls.filter((call) => call.name === 'get_trigger').length).toBe(2),
    );

    outcome = 'skipped';
    await confirmOp('runNow');
    await waitFor(() =>
      expect(screen.getByTestId('trigger-op-done').textContent).toBe(
        '这次没有运行：工作区没有设日成本上限',
      ),
    );
  });

  it('a workspace owner’s pause on someone else’s is a hold, and says so before and after', async () => {
    const http = scriptedHttp(
      handlers(asOwner, () => triggerDetail(), {
        pause_trigger: () => heldDetail(),
      }),
    );
    renderPage(http);
    const pause = await screen.findByTestId('trigger-op-pause');
    expect(pause.textContent).toBe('暂停并锁定');
    // Not the owner's to run or change; theirs to delete.
    expect(screen.queryByTestId('trigger-op-runNow')).toBeNull();
    expect(screen.queryByTestId('trigger-op-edit')).toBeNull();
    expect(screen.getByTestId('trigger-op-delete')).toBeTruthy();
    // Someone else's conversation is not linked.
    expect(screen.queryByTestId('trigger-chat-link')).toBeNull();

    fireEvent.click(pause);
    const confirm = await screen.findByTestId('trigger-op-pause-confirm');
    expect(within(confirm).getByTestId('confirm-impact').textContent).toContain('你的暂停是锁定');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(screen.getByTestId('trigger-op-done').textContent).toBe('定时任务已暂停并锁定'),
    );
  });

  it('its creator, held, sees why 恢复 and 立即运行 wait and cannot lift the hold; an owner can', async () => {
    const creator = scriptedHttp(handlers(asCreator, heldDetail));
    renderPage(creator);
    // Who holds it, and what that means for its creator (#1718 UX P3-3).
    expect((await screen.findByTestId('trigger-held')).textContent).toBe(
      '你不能恢复或立即运行，要等所有者解除锁定',
    );
    expect(screen.getByTestId('trigger-pause-reason').textContent).toMatch(
      /^工作区所有者.*锁定了它$/,
    );
    for (const op of ['runNow', 'resume']) {
      const button = screen.getByTestId(`trigger-op-${op}`) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      expect(button.getAttribute('aria-describedby')).toBe(`trigger-op-${op}-wait`);
    }
    expect(screen.getAllByTestId('trigger-op-wait').map((wait) => wait.textContent)).toEqual([
      '立即运行：工作区所有者锁定了它，要等所有者解除锁定',
      '恢复：工作区所有者锁定了它，要等所有者解除锁定',
    ]);
    expect(screen.queryByTestId('trigger-op-release')).toBeNull();
    // Still hers to change or delete.
    expect(screen.getByTestId('trigger-op-edit')).toBeTruthy();
    expect(screen.getByTestId('trigger-op-delete')).toBeTruthy();
    cleanup();

    const owner = scriptedHttp(
      handlers(asOwner, heldDetail, {
        release_trigger_hold: () => triggerDetail({ status: 'paused', pauseReason: 'requested' }),
      }),
    );
    renderPage(owner);
    await screen.findByTestId('trigger-op-release');
    expect(screen.queryByTestId('trigger-op-hold')).toBeNull();
    expect(screen.queryByTestId('trigger-op-resume')).toBeNull();
    await confirmOp('release');
    await waitFor(() =>
      expect(screen.getByTestId('trigger-op-done').textContent).toBe('锁定已解除'),
    );
    expect(owner.calls.find((call) => call.name === 'release_trigger_hold')?.params).toEqual({
      triggerId: TRIGGER_ID,
    });
  });

  it('an owner holds one its creator paused', async () => {
    const http = scriptedHttp(
      handlers(
        asOwner,
        () =>
          triggerDetail({
            status: 'paused',
            pauseReason: 'requested',
            pausedBy: CREATOR,
            pausedByAuthority: 'creator',
            nextRunAt: null,
          }),
        { pause_trigger: () => heldDetail() },
      ),
    );
    renderPage(http);
    await confirmOp('hold');
    await waitFor(() =>
      expect(screen.getByTestId('trigger-op-done').textContent).toBe('定时任务已锁定'),
    );
    expect(screen.queryByTestId('trigger-op-pause')).toBeNull();
    expect(screen.queryByTestId('trigger-op-release')).toBeNull();
  });

  it('a refusal because it moved on reads it again and says so', async () => {
    let refused = false;
    const http = scriptedHttp(
      handlers(
        asCreator,
        () =>
          refused
            ? triggerDetail({ status: 'deleted', nextRunAt: null, endedAt: '2026-12-04T02:00:00Z' })
            : triggerDetail({ status: 'paused', pauseReason: 'requested', nextRunAt: null }),
        {
          resume_trigger: () => {
            refused = true;
            throw new HttpError('capability_error', 'trigger is deleted', 'illegal_transition');
          },
        },
      ),
    );
    renderPage(http);
    await confirmOp('resume');
    await waitFor(() =>
      expect(screen.getByTestId('trigger-op-done').textContent).toContain(
        '它在你打开之后变了，页面已经刷新',
      ),
    );
    // Deleted: nothing left to do to it, so the confirm went with its button.
    await waitFor(() => expect(screen.queryByTestId('trigger-operations')).toBeNull());
  });

  it('删除 asks for its name typed and the acknowledgement first', async () => {
    const http = scriptedHttp(
      handlers(asCreator, () => triggerDetail(), {
        delete_trigger: () => triggerDetail({ status: 'deleted', nextRunAt: null }),
      }),
    );
    renderPage(http);
    fireEvent.click(await screen.findByTestId('trigger-op-delete'));
    const confirm = await screen.findByTestId('trigger-op-delete-confirm');
    const button = within(confirm).getByTestId('confirm-button') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.change(within(confirm).getByTestId('confirm-typed-name'), {
      target: { value: '每日巡检' },
    });
    fireEvent.click(within(confirm).getByTestId('confirm-acknowledge'));
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() =>
      expect(screen.getByTestId('trigger-op-done').textContent).toBe('定时任务已删除'),
    );
    expect(http.calls.find((call) => call.name === 'delete_trigger')?.params).toEqual({
      triggerId: TRIGGER_ID,
    });
  });

  it('one the reader may not see reads as not found; one never run says how runs are recorded', async () => {
    const hidden = scriptedHttp(
      handlers(asCreator, () => {
        throw new HttpError('capability_error', 'trigger not found', 'not_found');
      }),
    );
    renderPage(hidden);
    expect((await screen.findByTestId('trigger-not-found')).textContent).toContain(
      '找不到这个定时任务',
    );
    cleanup();

    renderPage(scriptedHttp(handlers(asCreator, () => triggerDetail())));
    expect((await screen.findByTestId('trigger-runs-empty')).textContent).toContain('还没有运行过');
  });
});

describe('TriggerDetailPage: a scheduled task whose Procedure takes actions (GO19b)', () => {
  const listed = (version: number) => ({
    list_procedures: () => ({ items: [actingProcedureRow(version)] }),
    list_gatekeepers: () => GATE_NAMES,
  });

  it('its overview lists what each run does and what it starts with, to its creator in their name', async () => {
    const detail = () => triggerDetail({ action: procedureAction(2, { site: 'east' }) });
    renderPage(scriptedHttp(handlers(asCreator, detail, listed(2))));
    const runs = await screen.findByTestId('trigger-action-runs');
    await waitFor(() =>
      expect(within(runs).getByRole('listitem').textContent).toBe(
        '步骤 act：在门「web-gate」上执行 svc.restart，不带参数',
      ),
    );
    expect(runs.textContent).toContain('以你的名义');
    expect(screen.getByTestId('trigger-action-parameters').textContent).toMatch(
      /^启动参数：site = east$/,
    );

    cleanup();
    renderPage(scriptedHttp(handlers(asOwner, detail, listed(2))));
    expect((await screen.findByTestId('trigger-action-runs')).textContent).toContain(
      '以创建人的名义',
    );
  });

  it('a version no longer listed: said as it is, with no advice about a task already confirmed', async () => {
    renderPage(
      scriptedHttp(
        handlers(asCreator, () => triggerDetail({ action: procedureAction(2) }), listed(3)),
      ),
    );
    expect((await screen.findByTestId('trigger-action-unseen')).textContent).toBe(
      'v2 已经不是这个流程最新发布的版本，它会做什么在这里看不到。',
    );
    expect(screen.queryByTestId('trigger-action-runs')).toBeNull();

    // One still to be decided says what to do about it, to the person deciding.
    cleanup();
    const waiting = () => proposedTriggerDetail({ action: procedureAction(2) });
    renderPage(scriptedHttp(handlers(asCreator, waiting, listed(3))));
    expect((await screen.findByTestId('trigger-action-unseen')).textContent).toMatch(
      /拿不准就拒绝，请智能体按最新的版本重新提。$/,
    );
  });

  it('a new proposal: its page lists the actions, and the confirm names them first', async () => {
    renderPage(
      scriptedHttp(
        handlers(asCreator, () => proposedTriggerDetail({ action: procedureAction(2) }), {
          ...listed(2),
          preview_trigger_schedule: () => ({
            nextRunsAt: [],
            minIntervalMinutes: 15,
            promptBudget: null,
          }),
        }),
      ),
    );
    expect((await screen.findByTestId('trigger-action-runs')).textContent).toContain('svc.restart');
    fireEvent.click(screen.getByTestId('trigger-proposal-confirm'));
    const confirm = await screen.findByTestId('trigger-proposal-confirm-confirm');
    await waitFor(() =>
      expect(within(confirm).getByTestId('confirm-impact').children[0]?.textContent).toMatch(
        /^每次运行由平台以你的名义执行 1 个动作：svc\.restart（步骤 act）/,
      ),
    );
  });

  it('a change of the version: both say what each run does, and the advice is for the change alone', async () => {
    const detail = pendingChangeDetail({ action: procedureAction(2) });
    const to = (version: number) => ({
      ...detail,
      revisions: detail.revisions.map((row) =>
        row.revision === 2 ? { ...row, action: procedureAction(version) } : row,
      ),
    });
    const page = (version: number, listed: unknown) =>
      renderPage(
        scriptedHttp(
          handlers(asCreator, () => to(version), {
            list_procedures: () => ({ items: [listed] }),
            list_gatekeepers: () => GATE_NAMES,
            preview_trigger_schedule: () => ({
              nextRunsAt: [],
              minIntervalMinutes: 15,
              promptBudget: null,
            }),
          }),
        ),
      );
    const latest = actingProcedureRow(3);
    page(3, { ...latest, inUse: actingProcedureRow(2) });
    const now = await screen.findByTestId('trigger-proposal-summary-action-now');
    await waitFor(() =>
      expect(within(now).getByTestId('trigger-proposal-action-runs').textContent).toContain(
        'svc.restart',
      ),
    );

    // Neither is listed: only the change is the reader's to turn down.
    cleanup();
    page(3, actingProcedureRow(4));
    await waitFor(() =>
      expect(screen.getAllByTestId('trigger-proposal-action-unseen')).toHaveLength(2),
    );
    const inForce = screen.getByTestId('trigger-proposal-summary-action-now');
    expect(within(inForce).getByTestId('trigger-proposal-action-unseen').textContent).toMatch(
      /^v2 .*看不到。$/,
    );
    expect(screen.getByTestId('trigger-proposal-summary-action').textContent).toContain(
      '拿不准就拒绝',
    );
  });

  it('a version published while the page is open: a proposal of it is read, never called outdated', async () => {
    const runsV2 = triggerDetail({ action: procedureAction(2) });
    const toV3 = pendingChangeDetail({ action: procedureAction(2) });
    const proposed = {
      ...toV3,
      revisions: toV3.revisions.map((row) =>
        row.revision === 2 ? { ...row, action: procedureAction(3) } : row,
      ),
    };
    let detail: TriggerDetailWire = runsV2;
    let procedures: () => unknown = () => ({ items: [actingProcedureRow(2)] });
    let pushed: () => void = () => undefined;
    const http = scriptedHttp(
      handlers(asCreator, () => detail, {
        list_procedures: () => procedures(),
        list_gatekeepers: () => GATE_NAMES,
        preview_trigger_schedule: () => ({
          nextRunsAt: [],
          minIntervalMinutes: 15,
          promptBudget: null,
        }),
      }),
    );
    renderPage(http, {
      ...SILENT_PUSH_SOURCE,
      onTriggerUpdated: (handler) => {
        pushed = () => handler({} as never);
        return () => undefined;
      },
    });
    await screen.findByTestId('trigger-action-runs');

    let answer: (list: unknown) => void = () => undefined;
    let refuse: (error: unknown) => void = () => undefined;
    procedures = () =>
      new Promise((resolve, reject) => {
        answer = resolve;
        refuse = reject;
      });
    detail = proposed;
    pushed();
    const row = await screen.findByTestId('trigger-proposal-summary-action');
    const of = (state: string) => within(row).findByTestId(`trigger-proposal-action-${state}`);
    expect(await of('reading')).toBeTruthy();
    expect(row.textContent).not.toContain('拿不准就拒绝');
    // Not read again: that is not "no longer the latest" either.
    refuse(new HttpError('network', 'boom'));
    fireEvent.click(within(await of('unread')).getByRole('button', { name: '重试' }));
    await of('reading');
    answer({ items: [actingProcedureRow(3)] });
    expect((await of('runs')).textContent).toContain('svc.restart');
    fireEvent.click(screen.getByTestId('trigger-proposal-confirm'));
    const confirm = await screen.findByTestId('trigger-proposal-confirm-confirm');
    expect(within(confirm).getByTestId('confirm-impact').children[0]?.textContent).toMatch(
      /^每次运行由平台以你的名义执行 1 个动作：/,
    );
  });

  it('a sentence changed to a Procedure: the proposal’s Procedure is read', async () => {
    const detail = pendingChangeDetail({ action: proposedTriggerDetail().action });
    const change = {
      ...detail,
      revisions: detail.revisions.map((row) =>
        row.revision === 2 ? { ...row, action: procedureAction(2) } : row,
      ),
    };
    renderPage(
      scriptedHttp(
        handlers(asCreator, () => change, {
          ...listed(2),
          preview_trigger_schedule: () => ({
            nextRunsAt: [],
            minIntervalMinutes: 15,
            promptBudget: null,
          }),
        }),
      ),
    );
    expect((await screen.findByTestId('trigger-proposal-action-runs')).textContent).toContain(
      'svc.restart',
    );
  });

  it('the confirm names the steps that start whatever a checkpoint is answered', async () => {
    const row = actingProcedureRow(2);
    const steps = [
      row.steps[0],
      { kind: 'approval', description: '可以重启吗', key: 'ask' },
      { ...(row.steps[1] as object), dependsOn: ['scan'] },
    ];
    renderPage(
      scriptedHttp(
        handlers(asCreator, () => proposedTriggerDetail({ action: procedureAction(2) }), {
          list_procedures: () => ({ items: [{ ...row, steps }] }),
          list_gatekeepers: () => GATE_NAMES,
          preview_trigger_schedule: () => ({
            nextRunsAt: [],
            minIntervalMinutes: 15,
            promptBudget: null,
          }),
        }),
      ),
    );
    await screen.findByTestId('trigger-action-runs-unheld');
    fireEvent.click(screen.getByTestId('trigger-proposal-confirm'));
    const confirm = await screen.findByTestId('trigger-proposal-confirm-confirm');
    const line = within(confirm).getByTestId('confirm-impact').children[1];
    expect(line?.textContent).toMatch(/^步骤 act 不等检查点 ask/);
    expect(line?.getAttribute('data-tone')).toBe('warn');
  });

  it('not read, then read after 重试: its page and its confirm say the same', async () => {
    let readable = false;
    renderPage(
      scriptedHttp(
        handlers(asCreator, () => proposedTriggerDetail({ action: procedureAction(2) }), {
          ...listed(2),
          list_procedures: () => {
            if (!readable) throw new HttpError('network', 'boom');
            return { items: [actingProcedureRow(2)] };
          },
          preview_trigger_schedule: () => ({
            nextRunsAt: [],
            minIntervalMinutes: 15,
            promptBudget: null,
          }),
        }),
      ),
    );
    const firstImpact = async () => {
      fireEvent.click(screen.getByTestId('trigger-proposal-confirm'));
      const confirm = await screen.findByTestId('trigger-proposal-confirm-confirm');
      const text = within(confirm).getByTestId('confirm-impact').children[0]?.textContent;
      fireEvent.click(within(confirm).getByTestId('confirm-cancel'));
      return text;
    };
    const unread = await screen.findByTestId('trigger-action-unread');
    expect(await firstImpact()).toMatch(/^读不到这个流程/);
    readable = true;
    fireEvent.click(within(unread).getByRole('button', { name: '重试' }));
    expect(await screen.findByTestId('trigger-action-runs')).toBeTruthy();
    expect(await firstImpact()).toMatch(/^每次运行由平台以你的名义执行 1 个动作：/);
  });

  it('not read: 刷新 reads the Procedure again with the rest of the page', async () => {
    let readable = false;
    renderPage(
      scriptedHttp(
        handlers(asCreator, () => triggerDetail({ action: procedureAction(2) }), {
          ...listed(2),
          list_procedures: () => {
            if (!readable) throw new HttpError('network', 'boom');
            return { items: [actingProcedureRow(2)] };
          },
        }),
      ),
    );
    await screen.findByTestId('trigger-action-unread');
    readable = true;
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByTestId('trigger-action-runs')).toBeTruthy();
  });

  it('on a later page: being read until it is there, and 重试 asks for a page that failed again', async () => {
    let readable = false;
    let fail: (() => void) | undefined;
    renderPage(
      scriptedHttp(
        handlers(asCreator, () => triggerDetail({ action: procedureAction(2) }), {
          ...listed(2),
          list_procedures: (params) => {
            if ((params as { cursor?: string }).cursor === undefined) {
              return { items: [{ ...actingProcedureRow(1), id: 'another' }], nextCursor: 'p2' };
            }
            if (readable) return { items: [actingProcedureRow(2)] };
            return new Promise((_resolve, reject) => {
              fail = () => reject(new HttpError('network', 'boom'));
            });
          },
        }),
      ),
    );
    await waitFor(() => expect(fail).toBeDefined());
    expect(screen.getByTestId('trigger-action-reading').textContent).toContain('正在读');
    expect(screen.queryByTestId('trigger-action-unseen')).toBeNull();
    fail?.();
    const unread = await screen.findByTestId('trigger-action-unread');
    readable = true;
    fireEvent.click(within(unread).getByRole('button', { name: '重试' }));
    expect(await screen.findByTestId('trigger-action-runs')).toBeTruthy();
  });

  it('a change of what it starts with shows both, and what each run does once', async () => {
    const detail = pendingChangeDetail({ action: procedureAction(2, { site: 'east' }) });
    const change = {
      ...detail,
      revisions: detail.revisions.map((row) =>
        row.revision === 2 ? { ...row, action: procedureAction(2, { site: 'west' }) } : row,
      ),
    };
    renderPage(
      scriptedHttp(
        handlers(asCreator, () => change, {
          ...listed(2),
          preview_trigger_schedule: () => ({
            nextRunsAt: [],
            minIntervalMinutes: 15,
            promptBudget: null,
          }),
        }),
      ),
    );
    const row = await screen.findByTestId('trigger-proposal-summary-action');
    expect(row.textContent).toMatch(/启动参数：site = west/);
    expect(screen.getByTestId('trigger-proposal-summary-action-now').textContent).toMatch(
      /启动参数：site = east/,
    );
    await waitFor(() =>
      expect(within(row).getAllByTestId('trigger-proposal-action-runs')).toHaveLength(1),
    );
  });
});

describe('TriggerDetailPage: a scheduled task that hands over a sentence (S11 TR3b)', () => {
  const PROMPT_ACTION = {
    kind: 'prompt',
    text: '看一下各主机的磁盘使用',
    workerDefinitionId: '00000000-0000-4000-8000-0000000000f9',
    workerVersion: 1,
  } as const;

  it('says what it hands over and to whom: the workspace’s read-only Worker, not the entry agent', async () => {
    renderPage(scriptedHttp(handlers(asCreator, () => triggerDetail({ action: PROMPT_ACTION }))));
    expect((await screen.findByTestId('trigger-action')).textContent).toBe(
      '把一段话交给只读 Worker：看一下各主机的磁盘使用',
    );
    expect(screen.getByTestId('trigger-worker').textContent).toContain(
      'v1 · 工作区的只读 Worker，不是你的智能体：只能读和报告',
    );
  });

  it('when the Worker it pinned is gone, its pause and its skipped runs say so, not a Procedure version', async () => {
    renderPage(
      scriptedHttp(
        handlers(
          asCreator,
          () =>
            triggerDetail({
              action: PROMPT_ACTION,
              status: 'paused',
              pauseReason: 'procedure_unpublished',
              pausedBy: null,
              pausedByAuthority: null,
              nextRunAt: null,
            } as Partial<TriggerDetailWire>),
          {
            list_trigger_runs: () => ({
              items: [
                triggerRun({
                  outcome: 'skipped',
                  skipReason: 'target_unpublished',
                  goalRunId: null,
                  goalStatus: null,
                }),
              ],
            }),
          },
        ),
      ),
    );
    expect((await screen.findByTestId('trigger-pause-reason')).textContent).toBe(
      '它钉住的只读 Worker 已不可用，平台暂停了它。修改并保存一次就会换成现在可用的，之后再恢复',
    );
    const [run] = await screen.findAllByTestId('trigger-run');
    expect(run?.textContent).toContain('它钉住的只读 Worker 已不可用');
    expect(run?.textContent).not.toContain('流程版本');
  });
});

describe('TriggerDetailPage: a proposal its entry agent made (S11 TR3c)', () => {
  const preview = () => ({
    nextRunsAt: ['2027-01-01T03:00:00.000Z'],
    minIntervalMinutes: 15,
    promptBudget: { maxTokens: 100000, maxSteps: 10, maxRevisions: 0, maxWallClockSeconds: 3600 },
  });

  it('a new one leads with its next times and deadline; its person confirms it, naming revision 1', async () => {
    let detail = proposedTriggerDetail();
    const http = scriptedHttp(
      handlers(asCreator, () => detail, {
        preview_trigger_schedule: preview,
        confirm_trigger: () => {
          detail = proposedTriggerDetail({ status: 'active', revision: 1, pendingRevision: null });
          return detail;
        },
      }),
    );
    renderPage(http);

    const panel = await screen.findByTestId('trigger-proposal');
    expect(within(panel).getByTestId('trigger-proposal-intro').textContent).toContain(
      '下面的「概览」就是它提议的内容',
    );
    // Its definition is the overview's; the panel holds what the overview does not.
    expect(within(panel).queryByTestId('trigger-proposal-summary-schedule')).toBeNull();
    await waitFor(() =>
      expect(within(panel).getByTestId('trigger-proposal-summary-next').textContent).toContain(
        '2027-01-01 03:00',
      ),
    );
    expect(within(panel).getByTestId('trigger-proposal-summary-expires')).toBeTruthy();
    expect(screen.getByTestId('trigger-revision-expires')).toBeTruthy();
    // Nothing else may be done to it while it waits: no run, pause, edit or delete.
    expect(screen.queryByTestId('trigger-operations')).toBeNull();

    fireEvent.click(within(panel).getByTestId('trigger-proposal-confirm'));
    const confirm = await screen.findByTestId('trigger-proposal-confirm-confirm');
    // Legacy 1050: said where the person agrees to runs nobody is there for.
    expect(within(confirm).getByTestId('confirm-impact').textContent).toContain('不能直接访问公网');
    expect(within(confirm).getByTestId('confirm-impact').textContent).toContain(
      '某次运行停下来等你决定时，之后每个时间点都会跳过',
    );
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(screen.getByTestId('trigger-op-done').textContent).toBe('定时任务已确认，开始生效'),
    );
    expect(http.calls.find((call) => call.name === 'confirm_trigger')?.params).toEqual({
      triggerId: TRIGGER_ID,
      revision: 1,
    });
    await waitFor(() => expect(screen.queryByTestId('trigger-proposal')).toBeNull());
  });

  it('a change shows only what it changes, beside what is in force; a workspace owner sees it wait for its creator', async () => {
    const creator = scriptedHttp(
      handlers(asCreator, pendingChangeDetail, { preview_trigger_schedule: preview }),
    );
    renderPage(creator);
    const panel = await screen.findByTestId('trigger-proposal');
    expect(
      within(panel).getByTestId('trigger-proposal-summary-schedule-now').textContent,
    ).toContain('每天 09:00');
    expect(within(panel).getByTestId('trigger-proposal-summary-budget')).toBeTruthy();
    expect(within(panel).queryByTestId('trigger-proposal-summary-action')).toBeNull();
    expect(within(panel).queryByTestId('trigger-proposal-summary-name')).toBeNull();
    expect(within(panel).getByTestId('trigger-proposal-actions')).toBeTruthy();
    // The revision in force keeps its own operations meanwhile.
    expect(screen.getByTestId('trigger-op-pause')).toBeTruthy();
    cleanup();

    const owner = scriptedHttp(
      handlers(asOwner, pendingChangeDetail, { preview_trigger_schedule: preview }),
    );
    renderPage(owner);
    const seen = await screen.findByTestId('trigger-proposal');
    expect(within(seen).getByTestId('trigger-proposal-intro').textContent).toContain(
      '它等创建人确认',
    );
    expect(within(seen).queryByTestId('trigger-proposal-actions')).toBeNull();
  });

  it('删除 says the proposal waiting beside it lapses with it', async () => {
    const http = scriptedHttp(
      handlers(asCreator, pendingChangeDetail, { preview_trigger_schedule: preview }),
    );
    renderPage(http);
    fireEvent.click(await screen.findByTestId('trigger-op-delete'));
    const confirm = await screen.findByTestId('trigger-op-delete-confirm');
    expect(confirm.textContent).toContain('还在等确认的第 2 版随之作废');
  });
});
