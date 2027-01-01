// @vitest-environment jsdom
import {
  type GoalCostFiguresWire,
  type GoalCostStatsWire,
  GoalCostStatsWireSchema,
  type GoalCostWire,
  GoalCostWireSchema,
  type GoalDetailWire,
  type GoalOriginCostStatsWire,
} from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import { type CapabilityCaller, SILENT_PUSH_SOURCE } from '../../lib/clients.js';
import { GoalCostCard } from './GoalCosts.js';
import { GoalsPage } from './GoalsPage.js';
import { goalDetail } from './goal-fixtures.test-helpers.js';
import { BUSY_STATS, goalStats } from './goal-stats.test-helpers.js';

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '#/work/goals');
});

type Role = 'owner' | 'builder' | 'member';

const figures = (over: Partial<GoalCostFiguresWire> = {}): GoalCostFiguresWire => ({
  calls: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0,
  unknownCostCalls: 0,
  ...over,
});

const origin = (over: Partial<GoalOriginCostStatsWire> = {}): GoalOriginCostStatsWire => ({
  completed: { goals: 0, withCalls: 0, totals: figures() },
  notCompleted: { goals: 0, withCalls: 0, totals: figures() },
  perCompletedGoal: { goals: 0, medianUsd: null, p90Usd: null },
  models: [],
  ...over,
});

const costStats = (over: Partial<GoalCostStatsWire> = {}): GoalCostStatsWire =>
  GoalCostStatsWireSchema.parse({
    from: null,
    before: null,
    requested: origin(),
    scheduled: origin(),
    ...over,
  });

const BUSY = costStats({
  requested: origin({
    completed: { goals: 30, withCalls: 29, totals: figures({ calls: 900, costUsd: 41.5 }) },
    notCompleted: {
      goals: 10,
      withCalls: 8,
      totals: figures({ calls: 60, costUsd: 3.25, unknownCostCalls: 2 }),
    },
    perCompletedGoal: { goals: 27, medianUsd: 1.1, p90Usd: 3.756 },
    models: [
      {
        provider: 'example',
        model: 'model-a',
        goals: 31,
        ...figures({
          calls: 900,
          inputTokens: 1_000,
          outputTokens: 2_000,
          cacheReadTokens: 120_000,
          cacheWriteTokens: 7_000,
          costUsd: 44.5,
        }),
      },
      {
        provider: 'example',
        model: 'model-b',
        goals: 3,
        ...figures({ calls: 60, inputTokens: 90, costUsd: 0.25, unknownCostCalls: 2 }),
      },
      {
        provider: 'example',
        model: 'model-c',
        goals: 1,
        ...figures({ calls: 1, unknownCostCalls: 1 }),
      },
    ],
  }),
  scheduled: origin({
    completed: { goals: 4, withCalls: 4, totals: figures({ calls: 8, costUsd: 0.004 }) },
    perCompletedGoal: { goals: 4, medianUsd: null, p90Usd: null },
    models: [
      { provider: 'example', model: 'model-a', goals: 4, ...figures({ calls: 8, costUsd: 0.004 }) },
    ],
  }),
});

function caller(role: Role, answers: Readonly<Record<string, () => unknown>>) {
  const calls: { name: string; params: unknown }[] = [];
  const handlers: Record<string, () => unknown> = {
    get_workspace: () => ({
      id: 'ws',
      name: 'ws',
      caller: { id: 'p-alice', role, displayName: 'p-alice', kind: 'human' },
    }),
    list_goals: () => ({ items: [] }),
    list_principals: () => ({ items: [] }),
    list_step_approvals: () => ({ items: [] }),
    ...answers,
  };
  const http: CapabilityCaller = {
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push({ name, params });
      const handler = handlers[name];
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler();
    }) as CapabilityCaller['call'],
  };
  return { http, asked: (name: string) => calls.filter((call) => call.name === name) };
}

const text = (testId: string) => screen.getByTestId(testId).textContent;

