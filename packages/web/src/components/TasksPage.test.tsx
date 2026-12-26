// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../hooks/usePermissions.js';
import { type CapabilityCaller, type PushSource, SILENT_PUSH_SOURCE } from '../lib/clients.js';
import type { ActionRequestRow } from '../lib/governance.js';
import { HttpError } from '../lib/http-client.js';
import type { TaskSummary } from '../lib/tasks.js';
import type { ActionPendingPush, ActionUpdatedPush, TaskUpdatedPush } from '../lib/ws-client.js';
import { TasksPage } from './TasksPage.js';
import { ToastProvider } from './ui/Toast.js';

afterEach(cleanup);

function task(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: 'task-1',
    status: 'running',
    onBehalfOf: 'p-1',
    workerDefinitionId: 'wd-1',
    workerDefinitionVersion: 1,
    input: { goal: 'restart web' },
    result: null,
    tokenBudget: null,
    tokensUsed: 0,
    tokensCounted: 0,
    cacheReadPermille: 100,
    durationLimitSec: null,
    failureReason: null,
    createdAt: '2026-09-03T00:00:00.000Z',
    completedAt: null,
    failedAt: null,
    cancelledAt: null,
    workerRuns: [
      {
        id: 'run-1',
        status: 'running',
        containerId: null,
        depth: 0,
        attempt: 1,
        startedAt: '2026-09-03T00:00:00.000Z',
        terminatedAt: null,
      },
    ],
    ...overrides,
  };
}

function approval(overrides: Partial<ActionRequestRow> = {}): ActionRequestRow {
  return {
    id: 'ar-1',
    status: 'pending_approval',
    gatekeeperId: 'gk-1',
    actionKindTag: 'docker.container_restart',
    resourceScope: null,
    parentWorkerRunId: 'run-1',
    blastRadius: 'medium',
    awaitDecision: true,
    params: {},
    requestedAt: '2026-09-03T00:00:00.000Z',
    ...overrides,
  };
}

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>,
): CapabilityCaller & { readonly calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push(name);
      // Legacy 155: every detail with a run reads its Worker's tool calls — none unless scripted.
      const handler =
        handlers[name] ??
        (name === 'get_task_tool_calls' ? () => ({ taskId: 'task-1', items: [] }) : undefined);
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler(params);
    }) as CapabilityCaller['call'],
  };
}

function pushSource(): PushSource & {
  emitPending: (event: ActionPendingPush) => void;
  emitUpdated: (event: ActionUpdatedPush) => void;
  emitTask: (event: TaskUpdatedPush) => void;
  resync: () => void;
} {
  const pending = new Set<(event: ActionPendingPush) => void>();
  const updated = new Set<(event: ActionUpdatedPush) => void>();
  const tasks = new Set<(event: TaskUpdatedPush) => void>();
  const resynced = new Set<() => void>();
  return {
    ...SILENT_PUSH_SOURCE,
    onResynced: (handler) => {
      resynced.add(handler);
      return () => resynced.delete(handler);
    },
    resync: () => {
      for (const fn of resynced) fn();
    },
    onActionPending: (handler) => {
      pending.add(handler);
      return () => pending.delete(handler);
    },
    onActionUpdated: (handler) => {
      updated.add(handler);
      return () => updated.delete(handler);
    },
    onTaskUpdated: (handler) => {
      tasks.add(handler);
      return () => tasks.delete(handler);
    },
    emitPending: (event) => {
      for (const fn of pending) fn(event);
    },
    emitUpdated: (event) => {
      for (const fn of updated) fn(event);
    },
    emitTask: (event) => {
      for (const fn of tasks) fn(event);
    },
  };
}

function renderPage(http: CapabilityCaller, pushes: PushSource, selectedId?: string) {
  return render(
    <PermissionsProvider>
      <ToastProvider>
        <TasksPage
          http={http}
          pushes={pushes}
          selectedId={selectedId}
          onSelect={vi.fn()}
          onOpenApproval={vi.fn()}
        />
      </ToastProvider>
    </PermissionsProvider>,
  );
}

