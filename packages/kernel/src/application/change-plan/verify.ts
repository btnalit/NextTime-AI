import { randomUUID } from 'node:crypto';
import {
  CHANGE_VERIFICATION_COOLDOWN_SECONDS,
  type ChangeItemKind,
  ChangeItemKindSchema,
  type ChangeItemState,
  ChangeItemStateSchema,
  type ChangeVerificationTrigger,
  ChangeVerificationTriggerSchema,
  type PackInstallStatus,
  PackInstallStatusSchema,
  type PackRequirementState,
  PackRequirementStateSchema,
  type PrincipalKind,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { writeAudit } from '../../substrate/audit/index.js';
import type { ChangeSource } from './engine.js';
import { ChangeSegmentRolledBackError } from './errors.js';
import type { ChangeGateRef } from './family-item.js';
import { type InspectedChangeItem, inspectChangeSegment } from './inspect.js';
import { parseStoredOperationItem } from './operation-item.js';
import {
  type ChangePrincipalRef,
  ChangeSegmentNotFoundError,
  type ChangeSegmentRecord,
  loadChangeSegment,
} from './segments.js';

/**
 * application/change-plan/verify: verifying an applied segment (S11 P1-E; plan §3.1 the segment
 * status machine `applied → verified / verification_failed`; S10 plan §3.3 I-P3). A run answers two
 * questions and records the answer on the segment:
 *
 *   1. Is what the segment wrote still in effect? Each item's target now (`inspect.ts`: the version
 *      it published is still the head — `in_effect` — or was `replaced` / is `not_installed`).
 *   2. Are the systems its source needs in place? The caller says which those are and how each
 *      stands (`CheckSourceRequirements`: for a pack, its version's `requires.connectors`, where
 *      each stands in the workspace, and the health of its gates — the gateway probes them through
 *      the gate's own health endpoint, the path `get_gatekeeper` already uses). A pack's
 *      requirement lists every gate of that system here, so it is met when it is `connected` with at
 *      least one gate `ok`.
 *      An admin proposal's segment is its own source (S11 AA3b-2) and names no systems; what it
 *      needs is what it wrote runs through (legacy 630; AA5 plan F5(a)): each Operation item's
 *      gate, and the gates the version each Worker item published names (`gatesWrittenThrough`,
 *      handed to the caller with the source). Its requirement lists exactly those gates of a
 *      system, so it is met only when it is `connected` and every one of them is `ok`.
 *   3. Are the packs its source builds on still installed at the version it needs? (S11 P1-F: for a
 *      pack, its version's `requires.packs` and how the workspace has each — the caller reads them,
 *      `CheckSourceRequirements`' `dependencies`.) Met when the installed version is the one named
 *      or later; a pack rolled back below it since the install fails the run.
 *
 * It passes when every item is in effect, every requirement and dependency is met, and the source
 * version is still in this deployment (without it what it needs is unknown, so the run cannot
 * pass).
 * The segment's status follows the latest run — `verified` or `verification_failed` — and the run is
 * stored in `change_segments.verification` (its `verified_at` stamped by the database) with one
 * `change_segment.verify` audit row naming who ran it and how (`trigger`: `manual` — a person asked;
 * `system` — the platform ran it right after an install, as the person who installed).
 *
 * Only the latest segment of a pack that is not rolled back is verified: an earlier one is
 * superseded (409 `change_segment_superseded`, naming the later one) — each segment of an admin
 * proposal is a source of its own (S11 AA3b-2), so it is never superseded —, a rolled back one is final
 * (409 `change_segment_rolled_back`). A run probes gates, so a segment is not verified again within
 * `CHANGE_VERIFICATION_COOLDOWN_SECONDS` of its last run (429 `change_verification_cooldown`) —
 * checked before anything is probed, and again under the segment's row lock before the run is
 * written, so two runs at once never both record (the second has probed, and writes nothing).
 *
 * Legacy 1074 (site 2; docs/kernel-transactions.md §1 (b)): no gate is probed while the segment's
 * row is locked. A run is three steps (`verifyChangeSegment`): read in a transaction of its own
 * (`prepareChangeVerification` — the checks above, and what to probe: `CheckSourceRequirements`
 * reads which gates at which addresses), probe on no connection, then lock the segment
 * (`recordChangeVerification`), check again, read what to probe again and record only when it is
 * the same as what was probed (`PreparedSourceRequirements.basis`). When it moved, nothing is
 * written and the run starts over; `VERIFY_ATTEMPTS` runs in a row that each find it moved refuse
 * 409 `change_plan_changed` (`ChangeVerificationChangedError`).
 */

export interface RequirementGateCheck {
  readonly id: string;
  readonly name: string;
  readonly health: 'ok' | 'unreachable' | 'unauthorized';
}

/** One system the source needs, as the caller found it. */
export interface RequirementCheck {
  readonly connector: string;
  readonly state: PackRequirementState;
  readonly gates: readonly RequirementGateCheck[];
}

/** One pack the source builds on (S11 P1-F), as the caller found it in the workspace. */
export interface DependencyCheck {
  readonly name: string;
  readonly minVersion: number;
  readonly status: PackInstallStatus;
  /** That pack's installed version; `null` when it is not installed or customized. */
  readonly installedVersion: number | null;
}

export interface SourceRequirements {
  /** The source version is in this deployment. */
  readonly sourceFound: boolean;
  readonly requirements: readonly RequirementCheck[];
  readonly dependencies: readonly DependencyCheck[];
}

/** A dependency is met when the pack is installed at the version it names or later (the same rule
 *  as `application/packs`' `packDependencyMet`, which this core cannot import). */
function dependencyMet(dependency: DependencyCheck): boolean {
  return (
    dependency.installedVersion !== null && dependency.installedVersion >= dependency.minVersion
  );
}

/** What a run will probe, read in a transaction (see this module's comment, legacy 1074). */
export interface PreparedSourceRequirements {
  /** Everything the probes' answers depend on — which systems, how each stands, the gates of each
   *  and the address and credential each is probed through, the packs it builds on and how each
   *  stands — as one opaque value; compared under the segment's lock. */
  readonly basis: string;
  /** Probes the gates, on no connection; each probe has its own short timeout and never throws. */
  readonly ask: () => Promise<SourceRequirements>;
}

/** Reads which systems `source` needs and how each stands now, and what to probe — probing nothing.
 *  `segmentGates`: the gates what the segment wrote runs through (`gatesWrittenThrough`) — what an
 *  admin proposal's segment needs; a pack's needs are its version's own. */
export type CheckSourceRequirements = (
  source: ChangeSource,
  segmentGates: readonly ChangeGateRef[],
) => Promise<PreparedSourceRequirements>;

/** The gates the segment's items run through, each once, in item order: an `operation_version`
 *  item's gate (the Operation it revised lives there), and the gates the version a
 *  `worker_definition_version` item published names (none for a Worker with no gates, nor when
 *  that version no longer holds what the item recorded — the item is then not in effect anyway). */
export function gatesWrittenThrough(items: readonly InspectedChangeItem[]): ChangeGateRef[] {
  const gates = new Map<string, ChangeGateRef>();
  for (const item of items) {
    if (item.record.kind === 'operation_version') {
      const { gatekeeperId, gatekeeperName } = parseStoredOperationItem(item.record).target;
      if (!gates.has(gatekeeperId))
        gates.set(gatekeeperId, { id: gatekeeperId, name: gatekeeperName });
    }
    for (const gate of item.workerGates?.after ?? []) {
      if (!gates.has(gate.id)) gates.set(gate.id, { id: gate.id, name: gate.name });
    }
  }
  return [...gates.values()];
}

/** Whether a requirement is met (see this module's comment, question 2): for an admin proposal's
 *  segment every gate it lists must answer, for a pack's one is enough. */
function requirementMet(source: ChangeSource, requirement: RequirementCheck): boolean {
  if (requirement.state !== 'connected') return false;
  return source.kind === 'admin_proposal'
    ? requirement.gates.length > 0 && requirement.gates.every((gate) => gate.health === 'ok')
    : requirement.gates.some((gate) => gate.health === 'ok');
}

const RequirementGateCheckSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    health: z.enum(['ok', 'unreachable', 'unauthorized']),
  })
  .strict();

