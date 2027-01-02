import type { GoalPlan, OperationPlanStep, PlanHint } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { readStepActionOutcome } from '../../governance/approval/index.js';
import { shownFreeText } from '../../governance/redaction/index.js';
import {
  type GovernedRequestRefusal,
  type OperationRequestForecast,
  foreseeOperationRequest,
} from '../gates/index.js';
import { requesterStartAuthority } from '../task/index.js';
import { waitsFor } from './approval-step-changes.js';
import { type Judging, type ParamsNow, operationParamsNow } from './bindings.js';
import { operationStepEffect } from './disposition.js';
import type { StepRunRow } from './types.js';

/**
 * application/goal/action-hints (GO19b, docs/procedure-steps-in-goals-design-2026-12-22.md §9.1,
 * §14): what an operation step would meet if the platform asked for its action now — said while the
 * plan is still to be confirmed, and again while its goal is paused, so that nobody learns from the
 * pause that the requester holds no Grant on the gate, or after the fact that an action ran without
 * anyone being asked again.
 *
 * The answer is the gates module's own (`foreseeOperationRequest`), by the checks the request itself
 * is made by: nothing here decides who may act or what a person has to approve. Worked out on every
 * read, as `precheck.ts`'s hints are, and a promise of nothing: the request is judged when it is
 * made.
 */

/** One operation step's next attempt, as far as it can be told now. */
export interface StepActionForecast {
  readonly step: OperationPlanStep;
  readonly forecast: OperationRequestForecast;
  /** What it would be called with, and the values still to come from earlier steps. */
  readonly params: ParamsNow;
}

export interface PlanActionForecasts {
  /** Why the platform would start nothing for the requester at all; `null` when it would. */
  readonly requesterRefusal: string | null;
  /** By step key, in the plan's order: the steps asked about whose next attempt makes a request. */
  readonly byStep: ReadonlyMap<string, StepActionForecast>;
}

export const NO_ACTIONS: PlanActionForecasts = { requesterRefusal: null, byStep: new Map() };

/**
 * The operation steps of `plan` under `keys`, asked about now. `judged`: the values its bindings take
 * from the StepRuns in force under `plan` (none for a plan nobody confirmed), as this read judges
 * them — and, by those StepRuns, which steps have an attempt ahead that asks for something: one that runs, waits or ended has none,
 * nor has one whose action already ran and is only verified again (`advance.ts` `startOperation`).
 */
export async function foreseePlanActions(
  client: PoolClient,
  workspaceId: string,
  requesterId: string,
  plan: GoalPlan,
  keys: ReadonlySet<string>,
  judged: Judging,
): Promise<PlanActionForecasts> {
  const ahead: OperationPlanStep[] = [];
  for (const step of plan.steps) {
    if (step.kind !== 'operation' || !keys.has(step.key)) continue;
    const run = judged.steps.find((row) => row.stepKey === step.key && row.status !== 'superseded');
    if (run === undefined || (await asksAnew(client, workspaceId, run))) ahead.push(step);
  }
  if (ahead.length === 0) return NO_ACTIONS;
  const authority = await requesterStartAuthority(client, workspaceId, requesterId);
  if ('refusal' in authority) {
    return { requesterRefusal: authority.refusal.detail, byStep: new Map() };
  }
  const byStep = new Map<string, StepActionForecast>();
  for (const step of ahead) {
    const { gatekeeperId, name, digest } = step.operation;
    // The kernel writes it into every plan it keeps (`plan.ts` `pinnedOperation`).
    if (digest === undefined) continue;
    const params = await operationParamsNow(judged, step);
    const forecast = await foreseeOperationRequest(client, workspaceId, {
      onBehalfOf: requesterId,
      gatekeeperId,
      operationName: name,
      operationDigest: digest,
      params: params.params,
    });
    byStep.set(step.key, { step, forecast, params });
  }
  return { requesterRefusal: null, byStep };
}

