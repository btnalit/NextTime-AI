import { createHash } from 'node:crypto';
import {
  type GoalPlan,
  type OperationPlanStep,
  type StepApprovalActionWire,
  sliceKeepingPairs,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { approverHasScope } from '../../governance/approval/index.js';
import { gatekeeperNamesShown } from '../../governance/gatekeepers/index.js';
import { shownFreeText } from '../../governance/redaction/index.js';
import { foreseePlanActions, lacksValue } from './action-hints.js';
import { waitsFor } from './approval-step-changes.js';
import { judging, operationParamsNow } from './bindings.js';
import { paramsAsRead } from './plan.js';
import { sharedArtifactChars } from './review.js';
import type { StepApprovalPerson } from './step-approval-views.js';
import type { StepRunRow } from './types.js';

/**
 * application/goal/step-approval-actions (GO19b-4,
 * docs/procedure-steps-in-goals-design-2026-12-22.md §8.4): what a checkpoint lets happen — the
 * operation steps behind it, directly or through other steps, as its card shows them to whoever
 * decides it. One that another checkpoint comes before, itself behind this one, is on that one's
 * card: somebody is asked again before it.
 *
 * Each with the gate, the Operation and what it will be called with as far as that is known, and
 * whether a person is asked again before it runs (`action-hints.ts`). A checkpoint is not that
 * approval (I-G14): an action behind it the rules let run unasked runs on this answer.
 *
 * An action's params are for its requester, the owner and whoever may approve it; the card is no
 * wider. A decider who is none of them for an action learns only that there is one more, on a gate
 * that is not theirs.
 *
 * How much one card reads and shows is bounded: the values taken from earlier steps as any read of a
 * goal judges them (`bindings.ts` `READ_JUDGED_MAX_CHARS`), and the params of all its actions
 * together by {@link STEP_APPROVAL_PARAMS_MAX_CHARS}. What was left out is said, never passed over.
 */

/** How much of the params of all the actions on a card it shows, in characters of their JSON. */
export const STEP_APPROVAL_PARAMS_MAX_CHARS = 32_000;

export interface FollowingActions {
  readonly actions: readonly StepApprovalActionWire[];
  /** How many more there are that this reader may not read. */
  readonly elsewhere: number;
  /** Of each action's params in whole, as the reader may see them, in the order of `actions`: what a
   *  card had no room for is part of what its answer is given to (I-G15, `cardDigest`). Not sent. */
  readonly paramsDigests: readonly string[];
}

const ENDED: ReadonlySet<StepRunRow['status']> = new Set(['succeeded', 'skipped']);

/** The operation steps of `plan` the answer at its checkpoint `stepKey` lets happen, in the plan's
 *  order — see the module comment. `endedKeys`: the steps there is nothing left to wait for. */
function actionsBehind(
  plan: GoalPlan,
  stepKey: string,
  endedKeys: ReadonlySet<string>,
): OperationPlanStep[] {
  const before = waitsFor(plan);
  const asksAfter = plan.steps.filter(
    (step) => step.kind === 'approval' && !endedKeys.has(step.key) && before(step.key).has(stepKey),
  );
  return plan.steps.filter(
    (step): step is OperationPlanStep =>
      step.kind === 'operation' &&
      !endedKeys.has(step.key) &&
      before(step.key).has(stepKey) &&
      !asksAfter.some((checkpoint) => before(step.key).has(checkpoint.key)),
  );
}

/** The actions behind the checkpoint `stepKey` of `plan`, in the plan's order, as `person` reads
 *  them. `steps`: the StepRuns in force under `plan`. */
export async function readFollowingActions(
  client: PoolClient,
  workspaceId: string,
  reader: { readonly person: StepApprovalPerson; readonly readsGoal: boolean },
  requesterId: string,
  plan: GoalPlan,
  stepKey: string,
  steps: readonly StepRunRow[],
): Promise<FollowingActions> {
  const endedKeys = new Set(
    steps.filter((step) => ENDED.has(step.status)).map((step) => step.stepKey),
  );
  const waiting = actionsBehind(plan, stepKey, endedKeys);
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
  if (theirs.length === 0) return { actions: [], elsewhere, paramsDigests: [] };
  const judged = judging(client, workspaceId, steps);
  const foreseen = await foreseePlanActions(
    client,
    workspaceId,
    requesterId,
    plan,
    new Set(theirs.map((step) => step.key)),
    judged,
  );
  const before = waitsFor(plan);
  const asked = new Set([stepKey, ...before(stepKey)]);
  const gateNames = await gatekeeperNamesShown(client, workspaceId);
  const actions: (Omit<StepApprovalActionWire, 'paramsCutShort'> & { readonly json: string })[] =
    [];
  for (const step of theirs) {
    const found = foreseen.byStep.get(step.key);
    const { params, open } = found?.params ?? (await operationParamsNow(judged, step));
    const left = new Map(open.map(({ binding, state }) => [binding, state]));
    const stops = foreseen.requesterRefusal !== null || (found !== undefined && lacksValue(found));
    const forecast = stops ? 'refused' : found?.forecast.kind;
    const shown = paramsAsRead(params).value;
    actions.push({
      stepKey: step.key,
      gatekeeperId: step.operation.gatekeeperId,
      gatekeeperName: gateNames[step.operation.gatekeeperId] ?? null,
      operationName: shownFreeText(step.operation.name),
      afterOthers: [...before(step.key)].some((key) => !asked.has(key) && !endedKeys.has(key)),
      params: shown,
      json: JSON.stringify(shown),
      bindings: (step.bindings ?? []).map((binding) => ({
        to: shownFreeText(binding.to),
        from: binding.from,
        path: shownFreeText(binding.path),
        value: left.get(binding) ?? 'known',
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
  const shares = sharedArtifactChars(
    actions.map(({ json }) => json.length),
    STEP_APPROVAL_PARAMS_MAX_CHARS,
  );
  return {
    actions: actions.map(({ json, ...action }, index) => {
      const share = shares[index] ?? 0;
      return json.length <= share
        ? { ...action, paramsCutShort: null }
        : { ...action, params: {}, paramsCutShort: `${sliceKeepingPairs(json, share)}…` };
    }),
    elsewhere,
    paramsDigests: actions.map(({ json }) =>
      createHash('sha256').update(json, 'utf8').digest('hex'),
    ),
  };
}
