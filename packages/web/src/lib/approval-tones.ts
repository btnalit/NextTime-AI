import type { ActionRequestStatus, BlastRadius, OperationMode } from '@nexttime/shared';
import type { ChipStyle } from './chip-style.js';

/**
 * lib/approval-tones: the words and tones an approver and a policy author decide by — an action
 * request's status, an Operation's mode, its blast radius and whether it is auto-approvable. The
 * approval page and the policy editor show only these labels (「高影响」, 「可自动批准」), never the
 * raw value, so a label swapped here would have a person approve or write a policy against the
 * wrong impact level — and the kernel cannot check what a person saw.
 *
 * Split out of `lib/status-tone` (docs/console/backlog.md C-003) so that this file alone is on
 * `docs/state/review-map.json`'s 「控制台的审批与授权决定」 rule; `status-tone` re-exports
 * everything here, so call sites import from either.
 */

export const ACTION_REQUEST_TONES: Readonly<Record<ActionRequestStatus, ChipStyle>> = {
  proposed: { tone: 'neutral', label: { zh: '已提议', en: 'Proposed' } },
  policy_evaluated: { tone: 'neutral', label: { zh: '策略已评估', en: 'Policy evaluated' } },
  auto_approved: { tone: 'ok', label: { zh: '已自动批准', en: 'Auto-approved' } },
  pending_approval: {
    tone: 'warn',
    label: { zh: '待审批', en: 'Pending approval' },
    live: true,
  },
  approved: { tone: 'ok', label: { zh: '已批准', en: 'Approved' } },
  rejected: { tone: 'danger', label: { zh: '已拒绝', en: 'Rejected' } },
  expired: { tone: 'neutral', label: { zh: '已过期', en: 'Expired' } },
  denied: { tone: 'danger', label: { zh: '策略已否决', en: 'Denied by policy' } },
  executing: { tone: 'info', label: { zh: '执行中', en: 'Executing' }, live: true },
  executed: { tone: 'ok', label: { zh: '已执行', en: 'Executed' } },
  failed: { tone: 'danger', label: { zh: '已失败', en: 'Failed' } },
  verified: { tone: 'ok', label: { zh: '已验证', en: 'Verified' } },
  compensated: { tone: 'warn', label: { zh: '已补偿', en: 'Compensated' } },
  // S11 GO1: taken back before it ran (its step was cancelled or revised away) — nothing ran.
  withdrawn: { tone: 'neutral', label: { zh: '已撤回', en: 'Withdrawn' } },
};

/** `Operation.mode` (design §6.3): observe is read-only reach (teal), execute changes the world
 *  and is the mode approvals exist for (amber). */
export const OPERATION_MODE_TONES: Readonly<Record<OperationMode, ChipStyle>> = {
  observe: { tone: 'observe', label: { zh: '只读', en: 'Read-only' } },
  execute: { tone: 'warn', label: { zh: '执行', en: 'Execute' } },
};

/** `ActionRequest.blastRadius` — the confirmation tier driver (§5.9 principle 4). */
export const BLAST_RADIUS_TONES: Readonly<Record<BlastRadius, ChipStyle>> = {
  low: { tone: 'ok', label: { zh: '低影响', en: 'Low' } },
  medium: { tone: 'warn', label: { zh: '中影响', en: 'Medium' } },
  high: { tone: 'danger', label: { zh: '高影响', en: 'High' } },
};

/** `Operation.autoApprovable` (S8 W1-A11, audit L3 "影响级展示"): whether a policy-approved
 *  `execute` operation can skip the human approval step. A boolean, not a kernel enum, so its
 *  two string values are declared here rather than imported from `@nexttime/shared` — the same
 *  `Record<<literal-union>, ChipStyle>` shape every other machine uses, keyed by
 *  `String(autoApprovable)` at the call site. */
export const AUTO_APPROVABLE_VALUES = ['true', 'false'] as const;
export type AutoApprovableDisplay = (typeof AUTO_APPROVABLE_VALUES)[number];
export const AUTO_APPROVABLE_TONES: Readonly<Record<AutoApprovableDisplay, ChipStyle>> = {
  true: { tone: 'ok', label: { zh: '可自动批准', en: 'Auto-approvable' } },
  false: { tone: 'neutral', label: { zh: '需人工审批', en: 'Needs approval' } },
};
