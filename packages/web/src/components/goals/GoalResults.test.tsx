// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import { type CapabilityCaller, SILENT_PUSH_SOURCE } from '../../lib/clients.js';
import { GoalsPage } from './GoalsPage.js';
import { goalRun } from './goal-fixtures.test-helpers.js';
import { BUSY_STATS, goalStats, originStats } from './goal-stats.test-helpers.js';

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '#/work/goals');
});

type Role = 'owner' | 'builder' | 'operator' | 'member' | 'auditor';

function open(hash: string, role: Role, stats: () => unknown = () => BUSY_STATS) {
  window.history.replaceState(null, '', hash);
  const calls: { name: string; params: unknown }[] = [];
  const handlers: Record<string, () => unknown> = {
    get_workspace: () => ({
      id: 'ws',
      name: 'ws',
      caller: { id: 'p-alice', role, displayName: 'p-alice', kind: 'human' },
    }),
    get_goal_stats: stats,
    list_goals: () => ({ items: [goalRun({ status: 'completed', outcome: 'achieved' })] }),
    list_principals: () => ({ items: [] }),
    list_step_approvals: () => ({ items: [] }),
  };
  const http: CapabilityCaller = {
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push({ name, params });
      const handler = handlers[name];
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler();
    }) as CapabilityCaller['call'],
  };
  render(
    <PermissionsProvider>
      <GoalsPage http={http} pushes={SILENT_PUSH_SOURCE} onOpen={vi.fn()} />
    </PermissionsProvider>,
  );
  return { asked: (name: string) => calls.filter((call) => call.name === name) };
}

const text = (testId: string) => screen.getByTestId(testId).textContent;

describe('目标 → 成效: who has it', () => {
  it.each(['owner', 'builder'] as const)('%s: a tab beside the list opens it', async (role) => {
    const { asked } = open('#/work/goals', role);
    fireEvent.click(await screen.findByRole('tab', { name: '成效' }));
    await screen.findByTestId('goal-results-body');
    expect(window.location.hash).toBe('#/work/goals?view=results');
    expect(asked('get_goal_stats')).toHaveLength(1);
  });

  it.each(['operator', 'member', 'auditor'] as const)(
    '%s: no tab, and a link to it shows the list and asks for nothing',
    async (role) => {
      const { asked } = open('#/work/goals?view=results', role);
      await screen.findByTestId('goals-list');
      expect(screen.queryByRole('tab', { name: '成效' })).toBeNull();
      expect(asked('get_goal_stats')).toEqual([]);
    },
  );

  it('the arrow keys go from tab to tab without losing their place, and 刷新 asks for what is shown', async () => {
    const { asked } = open('#/work/goals', 'owner');
    const list = await screen.findByRole('tab', { name: '列表' });
    await screen.findByTestId('goals-list');
    list.focus();
    fireEvent.keyDown(list, { key: 'ArrowRight' });
    await screen.findByTestId('goal-results-body');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: '成效' }));
    const before = asked('list_goals').length;
    const refresh = screen.getByRole('button', { name: '刷新' }) as HTMLButtonElement;
    fireEvent.click(refresh);
    expect(refresh.disabled).toBe(true);
    await waitFor(() => expect(refresh.disabled).toBe(false));
    expect(asked('get_goal_stats')).toHaveLength(2);
    expect(asked('list_goals')).toHaveLength(before);
    fireEvent.click(screen.getByRole('tab', { name: '列表' }));
    await screen.findByTestId('goals-list');
    const listed = asked('list_goals').length;
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(asked('list_goals').length).toBeGreaterThan(listed));
    expect(asked('get_goal_stats')).toHaveLength(2);
  });

  it('the list keeps its filter when the reader comes back from 成效', async () => {
    open('#/work/goals?status=completed', 'owner');
    fireEvent.click(await screen.findByRole('tab', { name: '成效' }));
    await screen.findByTestId('goal-results-body');
    fireEvent.click(screen.getByRole('tab', { name: '列表' }));
    await screen.findByTestId('goals-list');
    expect(window.location.hash).toBe('#/work/goals?status=completed');
    expect(screen.getByTestId('goals-status-completed').getAttribute('aria-selected')).toBe('true');
  });
});

