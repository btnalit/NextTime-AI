import type { GoalPlan, PlanStep } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { isExecuteClassCapability } from '../../governance/capability/index.js';
import { readDefinitionContent } from '../task/index.js';
import { getWorkerDefinition } from '../worker/index.js';

/**
 * application/goal/plan-acts (RS2, docs/pre-work-baseline-design-2026-12-23.md §5.3): which steps of a
 * plan can act on something outside the platform — what the rule on a plan's checks (`plan.ts`
 * `validatePlan`, I-BL3) and its hints go by.
 *
 * Judged on what the plan and the definitions it pins declare, never on what the requester may do
 * now: a grant comes and goes, and the same plan must not be refused on one day and taken on
 * another. A Worker's step can act when it declares a reconcile, or an execute-class capability —
 * its WorkerSpec's capabilities, else its definition's; a definition that names none is given none
 * that execute (`defaultWorkerCapabilities`). Gates alone do not count: a Worker acts on one only
 * through such a capability. An `operation` step always acts; an approval step never does, and no
 * step of a read-only run does.
 */

/** A Worker definition version's declared capabilities, by `id@version`: a published version's content
 *  never changes, so a read over many plans looks each up once. */
export type DeclaredCapabilities = Map<string, readonly string[] | undefined>;

async function stepActs(
  client: PoolClient,
  workspaceId: string,
  step: PlanStep,
  known: DeclaredCapabilities,
): Promise<boolean> {
  if (step.kind === 'operation') return true;
  if (step.kind === 'approval') return false;
  if ((step.reconcile ?? []).length > 0) return true;
  let declared: readonly string[] | undefined = step.spec?.capabilities;
  if (declared === undefined) {
    const version = `${step.worker.definitionId}@${step.worker.version}`;
    if (!known.has(version)) {
      const definition = await getWorkerDefinition(client, workspaceId, step.worker);
      known.set(
        version,
        definition ? readDefinitionContent(definition.definition).capabilities : undefined,
      );
    }
    declared = known.get(version);
  }
  return (declared ?? []).some(isExecuteClassCapability);
}

/** The keys of the steps of `plan` that can act, in plan order. */
export async function actingStepKeys(
  client: PoolClient,
  workspaceId: string,
  plan: Pick<GoalPlan, 'steps'>,
  options: { readonly readOnly: boolean },
  known: DeclaredCapabilities = new Map(),
): Promise<readonly string[]> {
  if (options.readOnly) return [];
  const keys: string[] = [];
  for (const step of plan.steps) {
    if (await stepActs(client, workspaceId, step, known)) keys.push(step.key);
  }
  return keys;
}
