import {
  type DraftOrigin,
  IllegalTransition,
  PUBLISHABLE_TRANSITIONS,
  type PublishableStatus,
  type WorkerDefinitionDerivationWire,
  type WorkerDefinitionKind,
  transition,
  workerDefinitionContentSchemaFor,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import {
  ENTRY_CEILING_CAPABILITIES,
  type PublishActor,
  assertPublishAuthority,
} from '../../governance/capability/index.js';
import { assertDraftCredentialsReviewed } from '../../governance/redaction/index.js';
import { projectWorkerDefinitionObject } from '../../substrate/ontology/index.js';
import {
  type WorkerDefinitionReferenceSources,
  assertWorkerDefinitionReferencesResolve,
} from './definition-references.js';
import { DERIVED_FROM_SQL } from './derivations.js';
import { FamilyDraftPendingError, ReplacedDraftNotPendingError } from './family-version.js';
import { assertFamilyPublishAuthority } from './publish-family.js';
import { lockWorkerRegistry } from './registry-lock.js';

/**
 * application/worker/definitions: the WorkerDefinition registry (design doc §5.1.4
 * WorkerDefinition row, §5.5 `draft -> published -> deprecated`, I12, I16;
 * docs/development-tasks.md S2.6). Owns `worker_definitions`
 * (migrations/worker/0001_worker_definitions.sql) and exposes only this service interface — it
 * must not be reached into from another module's internal files, and other modules must not
 * query its table directly; cross-module coordination happens through domain events (see
 * packages/shared).
 *
 * Every function here takes an already-open `PoolClient`, matching every other application-layer
 * service in this codebase (`application/gateway/handlers.ts`'s handlers, `application/chat`'s
 * service functions): the surrounding `withWorkspace()` transaction and the post-call
 * `writeAudit` (I11) are `application/gateway/dispatch.ts`'s generic responsibility for *every*
 * capability call, not something this module re-implements.
 *
 * I16 ("平台元本体对象只能经 human 通道发布；Handle 通道只能写对提议者私有的草稿") is largely
 * structural rather than something this module re-checks by hand:
 *   - `publish`/`deprecate` are `channel:'human'`-only capabilities (packages/shared/src/
 *     capabilities.ts) — a Handle-channel caller is rejected by `authorizeCapabilityCall` before
 *     ever reaching `publishWorkerDefinition`/`deprecateWorkerDefinition` below.
 *   - `propose` always **inserts a new row** it owns (`proposed_by` is always the calling
 *     principal — see `application/gateway/handlers.ts`'s `currentPrincipalId`), so there is no
 *     "modify another principal's draft" path through this capability at all; ownership is
 *     correct by construction, not by an extra runtime check.
 * The one I16 surface this module does *not* cover — a Handle-channel `assert_fact`/object write
 * naming a meta-ontology ObjectType — is `application/gateway/meta-ontology-guard.ts`'s job (the
 * graph write path, not the relational registry).
 */

// -------------------------------------------------------------------------------------------
// Row shape
// -------------------------------------------------------------------------------------------

interface WorkerDefinitionDbRow {
  workspace_id: string;
  id: string;
  version: number;
  kind: WorkerDefinitionKind;
  status: PublishableStatus;
  definition: Record<string, unknown>;
  proposed_by: string;
  origin: DraftOrigin | null;
  published_by: string | null;
  created_at: Date;
  published_at: Date | null;
  /** S11 GO16b: the family's `worker_definition_derivations` row, as `derivations.ts` builds it
   *  (`null` for a family not derived from a combination). */
  derived_from: WorkerDefinitionDerivationWire | null;
}

export interface WorkerDefinitionRow {
  readonly workspaceId: string;
  readonly id: string;
  readonly version: number;
  readonly kind: WorkerDefinitionKind;
  readonly status: PublishableStatus;
  readonly definition: Record<string, unknown>;
  readonly proposedBy: string;
  /** S11 AA3a (legacy 293): who wrote this version — `null` for one written before it was
   *  recorded (worker/0013). */
  readonly origin: DraftOrigin | null;
  readonly publishedBy: string | null;
  readonly createdAt: Date;
  readonly publishedAt: Date | null;
  /** S11 GO16b: the combination a person derived this family from (worker/0014) — the same on
   *  every version of the family; `null` for a family written any other way. */
  readonly derivedFrom: WorkerDefinitionDerivationWire | null;
}

function mapRow(row: WorkerDefinitionDbRow): WorkerDefinitionRow {
  return {
    workspaceId: row.workspace_id,
    id: row.id,
    version: row.version,
    kind: row.kind,
    status: row.status,
    definition: row.definition,
    proposedBy: row.proposed_by,
    origin: row.origin ?? null,
    publishedBy: row.published_by,
    createdAt: row.created_at,
    publishedAt: row.published_at,
    derivedFrom: row.derived_from ?? null,
  };
}

// S11 GO16b: every read names the family's derivation (`derivations.ts` `DERIVED_FROM_SQL`); a
// query here reads `worker_definitions` unaliased, so the correlated subquery can name it.
const SELECT_COLUMNS = `workspace_id, id, version, kind, status, definition, proposed_by, origin,
  published_by, created_at, published_at, ${DERIVED_FROM_SQL} as derived_from`;

// -------------------------------------------------------------------------------------------
// Errors
// -------------------------------------------------------------------------------------------

export class WorkerDefinitionNotFoundError extends Error {
  /** Without `version`: no version of the family `id` is there for the caller (legacy 492). */
  constructor(workspaceId: string, id: string, version?: number) {
    super(
      version === undefined
        ? `WorkerDefinition not found: workspace ${workspaceId}, id ${id}`
        : `WorkerDefinition not found: workspace ${workspaceId}, id ${id}, version ${version}`,
    );
    this.name = 'WorkerDefinitionNotFoundError';
  }
}

/** Thrown by `requirePublishedWorkerDefinition` — see that function's own doc comment
 *  (docs/development-tasks.md S2.6 acceptance: "引用 draft 被拒"). */
export class WorkerDefinitionNotPublishedError extends Error {
  constructor(workspaceId: string, id: string, version: number, actualStatus: PublishableStatus) {
    super(
      `WorkerDefinition workspace ${workspaceId}, id ${id}, version ${version} is not published ` +
        `(status: ${actualStatus}) — only a published version may be referenced`,
    );
    this.name = 'WorkerDefinitionNotPublishedError';
  }
}

/** Thrown when a `definition` fails its kind-specific Zod schema, or (for `kind='entry'`) when
 *  `capabilities` is not a subset of the fixed entry ceiling (`entryScope()`). */
export class WorkerDefinitionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkerDefinitionValidationError';
  }
}

