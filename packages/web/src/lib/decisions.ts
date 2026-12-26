import type {
  ActionRequestWire,
  BlastRadius,
  ConnectionRequestWire,
  GoalRunPauseReason,
  GoalRunWire,
  StepApprovalWire,
} from '@nexttime/shared';
import { requestTargetText } from './connections.js';
import { actionKindLabel } from './format.js';
import type { Translate } from './i18n.js';

/** The reader's route-table check (`useCanOpen()`): `false` when the role cannot open the href. */
export type CanOpen = (href: string) => boolean | null;
import { hrefs } from './router.js';
import { labelText, statusChipStyle } from './status-tone.js';
import { expiresInText, personName, promptLine } from './step-approvals.js';

/**
 * lib/decisions: 「等你决定」 — what is waiting on the signed-in person, one list for the bell, the
 * 今天 page and the counts (console redesign decision D10, the shell board's counting table).
 *
 * - The approvals center holds four kinds — action approvals, checkpoints of goals (GO19a-2), the
 *   workspace part of admin proposals, connection requests — and its badge counts only those.
 * - A goal's decisions (confirm a proposed goal; choose, or check a target system, when it paused
 *   for one) belong to the goal: they are in the bell and on 今天, never in the approvals center.
 * - Only what this person can act on counts: each kind comes from a read the kernel answers only
 *   for a role that may decide it (`list_pending` → operator or owner, connection requests and
 *   admin proposals → owner), and a goal counts for the person who asked for it.
 * - A request this person made and someone else must approve is not 「等你决定」
 *   ({@link waitsOnSomeoneElse}).
 *
 * Pure: the hook (`hooks/useDecisions`) reads, this decides what the rows mean.
 */

export type DecisionKind =
  | 'action'
  | 'adminProposals'
  | 'checkpoint'
  | 'connectionRequest'
  | 'goal';

export interface DecisionItem {
  /** Stable across reads, unique across kinds. */
  readonly key: string;
  readonly kind: DecisionKind;
  /** What to decide, in a few words. */
  readonly title: string;
  /** Which kind of decision it is, and anything that changes the urgency. */
  readonly detail: string;
  /** Where it is decided — `null` when the route table says this reader cannot open it there
   *  (the row still says what waits; `useCanOpen`, the check every in-app link asks). */
  readonly href: string | null;
  /** When it started waiting — `null` when the read does not say. */
  readonly since: string | null;
  /** The goal a checkpoint holds up, when the reader may open it: the goal itself reads as running. */
  readonly goalRunId?: string;
  /** An action request's impact, which its mark's colour repeats. */
  readonly impact?: BlastRadius;
  /** The system an action request acts on and whom it acts for: ids, for a page that names them
   *  ({@link namedDetail}). */
  readonly target?: { readonly gatekeeperId: string; readonly onBehalfOf: string };
  /** Who asked for a connection: an id, for a page that names it ({@link namedDetail}). */
  readonly requestedBy?: string;
}

/** Why a goal waits on the person who asked for it — `null` when it does not. A pause the
 *  requester asked for, or an owner's hold, waits on no one's decision; a pause for a decision, a
 *  hand check of a target system, a spent budget, no progress, lost authority or refused model
 *  calls each needs the requester to choose what happens next; and (legacy 1065) a verifying one
 *  whose round waits for their word alone needs them to say whether it was achieved. */
export function goalWait(
  goal: Pick<GoalRunWire, 'status' | 'pauseReason' | 'pausedByAuthority'> &
    Partial<Pick<GoalRunWire, 'awaitingConfirmation'>>,
): 'confirm' | 'acceptance' | GoalRunPauseReason | null {
  if (goal.status === 'proposed') return 'confirm';
  // An older kernel's row says nothing of it: not a decision.
  if (goal.status === 'verifying') return goal.awaitingConfirmation === true ? 'acceptance' : null;
  if (goal.status !== 'paused' || goal.pauseReason === null) return null;
  if (goal.pausedByAuthority === 'owner') return null;
  if (goal.pauseReason === 'requested') return null;
  return goal.pauseReason;
}

function goalWaitText(wait: 'confirm' | 'acceptance' | GoalRunPauseReason, t: Translate): string {
  switch (wait) {
    case 'confirm':
      return t('目标 · 等你确认后开始', 'Goal · starts once you confirm it');
    case 'acceptance':
      return t('目标 · 等你确认是否达成', 'Goal · say whether it was achieved');
    case 'needs_decision':
      return t('目标 · 需要你决定下一步', 'Goal · needs your decision');
    case 'awaiting_reconcile':
      return t('目标 · 先人工核对目标系统', 'Goal · check the target system by hand');
    case 'budget_exhausted':
      return t('目标 · 预算用完，已暂停', 'Goal · paused, budget spent');
    case 'no_progress':
      return t('目标 · 没有进展，已暂停', 'Goal · paused, no progress');
    case 'authority_lost':
      return t('目标 · 权限不够，已暂停', 'Goal · paused, missing authority');
    case 'model_refused':
      return t('目标 · 模型调用被拒，已暂停', 'Goal · paused, model calls refused');
    case 'requested':
      return t('目标 · 已暂停', 'Goal · paused');
  }
}

