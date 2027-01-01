import { ACTION_REQUEST_EDGES } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { adminAgentTurnSql } from '../epistemic/index.js';
import { OUTBOX_MAX_ATTEMPTS } from '../outbox/index.js';
import {
  DEFAULT_GOAL_BUDGET_GRACE_MS,
  checkIG1,
  checkIG2,
  checkIG5,
  checkIG6,
  checkIG9,
  checkIG10,
  checkIG11,
  checkIG12,
  checkIG15,
  checkIG17,
  checkIG18,
  checkIG19,
} from './goal-invariant-checks.js';

/**
 * substrate/audit/invariant-checks: periodic, read-only, cross-workspace scans for the design
 * doc's own invariant list (§5.4 I1–I16; docs/development-tasks.md S3.8 "不变量监控与混沌").
 *
 * **Scope and posture.** Every check here is a *monitor*, not an enforcement mechanism — I1–I16's
 * real enforcement is the DB constraint/trigger or application code cited in each invariant's own
 * "机制" column (§5.4); this module exists to catch the case where that mechanism itself regresses
 * (a migration drops a trigger, a code path forgets to call the right helper) or where the
 * invariant is enforced entirely in application code with no DB-level backstop at all, and so has
 * no independent check *except* one written here. A check reading `violations: 0` on every tick
 * therefore does not mean "this invariant is unimportant" — several (I4, I7, I12, I13) are checks
 * the DB is already expected to make structurally impossible to violate; they exist as defense in
 * depth, not because a violation is expected.
 *
 * **Cross-workspace, admin-mode reads.** Every query here scans the whole database, not one
 * workspace — invariants are global properties of the schema, and the scheduler
 * (`packages/kernel/src/index.ts`) runs this on a timer, not per-request. Connections are taken
 * directly off a `MinimalPool` (declared locally, mirroring `governance/approval/execution.ts`'s
 * own `MinimalPool` — substrate must not depend on `adapters/db`, §7.10 six-layer rule), never
 * through `withWorkspace()`: the compose Postgres login role is a superuser and bypasses RLS by
 * design for exactly this kind of admin/monitoring scan (`adapters/db/pool.ts`'s own doc comment).
 *
 * **Why raw SQL against tables this module does not "own".** `substrate/audit` owns
 * `audit_records` (writer.ts's own doc comment: "other modules must not query its table
 * directly") — that rule is about *write-path coordination* between modules that both need to
 * change the same data; it is not a statement that nothing outside `audit_records` may ever be
 * *read*. An invariant checker's entire job is to independently verify properties that span
 * tables several different modules own (`action_requests` — governance/approval;
 * `capability_handles` — governance/capability; `links`/`activities` — this package's own graph
 * substrate) without trusting any one of those modules' own write path to have gotten it right —
 * trusting the write path is exactly the failure mode this module exists to catch. Every query
 * below is therefore plain SQL against table names, never an import of another module's internal
 * `src/` file (dependency-cruiser's layer rules are import-based and see none of this; the
 * boundary respected here is a documented, deliberate one, not a mechanical one).
 *
 * ## I1–I16 → check mapping
 *
 * | # | Invariant (§5.4, gloss) | DB-checkable here? | Query / reason |
 * |---|--------------------------|---------------------|-----------------|
 * | I1 | every business-table row has non-null `workspace_id` | No | Every such column is a `NOT NULL` in a composite `(workspace_id, id)` primary key (core/0002_substrate.sql's own doc comment: "impossible at the data layer"). A row violating this cannot exist to be scanned for — there is nothing to query. |
 * | I2 | a `links` row's `link_type` respects that LinkType's declared `domain`/`range` | No | Domain/range live in an ontology definition — the platform meta-ontology YAML (`substrate/ontology/loader.ts`, off-limits to this task) for meta-Links, or a workspace's published `ontology_versions.definition` for domain Links — resolved against `objects.object_type` by the graph write path (S1.2), not by any DB trigger (verified: no `check`/trigger in the migrations enforces this). Reproducing that resolution here would duplicate `substrate/ontology`'s own logic outside the module that owns it, for a module this task is explicitly not allowed to touch. |
 * | I3 | a `links` row has non-null `activity_id`/`asserted_by`/`recorded_at` | No | `NOT NULL` columns (core/0002_substrate.sql) — same structural argument as I1. |
 * | I4 | a recorded `links` row's content is append-only | Yes | `checkI4` — verifies the two enforcing triggers (`links_immutable_content`, `links_immutable_delete`) are present and enabled in `pg_trigger`. The triggers themselves make a real breach unrepresentable in the table; this check watches the mechanism, not the (unreachable) violation. |
 * | I5 | cross-source inconsistency → Conflict; same-source change → supersede | No | The same-source/cross-source branch is decided by comparing `source_id` at write time (S1.2's assert path) — `links` has no `source_id` column (only `activity_id`; the chain to a Source runs through Observation, which a Fact does not reference either). A "two active edges, no Conflict row" scan would conflate legitimate multi-edges with real breaches without replicating that same source comparison outside its owning module — documented gap, not approximated (same posture `get_operation_stats`'s own capability-registry doc comment already takes for its own audit-query gap). |
 * | I6 | an ActionRequest only ever moves along `ACTION_REQUEST_TRANSITIONS`' edges | Yes | `checkI6` — every `action_request.*` transition writes an AuditRecord carrying `resultingStatus` (`transition-log.ts`'s `recordTransition`, called from every mutator in `governance/approval`); consecutive rows for the same ActionRequest are compared against `@nexttime/shared`'s `ACTION_REQUEST_EDGES`, in `created_at` order — and, among rows one transaction wrote (they share its `now()`), in lifecycle order (`ACTION_REQUEST_STATUS_DEPTH`), so a request approved, started and failed in one transaction is not read in the random order of its audit ids. Only rows carrying `resultingStatus` are transitions: an annotation of a request — no `resultingStatus` (`action_request.release`, S11 GO3b; `action_request.reconcile` / `.reexecute`, GO3c) or one restating the status the row already has (`action_request.outcome_in_doubt`, legacy 287: `executing` stays `executing`) — is neither compared nor allowed to stand between two transitions (no edge is a self-loop, so a pair with the same status is never a transition). The very first recorded status per ActionRequest (row creation collapses `proposed → policy_evaluated → X` into one write, `request-action.ts`'s own `insertActionRequestRow`) has no predecessor to compare and is not independently re-validated here — that set of legal *initial* statuses is `governance/approval`'s own code-level contract. |
 * | I7 | execution requires a recorded, non-deny Policy decision | Yes | `checkI7` — mirrors the three `action_requests` CHECK constraints (governance/0003_action_requests.sql) that already make this structurally unrepresentable; defense in depth, expected to always read zero. |
 * | I8 | auto-approval requires both the Operation's own `auto_approvable` and the workspace policy rule | No | The Operation's current `auto_approvable` lives on a graph Object (`governance/gatekeepers`'s own projection), not as a column this module can join to without depending on that module's schema assumptions; the workspace rule is `policies.auto_approve`. Reconstructing "was the *double* signal actually satisfied at decision time" would require replicating `governance/policy/engine.ts`'s own evaluation outside the module that owns it. |
 * | I9 | no agent/kernel process holds an external credential | No | Process/environment-level (container env vars), not a database fact — nothing in Postgres represents this either way. |
 * | I10 | agent egress only via the proxy | No | Network/routing-level (no direct route from an agent container; proxy allow/deny) — outside anything a database query can observe. |
 * | I11 | every governed transition writes an AuditRecord in the same transaction | Yes | `checkI11` — a representative, not exhaustive, check: every `action_requests` row past `proposed` must have at least one `audit_records` row with `resource_type = 'action_request'` and matching `resource_id` (the shape `transition-log.ts`'s `recordTransition` always writes). Exhaustive coverage would mean one such check per governed table in the system — out of this task's bounded scope; ActionRequest is the invariant's own table-level example (§5.3 item 3: "已执行的 ActionRequest 没有 Policy 决策记录"). |
 * | I12 | a published OntologyVersion/WorkerDefinition is immutable | Yes | `checkI12` — same trigger-presence posture as I4: verifies `ontology_versions_immutable_definition` and `worker_definitions_immutable_published` are present and enabled. |
 * | I13 | `on_behalf_of` only from a Handle; a child Handle inherits from its parent | Yes | `checkI13` — for every `capability_handles` row with a `parent_jti`, its `on_behalf_of` must equal its parent's and its `expires_at` must not exceed its parent's. Correction from an earlier draft of this table (caught by CI's real-Postgres run, not reproducible in this task's own local environment): `governance/0001_capability_handles.sql`'s own `before update` trigger only blocks `on_behalf_of` from changing *after* issuance, but a separate, later migration — `governance/0008_capability_handle_inheritance.sql`'s `capability_handles_inheritance`, `before insert` — already enforces both of this check's own conditions at write time (a session-mismatch or parent-mismatch `on_behalf_of`, or an `expires_at` exceeding the parent's, is rejected on `INSERT`, not just blocked from being changed afterward). This check is therefore defense in depth like I4/I7/I12, not an independent backstop over an unenforced rule — kept anyway because a trigger-presence check alone would not catch the trigger's own *logic* regressing (e.g. a future edit flips the comparison), only its absence. |
 * | I14 | an approver must hold the `action_kind × resource_scope` they approved | Yes | `checkI14` — for every `approved` ActionRequest, the deciding Principal (via its Approval `decisions` row) must either be `owner` or have held a matching active `capability_grants` row *at `decided_at`* (compared against that row's own `created_at`/`revoked_at`/`expires_at` window, not "is it still active now" — a grant legitimately revoked after a valid approval must not read as a violation). Mirrors `governance/approval/reads.ts`'s own `approverHasScope`/`listPendingForApprover` matching logic. |
 * | I15 | an entry container's working directory/pi dir is mounted only to that user's own entry container | No | Container/filesystem mount-level (`worker-supervisor`'s own spawn spec) — no database representation of what is bind-mounted where. |
 * | I16 | a platform meta-ontology object may only be **published** over the human channel | Yes | `checkI16` — every `audit_records` row whose `action` is one of the five `publish_*` meta-ontology capabilities (`publish_ontology_version`/`publish_operation`/`publish_skill`/`publish_procedure`/`publish_worker_definition`) must carry `payload.channel = 'human'` (the shape `dispatch.ts` always writes). Every one of those five is already registered `channel: 'human'` (so `authorizeCapabilityCall` should refuse a Handle-channel call before a handler — let alone this audit write — is ever reached); this is an independent, DB-level backstop for that registry-level rule, not a re-check of something else already blocks structurally. The companion "Handle 通道只能写对提议者私有的草稿" half of I16 is not covered — it needs the object's `proposed_by` at call time, which the audit payload does not carry, and is left as a documented gap. |
 *
 * ## Beyond I1–I16 — operational-health checks
 *
 * Two extra checks the task brief names by example, tied to design doc §13 (故障恢复) rather than
 * a specific numbered invariant — both DB-enforced already (a partial unique index; the outbox's
 * own "replay anything undispatched" contract), included the same "defense in depth against the
 * mechanism regressing" way I4/I12 are:
 *
 * - `ops.one_running_turn` — at most one `agent_turn` row per `(workspace_id, chat_id)` may be
 *   `running` or `queued` at once, and at most one per person and agent (entry or admin) `running`
 *   (core/0072_turn_queue.sql's `activities_one_open_turn_per_chat_uidx` and
 *   `activities_one_running_turn_per_agent_uidx` partial unique indexes).
 * - `ops.turn_queue_stuck` (legacy 1180) — a person's agent with Turns `queued`, none `running`, and
 *   nothing begun for longer than a threshold (default 5 minutes). The next one starts as soon as
 *   the one before it ends, and a sweep looks every 15 seconds: this long means no agent-host is
 *   connected, or the queue itself is not moving.
 * - `ops.outbox_stuck` — an `outbox` row with `dispatched_at is null` older than a configurable
 *   threshold (default 30 minutes) — §13 "outbox 派发器崩溃 ... 消费者幂等" assumes the dispatcher
 *   eventually catches up; a row stuck well past that is a live symptom worth alerting on. Each
 *   sample entry carries the row's attempt count, and dead-lettered rows (attempts at the
 *   dispatcher's cap, `OUTBOX_MAX_ATTEMPTS`: never tried again) come first, marked as such — the
 *   ones an operator has to replay by hand, apart from rows still being retried (legacy 1068).
 * - `ops.collector_silent` (S6, docs/STATUS.md leftover 41 後半; docs/console-completion-plan.md
 *   §8 "采集器与外部运行时的连续 401 / 非零错误进 /internal/metrics") — a Source owned by a `service`
 *   Principal (a collector, an external runtime) in an active `standard` workspace that has
 *   observed at least once but not within a configurable threshold (default 2 hours ≈ eight
 *   15-minute collector cycles). The kernel cannot hear a collector whose Handle it rejects (a 401
 *   leaves no row anywhere), so the honest DB-side signal is the *silence* that follows: the
 *   collector that spent a week 401-ing against a disabled acceptance workspace would have read
 *   here as one silent production Source. Ephemeral and disabled workspaces are excluded —
 *   their Sources are expected to go quiet. leftover 62: a Source whose owner Principal holds no
 *   active Handle is also excluded — an old/retired/superseded Source can never observe again
 *   regardless of how long it stays silent (see `checkCollectorSilent`'s own doc comment).
 *
 * ## Legacy 701 — I-GA1
 *
 * A self-connected gate moved by an approved address change is at the address that change moved
 * it to — the Gatekeeper Object's address and its self connection's key alike (`checkIGA1`).
 *
 * ## S11 goal execution — I-G1, I-G2, I-G5, I-G6, I-G9, GO19's I-G10 to I-G12, I-G15, RS3's I-G17 to I-G19
 *
 * docs/goal-orchestration-and-admin-agent-plan-2026-10-16.md §3.3, in `goal-invariant-checks.ts`
 * (its doc comment has the conditions each one counts): one Task per StepRun attempt (I-G1); only
 * steps of the current plan revision advance (I-G2); a GoalRun's outcome rests on its
 * verification or on its requester's word, and a step with acceptance checks succeeds only on them
 * (I-G5, S11 GO4a, GO4b); a GoalRun stays within its budget or
 * pauses (I-G6, with a grace period — default 10 minutes, `goalBudgetGraceMs`); only a live step
 * of a live GoalRun raises actions and has them run (I-G9). I-G3/I-G4/I-G7/I-G8 are enforced where
 * their mechanism lives (a DB trigger for I-G3's base revision; GO2–GO4 code for the rest).
 * docs/procedure-steps-in-goals-design-2026-12-22.md §6: only a Worker's step has Tasks (I-G10);
 * the platform requests an action only for an operation step its goal's requester confirmed, as
 * confirmed (I-G11), once per attempt, and that step succeeds only once the action ran (I-G12);
 * and an approval step moves only on what a person who may decide it answered (I-G15).
 * docs/goal-refutation-design-2026-12-23.md §3.2: a refutation is of an achieved goal (I-G17),
 * given and withdrawn by its requester alone (I-G18), and only ever added (I-G19).
 *
 * ## Handle revocation — I-H1
 *
 * Legacy 699 / 707: a revoked session has no valid Handle (`revoked_at is null and expires_at >
 * now()`). Enforced by governance 0042 — the `sessions_revoked_revokes_handles` trigger revokes a
 * session's Handles when it is revoked, and the insert trigger refuses a Handle under a revoked
 * session. `checkIH1` is the monitor: it reads non-zero if the trigger is dropped or stops reaching
 * rows (it is a `security definer` function and `capability_handles` must never FORCE row level
 * security, which would hide every row from it).
 *
 * ## Handle authority — I-H2
 *
 * Legacy 702: a disabled workspace, user or Principal has no valid Handle acting for it. Enforced
 * by governance 0043 — every disable revokes the sessions acting for it (and 0042 their Handles),
 * and every issuer re-checks the authority under the advisory locks every writer takes. `checkIH2`
 * is the monitor: non-zero means a disable missed a session, or a Handle was issued past one.
 */