/** Thrown when `propose` targets an existing `definitionId` whose established `kind` differs from
 *  the proposal's `kind` — `kind` is immutable per `id` across every version in that family. */
export class WorkerDefinitionKindMismatchError extends Error {
  constructor(id: string, existingKind: WorkerDefinitionKind, proposedKind: WorkerDefinitionKind) {
    super(
      `WorkerDefinition ${id} is kind "${existingKind}" — cannot propose a "${proposedKind}" version under the same id`,
    );
    this.name = 'WorkerDefinitionKindMismatchError';
  }
}

/** Legacy 742: `publish_worker_definition` named a draft below the family's published head (its
 *  latest published version, `loadPublishedWorkerDefinitionHead`). Published, it would come after a
 *  newer version, and the family's version order would no longer be its publish order. The draft
 *  is older than what the family has now: its content goes in again as the next version
 *  (`propose_worker_definition` with `replacesDraft`) or the draft is discarded. Nothing was
 *  published. */
export class WorkerDefinitionSupersededError extends Error {
  readonly code = 'draft_superseded' as const;
  readonly familyId: string;
  readonly draftVersion: number;
  readonly publishedVersion: number;
  constructor(familyId: string, draftVersion: number, publishedVersion: number) {
    super(
      `WorkerDefinition ${familyId}@${draftVersion} is a draft below the family's published v${publishedVersion} — published, it would come after a newer version. Nothing was published; its proposer proposes its content again as the next version (propose_worker_definition with replacesDraft: ${draftVersion}), or discards it`,
    );
    this.name = 'WorkerDefinitionSupersededError';
    this.familyId = familyId;
    this.draftVersion = draftVersion;
    this.publishedVersion = publishedVersion;
  }
}

// -------------------------------------------------------------------------------------------
// Content validation (publish-time only — see this module's doc comment: propose is intentionally
// permissive, publish is the gate).
// -------------------------------------------------------------------------------------------

function assertEntryCapabilitiesWithinCeiling(capabilities: readonly string[]): void {
  const ceiling = new Set(ENTRY_CEILING_CAPABILITIES);
  const outside = capabilities.filter((name) => !ceiling.has(name));
  if (outside.length > 0) {
    throw new WorkerDefinitionValidationError(
      `entry WorkerDefinition capabilities exceed the entry ceiling (entryScope()): ${outside.join(', ')}`,
    );
  }
}

/** Validates `definition` against its kind-specific content schema, and (entry only) the
 *  capability ceiling. Throws `WorkerDefinitionValidationError`; returns nothing on success. */
export function validateWorkerDefinitionContent(
  kind: WorkerDefinitionKind,
  definition: Record<string, unknown>,
): void {
  const schema = workerDefinitionContentSchemaFor(kind);
  const result = schema.safeParse(definition);
  if (!result.success) {
    throw new WorkerDefinitionValidationError(
      `WorkerDefinition definition failed validation for kind "${kind}": ${result.error.message}`,
    );
  }
  if (kind === 'entry' && 'capabilities' in result.data) {
    // `result.data`'s static type is the union of both kind-specific schemas (S2.7 added an
    // *optional* `capabilities` to the worker-kind schema too, packages/shared/src/worker-
    // definition.ts) — `?? []` is defensive typing only; at runtime, `kind === 'entry'` already
    // guarantees `EntryWorkerDefinitionContentSchema` parsed this, whose own `capabilities` is
    // required, never `undefined`.
    assertEntryCapabilitiesWithinCeiling(result.data.capabilities ?? []);
  }
}

