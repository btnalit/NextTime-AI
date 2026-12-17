// @vitest-environment jsdom
import type { TaskChainWire } from '@nexttime/shared';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../hooks/usePermissions.js';
import { type CapabilityCaller, SILENT_PUSH_SOURCE } from '../lib/clients.js';
import type { TaskSummary } from '../lib/tasks.js';
import { TaskDetail } from './TaskDetail.js';

afterEach(cleanup);

function task(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: 'seg-2',
    status: 'completed',
    onBehalfOf: 'p-1',
    workerDefinitionId: 'wd-1',
    workerDefinitionVersion: 1,
    input: { need: 'rotate every log' },
    result: { summary: 'rotated half', unfinished: ['rotate the rest'] },
    tokenBudget: 100000,
    tokensUsed: 90000,
    tokensCounted: 85000,
    cacheReadPermille: 100,
    durationLimitSec: null,
    failureReason: null,
    createdAt: '2026-12-01T01:00:00.000Z',
    completedAt: '2026-12-01T01:30:00.000Z',
    failedAt: null,
    cancelledAt: null,
    workerRuns: [],
    ...overrides,
  };
}

/** Three segments: the first two carried on, the last not — it made no progress. */
const CHAIN: TaskChainWire = {
  segments: [
    {
      taskId: 'seg-1',
      status: 'completed',
      tokenBudget: 100000,
      tokensUsed: 80000,
      tokensCounted: 80000,
      createdAt: '2026-12-01T00:00:00.000Z',
      handoff: { state: 'judged', nearLine: true, reason: 'budget_share' },
      next: { kind: 'continued', taskId: 'seg-2' },
    },
    {
      taskId: 'seg-2',
      status: 'completed',
      tokenBudget: 100000,
      tokensUsed: 90000,
      tokensCounted: 85000,
      createdAt: '2026-12-01T01:00:00.000Z',
      handoff: { state: 'judged', nearLine: true, reason: 'recent_calls' },
      next: { kind: 'continued', taskId: 'seg-3' },
    },
    {
      taskId: 'seg-3',
      status: 'completed',
      tokenBudget: 200000,
      tokensUsed: 5000,
      tokensCounted: 4000,
      createdAt: '2026-12-01T02:00:00.000Z',
      handoff: { state: 'judged', nearLine: true, reason: 'budget_share' },
      next: { kind: 'not_continued', reason: 'no_progress' },
    },
  ],
};

function scriptedHttp(chain: TaskChainWire | undefined | Error): CapabilityCaller {
  return {
    call: vi.fn(async (name: string, params?: unknown) => {
      if (name === 'list_action_requests') return { items: [] };
      if (name === 'get_task') {
        if (chain instanceof Error) throw chain;
        const { taskId } = params as { taskId: string };
        return task({ id: taskId, ...(chain ? { chain } : {}) });
      }
      throw new Error(`unscripted capability ${name}`);
    }) as CapabilityCaller['call'],
  };
}

function renderDetail(overrides: Partial<TaskSummary>, http: CapabilityCaller) {
  render(
    <PermissionsProvider>
      <TaskDetail
        task={task(overrides)}
        definitionName="Log rotator"
        http={http}
        pushes={SILENT_PUSH_SOURCE}
        principalNames={new Map([['p-1', 'Alice']])}
        onOpenApproval={vi.fn()}
        onCancel={vi.fn(async () => undefined)}
        canCancel
      />
    </PermissionsProvider>,
  );
}

function getTaskCalls(http: CapabilityCaller): unknown[] {
  return (http.call as ReturnType<typeof vi.fn>).mock.calls.filter(([name]) => name === 'get_task');
}

/**
 * TaskChain.test.tsx (legacy 967 stage 3, W3-4; design §4.6 「能看见」): a Task the platform
 * carried on in segments shows the chain on its detail — the last segment first, each one's
 * counted and used tokens, how its handoff was judged and what came after it — and an earlier
 * segment says which one it is and links to the last, whose result stands.
 */