/** One row per goal that waits on its requester — the caller passes only goals that person asked
 *  for (`list_goals{onBehalfOf}`); the owner's view of everyone else's goals is not their todo. */
export function goalDecisions(
  goals: readonly GoalRunWire[],
  t: Translate,
  canOpen: CanOpen,
): DecisionItem[] {
  return goals.flatMap((goal) => {
    const wait = goalWait(goal);
    if (wait === null) return [];
    const href = hrefs.goal(goal.id);
    return [
      {
        key: `goal:${goal.id}`,
        kind: 'goal' as const,
        title: goal.statement,
        detail: goalWaitText(wait, t),
        href: canOpen(href) !== false ? href : null,
        since: when(goal.updatedAt),
      },
    ];
  });
}

/** A request made on this person's behalf that the policy does not let them decide
 *  (`requesterCanApprove === false`, a high blast radius by default — the owner is not exempt). The
 *  approval page and the chat card lock their buttons on the same rule (`ownRequestLocked`); it
 *  waits on someone else, so it is not in the bell, on 今天 or in 审批中心's count. */
export function waitsOnSomeoneElse(
  row: Pick<ActionRequestWire, 'requesterCanApprove' | 'onBehalfOf'>,
  principalId: string | null,
): boolean {
  return (
    row.requesterCanApprove === false && principalId !== null && row.onBehalfOf === principalId
  );
}

/** One row per action request pending this person's approval (`list_pending`) — the caller drops
 *  the ones that {@link waitsOnSomeoneElse}. */
export function actionDecisions(
  pending: readonly ActionRequestWire[],
  t: Translate,
  canOpen: CanOpen,
): DecisionItem[] {
  return pending.map((row) => {
    const href = hrefs.approval(row.id);
    // A row from an older kernel may lack either field: the count still holds, and the row says
    // what it can rather than taking the shell down with it.
    const impact =
      typeof row.blastRadius === 'string'
        ? labelText(statusChipStyle('blastRadius', row.blastRadius), t)
        : null;
    return {
      key: `action:${row.id}`,
      kind: 'action' as const,
      title:
        typeof row.actionKindTag === 'string'
          ? actionKindLabel(row.actionKindTag)
          : t('一个动作', 'An action'),
      detail: impact !== null ? t(`动作 · ${impact}`, `Action · ${impact}`) : t('动作', 'Action'),
      href: canOpen(href) !== false ? href : null,
      since: when(row.requestedAt),
      ...(impact !== null ? { impact: row.blastRadius } : {}),
      target: { gatekeeperId: row.gatekeeperId, onBehalfOf: row.onBehalfOf },
    };
  });
}

/** One row per checkpoint this person may decide now (`list_step_approvals{view: 'to_decide'}`):
 *  their own goal's opens on the goal, where the steps before it are; someone else's in 审批中心. */
export function checkpointDecisions(
  waiting: readonly StepApprovalWire[],
  principalId: string | null,
  t: Translate,
  canOpen: CanOpen,
): DecisionItem[] {
  return waiting.map((row) => {
    const own = row.requester.id === principalId;
    const inCenter = hrefs.approvalsTab('checkpoints', row.id);
    const href =
      own && row.goalRunId !== null
        ? hrefs.goal(row.goalRunId)
        : canOpen(inCenter) !== false
          ? inCenter
          : null;
    const whose = own
      ? t('你的目标', 'your goal')
      : t(`${personName(row.requester)} 的目标`, `${personName(row.requester)}’s goal`);
    const left = expiresInText(row.expiresAt, t);
    return {
      key: `checkpoint:${row.id}`,
      kind: 'checkpoint' as const,
      title: promptLine(row.prompt) ?? t('一个检查点', 'A checkpoint'),
      // Legacy 1235: a narrow row cuts the end off, so whose goal it is comes last.
      detail: t(`检查点 · ${left} · ${whose}`, `Checkpoint · ${left} · ${whose}`),
      href,
      since: when(row.createdAt),
      ...(row.goalRunId !== null ? { goalRunId: row.goalRunId } : {}),
    };
  });
}

/** A row's line with the names its ids stand for — an action's system and the person it acts for
 *  (「动作 · 高影响 · staging 容器 · 代表 周岚」), a connection's requester (「连接申请 · 周岚」).
 *  A name that is not known is left out, never shown as an id. */
export function namedDetail(
  item: DecisionItem,
  names: {
    readonly systems: ReadonlyMap<string, string>;
    readonly people: ReadonlyMap<string, string>;
  },
  t: Translate,
): string {
  if (item.requestedBy !== undefined) {
    const requester = names.people.get(item.requestedBy);
    return requester !== undefined ? `${item.detail} · ${requester}` : item.detail;
  }
  if (item.target === undefined) return item.detail;
  const system = names.systems.get(item.target.gatekeeperId);
  const person = names.people.get(item.target.onBehalfOf);
  return [
    item.detail,
    ...(system !== undefined ? [system] : []),
    ...(person !== undefined ? [t(`代表 ${person}`, `for ${person}`)] : []),
  ].join(' · ');
}