// -------------------------------------------------------------------------------------------
// propose
// -------------------------------------------------------------------------------------------

export interface ProposeWorkerDefinitionInput {
  /** Omit to start a new WorkerDefinition family (a fresh `id`, version 1); given, proposes the
   *  next version under that existing `id`. */
  readonly definitionId?: string;
  /** What a `definitionId` the proposer sees no version of means (legacy 492). `'not_found'`, the
   *  default and what the capability handler builds: `WorkerDefinitionNotFoundError`, whether no
   *  version exists or only another principal's drafts do (I16) — never a fresh family under a
   *  caller's chosen id, as `propose_skill` / `propose_procedure` (`family-version.ts`).
   *  `'start'`: version 1 under that id when the family has no version at all; only a pack's
   *  install passes it (`application/change-plan/family-item.ts` — the pack derives the id), and
   *  it judges the family by every version, the platform installing rather than a person. */
  readonly onMissingFamily?: 'not_found' | 'start';
  /** What the proposer's own pending draft of the family means (legacy 680). `'refuse'`, the
   *  default: `FamilyDraftPendingError` (409 `draft_pending`). `'beside'`: the version goes in
   *  beside it — only for a caller that publishes the version in the same transaction, so it never
   *  stands as a second pending draft of theirs: a pack's install (`application/change-plan/
   *  family-item.ts`), which leaves the installer's own draft as it was. */
  readonly ownPendingDraft?: 'refuse' | 'beside';
  /** Legacy 680: the version of the proposer's own pending draft of the family this version
   *  replaces — that draft is deleted in the same transaction, as `discard_draft` would, so the
   *  family still holds one pending draft of theirs (editing a draft: legacy 302's "fix what it
   *  names", the console's 「修改这份草稿」). Needs `definitionId`. It must be the draft the
   *  refusal above would name: another pending draft of theirs is `FamilyDraftPendingError` naming
   *  it; none at all is `ReplacedDraftNotPendingError` (409 `draft_changed`). The new version is
   *  the family's next number, not the replaced draft's: whoever holds the old draft's
   *  `id@version` never finds other content under it. Not with `ownPendingDraft: 'beside'`.
   *  Review #493 on #1218: an agent (`origin: 'agent'`) replaces only a draft an agent wrote. A
   *  Handle proposes as the person it acts for, so their own draft is "the caller's" too; one no
   *  agent wrote (`origin` `human`, `platform` — the template draft they asked for — or none, from
   *  before origins were recorded) is theirs to publish, discard or edit: deleting it is
   *  `discard_draft`'s, which is the human channel's alone. Refused as the pending draft it is
   *  (`FamilyDraftPendingError`, naming it). */
  readonly replacesDraft?: number;
  readonly kind: WorkerDefinitionKind;
  readonly definition: Record<string, unknown>;
  /** S11 AA3a (legacy 293): who writes this version, from the call channel (a Handle → `agent`;
   *  the human channel, or a person's own action such as installing a pack → `human`). Never what
   *  the caller sends. */
  readonly origin: DraftOrigin;
}

async function nextVersion(
  client: PoolClient,
  workspaceId: string,
  definitionId: string | undefined,
): Promise<number> {
  if (!definitionId) return 1;
  const result = await client.query<{ max: number | null }>(
    'select max(version) as max from worker_definitions where workspace_id = $1 and id = $2',
    [workspaceId, definitionId],
  );
  return (result.rows[0]?.max ?? 0) + 1;
}

/** The `kind` of the WorkerDefinition family `definitionId`, or `null` when no version of it is
 *  visible. A family's kind never changes (`WorkerDefinitionKindMismatchError`), so a reference to
 *  any of its versions — a Procedure's `worker` step (legacy 486) — can be judged by it before that
 *  version is published. `visibleTo` reads the family as that principal sees it (I16: another
 *  principal's draft is not there — a family only drafted by someone else reads `null`, exactly as
 *  an id nothing has; `proposeWorkerDefinition` reads it so, legacy 492); without it, every version
 *  counts (a pack's install starting or extending its own family). */
export async function workerDefinitionFamilyKind(
  client: PoolClient,
  workspaceId: string,
  definitionId: string,
  visibleTo?: string,
): Promise<WorkerDefinitionKind | null> {
  const result = await client.query<{ kind: WorkerDefinitionKind }>(
    `select kind from worker_definitions
      where workspace_id = $1 and id = $2
        and ($3::uuid is null or status <> 'draft' or proposed_by = $3::uuid)
      limit 1`,
    [workspaceId, definitionId, visibleTo ?? null],
  );
  return result.rows[0]?.kind ?? null;
}