describe('目标 → 成效: what it says', () => {
  it('the three figures are of the goals people asked for; the scheduled ones are apart', async () => {
    open('#/work/goals?view=results', 'owner');
    await screen.findByTestId('goal-results-body');
    expect(text('goal-results-checked-value')).toBe('65%');
    expect(text('goal-results-checked-sub')).toBe('17 / 26 个平台核对得了的目标');
    expect(text('goal-results-untouched-value')).toBe('36%');
    expect(text('goal-results-refuted-value')).toBe('12%');
    expect(text('goal-results-requested-ended')).toBe(
      '结束了 58 个：达成 43 · 没达成 7 · 取消 6 · 失败 2',
    );
    // Seven is too few for a percentage.
    expect(text('goal-results-scheduled-checked-value')).toBe('6 / 7');
    expect(text('goal-results-scheduled-checked-sub')).toBe(
      '平台核对得了的目标只有 7 个，不到 10 个不给百分比',
    );
    expect(text('goal-results-scheduled-untouched-value')).toBe('97%');
  });

  it('what is under a figure adds up to it, the goals it leaves out included', async () => {
    open('#/work/goals?view=results', 'owner');
    await screen.findByTestId('goal-results-body');
    const numbers = (testId: string) =>
      [...screen.getByTestId(testId).querySelectorAll('.goal-results-count-number')].map((cell) =>
        Number(cell.textContent),
      );
    const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
    expect(numbers('goal-results-checkable')).toEqual([17, 4, 2, 2, 1]);
    expect(sum(numbers('goal-results-checkable'))).toBe(26);
    expect(sum(numbers('goal-results-unchecked'))).toBe(24);
    expect(text('goal-results-checked-sum')).toContain('判过结果的目标共 50 个');
    expect(screen.getByRole('heading', { name: '平台核对得了的 26 个' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '核对不了的 24 个，为什么' })).toBeTruthy();
    expect(text('goal-results-late')).toContain('其中 3 个');
  });

  it('the kinds of intervention stand side by side and are never one sum', async () => {
    open('#/work/goals?view=results', 'owner');
    await screen.findByTestId('goal-results-body');
    expect(text('goal-results-act-gate')).toContain('44 次涉及 25 个目标');
    expect(text('goal-results-act-steer')).toContain('19 次涉及 12 个目标');
    expect(text('goal-results-act-stop')).toContain('11 次涉及 10 个目标');
    expect(screen.getByTestId('goal-results-body').textContent).not.toContain('74');
  });

  it('what the achieved ones rest on, and why some were marked back', async () => {
    open('#/work/goals?view=results', 'owner');
    await screen.findByTestId('goal-results-body');
    expect(text('goal-results-basis-requester')).toContain('15 个其中 3 个事后标为没达成');
    expect(text('goal-results-basis-reviewer_assessed')).toContain('8 个没有标为没达成的');
    expect(text('goal-results-causes')).toBe(
      '标为没达成的原因：结束时就不对 3 个；当时是对的，后来出了问题 2 个',
    );
  });

  it('the checks, in the kernel’s order, with a gate that is gone said in words', async () => {
    open('#/work/goals?view=results', 'owner');
    const rows = await screen.findAllByTestId('goal-results-check');
    const cells = (row: HTMLElement | undefined) =>
      within(row as HTMLElement)
        .getAllByRole('cell')
        .map((cell) => cell.textContent);
    expect(cells(rows[0])).toEqual([
      'http_status主站监控其中 1 次，第一次看的答复里没有它要看的内容',
      '期望变化',
      '14',
      '2',
      '2',
      '10',
      '1',
      '2',
    ]);
    expect(cells(rows[1])?.[0]).toContain('已移除的系统');
    expect(cells(rows[1])?.[1]).toBe('要求保持');
    expect(cells(rows[2])?.[0]).toBe('其他关系图谱里的事实');
  });

  it('times only where the kernel gives them, and the rest of what people decided', async () => {
    open('#/work/goals?view=results', 'owner');
    await screen.findByTestId('goal-results-body');
    expect(text('goal-results-approvals')).toContain('批准 31 · 拒绝 4 · 过期 2');
    expect(text('goal-results-approvals')).toContain('一半在 9 分钟内答复，九成在 4 小时 15 分内');
    expect(text('goal-results-checkpoints')).toContain('同意 5 · 不同意 1');
    expect(text('goal-results-checkpoints')).toContain('答了 6 个，不到 10 个不算用时');
    expect(text('goal-results-direct')).toContain('63 件其中 9 件请求过动作');
    expect(text('goal-results-delegation')).toContain('定时任务发起的目标不在内');
    expect(text('goal-results-several')).toContain('有 6 轮对话');
    expect(text('goal-results-publish-evaluated')).toContain('4');
    expect(text('goal-results-deprecated')).toBe('12 个版本里，2 个后来弃用了。');
  });
});