const MINUTE = 60_000;

/** 「已等 18 分钟」: how long a decision has waited, in the largest whole unit. */
export function waitedText(since: string, t: Translate, now: number = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(since)) / MINUTE);
  // The kernel's clock may be a little ahead of this one's.
  if (!(minutes >= 1)) return t('刚到', 'Just in');
  const plural = (n: number, unit: string) => `Waiting ${n} ${unit}${n === 1 ? '' : 's'}`;
  if (minutes < 60) return t(`已等 ${minutes} 分钟`, plural(minutes, 'minute'));
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t(`已等 ${hours} 小时`, plural(hours, 'hour'));
  const days = Math.floor(hours / 24);
  return t(`已等 ${days} 天`, plural(days, 'day'));
}

/** One row per connection request still `requested` (owner only). */
export function connectionRequestDecisions(
  requests: readonly ConnectionRequestWire[],
  t: Translate,
  canOpen: CanOpen,
): DecisionItem[] {
  // Batch 3 (D3): 审批中心's 连接申请 tab, which links each one on to where it is answered.
  const href = hrefs.approvalsTab('requests');
  return requests
    .filter((request) => request.status === 'requested')
    .map((request) => {
      // Legacies 247 / 412 / 254: the target as every other place shows it — a masked address
      // with its note, a cut one saying so, a deleted platform instance saying it was deleted.
      const what = requestTargetText(request, t);
      return {
        key: `connection:${request.id}`,
        kind: 'connectionRequest' as const,
        title:
          what === ''
            ? t('申请接入一个系统', 'Connection request')
            : request.target === undefined
              ? what
              : t(`申请接入：${what}`, `Connection request: ${what}`),
        detail: t('连接申请', 'Connection request'),
        href: canOpen(href) !== false ? href : null,
        since: when(request.requestedAt),
        // One the admin agent made carries its administrator's id: that person did not ask.
        ...(request.adminAgentSessionId === undefined ? { requestedBy: request.requestedBy } : {}),
      };
    });
}

/** Admin proposals are counted, not listed (`get_admin_proposal_segment_counts`): one row says
 *  how many wait, and opens the tab that lists them. */
export function adminProposalDecisions(
  count: number | null,
  t: Translate,
  canOpen: CanOpen,
): DecisionItem[] {
  if (count === null || count <= 0) return [];
  // Batch 3 (D3): 审批中心's 管理员提案 tab (能力目录's tab still lists them too until batch 4b).
  const href = hrefs.approvalsTab('proposals');
  return [
    {
      key: 'admin-proposals',
      kind: 'adminProposals',
      title: t(`${count} 份管理员提案等你确认`, `${count} admin proposal(s) to review`),
      detail: t('管理员提案 · 工作区部分', 'Admin proposals · workspace part'),
      href: canOpen(href) !== false ? href : null,
      since: null,
    },
  ];
}

export interface DecisionCounts {
  /** What the approvals center's badge shows: action approvals, checkpoints, admin proposals,
   *  connection requests. */
  readonly approvals: number;
  /** Goal decisions — on the bell and 今天, and on 目标; with them the checkpoints of a reader who
   *  cannot open the approvals center. */
  readonly goals: number;
  /** The bell's number: everything. */
  readonly total: number;
}

/** Counts by where they land. Admin proposals count by their number, not their one summary row; a
 *  checkpoint counts once, in 审批中心 or — `opensApprovals` false — with the goals. */
export function decisionCounts(
  items: readonly DecisionItem[],
  adminProposalCount: number | null,
  opensApprovals = true,
): DecisionCounts {
  const proposals = adminProposalCount !== null && adminProposalCount > 0 ? adminProposalCount : 0;
  const of = (kind: DecisionKind) => items.filter((item) => item.kind === kind).length;
  const checkpoints = of('checkpoint');
  const goals = of('goal') + (opensApprovals ? 0 : checkpoints);
  const approvals =
    of('action') + of('connectionRequest') + proposals + (opensApprovals ? checkpoints : 0);
  return { approvals, goals, total: approvals + goals };
}

/** Oldest first: what has waited longest is read first. Rows without a time go last. */
export function sortDecisions(items: readonly DecisionItem[]): DecisionItem[] {
  return [...items].sort((a, b) => {
    const left = when(a.since);
    const right = when(b.since);
    if (left === null) return right === null ? 0 : 1;
    if (right === null) return -1;
    return left.localeCompare(right);
  });
}

/** A time the read gave, or `null` — a row from an older kernel may carry none. */
function when(since: string | null | undefined): string | null {
  return typeof since === 'string' && since !== '' ? since : null;
}
