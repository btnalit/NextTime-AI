import { HUMAN_ATTESTATION_EVIDENCE_KIND } from '@nexttime/shared';
import type { PoolClient } from 'pg';
// The leaf file, not `../graph/index.js`: substrate/graph already imports substrate/epistemic.
import {
  type GraphReadViewer,
  linkTouchesHiddenOperationDraftSql,
} from '../graph/operation-draft-visibility.js';
import { shownFreeText, shownFreeTextIn } from '../redaction/index.js';
import { shownInvalidationReason } from './conflicts.js';
import { type DecisionViewer, decisionVisibleSql } from './decision-visibility.js';
import { listHumanAttestations } from './evidence.js';

/**
 * substrate/epistemic/explain: the PROV-O provenance walk — Fact / Decision / Turn (an Activity)
 * → Observation(s) → Source, plus the asserting/started_by/decided_by Principal (design doc §5.1.3
 * PROV-O, §7.1 epistemic module "explain", §9.3 `explain` capability; docs/development-tasks.md
 * S1.3: "explain(client, workspaceId, {factId|activityId|decisionId})"). A Turn is an Activity of
 * `kind='agent_turn'` (chat module, S1.4) — `explainActivity` below needs no Turn-specific
 * handling since it already walks any Activity id generically.
 *
 * Cross-module read (assumption — see PR body "假设"): `links` (Facts) is the `graph` module's
 * table (design doc §7.1), and the module contract (§7.10) says a module must not query another
 * module's table directly. `explain` is nonetheless implemented here with a direct, read-only
 * SELECT against `links`/`activities`/`observations`/`sources`/`principals` rather than going
 * through `GraphStore`'s public interface, because `GraphStore` (packages/kernel/src/substrate/
 * graph/{store,sql-store,queries}.ts) has no "fetch one Fact by id" method today, and this task's
 * explicit file ownership excludes adding one there (only the S1.2-review invalidation-reason
 * change is in scope for those three files). `explain`'s job is inherently this cross-cutting
 * provenance read — it is the one place in the epistemic module's charter that is expected to
 * follow a Fact's `activity_id` — so a read-only SELECT here, never a write, is the narrowest
 * deviation from the module-boundary convention that still satisfies the S1.3 dispatch. A future
 * task could close this cleanly by adding `GraphStore.getFact(client, workspaceId, factId)` and
 * having this module call it instead.
 */

export interface ExplainPrincipalRef {
  readonly id: string;
  readonly kind: string;
  readonly role: string | null;
  readonly displayName: string | null;
}

export interface ExplainSourceRef {
  readonly id: string;
  readonly kind: string;
  readonly uri: string | null;
  readonly visibility: string;
  readonly ownerPrincipal: ExplainPrincipalRef | null;
}

export interface ExplainObservationRef {
  readonly id: string;
  readonly createdAt: string;
  readonly source: ExplainSourceRef | null;
}

export interface ExplainActivityRef {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly createdAt: string;
  readonly endedAt: string | null;
  readonly startedByPrincipal: ExplainPrincipalRef | null;
  readonly observations: readonly ExplainObservationRef[];
  /**
   * S2.9 addition: `activities.metadata` (docs/development-tasks.md S2.9 "explain 到该
   * WorkerRun") — `application/task/spawn.ts` already stamps `{taskId, workerRunId}` on every
   * `kind='worker_run'` Activity, and `application/task/result.ts` stamps the same two fields
   * (plus `evidence`, §7.3 "把证据挂到 Activity") on its own `kind='worker_result'` Activity;
   * surfacing the raw object here (rather than inventing typed `taskId`/`workerRunId` fields) lets
   * `explain` reach either without this module special-casing either Activity `kind`. As stored but
   * for `evidence`: it is part of the Worker's report, so it reads as the Task's result does — a
   * value under a secret-named field masked (legacy 192).
   */
  readonly metadata: Record<string, unknown>;
  /**
   * Agent-principal design decision addition (replaces PR #84's `CallerPrincipal.viaAgent`): for a
   * `kind='worker_result'` Activity, `startedByPrincipal` above is now the (workspace,
   * WorkerDefinition) agent principal (`application/task/agent-principal.ts`'s
   * `ensureWorkerAgentPrincipal`), not the human the Worker acted for — that human is recorded
   * separately, as `metadata.onBehalfOf` (`application/task/result.ts`'s `postWorkerResult`).
   * Resolved here (rather than leaving a reader to look up the raw `metadata.onBehalfOf` uuid
   * themselves) so `explain` can show "worker:<definition> on behalf of <human>" directly. `null`
   * when the Activity carries no `metadata.onBehalfOf` (every Activity `kind` other than
   * `worker_result`) or that id no longer resolves to a principal row.
   */
  readonly onBehalfOfPrincipal: ExplainPrincipalRef | null;
}