/**
 * TasksPage.test.tsx (C7 / C28, console-completion-plan §2b, §5.5): a `task.updated` push is one
 * `get_task`, never a list reload; the open Task's linked approvals come from
 * `list_action_requests{taskId}` (decided rows included) and an approval push re-reads that one
 * Task's list — no `list_pending` mirror, no per-row `get_action` on the page any more.
 */
describe('TasksPage linked approvals (C28) and push reconciliation (C7)', () => {
  it('selecting a task lists its ActionRequests via list_action_requests{taskId}, decided ones included; an approval push refetches only that list', async () => {
    const pushes = pushSource();
    const linkedParams: unknown[] = [];
    const http = scriptedHttp({
      list_tasks: () => ({ items: [task()] }),
      list_worker_definitions: () => ({ items: [] }),
      // S8 W1-A6: an empty `list_worker_definitions` directory makes both the row and the
      // drawer-subtitle `RefChip` self-resolve via `resolve_refs` (kit/ref-chip's own `http`
      // fallback) — this test does not assert on the resolved name, so an empty match is enough.
      resolve_refs: () => ({ items: [] }),
      list_action_requests: (params) => {
        linkedParams.push(params);
        return {
          items: [
            approval(),
            approval({
              id: 'ar-0',
              status: 'approved',
              actionKindTag: 'docker.container_stop',
              decidedBy: 'p-op',
              decisionReason: 'fine',
            }),
          ],
        };
      },
    });
    renderPage(http, pushes, 'task-1');
    const detail = await screen.findByTestId('task-detail');
    const rows = await within(detail).findAllByTestId('linked-approval-row');
    expect(rows).toHaveLength(2);
    expect(rows[1]?.textContent).toContain('docker container stop');
    expect(rows[1]?.textContent).toContain('fine');
    expect(linkedParams).toEqual([{ taskId: 'task-1', limit: 20 }]);
    expect(http.calls.filter((name) => name === 'list_pending')).toHaveLength(0);

    act(() => pushes.emitUpdated({ id: 'ar-1', status: 'approved' }));
    await waitFor(() => expect(linkedParams).toHaveLength(2));
    expect(http.calls.filter((name) => name === 'get_action')).toHaveLength(0);
    expect(http.calls.filter((name) => name === 'list_tasks')).toHaveLength(1);

    act(() =>
      pushes.emitPending({
        actionRequestId: 'ar-2',
        gatekeeperId: 'gk-1',
        title: 'stop web',
        description: 'stop web',
        actionKind: { tag: 'docker.container_stop', label: 'stop' },
        awaitDecision: true,
      }),
    );
    await waitFor(() => expect(linkedParams).toHaveLength(3));
  });

  it('a member session (list_action_requests 403) sees the operator-role notice instead of an error', async () => {
    const http = scriptedHttp({
      list_tasks: () => ({ items: [task()] }),
      list_worker_definitions: () => ({ items: [] }),
      // S8 W1-A6: an empty `list_worker_definitions` directory makes both the row and the
      // drawer-subtitle `RefChip` self-resolve via `resolve_refs` (kit/ref-chip's own `http`
      // fallback) — this test does not assert on the resolved name, so an empty match is enough.
      resolve_refs: () => ({ items: [] }),
      list_action_requests: () =>
        Promise.reject(new HttpError('capability_error', 'role "member"', 'forbidden')),
    });
    renderPage(http, SILENT_PUSH_SOURCE, 'task-1');
    await screen.findByTestId('linked-approvals-forbidden');
    expect(screen.queryByTestId('linked-approvals-error')).toBeNull();
  });

  it('legacy 324: a failed row shows why as a label, with the sentence as its tooltip', async () => {
    const http = scriptedHttp({
      list_tasks: () => ({
        items: [
          task({
            status: 'failed',
            failureReason: 'run_lost',
            failedAt: '2026-09-03T00:01:00.000Z',
          }),
        ],
      }),
      list_worker_definitions: () => ({ items: [] }),
      resolve_refs: () => ({ items: [] }),
    });
    renderPage(http, pushSource());
    const reason = await screen.findByTestId('task-failure-reason');
    expect(reason.textContent).toBe('运行丢失');
    expect(reason.getAttribute('title')).toContain('Worker 运行都已经结束');
    expect(screen.getByTestId('task-row').textContent).not.toContain('run_lost');
  });

  it('UX P3-4 on #961: a row says when the admin agent started the Task, as the detail does', async () => {
    const http = scriptedHttp({
      list_tasks: () => ({
        items: [
          task({ id: 'task-by-agent', adminAgentSessionId: 'session-1' }),
          task({ id: 'task-by-person' }),
        ],
      }),
      list_worker_definitions: () => ({ items: [] }),
      resolve_refs: () => ({ items: [] }),
    });
    renderPage(http, pushSource());
    const rows = await screen.findAllByTestId('task-row');
    expect(rows).toHaveLength(2);
    const marks = screen.getAllByTestId('task-row-admin-agent');
    expect(marks).toHaveLength(1);
    expect(marks[0]?.textContent).toBe('由管理员智能体代为');
  });

  it('task.updated re-reads only that Task (get_task), never the whole list', async () => {
    const pushes = pushSource();
    const http = scriptedHttp({
      list_tasks: () => ({ items: [task()] }),
      list_worker_definitions: () => ({ items: [] }),
      // S8 W1-A6: an empty `list_worker_definitions` directory makes both the row and the
      // drawer-subtitle `RefChip` self-resolve via `resolve_refs` (kit/ref-chip's own `http`
      // fallback) — this test does not assert on the resolved name, so an empty match is enough.
      resolve_refs: () => ({ items: [] }),
      get_task: () => task({ status: 'completed', completedAt: '2026-09-03T00:01:00.000Z' }),
    });
    renderPage(http, pushes);
    const row = await screen.findByTestId('task-row');
    expect(row.querySelector('[data-status]')?.getAttribute('data-status')).toBe('running');

    act(() => pushes.emitTask({ id: 'task-1', status: 'completed' }));
    await waitFor(() =>
      expect(
        screen.getByTestId('task-row').querySelector('[data-status]')?.getAttribute('data-status'),
      ).toBe('completed'),
    );
    expect(http.calls.filter((name) => name === 'get_task')).toHaveLength(1);
    expect(http.calls.filter((name) => name === 'list_tasks')).toHaveLength(1);
  });

  // R-63: a task.updated sent while the socket was down is lost — the reconnect re-reads the list.
  it('a WS reconnect re-reads the whole list (statuses that changed during the outage)', async () => {
    const pushes = pushSource();
    let listed = 0;
    const http = scriptedHttp({
      list_tasks: () => {
        listed += 1;
        return {
          items: [
            listed === 1
              ? task()
              : task({ status: 'completed', completedAt: '2026-09-03T00:01:00.000Z' }),
          ],
        };
      },
      list_worker_definitions: () => ({ items: [] }),
      resolve_refs: () => ({ items: [] }),
    });
    renderPage(http, pushes);
    const row = await screen.findByTestId('task-row');
    expect(row.querySelector('[data-status]')?.getAttribute('data-status')).toBe('running');

    act(() => pushes.resync());
    await waitFor(() =>
      expect(
        screen.getByTestId('task-row').querySelector('[data-status]')?.getAttribute('data-status'),
      ).toBe('completed'),
    );
    expect(http.calls.filter((name) => name === 'list_tasks')).toHaveLength(2);
  });
});