/** Creates a new `draft` WorkerDefinition version, owned by `proposerPrincipalId` (I16: ownership
 *  is the calling principal by construction — see this module's doc comment). No content
 *  validation happens here — see `publishWorkerDefinition`.
 *
 *  Legacy 492: a next version goes only under a family the proposer can see — one with a
 *  published or deprecated version, or a draft of their own. A family only another principal has
 *  drafted is not there for them (I16), so it answers exactly as an id nothing has: not found, its
 *  kind never named and no version added to it. A family's kind stays one across proposers: a
 *  family someone sees has a version they see, and every version of it has its kind.
 *
 *  Legacy 680: a family holds at most one pending draft of each proposer — a next version over
 *  the proposer's own draft is refused (`FamilyDraftPendingError`, 409 `draft_pending`): publish
 *  or discard it first, as for a Skill or a Procedure. Only their own counts: another principal's
 *  draft is not there for them (I16 — a WorkerDefinition draft is its proposer's alone, unlike a
 *  Skill's, which builders and the owner see), and a WorkerDefinition is published by its version,
 *  not as its family's latest, so a draft beside someone else's takes nothing's place. Read under
 *  `lockWorkerRegistry`, so two proposals of one person cannot both pass. Or the version replaces
 *  that draft (`replacesDraft`): one transaction deletes it and adds the next version. As two calls
 *  (discard_draft, then propose) a family whose only version is that draft would be lost — once
 *  it is discarded nobody sees the family, and its next version is not found. */
export async function proposeWorkerDefinition(
  client: PoolClient,
  workspaceId: string,
  proposerPrincipalId: string,
  input: ProposeWorkerDefinitionInput,
): Promise<WorkerDefinitionRow> {
  if (input.replacesDraft !== undefined && !input.definitionId) {
    throw new WorkerDefinitionValidationError(
      'replacesDraft names a draft of the family definitionId names — give definitionId too',
    );
  }
  let replaced: number | undefined;
  if (input.definitionId) {
    await lockWorkerRegistry(client, workspaceId);
    const starts = input.onMissingFamily === 'start';
    const priorKind = await workerDefinitionFamilyKind(
      client,
      workspaceId,
      input.definitionId,
      starts ? undefined : proposerPrincipalId,
    );
    if (priorKind === null && !starts) {
      throw new WorkerDefinitionNotFoundError(workspaceId, input.definitionId);
    }
    if (priorKind && priorKind !== input.kind) {
      throw new WorkerDefinitionKindMismatchError(input.definitionId, priorKind, input.kind);
    }
    const pending =
      input.ownPendingDraft === 'beside'
        ? null
        : await client.query<{ version: number; name: string | null; origin: DraftOrigin | null }>(
            `select version, definition ->> 'name' as name, origin from worker_definitions
              where workspace_id = $1 and id = $2 and status = 'draft' and proposed_by = $3
              order by version desc
              limit 1`,
            [workspaceId, input.definitionId, proposerPrincipalId],
          );
    const own = pending?.rows[0];
    if (
      input.replacesDraft !== undefined &&
      own?.version === input.replacesDraft &&
      (input.origin !== 'agent' || own.origin === 'agent')
    ) {
      replaced = own.version;
    } else if (own) {
      throw new FamilyDraftPendingError(
        'worker_definition',
        input.definitionId,
        own.version,
        own.name ?? undefined,
        input.replacesDraft === own.version ? 'person_wrote' : undefined,
      );
    } else if (input.replacesDraft !== undefined) {
      throw new ReplacedDraftNotPendingError(input.definitionId, input.replacesDraft);
    }
  }

  // Before the replaced draft goes: the next number counts it (see `replacesDraft`).
  const version = await nextVersion(client, workspaceId, input.definitionId);
  if (replaced !== undefined) {
    // Held by `lockWorkerRegistry` against another proposal, and by the row's own lock against a
    // publish or discard_draft that read it first (either changes or deletes the row, and this
    // delete then finds nothing): nothing is proposed then, as if it was gone when we looked.
    // The origin condition repeats the one above, so this delete never takes a person's draft for
    // an agent whatever led here.
    const gone = await client.query(
      `delete from worker_definitions
        where workspace_id = $1 and id = $2 and version = $3 and status = 'draft' and proposed_by = $4
          and ($5::text <> 'agent' or origin = 'agent')`,
      [workspaceId, input.definitionId, replaced, proposerPrincipalId, input.origin],
    );
    if ((gone.rowCount ?? 0) !== 1) {
      throw new ReplacedDraftNotPendingError(input.definitionId as string, replaced);
    }
  }
  const result = await client.query<WorkerDefinitionDbRow>(
    `insert into worker_definitions
       (workspace_id, id, version, kind, status, definition, proposed_by, origin)
     values
       ($1, coalesce($2::uuid, gen_random_uuid()), $3, $4, 'draft', $5::jsonb, $6, $7)
     returning ${SELECT_COLUMNS}`,
    [
      workspaceId,
      input.definitionId ?? null,
      version,
      input.kind,
      JSON.stringify(input.definition),
      proposerPrincipalId,
      input.origin,
    ],
  );
  const row = result.rows[0];
  if (!row) throw new Error('proposeWorkerDefinition: INSERT ... RETURNING produced no row');
  return mapRow(row);
}

// -------------------------------------------------------------------------------------------
// publish / deprecate
// -------------------------------------------------------------------------------------------

export interface WorkerDefinitionVersionRef {
  readonly definitionId: string;
  readonly version: number;
}