export interface InvariantCheckResult {
  readonly invariant: string;
  readonly violations: number;
  /** Up to {@link SAMPLE_LIMIT} human-readable identifiers of violating rows — never the full set
   *  (this is a log/metrics line, not a data dump). */
  readonly sample: readonly string[];
}

/** The latest run's results and when it ran (`null` before the first) — what the kernel keeps
 *  between runs (`InvariantMetricsStore`, packages/kernel/src/index.ts). */
export interface InvariantMetricsSnapshot {
  readonly results: readonly InvariantCheckResult[];
  readonly lastRunAt: Date | null;
}

/** Minimal `pg.Pool`-shaped port, declared locally rather than imported from `adapters/db/pool.ts`
 *  so this module never crosses the substrate→adapters layer boundary (§7.10) — exactly the same
 *  reasoning `governance/approval/execution.ts`'s own `MinimalPool` gives for itself. */
export interface MinimalPool {
  connect(): Promise<PoolClient>;
}

export interface RunInvariantChecksOptions {
  /** `ops.outbox_stuck`'s staleness threshold. Default {@link DEFAULT_OUTBOX_STUCK_THRESHOLD_MS}
   *  (30 minutes). */
  readonly outboxStuckThresholdMs?: number;
  /** `ops.turn_queue_stuck`'s threshold. Default {@link DEFAULT_TURN_QUEUE_STUCK_THRESHOLD_MS}
   *  (5 minutes). */
  readonly turnQueueStuckThresholdMs?: number;
  /** `ops.collector_silent`'s silence threshold. Default
   *  {@link DEFAULT_COLLECTOR_SILENCE_THRESHOLD_MS} (2 hours). */
  readonly collectorSilenceThresholdMs?: number;
  /** I-G6's grace period before an over-budget running GoalRun counts. Default
   *  {@link DEFAULT_GOAL_BUDGET_GRACE_MS} (10 minutes). */
  readonly goalBudgetGraceMs?: number;
}