const StoredVerificationSchema = z
  .object({
    /** Each run's own, so a run with the same result as the last still records (and stamps
     *  `verified_at`) as a run of its own. */
    runId: z.string(),
    trigger: ChangeVerificationTriggerSchema,
    verifiedBy: z.string(),
    passed: z.boolean(),
    sourceFound: z.boolean(),
    items: z.array(
      z
        .object({
          ordinal: z.number().int().positive(),
          kind: ChangeItemKindSchema,
          state: ChangeItemStateSchema,
        })
        .strict(),
    ),
    requirements: z.array(
      z
        .object({
          connector: z.string(),
          state: PackRequirementStateSchema,
          gates: z.array(RequirementGateCheckSchema),
          met: z.boolean(),
        })
        .strict(),
    ),
    /** S11 P1-F; a run recorded before it has none. */
    dependencies: z
      .array(
        z
          .object({
            name: z.string(),
            minVersion: z.number().int().positive(),
            status: PackInstallStatusSchema,
            installedVersion: z.number().int().positive().nullable(),
            met: z.boolean(),
          })
          .strict(),
      )
      .default([]),
  })
  .strict();

type StoredVerification = z.infer<typeof StoredVerificationSchema>;

/** A segment's latest run, as recorded. */
export interface ChangeVerification {
  readonly trigger: ChangeVerificationTrigger;
  readonly verifiedBy: ChangePrincipalRef;
  readonly verifiedAt: Date;
  readonly passed: boolean;
  readonly sourceFound: boolean;
  readonly items: readonly {
    readonly ordinal: number;
    readonly kind: ChangeItemKind;
    readonly state: ChangeItemState;
  }[];
  readonly requirements: readonly (RequirementCheck & { readonly met: boolean })[];
  readonly dependencies: readonly (DependencyCheck & { readonly met: boolean })[];
}