describe('目标 → 成效: what the goals cost (RS4-3)', () => {
  function open(
    role: Role,
    costs: () => unknown = () => BUSY,
    stats: () => unknown = () => BUSY_STATS,
  ) {
    window.history.replaceState(null, '', '#/work/goals?view=results');
    const { http, asked } = caller(role, { get_goal_stats: stats, get_goal_cost_stats: costs });
    render(
      <PermissionsProvider>
        <GoalsPage http={http} pushes={SILENT_PUSH_SOURCE} onOpen={vi.fn()} />
      </PermissionsProvider>,
    );
    return { asked };
  }

  it('the owner reads what one goal costs, the sums, and the models, over the page’s period', async () => {
    const { asked } = open('owner');
    await screen.findByTestId('goal-costs-requested');
    expect(asked('get_goal_cost_stats')[0]?.params).toEqual(asked('get_goal_stats')[0]?.params);
    expect(text('goal-costs-requested-median-value')).toBe('$1.10');
    expect(text('goal-costs-requested-median-sub')).toBe(
      '按 27 个执行完的算：只算调用过模型、费用也都知道的',
    );
    expect(text('goal-costs-requested-p90-value')).toBe('$3.76');
    expect(text('goal-costs-requested-completed')).toBe('执行完的，一共$41.5030 个');
    expect(text('goal-costs-requested-not-completed')).toBe('取消或失败的，一共至少 $3.2510 个');
    const [first, second, third] = screen.getAllByTestId('goal-costs-requested-models-model');
    expect(first?.textContent).toContain('model-a');
    expect(first?.textContent).toContain('$44.50');
    // All four kinds of tokens, and the cache reads among them.
    expect(first?.textContent).toContain('13万');
    expect(first?.textContent).toContain('12万');
    expect(second?.textContent).toContain('至少 $0.25');
    // Nothing known of what it cost: not $0.00.
    expect(third?.textContent).toContain('不知道');
    expect(text('goal-costs-requested-unknown')).toContain('有 2 次调用不知道花了多少');
  });

  it('scheduled goals are a part of their own; below ten there is no half, and it says so', async () => {
    open('owner');
    const scheduled = await screen.findByTestId('goal-costs-scheduled');
    expect(text('goal-costs-scheduled-median-value')).toBe('—');
    expect(text('goal-costs-scheduled-median-sub')).toBe(
      '调用过模型、费用也都知道的只有 4 个，不到 10 个不给',
    );
    expect(within(scheduled).queryByTestId('goal-costs-scheduled-p90')).toBeNull();
    expect(within(scheduled).queryByTestId('goal-costs-scheduled-not-completed')).toBeNull();
    expect(within(scheduled).queryByTestId('goal-costs-scheduled-unknown')).toBeNull();
    expect(text('goal-costs-scheduled-completed')).toContain('<$0.01');
  });

  it('every completed goal counted: no reason why some are not', async () => {
    const all = origin({
      completed: { goals: 12, withCalls: 12, totals: figures({ calls: 12, costUsd: 3 }) },
      perCompletedGoal: { goals: 12, medianUsd: 0.2, p90Usd: 0.5 },
    });
    open('owner', () => costStats({ requested: all }));
    await screen.findByTestId('goal-costs-requested');
    expect(text('goal-costs-requested-median-sub')).toBe('按 12 个执行完的算');
  });

  it('with none that ran to its end, only what the others cost', async () => {
    const cancelled = origin({
      notCompleted: { goals: 2, withCalls: 1, totals: figures({ calls: 3, costUsd: 0.4 }) },
    });
    open('owner', () => costStats({ requested: cancelled }));
    await screen.findByTestId('goal-costs-requested');
    expect(text('goal-costs-requested-not-completed')).toBe('取消或失败的，一共$0.402 个');
    expect(screen.queryByTestId('goal-costs-requested-median')).toBeNull();
    expect(screen.queryByTestId('goal-costs-requested-completed')).toBeNull();
  });

  it('a builder sees the results without it, and nothing is asked', async () => {
    const { asked } = open('builder');
    await screen.findByTestId('goal-results-body');
    expect(screen.queryByTestId('goal-costs')).toBeNull();
    expect(asked('get_goal_cost_stats')).toEqual([]);
  });

  it('when it cannot be read the rest of the page stands, and 刷新 asks for both again', async () => {
    let works = false;
    const { asked } = open('owner', () => {
      if (!works) throw new Error('down');
      return BUSY;
    });
    await screen.findByTestId('goal-costs-error');
    expect(screen.getByTestId('goal-results-requested')).toBeTruthy();
    works = true;
    fireEvent.click(screen.getByRole('button', { name: /刷新/ }));
    await screen.findByTestId('goal-costs-requested');
    expect(asked('get_goal_stats')).toHaveLength(2);
    expect(asked('get_goal_cost_stats')).toHaveLength(2);
  });

  it('with no goal ended there is no card', async () => {
    open(
      'owner',
      () => costStats(),
      () => goalStats(),
    );
    await screen.findByTestId('goal-results-empty');
    expect(screen.queryByTestId('goal-costs')).toBeNull();
  });
});

