import type { PoolClient } from 'pg';
import type { TaskSkillInlineMountInput } from '../../adapters/supervisor-client/index.js';
import {
  readSkillVersions,
  renderSkillMarkdownFile,
  resolvePublishedSkills,
  skillDraftDigest,
} from '../worker/index.js';

/**
 * application/task/definition-content: reads a WorkerDefinition's own content fields
 * (`capabilities`/`gates`/`model`/`skills`/`tokenBudget`…) and resolves `skills` to mountable content — shared by
 * `invoke.ts`'s initial spawn and `lifecycle.ts`'s requeue path (P2-10 fix, review job 652a4abc:
 * "requeue omits skillsInline and model"). A standalone file, not exported from either of those
 * two, so `lifecycle.ts` can use it without creating an `invoke.ts` ⇄ `lifecycle.ts` import cycle
 * (`spawn.ts`'s own module doc comment has the full "why a cycle here is a real depcruise
 * violation, not just untidy" rationale — the same reasoning applies to this split).
 */

/** The WorkerDefinition content fields `invoke_worker`/requeue need — a structural subset of
 *  `packages/shared/src/worker-definition.ts`'s `WorkerWorkerDefinitionContent`, read from the
 *  already-parsed `definition` jsonb (this module trusts `publishWorkerDefinition`'s own
 *  `validateWorkerDefinitionContent` call already shaped it correctly at publish time — no
 *  re-validation here). */
export interface WorkerDefinitionContentShape {
  readonly capabilities?: readonly string[];
  readonly gates?: readonly string[];
  readonly model?: string;
  /** P-A2: the WorkerDefinition's own `systemPrompt` (`packages/shared/src/worker-definition.ts`,
   *  required at publish time) — until P-A2 nothing delivered it to the one-shot container, which
   *  ran `entrypoint.sh`'s static default; now `invoke.ts` / `lifecycle.ts` compose it with the
   *  platform's `instanceInstructions` (`application/platform`'s `composeSystemPrompt`) into
   *  `SpawnWorkerRunInput.systemPrompt`. */
  readonly systemPrompt?: string;
  /** `WorkerDefinition --uses--> Skill` (design doc §5.1.2; `packages/shared/src/worker-
   *  definition.ts`'s `skills` field, "published Skill names/ids this WorkerDefinition uses") —
   *  resolved to mountable content by `resolveSkillsInline` below (S2.14 deliverable 4). */
  readonly skills?: readonly string[];
  /** feat/egress-definition-lists: `packages/shared/src/worker-definition.ts`'s `egressDeny`
   *  (now valid on `kind='worker'` content too, not entry-only) — forwarded verbatim by
   *  `spawn.ts`'s callers (`invoke.ts`, `lifecycle.ts`) into `SpawnWorkerRunInput.egressDeny`,
   *  which narrows the spawned WorkerRun container's own egress on top of the platform's fixed
   *  deny list. */
  readonly egressDeny?: readonly string[];
  /** Legacy 967 stage 4: the WorkerDefinition's declared `tokenBudget` — what one Task of it starts
   *  with in place of the workspace default (`quotas.ts`' `taskTokenBudget`). */
  readonly tokenBudget?: number;
}

export function readDefinitionContent(definition: unknown): WorkerDefinitionContentShape {
  if (!definition || typeof definition !== 'object') return {};
  const record = definition as Record<string, unknown>;
  return {
    capabilities: Array.isArray(record.capabilities)
      ? record.capabilities.filter((c): c is string => typeof c === 'string')
      : undefined,
    gates: Array.isArray(record.gates)
      ? record.gates.filter((g): g is string => typeof g === 'string')
      : undefined,
    model: typeof record.model === 'string' ? record.model : undefined,
    systemPrompt:
      typeof record.systemPrompt === 'string' && record.systemPrompt.length > 0
        ? record.systemPrompt
        : undefined,
    skills: Array.isArray(record.skills)
      ? record.skills.filter((s): s is string => typeof s === 'string')
      : undefined,
    egressDeny: Array.isArray(record.egressDeny)
      ? record.egressDeny.filter((d): d is string => typeof d === 'string')
      : undefined,
    tokenBudget:
      typeof record.tokenBudget === 'number' &&
      Number.isInteger(record.tokenBudget) &&
      record.tokenBudget > 0
        ? record.tokenBudget
        : undefined,
  };
}

/** S10 E1: one Skill version a WorkerRun loads — written to `worker_run_skills` by `spawn.ts` in
 *  the transaction that creates the run (migrations/worker/0004). */
export interface LoadedSkillRef {
  readonly skillId: string;
  readonly version: number;
}

/** What `resolveSkillsInline` resolved: the mountable files, and which Skill versions they are. */
export interface ResolvedRunSkills {
  readonly skillsInline: readonly TaskSkillInlineMountInput[];
  readonly loadedSkills: readonly LoadedSkillRef[];
}