/** 409 `change_segment_superseded`: a later segment of the same source, not rolled back, is the
 *  one in effect — verify that one. Nothing was probed or written. */
export class ChangeSegmentSupersededError extends Error {
  readonly code = 'change_segment_superseded' as const;
  readonly details: { readonly supersededBy: string };
  constructor(segmentId: string, supersededBy: string) {
    super(
      `change segment ${segmentId} is superseded by segment ${supersededBy} of the same source — verify that one; nothing was checked`,
    );
    this.name = 'ChangeSegmentSupersededError';
    this.details = { supersededBy };
  }
}

/** 429 `change_verification_cooldown`: the segment was verified less than
 *  `CHANGE_VERIFICATION_COOLDOWN_SECONDS` ago. Nothing was probed or written. */
export class ChangeVerificationCooldownError extends Error {
  readonly code = 'change_verification_cooldown' as const;
  readonly details: { readonly retryAfterSeconds: number };
  constructor(segmentId: string, retryAfterSeconds: number) {
    super(
      `change segment ${segmentId} was verified less than ${CHANGE_VERIFICATION_COOLDOWN_SECONDS} seconds ago — try again in ${retryAfterSeconds} s; nothing was checked`,
    );
    this.name = 'ChangeVerificationCooldownError';
    this.details = { retryAfterSeconds };
  }
}

/** 409 `change_plan_changed`: what the run probes (the gates the segment's source needs, their
 *  addresses, the packs it builds on) moved between the probes and the write, `VERIFY_ATTEMPTS`
 *  times in a row (legacy 1074). Nothing was written; verify it again. */
export class ChangeVerificationChangedError extends Error {
  readonly code = 'change_plan_changed' as const;
  constructor(segmentId: string) {
    super(
      `what change segment ${segmentId} needs changed while it was being checked — nothing was recorded; verify it again`,
    );
    this.name = 'ChangeVerificationChangedError';
  }
}

/** Runs in a row before `ChangeVerificationChangedError`. */
export const VERIFY_ATTEMPTS = 3;

/** The latest segment of `source` that is not rolled back and was applied after `segment`, or
 *  `null`. */
async function findSupersedingSegment(
  client: PoolClient,
  workspaceId: string,
  segment: ChangeSegmentRecord,
): Promise<string | null> {
  const result = await client.query<{ id: string }>(
    `select later.id
       from change_segments later
       join change_segments this on this.workspace_id = later.workspace_id and this.id = $2
      where later.workspace_id = $1
        and this.source_kind = 'pack'
        and later.source_kind = this.source_kind and later.source_name = this.source_name
        and later.status <> 'rolled_back'
        and (later.applied_at, later.id) > (this.applied_at, this.id)
      order by later.applied_at desc, later.id desc
      limit 1`,
    [workspaceId, segment.id],
  );
  return result.rows[0]?.id ?? null;
}