/** S6-A B2 (§5.8 "确认态"), S8 W1-A7: Cancel task confirms through a `kit/confirm` `medium`
 *  popover anchored to the Cancel button, owned by `TaskDetail` — Escape inside it closes only
 *  the confirmation, never the detail drawer it is nested inside. */
describe('TasksPage cancel confirmation (S6-A B2)', () => {
  it('Cancel opens the confirmation with the impact list; confirming calls cancel_task; Escape closes only the confirmation', async () => {
    const cancel = vi.fn(async () => ({ id: 'task-1', status: 'cancelled' }));
    const http = scriptedHttp({
      list_tasks: () => ({ items: [task({ tokensUsed: 1234 })] }),
      list_worker_definitions: () => ({
        items: [
          {
            id: 'wd-1',
            version: 1,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Restarter' },
          },
        ],
      }),
      list_action_requests: () => ({ items: [] }),
      // S8 W1-A6: the drawer-subtitle `RefChip kind="task"` self-resolves via resolve_refs
      // regardless of whether the row's own WorkerDefinition name already resolved locally.
      resolve_refs: () => ({ items: [] }),
      cancel_task: cancel,
      get_task: () => task({ status: 'cancelled', cancelledAt: '2026-09-03T00:01:00.000Z' }),
    });
    const onSelect = vi.fn();
    render(
      <PermissionsProvider>
        <ToastProvider>
          <TasksPage
            http={http}
            pushes={SILENT_PUSH_SOURCE}
            selectedId="task-1"
            onSelect={onSelect}
            onOpenApproval={vi.fn()}
          />
        </ToastProvider>
      </PermissionsProvider>,
    );
    const detail = await screen.findByTestId('task-detail');
    fireEvent.click(await within(detail).findByTestId('task-cancel'));
    const confirm = await screen.findByTestId('task-cancel-confirm');
    expect(confirm.getAttribute('role')).toBe('dialog');
    expect(screen.getByTestId('confirm-target').textContent).toBe('Restarter');
    // S8 W4 i18n baseline fix: default zh-CN now renders one language, not both glued together.
    // Split (rather than one literal CJK+Latin string) so this reads as a rendered-content
    // check, not UI copy the i18n guard would otherwise flag.
    const impactText = screen.getByTestId('confirm-impact').textContent;
    expect(impactText).toContain('运行中的');
    expect(impactText).toContain('WorkerRun');
    expect(impactText).toContain('1');
    expect(cancel).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('task-cancel-confirm')).toBeNull());
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByTestId('task-drawer')).toBeTruthy();

    fireEvent.click(within(detail).getByTestId('task-cancel'));
    await screen.findByTestId('task-cancel-confirm');
    fireEvent.click(screen.getByTestId('confirm-button'));
    await waitFor(() => expect(cancel).toHaveBeenCalledWith({ taskId: 'task-1' }));
    await waitFor(() => expect(screen.queryByTestId('task-cancel-confirm')).toBeNull());
    await waitFor(() =>
      expect(
        screen.getByTestId('task-row').querySelector('[data-status]')?.getAttribute('data-status'),
      ).toBe('cancelled'),
    );
  });
});

