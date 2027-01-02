import {
  type DraftOrigin,
  IllegalTransition,
  type OutputSchema,
  PUBLISHABLE_TRANSITIONS,
  type ProcedureStep,
  type ProcedureStepReferenceReason,
  type PublishableStatus,
  transition,
  usesPlanTemplateFields,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import {
  type PublishActor,
  assertPublishAuthority,
  assertReviewedDraft,
  assertReviewedVersion,
} from '../../governance/capability/index.js';
import {
  type OperationRecord,
  getPublishedOperation,
  operationRecordDigestOrNull,
} from '../../governance/gatekeepers/index.js';
import { assertDraftCredentialsReviewed, quotedName } from '../../governance/redaction/index.js';
import { endActivity, startActivity } from '../../substrate/epistemic/index.js';
import { SqlGraphStore } from '../../substrate/graph/index.js';
import { projectProcedureObject } from '../../substrate/ontology/index.js';
import {
  WorkerDefinitionNotFoundError,
  WorkerDefinitionNotPublishedError,
  requirePublishedWorkerDefinition,
  workerDefinitionFamilyKind,
} from './definitions.js';
import { type DraftViewer, draftVisibilityBinds, draftVisibleTo } from './draft-visibility.js';
import { assertNoPendingDraft, familyVersionDigest, readFamilyHead } from './family-version.js';
import { assertFamilyPublishAuthority } from './publish-family.js';

/**
 * application/worker/procedures: the Procedure registry (design doc §5.1.4 Procedure, §5.4
 * I12/I16, §5.5 `draft -> published -> deprecated`; docs/development-tasks.md S2.14). Owns the
 * `procedures` table (`migrations/worker/0002_skills_procedures.sql`) — same structure and
 * conventions as this module's own `definitions.ts`/`skills.ts` (propose permissive, publish is
 * the gate, publish/deprecate resolve the *latest* version under a bare `{procedureId}`, no
 * separate `version` param — `publish_procedure`/`deprecate_procedure`'s own registered
 * `paramsSchema`, packages/shared/src/capabilities.ts).
 *
 * **Publish-time step validation is this file's one piece of real business logic** (design doc
 * §5.1.4 "有序步骤引用 Operation / WorkerDefinition"; docs/development-tasks.md S2.14 acceptance:
 * "Procedure 的步骤引用不存在的 Operation 时发布被拒"): every `operation`/`worker` step must resolve
 * to a currently-**published** Operation (`getPublishedOperation`, governance/gatekeepers — I17:
 * draft/unknown is indistinguishable from "not classified yet") or WorkerDefinition
 * (`requirePublishedWorkerDefinition`, this module's own `definitions.ts`) of `kind='worker'` — the
 * only kind any step path runs (`invoke_worker`, a goal plan's steps; legacy 486: an entry
 * definition used to be accepted here and fail only when the step ran); a step that does not
 * resolve rejects the whole publish with `ProcedureStepReferenceError` (a stable, one-shape error
 * naming the offending step index and reference) — never a partial publish. A `worker` step naming
 * a family that is not worker-kind is refused already when proposed: a family's kind never
 * changes, so such a step could never resolve. `approval`/`verify`
 * steps carry no external reference and are never checked against the graph; they are procedural
 * markers a future Workflow runner (P5) must honor, not something this task executes.
 *
 * S11 GO5d-2: a published Procedure is also a template a goal's plan is made from (`propose_goal`'s
 * `fromProcedure`, `application/goal/from-procedure.ts`), taking `parameters` (worker/0005). One
 * that says anything of that plan (`usesPlanTemplateFields`) is published only when the plan it
 * makes passes — the check the `publish_procedure` handler passes in ({@link PublishProcedureOptions};
 * it lives with the plan, which reads this module, so it is handed in rather than imported).
 *
 * GO19b-3 (I-G13): publishing also records which definition each `operation` step calls
 * ({@link PinnedOperation}, `pinned_operations`, worker/0018) — the Operation row its reference
 * resolved to. What is published is a call of that definition: a goal made from this version calls it
 * or is refused, until a new version is published.
 */

const graphStore = new SqlGraphStore();

// -------------------------------------------------------------------------------------------
// Row shape
// -------------------------------------------------------------------------------------------

interface ProcedureDbRow {
  workspace_id: string;
  id: string;
  version: number;
  status: PublishableStatus;
  name: string;
  description: string;
  steps: readonly ProcedureStep[];
  parameters: OutputSchema | null;
  pinned_operations: readonly PinnedOperation[] | null;
  proposed_by: string;
  origin: DraftOrigin | null;
  published_by: string | null;
  created_at: Date;
  published_at: Date | null;
}

/** GO19b-3: the Operation an `operation` step called when its Procedure was published. */
export interface PinnedOperation {
  /** The step, counted from 0 as in `steps`. */
  readonly stepIndex: number;
  /** The Operation's version then: what a person is told. */
  readonly version: number;
  /** Its class then. One that only looks is no step of a goal. */
  readonly mode: OperationRecord['operation']['mode'];
  /** Its definition's digest: what a goal's plan step, and the request it raises, are held to. */
  readonly digest: string;
}

export interface ProcedureRow {
  readonly workspaceId: string;
  readonly id: string;
  readonly version: number;
  readonly status: PublishableStatus;
  readonly name: string;
  readonly description: string;
  readonly steps: readonly ProcedureStep[];
  /** S11 GO5d-2: the parameters schema of a goal made from it; `null` = it takes none. */
  readonly parameters: OutputSchema | null;
  /** GO19b-3: what its `operation` steps call, recorded when it was published — `null` for a draft, one
   *  without such a step, and one published before it was recorded (worker/0018). Not part of the
   *  content nor of {@link procedureDraftDigest}: the reviewer's digest is the draft's. */
  readonly pinnedOperations: readonly PinnedOperation[] | null;
  readonly proposedBy: string;
  /** S11 AA3a (legacy 293): who wrote this version — `null` for one written before it was
   *  recorded (worker/0013). */
  readonly origin: DraftOrigin | null;
  readonly publishedBy: string | null;
  readonly createdAt: Date;
  readonly publishedAt: Date | null;
}

/** Review #493 on #764 (F1): the digest a reviewer hands back to `publish_procedure`
 *  (`familyVersionDigest`) — everything the version says, and who proposed it. S11 AA3a: and who
 *  wrote it (`origin`), when recorded, as `skillDraftDigest`. */
export function procedureDraftDigest(
  row: Pick<
    ProcedureRow,
    'id' | 'version' | 'name' | 'description' | 'steps' | 'parameters' | 'proposedBy' | 'origin'
  >,
): string {
  return familyVersionDigest('procedure', {
    id: row.id,
    version: row.version,
    name: row.name,
    description: row.description,
    steps: row.steps,
    parameters: row.parameters,
    proposedBy: row.proposedBy,
    ...(row.origin !== null ? { origin: row.origin } : {}),
  });
}

function mapRow(row: ProcedureDbRow): ProcedureRow {
  return {
    workspaceId: row.workspace_id,
    id: row.id,
    version: row.version,
    status: row.status,
    name: row.name,
    description: row.description,
    steps: row.steps ?? [],
    parameters: row.parameters ?? null,
    pinnedOperations: row.pinned_operations ?? null,
    proposedBy: row.proposed_by,
    origin: row.origin ?? null,
    publishedBy: row.published_by,
    createdAt: row.created_at,
    publishedAt: row.published_at,
  };
}

const SELECT_COLUMNS = `workspace_id, id, version, status, name, description, steps, parameters,
  pinned_operations, proposed_by, origin, published_by, created_at, published_at`;

// -------------------------------------------------------------------------------------------
// Errors
// -------------------------------------------------------------------------------------------

export class ProcedureNotFoundError extends Error {
  constructor(workspaceId: string, procedureId: string) {
    super(`Procedure not found: workspace ${workspaceId}, id ${procedureId}`);
    this.name = 'ProcedureNotFoundError';
  }
}

/** What a step that does not resolve names (legacy 502): its Operation (`gatekeeperId` +
 *  `operationName`) or its WorkerDefinition version (`definitionId` + `version`, and
 *  `definitionKind` when that definition is of another kind). */
export type ProcedureStepTarget = OperationStepTarget | WorkerStepTarget;
interface OperationStepTarget {
  readonly gatekeeperId: string;
  readonly operationName: string;
}
interface WorkerStepTarget {
  readonly definitionId: string;
  readonly version: number;
  readonly definitionKind?: string;
}

/** Thrown by `publishProcedure` when `steps` is empty, or any `operation`/`worker` step fails to
 *  resolve to a currently-published Operation/worker-kind WorkerDefinition (and by
 *  `proposeProcedure` for a `worker` step naming a family of another kind, legacy 486) — this task's own acceptance bar
 *  ("Procedure 的步骤引用不存在的 Operation 时发布被拒"), and a stable error shape a caller (or a
 *  test) can match on regardless of which step failed or why. Legacy 502: why (`reason`) and
 *  what the step names are fields too, so the 400 carries them as `details` and no client has to
 *  read them out of the message. */
export class ProcedureStepReferenceError extends Error {
  readonly stepIndex: number;
  readonly reason: ProcedureStepReferenceReason;
  /** `invalid_step_reference`'s `details` (`PROCEDURE_STEP_REFERENCE_REASON_VALUES`): the step,
   *  counted from 0 (`null` when the refusal is about the Procedure as a whole), why, and what it
   *  names. */
  readonly details: {
    readonly stepIndex: number | null;
    readonly reason: ProcedureStepReferenceReason;
  } & Partial<OperationStepTarget & WorkerStepTarget>;

  constructor(
    stepIndex: number,
    reason: ProcedureStepReferenceReason,
    because: string,
    target?: ProcedureStepTarget,
  ) {
    super(`Procedure step ${stepIndex} does not resolve: ${because}`);
    this.name = 'ProcedureStepReferenceError';
    this.stepIndex = stepIndex;
    this.reason = reason;
    this.details = { stepIndex: stepIndex >= 0 ? stepIndex : null, reason, ...target };
  }
}

// -------------------------------------------------------------------------------------------
// propose
// -------------------------------------------------------------------------------------------

export interface ProposeProcedureInput {
  /** Omit to start a new Procedure family; given (`propose_procedure{procedureId}`, S11 W1a E2-0),
   *  proposes the next version of that existing family under the rules of `family-version.ts`. A
   *  Procedure is addressed by id (`find_procedures`, `propose_goal`'s `fromProcedure`), so unlike a
   *  Skill a new version may change its name. */
  readonly procedureId?: string;
  readonly name: string;
  readonly description: string;
  readonly steps: readonly ProcedureStep[];
  /** S11 GO5d-2: absent — it takes no parameters. */
  readonly parameters?: OutputSchema;
  /** S11 AA3a (legacy 293): who writes this version, from the call channel (a Handle → `agent`;
   *  the human channel, or a person's own action such as installing a pack → `human`). Never what
   *  the caller sends. */
  readonly origin: DraftOrigin;
}

/** The Procedure family's own advisory lock (transaction-scoped): what proposing its next version
 *  (`nextVersion`) and rejecting its pending draft (`draft-lifecycle.ts`'s `rejectDraft`) take
 *  first, as `lockWorkerRegistry` is for Skills. */
export async function lockProcedureFamily(
  client: PoolClient,
  workspaceId: string,
  procedureId: string,
): Promise<void> {
  await client.query('select pg_advisory_xact_lock(hashtext($1::text))', [
    `procedure_family:${workspaceId}:${procedureId}`,
  ]);
}

/** The version a proposal gets: 1 for a new family; for an existing one, the next after its latest,
 *  which must exist and not be a draft (`family-version.ts`). Two locks, then the latest version is
 *  read again. The family's own advisory lock serializes proposals of it (review #493 on #764,
 *  P3-2): when the row a proposal waits on is a draft being discarded, the row lock alone only
 *  holds because Postgres then locks the next row (`LockRows` runs under `Limit`) — executor
 *  behaviour, where this lock states the rule, as `lockWorkerRegistry` does for Skills. The latest
 *  row `for update` is the lock `publishProcedure` / `deprecateProcedure` take. A second proposal
 *  waiting on either sees the first one's draft. */
async function nextVersion(
  client: PoolClient,
  workspaceId: string,
  procedureId: string | undefined,
): Promise<number> {
  if (!procedureId) return 1;
  await lockProcedureFamily(client, workspaceId, procedureId);
  await client.query(
    `select version from procedures
     where workspace_id = $1 and id = $2
     order by version desc
     limit 1
     for update`,
    [workspaceId, procedureId],
  );
  const head = await readFamilyHead(client, 'procedures', workspaceId, procedureId);
  if (!head) throw new ProcedureNotFoundError(workspaceId, procedureId);
  assertNoPendingDraft('procedure', procedureId, head);
  return head.version + 1;
}

/** Creates a new `draft` Procedure version, owned by `proposerPrincipalId` (I16). No step
 *  resolution happens here — see `publishProcedure` — except that a `worker` step naming a
 *  WorkerDefinition family of another kind than `worker` (an entry definition) is refused (legacy
 *  486): a family's kind never changes, so that step could never run. A family the proposer cannot
 *  see yet (nothing published, and no draft of their own) is left to publish, whoever drafted it. */
export async function proposeProcedure(
  client: PoolClient,
  workspaceId: string,
  proposerPrincipalId: string,
  input: ProposeProcedureInput,
): Promise<ProcedureRow> {
  for (const [stepIndex, step] of input.steps.entries()) {
    if (step.kind !== 'worker') continue;
    const kind = await workerDefinitionFamilyKind(
      client,
      workspaceId,
      step.definitionId,
      proposerPrincipalId,
    );
    if (kind !== null && kind !== 'worker') {
      throw notWorkerKind(stepIndex, step, kind);
    }
  }
  const version = await nextVersion(client, workspaceId, input.procedureId);
  const result = await client.query<ProcedureDbRow>(
    `insert into procedures
       (workspace_id, id, version, status, name, description, steps, parameters, proposed_by,
        origin)
     values
       ($1, coalesce($2::uuid, gen_random_uuid()), $3, 'draft', $4, $5, $6::jsonb, $7::jsonb, $8,
        $9)
     returning ${SELECT_COLUMNS}`,
    [
      workspaceId,
      input.procedureId ?? null,
      version,
      input.name,
      input.description,
      JSON.stringify(input.steps),
      input.parameters === undefined ? null : JSON.stringify(input.parameters),
      proposerPrincipalId,
      input.origin,
    ],
  );
  const row = result.rows[0];
  if (!row) throw new Error('proposeProcedure: INSERT ... RETURNING produced no row');
  return mapRow(row);
}

// -------------------------------------------------------------------------------------------
// publish / deprecate
// -------------------------------------------------------------------------------------------

async function getLatestForUpdate(
  client: PoolClient,
  workspaceId: string,
  procedureId: string,
): Promise<ProcedureRow> {
  const result = await client.query<ProcedureDbRow>(
    `select ${SELECT_COLUMNS} from procedures
     where workspace_id = $1 and id = $2
     order by version desc
     limit 1
     for update`,
    [workspaceId, procedureId],
  );
  const row = result.rows[0];
  if (!row) throw new ProcedureNotFoundError(workspaceId, procedureId);
  return mapRow(row);
}

/** D-24 (`governance/capability/publish-authority.ts`): the locked row's proposer or the owner.
 *  A draft the caller cannot see (`draftVisibleTo`) is not found — the same answer
 *  `list_procedures` gives; a row the caller can see (a builder reviewing someone else's draft, or
 *  any published / deprecated version) is a 403 `not_proposer`. */
function requireProcedureAuthority(
  action: 'publish_procedure' | 'deprecate_procedure',
  actor: PublishActor | undefined,
  row: ProcedureRow,
): void {
  assertPublishAuthority(
    action,
    actor,
    row,
    `Procedure ${row.id}@${row.version}`,
    actor && !draftVisibleTo(actor, row)
      ? () => new ProcedureNotFoundError(row.workspaceId, row.id)
      : undefined,
  );
}

interface ResolvedStepTarget {
  readonly stepIndex: number;
  readonly targetObjectId: string;
  /** GO19b-3: the Operation an `operation` step resolved to. */
  readonly operation?: OperationRecord;
}

/** What publishing records of each `operation` step ({@link PinnedOperation}), or `null` when there
 *  is none. A definition too broken to read has no digest and gets no pin: the Procedure is still
 *  followed by hand, and makes no goal — of another reason than one published before this was
 *  recorded, so a list without it, not `null`. */
function pinsOf(targets: readonly ResolvedStepTarget[]): readonly PinnedOperation[] | null {
  const pins: PinnedOperation[] = [];
  let calls = false;
  for (const { stepIndex, operation } of targets) {
    if (!operation) continue;
    calls = true;
    const digest = operationRecordDigestOrNull(operation);
    if (digest === null) continue;
    pins.push({ stepIndex, version: operation.version, mode: operation.operation.mode, digest });
  }
  return calls ? pins : null;
}

/** Why a `worker` step naming a WorkerDefinition of `kind` cannot run (legacy 486). */
function notWorkerKind(
  stepIndex: number,
  step: { readonly definitionId: string; readonly version: number },
  kind: string,
): ProcedureStepReferenceError {
  return new ProcedureStepReferenceError(
    stepIndex,
    'not_worker_kind',
    `WorkerDefinition ${step.definitionId}@${step.version} is ${kind}-kind: a step runs only a worker-kind WorkerDefinition`,
    { definitionId: step.definitionId, version: step.version, definitionKind: kind },
  );
}

/** Resolves every `operation`/`worker` step to its graph Object id, throwing
 *  `ProcedureStepReferenceError` on the first step that does not resolve to a currently-published
 *  Operation/worker-kind WorkerDefinition (I17: draft/unknown Operation is unclassified, never
 *  usable; legacy 486: no step path runs another kind).
 *  `approval`/`verify` steps produce no target (filtered out of the returned list — see this
 *  module's doc comment). `publisher` (legacy 492): a WorkerDefinition draft that is not theirs
 *  reads as not found. */
async function resolveStepTargets(
  client: PoolClient,
  workspaceId: string,
  steps: readonly ProcedureStep[],
  publisher: string | undefined,
): Promise<readonly ResolvedStepTarget[]> {
  const targets: ResolvedStepTarget[] = [];
  for (const [stepIndex, step] of steps.entries()) {
    if (step.kind === 'operation') {
      const operation = await getPublishedOperation(
        client,
        workspaceId,
        step.gatekeeperId,
        step.operationName,
      );
      if (!operation) {
        throw new ProcedureStepReferenceError(
          stepIndex,
          'operation_not_published',
          `Operation ${quotedName(step.operationName)} on Gatekeeper ${step.gatekeeperId} is not published (or does not exist)`,
          { gatekeeperId: step.gatekeeperId, operationName: step.operationName },
        );
      }
      // `getPublishedOperation` already resolved this Object and carries its own id (S3.12:
      // Operation's identity gained a `version` dimension, so a plain `{gatekeeperId, name}`
      // `getObjectByIdentity` lookup — this used to re-fetch the same row that way — no longer
      // resolves anything; `operation.id` is that same row, no second query needed).
      targets.push({ stepIndex, targetObjectId: operation.id, operation });
      continue;
    }

    if (step.kind === 'worker') {
      let definition: Awaited<ReturnType<typeof requirePublishedWorkerDefinition>>;
      try {
        definition = await requirePublishedWorkerDefinition(
          client,
          workspaceId,
          { definitionId: step.definitionId, version: step.version },
          publisher,
        );
      } catch (err) {
        // Legacy 502: only "no such published version" is the step's fault — anything else (a
        // failed query) is not a 400 about the step.
        if (
          !(err instanceof WorkerDefinitionNotFoundError) &&
          !(err instanceof WorkerDefinitionNotPublishedError)
        ) {
          throw err;
        }
        throw new ProcedureStepReferenceError(
          stepIndex,
          'worker_not_published',
          `WorkerDefinition ${step.definitionId}@${step.version} is not published: ${err.message}`,
          { definitionId: step.definitionId, version: step.version },
        );
      }
      if (definition.kind !== 'worker') {
        throw notWorkerKind(stepIndex, step, definition.kind);
      }
      const workerDefObject = await graphStore.getObjectByIdentity(
        client,
        workspaceId,
        'WorkerDefinition',
        { definitionId: step.definitionId, version: step.version },
      );
      if (!workerDefObject) {
        throw new ProcedureStepReferenceError(
          stepIndex,
          'no_graph_projection',
          `WorkerDefinition ${step.definitionId}@${step.version} has no graph projection`,
          { definitionId: step.definitionId, version: step.version },
        );
      }
      targets.push({ stepIndex, targetObjectId: workerDefObject.id });
    }

    // 'approval' | 'verify' — no external reference to resolve (this module's doc comment).
  }
  return targets;
}

/** What a Procedure makes take effect when published — the content `publish_procedure`'s
 *  suspected-credential count reads (governance/redaction/credential-review.ts). Steps can carry
 *  call arguments, so a value under a secret-named field counts too. */
export function procedureReviewContent(row: ProcedureRow): unknown {
  return {
    name: row.name,
    description: row.description,
    steps: row.steps,
    ...(row.parameters !== null ? { parameters: row.parameters } : {}),
  };
}

/** S11 GO5d-2: thrown by `publishProcedure` when the Procedure says how a goal's plan is made from
 *  it and that plan does not pass (400 `invalid_params` with `details.problems`, like a plan). */
export class ProcedureTemplateError extends Error {
  readonly problems: readonly string[];

  constructor(subject: string, problems: readonly string[]) {
    super(`${subject} cannot make a goal's plan: ${problems.join('; ')}`);
    this.name = 'ProcedureTemplateError';
    this.problems = problems;
  }
}

export interface PublishProcedureOptions {
  /** S11 GO5d-2: what stops the Procedure as a goal-plan template — asked only of one that says
   *  anything of that plan (`usesPlanTemplateFields`); `application/goal`'s
   *  `procedureTemplateProblems`. */
  readonly templateProblems?: (row: ProcedureRow) => readonly string[];
}

/** Publishes the latest draft version of `procedureId` (human channel only): validates the
 *  transition, requires at least one step, resolves every `operation`/`worker` step against the
 *  graph (`resolveStepTargets` — throws `ProcedureStepReferenceError` on the first bad reference),
 *  sets `published_by`/`published_at` and the definitions its `operation` steps call
 *  (`pinned_operations`), and projects the Procedure plus its `steps` Links into the
 *  graph (`substrate/ontology`'s `projectProcedureObject`, `SqlGraphStore.assertFact` for each
 *  resolved step) so `find_procedures` has something to traverse.
 *
 *  `actor` (D-24): the `publish_procedure` caller — `actor.principalId` is
 *  `publisherPrincipalId` — checked against the locked row (`requireProcedureAuthority`) and the
 *  family's live version it would supersede (`assertFamilyPublishAuthority`); omitted by internal
 *  callers. */
export async function publishProcedure(
  client: PoolClient,
  workspaceId: string,
  publisherPrincipalId: string,
  procedureId: string,
  actor?: PublishActor,
  options: PublishProcedureOptions = {},
): Promise<ProcedureRow> {
  const row = await getLatestForUpdate(client, workspaceId, procedureId);
  requireProcedureAuthority('publish_procedure', actor, row);
  // Legacy 300: publish what the person reviewed — a newer version under this id since refuses.
  assertReviewedVersion(
    'publish_procedure',
    `Procedure ${row.id}`,
    actor?.reviewedVersion,
    row.version,
  );
  // Review #493 on #764 (F1): and the content of that version — see `publishSkill`.
  assertReviewedDraft(
    'publish_procedure',
    `Procedure ${row.id}@${row.version}`,
    actor?.reviewedDraftDigest,
    procedureDraftDigest(row),
  );
  transition(PUBLISHABLE_TRANSITIONS, row.status, 'publish');
  await assertFamilyPublishAuthority(client, workspaceId, {
    table: 'procedures',
    action: 'publish_procedure',
    familyId: row.id,
    subject: `Procedure ${row.id}@${row.version}`,
    actor,
  });

  if (row.steps.length === 0) {
    throw new ProcedureStepReferenceError(
      -1,
      'no_steps',
      'a Procedure must have at least one step to publish',
    );
  }
  assertDraftCredentialsReviewed(
    'procedure',
    `${row.id}@${row.version}`,
    procedureReviewContent(row),
    actor,
    { secretFields: true },
  );
  const targets = await resolveStepTargets(client, workspaceId, row.steps, actor?.principalId);
  const pinnedOperations = pinsOf(targets);
  if (options.templateProblems && usesPlanTemplateFields(row)) {
    const problems = options.templateProblems({ ...row, pinnedOperations });
    if (problems.length > 0) {
      throw new ProcedureTemplateError(`Procedure ${row.id}@${row.version}`, problems);
    }
  }

  const result = await client.query<ProcedureDbRow>(
    `update procedures
     set status = 'published', published_by = $4, published_at = now(),
         pinned_operations = $5::jsonb
     where workspace_id = $1 and id = $2 and version = $3
     returning ${SELECT_COLUMNS}`,
    [
      workspaceId,
      row.id,
      row.version,
      publisherPrincipalId,
      pinnedOperations === null ? null : JSON.stringify(pinnedOperations),
    ],
  );
  const updated = result.rows[0];
  if (!updated) throw new Error('publishProcedure: UPDATE ... RETURNING produced no row');

  const procedureObject = await projectProcedureObject(client, workspaceId, {
    procedureId: row.id,
    version: row.version,
    name: row.name,
    description: row.description,
  });

  for (const target of targets) {
    const activity = await startActivity(client, workspaceId, {
      kind: 'procedure_publish',
      principalId: publisherPrincipalId,
      metadata: { procedureId: row.id, stepIndex: target.stepIndex },
    });
    await graphStore.assertFact(
      client,
      workspaceId,
      { id: publisherPrincipalId, kind: 'human' },
      {
        linkType: 'steps',
        sourceObjectId: procedureObject.id,
        targetObjectId: target.targetObjectId,
        activityId: activity.id,
        properties: { stepIndex: target.stepIndex },
      },
    );
    await endActivity(client, workspaceId, activity.id, 'completed');
  }

  return mapRow(updated);
}

/** Deprecates the latest version of `procedureId` (human channel only). `IllegalTransition`
 *  unless it is currently `published`. */
export async function deprecateProcedure(
  client: PoolClient,
  workspaceId: string,
  procedureId: string,
  actor?: PublishActor,
): Promise<ProcedureRow> {
  const row = await getLatestForUpdate(client, workspaceId, procedureId);
  requireProcedureAuthority('deprecate_procedure', actor, row);
  transition(PUBLISHABLE_TRANSITIONS, row.status, 'deprecate');

  const result = await client.query<ProcedureDbRow>(
    `update procedures
     set status = 'deprecated'
     where workspace_id = $1 and id = $2 and version = $3
     returning ${SELECT_COLUMNS}`,
    [workspaceId, row.id, row.version],
  );
  const updated = result.rows[0];
  if (!updated) throw new Error('deprecateProcedure: UPDATE ... RETURNING produced no row');
  return mapRow(updated);
}

// -------------------------------------------------------------------------------------------
// reads
// -------------------------------------------------------------------------------------------

/** Reads one Procedure version regardless of status, or `null` if it doesn't exist — the raw,
 *  privacy-unfiltered read `application/task/service.ts`'s `findProcedures` uses to read back a
 *  published candidate's `steps` (the graph Object projection deliberately excludes `steps`, see
 *  `substrate/ontology/meta-objects.ts`'s `projectProcedureObject` doc comment) for its own
 *  Grant-intersection check. */
export async function getProcedure(
  client: PoolClient,
  workspaceId: string,
  ref: { readonly procedureId: string; readonly version: number },
): Promise<ProcedureRow | null> {
  const result = await client.query<ProcedureDbRow>(
    `select ${SELECT_COLUMNS} from procedures where workspace_id = $1 and id = $2 and version = $3`,
    [workspaceId, ref.procedureId, ref.version],
  );
  const row = result.rows[0];
  return row ? mapRow(row) : null;
}

/** S11 GO5d-2: a published version of `procedureId` — `version`, or its latest published one —
 *  or `null` when there is none (unknown, only drafts, or deprecated): what a goal's plan is made
 *  from (`application/goal/from-procedure.ts`). Published content never changes (worker/0002's
 *  trigger), so no lock is needed. */
export async function getPublishedProcedure(
  client: PoolClient,
  workspaceId: string,
  ref: { readonly procedureId: string; readonly version?: number },
): Promise<ProcedureRow | null> {
  const result = await client.query<ProcedureDbRow>(
    `select ${SELECT_COLUMNS} from procedures
      where workspace_id = $1 and id = $2 and status = 'published'
        and ($3::int is null or version = $3)
      order by version desc
      limit 1`,
    [workspaceId, ref.procedureId, ref.version ?? null],
  );
  const row = result.rows[0];
  return row ? mapRow(row) : null;
}

// -------------------------------------------------------------------------------------------
// S8 W1-C (leftover 48 pagination list): same shape/reasoning as `skills.ts`'s own `listSkills`
// keyset page — see that function's own doc comment.
// -------------------------------------------------------------------------------------------
export const DEFAULT_LIST_PROCEDURES_LIMIT = 100;
export const MAX_LIST_PROCEDURES_LIMIT = 500;

const PROCEDURE_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function encodeListProceduresCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.toISOString()}|${id}`, 'utf8').toString('base64url');
}

function decodeListProceduresCursor(
  cursor: string | undefined,
): { readonly createdAt: string; readonly id: string } | null {
  if (!cursor) return null;
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const sepIndex = decoded.lastIndexOf('|');
    if (sepIndex < 0) return null;
    const createdAt = decoded.slice(0, sepIndex);
    const id = decoded.slice(sepIndex + 1);
    if (!createdAt || Number.isNaN(Date.parse(createdAt)) || !PROCEDURE_UUID_PATTERN.test(id)) {
      return null;
    }
    return { createdAt, id };
  } catch {
    return null;
  }
}

export interface ListProceduresFilter {
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ProceduresPage {
  readonly items: readonly ProcedureRow[];
  readonly nextCursor?: string;
  readonly truncated?: true;
}

/** As `skills.ts`'s `latestPublishedSkills` (UX acceptance of #764, P2-1): each of
 *  `procedureIds`' latest published version — the one a goal made from it uses
 *  (`getPublishedProcedure` without a version) — keyed by id; `list_procedures` attaches it to a
 *  draft row as `inUse`. */
export async function latestPublishedProcedures(
  client: PoolClient,
  workspaceId: string,
  procedureIds: readonly string[],
): Promise<ReadonlyMap<string, ProcedureRow>> {
  if (procedureIds.length === 0) return new Map();
  const result = await client.query<ProcedureDbRow>(
    `select distinct on (id) ${SELECT_COLUMNS} from procedures
     where workspace_id = $1 and id = any($2::uuid[]) and status = 'published'
     order by id, version desc`,
    [workspaceId, procedureIds],
  );
  return new Map(result.rows.map((row) => [row.id, mapRow(row)]));
}

/** `list_procedures` — same "published, or a draft the viewer may see" predicate as `skills.ts`'s
 *  `listSkills` (I16 read-privacy with D-26's reviewer rule, `draftVisibleTo`; see that function's
 *  own doc comment), and the same keyset-page shape. */
export async function listProcedures(
  client: PoolClient,
  workspaceId: string,
  viewer: DraftViewer,
  filter: ListProceduresFilter = {},
): Promise<ProceduresPage> {
  const requestedLimit = filter.limit ?? DEFAULT_LIST_PROCEDURES_LIMIT;
  const limit = Math.min(Math.max(requestedLimit, 1), MAX_LIST_PROCEDURES_LIMIT);
  const cursor = decodeListProceduresCursor(filter.cursor);
  const visibility = draftVisibilityBinds(viewer);

  const result = await client.query<ProcedureDbRow>(
    `with latest as (
       select distinct on (id) ${SELECT_COLUMNS} from procedures
       where workspace_id = $1
         and (
           status = 'published'
           or (status = 'draft' and ($6::boolean or proposed_by = $2))
         )
       order by id, version desc
     )
     select * from latest
     where (
       $3::timestamptz is null
       or (date_trunc('milliseconds', created_at), id) < ($3::timestamptz, $4::uuid)
     )
     order by date_trunc('milliseconds', created_at) desc, id desc
     limit $5`,
    [
      workspaceId,
      visibility.principalId,
      cursor?.createdAt ?? null,
      cursor?.id ?? null,
      limit + 1,
      visibility.seesEveryDraft,
    ],
  );

  const rows = result.rows.slice(0, limit).map(mapRow);
  const last = rows[rows.length - 1];
  const nextCursor =
    result.rows.length > limit && last
      ? encodeListProceduresCursor(last.createdAt, last.id)
      : undefined;
  const truncated = requestedLimit > MAX_LIST_PROCEDURES_LIMIT ? (true as const) : undefined;
  return {
    items: rows,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    ...(truncated !== undefined ? { truncated } : {}),
  };
}

export { IllegalTransition };