async function getForUpdate(
  client: PoolClient,
  workspaceId: string,
  ref: WorkerDefinitionVersionRef,
): Promise<WorkerDefinitionRow> {
  const result = await client.query<WorkerDefinitionDbRow>(
    `select ${SELECT_COLUMNS} from worker_definitions
     where workspace_id = $1 and id = $2 and version = $3
     for update`,
    [workspaceId, ref.definitionId, ref.version],
  );
  const row = result.rows[0];
  if (!row) throw new WorkerDefinitionNotFoundError(workspaceId, ref.definitionId, ref.version);
  return mapRow(row);
}

/** D-24 (`governance/capability/publish-authority.ts`): the locked row's proposer or the owner.
 *  Someone else's draft is invisible to the caller (I16), so it is not found — the same answer
 *  `discard_draft` gives; a published/deprecated version everyone can see is a 403. */
function requireWorkerDefinitionAuthority(
  action: 'publish_worker_definition' | 'deprecate_worker_definition',
  actor: PublishActor | undefined,
  row: WorkerDefinitionRow,
): void {
  assertPublishAuthority(
    action,
    actor,
    row,
    `WorkerDefinition ${row.id}@${row.version}`,
    () => new WorkerDefinitionNotFoundError(row.workspaceId, row.id, row.version),
  );
}

/** Publishes a draft version (human channel only — enforced at the gateway, see this module's
 *  doc comment): validates the transition via `PUBLISHABLE_TRANSITIONS` (`IllegalTransition` on
 *  anything but `draft -> published`), validates `definition` against its kind-specific schema
 *  (entry: capabilities ⊆ entryScope()), sets `published_by`/`published_at`, and projects the
 *  WorkerDefinition into the graph (`substrate/ontology`'s `projectWorkerDefinitionObject`) so
 *  `find_workers` (S2.7) has something to traverse.
 *
 *  `actor` (D-24): the `publish_worker_definition` caller — `actor.principalId` is
 *  `publisherPrincipalId` — checked against the locked row and the family's live version it would
 *  supersede (`assertFamilyPublishAuthority`); omitted by internal callers (workspace creation's
 *  default entry definition, a ChangePlan item installing a pack's Worker). Under
 *  `lockWorkerRegistry`, taken first.
 *
 *  Legacy 302: what the version names must be there — every reference that is not refuses the
 *  publish at once (`WorkerDefinitionReferenceError`, `definition-references.ts`). `references`
 *  carries what that check reads beyond the workspace's rows (the model catalog, for a person's
 *  publish).
 *
 *  Legacy 742: a version below the family's published head is refused
 *  (`WorkerDefinitionSupersededError`); a deprecated version is not the head, so a draft above the
 *  versions still published goes in. Internal callers propose the next version under the same lock
 *  and publish it at once, so theirs is always above the head. */
export async function publishWorkerDefinition(
  client: PoolClient,
  workspaceId: string,
  publisherPrincipalId: string,
  ref: WorkerDefinitionVersionRef,
  actor?: PublishActor,
  references?: WorkerDefinitionReferenceSources,
): Promise<WorkerDefinitionRow> {
  await lockWorkerRegistry(client, workspaceId);
  const row = await getForUpdate(client, workspaceId, ref);
  requireWorkerDefinitionAuthority('publish_worker_definition', actor, row);
  transition(PUBLISHABLE_TRANSITIONS, row.status, 'publish'); // throws IllegalTransition if illegal
  // Legacy 742: a version below the family's head would be published after a newer one. Before
  // the authority question: nobody may publish this version, whoever asks.
  const head = await loadPublishedWorkerDefinitionHead(client, workspaceId, row.id);
  if (head !== null && head.version > row.version) {
    throw new WorkerDefinitionSupersededError(row.id, row.version, head.version);
  }
  await assertFamilyPublishAuthority(client, workspaceId, {
    table: 'worker_definitions',
    action: 'publish_worker_definition',
    familyId: row.id,
    subject: `WorkerDefinition ${row.id}@${row.version}`,
    actor,
  });

  validateWorkerDefinitionContent(row.kind, row.definition);
  // Before the credential question: a version naming what is not there is not published whatever
  // the answer, and the fix is a new version.
  await assertWorkerDefinitionReferencesResolve(
    client,
    workspaceId,
    `WorkerDefinition ${row.id}@${row.version}`,
    row.kind,
    row.definition,
    references,
  );
  // Decision 2026-10-09 "二次确认": the definition (its prompt, its settings) is what a Worker runs
  // with; a value under a secret-named field counts too.
  assertDraftCredentialsReviewed(
    'worker_definition',
    `${row.id}@${row.version}`,
    row.definition,
    actor,
    { secretFields: true },
  );

  const result = await client.query<WorkerDefinitionDbRow>(
    `update worker_definitions
     set status = 'published', published_by = $4, published_at = now()
     where workspace_id = $1 and id = $2 and version = $3
     returning ${SELECT_COLUMNS}`,
    [workspaceId, ref.definitionId, ref.version, publisherPrincipalId],
  );
  const updated = result.rows[0];
  if (!updated) throw new Error('publishWorkerDefinition: UPDATE ... RETURNING produced no row');

  // S2.7: thread the definition's own `name`/`description` (packages/shared/src/worker-
  // definition.ts), when present, into the graph projection — see meta-objects.ts's
  // `WorkerDefinitionObjectInput` doc comment for why (find_workers ranking only).
  const contentName = row.definition.name;
  const contentDescription = row.definition.description;
  await projectWorkerDefinitionObject(client, workspaceId, {
    definitionId: ref.definitionId,
    version: ref.version,
    kind: row.kind,
    ...(typeof contentName === 'string' ? { name: contentName } : {}),
    ...(typeof contentDescription === 'string' ? { description: contentDescription } : {}),
  });

  return mapRow(updated);
}

