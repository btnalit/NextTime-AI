import type { PoolClient } from 'pg';
import { WORKER_CEILING_CAPABILITIES } from '../../governance/capability/index.js';
import { readDefinitionContent } from './definition-content.js';
import { defaultWorkerCapabilities } from './handle-mint.js';

/**
 * application/task/fact-declaration (legacy 1186): whether a Task's Worker is declared to write
 * Facts. Its report writes them (`factsToAssert`, `result.ts`) without calling `assert_fact`, so
 * the Handle says nothing about it — one minted from an entry scope, as every goal step's is, never
 * holds `assert_fact` at all. What counts is what was declared for the Worker, read the way its
 * Handle is minted from (`step-attempt.ts` `resolveStepAuthority`, `invoke.ts`): the step's
 * WorkerSpec `capabilities`, else its WorkerDefinition's, else the platform's default for a
 * definition that names none (`defaultWorkerCapabilities`), which has it.
 *
 * A Task its Worker starts in turn (`invoke_worker`) goes by its own definition: a declaration is not
 * handed down, only a Handle's scope is.
 *
 * Nothing is stored for it: the plan revision and the definition version a Task was created with
 * never change, so the answer does not either. A read-only run's narrowing (`readOnly`, I-T3) is not
 * a declaration of the step and is left out: a scheduled run's report writes Facts as before.
 */

/** Whose `capabilities` leave `assert_fact` out. */
export type FactsUndeclaredBy = 'step' | 'definition';

const declaresFacts = (capabilities: readonly string[]): boolean =>
  capabilities.includes('assert_fact');

/** Whose list keeps the Worker of `taskId` from writing Facts, or `null` when it may. */
export async function factsUndeclaredBy(
  client: PoolClient,
  workspaceId: string,
  taskId: string,
): Promise<FactsUndeclaredBy | null> {
  const result = await client.query<{ definition: unknown; step_spec: unknown }>(
    `select d.definition,
            jsonb_path_query_first(p.plan, '$.steps[*] ? (@.key == $key).spec',
                                   jsonb_build_object('key', s.step_key)) as step_spec
       from tasks t
       left join worker_definitions d
         on d.workspace_id = t.workspace_id and d.id = t.worker_definition_id
        and d.version = t.worker_definition_version
       left join step_runs s on s.workspace_id = t.workspace_id and s.id = t.step_run_id
       left join plan_revisions p
         on p.workspace_id = t.workspace_id and p.goal_run_id = t.goal_run_id
        and p.revision = t.plan_revision
      where t.workspace_id = $1 and t.id = $2`,
    [workspaceId, taskId],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`factsUndeclaredBy: no Task ${taskId}`);
  const ofStep = readDefinitionContent(row.step_spec).capabilities;
  if (ofStep) return declaresFacts(ofStep) ? null : 'step';
  const ofDefinition =
    readDefinitionContent(row.definition).capabilities ??
    defaultWorkerCapabilities(WORKER_CEILING_CAPABILITIES);
  return declaresFacts(ofDefinition) ? null : 'definition';
}