/** Each check reports its full violation count and the first `SAMPLE_LIMIT` rows. Every sampled
 *  query has an ORDER BY ending in a unique key, so the sample is the same rows on every run:
 *  newest first for a violation (the one an operator just caused), oldest first for something
 *  stuck (the one stuck longest). Without it the sample was whatever the heap returned. */
const SAMPLE_LIMIT = 5;

// -------------------------------------------------------------------------------------------
// Shared helper — trigger-presence checks (I4, I12).
// -------------------------------------------------------------------------------------------

interface ExpectedTrigger {
  readonly table: string;
  readonly trigger: string;
}

/** A trigger counts as present only while it fires in an ordinary session: `pg_trigger.tgenabled`
 *  `'O'` (origin) or `'A'` (always). `'D'` is disabled, and `'R'` (`ENABLE REPLICA TRIGGER`) fires
 *  only under `session_replication_role = replica` — off for every kernel write path. */
async function checkTriggersPresent(
  client: PoolClient,
  invariant: string,
  expected: readonly ExpectedTrigger[],
): Promise<InvariantCheckResult> {
  const missing: string[] = [];
  for (const { table, trigger } of expected) {
    const result = await client.query<{ tgenabled: string }>(
      `select tgenabled from pg_trigger
       where tgrelid = $1::regclass and tgname = $2 and not tgisinternal`,
      [table, trigger],
    );
    const row = result.rows[0];
    if (!row || (row.tgenabled !== 'O' && row.tgenabled !== 'A')) {
      missing.push(`${table}.${trigger}`);
    }
  }
  return { invariant, violations: missing.length, sample: missing.slice(0, SAMPLE_LIMIT) };
}

async function checkI4(client: PoolClient): Promise<InvariantCheckResult> {
  return checkTriggersPresent(client, 'I4', [
    { table: 'links', trigger: 'links_immutable_content' },
    { table: 'links', trigger: 'links_immutable_delete' },
  ]);
}

async function checkI12(client: PoolClient): Promise<InvariantCheckResult> {
  return checkTriggersPresent(client, 'I12', [
    { table: 'ontology_versions', trigger: 'ontology_versions_immutable_definition' },
    { table: 'worker_definitions', trigger: 'worker_definitions_immutable_published' },
  ]);
}

// -------------------------------------------------------------------------------------------
// I6 — ActionRequest transition legality, derived from its own audit trail.
// -------------------------------------------------------------------------------------------

interface TransitionAuditRow {
  workspace_id: string;
  action_request_id: string;
  from_status: string | null;
  to_status: string | null;
}

const VALID_ACTION_REQUEST_EDGES = new Set(
  ACTION_REQUEST_EDGES.map((edge) => `${edge.from}->${edge.to}`),
);

/** Each status's depth in the ActionRequest lifecycle (the longest path to it over
 *  `ACTION_REQUEST_EDGES`, which has no cycle): every legal edge goes to a deeper status. Rows a
 *  transaction writes share its `now()` as `created_at`, so their order there is not recorded —
 *  an approval, its execution's start and its failure, written together, would otherwise be
 *  compared in the random order of their ids and read as illegal edges. Ordered by depth within
 *  one `created_at`, a legal path is compared as the path it is, and an edge that skips a status
 *  or joins two siblings stays illegal in any order. What one transaction's rows cannot show is
 *  their order: one that wrote a backward step (`executing` then `approved`) or came back to a
 *  status it had left reads as the forward path — as it read under the ids, by luck. Across
 *  `created_at` values the order is the recorded one, and a step back is a violation. */
export const ACTION_REQUEST_STATUS_DEPTH: Readonly<Record<string, number>> = (() => {
  const depth: Record<string, number> = {};
  for (const edge of ACTION_REQUEST_EDGES) depth[edge.from] ??= 0;
  for (let pass = 0; pass < ACTION_REQUEST_EDGES.length; pass += 1) {
    for (const edge of ACTION_REQUEST_EDGES) {
      depth[edge.to] = Math.max(depth[edge.to] ?? 0, (depth[edge.from] ?? 0) + 1);
    }
  }
  return depth;
})();