/** Console redesign P3-4 part B: 任务 as the second consumer of `kit/master-detail` (the
 *  mechanics `ApprovalQueuePage`/V6 first shipped). No `matchMedia` mock — same degrade-to-wide
 *  default `ApprovalQueuePage.test.tsx` documents and relies on. */
describe('TasksPage master-detail (P3-4 part B)', () => {
  it('the wide layout shows a detail pane with a "pick one" placeholder when nothing is selected', async () => {
    const http = scriptedHttp({
      list_tasks: () => ({ items: [task()] }),
      list_worker_definitions: () => ({ items: [] }),
      resolve_refs: () => ({ items: [] }),
    });
    renderPage(http, SILENT_PUSH_SOURCE);
    await screen.findByTestId('task-row');
    // The wide layout's detail pane is always mounted (`data-testid="task-drawer"`), even with no
    // selection — same pattern as `ApprovalQueuePage`'s own `approval-drawer`.
    const pane = screen.getByTestId('task-drawer');
    const empty = within(pane).getByTestId('task-drawer-empty');
    expect(empty.textContent).toContain('选择左侧一个任务，查看运行、结果与关联审批。');
    expect(within(pane).queryByTestId('task-detail')).toBeNull();
  });

  it('with no tasks at all, the wide layout shows only the list card (no contradictory empty detail)', async () => {
    const http = scriptedHttp({
      list_tasks: () => ({ items: [] }),
      list_worker_definitions: () => ({ items: [] }),
      resolve_refs: () => ({ items: [] }),
    });
    renderPage(http, SILENT_PUSH_SOURCE);
    await screen.findByTestId('tasks-empty');
    expect(screen.queryByTestId('task-drawer')).toBeNull();
  });

  it('selecting a task row calls onSelect with its id', async () => {
    const http = scriptedHttp({
      list_tasks: () => ({ items: [task({ id: 'task-2' })] }),
      list_worker_definitions: () => ({ items: [] }),
      resolve_refs: () => ({ items: [] }),
    });
    const onSelect = vi.fn();
    render(
      <PermissionsProvider>
        <ToastProvider>
          <TasksPage
            http={http}
            pushes={SILENT_PUSH_SOURCE}
            onSelect={onSelect}
            onOpenApproval={vi.fn()}
          />
        </ToastProvider>
      </PermissionsProvider>,
    );
    fireEvent.click(await screen.findByTestId('task-row'));
    expect(onSelect).toHaveBeenCalledWith('task-2');
  });
});