/** Whether the next attempt of `run` asks for its action, rather than verify one that ran. */
async function asksAnew(
  client: PoolClient,
  workspaceId: string,
  run: StepRunRow,
): Promise<boolean> {
  if (run.status !== 'pending' && run.status !== 'ready') return false;
  if (run.actionRequestId === null) return true;
  const last = await readStepActionOutcome(client, workspaceId, run.id, run.actionRequestId);
  return last === null || operationStepEffect(last).kind !== 'clear';
}

/** Whether the step would stop before it asks for anything: a value its action takes is not to be had
 *  (`bindings.ts` says which, `step_binding_unavailable`). */
export const lacksValue = ({ params }: StepActionForecast): boolean =>
  params.open.some(({ state }) => state === 'unavailable');

/** The steps of `actions` a person would be asked about before they act. */
export function stepsToApprove(actions: PlanActionForecasts): ReadonlySet<string> {
  return new Set(
    [...actions.byStep]
      .filter(([, action]) => action.forecast.kind === 'needs_approval' && !lacksValue(action))
      .map(([key]) => key),
  );
}

/** What `action` says to whoever confirms or reads the plan — `null` where something else says it:
 *  a plan whose params hold a redacted value is refused, the evaluation seal's pause is on the
 *  goal's page, and a step that lacks a value asks nobody anything. */
export function stepActionHint(action: StepActionForecast): PlanHint | null {
  const { step, forecast, params } = action;
  const { gatekeeperId, name } = step.operation;
  const about = {
    stepKey: step.key,
    gatekeeperIds: [gatekeeperId],
    operationName: shownFreeText(name),
  };
  const calls = `step "${step.key}": its action, Operation ${about.operationName} of gate ${gatekeeperId},`;
  if (forecast.kind === 'refused') {
    const hint = refusalHint(forecast.refusal);
    return hint && { ...about, code: hint.code, message: `${calls} ${hint.says}` };
  }
  if (lacksValue(action)) return null;
  if (forecast.kind === 'needs_approval') {
    const { deciders } = forecast;
    const nobody = deciders.owners + deciders.operators === 0 && !deciders.requesterMayDecide;
    return nobody
      ? {
          ...about,
          code: 'step_action_no_other_approver',
          message: `${calls} needs a person's approval by the rules in force now, and nobody may give it: the requester may not approve it themselves and no other active member may — it would wait until it expires; have an owner grant that gate to another operator first`,
          deciders,
        }
      : {
          ...about,
          code: 'step_action_needs_approval',
          message: `${calls} waits for a person's approval when the step gets there, by the rules in force now`,
          deciders,
        };
  }
  const sourceKeys = openSources(params, 'later');
  const unreadSourceKeys = openSources(params, 'unread');
  const from = (keys: readonly string[]) => `values from step "${keys.join('", "')}"`;
  return {
    ...about,
    code: 'step_action_unasked',
    message: `${calls} runs when the step gets there without asking anyone again, by the rules in force now${sourceKeys.length > 0 ? ` — with ${from(sourceKeys)} that nobody has seen yet` : ''}${unreadSourceKeys.length > 0 ? ` — this read took too many values to read its ${from(unreadSourceKeys)}, so it does not say whether they are there` : ''}`,
    ...(sourceKeys.length > 0 ? { sourceKeys } : {}),
    ...(unreadSourceKeys.length > 0 ? { unreadSourceKeys } : {}),
  };
}

/** The steps the values in `state` are taken from. */
const openSources = ({ open }: ParamsNow, state: 'later' | 'unread'): string[] => [
  ...new Set(open.filter((value) => value.state === state).map(({ binding }) => binding.from)),
];

const PAUSES = 'the step would not start, and the goal would pause there for a person';

