import type { GoalPlan, OperationPlanStep, StepApprovalActionWire } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { approverHasScope } from '../../governance/approval/index.js';
import { gatekeeperNamesShown } from '../../governance/gatekeepers/index.js';
import { shownFreeText } from '../../governance/redaction/index.js';
import { foreseePlanActions } from './action-hints.js';
import { operationParamsNow } from './bindings.js';
import { paramsAsRead } from './plan.js';
import type { StepApprovalPerson } from './step-approval-views.js';
import type { StepRunRow } from './types.js';

/**
 * application/goal/step-approval-actions (GO19b-4,
 * docs/procedure-steps-in-goals-design-2026-12-22.md §8.4): what a checkpoint lets happen — the
 * operation steps that wait for it directly, as its card shows them to whoever decides it.
 *
 * Each with the gate, the Operation and what it will be called with as far as that is known, and
 * whether a person is asked again before it runs (`action-hints.ts`). A checkpoint is not that
 * approval (I-G14): an action behind it the rules let run unasked runs on this answer.
 *
 * An action's params are for its requester, the owner and whoever may approve it; the card is no
 * wider. A decider who is none of them for an action learns only that there is one more, on a gate
 * that is not theirs.
 */

export interface FollowingActions {
  readonly actions: readonly StepApprovalActionWire[];
  /** How many more there are that this reader may not read. */
  readonly elsewhere: number;
}

/** The actions of `plan` that wait for its checkpoint `stepKey`, in the plan's order, as `person`
 *  reads them. `steps`: the StepRuns in force under `plan`. */
export async function readFollowingActions(
  client: PoolClient,
  workspaceId: string,
  reader: { readonly person: StepApprovalPerson; readonly readsGoal: boolean },
  requesterId: string,
  plan: GoalPlan,
  stepKey: string,
  steps: readonly StepRunRow[],
): Promise<FollowingActions> {
  const waiting = plan.steps.filter(
    (step): step is OperationPlanStep =>
      step.kind === 'operation' && (step.dependsOn ?? []).includes(stepKey),
  );
  const theirs: OperationPlanStep[] = [];
  for (const step of waiting) {
    const mayApprove =
      reader.readsGoal ||
      (await approverHasScope(client, workspaceId, reader.person, {
        actionKind: step.operation.name,
        resourceScope: step.operation.gatekeeperId,
      }));
    if (mayApprove) theirs.push(step);
  }
  const elsewhere = waiting.length - theirs.length;
  if (theirs.length === 0) return { actions: [], elsewhere };
  const foreseen = await foreseePlanActions(
    client,
    workspaceId,
    requesterId,
    plan,
    new Set(theirs.map((step) => step.key)),
    steps,
  );
  const gateNames = await gatekeeperNamesShown(client, workspaceId);
  const actions: StepApprovalActionWire[] = [];
  for (const step of theirs) {
    const found = foreseen.byStep.get(step.key);
    const { params, open } =
      found?.params ?? (await operationParamsNow(client, workspaceId, step, steps));
    const left = new Map(open.map(({ binding, reason }) => [binding, reason]));
    const forecast = foreseen.requesterRefusal !== null ? 'refused' : found?.forecast.kind;
    actions.push({
      stepKey: step.key,
      gatekeeperId: step.operation.gatekeeperId,
      gatekeeperName: gateNames[step.operation.gatekeeperId] ?? null,
      operationName: shownFreeText(step.operation.name),
      params: paramsAsRead(params).value,
      bindings: (step.bindings ?? []).map((binding) => ({
        to: shownFreeText(binding.to),
        from: binding.from,
        path: shownFreeText(binding.path),
        value: !left.has(binding) ? 'known' : left.get(binding) === null ? 'later' : 'unavailable',
      })),
      asks:
        forecast === undefined
          ? null
          : forecast === 'refused'
            ? 'would_not_start'
            : forecast === 'unasked'
              ? 'nobody'
              : 'approval',
    });
  }
  return { actions, elsewhere };
}
