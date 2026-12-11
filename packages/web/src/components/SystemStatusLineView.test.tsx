// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatDateTime } from '../lib/format.js';
import { SystemStatusLineView } from './SystemStatusLineView.js';

afterEach(cleanup);

describe('SystemStatusLineView', () => {
  it('legacy 589: a refused Turn reads as a warning with what happened and when the budget resets, and opens nothing', () => {
    const onOpen = vi.fn();
    render(
      <SystemStatusLineView
        line={{
          variant: 'model_refused',
          text: 'The platform refused the model calls for this message',
          turnId: 'turn-1',
          scope: 'workspace_daily_cost',
          resetsAt: '2026-11-02T00:00:00.000Z',
        }}
        onOpen={onOpen}
      />,
    );
    const row = screen.getByTestId('system-status-line');
    expect(row.getAttribute('data-variant')).toBe('model_refused');
    const label = screen.getByTestId('system-status-failure');
    expect(label.textContent).toBe('模型调用被平台拒绝');
    expect(label.className).toContain('text-danger');
    expect(row.textContent).toContain('当天的模型费用预算用完了');
    expect(row.textContent).toContain(formatDateTime('2026-11-02T00:00:00.000Z'));
    expect(row.textContent).not.toContain('The platform refused');
    expect(document.querySelector('.chip')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('legacy 515: a Turn the evaluation seal kept from starting reads as a warning naming the refusal, says what to do, and opens nothing', () => {
    const onOpen = vi.fn();
    render(
      <SystemStatusLineView
        line={{
          variant: 'turn_not_started',
          text: 'The agent was not started for this message',
          turnId: 'turn-1',
          reason: 'evaluation_paused',
        }}
        onOpen={onOpen}
      />,
    );
    const row = screen.getByTestId('system-status-line');
    expect(row.getAttribute('data-variant')).toBe('turn_not_started');
    const label = screen.getByTestId('system-status-failure');
    expect(label.textContent).toBe('智能体已暂停');
    expect(label.className).toContain('text-danger');
    expect(row.textContent).toContain('「治理 → 评测」');
    expect(row.textContent).not.toContain('The agent was not started');
    expect(document.querySelector('.chip')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    cleanup();

    render(
      <SystemStatusLineView
        line={{ variant: 'turn_not_started', text: 'kernel text', turnId: 'turn-1', reason: null }}
      />,
    );
    expect(screen.getByTestId('system-status-failure').textContent).toBe('智能体没有启动');
    expect(screen.getByTestId('system-status-line').textContent).toContain('kernel text');
    cleanup();

    // Review #493 of #1498: in an admin agent's chat, the places it reads — never My Agent.
    const withheld = {
      variant: 'turn_not_started',
      text: 'kernel text',
      turnId: 'turn-1',
      reason: 'evaluation_withheld',
    } as const;
    render(<SystemStatusLineView agentKind="admin_agent" line={withheld} />);
    expect(screen.getByTestId('system-status-failure').textContent).toBe('含评测保留的内容');
    expect(screen.getByTestId('system-status-line').textContent).toContain(
      '管理员智能体要读的内容',
    );
    expect(screen.getByTestId('system-status-line').textContent).not.toContain('我的智能体');
    cleanup();
    render(<SystemStatusLineView line={withheld} />);
    expect(screen.getByTestId('system-status-line').textContent).toContain('「我的智能体」');
    expect(screen.getByTestId('system-status-line').textContent).toContain('「平台设置」');
  });

  it('legacy 168: a Turn cut short while the platform reconnects the agent reads as amber, says to send it again, and opens nothing', () => {
    const onOpen = vi.fn();
    render(
      <SystemStatusLineView
        line={{
          variant: 'agent_reconnecting',
          text: 'The agent could not finish this message',
          turnId: 'turn-1',
        }}
        onOpen={onOpen}
      />,
    );
    const row = screen.getByTestId('system-status-line');
    expect(row.getAttribute('data-variant')).toBe('agent_reconnecting');
    const label = screen.getByTestId('system-status-failure');
    expect(label.textContent).toBe('智能体正在重新连接平台');
    expect(label.className).toContain('text-warn');
    expect(label.className).not.toContain('text-danger');
    expect(row.textContent).toContain('这条消息没有处理完，请稍后再发一次。');
    // The reader's language, not the kernel's English fallback.
    expect(row.textContent).not.toContain('could not finish');
    expect(document.querySelector('.chip')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('legacy 1066: a Turn whose model call ended in another error names the kind — red for a refusal, amber for a limit or a failed call — says what to do, and opens nothing', () => {
    const onOpen = vi.fn();
    const cases = [
      ['refused', '模型调用被拒绝', 'text-danger', '比如对话太长了，可以开一个新对话再问'],
      ['rate_limited', '模型服务在限流', 'text-warn', '请过一会儿再发一次。'],
      ['upstream_error', '模型调用失败', 'text-warn', '请再发一次'],
    ] as const;
    for (const [reason, label, tone, text] of cases) {
      const { unmount } = render(
        <SystemStatusLineView
          line={{
            variant: 'model_call_failed',
            text: 'The agent could not finish this message',
            turnId: 'turn-1',
            reason,
          }}
          onOpen={onOpen}
        />,
      );
      const row = screen.getByTestId('system-status-line');
      expect(row.getAttribute('data-variant')).toBe('model_call_failed');
      expect(row.getAttribute('data-reason')).toBe(reason);
      const failure = screen.getByTestId('system-status-failure');
      expect(failure.textContent).toBe(label);
      expect(failure.className).toContain(tone);
      expect(row.textContent).toContain(text);
      // The reader's language, not the kernel's English fallback.
      expect(row.textContent).not.toContain('could not finish');
      expect(document.querySelector('.chip')).toBeNull();
      expect(screen.queryByRole('button')).toBeNull();
      unmount();
    }
  });

  it('renders status badge and text for an action_update line', () => {
    render(
      <SystemStatusLineView
        line={{
          variant: 'action_update',
          text: 'ActionRequest approved',
          actionRequestId: 'ar-1',
          status: 'approved',
          isHolder: true,
        }}
      />,
    );
    expect(document.querySelector('.chip')?.getAttribute('data-status')).toBe('approved');
    // S8 W1-A10: the actionRequest StatusChip is bilingual now; default zh-CN renders '已批准'.
    expect(document.querySelector('.chip')?.textContent).toBe('已批准');
    expect(screen.getByText('ActionRequest approved')).toBeTruthy();
  });

  it('names the failure kind of a failed action_update line (S11 GO1)', () => {
    const renderKind = (failureKind: string) =>
      render(
        <SystemStatusLineView
          line={{
            variant: 'action_update',
            text: 'ActionRequest failed',
            actionRequestId: 'ar-1',
            status: 'failed',
            isHolder: true,
            failureKind,
          }}
        />,
      );
    renderKind('outcome_unknown');
    const unknown = screen.getByTestId('system-status-failure');
    expect(unknown.textContent).toBe('结果不明，需要核对');
    expect(unknown.className).toContain('text-danger');
    cleanup();
    renderKind('not_delivered');
    const notSent = screen.getByTestId('system-status-failure');
    expect(notSent.getAttribute('data-failure-kind')).toBe('not_delivered');
    expect(notSent.className).not.toContain('text-danger');
    cleanup();
    render(
      <SystemStatusLineView
        line={{
          variant: 'action_update',
          text: 'ActionRequest withdrawn',
          actionRequestId: 'ar-1',
          status: 'withdrawn',
          isHolder: true,
          failureKind: null,
        }}
      />,
    );
    // Legacy 328: a withdrawn line says nothing ran and nothing is needed, quietly.
    const withdrawn = screen.getByTestId('system-status-failure');
    expect(withdrawn.getAttribute('data-failure-kind')).toBe('withdrawn');
    expect(withdrawn.textContent).toBe('什么都没执行，不需要处理');
    expect(withdrawn.className).not.toContain('text-danger');
    expect(document.querySelector('.chip')?.textContent).toBe('已撤回');
  });

  it('renders the failureReason hint for a failed task_update line', () => {
    render(
      <SystemStatusLineView
        line={{
          variant: 'task_update',
          text: 'Task failed',
          taskId: 'task-1',
          status: 'failed',
          failureReason: 'worker_failed',
          summary: null,
        }}
      />,
    );
    // Legacy 324: the label, with the sentence as its tooltip — never the raw code.
    const reason = screen.getByText('(Worker 运行失败)');
    expect(reason.getAttribute('title')).toContain('自动重试也没有成功');
    expect(document.body.textContent).not.toContain('worker_failed');
    expect(document.querySelector('.chip')?.getAttribute('data-status')).toBe('failed');
  });

  it('renders as a button that opens the referenced detail when onOpen is given', () => {
    const onOpen = vi.fn();
    render(
      <SystemStatusLineView
        line={{
          variant: 'task_update',
          text: 'Task completed',
          taskId: 'task-1',
          status: 'completed',
          failureReason: null,
          summary: null,
        }}
        onOpen={onOpen}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Task completed/ }));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("S11 GO5e-2: a goal milestone reads in the reader's language with the goal's chip and opens the goal", () => {
    const onOpen = vi.fn();
    render(
      <SystemStatusLineView
        line={{
          variant: 'goal_update',
          text: "Goal goal-1 completed: achieved, on the platform's checks",
          goalRunId: 'goal-1',
          change: 'complete',
          status: 'completed',
          pauseReason: null,
          heldByOwner: false,
          outcome: 'achieved',
          outcomeBasis: 'verified_by_check',
          cleanupPending: false,
          revision: null,
        }}
        onOpen={onOpen}
      />,
    );
    const button = screen.getByRole('button', { name: /目标已达成 · 依据平台验收检查/ });
    expect(button.getAttribute('title')).toBe('打开目标');
    expect(document.querySelector('.chip')?.getAttribute('data-status')).toBe('completed');
    expect(screen.getByTestId('system-status-goal-outcome').getAttribute('data-status')).toBe(
      'achieved',
    );
    // The kernel's own (English) text is not what the reader sees.
    expect(screen.queryByText(/on the platform's checks/)).toBeNull();
    fireEvent.click(button);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('#737 UX P2-1: an end "not achieved" says so in words and with the outcome chip, never only a green 「已结束」', () => {
    render(
      <SystemStatusLineView
        line={{
          variant: 'goal_update',
          text: 'Goal goal-1 completed: not achieved',
          goalRunId: 'goal-1',
          change: 'complete',
          status: 'completed',
          pauseReason: null,
          heldByOwner: false,
          outcome: 'not_achieved',
          outcomeBasis: 'requester',
          cleanupPending: false,
          revision: null,
        }}
      />,
    );
    const line = screen.getByTestId('system-status-line');
    expect(line.textContent).toMatch(/目标按未达成结束 · 依据请求人确认/);
    expect(line.textContent).not.toMatch(/已完成/);
    const outcome = screen.getByTestId('system-status-goal-outcome');
    expect(outcome.getAttribute('data-status')).toBe('not_achieved');
    expect(outcome.className).toMatch(/chip-danger/);
  });

  it('C-006 TR3b: a reported end says so in words and with a grey 已汇报 chip, never achieved or not', () => {
    render(
      <SystemStatusLineView
        line={{
          variant: 'goal_update',
          text: 'Goal goal-1 reported: every step is done',
          goalRunId: 'goal-1',
          change: 'report',
          status: 'completed',
          pauseReason: null,
          heldByOwner: false,
          outcome: 'reported',
          outcomeBasis: null,
          cleanupPending: false,
          revision: null,
        }}
      />,
    );
    const line = screen.getByTestId('system-status-line');
    expect(line.textContent).toMatch(/已汇报：所有步骤都已完成，没有验收，不判达成与否/);
    expect(line.textContent).not.toMatch(/未达成结束|目标已达成/);
    const outcome = screen.getByTestId('system-status-goal-outcome');
    expect(outcome.getAttribute('data-status')).toBe('reported');
    expect(outcome.textContent).toBe('已汇报');
    expect(outcome.className).toMatch(/chip-neutral/);
  });

  it('#737 UX P2-2: a milestone and a goal step say which goal, on one line with the whole statement as its title', () => {
    const statement = '复核二号仓的低库存 SKU，并确认库存系统读数正常。';
    const { unmount } = render(
      <SystemStatusLineView
        line={{
          variant: 'goal_update',
          text: 'Goal goal-1 paused',
          goalRunId: 'goal-1',
          change: 'pause',
          status: 'paused',
          pauseReason: 'authority_lost',
          heldByOwner: false,
          outcome: null,
          outcomeBasis: null,
          cleanupPending: false,
          revision: null,
        }}
        goalLabel={statement}
      />,
    );
    const goal = screen.getByTestId('system-status-goal');
    expect(goal.textContent).toBe(statement);
    expect(goal.getAttribute('title')).toBe(statement);
    // #737 UX P2-3: on a row of its own under what happened, never a column beside it.
    expect(goal.parentElement?.className).toBe('system-status-main');
    expect(goal.previousElementSibling?.className).toBe('system-status-head');
    expect(screen.getByTestId('system-status-line').hasAttribute('data-goal')).toBe(true);
    expect(screen.queryByTestId('system-status-goal-outcome')).toBeNull();
    unmount();
    render(
      <SystemStatusLineView
        line={{
          variant: 'task_update',
          text: 'Goal step "scan": task task-1 failed',
          taskId: 'task-1',
          status: 'failed',
          failureReason: 'other',
          summary: null,
          goalStep: { goalRunId: 'goal-1', stepKey: 'scan' },
        }}
        goalLabel="一个读不到的目标"
      />,
    );
    // The step and why it failed read on one row, then the goal under them.
    expect(screen.getByTestId('system-status-line').textContent).toMatch(
      /^已失败目标步骤 scan\(其他原因\) 一个读不到的目标$/,
    );
    const head = screen.getByTestId('system-status-goal-step').parentElement;
    expect(head?.className).toBe('system-status-head');
    expect(head?.nextElementSibling).toBe(screen.getByTestId('system-status-goal'));
  });

  it("S11 GO5e-2: a goal step's Task names its step in place of the kernel's line", () => {
    render(
      <SystemStatusLineView
        line={{
          variant: 'task_update',
          text: 'Goal step "report": task task-1 completed',
          taskId: 'task-1',
          status: 'completed',
          failureReason: null,
          summary: null,
          goalStep: { goalRunId: 'goal-1', stepKey: 'report' },
        }}
      />,
    );
    expect(screen.getByTestId('system-status-goal-step').textContent).toMatch(/^目标步骤 report$/);
    expect(screen.queryByText(/Goal step "report"/)).toBeNull();
    cleanup();
    render(
      <SystemStatusLineView
        line={{
          variant: 'task_update',
          text: 'Task task-1 completed',
          taskId: 'task-1',
          status: 'completed',
          failureReason: null,
          summary: null,
        }}
      />,
    );
    expect(screen.queryByTestId('system-status-goal-step')).toBeNull();
    expect(screen.getByText('Task task-1 completed')).toBeTruthy();
  });
});