/**
 * Resolves a WorkerDefinition's declared `skills[]` (id-or-name refs) to **published** Skill rows
 * and renders each into pi's on-disk `SKILL.md` format (S2.14 deliverable 4) — the payload
 * `worker-supervisor`'s `/task/spawn` writes to the Task's workspace directory before the
 * container starts (`skillsInline`, `adapters/supervisor-client/index.ts`'s own doc comment has
 * the full "why inline content, not a host-path bind mount" rationale). A `skills[]` entry that
 * does not resolve to a published Skill is silently skipped — same "best effort, never blocks the
 * caller" convention `application/task/handle-mint.ts`'s `computeChildHandleScope` gate-narrowing
 * uses for a non-execute-class need the caller doesn't hold: a WorkerDefinition referencing a
 * Skill that was since deprecated (or never published) should not make every future
 * `invoke_worker`/requeue call fail.
 *
 * S10 E1: also returns the `id@version` of every Skill it mounted (`loadedSkills`), so the run
 * records exactly what it loaded — a published Skill version is immutable (I12), so the version
 * resolved here is the content the container gets.
 */
export async function resolveSkillsInline(
  client: PoolClient,
  workspaceId: string,
  skillRefs: readonly string[],
): Promise<ResolvedRunSkills> {
  if (skillRefs.length === 0) return { skillsInline: [], loadedSkills: [] };
  const skills = await resolvePublishedSkills(client, workspaceId, skillRefs);
  return {
    skillsInline: skills.map((skill) => ({
      name: skill.name,
      files: { 'SKILL.md': renderSkillMarkdownFile(skill) },
    })),
    loadedSkills: skills.map((skill) => ({ skillId: skill.id, version: skill.version })),
  };
}

/**
 * S11 GO2: mounts exactly the Skill versions `refs` names — a goal step's later attempt loads what
 * its first attempt loaded (`RunConfigSnapshot.skills`). Returns the refs that are not published
 * any more (deprecated, or gone) instead of mounting anything when there is one: a pinned
 * component that was withdrawn means the attempt does not start (plan §4.4).
 */
export async function resolvePinnedSkillsInline(
  client: PoolClient,
  workspaceId: string,
  refs: readonly LoadedSkillRef[],
): Promise<
  | { readonly kind: 'resolved'; readonly skills: ResolvedRunSkills }
  | { readonly kind: 'unavailable'; readonly refs: readonly LoadedSkillRef[] }
> {
  const rows = await readSkillVersions(
    client,
    workspaceId,
    refs.map((ref) => ({ skillId: ref.skillId, version: ref.version })),
  );
  const published = new Map(
    rows
      .filter((row) => row.status === 'published')
      .map((row) => [`${row.id}@${row.version}`, row] as const),
  );
  const unavailable = refs.filter((ref) => !published.has(`${ref.skillId}@${ref.version}`));
  if (unavailable.length > 0) return { kind: 'unavailable', refs: unavailable };
  const ordered = refs
    .map((ref) => published.get(`${ref.skillId}@${ref.version}`))
    .filter((row): row is NonNullable<typeof row> => row !== undefined);
  return {
    kind: 'resolved',
    skills: {
      skillsInline: ordered.map((skill) => ({
        name: skill.name,
        files: { 'SKILL.md': renderSkillMarkdownFile(skill) },
      })),
      loadedSkills: ordered.map((skill) => ({ skillId: skill.id, version: skill.version })),
    },
  };
}

/** S11 GO8b: one draft Skill version a step's trial mounts, as approved — its content bound by
 *  `draftDigest` (`skillDraftDigest`). */
export interface TrialDraftRef {
  readonly skillId: string;
  readonly version: number;
  readonly draftDigest: string;
}

/**
 * S11 GO8b: mounts exactly the draft Skill versions a step's trial was approved for — the first
 * attempt's, and every retry's (`RunConfigSnapshot.trial`). Each must still be that content
 * (`draftDigest`) and a draft, or published since (the same row, the same content); a version
 * discarded, rejected or proposed again with other content, or deprecated, is returned instead of
 * anything being mounted: the trial approved that content and no other. Mounted in `skillsInline`
 * only, never in `loadedSkills`: `worker_run_skills` keys published rows (worker/0004), and a
 * draft is deleted when discarded — the same rule a draft evaluation's arm follows.
 */
export async function resolveTrialDraftsInline(
  client: PoolClient,
  workspaceId: string,
  refs: readonly TrialDraftRef[],
): Promise<
  | { readonly kind: 'resolved'; readonly skillsInline: readonly TaskSkillInlineMountInput[] }
  | { readonly kind: 'unavailable'; readonly refs: readonly TrialDraftRef[] }
> {
  const rows = await readSkillVersions(
    client,
    workspaceId,
    refs.map((ref) => ({ skillId: ref.skillId, version: ref.version })),
  );
  const byRef = new Map(rows.map((row) => [`${row.id}@${row.version}`, row] as const));
  const unavailable = refs.filter((ref) => {
    const row = byRef.get(`${ref.skillId}@${ref.version}`);
    return (
      !row ||
      (row.status !== 'draft' && row.status !== 'published') ||
      skillDraftDigest(row) !== ref.draftDigest
    );
  });
  if (unavailable.length > 0) return { kind: 'unavailable', refs: unavailable };
  return {
    kind: 'resolved',
    skillsInline: refs.flatMap((ref) => {
      const row = byRef.get(`${ref.skillId}@${ref.version}`);
      return row ? [{ name: row.name, files: { 'SKILL.md': renderSkillMarkdownFile(row) } }] : [];
    }),
  };
}
