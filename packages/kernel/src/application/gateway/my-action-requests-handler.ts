import type { ActionRequestStatus, MyActionRequestWire } from '@nexttime/shared';
import { currentPrincipalId } from '../../application/chat/index.js';
import { readFromTriggerOfStepRuns, readGoalStepsOf } from '../../application/goal/index.js';
import {
  readSourceChatsOfGoalSteps,
  readSourceChatsOfWorkerRuns,
} from '../../application/linkage/index.js';
import {
  MAX_ACTION_REQUEST_LIST_LIMIT,
  countActionRequestDeciders,
  listActionRequestsMadeFor,
  readActionRequestWaitingStates,
  readApprovalDecisions,
} from '../../governance/approval/index.js';
import type { CapabilityHandler } from './capability-handler.js';

/**
 * application/gateway/my-action-requests-handler: `list_my_action_requests` (C-017) — a person
 * follows the ActionRequests made on their behalf. Whose rows: `on_behalf_of` alone
 * (`listActionRequestsMadeFor`); this file adds nothing about the caller's role or grants.
 *
 * The projection names each field it returns (`MyActionRequestWireSchema`, docs/
 * wire-contract-conventions.md §2) instead of trimming `toWireActionRequest`: `params`, the target's
 * identity and the audited failure text are for whoever decides or repairs, and a field added to
 * that projection must not reach this one by itself. Every read behind a row is one per page; the
 * deciders, one per distinct action kind and gate.
 */
export const listMyActionRequestsHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
) => {
  const { actionRequestId, status, limit, cursor } = params as {
    actionRequestId?: string;
    status?: ActionRequestStatus | ActionRequestStatus[];
    limit?: number;
    cursor?: string;
  };
  const principalId = await currentPrincipalId(client);
  const page = await listActionRequestsMadeFor(client, workspaceId, principalId, {
    actionRequestId,
    status,
    limit,
    cursor,
  });
  const rows = page.items;
  const decisions = await readApprovalDecisions(
    client,
    workspaceId,
    rows.flatMap((row) => row.approvalDecisionId ?? []),
  );
  const waiting = await readActionRequestWaitingStates(client, workspaceId, rows);
  const deciders = await countActionRequestDeciders(client, workspaceId, rows);
  const chats = await readSourceChatsOfWorkerRuns(
    client,
    workspaceId,
    principalId,
    rows.flatMap((row) => row.parentWorkerRunId ?? []),
  );
  const stepRunIds = rows.flatMap((row) => row.stepRunId ?? []);
  // GO19b: what the platform asked for itself came from its goal's conversation.
  const stepChats = await readSourceChatsOfGoalSteps(
    client,
    workspaceId,
    principalId,
    rows.flatMap((row) => (row.parentWorkerRunId === null && row.stepRunId) || []),
  );
  const triggers = await readFromTriggerOfStepRuns(client, workspaceId, stepRunIds);
  const goalSteps = await readGoalStepsOf(client, workspaceId, stepRunIds);

  const items = rows.map((row): MyActionRequestWire => {
    const wait = waiting.get(row.id);
    const decision = row.approvalDecisionId ? decisions.get(row.approvalDecisionId) : undefined;
    const chat = row.parentWorkerRunId
      ? chats.get(row.parentWorkerRunId)
      : stepChats.get(row.stepRunId ?? '');
    const fromTrigger = row.stepRunId ? triggers.get(row.stepRunId) : undefined;
    const fromGoalStep = row.stepRunId ? goalSteps.get(row.stepRunId) : undefined;
    return {
      id: row.id,
      status: row.status,
      gatekeeperId: row.gatekeeperId,
      actionKindTag: row.actionKind,
      blastRadius: row.blastRadius,
      requestedAt: row.requestedAt.toISOString(),
      decidedBy: decision?.decidedBy ?? null,
      decidedAt: decision?.decidedAt.toISOString() ?? null,
      decisionReason: decision?.reason ?? null,
      executedAt: row.executedAt?.toISOString() ?? null,
      failedAt: row.failedAt?.toISOString() ?? null,
      failureKind: row.failureKind,
      deciders: deciders.get(row.id) ?? null,
      // Since when only: the audited reason may quote the gate's answer, as a failure's may.
      outcomeInDoubt: wait?.outcomeInDoubt ? { since: wait.outcomeInDoubt.since } : null,
      queuedBehind: wait?.queuedBehind ?? null,
      chat: chat ?? null,
      ...(fromTrigger ? { fromTrigger: { ...fromTrigger } } : {}),
      ...(fromGoalStep ? { fromGoalStep: { ...fromGoalStep } } : {}),
    };
  });
  return {
    result: {
      items,
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      ...(limit !== undefined && limit > MAX_ACTION_REQUEST_LIST_LIMIT
        ? { truncated: true as const }
        : {}),
    },
  };
};