/** Deprecates a published version (human channel only — enforced at the gateway). Validates the
 *  transition via `PUBLISHABLE_TRANSITIONS` (`published -> deprecated` is its only edge out of
 *  `published`; `IllegalTransition` otherwise, e.g. deprecating a draft or an already-deprecated
 *  version). `actor` (D-24): as for `publishWorkerDefinition`. Under `lockWorkerRegistry`. */
export async function deprecateWorkerDefinition(
  client: PoolClient,
  workspaceId: string,
  ref: WorkerDefinitionVersionRef,
  actor?: PublishActor,
): Promise<WorkerDefinitionRow> {
  await lockWorkerRegistry(client, workspaceId);
  const row = await getForUpdate(client, workspaceId, ref);
  requireWorkerDefinitionAuthority('deprecate_worker_definition', actor, row);
  transition(PUBLISHABLE_TRANSITIONS, row.status, 'deprecate');

  const result = await client.query<WorkerDefinitionDbRow>(
    `update worker_definitions
     set status = 'deprecated'
     where workspace_id = $1 and id = $2 and version = $3
     returning ${SELECT_COLUMNS}`,
    [workspaceId, ref.definitionId, ref.version],
  );
  const updated = result.rows[0];
  if (!updated) throw new Error('deprecateWorkerDefinition: UPDATE ... RETURNING produced no row');
  return mapRow(updated);
}

// -------------------------------------------------------------------------------------------
// S11 P1-D: a family's head and retiring one version — what a ChangePlan item
// (`application/change-plan/family-item.ts`) reads and writes, under `lockWorkerRegistry`.
// -------------------------------------------------------------------------------------------

/** The family's head: its latest published version, or `null` when none is published. Earlier
 *  published versions stay invocable (`listWorkerDefinitions` lists every published row); the head
 *  is what a pack's state compares (`application/packs/state.ts`), and for an entry family the
 *  version the entry agent runs with (`getPublishedEntryDefinition`). Legacy 742: no version below
 *  it is published (`publishWorkerDefinition`). */
export async function loadPublishedWorkerDefinitionHead(
  client: PoolClient,
  workspaceId: string,
  definitionId: string,
): Promise<WorkerDefinitionRow | null> {
  const result = await client.query<WorkerDefinitionDbRow>(
    `select ${SELECT_COLUMNS} from worker_definitions
     where workspace_id = $1 and id = $2 and status = 'published'
     order by version desc
     limit 1`,
    [workspaceId, definitionId],
  );
  const row = result.rows[0];
  return row ? mapRow(row) : null;
}

/** Retires `ref` (`published -> deprecated`); returns whether a published row was retired. Unlike
 *  `deprecateWorkerDefinition`, no authority check and no error for another status: its caller (a
 *  ChangePlan item's rollback) holds `lockWorkerRegistry`, compared the head first, and audits. */
export async function deprecatePublishedWorkerDefinitionVersion(
  client: PoolClient,
  workspaceId: string,
  ref: WorkerDefinitionVersionRef,
): Promise<boolean> {
  const result = await client.query(
    `update worker_definitions set status = 'deprecated'
     where workspace_id = $1 and id = $2 and version = $3 and status = 'published'`,
    [workspaceId, ref.definitionId, ref.version],
  );
  return (result.rowCount ?? 0) === 1;
}

// -------------------------------------------------------------------------------------------
// reads
// -------------------------------------------------------------------------------------------

/** Reads one WorkerDefinition version, or `null` if it doesn't exist. Does **not** check status —
 *  see `requirePublishedWorkerDefinition` for the "must be published" variant S2.7's
 *  `invoke_worker` needs. */
export async function getWorkerDefinition(
  client: PoolClient,
  workspaceId: string,
  ref: WorkerDefinitionVersionRef,
): Promise<WorkerDefinitionRow | null> {
  const result = await client.query<WorkerDefinitionDbRow>(
    `select ${SELECT_COLUMNS} from worker_definitions
     where workspace_id = $1 and id = $2 and version = $3`,
    [workspaceId, ref.definitionId, ref.version],
  );
  const row = result.rows[0];
  return row ? mapRow(row) : null;
}

/** Throws `WorkerDefinitionNotFoundError` / `WorkerDefinitionNotPublishedError` unless `ref`
 *  resolves to a `published` version — the "a Task/Handle may only reference a published version"
 *  rule (docs/development-tasks.md S2.6 acceptance: "引用 draft 被拒"). Exposed for S2.7's
 *  `invoke_worker` (and any other future caller that pins a `(definitionId, version)`) to call
 *  before acting on it.
 *
 *  `visibleTo` (legacy 492, the same rule as `proposeWorkerDefinition`): the principal the answer
 *  is for. Another principal's draft is not there for them (I16), so it is not found, as a version
 *  nothing has — never `not_published` naming a draft they cannot see. */
