import { createHash } from 'node:crypto';
import { canonicalJson } from '@nexttime/gatekeeper-base';
import {
  ACTION_REQUEST_TRANSITIONS,
  type ActionRequestEvent,
  type ActionRequestStatus,
  type ActionTarget,
  type BlastRadius,
  type CapabilityScope,
  type PolicyDecision,
  transition,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { assertGatekeeperAttached, normalizeGateEndpoint } from '../gatekeepers/index.js';
import {
  type PolicyEvaluationResult,
  evaluate,
  hasGatekeeperScope,
  readEffectivePolicy,
  toPolicyEvaluationInput,
} from '../policy/index.js';
import { countSuspectedSecrets } from '../redaction/index.js';
import { findActionRequestByIdempotencyKey } from './reads.js';
import { recordTransition } from './transition-log.js';
import {
  ACTION_REQUEST_ROW_COLUMNS,
  ActionInDoubtError,
  type ActionRequestDbRow,
  type ActionRequestRow,
  IN_FLIGHT_ACTION_REQUEST_STATUSES,
  mapActionRequestRow,
} from './types.js';

/**
 * governance/approval/request-action: `request_action` (design doc §5.1.4, §8.1; docs/
 * development-tasks.md S2.3) — creates an ActionRequest and immediately resolves it through the
 * Policy engine (`governance/policy`).
 *
 * Transition persistence (I6, "ActionRequest 只沿转移表走"): validates the full
 * `proposed → policy_evaluated → {auto_approved|pending_approval|denied}` hop sequence against
 * `ACTION_REQUEST_TRANSITIONS` before writing anything, but persists the row with a single INSERT
 * already at its resolved status — `proposed`/`policy_evaluated` are real, representable states
 * (the DB schema allows a row to stop at either, migrations/governance/0003_action_requests.sql's
 * own header comment) but are never externally observable mid-resolution within one atomic
 * `request_action` call (no other transaction can see the row before this one commits), so
 * persisting them as separate durable rows would add write volume without adding information.
 *
 * Idempotency window (2026-10-02 review R-53, maintainer decision D-12): a key the caller did not
 * supply — `application/gateway/action-executor.ts`'s `deriveDefaultIdempotencyKey`, prefixed
 * `auto:` — dedupes only against a row that is still in flight (`IN_FLIGHT_ACTION_REQUEST_STATUSES`).
 * Once that row is terminal, a repeat is a new intent and gets a new row: a retry after `failed`,
 * `rejected` or `expired` is evaluated again, and a legitimate repeat (restart, check, restart)
 * applies again instead of replaying the first `executed` result. Any other key is explicit (the
 * caller's own `idempotencyKey`, scoped by `scopeExplicitIdempotencyKey`) and keeps its original
 * meaning: one row per key, whatever its status. migrations/governance/
 * 0014_action_request_idempotency_window.sql holds the two matching partial unique indexes.
 *
 * Idempotency race (I6/I11 concurrency hardening): the check-first read above is not itself the
 * enforcement mechanism — two concurrent `requestAction` calls sharing one `idempotencyKey` can
 * both see "no existing row" and both attempt to INSERT. The partial unique indexes
 * (`action_requests_idempotency_key_uidx` for explicit keys,
 * `action_requests_derived_idempotency_key_inflight_uidx` for derived ones) are what actually
 * prevent two rows: Postgres detects the conflict at INSERT time — the second inserter
 * blocks until the first commits or rolls back, then either proceeds (rollback) or raises
 * SQLSTATE 23505 (commit) — and 23505 aborts the rest of the *whole* transaction unless the failed
 * statement was wrapped in its own `SAVEPOINT`. So the INSERT below always runs inside one: on a
 * unique-violation on that specific index, roll back to the savepoint (restoring the caller's
 * transaction to a usable state — this function never opens its own `withWorkspace`, so leaving
 * the transaction poisoned would break every write the *caller* still has queued after this call)
 * and return the winner's row, honoring the same "a repeat call returns the existing row, no new
 * audit/outbox writes" contract as the fast-path check above.
 *
 * Business-action identity in a goal step (S11 GO3c, plan §3.1, §3.3 I-G4: "同一步骤内，同一业务动作身份
 * 至多执行一次，除非有显式、留痕的'重新执行'决定"): a request with `stepRunId` is identified by (step,
 * Gatekeeper, Operation, stable params digest) — {@link stepIdempotencyKey}, which replaces whatever
 * key the caller derived or supplied, so the same intent from a later attempt of the step (a new
 * Worker session) or from a nested child Task of it is the same identity. The newest row with that
 * identity is replayed when it is still in flight, executed (or verified), or `failed` with an
 * unknown outcome — unless its requester decided to run it again (`reexecute_decision_id`,
 * `reconcile.ts`); otherwise (it never reached the gate, was refused, rejected, expired, denied,
 * withdrawn, compensated, or re-executed) a new row is created and evaluated by the policy like any
 * other request — a person's re-execute decision never stands in for the approval. Then, before
 * anything is created, a request of the same Operation in the step whose outcome is unknown and not
 * yet reconciled refuses the call (`ActionInDoubtError`, 409): it may have run, and another call of
 * that Operation could repeat its effect. That check sees only requests already known to be
 * outcome-unknown: one still executing when another request of the same Operation (with other
 * params) is made does not hold that request back — the same as outside a goal, where requests of
 * one Operation with different params are independent. The `auto:` prefix keeps the in-flight
 * unique index as the guard against two concurrent requests of one identity; a re-executed identity
 * therefore can have more than one row, the newest deciding.
 *
 * The same rule for work that continues earlier work outside a goal (legacy 967 stage 3, W3-3d,
 * design §4.6 「执行类请求」, `continuation`): a top-level delegation that stopped near its token budget
 * with work left is continued by a new Task (`tasks.continued_from`), and what the segments before
 * it asked stands in for the step's earlier attempts — a segment being its Task and the Tasks its
 * Workers started, as in a goal a step's attempts and the Tasks they start share its identity
 * (`application/task`'s `readEarlierSegmentWorkerRuns`). The newest of those requests with the
 * same Gatekeeper, Operation and params (jsonb equality: the same canonical JSON) is given back
 * under the same conditions — in flight, executed (or verified), or outcome-unknown nobody decided
 * to run again — whatever key the caller derived or supplied; and one of them of the same Operation
 * whose outcome is unknown and not reconciled refuses the call (`ActionInDoubtError`, `scope.kind
 * 'chain'`). It reaches across segments only: within one the request is keyed as before (D-12), so
 * a Worker that asks again after its own request ran makes a new request, as it always did, and its
 * own key is looked up first — a retry of its own request in flight gets that request back even
 * when an earlier segment's request has since turned out unknown. And only while the caller's scope
 * still covers the gate: a person who can no longer act on it gets the refusal any new request gets
 * (the policy's `deny`), not what the chain asked before (N7: a continuation holds no more than its
 * person does now).
 */

export interface RequestActionInput {
  readonly gatekeeperId: string;
  readonly actionKind: string;
  readonly resourceScope?: string;
  readonly blastRadius: BlastRadius;
  /** The invoked Operation's own declared `auto_approvable` (I8 signal 1) — resolved by the
   *  caller (S2.4's Gatekeeper client, once it exists); `false` also represents "unclassified" per
   *  I17 (see `governance/policy/engine.ts`'s own doc comment). */
  readonly operationAutoApprovable: boolean;
  /** P-B1: see `PolicyEvaluationInput.mcpTrustBlocked`. */
  readonly mcpTrustBlocked?: boolean;
  readonly awaitDecision: boolean;
  readonly onBehalfOf: string;
  readonly actorRuntime: string;
  readonly idempotencyKey?: string;
  readonly parentWorkerRunId?: string;
  /** S11 GO1: the StepRun the requesting Worker's Task executes (its own attempt or a nested child
   *  Task of it) — resolved by the caller from that Task; omitted outside a goal. S11 GO3c: given,
   *  the request's identity is the step's ({@link stepIdempotencyKey}) and `idempotencyKey` is not
   *  used (this module's doc comment). */
  readonly stepRunId?: string;
  /** GO19b-2 (migrations/governance/0052): which attempt of the step the platform makes the request
   *  for — given with `stepRunId` by a request of the platform itself, and by no other. A request
   *  this call is given back keeps the attempt it was made for. */
  readonly stepAttempt?: number;
  /** Legacy 967 stage 3 (W3-3d): outside a goal, when the requesting Worker's segment continues
   *  earlier work — its Task's id (the refusal is audited against it), and the WorkerRuns of the
   *  segments before (never empty). Ignored with `stepRunId`, whose identity already spans the
   *  step's attempts. See this module's doc comment. */
  readonly continuation?: {
    readonly taskId: string;
    readonly earlierWorkerRunIds: readonly string[];
  };
  /** Legacy K: the digest of the Operation definition this request is made against
   *  (`ActionRequestRow.operationDigest`); omitted when there is none to name. */
  readonly operationDigest?: string;
  /** The Operation call's own arguments — persisted so `ActionExecutor.execute()` can `apply` them
   *  later, possibly in a different transaction/process (S2.4, migrations/governance/
   *  0004_action_request_params.sql). Defaults to `{}`. */
  readonly params?: Record<string, unknown>;
  /** S11 GO12: the one instance the call acts on (`ActionRequestRow.target`), from the published
   *  Operation's declaration and `params` (`@nexttime/shared` `actionTargetOf`); omitted (`null`)
   *  for a call on the whole Gatekeeper. Its identity must be `params`' own values — the database
   *  refuses any other (governance/0030). */
  readonly target?: ActionTarget | null;
  /** The requesting Handle's scope — `policy/engine.ts`'s coverage/`deny` check reads
   *  `resources['gatekeeper']` from this (see that module's `GATEKEEPER_RESOURCE_SCOPE_KEY` doc
   *  comment for the exact convention). */
  readonly requesterScope: CapabilityScope;
  /** S3.13 / D-16: the requester's resolved `effective.autoApproveLow`, threaded straight through
   *  to `evaluate()`'s own field of the same name — see that module's doc comment. Omitted (the
   *  default, `true` inside `evaluate()`) never narrows. */
  readonly principalAutoApproveLowEnabled?: boolean;
}

const RESOLUTION_EVENT_BY_DECISION: Record<PolicyDecision, ActionRequestEvent> = {
  allow: 'auto_approve',
  require_approval: 'require_approval',
  deny: 'deny',
};

/** D-12: the prefix `application/gateway/action-executor.ts`'s `deriveDefaultIdempotencyKey` puts
 *  on a key the caller did not supply. Must match the `like 'auto:%'` predicates in
 *  migrations/governance/0014_action_request_idempotency_window.sql. */
export const DERIVED_IDEMPOTENCY_KEY_PREFIX = 'auto:';

/** S11 GO3c: the prefix of a goal step's business-action identity ({@link stepIdempotencyKey}).
 *  Starts with {@link DERIVED_IDEMPOTENCY_KEY_PREFIX}, so the in-flight unique index of governance
 *  0014 applies to it. */
export const STEP_IDEMPOTENCY_KEY_PREFIX = `${DERIVED_IDEMPOTENCY_KEY_PREFIX}step:`;

/** S11 GO3c (plan §3.1 "业务动作身份"): the identity of a request in a goal step — (step, Gatekeeper,
 *  Operation, sha256 of the params' canonical JSON) — stored as its `idempotency_key`. */
export function stepIdempotencyKey(input: {
  readonly stepRunId: string;
  readonly gatekeeperId: string;
  readonly actionKind: string;
  readonly params?: Record<string, unknown>;
}): string {
  const digest = createHash('sha256')
    .update(canonicalJson(input.params ?? {}), 'utf8')
    .digest('hex');
  return `${STEP_IDEMPOTENCY_KEY_PREFIX}${input.stepRunId}:${input.gatekeeperId}:${input.actionKind}:${digest}`;
}

// D-12: the statuses a derived key still dedupes against (`types.ts` has the list and why).
export { IN_FLIGHT_ACTION_REQUEST_STATUSES };

const IDEMPOTENCY_KEY_CONSTRAINTS: ReadonlySet<string> = new Set([
  'action_requests_idempotency_key_uidx',
  'action_requests_derived_idempotency_key_inflight_uidx',
]);

/** Same detection pattern `application/chat/service.ts` already uses for its own partial-unique-
 *  index race (`activities_one_running_turn_per_chat_uidx`) — matches on both SQLSTATE 23505 and
 *  the specific constraint name, so an unrelated unique violation is never misread as this race. */
function isIdempotencyKeyConflict(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { code?: unknown; constraint?: unknown };
  return (
    candidate.code === '23505' &&
    typeof candidate.constraint === 'string' &&
    IDEMPOTENCY_KEY_CONSTRAINTS.has(candidate.constraint)
  );
}

/**
 * The row a call with `idempotencyKey` replays, if any. An explicit key matches its one row in any
 * status (unchanged). A derived key matches only an in-flight row (D-12) — except after losing the
 * INSERT race (`afterConflict`): the unique violation proves a concurrent in-flight row with this
 * key existed a moment ago, so the newest row with the key is the one this call collapses onto,
 * even if the winner has gone terminal since.
 */
async function findReplayableActionRequest(
  client: PoolClient,
  workspaceId: string,
  idempotencyKey: string,
  options: { readonly afterConflict: boolean },
): Promise<ActionRequestRow | null> {
  if (!idempotencyKey.startsWith(DERIVED_IDEMPOTENCY_KEY_PREFIX)) {
    return findActionRequestByIdempotencyKey(client, workspaceId, idempotencyKey);
  }
  const result = options.afterConflict
    ? await client.query<ActionRequestDbRow>(
        `select ${ACTION_REQUEST_ROW_COLUMNS} from action_requests
         where workspace_id = $1 and idempotency_key = $2
         order by requested_at desc, id desc
         limit 1`,
        [workspaceId, idempotencyKey],
      )
    : await client.query<ActionRequestDbRow>(
        `select ${ACTION_REQUEST_ROW_COLUMNS} from action_requests
         where workspace_id = $1 and idempotency_key = $2 and status = any($3::text[])
         limit 1`,
        [workspaceId, idempotencyKey, IN_FLIGHT_ACTION_REQUEST_STATUSES],
      );
  const row = result.rows[0];
  return row ? mapActionRequestRow(row) : null;
}

/** S11 GO3c: the row a request of a goal step replays — the newest with its identity, when that one
 *  is in flight, executed, or `failed` with an unknown outcome nobody decided to run again. */
async function findStepReplay(
  client: PoolClient,
  workspaceId: string,
  stepRunId: string,
  key: string,
): Promise<ActionRequestRow | null> {
  const result = await client.query<ActionRequestDbRow>(
    `select ${ACTION_REQUEST_ROW_COLUMNS} from action_requests
     where workspace_id = $1 and step_run_id = $2 and idempotency_key = $3
     order by requested_at desc, id desc
     limit 1`,
    [workspaceId, stepRunId, key],
  );
  const newest = result.rows[0] ? mapActionRequestRow(result.rows[0]) : null;
  return newest && replaysIdentity(newest) ? newest : null;
}

/** S11 GO3c: whether the newest request of a business-action identity is given back to a request
 *  of the same identity — in flight, executed (or verified), or `failed` with an unknown outcome
 *  nobody decided to run again. Otherwise a new request is made. W3-3d: the same for a chain. */
function replaysIdentity(newest: ActionRequestRow): boolean {
  return (
    IN_FLIGHT_ACTION_REQUEST_STATUSES.includes(newest.status) ||
    newest.status === 'executed' ||
    newest.status === 'verified' ||
    (newest.status === 'failed' &&
      newest.failureKind === 'outcome_unknown' &&
      newest.reexecuteDecisionId === null)
  );
}

/** Legacy 967 W3-3d: the request a continuation's request is given back — the newest its chain's
 *  earlier Tasks made with the same Gatekeeper, Operation and params, when {@link replaysIdentity}. */
async function findContinuationReplay(
  client: PoolClient,
  workspaceId: string,
  earlierWorkerRunIds: readonly string[],
  input: RequestActionInput,
): Promise<ActionRequestRow | null> {
  const result = await client.query<ActionRequestDbRow>(
    `select ${ACTION_REQUEST_ROW_COLUMNS} from action_requests
     where workspace_id = $1 and parent_worker_run_id = any($2::uuid[])
       and gatekeeper_id = $3 and action_kind = $4 and params = $5::jsonb
     order by requested_at desc, id desc
     limit 1`,
    [
      workspaceId,
      earlierWorkerRunIds,
      input.gatekeeperId,
      input.actionKind,
      JSON.stringify(input.params ?? {}),
    ],
  );
  const newest = result.rows[0] ? mapActionRequestRow(result.rows[0]) : null;
  return newest && replaysIdentity(newest) ? newest : null;
}

/** S11 GO3c (I-G4): refuses a request of an Operation the step already has an unreconciled
 *  outcome-unknown request of. */
async function assertNoActionInDoubt(
  client: PoolClient,
  workspaceId: string,
  stepRunId: string,
  input: RequestActionInput,
): Promise<void> {
  const result = await client.query<{ id: string }>(
    `select id from action_requests
     where workspace_id = $1 and step_run_id = $2 and gatekeeper_id = $3 and action_kind = $4
       and status = 'failed' and failure_kind = 'outcome_unknown' and reconciliation is null
     order by requested_at, id
     limit 1`,
    [workspaceId, stepRunId, input.gatekeeperId, input.actionKind],
  );
  const inDoubt = result.rows[0];
  if (inDoubt) throw new ActionInDoubtError({ kind: 'step', stepRunId }, inDoubt.id);
}

/** Legacy 967 W3-3d: {@link assertNoActionInDoubt} for a continuation — over the requests its
 *  chain's earlier Tasks made. */
async function assertNoContinuationActionInDoubt(
  client: PoolClient,
  workspaceId: string,
  continuation: NonNullable<RequestActionInput['continuation']>,
  input: RequestActionInput,
): Promise<void> {
  const result = await client.query<{ id: string }>(
    `select id from action_requests
     where workspace_id = $1 and parent_worker_run_id = any($2::uuid[])
       and gatekeeper_id = $3 and action_kind = $4
       and status = 'failed' and failure_kind = 'outcome_unknown' and reconciliation is null
     order by requested_at, id
     limit 1`,
    [workspaceId, continuation.earlierWorkerRunIds, input.gatekeeperId, input.actionKind],
  );
  const inDoubt = result.rows[0];
  if (inDoubt) {
    throw new ActionInDoubtError({ kind: 'chain', taskId: continuation.taskId }, inDoubt.id);
  }
}

/**
 * Legacy 701, I-GA3: the address a new request of `gatekeeperId` is bound to — the one address it
 * may run at. Read under the self connection's `check` lock, which an approved address change
 * holds as `change` from before it counts the gate's unbound requests until it commits: either the
 * change waits for this transaction (and counts this request), or it committed before this read
 * (and this request is bound to the new address). Without the lock a request could read the old
 * state after the count and commit before the move (#1156 review, P2).
 *
 * A self-connected gate: the address as its self connection keys it, or — a self connection
 * recorded before addresses were keyed (core 0045's backfill left the key NULL) — the Gatekeeper
 * Object's own endpoint in the same spelling (I-GA1: the key is that endpoint, normalized), so only
 * requests made before governance 0044 stay unbound. A catalog gate (no self connection): its
 * address is the platform instance's and never moves here — `null`.
 *
 * C-011: refused when the workspace has the gate detached. The call's own check said it was attached
 * (`operationPlatformStatus`); this one holds until the request commits, so a detach either sees the
 * request and rejects it, or is seen here.
 */
async function gateEndpointBinding(
  client: PoolClient,
  workspaceId: string,
  gatekeeperId: string,
): Promise<string | null> {
  await assertGatekeeperAttached(client, workspaceId, gatekeeperId);
  const result = await client.query<{ endpoint_key: string | null; endpoint: string | null }>(
    `select s.endpoint_key, o.properties ->> 'endpoint' as endpoint
       from workspace_self_connections s
       left join objects o
         on o.workspace_id = s.workspace_id and o.id = s.gatekeeper_object_id
        and o.object_type = 'Gatekeeper'
      where s.workspace_id = $1 and s.gatekeeper_object_id = $2`,
    [workspaceId, gatekeeperId],
  );
  const row = result.rows[0];
  if (!row) return null;
  if (row.endpoint_key !== null) return row.endpoint_key;
  return row.endpoint ? normalizeGateEndpoint(row.endpoint) : null;
}

async function insertActionRequestRow(
  client: PoolClient,
  workspaceId: string,
  input: RequestActionInput,
  finalStatus: ActionRequestStatus,
  policyDecision: PolicyDecision,
  requesterCanApprove: boolean,
  gateEndpointKey: string | null,
): Promise<ActionRequestRow> {
  const result = await client.query<ActionRequestDbRow>(
    `insert into action_requests (
       workspace_id, status, gatekeeper_id, action_kind, resource_scope, blast_radius,
       policy_decision, await_decision, on_behalf_of, parent_worker_run_id, actor_runtime,
       idempotency_key, params, requester_can_approve, operation_digest, step_run_id, target,
       gate_endpoint_key, step_attempt
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15, $16, $17::jsonb,
       $18, $19)
     returning ${ACTION_REQUEST_ROW_COLUMNS}`,
    [
      workspaceId,
      finalStatus,
      input.gatekeeperId,
      input.actionKind,
      input.resourceScope ?? null,
      input.blastRadius,
      policyDecision,
      input.awaitDecision,
      input.onBehalfOf,
      input.parentWorkerRunId ?? null,
      input.actorRuntime,
      input.idempotencyKey ?? null,
      JSON.stringify(input.params ?? {}),
      requesterCanApprove,
      input.operationDigest ?? null,
      input.stepRunId ?? null,
      input.target ? JSON.stringify(input.target) : null,
      gateEndpointKey,
      input.stepAttempt ?? null,
    ],
  );
  const row = result.rows[0];
  if (!row) throw new Error('requestAction: INSERT ... RETURNING produced no row');
  return mapActionRequestRow(row);
}

/** What the rules in force say of the request `input` describes — {@link requestAction} resolves it
 *  by this, and a goal's plan is told of it before there is a request (GO19b,
 *  `application/gates`' `foreseeOperationRequest`). Only reads. */
export async function evaluateRequest(
  client: PoolClient,
  workspaceId: string,
  input: Pick<
    RequestActionInput,
    | 'gatekeeperId'
    | 'actionKind'
    | 'blastRadius'
    | 'operationAutoApprovable'
    | 'mcpTrustBlocked'
    | 'params'
    | 'operationDigest'
    | 'requesterScope'
    | 'principalAutoApproveLowEnabled'
  >,
): Promise<PolicyEvaluationResult> {
  // R-20 / D-15: the rule for this gate's action kind, and the workspace-wide one.
  const policy = await readEffectivePolicy(
    client,
    workspaceId,
    input.gatekeeperId,
    input.actionKind,
  );
  return evaluate({
    gatekeeperId: input.gatekeeperId,
    blastRadius: input.blastRadius,
    operationAutoApprovable: input.operationAutoApprovable,
    mcpTrustBlocked: input.mcpTrustBlocked,
    paramsCarrySuspectedSecrets:
      countSuspectedSecrets(input.params ?? {}, { secretFields: true }) > 0,
    // Legacy 218: an "always allow" applies only to the definition it was given for.
    ...toPolicyEvaluationInput(policy, {
      operationDigest: input.operationDigest,
      blastRadius: input.blastRadius,
    }),
    requesterScope: input.requesterScope,
    principalAutoApproveLowEnabled: input.principalAutoApproveLowEnabled,
  });
}

/**
 * Idempotent: a repeat call with the same `idempotencyKey` returns the existing row unchanged — no
 * new insert, no new audit/outbox writes (a true no-op replay, not merely "the same resulting
 * state"), whether the duplicate is detected by the fast-path read or by the INSERT's own unique
 * violation (concurrent callers — see this module's own doc comment). For a derived key that holds
 * only while the existing row is in flight (D-12, this module's own doc comment). I18 quota checks
 * (§8.1 "policy + 配额(I18)") are S2.7 scope, not performed here.
 */
export async function requestAction(
  client: PoolClient,
  workspaceId: string,
  requested: RequestActionInput,
): Promise<ActionRequestRow> {
  const input: RequestActionInput = requested.stepRunId
    ? {
        ...requested,
        idempotencyKey: stepIdempotencyKey({ ...requested, stepRunId: requested.stepRunId }),
      }
    : requested;
  if (input.stepRunId && input.idempotencyKey) {
    const replay = await findStepReplay(client, workspaceId, input.stepRunId, input.idempotencyKey);
    if (replay) return replay;
    await assertNoActionInDoubt(client, workspaceId, input.stepRunId, input);
  } else {
    // D-12 first: the caller's own key (scoped to its session) never reaches another segment.
    if (input.idempotencyKey) {
      const existing = await findReplayableActionRequest(
        client,
        workspaceId,
        input.idempotencyKey,
        { afterConflict: false },
      );
      if (existing) return existing;
    }
    const continuation = input.continuation;
    if (
      continuation &&
      continuation.earlierWorkerRunIds.length > 0 &&
      hasGatekeeperScope(input.requesterScope, input.gatekeeperId)
    ) {
      const replay = await findContinuationReplay(
        client,
        workspaceId,
        continuation.earlierWorkerRunIds,
        input,
      );
      if (replay) return replay;
      await assertNoContinuationActionInDoubt(client, workspaceId, continuation, input);
    }
  }

  const evaluation = await evaluateRequest(client, workspaceId, input);

  // I6: validate the full hop sequence against the shared transition table before writing
  // anything. `transition()` throws IllegalTransition if either edge is missing — it never is,
  // for any PolicyDecision, but this keeps the state machine authoritative rather than this
  // function's own lookup table.
  transition(ACTION_REQUEST_TRANSITIONS, 'proposed', 'evaluate_policy');
  const finalStatus = transition(
    ACTION_REQUEST_TRANSITIONS,
    'policy_evaluated',
    RESOLUTION_EVENT_BY_DECISION[evaluation.decision],
  );

  const gateEndpointKey = await gateEndpointBinding(client, workspaceId, input.gatekeeperId);
  let mapped: ActionRequestRow;
  if (input.idempotencyKey) {
    await client.query('SAVEPOINT request_action_insert');
    try {
      mapped = await insertActionRequestRow(
        client,
        workspaceId,
        input,
        finalStatus,
        evaluation.decision,
        evaluation.requesterCanApprove,
        gateEndpointKey,
      );
      await client.query('RELEASE SAVEPOINT request_action_insert');
    } catch (err) {
      if (!isIdempotencyKeyConflict(err)) throw err;
      await client.query('ROLLBACK TO SAVEPOINT request_action_insert');
      const existing = await findReplayableActionRequest(
        client,
        workspaceId,
        input.idempotencyKey,
        { afterConflict: true },
      );
      // The unique violation means a row with this key exists (or existed a moment ago, within
      // the same still-committed transaction) — not finding it now would mean the winner rolled
      // back after all, which contradicts a *committed* conflicting row ever having existed. Fail
      // loudly rather than silently swallowing that impossible case.
      if (!existing) throw err;
      return existing;
    }
  } else {
    mapped = await insertActionRequestRow(
      client,
      workspaceId,
      input,
      finalStatus,
      evaluation.decision,
      evaluation.requesterCanApprove,
      gateEndpointKey,
    );
  }

  await recordTransition(client, workspaceId, {
    actorPrincipalId: input.onBehalfOf,
    action: 'action_request.request',
    actionRequestId: mapped.id,
    resultingStatus: finalStatus,
    pendingApprovalFanout: {
      gatekeeperId: input.gatekeeperId,
      actionKind: input.actionKind,
      resourceScope: input.resourceScope ?? null,
    },
    // No WorkerRun to tell it by: what the platform asked for itself, its record says so.
    ...(input.stepAttempt !== undefined
      ? {
          extraAuditPayload: {
            actorRuntime: input.actorRuntime,
            stepRunId: input.stepRunId,
            stepAttempt: input.stepAttempt,
          },
        }
      : {}),
  });

  return mapped;
}
