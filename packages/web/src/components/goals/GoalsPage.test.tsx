// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Decisions, DecisionsProvider } from '../../hooks/useDecisions.js';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import { type CapabilityCaller, SILENT_PUSH_SOURCE } from '../../lib/clients.js';
import { stepApproval } from '../checkpoints/checkpoint-fixtures.test-helpers.js';
import { GoalsPage } from './GoalsPage.js';
import { goalRun } from './goal-fixtures.test-helpers.js';

afterEach(() => {
  cleanup();
  // The filter lives in the address.
  window.history.replaceState(null, '', '#/work/goals');
});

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

const PRINCIPALS = {
  items: [
    { id: 'p-alice', displayName: 'alice', kind: 'human', role: 'member' },
    { id: 'p-bob', displayName: 'bob', kind: 'human', role: 'member' },
  ],
};

function renderPage(http: CapabilityCaller, onOpen = vi.fn()) {
  render(
    <PermissionsProvider>
      <GoalsPage http={http} pushes={SILENT_PUSH_SOURCE} onOpen={onOpen} />
    </PermissionsProvider>,
  );
  return onOpen;
}

describe('GoalsPage (S11 GO6)', () => {
  it('walks every page of list_goals and shows each goal’s state, requester, steps and spend', async () => {
    const http = scriptedHttp({
      list_goals: (params) =>
        (params as { cursor?: string }).cursor === 'c2'
          ? {
              items: [
                goalRun({
                  id: 'goal-2',
                  status: 'paused',
                  pauseReason: 'requested',
                  pausedBy: 'p-owner',
                  pausedByAuthority: 'owner',
                  statement: '清理旧备份',
                }),
              ],
            }
          : { items: [goalRun()], nextCursor: 'c2' },
      list_principals: () => PRINCIPALS,
    });
    const onOpen = renderPage(http);

    const rows = await screen.findAllByTestId('goal-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('把三台主机的证书都换成新签发的');
    expect(rows[0]?.textContent).toMatch(/进行中/);
    expect(rows[0]?.textContent).toMatch(/0 \/ 2 步/);
    await waitFor(() => expect(rows[0]?.textContent).toContain('alice'));
    expect(within(rows[1] as HTMLElement).getByTestId('goal-row-pause-reason').textContent).toMatch(
      /有人暂停了它（所有者锁定）/,
    );

    fireEvent.click(rows[1] as HTMLElement);
    expect(onOpen).toHaveBeenCalledWith('goal-2');
  });

  it('legacy 1065 (UX P3 on #1749): a goal that waits for its requester alone reads 等请求人确认 in the list', async () => {
    renderPage(
      scriptedHttp({
        list_goals: () => ({
          items: [
            goalRun({ id: 'goal-wait', status: 'verifying', awaitingConfirmation: true }),
            goalRun({ id: 'goal-check', status: 'verifying', awaitingConfirmation: false }),
          ],
        }),
        list_principals: () => PRINCIPALS,
      }),
    );
    const rows = await screen.findAllByTestId('goal-row');
    const chip = (row: HTMLElement | undefined) => row?.querySelector('.chip');
    expect(chip(rows[0])?.textContent).toBe('等请求人确认');
    expect(chip(rows[0])?.getAttribute('data-status')).toBe('awaiting_requester');
    expect(chip(rows[1])?.textContent).toBe('验收中');
  });

  it('offers the requester filter only when the goals have more than one requester, picked from them', async () => {
    const http = scriptedHttp({
      list_goals: () => ({
        items: [
          goalRun({ id: 'goal-a' }),
          goalRun({ id: 'goal-b', onBehalfOf: 'p-bob', statement: '升级数据库' }),
        ],
      }),
      list_principals: () => PRINCIPALS,
    });
    renderPage(http);
    const filter = (await screen.findByTestId('goals-requester-filter')) as HTMLSelectElement;
    await waitFor(() =>
      expect([...filter.options].map((option) => option.textContent)).toEqual([
        '全部',
        'alice',
        'bob',
      ]),
    );
    fireEvent.change(filter, { target: { value: 'p-bob' } });
    const rows = screen.getAllByTestId('goal-row');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain('升级数据库');
  });

  it('a member’s own goals (one requester) show no requester filter; the tabs split open from finished', async () => {
    const http = scriptedHttp({
      list_goals: () => ({
        items: [
          goalRun({ id: 'goal-open' }),
          goalRun({
            id: 'goal-done',
            status: 'completed',
            outcome: 'achieved',
            outcomeBasis: 'verified_by_check',
            statement: '已完成的那个',
            endedAt: '2026-10-21T00:00:00.000Z',
          }),
        ],
      }),
      list_principals: () => PRINCIPALS,
    });
    renderPage(http);
    await screen.findAllByTestId('goal-row');
    expect(screen.queryByTestId('goals-requester-filter')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /已结束/ }));
    const rows = screen.getAllByTestId('goal-row');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toMatch(/达成/);
  });

  it('RS3: a goal its requester marked as not achieved afterwards says so beside its outcome', async () => {
    const done = { status: 'completed', outcome: 'achieved', outcomeBasis: 'requester' } as const;
    const refutation = {
      id: 'ref-1',
      cause: 'surfaced_later',
      reason: '第二天又过期了',
      givenBy: 'p-alice',
      givenAt: '2026-10-21T00:00:00.000Z',
      withdrawnBy: null,
      withdrawnAt: null,
      withdrawalNote: null,
    } as const;
    renderPage(
      scriptedHttp({
        list_goals: () => ({
          items: [
            goalRun({ id: 'goal-a', ...done, refutation }),
            goalRun({ id: 'goal-b', ...done }),
          ],
        }),
        list_principals: () => PRINCIPALS,
      }),
    );
    const rows = await screen.findAllByTestId('goal-row');
    expect(rows[0]?.querySelector('[data-status="achieved"]')).toBeTruthy();
    expect(within(rows[0] as HTMLElement).getByTestId('goal-row-refuted').textContent).toBe(
      '事后标为没达成',
    );
    expect(within(rows[1] as HTMLElement).queryByTestId('goal-row-refuted')).toBeNull();
  });

  const caller = (id: string, role: string) => () => ({
    id: 'ws-1',
    name: 'Acme',
    createdAt: '2026-01-01T00:00:00Z',
    principalCount: 2,
    gatekeeperCount: 0,
    caller: { id, role, displayName: 'Ana', kind: 'human' },
  });
  const statements = () =>
    screen.queryAllByTestId('goal-row').map((row) => row.querySelector('a')?.textContent);

  it('11b: an owner tells their own goals from the workspace’s; 等我决定 is only what waits on them', async () => {
    const http = scriptedHttp({
      list_goals: () => ({
        items: [
          goalRun({ id: 'g1', status: 'proposed', statement: 'mine, to confirm' }),
          goalRun({ id: 'g2', status: 'proposed', onBehalfOf: 'p-bob', statement: 'bob’s' }),
          goalRun({ id: 'g3', statement: 'mine, running' }),
          goalRun({
            id: 'g4',
            status: 'paused',
            pauseReason: 'requested',
            pausedByAuthority: 'owner',
            statement: 'mine, held',
          }),
        ],
      }),
      list_principals: () => PRINCIPALS,
      get_workspace: caller('p-alice', 'owner'),
    });
    renderPage(http);
    fireEvent.click(await screen.findByTestId('goals-status-waiting'));
    expect(statements()).toEqual(['mine, to confirm']);
    expect(screen.getAllByTestId('goal-row-waits')).toHaveLength(1);
    expect(window.location.hash).toBe('#/work/goals?status=waiting');

    fireEvent.click(screen.getByTestId('goals-status-all'));
    expect(statements()).toHaveLength(4);
    fireEvent.click(screen.getByTestId('goals-scope-mine'));
    expect(statements()).toEqual(['mine, to confirm', 'mine, running', 'mine, held']);
    expect(screen.queryByTestId('goals-requester-filter')).toBeNull();
    expect(window.location.hash).toBe('#/work/goals?scope=mine');
  });

  it('UX on #1984: someone else’s goal held at a checkpoint the reader may answer waits on them, as the bell counts it', async () => {
    const http = scriptedHttp({
      list_goals: () => ({
        items: [
          goalRun({ id: 'g1', statement: 'mine, running' }),
          goalRun({ id: 'g2', onBehalfOf: 'p-bob', statement: 'bob’s, at a checkpoint' }),
          goalRun({ id: 'g3', onBehalfOf: 'p-bob', statement: 'bob’s, running' }),
        ],
      }),
      list_principals: () => PRINCIPALS,
      get_workspace: caller('p-alice', 'owner'),
    });
    const checkpoint = {
      key: 'checkpoint:cp-1',
      kind: 'checkpoint' as const,
      title: '',
      detail: '',
      href: null,
      since: null,
      goalRunId: 'g2',
    };
    const decisions: Decisions = {
      items: [checkpoint],
      counts: { approvals: 1, goals: 0, total: 1 },
      actionCount: null,
      goalCount: 0,
      ready: true,
      incomplete: false,
      refresh: vi.fn(),
      applies: true,
    };
    render(
      <PermissionsProvider>
        <DecisionsProvider value={decisions}>
          <GoalsPage http={http} pushes={SILENT_PUSH_SOURCE} onOpen={vi.fn()} />
        </DecisionsProvider>
      </PermissionsProvider>,
    );
    fireEvent.click(await screen.findByTestId('goals-status-waiting'));
    expect(statements()).toEqual(['bob’s, at a checkpoint']);
    expect(screen.getAllByTestId('goal-row-waits')).toHaveLength(1);
  });

  it('legacy 1234: a goal of the reader’s own at a checkpoint someone else decides says whom it waits for', async () => {
    const mine = { requester: { id: 'p-alice', displayName: 'alice' }, mayDecide: false };
    const http = scriptedHttp({
      list_goals: () => ({
        items: [
          goalRun({ id: 'g1', statement: 'at a checkpoint' }),
          goalRun({ id: 'g2', statement: 'running' }),
          goalRun({
            id: 'g3',
            statement: 'paused',
            status: 'paused',
            pauseReason: 'requested',
            pausedByAuthority: 'requester',
          }),
        ],
      }),
      list_principals: () => PRINCIPALS,
      get_workspace: caller('p-alice', 'member'),
      list_step_approvals: () => ({
        items: [
          stepApproval({ ...mine, id: 'cp-1', goalRunId: 'g1' }),
          stepApproval({ ...mine, id: 'cp-2', goalRunId: 'g2', status: 'approved' }),
          stepApproval({ ...mine, id: 'cp-3', goalRunId: 'g3' }),
        ],
      }),
    });
    renderPage(http);
    const waits = await screen.findAllByTestId('goal-row-checkpoint-waits');
    expect(waits).toHaveLength(1);
    expect(waits[0]?.textContent).toBe('检查点在等你以外、能审批门「cert-gate」动作的人决定');
    expect(waits[0]?.closest('tr')?.textContent).toContain('at a checkpoint');
    expect(screen.queryByTestId('goal-row-waits')).toBeNull();
    expect(http.calls.find((call) => call.name === 'list_step_approvals')?.params).toEqual({
      view: 'requested',
      limit: 200,
    });
  });

  it('legacy 1234: with no goal of the reader’s own running, no checkpoints are read', async () => {
    const http = scriptedHttp({
      list_goals: () => ({
        items: [goalRun({ id: 'g1', onBehalfOf: 'p-bob', statement: 'bob’s, running' })],
      }),
      list_principals: () => PRINCIPALS,
      get_workspace: caller('p-alice', 'owner'),
    });
    renderPage(http);
    await screen.findByTestId('goals-list');
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    expect(http.calls.some((call) => call.name === 'list_step_approvals')).toBe(false);
  });

  it('legacy 1232: when part of what waits could not be read, the page does not say that nothing waits', async () => {
    const http = scriptedHttp({
      list_goals: () => ({ items: [goalRun({ id: 'g1', statement: 'mine, running' })] }),
      list_principals: () => PRINCIPALS,
      get_workspace: caller('p-alice', 'owner'),
    });
    const refresh = vi.fn();
    const decisions: Decisions = {
      items: [],
      counts: { approvals: 0, goals: 0, total: 0 },
      actionCount: null,
      goalCount: 0,
      ready: true,
      incomplete: true,
      refresh,
      applies: true,
    };
    render(
      <PermissionsProvider>
        <DecisionsProvider value={decisions}>
          <GoalsPage http={http} pushes={SILENT_PUSH_SOURCE} onOpen={vi.fn()} />
        </DecisionsProvider>
      </PermissionsProvider>,
    );
    const waiting = await screen.findByTestId('goals-status-waiting');
    await screen.findByTestId('goals-list');
    expect(waiting.textContent).toBe('等我决定');
    expect(screen.queryByTestId('goals-waiting-incomplete')).toBeNull();
    fireEvent.click(waiting);
    expect(screen.queryByTestId('goals-empty')).toBeNull();
    fireEvent.click(
      within(screen.getByTestId('goals-waiting-incomplete')).getByRole('button', { name: '重试' }),
    );
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('11b: the filter in the address is the one shown, and a link followed from here changes it', async () => {
    window.history.replaceState(null, '', '#/work/goals?status=paused');
    const http = scriptedHttp({
      list_goals: () => ({
        items: [
          goalRun({ id: 'g1', statement: 'running' }),
          goalRun({
            id: 'g2',
            status: 'paused',
            pauseReason: 'budget_exhausted',
            statement: 'paused',
          }),
        ],
      }),
      list_principals: () => PRINCIPALS,
    });
    renderPage(http);
    await screen.findAllByTestId('goal-row');
    expect(statements()).toEqual(['paused']);
    window.history.replaceState(null, '', '#/work/goals?status=active');
    fireEvent(window, new HashChangeEvent('hashchange'));
    expect(statements()).toEqual(['running']);
  });

  it('11b: a member sees no scope to choose; an auditor has no 等我决定', async () => {
    const handlers = {
      list_goals: () => ({ items: [goalRun()] }),
      list_principals: () => PRINCIPALS,
    };
    renderPage(scriptedHttp({ ...handlers, get_workspace: caller('p-alice', 'member') }));
    await screen.findByTestId('goals-status-waiting');
    expect(screen.queryByTestId('goals-scope-mine')).toBeNull();
    cleanup();
    renderPage(scriptedHttp({ ...handlers, get_workspace: caller('p-aud', 'auditor') }));
    await screen.findByTestId('goal-row');
    expect(screen.queryByTestId('goals-status-waiting')).toBeNull();
    expect(screen.queryByTestId('goals-scope-mine')).toBeNull();
  });

  it('11b: the budget bar reads tokens, or what ran out when the goal stopped on something else', async () => {
    const usage = { ...goalRun().usage, tokensCounted: 85_000, steps: 10 };
    const http = scriptedHttp({
      list_goals: () => ({
        items: [
          goalRun({ id: 'g1', usage }),
          goalRun({ id: 'g2', usage, status: 'paused', pauseReason: 'budget_exhausted' }),
        ],
      }),
      list_principals: () => PRINCIPALS,
    });
    renderPage(http);
    const [tokens, steps] = (await screen.findAllByTestId('goal-row-budget')) as [
      HTMLElement,
      HTMLElement,
    ];
    expect(tokens.textContent).toContain('85,000 / 100,000');
    expect(tokens.querySelector('.quota-bar-warn')).toBeTruthy();
    expect(steps.dataset.dimension).toBe('steps');
    expect(steps.textContent).toBe('步骤尝试 10 / 10');
  });

  it('no goals yet says how one comes to exist', async () => {
    const http = scriptedHttp({
      list_goals: () => ({ items: [] }),
      list_principals: () => PRINCIPALS,
    });
    renderPage(http);
    expect((await screen.findByTestId('goals-empty')).textContent).toMatch(/入口智能体/);
  });

  it('design review P3-9: an auditor’s empty list does not tell them to hand the agent a task', async () => {
    const http = scriptedHttp({
      list_goals: () => ({ items: [] }),
      list_principals: () => PRINCIPALS,
      get_workspace: () => ({
        id: 'ws-1',
        name: 'Acme',
        createdAt: '2026-01-01T00:00:00Z',
        principalCount: 2,
        gatekeeperCount: 0,
        caller: { id: 'p-aud', role: 'auditor', displayName: 'Ana', kind: 'human' },
      }),
    });
    renderPage(http);
    await waitFor(() =>
      expect(screen.getByTestId('goals-empty').textContent).toContain('成员在对话里交给'),
    );
    expect(screen.getByTestId('goals-empty').textContent).not.toContain('等你看过计划');
  });
});