describe('目标 → 成效: the other states', () => {
  it('nothing ended: says so for the period, with no figure made up', async () => {
    open('#/work/goals?view=results&period=30', 'owner', () => goalStats());
    expect((await screen.findByTestId('goal-results-empty')).textContent).toContain(
      '近 30 天没有结束的目标',
    );
    expect(screen.queryByTestId('goal-results-checked')).toBeNull();
    expect(text('goal-results-approvals')).toContain('这段时间没有');
    expect(screen.getByTestId('goal-results-body').textContent).not.toMatch(/NaN|%/);
  });

  it('only scheduled goals ended: no empty figures for what people asked for', async () => {
    open('#/work/goals?view=results', 'owner', () =>
      goalStats({ scheduled: BUSY_STATS.scheduled }),
    );
    await screen.findByTestId('goal-results-body');
    expect(text('goal-results-requested-ended')).toBe('这段时间里没有结束的。');
    expect(screen.queryByTestId('goal-results-checked')).toBeNull();
    expect(text('goal-results-scheduled-untouched-value')).toBe('97%');
    // The steps of those goals are in none of the delegation counts: never "no work at all".
    expect(text('goal-results-delegation')).toContain(
      '这段时间没有从对话、外部客户端或控制台交给 Worker 的活。按第一次交给 Worker 那天算。定时任务发起的目标不在内。',
    );
  });

  it('only cancelled goals ended: nothing was judged, and it says that', async () => {
    const goals = { ...originStats().goals, ended: 2, cancelled: 2 };
    const interventions = { ...originStats().interventions, goals: 2, stop: { acts: 2, goals: 2 } };
    open('#/work/goals?view=results', 'owner', () =>
      goalStats({ requested: originStats({ goals, interventions }) }),
    );
    await screen.findByTestId('goal-results-body');
    expect(text('goal-results-checked-value')).toBe('—');
    expect(text('goal-results-checked-card')).toContain('没有判过结果的目标，');
    expect(screen.queryByTestId('goal-results-bases')).toBeNull();
  });

  it('a failed read says so and can be tried again', async () => {
    let fail = true;
    open('#/work/goals?view=results', 'owner', () => {
      if (fail) throw new Error('boom');
      return BUSY_STATS;
    });
    const banner = await screen.findByTestId('goal-results-error');
    expect(banner.textContent).toContain('无法加载成效');
    fail = false;
    fireEvent.click(within(banner).getByRole('button', { name: '重试' }));
    await screen.findByTestId('goal-results-body');
  });

  it('a period is in the address and asks for its own whole days', async () => {
    const { asked } = open('#/work/goals?view=results', 'owner');
    await screen.findByTestId('goal-results-body');
    fireEvent.click(screen.getByRole('tab', { name: '全部' }));
    await waitFor(() => expect(window.location.hash).toBe('#/work/goals?view=results&period=all'));
    await waitFor(() => expect(asked('get_goal_stats')).toHaveLength(2));
    const [first, second] = asked('get_goal_stats').map((call) => call.params);
    expect(first).toEqual({
      from: expect.stringMatching(/^\d{4}-\d\d-\d\d$/),
      before: expect.stringMatching(/^\d{4}-\d\d-\d\d$/),
    });
    expect(second).toEqual({});
  });
});