/** STATUS leftover 89: one human attestation on the Fact (`evidence.kind = 'human_attestation'`,
 *  written only by `attest_fact`) — a person's own confirmation, listed apart from machine
 *  evidence so neither the console nor an agent reading `explain` can take one for the other. */
export interface ExplainHumanAttestationRef {
  readonly id: string;
  readonly kind: typeof HUMAN_ATTESTATION_EVIDENCE_KIND;
  readonly note: string;
  readonly link: string | null;
  readonly activityId: string | null;
  readonly attestedByPrincipal: ExplainPrincipalRef | null;
  readonly createdAt: string;
}

export interface ExplainFactRef {
  readonly id: string;
  readonly linkType: string;
  /** R-47 (review 2026-10-02, L8b-5): the Fact's own two Objects and its value — what a person
   *  deciding a Conflict between two Facts has to see side by side, next to where each came from
   *  (the same columns `state_at` returns for an Object's Facts, read here by Fact id). */
  readonly sourceObjectId: string;
  readonly targetObjectId: string;
  readonly properties: Record<string, unknown>;
  readonly epistemicStatus: string;
  readonly assertedByPrincipal: ExplainPrincipalRef | null;
  readonly verifiedByPrincipal: ExplainPrincipalRef | null;
  /** STATUS leftover 89: every human attestation on this Fact, oldest first; `[]` when none. */
  readonly humanAttestations: readonly ExplainHumanAttestationRef[];
  /**
   * W5 (migrations/core/0018, docs/retrospective-2026-09-09.md §5.1): the single Observation that
   * fed this Fact when its writer named one (`submit_observations` does — one per call since STATUS
   * leftover 103, one per submitted item before).
   * When set, `activity.observations` below is narrowed to exactly that Observation instead of
   * every Observation the Activity recorded (a collector ingest recorded hundreds under one
   * Activity before leftover 103, and its phases still record one each). A
   * Worker run's Facts name the run's. `null` for a person's or a service's ad-hoc `assert_fact`
   * and for every pre-0018 Fact — those keep the Activity-level list exactly as before.
   */
  readonly observationId: string | null;
  /** S5.2 (migrations/core/0026, docs/development-tasks.md §5b S5.2): the Fact's lifecycle end
   *  when it has one — `invalidationReason` is `'not_reobserved'` for a Fact the observation
   *  window retired (its Source declared a complete view it was not part of). */
  readonly invalidatedAt: string | null;
  readonly invalidationReason: string | null;
  /** S5.2: the latest same-origin Observation that re-confirmed this Fact — "最近何时确认" — or
   *  `null` for a Fact whose writer named no Observation. Its `source` is the Fact's own Source. */
  readonly lastObservation: ExplainObservationRef | null;
}

export interface ExplainDecisionRef {
  readonly id: string;
  readonly status: string;
  readonly summary: string | null;
  readonly decidedByPrincipal: ExplainPrincipalRef | null;
  readonly source: ExplainSourceRef | null;
}

export interface ExplainResult {
  readonly nodeType: 'fact' | 'activity' | 'decision';
  readonly fact?: ExplainFactRef;
  readonly decision?: ExplainDecisionRef;
  /** `null` only when a Fact/Decision row has no `activity_id` — I3 makes that impossible for a
   *  Fact; `decisions.activity_id` is likewise `not null`, so this is `null` only in practice
   *  never — kept nullable defensively rather than asserted. */
  readonly activity: ExplainActivityRef | null;
}

export type ExplainInput =
  | { readonly factId: string }
  | { readonly activityId: string }
  | { readonly decisionId: string };