describe('a goal’s page: what it cost (RS4-3)', () => {
  const ID = '11111111-1111-4111-8111-111111111111';
  const cost = (over: Partial<GoalCostWire> = {}): GoalCostWire =>
    GoalCostWireSchema.parse({ goalRunId: ID, totals: figures(), models: [], ...over });
  const spent = (costUsd: number, unknownCostCalls = 0) => {
    const used = figures({ calls: 3, inputTokens: 5, costUsd, unknownCostCalls });
    return cost({ totals: used, models: [{ provider: 'example', model: 'model-a', ...used }] });
  };
  const goal = (over: Partial<GoalDetailWire> = {}): GoalDetailWire =>
    goalDetail({
      id: ID,
      status: 'running',
      confirmedAt: '2027-01-01T00:00:00.000Z',
      endedAt: null,
      ...over,
    });

  function open(role: Role, shown: GoalDetailWire, answer: () => GoalCostWire) {
    const { http, asked } = caller(role, { get_goal_cost: answer });
    const page = (of: GoalDetailWire) => (
      <PermissionsProvider>
        <GoalCostCard http={http} goal={of} refreshes={0} />
      </PermissionsProvider>
    );
    const { rerender } = render(page(shown));
    return { asked, reread: (of: GoalDetailWire) => rerender(page(of)) };
  }

  it('says it so far, and reads it again when the goal used more — not on every read of the goal', async () => {
    let answer = spent(0.5);
    const running = goal();
    const { asked, reread } = open('owner', running, () => answer);
    await waitFor(() => expect(text('goal-cost-total')).toBe('到目前为止$0.50'));
    expect(asked('get_goal_cost')[0]?.params).toEqual({ goalRunId: ID });
    expect(screen.getAllByTestId('goal-cost-models-model')).toHaveLength(1);
    // How many goals called it is not a question here.
    expect(screen.queryByText('用到它的目标')).toBeNull();

    reread(goal());
    answer = spent(0.75, 1);
    reread(
      goal({
        status: 'completed',
        endedAt: '2027-01-01T01:00:00.000Z',
        usage: { ...running.usage, tokens: running.usage.tokens + 5 },
      }),
    );
    await waitFor(() => expect(text('goal-cost-total')).toBe('一共至少 $0.75'));
    expect(text('goal-cost-unknown')).toContain('有 1 次调用不知道花了多少');
    expect(asked('get_goal_cost')).toHaveLength(2);
  });

  it('a goal that called no model says so', async () => {
    open('owner', goal(), () => cost());
    expect((await screen.findByTestId('goal-cost-none')).textContent).toBe('没有调用过模型。');
    expect(screen.queryByTestId('goal-cost-models')).toBeNull();
  });

  it.each([
    ['builder', 'a goal under way', goal()],
    ['member', 'a goal under way', goal()],
    ['owner', 'a proposal nobody confirmed', goal({ status: 'proposed', confirmedAt: null })],
  ] as const)('%s, %s: no card, and nothing is asked', async (role, _what, shown) => {
    const { asked } = open(role, shown, () => cost());
    await waitFor(() => expect(asked('get_workspace').length).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTestId('goal-cost')).toBeNull();
    expect(asked('get_goal_cost')).toEqual([]);
  });
});