async function checkI6(client: PoolClient): Promise<InvariantCheckResult> {
  const result = await client.query<TransitionAuditRow>(
    `with transitions as (
       select workspace_id,
              id as audit_id,
              created_at,
              resource_id as action_request_id,
              payload ->> 'resultingStatus' as to_status,
              lag(payload ->> 'resultingStatus') over (
                partition by workspace_id, resource_id
                order by created_at, ($1::jsonb ->> (payload ->> 'resultingStatus'))::int, id
              ) as from_status
       from audit_records
       where resource_type = 'action_request'
         and action like 'action_request.%'
         and resource_id is not null
         and payload ? 'resultingStatus'
     )
     select workspace_id, action_request_id, from_status, to_status
     from transitions
     where from_status is not null
       and from_status <> to_status
     order by created_at desc, audit_id desc`,
    [JSON.stringify(ACTION_REQUEST_STATUS_DEPTH)],
  );

  const violations = result.rows.filter(
    (row) => !VALID_ACTION_REQUEST_EDGES.has(`${row.from_status}->${row.to_status}`),
  );
  return {
    invariant: 'I6',
    violations: violations.length,
    sample: violations
      .slice(0, SAMPLE_LIMIT)
      .map(
        (row) =>
          `${row.workspace_id}:${row.action_request_id} ${row.from_status}->${row.to_status}`,
      ),
  };
}

// -------------------------------------------------------------------------------------------
// I7 — defense-in-depth mirror of governance/0003_action_requests.sql's own CHECK constraints.
// -------------------------------------------------------------------------------------------

async function checkI7(client: PoolClient): Promise<InvariantCheckResult> {
  const result = await client.query<{ workspace_id: string; id: string }>(
    `select workspace_id, id
     from action_requests
     where (status <> 'proposed' and policy_decision is null)
        or (
          status in ('executing', 'executed', 'verified', 'compensated')
          and (
            policy_decision is null
            or policy_decision = 'deny'
            or (policy_decision = 'require_approval' and approval_decision_id is null)
          )
        )
        or (status in ('approved', 'rejected') and approval_decision_id is null)
     order by requested_at desc, id desc`,
  );
  return {
    invariant: 'I7',
    violations: result.rows.length,
    sample: result.rows.slice(0, SAMPLE_LIMIT).map((row) => `${row.workspace_id}:${row.id}`),
  };
}

// -------------------------------------------------------------------------------------------
// I11 — a representative governed-transition table (ActionRequest) always has a matching audit
// trail. See the module doc comment's own "exhaustive vs. representative" note.
// -------------------------------------------------------------------------------------------

async function checkI11(client: PoolClient): Promise<InvariantCheckResult> {
  const result = await client.query<{ workspace_id: string; id: string }>(
    `select ar.workspace_id, ar.id
     from action_requests ar
     where ar.status <> 'proposed'
       and not exists (
         select 1 from audit_records au
         where au.workspace_id = ar.workspace_id
           and au.resource_type = 'action_request'
           and au.resource_id = ar.id
       )
     order by ar.requested_at desc, ar.id desc`,
  );
  return {
    invariant: 'I11',
    violations: result.rows.length,
    sample: result.rows.slice(0, SAMPLE_LIMIT).map((row) => `${row.workspace_id}:${row.id}`),
  };
}

// -------------------------------------------------------------------------------------------
// I13 — child Handle attenuation: on_behalf_of inheritance + expires_at ceiling. Defense in
// depth — governance/0008_capability_handle_inheritance.sql's `capability_handles_inheritance`
// (`before insert`) already rejects both conditions below at write time; see this module's own
// doc comment table for the correction from an earlier draft that missed that later migration.
// -------------------------------------------------------------------------------------------

async function checkI13(client: PoolClient): Promise<InvariantCheckResult> {
  const result = await client.query<{ workspace_id: string; jti: string }>(
    `select child.workspace_id, child.jti
     from capability_handles child
     join capability_handles parent
       on parent.workspace_id = child.workspace_id and parent.jti = child.parent_jti
     where child.parent_jti is not null
       and (
         child.on_behalf_of is distinct from parent.on_behalf_of
         or child.expires_at > parent.expires_at
       )
     order by child.created_at desc, child.jti desc`,
  );
  return {
    invariant: 'I13',
    violations: result.rows.length,
    sample: result.rows.slice(0, SAMPLE_LIMIT).map((row) => `${row.workspace_id}:${row.jti}`),
  };
}

// -------------------------------------------------------------------------------------------
// I14 — an approver held the scope they approved, evaluated at decision time (not "now").
// -------------------------------------------------------------------------------------------

async function checkI14(client: PoolClient): Promise<InvariantCheckResult> {
  const result = await client.query<{ workspace_id: string; id: string }>(
    `select ar.workspace_id, ar.id
     from action_requests ar
     join decisions d on d.workspace_id = ar.workspace_id and d.id = ar.approval_decision_id
     join principals p on p.workspace_id = ar.workspace_id and p.id = d.decided_by
     where ar.status = 'approved'
       and d.decided_at is not null
       and p.role <> 'owner'
       and not exists (
         select 1 from capability_grants cg
         where cg.workspace_id = ar.workspace_id
           and cg.principal_id = p.id
           and cg.created_at <= d.decided_at
           and (cg.revoked_at is null or cg.revoked_at > d.decided_at)
           and (cg.expires_at is null or cg.expires_at > d.decided_at)
           and (
             (
               cg.resource_type = ar.action_kind
               and (cg.resource_id is null or cg.resource_id::text = ar.resource_scope)
             )
             or (
               ar.resource_scope is not null
               and cg.resource_type = 'gatekeeper'
               and (cg.resource_id is null or cg.resource_id::text = ar.resource_scope)
             )
           )
       )
     order by ar.requested_at desc, ar.id desc`,
  );
  return {
    invariant: 'I14',
    violations: result.rows.length,
    sample: result.rows.slice(0, SAMPLE_LIMIT).map((row) => `${row.workspace_id}:${row.id}`),
  };
}

// -------------------------------------------------------------------------------------------
// I16 — platform meta-ontology objects publish only over the human channel.
// -------------------------------------------------------------------------------------------

/** The five "publish a meta-ontology object" capabilities (packages/shared/src/capabilities.ts) —
 *  every one is already registered `channel: 'human'`; this is a DB-level backstop for that
 *  registry rule, not the only thing enforcing it (see this module's own doc comment table). */
const META_ONTOLOGY_PUBLISH_ACTIONS = [
  'publish_ontology_version',
  'publish_operation',
  'publish_skill',
  'publish_procedure',
  'publish_worker_definition',
];

async function checkI16(client: PoolClient): Promise<InvariantCheckResult> {
  const result = await client.query<{ workspace_id: string; id: string; action: string }>(
    `select workspace_id, id, action
     from audit_records
     where action = any($1::text[])
       and coalesce(payload ->> 'channel', '') <> 'human'
     order by created_at desc, id desc`,
    [META_ONTOLOGY_PUBLISH_ACTIONS],
  );
  return {
    invariant: 'I16',
    violations: result.rows.length,
    sample: result.rows
      .slice(0, SAMPLE_LIMIT)
      .map((row) => `${row.workspace_id}:${row.id} (${row.action})`),
  };
}

// -------------------------------------------------------------------------------------------
// I-S5-1 — no Link written since S5.1 violates the workspace's published ontology (I2 at rest).
// -------------------------------------------------------------------------------------------

