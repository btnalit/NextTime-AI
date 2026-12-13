import type { PoolClient } from 'pg';
import type { TaskSkillInlineMountInput } from '../../adapters/supervisor-client/index.js';
import { readEffectiveAgentProfile } from '../../governance/agent-profile/index.js';
import {
  composeSystemPrompt,
  readInstanceInstructions,
} from '../platform/instance-instructions.js';
import { resolveActiveRuntimeImage } from '../platform/runtime.js';
import { getWorkerDefinition } from '../worker/index.js';
import {
  type LoadedSkillRef,
  readDefinitionContent,
  resolveSkillsInline,
} from './definition-content.js';
import type { TaskRow } from './types.js';

/**
 * application/task/pinned-run: what a Worker run started from a Task's own *pinned*
 * WorkerDefinition (`task.workerDefinitionId` / `.workerDefinitionVersion` — §5.5 "Task 固定引用启动时
 * 版本") runs with, for the starts that re-run work already validly invoked: a crash retry
 * (`lifecycle.ts`'s `spawnWorkerRunForRetry`, P2-10) and a continuation (`continuation.ts`, legacy
 * 967 stage 3 W3-3) — never re-derived from anything that could have changed since.
 *
 * `getWorkerDefinition`, deliberately not `requirePublishedWorkerDefinition`: the pinned version may
 * have been deprecated since the work was invoked, and that must not turn a retry or a continuation
 * of it into a failure (the work is not a fresh `invoke_worker` call subject to that I17-style
 * "only published" gate). A missing definition row (should not happen — the Task's reference
 * already resolved once) degrades to no `model` / `skillsInline` / `egressDeny`, the same "best
 * effort, never blocks the caller" convention `resolveSkillsInline` uses for a Skill ref that fails
 * to resolve. What the run may *do* (capabilities, gates, authority) is not read here: its caller
 * narrows it from the run before (acting-authority.ts).
 */
export interface PinnedRunSettings {
  readonly model: string | undefined;
  readonly skillsInline: readonly TaskSkillInlineMountInput[];
  readonly loadedSkills: readonly LoadedSkillRef[];
  readonly definitionName: string;
  readonly egressDeny: readonly string[] | undefined;
  readonly systemPrompt: string | undefined;
  readonly image: string | undefined;
}

export async function resolvePinnedRunSettings(
  client: PoolClient,
  workspaceId: string,
  onBehalfOf: string,
  task: Pick<TaskRow, 'workerDefinitionId' | 'workerDefinitionVersion'>,
): Promise<PinnedRunSettings> {
  const definition = await getWorkerDefinition(client, workspaceId, {
    definitionId: task.workerDefinitionId,
    version: task.workerDefinitionVersion,
  });
  if (!definition) {
    // No definition row: the Task's own pinned id still gives `ensureWorkerAgentPrincipal` a usable
    // `display_name`; the platform's current runtime image is still resolved (S7-E).
    return {
      model: undefined,
      skillsInline: [],
      loadedSkills: [],
      definitionName: task.workerDefinitionId,
      egressDeny: undefined,
      systemPrompt: undefined,
      image: await resolveActiveRuntimeImage(client),
    };
  }
  const content = readDefinitionContent(definition.definition);
  // S3.13: the person's own effective model, only when the WorkerDefinition declares none — never
  // a widening of what it pinned. `''` ("nothing configured anywhere") is no model.
  const effectiveModel =
    content.model === undefined
      ? (await readEffectiveAgentProfile(client, workspaceId, onBehalfOf)).model || undefined
      : undefined;
  // S10 E1: re-resolved — a Skill may have been deprecated or superseded since the first run, and
  // the new WorkerRun records what *it* loads (worker_run_skills).
  const resolvedSkills = await resolveSkillsInline(client, workspaceId, content.skills ?? []);
  return {
    model: content.model ?? effectiveModel ?? undefined,
    skillsInline: resolvedSkills.skillsInline,
    loadedSkills: resolvedSkills.loadedSkills,
    definitionName:
      typeof definition.definition.name === 'string' ? definition.definition.name : definition.id,
    egressDeny: content.egressDeny,
    // P-A2: the same composition as `invoke.ts`'s initial spawn — the run carries the prompt the
    // first one did.
    systemPrompt: composeSystemPrompt({
      base: content.systemPrompt,
      instanceInstructions: await readInstanceInstructions(client),
    }),
    // S7-E: the platform's current active runtime image, read fresh.
    image: await resolveActiveRuntimeImage(client),
  };
}