/** Seconds left of the segment's cooldown, by the database's clock; 0 when none. */
async function cooldownLeft(
  client: PoolClient,
  workspaceId: string,
  segmentId: string,
): Promise<number> {
  const result = await client.query<{ left: number | null }>(
    `select ceil(extract(epoch from (verified_at + make_interval(secs => $3) - now())))::int
              as left
       from change_segments
      where workspace_id = $1 and id = $2 and verified_at is not null`,
    [workspaceId, segmentId, CHANGE_VERIFICATION_COOLDOWN_SECONDS],
  );
  return Math.max(result.rows[0]?.left ?? 0, 0);
}

export interface VerifyChangeSegmentInput {
  readonly segmentId: string;
  /** Who the run is: the person asking, or (`system`) the person who just installed. */
  readonly verifiedBy: string;
  readonly trigger: ChangeVerificationTrigger;
  /** The checker on a transaction's connection (the gateway's `sourceRequirementsChecker`). */
  readonly checkRequirements: (client: PoolClient) => CheckSourceRequirements;
}

export interface VerifiedChangeSegment {
  readonly segment: ChangeSegmentRecord;
  readonly verification: ChangeVerification;
}

/** Opens a transaction for one step of a run (the gateway's `withWorkspace` on the pool). */
export type InChangeTransaction = <T>(fn: (client: PoolClient) => Promise<T>) => Promise<T>;

/** The refusals a run makes before anything is probed, and again before it is written:
 *  `ChangeSegmentNotFoundError`, rolled back, superseded, the cooldown. `forUpdate` locks the
 *  segment's row to the end of the transaction. */
export async function checkChangeSegmentVerifiable(
  client: PoolClient,
  workspaceId: string,
  segmentId: string,
  options: { readonly forUpdate: boolean },
): Promise<ChangeSegmentRecord> {
  const segment = await loadChangeSegment(client, workspaceId, segmentId, {
    forUpdate: options.forUpdate,
  });
  if (!segment) throw new ChangeSegmentNotFoundError(segmentId);
  if (segment.status === 'rolled_back') throw new ChangeSegmentRolledBackError(segment.id);
  const supersededBy = await findSupersedingSegment(client, workspaceId, segment);
  if (supersededBy) throw new ChangeSegmentSupersededError(segment.id, supersededBy);
  const left = await cooldownLeft(client, workspaceId, segment.id);
  if (left > 0) throw new ChangeVerificationCooldownError(segment.id, left);
  return segment;
}

/** What each item is now and what the source needs, read under the caller's transaction. */
async function readVerificationInputs(
  client: PoolClient,
  workspaceId: string,
  segment: ChangeSegmentRecord,
  input: VerifyChangeSegmentInput,
) {
  const inspected = await inspectChangeSegment(client, workspaceId, segment.id);
  const items = inspected.items.map((item) => ({
    ordinal: item.record.ordinal,
    kind: item.record.kind,
    state: item.state,
  }));
  const requirements = await input.checkRequirements(client)(
    segment.source,
    gatesWrittenThrough(inspected.items),
  );
  return { items, requirements };
}

/** A run's first step (see this module's comment): the refusals, and what to probe. */
export async function prepareChangeVerification(
  client: PoolClient,
  workspaceId: string,
  input: VerifyChangeSegmentInput,
): Promise<PreparedSourceRequirements> {
  const segment = await checkChangeSegmentVerifiable(client, workspaceId, input.segmentId, {
    forUpdate: false,
  });
  return (await readVerificationInputs(client, workspaceId, segment, input)).requirements;
}

/** A run's last step (see this module's comment): under the segment's row lock, the refusals
 *  again, and the run recorded from `found` — the answers to `prepared` — when what to probe is
 *  still `prepared.basis`; `null`, writing nothing, when it moved. What each item is now is read
 *  here, under the lock. */