/**
 * S5.1 (docs/development-tasks.md §5b "S5 新增不变量"; substrate/graph/ontology-guard.ts): the
 * at-rest half of I2. The write-time guard makes a violation impossible in `reject` mode; in
 * `warn` mode (the rollout mode every pre-S5.1 workspace is backfilled into) the violating row is
 * written and this is the count a host watches on `/internal/metrics` before switching the
 * workspace to `reject`. Scope, all deliberate:
 *   - rows `recorded_at` after migration core 0025 was applied (`schema_migrations.applied_at`) —
 *     history is not backfilled (S5.1 迁移: "历史行不回溯"), so a pre-S5.1 row is never counted;
 *   - only workspaces with at least one published ontology version (the guard's own "adopted no
 *     ontology → not enforced" rule; a bare workspace has no declarations to violate);
 *   - checked against the *current* latest published version per family, the same set the guard
 *     reads — a LinkType removed in a later version therefore starts counting its rows, which is
 *     the right signal (the ontology moved, the data has not).
 * `objects` join on both endpoints; `"*"` in `domain` / `range` matches any type (registry.ts's
 * `evaluateLink`, restated in SQL).
 */
async function checkIS51(client: PoolClient): Promise<InvariantCheckResult> {
  const result = await client.query<{
    workspace_id: string;
    id: string;
    link_type: string;
    source_type: string;
    target_type: string;
  }>(
    `with since as (
       select min(applied_at) as at from schema_migrations where module = 'core' and version = 25
     ),
     published as (
       select t.workspace_id, t.definition
       from ontology_versions t
       where t.status = 'published'
         and t.version = (
           select max(t2.version) from ontology_versions t2
           where t2.workspace_id = t.workspace_id and t2.id = t.id and t2.status = 'published'
         )
     ),
     declared as (
       select p.workspace_id, e ->> 'name' as name, e ->> 'domain' as domain, e ->> 'range' as range
       from published p, jsonb_array_elements(p.definition -> 'linkTypes') e
     ),
     adopted as (select distinct workspace_id from published)
     select l.workspace_id, l.id, l.link_type, s.object_type as source_type, t.object_type as target_type
     from links l
     join adopted a on a.workspace_id = l.workspace_id
     join objects s on s.workspace_id = l.workspace_id and s.id = l.source_object_id
     join objects t on t.workspace_id = l.workspace_id and t.id = l.target_object_id
     where l.recorded_at > (select at from since)
       and not exists (
         select 1 from declared d
         where d.workspace_id = l.workspace_id
           and d.name = l.link_type
           and (d.domain = '*' or d.domain = s.object_type)
           and (d.range = '*' or d.range = t.object_type)
       )
     order by l.recorded_at desc, l.id desc`,
  );
  return {
    invariant: 'I-S5-1',
    violations: result.rows.length,
    sample: result.rows
      .slice(0, SAMPLE_LIMIT)
      .map(
        (row) =>
          `${row.workspace_id}:${row.id} (${row.link_type}: ${row.source_type} -> ${row.target_type})`,
      ),
  };
}

// -------------------------------------------------------------------------------------------
// I-S5-2 — an `observed` Fact written since S5.2 names the Observation it came from.
// -------------------------------------------------------------------------------------------

/**
 * S5.2 (docs/development-tasks.md §5b "S5 新增不变量" I-S5-2): `epistemic_status = 'observed'`
 * means "a system API / collector saw this" (§5.6) — since S5.2 every such writer names its
 * Observation (`submit_observations` since 0018; a Gatekeeper's `observe`/`apply` result since
 * S5.2, application/gateway/observed-facts.ts), which is what `explain`'s provenance and the
 * freshness clock (0026) hang off. A row that claims `observed` with no `observation_id` is a
 * writer that bypassed both — a `service`-kind Handle calling `assert_fact` directly is the one
 * legitimate way to produce it, and such rows are meant to show up here. Scoped to rows
 * `recorded_at` after migration core 0026 (history is not backfilled — pre-S5.2 gate Facts have
 * no Observation by construction); the `epistemic_status` column is written once at insert, so
 * later `verify_fact` promotion cannot hide a row from this check. Newest first, so the capped
 * sample shows the most recent bypass rather than whichever rows the heap returns first.
 */
async function checkIS52(client: PoolClient): Promise<InvariantCheckResult> {
  const result = await client.query<{
    workspace_id: string;
    id: string;
    link_type: string;
    asserted_by: string;
  }>(
    `with since as (
       select min(applied_at) as at from schema_migrations where module = 'core' and version = 26
     )
     select workspace_id, id, link_type, asserted_by
     from links
     where epistemic_status = 'observed'
       and observation_id is null
       and recorded_at > (select at from since)
     order by recorded_at desc, id desc`,
  );
  return {
    invariant: 'I-S5-2',
    violations: result.rows.length,
    sample: result.rows
      .slice(0, SAMPLE_LIMIT)
      .map((row) => `${row.workspace_id}:${row.id} (${row.link_type} by ${row.asserted_by})`),
  };
}

// -------------------------------------------------------------------------------------------
// I-S5-3 — no Task stuck `queued` past the reaper's own spawn-lost sweep window.
// -------------------------------------------------------------------------------------------

/**
 * S5.6 (docs/development-tasks.md §5b "S5 新增不变量" I-S5-3; application/task/reaper.ts's
 * `reapLostQueuedTasks`). `create_task` is retired (W5, 遗留 3) — `invoke_worker` is the only path
 * that ever inserts a Task at `queued`, and it always either spawns a WorkerRun and flips the row
 * to `running`, or fails it synchronously in its own catch block on a caught spawn error
 * (`invoke.ts`'s `insertQueuedTaskWithQuotaCheck` / `invokeWorkerCreate`); a row observed `queued`
 * is therefore either mid-flight (milliseconds) or the kernel crashed between the INSERT and one
 * of those two outcomes ever running. The reaper's own sweep resolves such a row after 60 seconds
 * (`reaper.ts`'s `QUEUED_SPAWN_LOST_THRESHOLD_MS`) — this check's 5-minute threshold is
 * deliberately much wider, so a violation here means that sweep itself regressed (not scheduled,
 * throwing before reaching this workspace's row, or the whole reaper timer disabled), not that a
 * legitimate in-flight spawn is merely slow. Same "defense in depth on the enforcement mechanism,
 * not the invariant itself" posture I4/I7/I12 already establish in this module's own doc comment
 * table. `updated_at` is written once at INSERT and never again before a `queued` row transitions
 * away (no trigger, no UPDATE statement touches it while `status='queued'`) — an exact proxy for
 * "how long has this row been stuck", not a heuristic.
 */
async function checkIS53(client: PoolClient): Promise<InvariantCheckResult> {
  const result = await client.query<{ workspace_id: string; id: string }>(
    `select workspace_id, id
     from tasks
     where status = 'queued' and updated_at < now() - interval '5 minutes'
     order by updated_at, id`,
  );
  return {
    invariant: 'I-S5-3',
    violations: result.rows.length,
    sample: result.rows.slice(0, SAMPLE_LIMIT).map((row) => `${row.workspace_id}:${row.id}`),
  };
}

// -------------------------------------------------------------------------------------------
// I-P1 — an ObjectType / ActionType name has at most one owning published ontology family.
// -------------------------------------------------------------------------------------------

/**
 * S10 P0 (docs/s10-evolution-plan-2026-10-04.md §3.3; `substrate/ontology/namespace.ts`): within
 * one workspace, the latest published version of each family is compared with every other
 * family's — the same "latest published per family" set `assertOntologyPublishable` checks at write
 * time and `loadPublishedLinkTypes` reads writes against. Both publish paths refuse a collision
 * under a workspace-wide advisory lock, so this is defence in depth on that mechanism (the I4 / I7
 * / I12 posture): it reads non-zero only for a collision written before the check existed (the
 * host precheck in docs/runbooks/release.md §3.7 must be empty before core 0041 is applied), or by
 * a path that bypasses both publish functions. Names are unique per kind, not across kinds;
 * LinkTypes may share names and are not counted. Drafts are not part of the namespace.
 */