describe('TaskDetail: a chain of segments (legacy 967 stage 3, W3-4)', () => {
  it('an earlier segment says which one it is, links to the last, and lists every segment newest first', async () => {
    const http = scriptedHttp(CHAIN);
    renderDetail({ id: 'seg-2', continuedFrom: 'seg-1', continuedBy: 'seg-3' }, http);
    const lead = await screen.findByTestId('task-chain-lead');
    expect(lead.textContent).toContain('这份工作平台分了 3 段来做，这是第 2 段');
    expect(lead.textContent).toContain('由第 3 段接着做');
    expect(screen.getByTestId('task-chain-last-link').getAttribute('href')).toBe(
      '#/work/tasks/seg-3',
    );
    expect(getTaskCalls(http)).toEqual([['get_task', { taskId: 'seg-2' }]]);

    const section = screen.getByTestId('task-chain');
    expect(section.textContent).toContain('分段（共 3 段）');
    const rows = within(section).getAllByTestId('task-chain-segment');
    expect(rows.map((row) => row.getAttribute('data-task-id'))).toEqual([
      'seg-3',
      'seg-2',
      'seg-1',
    ]);
    // This segment's row is no link; the others open their own Task.
    expect(rows[1]?.textContent).toContain('第 2 段（本段）');
    expect(within(rows[1] as HTMLElement).queryByRole('link')).toBeNull();
    expect(
      within(rows[0] as HTMLElement)
        .getByRole('link', { name: '第 3 段' })
        .getAttribute('href'),
    ).toBe('#/work/tasks/seg-3');
    // Each segment: counted / budget, used, the handoff judgment, what came after.
    expect(rows[1]?.textContent).toContain('85,000 / 100,000');
    expect(rows[1]?.textContent).toContain('90,000');
    expect(within(rows[1] as HTMLElement).getByTestId('task-chain-handoff').textContent).toBe(
      '快到预算线：剩下的不够再调用几次模型',
    );
    expect(within(rows[1] as HTMLElement).getByTestId('task-chain-next').textContent).toBe(
      '由第 3 段接着做',
    );
    expect(within(rows[0] as HTMLElement).getByTestId('task-chain-next').textContent).toBe(
      '没有续作：和之前几段相比没有新的门调用，也没有新观察到的事实',
    );
    expect(screen.getByTestId('task-chain-totals').textContent).toBe(
      '合计：计入 169,000，用量 175,000',
    );
  });

  it('the last segment lists the chain but leads with nothing: its own result is the work’s', async () => {
    renderDetail({ id: 'seg-3', continuedFrom: 'seg-2', tokenBudget: 200000 }, scriptedHttp(CHAIN));
    const section = await screen.findByTestId('task-chain');
    expect(within(section).getAllByTestId('task-chain-segment')[0]?.textContent).toContain(
      '第 3 段（本段）',
    );
    expect(screen.queryByTestId('task-chain-lead')).toBeNull();
  });

  it('one Task that handed back work left says what happened to it, with no segments, no table and no continuation heading (UX on W3-4)', async () => {
    const alone = (overrides: Partial<TaskChainWire['segments'][number]>): TaskChainWire => ({
      segments: [
        {
          taskId: 'seg-2',
          status: 'completed',
          tokenBudget: 50000,
          tokensUsed: 9000,
          tokensCounted: 9000,
          createdAt: '2026-12-01T01:00:00.000Z',
          handoff: { state: 'pending' },
          ...overrides,
        },
      ],
    });
    renderDetail({}, scriptedHttp(alone({})));
    let section = await screen.findByTestId('task-chain');
    expect(within(section).getByText('没做完的事')).toBeTruthy();
    expect(within(section).getByTestId('task-chain-single').textContent).toBe(
      '这个任务交回了没做完的事，平台还在判定要不要接着做。',
    );
    expect(section.textContent).not.toContain('段');
    expect(section.textContent).not.toContain('续作');
    expect(within(section).queryByTestId('task-chain-table')).toBeNull();
    expect(screen.queryByTestId('task-chain-totals')).toBeNull();
    expect(screen.queryByTestId('task-chain-lead')).toBeNull();
    cleanup();

    // Judged far from its line (9,000 of 50,000): not near, not carried on, and nothing to find.
    renderDetail(
      {},
      scriptedHttp(alone({ handoff: { state: 'judged', nearLine: false, reason: 'not_near' } })),
    );
    expect((await screen.findByTestId('task-chain-single')).textContent).toBe(
      '这个任务交回了没做完的事，但离预算线还远，按收尾交付，平台不接着做。',
    );
    cleanup();

    // Near its line, and the workspace turned continuations off: why, as the audit page says it.
    renderDetail(
      {},
      scriptedHttp(
        alone({
          tokensUsed: 45000,
          tokensCounted: 45000,
          handoff: { state: 'judged', nearLine: true, reason: 'budget_share' },
          next: { kind: 'not_continued', reason: 'continuations', maxContinuations: 0 },
        }),
      ),
    );
    section = await screen.findByTestId('task-chain');
    expect(within(section).getByTestId('task-chain-single').textContent).toBe(
      '这个任务快用完 Token 预算时交回了没做完的事，平台没有接着做：这个工作区关掉了续作（「模型与配额」里的续作次数上限是 0）。',
    );
    expect(within(section).queryByTestId('task-chain-table')).toBeNull();
  });

  it('a chain whose continuations ran out says the limit it ran into in its segments table (UX on W3-4)', async () => {
    const [first, second] = CHAIN.segments;
    if (!first || !second) throw new Error('fixture');
    renderDetail(
      { id: 'seg-2', continuedFrom: 'seg-1' },
      scriptedHttp({
        segments: [
          first,
          {
            ...second,
            next: { kind: 'not_continued', reason: 'continuations', maxContinuations: 1 },
          },
        ],
      }),
    );
    const section = await screen.findByTestId('task-chain');
    expect(within(section).getAllByTestId('task-chain-next')[0]?.textContent).toBe(
      '没有续作：续作次数已到上限（1 次）',
    );
  });

  it('a Task that handed back no work left and is no segment makes no extra read and shows no chain', async () => {
    const http = scriptedHttp(CHAIN);
    renderDetail({ result: { summary: 'all rotated' } }, http);
    await screen.findByTestId('task-detail');
    await waitFor(() =>
      expect((http.call as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(0),
    );
    expect(getTaskCalls(http)).toEqual([]);
    expect(screen.queryByTestId('task-chain')).toBeNull();
  });

  it('a chain that cannot be read leaves the detail as it was', async () => {
    const http = scriptedHttp(new Error('offline'));
    renderDetail({ continuedFrom: 'seg-1' }, http);
    await waitFor(() => expect(getTaskCalls(http)).toHaveLength(1));
    expect(screen.getByTestId('task-detail')).toBeTruthy();
    expect(screen.queryByTestId('task-chain')).toBeNull();
    expect(screen.queryByTestId('task-chain-lead')).toBeNull();
  });
});