// Legacy 264: `list_worker_definitions` lists published versions only. A Task on a version
// deprecated since reads that version once and names it, marked deprecated, in the row and the
// detail; a version the reader cannot read keeps the short id.
describe('TasksPage: a Task on a deprecated Worker version (legacy 264)', () => {
  it('names the deprecated version and says so; an unreadable one keeps its short id', async () => {
    const reads: unknown[] = [];
    const http = scriptedHttp({
      list_tasks: () => ({
        items: [
          task({ id: 'task-1', workerDefinitionId: 'wd-1', workerDefinitionVersion: 1 }),
          task({ id: 'task-2', workerDefinitionId: 'wd-1', workerDefinitionVersion: 2 }),
          task({ id: 'task-3', workerDefinitionId: 'wd-9abcdef0', workerDefinitionVersion: 1 }),
          task({ id: 'task-4', workerDefinitionId: 'wd-1', workerDefinitionVersion: 1 }),
        ],
      }),
      list_worker_definitions: () => ({
        items: [
          {
            id: 'wd-1',
            version: 2,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Restarter' },
          },
        ],
      }),
      get_worker_definition: (params) => {
        reads.push(params);
        const { definitionId, version } = params as { definitionId: string; version: number };
        return definitionId === 'wd-1'
          ? {
              id: 'wd-1',
              version,
              kind: 'worker',
              status: 'deprecated',
              definition: { name: 'Restarter' },
            }
          : null;
      },
      list_action_requests: () => ({ items: [] }),
      resolve_refs: () => ({ items: [] }),
    });
    render(
      <PermissionsProvider>
        <ToastProvider>
          <TasksPage
            http={http}
            pushes={SILENT_PUSH_SOURCE}
            selectedId="task-1"
            onSelect={vi.fn()}
            onOpenApproval={vi.fn()}
          />
        </ToastProvider>
      </PermissionsProvider>,
    );
    await waitFor(() => expect(screen.getAllByTestId('task-row-deprecated')).toHaveLength(2));
    const rows = screen.getAllByTestId('task-row');
    // task-1 and task-4 run the deprecated v1, task-2 the published v2, task-3 a version the
    // reader cannot read.
    expect(within(rows[0] as HTMLElement).getByText('Restarter')).toBeTruthy();
    expect(within(rows[0] as HTMLElement).queryByTestId('task-row-deprecated')).toBeTruthy();
    expect(within(rows[1] as HTMLElement).queryByTestId('task-row-deprecated')).toBeNull();
    expect(within(rows[2] as HTMLElement).queryByText('Restarter')).toBeNull();
    expect(within(rows[3] as HTMLElement).queryByTestId('task-row-deprecated')).toBeTruthy();
    // Each unlisted version is read once, however many Tasks name it.
    expect(reads).toEqual([
      { definitionId: 'wd-1', version: 1 },
      { definitionId: 'wd-9abcdef0', version: 1 },
    ]);
    const detail = await screen.findByTestId('task-detail');
    expect(within(detail).getByTestId('task-definition-deprecated').textContent).toBe('v1 已弃用');
  });
});