async function checkIP1(client: PoolClient): Promise<InvariantCheckResult> {
  const result = await client.query<{
    workspace_id: string;
    kind: string;
    name: string;
    families: string[];
  }>(
    `with heads as (
       select t.workspace_id, t.id, t.definition
       from ontology_versions t
       where t.status = 'published'
         and t.version = (
           select max(t2.version) from ontology_versions t2
           where t2.workspace_id = t.workspace_id and t2.id = t.id and t2.status = 'published'
         )
     ),
     names as (
       select workspace_id, id, 'object' as kind, e ->> 'name' as name
       from heads, jsonb_array_elements(coalesce(definition -> 'objectTypes', '[]'::jsonb)) e
       union all
       select workspace_id, id, 'action', e ->> 'name'
       from heads, jsonb_array_elements(coalesce(definition -> 'actionTypes', '[]'::jsonb)) e
     )
     select workspace_id, kind, name, array_agg(distinct id::text order by id::text) as families
     from names
     group by workspace_id, kind, name
     having count(distinct id) > 1
     order by workspace_id, kind, name`,
  );
  return {
    invariant: 'I-P1',
    violations: result.rows.length,
    sample: result.rows
      .slice(0, SAMPLE_LIMIT)
      .map((row) => `${row.workspace_id}:${row.kind}:${row.name} (${row.families.join(', ')})`),
  };
}

// -------------------------------------------------------------------------------------------
// I-P1-LINK — every LinkType end of a published ontology names a declared ObjectType or "*".
// -------------------------------------------------------------------------------------------

/**
 * Legacy 303 (`substrate/ontology/namespace.ts`'s `assertOntologyPublishable`): within one
 * workspace, each `domain` / `range` of a LinkType in a family's latest published version is `"*"`
 * or an ObjectType some family's latest published version declares. Every publish path, a pack's
 * review and an ontology item's rollback refuse to break it, so this reads non-zero only for a
 * version published before the check existed (docs/runbooks/release.md, this check's SQL is the
 * pre-upgrade query) or by a path that bypasses them. One violation per (workspace, family,
 * LinkType, end, type); drafts are not counted.
 */
async function checkIP1Link(client: PoolClient): Promise<InvariantCheckResult> {
  const result = await client.query<{
    workspace_id: string;
    id: string;
    link_type: string;
    side: string;
    object_type: string;
  }>(
    `with heads as (
       select t.workspace_id, t.id, t.definition
       from ontology_versions t
       where t.status = 'published'
         and t.version = (
           select max(t2.version) from ontology_versions t2
           where t2.workspace_id = t.workspace_id and t2.id = t.id and t2.status = 'published'
         )
     ),
     declared as (
       select distinct workspace_id, e ->> 'name' as name
       from heads, jsonb_array_elements(coalesce(definition -> 'objectTypes', '[]'::jsonb)) e
     ),
     ends as (
       select workspace_id, id, l ->> 'name' as link_type, 'domain' as side,
              l ->> 'domain' as object_type
       from heads, jsonb_array_elements(coalesce(definition -> 'linkTypes', '[]'::jsonb)) l
       union
       select workspace_id, id, l ->> 'name', 'range', l ->> 'range'
       from heads, jsonb_array_elements(coalesce(definition -> 'linkTypes', '[]'::jsonb)) l
     )
     select e.workspace_id, e.id, e.link_type, e.side, e.object_type
     from ends e
     where e.object_type <> '*'
       and not exists (
         select 1 from declared d
         where d.workspace_id = e.workspace_id and d.name = e.object_type
       )
     order by e.workspace_id, e.id, e.link_type, e.side, e.object_type`,
  );
  return {
    invariant: 'I-P1-LINK',
    violations: result.rows.length,
    sample: result.rows
      .slice(0, SAMPLE_LIMIT)
      .map(
        (row) => `${row.workspace_id}:${row.id}:${row.link_type}.${row.side} -> ${row.object_type}`,
      ),
  };
}

// -------------------------------------------------------------------------------------------
// I-GA1 — a self-connected gate that moved is at the address its last applied change moved it to.
// -------------------------------------------------------------------------------------------

/**
 * Legacy 701 (`approve_gate_address_change`, application/gateway/gate-address-change-handlers.ts):
 * the approval moves the Gatekeeper Object's `endpoint` and its self connection's `endpoint` /
 * `endpoint_key` in one transaction, so the gate is called where the workspace's other references
 * say it is. For every self connection whose gate had an address change applied, the latest one's
 * `to_endpoint` is the Object's `endpoint` (where the gate is called) and its `to_endpoint_key` the
 * row's `endpoint_key` (what a request is bound to, I-GA3). The row's `endpoint` is not compared:
 * it is the copy the platform plane shows, which the raw-secret scrub may cut
 * (`application/platform/scrub-raw-secrets.ts`, `selfConnectionAddresses`). A gate never moved is
 * not counted (its key is the landing's, core 0045); a row whose landing left no key is not
 * either. One violation per self connection.
 */
async function checkIGA1(client: PoolClient): Promise<InvariantCheckResult> {
  const result = await client.query<{
    workspace_id: string;
    gatekeeper_object_id: string;
    change_id: string;
  }>(
    `with last_applied as (
       select distinct on (c.workspace_id, c.gatekeeper_object_id)
              c.workspace_id, c.gatekeeper_object_id, c.id, c.to_endpoint, c.to_endpoint_key
         from gate_address_changes c
        where c.status = 'applied'
        order by c.workspace_id, c.gatekeeper_object_id, c.decided_at desc, c.id
     )
     select s.workspace_id, s.gatekeeper_object_id, a.id as change_id
       from workspace_self_connections s
       join last_applied a
         on a.workspace_id = s.workspace_id and a.gatekeeper_object_id = s.gatekeeper_object_id
       left join objects o
         on o.workspace_id = s.workspace_id and o.id = s.gatekeeper_object_id
        and o.object_type = 'Gatekeeper'
      where s.endpoint_key is not null
        and (s.endpoint_key is distinct from a.to_endpoint_key
             or o.properties ->> 'endpoint' is distinct from a.to_endpoint)
      order by s.workspace_id, s.gatekeeper_object_id`,
  );
  return {
    invariant: 'I-GA1',
    violations: result.rows.length,
    sample: result.rows
      .slice(0, SAMPLE_LIMIT)
      .map((row) => `${row.workspace_id}:${row.gatekeeper_object_id} (change ${row.change_id})`),
  };
}

// -------------------------------------------------------------------------------------------
// I-H1 — a revoked session has no valid Handle (legacy 699 / 707, see module doc comment).
// -------------------------------------------------------------------------------------------

async function checkIH1(client: PoolClient): Promise<InvariantCheckResult> {
  const result = await client.query<{ workspace_id: string; jti: string }>(
    `select h.workspace_id, h.jti
     from capability_handles h
     join sessions s on s.workspace_id = h.workspace_id and s.id = h.session_id
     where s.status = 'revoked' and h.revoked_at is null and h.expires_at > now()
     order by h.created_at desc, h.jti desc`,
  );
  return {
    invariant: 'I-H1',
    violations: result.rows.length,
    sample: result.rows.slice(0, SAMPLE_LIMIT).map((row) => `${row.workspace_id}:${row.jti}`),
  };
}

