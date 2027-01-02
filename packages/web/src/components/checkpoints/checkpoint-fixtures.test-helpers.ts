import type { StepApprovalDetailWire, StepApprovalWire } from '@nexttime/shared';

/** A checkpoint waiting on a gate's approvers, asked by Lin (p-lin), read by Ada (p-ada). */
export function stepApproval(over: Partial<StepApprovalWire> = {}): StepApprovalWire {
  return {
    id: 'cp-1',
    status: 'pending',
    goalRunId: null,
    statement: '换三台的证书',
    statementTruncated: false,
    stepKey: 'go',
    attempt: 1,
    prompt: '三台都换吗？\n先看过检查结果再答。',
    promptAuthor: 'entry_agent',
    requester: { id: 'p-lin', displayName: 'Lin' },
    approver: {
      kind: 'gate',
      gatekeeperId: 'gate-1',
      gatekeeperName: 'cert-gate',
      requesterMayDecide: false,
    },
    mayDecide: true,
    createdAt: '2026-12-01T06:00:00Z',
    expiresAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
    settledAt: null,
    decidedBy: null,
    decisionId: null,
    rejectReason: null,
    ...over,
  };
}

/** The same as its card (`get_step_approval`). */
export function stepApprovalCard(
  over: Partial<StepApprovalDetailWire> = {},
): StepApprovalDetailWire {
  return {
    ...stepApproval(),
    previous: null,
    upstream: null,
    following: { actions: [], elsewhere: 0 },
    deciderCount: 2,
    cardDigest: 'sha256:one',
    ...over,
  };
}