export async function recordChangeVerification(
  client: PoolClient,
  workspaceId: string,
  input: VerifyChangeSegmentInput,
  prepared: PreparedSourceRequirements,
  found: SourceRequirements,
): Promise<VerifiedChangeSegment | null> {
  // Locked first: two runs of one segment take turns, and the second sees the first's time.
  const segment = await checkChangeSegmentVerifiable(client, workspaceId, input.segmentId, {
    forUpdate: true,
  });
  const now = await readVerificationInputs(client, workspaceId, segment, input);
  if (now.requirements.basis !== prepared.basis) return null;
  const { items } = now;
  const requirements = found.requirements.map((requirement) => ({
    connector: requirement.connector,
    state: requirement.state,
    gates: requirement.gates.map((gate) => ({ id: gate.id, name: gate.name, health: gate.health })),
    met: requirementMet(segment.source, requirement),
  }));
  const dependencies = found.dependencies.map((dependency) => ({
    name: dependency.name,
    minVersion: dependency.minVersion,
    status: dependency.status,
    installedVersion: dependency.installedVersion,
    met: dependencyMet(dependency),
  }));
  const passed =
    found.sourceFound &&
    items.every((item) => item.state === 'in_effect') &&
    requirements.every((requirement) => requirement.met) &&
    dependencies.every((dependency) => dependency.met);
  const stored: StoredVerification = {
    runId: randomUUID(),
    trigger: input.trigger,
    verifiedBy: input.verifiedBy,
    passed,
    sourceFound: found.sourceFound,
    items,
    requirements,
    dependencies,
  };
  await client.query(
    `update change_segments set status = $3, verification = $4::jsonb
      where workspace_id = $1 and id = $2`,
    [workspaceId, segment.id, passed ? 'verified' : 'verification_failed', JSON.stringify(stored)],
  );
  await writeAudit(client, {
    workspaceId,
    actorPrincipalId: input.verifiedBy,
    action: 'change_segment.verify',
    resourceType: 'change_segment',
    resourceId: segment.id,
    payload: {
      trigger: input.trigger,
      planId: segment.planId,
      source: segment.source,
      statusBefore: segment.status,
      passed,
      sourceFound: found.sourceFound,
      items,
      requirements,
      dependencies,
    },
  });

  const after = await loadChangeSegment(client, workspaceId, segment.id);
  const verification = await loadChangeVerification(client, workspaceId, segment.id);
  if (!after || !verification) throw new Error('change-plan: the verified segment is gone');
  return { segment: after, verification };
}

/** Runs and records one verification of a segment (see this module's comment): each step in a
 *  transaction `inTransaction` opens, the probes between them on no connection.
 *  `ChangeSegmentNotFoundError` when `workspaceId` has no such segment. */
export async function verifyChangeSegment(
  inTransaction: InChangeTransaction,
  workspaceId: string,
  input: VerifyChangeSegmentInput,
): Promise<VerifiedChangeSegment> {
  for (let attempt = 0; attempt < VERIFY_ATTEMPTS; attempt += 1) {
    const prepared = await inTransaction((client) =>
      prepareChangeVerification(client, workspaceId, input),
    );
    const found = await prepared.ask();
    const recorded = await inTransaction((client) =>
      recordChangeVerification(client, workspaceId, input, prepared, found),
    );
    if (recorded) return recorded;
  }
  throw new ChangeVerificationChangedError(input.segmentId);
}

/** A segment's latest run, or `null` when it was never verified. */
export async function loadChangeVerification(
  client: PoolClient,
  workspaceId: string,
  segmentId: string,
): Promise<ChangeVerification | null> {
  const result = await client.query<{
    verification: unknown;
    verified_at: Date | null;
    verified_kind: PrincipalKind | null;
    verified_name: string | null;
  }>(
    `select s.verification, s.verified_at, p.kind as verified_kind,
            p.display_name as verified_name
       from change_segments s
       left join principals p
         on p.workspace_id = s.workspace_id and p.id::text = s.verification ->> 'verifiedBy'
      where s.workspace_id = $1 and s.id = $2`,
    [workspaceId, segmentId],
  );
  const row = result.rows[0];
  if (!row || row.verification === null || row.verified_at === null) return null;
  const stored = StoredVerificationSchema.parse(row.verification);
  if (row.verified_kind === null) {
    throw new Error(
      `change-plan: segment ${segmentId}'s verification names principal ${stored.verifiedBy}, not in this workspace`,
    );
  }
  return {
    trigger: stored.trigger,
    verifiedBy: { id: stored.verifiedBy, kind: row.verified_kind, displayName: row.verified_name },
    verifiedAt: row.verified_at,
    passed: stored.passed,
    sourceFound: stored.sourceFound,
    items: stored.items,
    requirements: stored.requirements,
    dependencies: stored.dependencies,
  };
}
