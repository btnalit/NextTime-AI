import type {
  ActionRequestWire,
  ConnectionRequestWire,
  GoalRunWire,
  StepApprovalWire,
} from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import {
  actionDecisions,
  adminProposalDecisions,
  checkpointDecisions,
  connectionRequestDecisions,
  decisionCounts,
  goalDecisions,
  goalWait,
  namedDetail,
  sortDecisions,
  waitedText,
  waitsOnSomeoneElse,
} from './decisions.js';
import type { Translate } from './i18n.js';

const t: Translate = (zh) => zh;
const open = () => true;

function goal(over: Partial<GoalRunWire>): GoalRunWire {
  return {
    id: 'g-1',
    status: 'running',
    pauseReason: null,
    pausedBy: null,
    pausedByAuthority: null,
    statement: '每周汇总工单',
    updatedAt: '2026-12-01T08:00:00.000Z',
    ...over,
  } as GoalRunWire;
}

describe('lib/decisions', () => {
  it('a goal waits on its requester when proposed, or paused for anything but their own or an owner hold', () => {
    expect(goalWait(goal({ status: 'proposed' }))).toBe('confirm');
    expect(goalWait(goal({ status: 'running' }))).toBeNull();
    expect(goalWait(goal({ status: 'paused', pauseReason: 'needs_decision' }))).toBe(
      'needs_decision',
    );
    expect(goalWait(goal({ status: 'paused', pauseReason: 'awaiting_reconcile' }))).toBe(
      'awaiting_reconcile',
    );
    expect(goalWait(goal({ status: 'paused', pauseReason: 'requested' }))).toBeNull();
    expect(
      goalWait(
        goal({ status: 'paused', pauseReason: 'budget_exhausted', pausedByAuthority: 'owner' }),
      ),
    ).toBeNull();
  });

  it('legacy 1065: a verifying goal waits on its requester only when its round waits for their word alone', () => {
    expect(goalWait(goal({ status: 'verifying', awaitingConfirmation: true }))).toBe('acceptance');
    expect(goalWait(goal({ status: 'verifying', awaitingConfirmation: false }))).toBeNull();
    // A row from an older kernel says nothing of it: not a decision.
    expect(goalWait(goal({ status: 'verifying' }))).toBeNull();
    const [row] = goalDecisions(
      [goal({ id: 'v', status: 'verifying', awaitingConfirmation: true })],
      t,
      open,
    );
    expect(row).toMatchObject({
      key: 'goal:v',
      kind: 'goal',
      href: '#/work/goals/v',
      detail: '目标 · 等你确认是否达成',
    });
  });

  it('goal rows open the goal and say why it waits', () => {
    const rows = goalDecisions(
      [
        goal({ id: 'a', status: 'proposed' }),
        goal({ id: 'b', status: 'running' }),
        goal({ id: 'c', status: 'paused', pauseReason: 'needs_decision' }),
      ],
      t,
      open,
    );
    expect(rows.map((row) => row.key)).toEqual(['goal:a', 'goal:c']);
    expect(rows[0]?.href).toBe('#/work/goals/a');
    expect(rows[0]?.detail).toMatch(/确认/);
    expect(rows[1]?.detail).toMatch(/决定/);
    expect(rows.every((row) => row.kind === 'goal')).toBe(true);
  });

  it('action rows open the approval and carry the impact', () => {
    const [row] = actionDecisions(
      [
        {
          id: 'ar-1',
          actionKindTag: 'gate.ticket.create',
          blastRadius: 'high',
          requestedAt: '2026-12-01T07:00:00.000Z',
        } as ActionRequestWire,
      ],
      t,
      open,
    );
    expect(row?.key).toBe('action:ar-1');
    expect(row?.kind).toBe('action');
    expect(row?.href).toBe('#/work/approvals/ar-1');
    expect(row?.detail).toBe('动作 · 高影响');
    expect(row?.since).toBe('2026-12-01T07:00:00.000Z');
  });

  it('a pending row missing its kind or impact still counts and still reads', () => {
    const [row] = actionDecisions([{ id: 'ar-3' } as never], t, open);
    expect(row?.title).toBe('一个动作');
    expect(row?.detail).toBe('动作');
  });

  it('an action names its system and the person it acts for, and leaves out a name it does not know', () => {
    const [row] = actionDecisions(
      [
        {
          id: 'ar-4',
          actionKindTag: 'x',
          blastRadius: 'high',
          requestedAt: null,
          gatekeeperId: 'g-1',
          onBehalfOf: 'p-1',
        } as never,
      ],
      t,
      open,
    );
    if (row === undefined) throw new Error('no row');
    const systems = new Map([['g-1', '工单系统']]);
    const people = new Map([['p-1', '周岚']]);
    expect(namedDetail(row, { systems, people }, t)).toBe('动作 · 高影响 · 工单系统 · 代表 周岚');
    expect(namedDetail(row, { systems, people: new Map() }, t)).toBe('动作 · 高影响 · 工单系统');
    expect(namedDetail(row, { systems: new Map(), people: new Map() }, t)).toBe('动作 · 高影响');
  });

  it('a connection request names who asked, unless the admin agent did', () => {
    const request = { status: 'requested', target: 'https://tickets.example', requestedBy: 'p-1' };
    const [asked, byAgent] = connectionRequestDecisions(
      [
        { ...request, id: 'a' },
        { ...request, id: 'b', adminAgentSessionId: 's-1' },
      ] as unknown as ConnectionRequestWire[],
      t,
      open,
    );
    if (asked === undefined || byAgent === undefined) throw new Error('no row');
    const systems = new Map<string, string>();
    const people = new Map([['p-1', '周岚']]);
    expect(namedDetail(asked, { systems, people }, t)).toBe('连接申请 · 周岚');
    expect(namedDetail(asked, { systems, people: new Map() }, t)).toBe('连接申请');
    expect(namedDetail(byAgent, { systems, people }, t)).toBe('连接申请');
  });

  it('says how long a row has waited', () => {
    const now = Date.parse('2026-12-03T00:00:00.000Z');
    const waited = (ms: number) => waitedText(new Date(now - ms).toISOString(), t, now);
    expect(waited(20_000)).toBe('刚到');
    expect(waited(12 * 60_000)).toBe('已等 12 分钟');
    expect(waited(3 * 3_600_000)).toBe('已等 3 小时');
    expect(waited(50 * 3_600_000)).toBe('已等 2 天');
  });

  it('a row the reader cannot open there still says what waits, without a link', () => {
    const [row] = actionDecisions(
      [{ id: 'ar-2', actionKindTag: 'x', blastRadius: 'low', requestedAt: null } as never],
      t,
      () => false,
    );
    expect(row?.href).toBeNull();
    expect(row?.title).not.toBe('');
  });

  it('connection request rows name the system, and only still-requested ones count', () => {
    const rows = connectionRequestDecisions(
      [
        {
          id: 'cr-1',
          status: 'requested',
          gateInstance: { displayName: '工单系统' },
          requestedAt: '2026-12-01T06:00:00.000Z',
        } as unknown as ConnectionRequestWire,
        {
          id: 'cr-2',
          status: 'approved',
          requestedAt: '2026-12-01T05:00:00.000Z',
        } as unknown as ConnectionRequestWire,
        {
          id: 'cr-3',
          status: 'requested',
          requestedAt: '2026-12-01T04:00:00.000Z',
        } as unknown as ConnectionRequestWire,
      ],
      t,
      open,
    );
    expect(rows.map((row) => row.key)).toEqual(['connection:cr-1', 'connection:cr-3']);
    expect(rows[0]?.title).toMatch(/工单系统/);
    expect(rows[1]?.title).toBe('申请接入一个系统');
    expect(rows[0]?.href).toBe('#/work/approvals?tab=requests');
  });

  it('connection request titles read the address as every other place does (legacies 247, 254)', () => {
    const rows = connectionRequestDecisions(
      [
        { id: 'a', status: 'requested', target: 'https://u:[redacted]@tickets.example' },
        { id: 'b', status: 'requested', target: 'https://tickets.example', targetRedacted: true },
        { id: 'c', status: 'requested', gateInstance: { gateId: 'gate-9', displayName: null } },
        { id: 'd', status: 'requested', target: 'https://tickets.example' },
      ] as unknown as ConnectionRequestWire[],
      t,
      open,
    );
    expect(rows.map((row) => row.title)).toEqual([
      '申请接入：地址带有凭据，已隐藏',
      '申请接入：https://tickets.example（已去掉地址里的凭据部分）',
      '启用平台实例 gate-9（平台已删除这个实例）',
      '申请接入：https://tickets.example',
    ]);
  });

  it('a request made on the reader’s behalf that they may not decide waits on someone else', () => {
    expect(waitsOnSomeoneElse({ onBehalfOf: 'p-1', requesterCanApprove: false }, 'p-1')).toBe(true);
    expect(waitsOnSomeoneElse({ onBehalfOf: 'p-1', requesterCanApprove: true }, 'p-1')).toBe(false);
    // Rows written before the policy carried the flag (`null`) stay the reader's to decide.
    expect(waitsOnSomeoneElse({ onBehalfOf: 'p-1', requesterCanApprove: null }, 'p-1')).toBe(false);
    expect(waitsOnSomeoneElse({ onBehalfOf: 'p-2', requesterCanApprove: false }, 'p-1')).toBe(
      false,
    );
    expect(waitsOnSomeoneElse({ onBehalfOf: 'p-1', requesterCanApprove: false }, null)).toBe(false);
  });

  it('admin proposals are one summary row, counted by their number', () => {
    expect(adminProposalDecisions(null, t, open)).toEqual([]);
    expect(adminProposalDecisions(0, t, open)).toEqual([]);
    const rows = adminProposalDecisions(3, t, open);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.title).toMatch(/^3 /);
    expect(rows[0]?.href).toMatch(/proposals/);

    const counts = decisionCounts(
      [
        ...rows,
        { key: 'action:1', kind: 'action', title: '', detail: '', href: '', since: null },
        { key: 'goal:1', kind: 'goal', title: '', detail: '', href: '', since: null },
        { key: 'goal:2', kind: 'goal', title: '', detail: '', href: '', since: null },
      ],
      3,
    );
    expect(counts).toEqual({ approvals: 4, goals: 2, total: 6 });
  });

  it('GO19a-2: a checkpoint opens where its reader decides it, and is counted once', () => {
    const waiting = (over: Partial<StepApprovalWire>): StepApprovalWire => ({
      id: 'cp-1',
      status: 'pending',
      goalRunId: null,
      statement: '换三台的证书',
      statementTruncated: false,
      stepKey: 'go',
      attempt: 1,
      prompt: '三台都换吗？',
      promptAuthor: 'requester',
      requester: { id: 'p-2', displayName: 'Lin' },
      approver: { kind: 'requester' },
      mayDecide: true,
      createdAt: '2026-12-01T09:00:00.000Z',
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      settledAt: null,
      decidedBy: null,
      decisionId: null,
      rejectReason: null,
      ...over,
    });
    const rows = checkpointDecisions(
      [
        waiting({}),
        waiting({ id: 'cp-2', goalRunId: 'g-2', requester: { id: 'p-1', displayName: 'Ada' } }),
      ],
      'p-1',
      t,
      open,
    );
    expect(rows.map((row) => [row.kind, row.title, row.href])).toEqual([
      ['checkpoint', '三台都换吗？', '#/work/approvals?tab=checkpoints&item=cp-1'],
      ['checkpoint', '三台都换吗？', '#/work/goals/g-2'],
    ]);
    // Legacy 1235: a narrow row cuts the end off, which must not be the time left.
    expect(rows[0]?.detail).toMatch(/^检查点 · .*到期 · Lin 的目标$/);
    // A goal the reader may open waits on them, whoever asked for it; one they may not is not named.
    expect(rows.map((row) => row.goalRunId)).toEqual([undefined, 'g-2']);
    const others = checkpointDecisions([waiting({ goalRunId: 'g-3' })], 'p-1', t, open);
    expect(others[0]?.goalRunId).toBe('g-3');
    expect(others[0]?.href).toBe('#/work/approvals?tab=checkpoints&item=cp-1');
    expect(decisionCounts(rows, null)).toEqual({ approvals: 2, goals: 0, total: 2 });
    // A member cannot open 审批中心: its number would be one they never see.
    expect(decisionCounts(rows, null, false)).toEqual({ approvals: 0, goals: 2, total: 2 });
    const shut = checkpointDecisions([waiting({})], 'p-1', t, () => false);
    expect(shut[0]?.href).toBeNull();
  });

  it('sorts oldest first, rows without a time last', () => {
    const at = (key: string, since: string | null) => ({
      key,
      kind: 'action' as const,
      title: '',
      detail: '',
      href: '',
      since,
    });
    const sorted = sortDecisions([
      at('none', null),
      at('late', '2026-12-01T09:00:00.000Z'),
      at('early', '2026-11-30T09:00:00.000Z'),
    ]);
    expect(sorted.map((row) => row.key)).toEqual(['early', 'late', 'none']);
  });
});