export class ExplainNodeNotFoundError extends Error {
  constructor(kind: 'fact' | 'activity' | 'decision', workspaceId: string, nodeId: string) {
    super(`explain: ${kind} not found: workspace ${workspaceId}, id ${nodeId}`);
    this.name = 'ExplainNodeNotFoundError';
  }
}

// -------------------------------------------------------------------------------------------
// Row shapes
// -------------------------------------------------------------------------------------------

interface PrincipalDbRow {
  id: string;
  kind: string;
  role: string;
  display_name: string | null;
}

interface SourceDbRow {
  id: string;
  kind: string;
  uri: string | null;
  visibility: string;
  owner_principal_id: string;
}

interface ObservationDbRow {
  id: string;
  source_id: string;
  created_at: Date;
}

interface ActivityDbRow {
  id: string;
  kind: string;
  status: string;
  created_at: Date;
  ended_at: Date | null;
  started_by: string | null;
  metadata: Record<string, unknown>;
}

interface FactDbRow {
  id: string;
  link_type: string;
  source_object_id: string;
  target_object_id: string;
  properties: Record<string, unknown> | null;
  epistemic_status: string;
  activity_id: string;
  asserted_by: string;
  verified_by: string | null;
  observation_id: string | null;
  invalidated_at: Date | null;
  invalidation_reason: string | null;
  last_observation_id: string | null;
}

interface DecisionDbRow {
  id: string;
  status: string;
  summary: string | null;
  activity_id: string;
  source_id: string | null;
  decided_by: string | null;
}

// -------------------------------------------------------------------------------------------
// Single-row lookups
// -------------------------------------------------------------------------------------------