export async function requirePublishedWorkerDefinition(
  client: PoolClient,
  workspaceId: string,
  ref: WorkerDefinitionVersionRef,
  visibleTo?: string,
): Promise<WorkerDefinitionRow> {
  const row = await getWorkerDefinition(client, workspaceId, ref);
  if (!row || (visibleTo !== undefined && row.status === 'draft' && row.proposedBy !== visibleTo)) {
    throw new WorkerDefinitionNotFoundError(workspaceId, ref.definitionId, ref.version);
  }
  if (row.status !== 'published') {
    throw new WorkerDefinitionNotPublishedError(
      workspaceId,
      ref.definitionId,
      ref.version,
      row.status,
    );
  }
  return row;
}

/** The model a WorkerDefinition's content names (`model`, `<provider>/<id>`), or `undefined` when
 *  it names none — how the entry agent's Turn reads its published entry definition
 *  (`AgentHostRuntime`), and how C-005 AT3 reads it to tell whether that model takes images. */
export function definitionModel(
  definition: Pick<WorkerDefinitionRow, 'definition'>,
): string | undefined {
  const model = definition.definition.model;
  return typeof model === 'string' && model.length > 0 ? model : undefined;
}

/** The workspace's current published `kind='entry'` WorkerDefinition: of the entry family
 *  published to most recently (across every entry-kind `id` in the workspace — see this module's
 *  doc comment: there is no `principal_id` column on `worker_definitions`, so the entry
 *  WorkerDefinition is workspace-wide, shared by every user's entry container in that workspace,
 *  not per-user), its head — the same version `loadPublishedWorkerDefinitionHead` names for that
 *  family; or `null` if none has ever been published. `AgentHostRuntime.startTurn` (S2.6
 *  deliverable 5) calls this to resolve the container's `systemPrompt`/`model`.
 *
 *  Legacy 742: within the family the version decides, not the publish time. A publish refuses a
 *  version below the head, but `published_at` is the publishing transaction's start, so two
 *  publishes of one family a moment apart can be stamped against their lock order, and rows
 *  published before that refusal may be out of order too; read this way the two reads never name
 *  different versions. */
export async function getPublishedEntryDefinition(
  client: PoolClient,
  workspaceId: string,
): Promise<WorkerDefinitionRow | null> {
  const result = await client.query<WorkerDefinitionDbRow>(
    `select ${SELECT_COLUMNS} from worker_definitions
     where workspace_id = $1 and kind = 'entry' and status = 'published'
       and id = (select family.id from worker_definitions family
                  where family.workspace_id = $1 and family.kind = 'entry'
                    and family.status = 'published'
                  order by family.published_at desc, family.id desc
                  limit 1)
     order by version desc
     limit 1`,
    [workspaceId],
  );
  const row = result.rows[0];
  return row ? mapRow(row) : null;
}

/** Lists published WorkerDefinitions (`list_worker_definitions`'s own description: "List
 *  published WorkerDefinitions" — packages/shared/src/capabilities.ts), optionally filtered by
 *  `kind`. Every caller that does not need pagination (`find_workers`'s own candidate resolution,
 *  `application/gateway/agent-profile-handlers.ts`'s `resolveAvailableResources`) keeps calling
 *  this with `paginate` omitted — unpaginated, unchanged behavior, every published row. */
export async function listWorkerDefinitions(
  client: PoolClient,
  workspaceId: string,
  kind?: WorkerDefinitionKind,
): Promise<readonly WorkerDefinitionRow[]> {
  const result = kind
    ? await client.query<WorkerDefinitionDbRow>(
        `select ${SELECT_COLUMNS} from worker_definitions
         where workspace_id = $1 and status = 'published' and kind = $2
         order by created_at desc, id desc, version desc`,
        [workspaceId, kind],
      )
    : await client.query<WorkerDefinitionDbRow>(
        `select ${SELECT_COLUMNS} from worker_definitions
         where workspace_id = $1 and status = 'published'
         order by created_at desc, id desc, version desc`,
        [workspaceId],
      );
  return result.rows.map(mapRow);
}

// -------------------------------------------------------------------------------------------
// S8 W1-C (leftover 48 pagination list): `list_worker_definitions`'s own keyset page — a second,
// paginated entry point rather than changing `listWorkerDefinitions`'s own signature/behavior
// above (every existing caller of that function needs the full, unpaginated list — `find_workers`'
// candidate resolution and `resolveAvailableResources`'s AgentProfile ceiling both iterate every
// published row; splitting the read-model capability's own paginated shape into its own function
// keeps neither one guessing at a default `limit` it does not need). A
// `(date_trunc('milliseconds', created_at), id, version)` cursor, `desc` — preserves the
// pre-existing `order by created_at desc` for the no-`limit` case.
//
// S8 W2-U2b (audit R6): also the one entry point that can return the caller's own `draft` rows
// (`includeOwnDrafts`, `ListWorkerDefinitionsPageFilter`'s own doc comment) — `listWorkerDefinitions`
// above stays published-only, unchanged, for its existing unpaginated callers.
// -------------------------------------------------------------------------------------------
export const DEFAULT_LIST_WORKER_DEFINITIONS_LIMIT = 100;
export const MAX_LIST_WORKER_DEFINITIONS_LIMIT = 500;