function refusalHint(
  refusal: GovernedRequestRefusal,
): { readonly code: PlanHint['code']; readonly says: string } | null {
  const unavailable = (why: string) => ({
    code: 'step_operation_unavailable' as const,
    says: `cannot be called now: ${why} — ${PAUSES}`,
  });
  switch (refusal.reason) {
    case 'gate_not_granted':
      return {
        code: 'step_gate_not_held',
        says: `is on a gate the requester cannot act on now: the platform acts by what the requester's agents may do, so an owner needs a grant for it too — ${PAUSES}`,
      };
    case 'definition_changed':
      return {
        code: 'step_operation_changed',
        says: `is not the definition published now: another was published since — ${PAUSES}; a plan naming the old one is refused when confirmed`,
      };
    case 'gate_not_enabled':
      return unavailable('the gate is not enabled in this workspace');
    case 'gatekeeper_detached':
      return unavailable('a workspace owner detached the gate');
    case 'disabled_by_platform':
      return unavailable(`the platform disabled it (${refusal.cutoff})`);
    case 'unknown_operation':
      return unavailable(
        refusal.operationStatus === 'deprecated' ? 'it is deprecated' : 'it is not published',
      );
    case 'not_execute_class':
      return unavailable('the one published now only reads');
    case 'role':
      return unavailable(`the requester's role (${refusal.role}) requests no actions`);
    case 'agents_paused':
    case 'redacted_params':
      return null;
  }
}

/**
 * The steps behind a checkpoint yet to be answered (`asking`) that take a value none of those
 * checkpoints' deciders can see: it comes from a step no such checkpoint waits for. Only of an action
 * nobody is asked about again — the approval of one shows every value it is called with.
 *
 * `movableKeys`: the ones of those checkpoints that can be made to wait for the steps the values come
 * from. One those steps wait for themselves cannot — the plan would be a cycle; when that is every
 * one, only another checkpoint between those steps and the action shows the values.
 */
export function unseenBindingHints(
  plan: GoalPlan,
  actions: PlanActionForecasts,
  asking: ReadonlySet<string>,
): readonly PlanHint[] {
  const before = waitsFor(plan);
  const checkpoints = new Set(
    plan.steps
      .filter((step) => step.kind === 'approval' && asking.has(step.key))
      .map((step) => step.key),
  );
  const hints: PlanHint[] = [];
  for (const [key, action] of actions.byStep) {
    const { step, forecast, params } = action;
    if (forecast.kind !== 'unasked' || lacksValue(action)) continue;
    const ahead = [...before(key)].filter((other) => checkpoints.has(other));
    if (ahead.length === 0) continue;
    const seen = new Set(ahead.flatMap((other) => [...before(other)]));
    const sourceKeys = openSources(params, 'later').filter((from) => !seen.has(from));
    if (sourceKeys.length === 0) continue;
    const approvalKeys = plan.steps.map((other) => other.key).filter((k) => ahead.includes(k));
    const movableKeys = approvalKeys.filter((k) => !sourceKeys.some((from) => before(from).has(k)));
    const advice =
      movableKeys.length > 0
        ? `have checkpoint "${movableKeys[0]}" depend on ${sourceKeys.length === 1 ? 'that step' : 'those steps'}`
        : `${sourceKeys.length === 1 ? 'that step comes' : 'those steps come'} after the checkpoint, so add another checkpoint that depends on ${sourceKeys.length === 1 ? 'it' : 'them'}, and have "${key}" wait for that one`;
    hints.push({
      code: 'approval_unseen_binding',
      message: `step "${key}": its action takes values from step "${sourceKeys.join('", "')}", which ${approvalKeys.length === 1 ? `checkpoint "${approvalKeys[0]}" does` : `checkpoints "${approvalKeys.join('", "')}" do`} not wait for, so whoever answers does not see them — ${advice}`,
      stepKey: key,
      operationName: shownFreeText(step.operation.name),
      gatekeeperIds: [step.operation.gatekeeperId],
      approvalKeys,
      sourceKeys,
      ...(movableKeys.length > 0 ? { movableKeys } : {}),
    });
  }
  return hints;
}