// -------------------------------------------------------------------------------------------
// I-H2 — a disabled workspace, user or Principal has no valid Handle (legacy 702).
// -------------------------------------------------------------------------------------------

async function checkIH2(client: PoolClient): Promise<InvariantCheckResult> {
  const result = await client.query<{ workspace_id: string; jti: string; what: string }>(
    `select h.workspace_id, h.jti,
            case when w.status = 'disabled' then 'workspace'
                 when u.status = 'disabled' then 'user'
                 else 'principal' end as what
     from capability_handles h
     join principals p on p.workspace_id = h.workspace_id and p.id = h.on_behalf_of
     join workspaces w on w.id = h.workspace_id
     left join users u on u.id = p.user_id
     where h.revoked_at is null and h.expires_at > now()
       and (p.disabled_at is not null or u.status = 'disabled' or w.status = 'disabled')
     order by h.created_at desc, h.jti desc`,
  );
  return {
    invariant: 'I-H2',
    violations: result.rows.length,
    sample: result.rows
      .slice(0, SAMPLE_LIMIT)
      .map((row) => `${row.workspace_id}:${row.jti} (${row.what} disabled)`),
  };
}

// -------------------------------------------------------------------------------------------
// Beyond I1–I16 — operational-health checks (see module doc comment).
// -------------------------------------------------------------------------------------------

async function checkOneRunningTurn(client: PoolClient): Promise<InvariantCheckResult> {
  const chats = await client.query<{ workspace_id: string; chat_id: string; n: string }>(
    `select workspace_id, chat_id, count(*)::bigint as n
     from activities
     where kind = 'agent_turn' and status in ('running', 'queued') and chat_id is not null
     group by workspace_id, chat_id
     having count(*) > 1
     order by workspace_id, chat_id`,
  );
  const agents = await client.query<{
    workspace_id: string;
    started_by: string;
    agent_kind: string;
    n: string;
  }>(
    `select a.workspace_id, a.started_by,
            case when ${adminAgentTurnSql('a')} then 'admin agent' else 'entry agent' end as agent_kind,
            count(*)::bigint as n
     from activities a
     where a.kind = 'agent_turn' and a.status = 'running' and a.started_by is not null
     group by 1, 2, 3
     having count(*) > 1
     order by 1, 2, 3`,
  );
  const sample = [
    ...chats.rows.map((row) => `${row.workspace_id}:${row.chat_id} (${row.n} not ended)`),
    ...agents.rows.map(
      (row) => `${row.workspace_id}:${row.started_by} ${row.agent_kind} (${row.n} running)`,
    ),
  ];
  return {
    invariant: 'ops.one_running_turn',
    violations: sample.length,
    sample: sample.slice(0, SAMPLE_LIMIT),
  };
}

export const DEFAULT_TURN_QUEUE_STUCK_THRESHOLD_MS = 5 * 60 * 1000;

/** `ops.turn_queue_stuck` (see module doc comment), one violation per agent. How long nothing has
 *  begun is counted from the later of the oldest wait and the end of the agent's last Turn, so a
 *  message that waited behind a long answer does not count against the queue. */
async function checkTurnQueueStuck(
  client: PoolClient,
  thresholdMs: number,
): Promise<InvariantCheckResult> {
  const cutoff = new Date(Date.now() - thresholdMs).toISOString();
  const result = await client.query<{
    workspace_id: string;
    started_by: string;
    agent_kind: string;
    n: string;
    since: Date;
  }>(
    `select * from (
       select q.workspace_id, q.started_by,
              case when q.admin then 'admin agent' else 'entry agent' end as agent_kind, q.n,
              greatest(q.oldest, (
                select max(done.ended_at) from activities done
                where done.workspace_id = q.workspace_id and done.started_by = q.started_by
                  and done.kind = 'agent_turn' and ${adminAgentTurnSql('done')} = q.admin
                  and done.ended_at >= q.oldest
              )) as since
       from (
         select w.workspace_id, w.started_by, ${adminAgentTurnSql('w')} as admin,
                count(*)::bigint as n, min(w.created_at) as oldest
         from activities w
         where w.kind = 'agent_turn' and w.status = 'queued' and w.started_by is not null
         group by 1, 2, 3
       ) q
       where not exists (
         select 1 from activities r
         where r.workspace_id = q.workspace_id and r.started_by = q.started_by
           and r.kind = 'agent_turn' and r.status = 'running' and ${adminAgentTurnSql('r')} = q.admin
       )
     ) waiting
     where since < $1::timestamptz
     order by since, workspace_id, started_by, agent_kind`,
    [cutoff],
  );
  return {
    invariant: 'ops.turn_queue_stuck',
    violations: result.rows.length,
    sample: result.rows
      .slice(0, SAMPLE_LIMIT)
      .map(
        (row) =>
          `${row.workspace_id}:${row.started_by} ${row.agent_kind} (${row.n} waiting, nothing started since ${row.since.toISOString()})`,
      ),
  };
}

export const DEFAULT_OUTBOX_STUCK_THRESHOLD_MS = 30 * 60 * 1000;

async function checkOutboxStuck(
  client: PoolClient,
  thresholdMs: number,
): Promise<InvariantCheckResult> {
  const cutoff = new Date(Date.now() - thresholdMs).toISOString();
  const result = await client.query<{ workspace_id: string; id: string; attempts: number }>(
    `select workspace_id, id, attempts from outbox
     where dispatched_at is null and created_at < $1::timestamptz
     order by attempts >= $2 desc, created_at, id`,
    [cutoff, OUTBOX_MAX_ATTEMPTS],
  );
  return {
    invariant: 'ops.outbox_stuck',
    violations: result.rows.length,
    sample: result.rows
      .slice(0, SAMPLE_LIMIT)
      .map((row) =>
        row.attempts >= OUTBOX_MAX_ATTEMPTS
          ? `${row.workspace_id}:${row.id} (dead-lettered after ${row.attempts} attempts)`
          : `${row.workspace_id}:${row.id} (${row.attempts} attempts)`,
      ),
  };
}

export const DEFAULT_COLLECTOR_SILENCE_THRESHOLD_MS = 2 * 60 * 60 * 1000;

/**
 * `ops.collector_silent` (see module doc comment): every `sources` row whose owner Principal is
 * `kind = 'service'`, in a workspace that is `active` and `standard`, that has at least one
 * `observations` row and whose newest one is older than `thresholdMs`. A trial workspace (S11
 * AA3a, `admin_trial`) is left out like an `ephemeral` one: a Source an admin agent tries out
 * there is not a production collector, and its going quiet pages nobody. A Source registered but
 * never observed is not counted — it never established a cadence to fall silent from (an
 * external runtime that registered a Source for a one-off import stays quiet legitimately).
 *
 * leftover 62: a Source whose owner Principal currently holds **no active Handle** is also
 * excluded — a retired/superseded collector Source (2026-09-23: a pre-idempotent-naming
 * `host-inventory` Source in the production workspace, orphaned when the collector's Handle was
 * re-minted onto a fresh registration — `sources.name` only became unique per (workspace, kind)
 * in migration core 0028, so an older duplicate kept its own row rather than merging) can never
 * observe again no matter how long it stays silent, and reads as a permanent false positive
 * otherwise. `sources` carries no lifecycle/retirement field of its own (unlike `workspaces.
 * disabled_at` or `principals.disabled_at` — and `disable_principal` refused a service target
 * outright when this was written; since R-06 it accepts one and revokes every Handle on its
 * behalf, which this predicate already reads as "no active Handle"); Handle validity is the
 * signal a service Principal's own liveness has, the same predicate `purge-workspace.ts`'s
 * `service_handle_in_use` warning already uses. A currently-credentialed collector
 * that has genuinely gone silent (the bug this invariant exists to catch) still has an active
 * Handle and is unaffected.
 */