const WORKER_DEFINITION_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Legacy 144: the cursor carries `version` too. One row per version, so `(created_at, id)` alone is
// not a row's key: two versions of one family written in one transaction (one `now()`) share both,
// and a page that ended on one of them skipped the other.
function encodeListWorkerDefinitionsCursor(createdAt: Date, id: string, version: number): string {
  return Buffer.from(`${createdAt.toISOString()}|${id}|${version}`, 'utf8').toString('base64url');
}

function decodeListWorkerDefinitionsCursor(
  cursor: string | undefined,
): { readonly createdAt: string; readonly id: string; readonly version: number } | null {
  if (!cursor) return null;
  try {
    const parts = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
    // A cursor issued before `version` was added (`<createdAt>|<id>`) reads as version 0, below
    // every version: the next page starts after every row of that `(created_at, id)`, as it did.
    if (parts.length !== 2 && parts.length !== 3) return null;
    const [createdAt = '', id = '', versionText = '0'] = parts;
    const version = /^\d{1,9}$/.test(versionText) ? Number(versionText) : Number.NaN;
    if (
      !createdAt ||
      Number.isNaN(Date.parse(createdAt)) ||
      !WORKER_DEFINITION_UUID_PATTERN.test(id) ||
      !Number.isSafeInteger(version)
    ) {
      return null;
    }
    return { createdAt, id, version };
  } catch {
    return null;
  }
}

export interface ListWorkerDefinitionsPageFilter {
  readonly kind?: WorkerDefinitionKind;
  readonly limit?: number;
  readonly cursor?: string;
  /** S8 W2-U2b (audit R6 "草稿保存后找不回"): when true, additionally includes `status='draft'`
   *  rows proposed by `callerPrincipalId` — never another principal's draft (same I16 read-privacy
   *  predicate `application/worker/skills.ts`'s `listSkills` already established: `status =
   *  'published' or (status = 'draft' and proposed_by = caller)`). Default/omitted is `false`,
   *  which reproduces the pre-existing "published only" query byte-for-byte (the `$N::boolean and
   *  …` clause below is simply never true) — every existing caller (`find_workers`'s candidate
   *  resolution via the separate unpaginated `listWorkerDefinitions`, `resolveAvailableResources`,
   *  `execution_readiness`) is unaffected because none of them sets this flag, and the unpaginated
   *  `listWorkerDefinitions` function below does not expose it at all. */
  readonly includeOwnDrafts?: boolean;
}

export interface WorkerDefinitionsPage {
  readonly items: readonly WorkerDefinitionRow[];
  readonly nextCursor?: string;
  readonly truncated?: true;
}

export async function listWorkerDefinitionsPage(
  client: PoolClient,
  workspaceId: string,
  callerPrincipalId: string,
  filter: ListWorkerDefinitionsPageFilter = {},
): Promise<WorkerDefinitionsPage> {
  const requestedLimit = filter.limit ?? DEFAULT_LIST_WORKER_DEFINITIONS_LIMIT;
  const limit = Math.min(Math.max(requestedLimit, 1), MAX_LIST_WORKER_DEFINITIONS_LIMIT);
  const cursor = decodeListWorkerDefinitionsCursor(filter.cursor);
  const includeOwnDrafts = filter.includeOwnDrafts === true;

  const result = await client.query<WorkerDefinitionDbRow>(
    `select ${SELECT_COLUMNS} from worker_definitions
     where workspace_id = $1
       and ($2::text is null or kind = $2)
       and (
         status = 'published'
         or ($6::boolean and status = 'draft' and proposed_by = $7)
       )
       and (
         $3::timestamptz is null
         or (date_trunc('milliseconds', created_at), id, version)
            < ($3::timestamptz, $4::uuid, $8::integer)
       )
     order by date_trunc('milliseconds', created_at) desc, id desc, version desc
     limit $5`,
    [
      workspaceId,
      filter.kind ?? null,
      cursor?.createdAt ?? null,
      cursor?.id ?? null,
      limit + 1,
      includeOwnDrafts,
      callerPrincipalId,
      cursor?.version ?? null,
    ],
  );

  const rows = result.rows.slice(0, limit).map(mapRow);
  const last = rows[rows.length - 1];
  const nextCursor =
    result.rows.length > limit && last
      ? encodeListWorkerDefinitionsCursor(last.createdAt, last.id, last.version)
      : undefined;
  const truncated =
    requestedLimit > MAX_LIST_WORKER_DEFINITIONS_LIMIT ? (true as const) : undefined;
  return {
    items: rows,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    ...(truncated !== undefined ? { truncated } : {}),
  };
}

export { IllegalTransition };