async function fetchPrincipalRef(
  client: PoolClient,
  workspaceId: string,
  principalId: string | null,
): Promise<ExplainPrincipalRef | null> {
  if (principalId === null) return null;
  const result = await client.query<PrincipalDbRow>(
    'select id, kind, role, display_name from principals where workspace_id = $1 and id = $2',
    [workspaceId, principalId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return { id: row.id, kind: row.kind, role: row.role, displayName: row.display_name };
}

async function fetchSourceRef(
  client: PoolClient,
  workspaceId: string,
  sourceId: string | null,
): Promise<ExplainSourceRef | null> {
  if (sourceId === null) return null;
  const result = await client.query<SourceDbRow>(
    'select id, kind, uri, visibility, owner_principal_id from sources where workspace_id = $1 and id = $2',
    [workspaceId, sourceId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const ownerPrincipal = await fetchPrincipalRef(client, workspaceId, row.owner_principal_id);
  return {
    id: row.id,
    kind: row.kind,
    uri: row.uri,
    visibility: row.visibility,
    ownerPrincipal,
  };
}

/** `onlyObservationId` (W5): when the Fact being explained names its own Observation
 *  (`links.observation_id`), return just that one — still scoped to `activityId`, so a stale or
 *  foreign id yields an empty list rather than an Observation from some other Activity. `null`
 *  keeps the Activity-level behaviour (every Observation recorded under it, oldest first). RLS on
 *  `observations` still applies either way: a Source the caller cannot see reads back as no row. */
async function fetchObservationRefs(
  client: PoolClient,
  workspaceId: string,
  activityId: string,
  onlyObservationId: string | null = null,
): Promise<readonly ExplainObservationRef[]> {
  const result = await client.query<ObservationDbRow>(
    `select id, source_id, created_at from observations
     where workspace_id = $1 and activity_id = $2
       and ($3::uuid is null or id = $3)
     order by created_at asc, id asc`,
    [workspaceId, activityId, onlyObservationId],
  );
  const observations: ExplainObservationRef[] = [];
  for (const row of result.rows) {
    const source = await fetchSourceRef(client, workspaceId, row.source_id);
    observations.push({ id: row.id, createdAt: row.created_at.toISOString(), source });
  }
  return observations;
}

async function fetchActivityRef(
  client: PoolClient,
  workspaceId: string,
  activityId: string,
  onlyObservationId: string | null = null,
): Promise<ExplainActivityRef | null> {
  const result = await client.query<ActivityDbRow>(
    'select id, kind, status, created_at, ended_at, started_by, metadata from activities where workspace_id = $1 and id = $2',
    [workspaceId, activityId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const metadata = row.metadata ?? {};
  const onBehalfOfId = typeof metadata.onBehalfOf === 'string' ? metadata.onBehalfOf : null;
  // S5.5 leftover 34: one client, one query at a time (pg@9 rejects concurrent queries on a client).
  const startedByPrincipal = await fetchPrincipalRef(client, workspaceId, row.started_by);
  const onBehalfOfPrincipal = await fetchPrincipalRef(client, workspaceId, onBehalfOfId);
  const observations = await fetchObservationRefs(client, workspaceId, row.id, onlyObservationId);
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    endedAt: row.ended_at?.toISOString() ?? null,
    startedByPrincipal,
    observations,
    metadata:
      metadata.evidence === undefined
        ? metadata
        : {
            ...metadata,
            evidence: shownFreeTextIn(metadata.evidence, { secretFields: true }),
          },
    onBehalfOfPrincipal,
  };
}

// -------------------------------------------------------------------------------------------
// explain
// -------------------------------------------------------------------------------------------

/** S5.2: one Observation by id, for `ExplainFactRef.lastObservation` — same RLS reading as
 *  `fetchObservationRefs`: a Source the caller cannot see reads back as no row → `null`. */
async function fetchObservationRef(
  client: PoolClient,
  workspaceId: string,
  observationId: string | null,
): Promise<ExplainObservationRef | null> {
  if (observationId === null) return null;
  const result = await client.query<ObservationDbRow>(
    'select id, source_id, created_at from observations where workspace_id = $1 and id = $2',
    [workspaceId, observationId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const source = await fetchSourceRef(client, workspaceId, row.source_id);
  return { id: row.id, createdAt: row.created_at.toISOString(), source };
}

/** STATUS leftover 123 (D-26): with a `viewer`, a Fact with an Operation draft that viewer may not
 *  see at either end is not found — its endpoints name the draft and its Activity's metadata names
 *  the proposed Operation (`operation_proposal`), so it is hidden exactly like the draft itself. */
async function explainFact(
  client: PoolClient,
  workspaceId: string,
  factId: string,
  viewer?: GraphReadViewer,
): Promise<ExplainResult> {
  const result = await client.query<FactDbRow>(
    `select id, link_type, source_object_id, target_object_id, properties, epistemic_status,
            activity_id, asserted_by, verified_by, observation_id,
            invalidated_at, invalidation_reason, last_observation_id
       from links l where workspace_id = $1 and id = $2
       ${viewer ? `and not ${linkTouchesHiddenOperationDraftSql('l', '$3', '$4')}` : ''}`,
    viewer
      ? [workspaceId, factId, viewer.seesEveryDraft, viewer.principalId]
      : [workspaceId, factId],
  );
  const row = result.rows[0];
  if (!row) throw new ExplainNodeNotFoundError('fact', workspaceId, factId);

  const assertedByPrincipal = await fetchPrincipalRef(client, workspaceId, row.asserted_by);
  const verifiedByPrincipal = await fetchPrincipalRef(client, workspaceId, row.verified_by);
  // W5: narrow to the Fact's own Observation when it has one (see `ExplainFactRef.observationId`).
  const activity = await fetchActivityRef(client, workspaceId, row.activity_id, row.observation_id);
  // S5.2: the latest same-origin re-confirmation (see `ExplainFactRef.lastObservation`).
  const lastObservation = await fetchObservationRef(client, workspaceId, row.last_observation_id);
  // Leftover 89: the Fact's human attestations, each resolved to the person who gave it.
  const humanAttestations: ExplainHumanAttestationRef[] = [];
  for (const attestation of await listHumanAttestations(client, workspaceId, row.id)) {
    humanAttestations.push({
      id: attestation.id,
      kind: HUMAN_ATTESTATION_EVIDENCE_KIND,
      note: attestation.note,
      link: attestation.link,
      activityId: attestation.activityId,
      attestedByPrincipal: await fetchPrincipalRef(client, workspaceId, attestation.attestedBy),
      createdAt: attestation.createdAt.toISOString(),
    });
  }

  return {
    nodeType: 'fact',
    fact: {
      id: row.id,
      linkType: row.link_type,
      sourceObjectId: row.source_object_id,
      targetObjectId: row.target_object_id,
      properties: row.properties ?? {},
      epistemicStatus: row.epistemic_status,
      assertedByPrincipal,
      verifiedByPrincipal,
      humanAttestations,
      observationId: row.observation_id,
      invalidatedAt: row.invalidated_at ? row.invalidated_at.toISOString() : null,
      // Legacy 420 / 421: free text as `shownFreeText` shows it, a ruling's reason left out.
      invalidationReason: shownInvalidationReason(row.invalidation_reason),
      lastObservation,
    },
    activity,
  };
}

async function explainActivity(
  client: PoolClient,
  workspaceId: string,
  activityId: string,
): Promise<ExplainResult> {
  const activity = await fetchActivityRef(client, workspaceId, activityId);
  if (!activity) throw new ExplainNodeNotFoundError('activity', workspaceId, activityId);
  return { nodeType: 'activity', activity };
}

/** Legacy 421: a Decision the viewer may not read (decision-visibility.ts) is not found, exactly
 *  like an id that does not exist. */
async function explainDecision(
  client: PoolClient,
  workspaceId: string,
  decisionId: string,
  viewer: DecisionViewer,
): Promise<ExplainResult> {
  const visible = decisionVisibleSql('d', viewer, '$1', 3);
  const result = await client.query<DecisionDbRow>(
    `select id, status, summary, activity_id, source_id, decided_by from decisions d
     where d.workspace_id = $1 and d.id = $2 and ${visible.sql}`,
    [workspaceId, decisionId, ...visible.values],
  );
  const row = result.rows[0];
  if (!row) throw new ExplainNodeNotFoundError('decision', workspaceId, decisionId);

  const decidedByPrincipal = await fetchPrincipalRef(client, workspaceId, row.decided_by);
  const source = await fetchSourceRef(client, workspaceId, row.source_id);
  const activity = await fetchActivityRef(client, workspaceId, row.activity_id);

  return {
    nodeType: 'decision',
    decision: {
      id: row.id,
      status: row.status,
      summary: shownFreeText(row.summary),
      decidedByPrincipal,
      source,
    },
    activity,
  };
}

/**
 * Walks the PROV-O chain for one Fact, Activity (incl. a Turn), or Decision. Throws
 * `ExplainNodeNotFoundError` if the named node does not exist in `workspaceId` (RLS-visible rows
 * only — `client` must already be inside a `withWorkspace()` transaction, same convention as
 * every other substrate method) or, for a Decision, if `decisionViewer` may not read it
 * (legacy 421, decision-visibility.ts).
 */
export async function explain(
  client: PoolClient,
  workspaceId: string,
  input: ExplainInput,
  decisionViewer: DecisionViewer,
): Promise<ExplainResult> {
  if ('factId' in input) return explainFact(client, workspaceId, input.factId);
  if ('activityId' in input) return explainActivity(client, workspaceId, input.activityId);
  return explainDecision(client, workspaceId, input.decisionId, decisionViewer);
}

/**
 * Resolves the `explain` capability's single `nodeId` param (packages/shared/src/capabilities.ts)
 * to a Fact, Activity, or Decision by probing each table in turn (Fact first, since that is the
 * most common `explain` target), then delegates to {@link explain}. Throws
 * `ExplainNodeNotFoundError` (tagged `'fact'`, matching the first table tried) if `nodeId` names
 * none of the three.
 *
 * `viewers.drafts` (the `explain` capability and the Explorer pass their caller's): see
 * `explainFact` — a Fact touching an Operation draft the viewer may not see reads as not found.
 * Omitted for the auditor-scoped caller (`export_prov`), which sees the full provenance.
 * `viewers.decisions`, always given: a Decision the caller may not read is not found either
 * (legacy 421, decision-visibility.ts).
 */
export async function explainByNodeId(
  client: PoolClient,
  workspaceId: string,
  nodeId: string,
  viewers: { readonly decisions: DecisionViewer; readonly drafts?: GraphReadViewer },
): Promise<ExplainResult> {
  try {
    return await explainFact(client, workspaceId, nodeId, viewers.drafts);
  } catch (err) {
    if (!(err instanceof ExplainNodeNotFoundError)) throw err;
  }
  try {
    return await explainActivity(client, workspaceId, nodeId);
  } catch (err) {
    if (!(err instanceof ExplainNodeNotFoundError)) throw err;
  }
  return explainDecision(client, workspaceId, nodeId, viewers.decisions);
}
