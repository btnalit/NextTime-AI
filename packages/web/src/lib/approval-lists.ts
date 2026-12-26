import type { ActionRequestStatus, BlastRadius } from '@nexttime/shared';
import type { Translate } from './i18n.js';

/**
 * lib/approval-lists: how 审批中心 orders what waits and narrows what is past
 * (docs/console/modules-design-2026-12-24.md 11.6).
 */

export type PendingSort = 'waited' | 'impact';

interface Sortable {
  readonly requestedAt?: string;
  readonly blastRadius: BlastRadius;
}

const IMPACT_RANK: Readonly<Record<BlastRadius, number>> = { high: 0, medium: 1, low: 2 };

/** Longest waiting first: as 「等你决定」 orders them, and a request that arrives while someone is
 *  reading joins at the end. By impact, the widest reach first and the longest waiting within it. */
export function sortPending<T extends Sortable>(rows: readonly T[], sort: PendingSort): T[] {
  const waited = (a: T, b: T) => (a.requestedAt ?? '').localeCompare(b.requestedAt ?? '');
  return [...rows].sort((a, b) =>
    sort === 'impact'
      ? IMPACT_RANK[a.blastRadius] - IMPACT_RANK[b.blastRadius] || waited(a, b)
      : waited(a, b),
  );
}

/** What was decided about a request, as the history narrows by it. A request's status goes on
 *  after the decision (executing, executed, failed …), so each answer stands for several. */
export type HistoryDecision = 'allowed' | 'rejected' | 'denied' | 'lapsed' | 'undecided';

/** Every status under exactly one decision (`approval-lists.test.ts`). The history cannot tell a
 *  person's approval from an automatic one once the request has run: the first answer is both. */
export const HISTORY_DECISIONS: Readonly<Record<HistoryDecision, readonly ActionRequestStatus[]>> =
  {
    allowed: [
      'approved',
      'auto_approved',
      'executing',
      'executed',
      'failed',
      'verified',
      'compensated',
    ],
    rejected: ['rejected'],
    denied: ['denied'],
    lapsed: ['expired', 'withdrawn'],
    undecided: ['proposed', 'policy_evaluated', 'pending_approval'],
  };

export function historyDecisionText(decision: HistoryDecision, t: Translate): string {
  switch (decision) {
    case 'allowed':
      return t('批准或自动批准', 'Approved or auto-approved');
    case 'rejected':
      return t('被人拒绝', 'Rejected by a person');
    case 'denied':
      return t('被策略否决', 'Denied by policy');
    case 'lapsed':
      return t('过期或撤回', 'Expired or withdrawn');
    case 'undecided':
      return t('还没决定', 'Not decided yet');
  }
}

export function decisionHolds(decision: HistoryDecision, status: string): boolean {
  return (HISTORY_DECISIONS[decision] as readonly string[]).includes(status);
}