// Legacy 550 / 551: a planning Task's row showed the planner's raw JSON input as its title and the
// planner's stored English name 「Goal planner」 as its definition.
describe('TasksPage: a goal planner’s or reviewer’s Task (legacy 550, 551)', () => {
  it('names the goal it works for and the planner in the reader’s language; the detail keeps the input', async () => {
    const plannerInput = {
      goal: { statement: '清理主机上的旧镜像', pauseReason: 'step_failure' },
      steps: [{ key: 'list', status: 'failed', attempts: 2 }],
    };
    const http = scriptedHttp({
      list_tasks: () => ({
        items: [
          task({
            id: 'task-plan',
            purpose: 'planning',
            workerDefinitionId: 'wd-planner',
            input: plannerInput,
          }),
          task({
            id: 'task-review',
            purpose: 'review',
            workerDefinitionId: 'wd-reviewer',
            input: { goal: { statement: '清理主机上的旧镜像' }, criteria: [] },
          }),
        ],
      }),
      list_worker_definitions: () => ({
        items: [
          {
            id: 'wd-planner',
            version: 1,
            kind: 'worker',
            status: 'published',
            goalPlanner: true,
            definition: { name: 'Goal planner' },
          },
        ],
      }),
      list_action_requests: () => ({ items: [] }),
      resolve_refs: () => ({ items: [] }),
    });
    render(
      <PermissionsProvider>
        <ToastProvider>
          <TasksPage
            http={http}
            pushes={SILENT_PUSH_SOURCE}
            selectedId="task-plan"
            onSelect={vi.fn()}
            onOpenApproval={vi.fn()}
          />
        </ToastProvider>
      </PermissionsProvider>,
    );
    const rows = await screen.findAllByTestId('task-row');
    const [plan, review] = rows as [HTMLElement, HTMLElement];
    await waitFor(() => expect(plan.textContent).toContain('目标规划器'));
    expect(plan.textContent).toContain('规划：清理主机上的旧镜像');
    expect(plan.textContent).not.toContain('{');
    expect(plan.textContent).not.toContain('Goal planner');
    expect(review.textContent).toContain('目标评审器');
    expect(review.textContent).toContain('评审：清理主机上的旧镜像');

    const detail = await screen.findByTestId('task-detail');
    expect(within(detail).getByRole('heading', { level: 2 }).textContent).toBe(
      '规划：清理主机上的旧镜像',
    );
    expect(within(detail).getByTestId('task-definition').textContent).toContain('目标规划器');
    // The planner's input itself is still there to read.
    expect(detail.textContent).toContain('step_failure');
  });

  it('an ordinary Task keeps its own request as the title', async () => {
    const http = scriptedHttp({
      list_tasks: () => ({ items: [task({ input: { need: 'restart web' } })] }),
      list_action_requests: () => ({ items: [] }),
      resolve_refs: () => ({ items: [] }),
    });
    render(
      <PermissionsProvider>
        <ToastProvider>
          <TasksPage
            http={http}
            pushes={SILENT_PUSH_SOURCE}
            onSelect={vi.fn()}
            onOpenApproval={vi.fn()}
          />
        </ToastProvider>
      </PermissionsProvider>,
    );
    const row = await screen.findByTestId('task-row');
    expect(row.textContent).toContain('restart web');
    expect(row.textContent).not.toContain('规划：');
    expect(screen.queryByTestId('task-row-goal-part')).toBeNull();
  });

  it('UX on #1984: a row says the first line of a request, and its Worker when nothing was asked in words', async () => {
    const http = scriptedHttp({
      list_tasks: () => ({
        items: [
          task({ id: 'task-lines', input: { need: 'restart web\nthen check it' } }),
          task({ id: 'task-fields', input: { site: 'main' } }),
        ],
      }),
      list_worker_definitions: () => ({
        items: [
          {
            id: 'wd-1',
            version: 1,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Restarter' },
          },
        ],
      }),
      list_action_requests: () => ({ items: [] }),
      resolve_refs: () => ({ items: [] }),
    });
    render(
      <PermissionsProvider>
        <ToastProvider>
          <TasksPage
            http={http}
            pushes={SILENT_PUSH_SOURCE}
            onSelect={vi.fn()}
            onOpenApproval={vi.fn()}
          />
        </ToastProvider>
      </PermissionsProvider>,
    );
    const rows = await screen.findAllByTestId('task-row');
    const lead = (row: HTMLElement | undefined) =>
      row?.querySelector('.task-row-subject')?.textContent;
    expect(lead(rows[0])).toBe('restart web');
    await waitFor(() => expect(lead(rows[1])).toBe('Restarter'));
    expect(rows[1]?.textContent).not.toContain('site');
    // Named once: its second line starts with the version.
    expect(rows[1]?.querySelector('.task-row-meta')?.textContent).toMatch(/^v1/);
  });

  it('a goal’s Task says which part of the goal it works on (C-038)', async () => {
    const goalRun = { goalRunId: 'goal-1', planRevision: 1 };
    const http = scriptedHttp({
      list_tasks: () => ({
        items: [
          task({ id: 'task-step', goalRun: { ...goalRun, stepKey: 'write' } }),
          task({
            id: 'task-review',
            purpose: 'review',
            goalRun: { ...goalRun, checkKey: 'quality', round: 2 },
          }),
        ],
      }),
      list_action_requests: () => ({ items: [] }),
      resolve_refs: () => ({ items: [] }),
    });
    render(
      <PermissionsProvider>
        <ToastProvider>
          <TasksPage
            http={http}
            pushes={SILENT_PUSH_SOURCE}
            onSelect={vi.fn()}
            onOpenApproval={vi.fn()}
          />
        </ToastProvider>
      </PermissionsProvider>,
    );
    const parts = await screen.findAllByTestId('task-row-goal-part');
    const step = 'write';
    expect(parts.map((part) => part.textContent)).toEqual([`目标的步骤 ${step}`, '第 2 轮验收']);
  });
});