async function checkCollectorSilent(
  client: PoolClient,
  thresholdMs: number,
): Promise<InvariantCheckResult> {
  const cutoff = new Date(Date.now() - thresholdMs).toISOString();
  const result = await client.query<{
    workspace_id: string;
    id: string;
    name: string | null;
    last_observed_at: Date;
  }>(
    `select s.workspace_id, s.id, s.name, o.last_observed_at
       from sources s
       join principals p on p.workspace_id = s.workspace_id and p.id = s.owner_principal_id
       join workspaces w on w.id = s.workspace_id
       join lateral (
         select max(created_at) as last_observed_at
           from observations ob
          where ob.workspace_id = s.workspace_id and ob.source_id = s.id
       ) o on true
      where p.kind = 'service'
        and w.status = 'active' and w.purpose = 'standard'
        and o.last_observed_at is not null
        and o.last_observed_at < $1::timestamptz
        and exists (
          select 1 from capability_handles h
           where h.workspace_id = p.workspace_id and h.on_behalf_of = p.id
             and h.revoked_at is null and h.expires_at > now()
        )
      order by o.last_observed_at, s.workspace_id, s.id`,
    [cutoff],
  );
  return {
    invariant: 'ops.collector_silent',
    violations: result.rows.length,
    sample: result.rows
      .slice(0, SAMPLE_LIMIT)
      .map(
        (row) =>
          `${row.workspace_id}:${row.id} (${row.name ?? '-'}, last observed ${row.last_observed_at.toISOString()})`,
      ),
  };
}

// -------------------------------------------------------------------------------------------
// Runner
// -------------------------------------------------------------------------------------------

/** Every DB-checkable invariant's own runtime name, in the fixed order `runInvariantChecks`
 *  always returns them — for a caller (a test, the scheduler) that wants the full, stable list
 *  without running anything. */
export const INVARIANT_CHECK_IDS: readonly string[] = [
  'I4',
  'I6',
  'I7',
  'I11',
  'I12',
  'I13',
  'I14',
  'I16',
  'I-S5-1',
  'I-S5-2',
  'I-S5-3',
  'I-P1',
  'I-P1-LINK',
  'I-GA1',
  'I-G1',
  'I-G2',
  'I-G5',
  'I-G6',
  'I-G9',
  'I-G10',
  'I-G11',
  'I-G12',
  'I-G15',
  'I-G17',
  'I-G18',
  'I-G19',
  'I-H1',
  'I-H2',
  'ops.one_running_turn',
  'ops.turn_queue_stuck',
  'ops.outbox_stuck',
  'ops.collector_silent',
];

/** Runs every DB-checkable invariant check once, on one connection taken directly off `pool`
 *  (admin-mode, cross-workspace — see module doc comment). Always resolves with exactly
 *  {@link INVARIANT_CHECK_IDS}`.length` results, in that fixed order; a single check throwing
 *  (a real driver/connectivity error, not an expected "found violations" outcome) propagates and
 *  aborts the whole run — the caller (the scheduler tick) is responsible for catching that and
 *  trying again next tick, the same way every other periodic job in `packages/kernel/src/index.ts`
 *  already does. */
export async function runInvariantChecks(
  pool: MinimalPool,
  options: RunInvariantChecksOptions = {},
): Promise<readonly InvariantCheckResult[]> {
  const thresholdMs = options.outboxStuckThresholdMs ?? DEFAULT_OUTBOX_STUCK_THRESHOLD_MS;
  const collectorSilenceMs =
    options.collectorSilenceThresholdMs ?? DEFAULT_COLLECTOR_SILENCE_THRESHOLD_MS;
  const goalBudgetGraceMs = options.goalBudgetGraceMs ?? DEFAULT_GOAL_BUDGET_GRACE_MS;
  const client = await pool.connect();
  try {
    return [
      await checkI4(client),
      await checkI6(client),
      await checkI7(client),
      await checkI11(client),
      await checkI12(client),
      await checkI13(client),
      await checkI14(client),
      await checkI16(client),
      await checkIS51(client),
      await checkIS52(client),
      await checkIS53(client),
      await checkIP1(client),
      await checkIP1Link(client),
      await checkIGA1(client),
      await checkIG1(client, SAMPLE_LIMIT),
      await checkIG2(client, SAMPLE_LIMIT),
      await checkIG5(client, SAMPLE_LIMIT),
      await checkIG6(client, SAMPLE_LIMIT, goalBudgetGraceMs),
      await checkIG9(client, SAMPLE_LIMIT),
      await checkIG10(client, SAMPLE_LIMIT),
      await checkIG11(client, SAMPLE_LIMIT),
      await checkIG12(client, SAMPLE_LIMIT),
      await checkIG15(client, SAMPLE_LIMIT),
      await checkIG17(client, SAMPLE_LIMIT),
      await checkIG18(client, SAMPLE_LIMIT),
      await checkIG19(client, SAMPLE_LIMIT),
      await checkIH1(client),
      await checkIH2(client),
      await checkOneRunningTurn(client),
      await checkTurnQueueStuck(
        client,
        options.turnQueueStuckThresholdMs ?? DEFAULT_TURN_QUEUE_STUCK_THRESHOLD_MS,
      ),
      await checkOutboxStuck(client, thresholdMs),
      await checkCollectorSilent(client, collectorSilenceMs),
    ];
  } finally {
    client.release();
  }
}

// -------------------------------------------------------------------------------------------
// Prometheus text-format rendering — a pure function so the metrics HTTP route
// (`interfaces/http/internal/metrics.ts`) never has to import this module directly (it must not,
// per dependency-cruiser's `kernel-interfaces-must-not-reach-into-substrate-directly` rule); the
// composition root (`packages/kernel/src/index.ts`, allowed to import across every layer) calls
// this after each scheduled tick and hands the resulting string to that route as a plain closure.
// -------------------------------------------------------------------------------------------

function escapePrometheusLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

/** Renders the most recent check results as Prometheus text-format exposition (OpenMetrics text
 *  0.0.4 — no client library needed for a handful of gauges). `lastRunAt` is `undefined` before
 *  the first tick has completed — rendered as a `0` timestamp, the conventional "never" value for
 *  a Prometheus gauge, rather than omitting the metric (a scrape target with a metric that
 *  sometimes does not exist is harder to alert on than one that reads `0`). */
export function renderInvariantMetricsPrometheus(
  results: readonly InvariantCheckResult[],
  lastRunAt: Date | undefined,
): string {
  const lines: string[] = [
    '# HELP nexttime_invariant_violations Current violation count per invariant, from the most recent scheduled check.',
    '# TYPE nexttime_invariant_violations gauge',
  ];
  for (const result of results) {
    lines.push(
      `nexttime_invariant_violations{invariant="${escapePrometheusLabelValue(result.invariant)}"} ${result.violations}`,
    );
  }
  lines.push(
    '# HELP nexttime_invariant_check_last_run_timestamp_seconds Unix timestamp of the most recent invariant-check tick.',
    '# TYPE nexttime_invariant_check_last_run_timestamp_seconds gauge',
    `nexttime_invariant_check_last_run_timestamp_seconds ${lastRunAt ? Math.floor(lastRunAt.getTime() / 1000) : 0}`,
  );
  return `${lines.join('\n')}\n`;
}