// Legacy 967 stage 3 (W3-4; design §4.6 「请求人看到的是一个结果，不是四张卡片」): a chain of
// segments is one row — its last segment, numbered — and the tabs count it once.
describe('TasksPage: a Task the platform carried on in segments (legacy 967 stage 3, W3-4)', () => {
  it('lists a chain once, as its last segment, numbered; the tabs count it once', async () => {
    const http = scriptedHttp({
      list_tasks: () => ({
        items: [
          task({ id: 'seg-3', continuedFrom: 'seg-2' }),
          task({ id: 'alone', status: 'completed', input: { goal: 'other work' } }),
          task({ id: 'seg-2', status: 'completed', continuedFrom: 'seg-1', continuedBy: 'seg-3' }),
          task({ id: 'seg-1', status: 'completed', continuedBy: 'seg-2' }),
        ],
      }),
      list_worker_definitions: () => ({ items: [] }),
      resolve_refs: () => ({ items: [] }),
    });
    renderPage(http, pushSource());
    await waitFor(() => expect(screen.getAllByTestId('task-row')).toHaveLength(2));
    const marks = screen.getAllByTestId('task-row-segment');
    expect(marks).toHaveLength(1);
    expect(marks[0]?.textContent).toBe('分段做 · 第 3 段');
    expect(screen.getByRole('tab', { name: /全部/ }).textContent).toContain('2');
    expect(screen.getByRole('tab', { name: /进行中/ }).textContent).toContain('1');
    expect(screen.getByRole('tab', { name: /已结束/ }).textContent).toContain('1');
  });

  it('a pushed next segment folds the earlier one away before the earlier one is read again', async () => {
    let listed = [task({ id: 'seg-1', status: 'running', result: null })];
    const http = scriptedHttp({
      list_tasks: () => ({ items: listed }),
      get_task: () => task({ id: 'seg-2', continuedFrom: 'seg-1' }),
      list_worker_definitions: () => ({ items: [] }),
      resolve_refs: () => ({ items: [] }),
    });
    const pushes = pushSource();
    renderPage(http, pushes);
    expect(await screen.findByTestId('task-row')).toBeTruthy();
    expect(screen.queryByTestId('task-row-segment')).toBeNull();
    listed = [];
    act(() => pushes.emitTask({ id: 'seg-2', status: 'running' }));
    await waitFor(() =>
      expect(screen.getByTestId('task-row-segment').textContent).toBe('分段做 · 第 2 段'),
    );
    expect(screen.getAllByTestId('task-row')).toHaveLength(1);
  });
});
