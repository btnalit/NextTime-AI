import { z } from 'zod';

/**
 * Domain enums (design doc §5.1, §5.5, §5.6, §7.4, §9.2, §9.3). Every enum is exported three
 * ways: a `readonly [...] as const` values array (the single source of truth), a derived union
 * type of the same name, and a Zod schema (`<Name>Schema`) for runtime validation at process
 * boundaries (DB rows, HTTP/WS/MCP payloads). Pure data — no IO, no business logic.
 */

function asEnum<const T extends readonly [string, ...string[]]>(values: T) {
  return z.enum(values);
}

// ---------------------------------------------------------------------------------------------
// §5.1.1 Tenancy & principals
// ---------------------------------------------------------------------------------------------

/** Principal kind (§5.1.1): human / agent (one WorkerRun or one entry agent instance) / service. */
export const PRINCIPAL_KIND_VALUES = ['human', 'agent', 'service'] as const;
export type PrincipalKind = (typeof PRINCIPAL_KIND_VALUES)[number];
export const PrincipalKindSchema = asEnum(PRINCIPAL_KIND_VALUES);

/**
 * Role (§5.1.1): coarse "which door can you enter" gate — capability range narrows further via
 * Grant. owner = authorization & policy; builder = propose ontology & WorkerDefinition; operator
 * = enters the approval queue; member = converse, invoke, observe; auditor = read-only incl.
 * secret metadata — an explicit allowlist of side-effect-free reads plus audit and provenance
 * tools, no Gatekeeper access, no `invoke_worker`; it may still talk to its own entry agent,
 * which carries the same ceiling (review 2026-10-02 D-07, kernel `governance/capability/roles.ts`).
 */
export const ROLE_VALUES = ['owner', 'builder', 'operator', 'member', 'auditor'] as const;
export type Role = (typeof ROLE_VALUES)[number];
export const RoleSchema = asEnum(ROLE_VALUES);

/**
 * Session kind (§9.2 `sessions.kind` CHECK constraint). S11 AA1 (plan §5.2, I-A1–I-A3):
 * `admin_agent` — a platform administrator's admin agent in one workspace. Its Principal is that
 * administrator's own human Principal, as the entry agent's is its person's: what tells the two
 * apart is this kind — every Handle issued under it is container-held and held to
 * `ADMIN_AGENT_CEILING_CAPABILITIES`, and every call through it is checked against the user's
 * platform role at the time of the call and audited with this kind (kernel
 * `application/admin-agent`, migration core 0049).
 */
export const SESSION_KIND_VALUES = [
  'web',
  'entry',
  'worker_run',
  'mcp_session',
  'service',
  'admin_agent',
] as const;
export type SessionKind = (typeof SESSION_KIND_VALUES)[number];
export const SessionKindSchema = asEnum(SESSION_KIND_VALUES);

/**
 * Batch D3 (docs/test-coverage-gaps-2026-11-06.md G11; kernel migration core 0054): what an
 * audited act came through. `audit_records.actor_principal_id` stays the Principal answerable for
 * it (I13: for a Handle, its `on_behalf_of`); this says whether that Principal acted by hand or
 * through one of its agents. The kernel derives it from the caller of the capability call the row
 * was written in — never from what a handler passes — and from the session a Handle was issued
 * under (`sessions.kind`):
 *
 *   - `person`: a person by hand: their own console or platform session (human and platform
 *     channels), and the console's sign-in and identity routes (claiming a login with one's key,
 *     binding a key to one's account, changing one's own password; legacy 977);
 *   - `admin_agent_session`: a platform administrator's admin agent (session kind `admin_agent`);
 *   - `entry_agent`: the person's entry agent (session kind `entry`);
 *   - `worker_handle`: a Worker run's Handle (session kind `worker_run`);
 *   - `service_handle`: an external runtime's service Handle (session kind `service`);
 *   - `member_handle`: a Handle a member issued to their own client (`issue_handle`, session kind
 *     `mcp_session`) — a client acting for the person, not the person by hand;
 *   - `system`: the kernel's own work, with no caller answerable for it: the scheduled loops, and
 *     locking an account after wrong passwords (legacy 1248);
 *   - `trigger` (C-006, TR1 contract): a person's scheduled task (Trigger) starting a run for them
 *     — the act of the platform's scheduler, answerable to the Trigger's creator (I-T9). No
 *     session: the row's payload names the Trigger and the TriggerRun (`fromTrigger`), and a read
 *     names the Trigger (`actingName`). Written from migration TR3 on; nothing writes it before.
 *
 * Absent (`null`) on a row written before the column existed, and on one written outside every
 * capability call, background loop and sign-in or identity route (the llm-proxy's administrator
 * reports, the operator CLI): such a row did not come through the capability gateway, and its
 * `actor_user_id` says who acted. Before legacy 977 the sign-in and identity routes' rows were
 * absent too, and stay so.
 */
export const AUDIT_ACTING_THROUGH_VALUES = [
  'person',
  'admin_agent_session',
  'entry_agent',
  'worker_handle',
  'service_handle',
  'member_handle',
  'system',
  'trigger',
] as const;
export type AuditActingThrough = (typeof AUDIT_ACTING_THROUGH_VALUES)[number];
export const AuditActingThroughSchema = asEnum(AUDIT_ACTING_THROUGH_VALUES);

/** The {@link AUDIT_ACTING_THROUGH_VALUES} that name a session (`audit_records.acting_session_id`):
 *  every one a Handle is issued under. A person's own session and the kernel's background work
 *  carry none. */
export const AUDIT_ACTING_THROUGH_WITH_SESSION_VALUES = [
  'admin_agent_session',
  'entry_agent',
  'worker_handle',
  'service_handle',
  'member_handle',
] as const satisfies readonly AuditActingThrough[];

/**
 * Batch D3 / legacy 666: why the kernel's authorization refused a capability call (kernel
 * `application/gateway/authorize.ts`) — a fixed set, so a refused call's audit row names it
 * (`payload.refusal.reason`) and a counter is labelled by it, never free text. The console words
 * each one once (web `lib/errors.ts`):
 *
 *   - `platform_scope`: a platform capability from anyone but a platform administrator;
 *   - `workspace_scope`: a workspace capability from a platform caller (no workspace selected);
 *   - `human_channel_only`: a `channel: 'human'` capability through a Handle;
 *   - `admin_agent_only`: an `adminAgentOnly` capability from anything but a Handle;
 *   - `not_in_scope`: a capability outside the calling Handle's `scope.capabilities`;
 *   - `role`: the person's role does not reach the capability's `minRole`;
 *   - `auditor_read_only`: an auditor and a capability off the auditor's allowlist;
 *   - `not_for_person`: an `actsForPerson` capability for a Principal that is not a person;
 *   - `not_fact_origin`: a Handle, or a service's own call, retiring a Fact of another origin than
 *     its own (I5; legacy 1127) — decided on the Fact, so its audit row names it.
 */
export const CALL_REFUSAL_REASONS = [
  'platform_scope',
  'workspace_scope',
  'human_channel_only',
  'admin_agent_only',
  'not_in_scope',
  'role',
  'auditor_read_only',
  'not_for_person',
  'not_fact_origin',
] as const;
export type CallRefusalReason = (typeof CALL_REFUSAL_REASONS)[number];

/** The {@link AuditActingThrough} a Handle issued under a session of `kind` acts through;
 *  `undefined` for a kind no Handle is issued under (`web`) or one this table does not know. */
export function actingThroughForSessionKind(
  kind: string | undefined,
): AuditActingThrough | undefined {
  switch (kind) {
    case 'admin_agent':
      return 'admin_agent_session';
    case 'entry':
      return 'entry_agent';
    case 'worker_run':
      return 'worker_handle';
    case 'service':
      return 'service_handle';
    case 'mcp_session':
      return 'member_handle';
    default:
      return undefined;
  }
}

/** S11 AA4c (migrations/core/0053): which agent holds a Chat — the person's entry agent, or a
 *  platform administrator's admin agent in a trial workspace (its Turns run through an
 *  `admin_agent` session and its own container). Set when the Chat is created, never changed. */
export const CHAT_AGENT_KIND_VALUES = ['entry', 'admin_agent'] as const;
export type ChatAgentKind = (typeof CHAT_AGENT_KIND_VALUES)[number];
export const ChatAgentKindSchema = asEnum(CHAT_AGENT_KIND_VALUES);

/** S11 AA1 / AA4c: why a platform administrator's admin agent may not act now — at its Handle's
 *  issuance, on every call through one, and on `get_admin_agent_status` (the console says why the
 *  agent cannot start in a trial workspace). The kernel checks them in this order
 *  (`application/admin-agent/identity.ts` `adminAgentRefusalOf`). */
export const ADMIN_AGENT_REFUSAL_REASON_VALUES = [
  /** `ADMIN_AGENT_ENABLED` is off. */
  'switched_off',
  /** No such Principal in the workspace. */
  'unknown_principal',
  /** The Principal is not a person (an agent or service Principal never runs one, I-A1). */
  'not_a_person',
  /** The person has no platform user (a Principal from before platform users, never bound). */
  'no_platform_user',
  'principal_disabled',
  'user_disabled',
  'workspace_disabled',
  /** S11 AA3a (I-A6): the workspace is not a trial workspace (`workspaces.purpose =
   *  'admin_trial'`, migration core 0050) — an admin agent explores and tries things out only
   *  there; a production workspace changes only through an applied ChangePlan. */
  'not_trial_workspace',
  /** The user is not (or no longer) an effective platform administrator. */
  'not_platform_admin',
  /** S11 AA2: the Principal's platform user is no longer the one the call was checked for (it was
   *  bound to another between the call's two transactions, `platform-state.ts`). */
  'user_changed',
] as const;
export type AdminAgentRefusalReason = (typeof ADMIN_AGENT_REFUSAL_REASON_VALUES)[number];
export const AdminAgentRefusalReasonSchema = asEnum(ADMIN_AGENT_REFUSAL_REASON_VALUES);

// ---------------------------------------------------------------------------------------------
// §5.6 Epistemic status & §3.2 / reference-projects Conflict taxonomy
// ---------------------------------------------------------------------------------------------

/**
 * Epistemic status (§5.6): how a Fact came to be believed, independent of its lifecycle
 * (`recorded|superseded|invalidated`, see transitions.ts). `confidence` is a separate continuous
 * value, not modeled here.
 */
export const EPISTEMIC_STATUS_VALUES = [
  'observed',
  'extracted',
  'inferred',
  'asserted',
  'verified',
  'contradicted',
] as const;
export type EpistemicStatus = (typeof EPISTEMIC_STATUS_VALUES)[number];
export const EpistemicStatusSchema = asEnum(EPISTEMIC_STATUS_VALUES);

/**
 * STATUS leftover 89 (maintainer decision 2026-09-27, "做成单独标注的'人工确认'证据"): the one
 * reserved Evidence kind (`evidence.kind`, §5.1.3 / §5.3 item 6) meaning "a person's own
 * confirmation" — written only by the human-channel `attest_fact` capability, never by a Worker's
 * result contract (`WorkerResultEvidenceSchema` refuses it) or any other Evidence writer
 * (`substrate/epistemic/evidence.ts`'s `attachEvidence` refuses it too). Every other Evidence
 * kind is machine evidence (command output, a document excerpt, a gate result) the writer names
 * freely. A human's word must never read as machine evidence, nor machine evidence as a human's.
 */
export const HUMAN_ATTESTATION_EVIDENCE_KIND = 'human_attestation' as const;

/**
 * Conflict type. The design doc (§5.1.3, §5.5) carries `Conflict` over from Semantica "as-is"
 * without re-listing its type taxonomy; Semantica's own taxonomy is
 * `VALUE / TYPE / RELATIONSHIP / TEMPORAL / LOGICAL` (docs/reference-projects-and-oss-landscape.md
 * §"Conflict"). Assumption (see PR body "假设"): adopted verbatim, lower-cased to match this
 * codebase's snake_case enum convention.
 */
export const CONFLICT_TYPE_VALUES = [
  'value',
  'type',
  'relationship',
  'temporal',
  'logical',
] as const;
export type ConflictType = (typeof CONFLICT_TYPE_VALUES)[number];
export const ConflictTypeSchema = asEnum(CONFLICT_TYPE_VALUES);

/** Conflict status (§5.5): `open → resolved | accepted_both | dismissed`. */
export const CONFLICT_STATUS_VALUES = ['open', 'resolved', 'accepted_both', 'dismissed'] as const;
export type ConflictStatus = (typeof CONFLICT_STATUS_VALUES)[number];
export const ConflictStatusSchema = asEnum(CONFLICT_STATUS_VALUES);

// ---------------------------------------------------------------------------------------------
// §5.5 Decision
// ---------------------------------------------------------------------------------------------

/**
 * Decision status (§5.5): `proposed → approved | rejected → executed → verified | failed →
 * superseded | archived`. See transitions.ts for the edge-level reading of this chain (a rejected
 * Decision is terminal; it does not proceed to `executed`).
 */
export const DECISION_STATUS_VALUES = [
  'proposed',
  'approved',
  'rejected',
  'executed',
  'verified',
  'failed',
  'superseded',
  'archived',
] as const;
export type DecisionStatus = (typeof DECISION_STATUS_VALUES)[number];
export const DecisionStatusSchema = asEnum(DECISION_STATUS_VALUES);

// ---------------------------------------------------------------------------------------------
// §5.5 ActionRequest — the 13 states of §9.2, plus `withdrawn` (S11 GO1)
// ---------------------------------------------------------------------------------------------

/** ActionRequest status: the 13 states of the v0.1 §9.2 state graph, carried forward by v0.3 §5.5,
 *  plus `withdrawn` (S11 GO1, docs/goal-orchestration-and-admin-agent-plan-2026-10-16.md I-G9): a
 *  request that had not started executing and was taken back because the step it belongs to was
 *  cancelled or revised away. Terminal; nothing ran. */
export const ACTION_REQUEST_STATUS_VALUES = [
  'proposed',
  'policy_evaluated',
  'auto_approved',
  'pending_approval',
  'approved',
  'rejected',
  'expired',
  'denied',
  'executing',
  'executed',
  'failed',
  'verified',
  'compensated',
  'withdrawn',
] as const;
export type ActionRequestStatus = (typeof ACTION_REQUEST_STATUS_VALUES)[number];
export const ActionRequestStatusSchema = asEnum(ACTION_REQUEST_STATUS_VALUES);

/**
 * Why a `failed` ActionRequest failed (S11 GO1, plan §4.7) — a column on the row
 * (`action_requests.failure_kind`, migrations/governance/0021), never read out of an audit payload,
 * so whatever acts on a failure (the goal advancer, the console, an agent) splits on one value:
 *
 *   - `not_delivered` (发送前失败): the request never reached the gate, so nothing ran — the
 *     connection could not be set up, the kernel could not authenticate to or address the gate, or
 *     the gate later confirmed it holds no record of the request (`apply_not_received`). Making the
 *     same request again is safe.
 *   - `refused` (明确拒绝): a definitive "no" — the platform refused to send it at execution time
 *     (the Operation was disabled, its approved definition is gone, the gate is no longer
 *     registered, the gate endpoint is refused), or the gate answered in its own protocol that the
 *     call will not run or failed (refused, invalid params, definition mismatch, no credential, the
 *     target answered with an error). Asking again unchanged gets the same answer.
 *   - `outcome_unknown` (结果不明): it may or may not have run, and nobody can confirm which. Never
 *     re-run automatically: someone checks the target system first.
 *
 * Set exactly when the row is `failed` or `compensated` (a DB CHECK). A writer that does not name a
 * kind — code from before this column — gets `outcome_unknown`, the safe reading (the 0021 trigger).
 */
export const ACTION_REQUEST_FAILURE_KIND_VALUES = [
  'not_delivered',
  'refused',
  'outcome_unknown',
] as const;
export type ActionRequestFailureKind = (typeof ACTION_REQUEST_FAILURE_KIND_VALUES)[number];
export const ActionRequestFailureKindSchema = asEnum(ACTION_REQUEST_FAILURE_KIND_VALUES);

/**
 * What a person (S11 GO3c) or a reconcile observation (GO3d) found about a `failed` +
 * `outcome_unknown` ActionRequest (`action_requests.reconciliation`, migrations/governance/0023):
 *
 *   - `effect_seen` (已生效): its effect is there — the request counts as executed;
 *   - `effect_absent` (未见效果): no effect was found — the step needs a person, who may decide to
 *     run the same request again (a re-execute Decision) or change the plan.
 *
 * Recorded once, with the Decision behind it (`reconciliation_decision_id`); a finding that turns
 * out wrong is answered by a later decision about the step (re-execute, retry, revise), never by
 * rewriting this one.
 */
export const ACTION_REQUEST_RECONCILIATION_VALUES = ['effect_seen', 'effect_absent'] as const;
export type ActionRequestReconciliation = (typeof ACTION_REQUEST_RECONCILIATION_VALUES)[number];
export const ActionRequestReconciliationSchema = asEnum(ACTION_REQUEST_RECONCILIATION_VALUES);

/**
 * S11 GO3d (plan §4.7 "结果未知"): where the platform's reconcile check of an outcome-unknown
 * ActionRequest stands — an observation the request's goal step declared, and a predicate over its
 * result (`action_request_reconcile_checks`, governance/0024):
 *   - `pending` (平台核对中): not observed yet, or observed without an answer and tried again;
 *   - `seen` (平台已见效果): the observation satisfied the predicate — the platform recorded
 *     `effect_seen` on the request;
 *   - `not_seen` (平台未见效果): it did not — a person records what they find; never re-run on its own;
 *   - `unavailable` (平台无法核对): the observation could not be made (refused, or no answer after the
 *     last try) — a person records what they find;
 *   - `preempted` (已由人核对): a person recorded a finding first; nothing was recorded from the check.
 * Only `pending` moves, once, to one of the others.
 */
export const ACTION_REQUEST_RECONCILE_CHECK_STATUS_VALUES = [
  'pending',
  'seen',
  'not_seen',
  'unavailable',
  'preempted',
] as const;
export type ActionRequestReconcileCheckStatus =
  (typeof ACTION_REQUEST_RECONCILE_CHECK_STATUS_VALUES)[number];
export const ActionRequestReconcileCheckStatusSchema = asEnum(
  ACTION_REQUEST_RECONCILE_CHECK_STATUS_VALUES,
);

// ---------------------------------------------------------------------------------------------
// §5.5 Task, WorkerRun, EntryAgent session
// ---------------------------------------------------------------------------------------------

/** Task status (§5.5): `created → queued → running ⇄ waiting_approval → completed|failed|cancelled`. */
export const TASK_STATUS_VALUES = [
  'created',
  'queued',
  'running',
  'waiting_approval',
  'completed',
  'failed',
  'cancelled',
] as const;
export type TaskStatus = (typeof TASK_STATUS_VALUES)[number];
export const TaskStatusSchema = asEnum(TASK_STATUS_VALUES);

/**
 * S10 E3-2a: what a Task is for, when it is not ordinary work (`tasks.purpose`, fixed when the Task
 * is created). `evaluation`: a run of an evaluation case — the kernel starts it for the workspace's
 * evaluation service principal, its Worker's Handle is closed (its own Task, its tool list, its
 * gate calls, its report), every gate call is answered from the case's fixtures and its egress is
 * denied. S11 GO9a `planning`: a goal planner's run for one planning round of a GoalRun — it acts
 * for the goal's requester, observes nothing, its Handle holds its own Task, its (empty) tool list
 * and its report, and what it reports is a proposal the requester decides on. S11 GO18 `review`: a
 * reviewer's run for one `review` acceptance check of a verifying GoalRun — it acts for the goal's
 * requester, observes nothing, reaches nothing outside, its Handle holds the same three, and what
 * it reports is scores the platform works the check's verdict out from. `null` on the wire:
 * ordinary work.
 */
export const TASK_PURPOSE_VALUES = ['evaluation', 'planning', 'review'] as const;
export type TaskPurpose = (typeof TASK_PURPOSE_VALUES)[number];
export const TaskPurposeSchema = asEnum(TASK_PURPOSE_VALUES);

/** WorkerRun status (§5.5): `provisioning → running → suspended → terminated`. */
export const WORKER_RUN_STATUS_VALUES = [
  'provisioning',
  'running',
  'suspended',
  'terminated',
] as const;
export type WorkerRunStatus = (typeof WORKER_RUN_STATUS_VALUES)[number];
export const WorkerRunStatusSchema = asEnum(WORKER_RUN_STATUS_VALUES);

/**
 * Why a Task failed (`tasks.failure_reason`, legacy 324) — every value the kernel writes
 * (`application/task`'s `failTaskRow` takes only these): `timeout` (its run outlived the duration
 * limit), `no_result` (the run ended without handing back a result), `worker_failed` (the run
 * failed and its retry is used up, or the retry could not start), `spawn_failed` (the first run
 * could not start), `spawn_lost` (stuck queued — the kernel died before the run started),
 * `run_lost` (running, but every run of it is gone), `budget_exhausted` (the token budget ran
 * out), `terminated` (the runtime ended its run), `model_refused` (legacy 589: llm-proxy refused
 * every model call of its run — a workspace budget ran out — and none succeeded, so whatever the
 * run handed back was not the Worker's work; decided from llm-proxy's own refusal records, never
 * from what the Worker reports), `evaluation_withheld` (legacy 515: its run never started — what
 * it would start with, its input, its system prompt or its Skills, carries content the evaluation
 * seal reserves for evaluation, `application/eval-seal`), `evaluation_paused` (legacy 515: its run
 * never started — the evaluation seal has paused the agents acting for the Principal it runs for,
 * until a workspace owner releases the pause). A retry of either is refused the same way until the
 * input or the Worker changes, or the pause is released. The column is free text, so a row an
 * earlier release wrote may carry something else; readers keep a fallback.
 */
export const TASK_FAILURE_REASON_VALUES = [
  'timeout',
  'no_result',
  'worker_failed',
  'spawn_failed',
  'spawn_lost',
  'run_lost',
  'budget_exhausted',
  'terminated',
  'model_refused',
  'evaluation_withheld',
  'evaluation_paused',
] as const;
export type TaskFailureReason = (typeof TASK_FAILURE_REASON_VALUES)[number];
export const TaskFailureReasonSchema = asEnum(TASK_FAILURE_REASON_VALUES);

/**
 * Legacy 515: why the evaluation seal (kernel `application/eval-seal`) kept an agent from starting
 * — a Worker's run (the Task's failure reason) or an entry agent's Turn (`system.turn_not_started`
 * in its chat): `evaluation_withheld`, what it would start with carries content reserved for
 * evaluation; `evaluation_paused`, the seal has paused the agents acting for the person, until a
 * workspace owner releases the pause.
 */
export const EVALUATION_START_REFUSAL_VALUES = [
  'evaluation_withheld',
  'evaluation_paused',
] as const satisfies readonly TaskFailureReason[];
export type EvaluationStartRefusal = (typeof EVALUATION_START_REFUSAL_VALUES)[number];
export const EvaluationStartRefusalSchema = asEnum(EVALUATION_START_REFUSAL_VALUES);

/**
 * Why a Turn ended without its agent ever being given the message (`system.turn_not_started` in its
 * chat): the evaluation seal's two (above), and legacy 1180's — before it such a Turn ended `failed`
 * and the chat said nothing, which read as an agent that never answers:
 *   - `not_allowed`: the person may not run this agent now (the admin agent is switched off, their
 *     administration ended, or the session the message was sent under did);
 *   - `access_revoked`: the access the message was sent with was taken back since (a password reset or
 *     change, a replaced API key, an account, membership or workspace that was disabled) — the person
 *     may use the agent again, and sends the message again if they want it answered;
 *   - `agent_unavailable`: no agent host is connected to the kernel;
 *   - `agent_busy`: the agent never became free (it kept reporting another Turn);
 *   - `waited_too_long`: the message waited in the queue past the platform's limit (an hour), and an
 *     answer that late is not what was asked for;
 *   - `agent_start_failed`: the agent could not be prepared or started, or did not take the message
 *     in time.
 * A kind, never the error's own text.
 */
export const TURN_NOT_STARTED_REASON_VALUES = [
  ...EVALUATION_START_REFUSAL_VALUES,
  'not_allowed',
  'access_revoked',
  'agent_unavailable',
  'agent_busy',
  'waited_too_long',
  'agent_start_failed',
] as const;
export type TurnNotStartedReason = (typeof TURN_NOT_STARTED_REASON_VALUES)[number];
export const TurnNotStartedReasonSchema = asEnum(TURN_NOT_STARTED_REASON_VALUES);

/**
 * How one metered model call ended (`llm_usage.status`; llm-proxy's `LlmUsageRecord.status`). The
 * column stays free text (migrations/llm-usage/0001's header) and the kernel accepts any non-empty
 * value, so a record from a newer llm-proxy is never refused; these are the values the platform
 * writes, and the only ones it branches on:
 *   - `completed`: the provider answered and the client was sent the whole answer — the only
 *     value that counts as the model having answered (`sessionRefusedOnly`, `entryTurnRefusedOnly`);
 *   - `error`: the upstream answered non-2xx, its stream broke, or the proxy gave up on it (idle
 *     timeout), whether or not the client was still there — the tokens are whatever the provider
 *     reported before that;
 *   - `refused` (legacy 589): the proxy answered 402 `budget_exhausted`, or (M1) 403
 *     `model_not_allowed` for a model the workspace does not allow, without forwarding the call —
 *     no tokens, no cost, and `refusal_scope` names what refused it
 *     (`LLM_USAGE_REFUSAL_SCOPE_VALUES`);
 *   - `client_closed` (legacy 161): the client went away before the whole answer reached it, or
 *     fell too far or too long behind and was cut off (llm-proxy's per-request buffer limit and
 *     `CLIENT_STALL_TIMEOUT_MS`). The proxy still read the upstream answer to its end at the
 *     upstream's own pace, discarding the rest, so the tokens and cost are the provider's full
 *     count — never an estimate and never a partial one: a client cannot shrink what a call is
 *     metered at by disconnecting or by not reading.
 * Every token and cost sum (budgets, Task quotas, evaluation cost, the platform rollup) counts every
 * row whatever its status; a `refused` row carries zeros. The platform rollup's call count leaves
 * `refused` out (it never reached a provider).
 */
export const LLM_USAGE_STATUS_VALUES = ['completed', 'error', 'refused', 'client_closed'] as const;
export type LlmUsageStatus = (typeof LLM_USAGE_STATUS_VALUES)[number];

/**
 * E4-1b: what a metered model call was for, when it was not the agent working in a Turn
 * (`llm_usage.purpose`; llm-proxy's `LlmUsageRecord.purpose`). Absent on every other call:
 *   - `memory`: the entry agent's long-term memory learning in the background
 *     (docs/e4-entry-memory-plan-2026-12-10.md §5.3). It belongs to no Turn, so its `turn_id` is null.
 *
 * The caller names it itself (`MODEL_CALL_PURPOSE_HEADER`), so it only decides where a call is
 * listed: budgets, allowed models and refusals never read it.
 */
export const LLM_USAGE_PURPOSE_VALUES = ['memory'] as const;
export type LlmUsagePurpose = (typeof LLM_USAGE_PURPOSE_VALUES)[number];
export const LlmUsagePurposeSchema = asEnum(LLM_USAGE_PURPOSE_VALUES);

/**
 * Legacy 829: one usage record's `costUsd` is below this. `llm_usage.cost_usd` is
 * `numeric(18, 6)`, which cannot hold 10^12 USD or more, so the kernel refuses such a record on
 * its own rather than letting the insert fail its whole workspace group on every resend.
 * llm-proxy sends a record whose computed cost does not fit without a cost, so the call's tokens
 * are still metered.
 */
export const LLM_USAGE_COST_USD_LIMIT = 1e12;

/**
 * Legacy 829: the most tokens one usage figure counts (`inputTokens`, `outputTokens`,
 * `cacheReadTokens`, `cacheWriteTokens` each) — 10^12, far beyond any real model call. A Task's
 * `tokens_used` is a `bigint` that adds all four figures of every record of its WorkerRun: at
 * `Number.MAX_SAFE_INTEGER` each, 257 records overflow it, the insert fails, and its workspace's
 * group is answered `retry` on every resend from then on. At this bound it takes over two million
 * records. The kernel refuses a larger figure on its own; llm-proxy reads one as missing.
 */
export const LLM_USAGE_TOKENS_MAX = 1e12;

/**
 * Legacy 589: which platform budget llm-proxy refused a model call for (`llm_usage.refusal_scope`
 * on a `refused` usage record; the 402 `budget_exhausted` body's `scope`): the workspace's daily
 * token sum (`LLM_DAILY_TOKEN_BUDGET`) or its daily cost quota (`task.daily_cost_budget_usd`), both
 * reset at the next UTC midnight (the kernel's `/internal/llm-budget-exhausted`).
 */
export const LLM_REFUSAL_SCOPE_VALUES = ['workspace_daily_tokens', 'workspace_daily_cost'] as const;
export type LlmRefusalScope = (typeof LLM_REFUSAL_SCOPE_VALUES)[number];
export const LlmRefusalScopeSchema = asEnum(LLM_REFUSAL_SCOPE_VALUES);

/**
 * What refused a model call llm-proxy recorded as a `refused` usage record
 * (`llm_usage.refusal_scope`): one of the two budgets (`LLM_REFUSAL_SCOPE_VALUES`), or (M1) the
 * workspace's allowed models — the Handle's `mdl` does not name the model asked for (403
 * `model_not_allowed`). A budget refusal ends when the budget resets or is raised; a model refusal
 * only when the workspace's list changes. `sessionRefusedOnly` counts both — a Worker whose every
 * call was refused never answered, whatever refused it; `entryTurnRefusedOnly` reads only the
 * budget values, because what it feeds tells the chat a budget is spent and when it resets.
 */
export const LLM_USAGE_REFUSAL_SCOPE_VALUES = [
  ...LLM_REFUSAL_SCOPE_VALUES,
  'workspace_allowed_models',
] as const;
export type LlmUsageRefusalScope = (typeof LLM_USAGE_REFUSAL_SCOPE_VALUES)[number];
export const LlmUsageRefusalScopeSchema = asEnum(LLM_USAGE_REFUSAL_SCOPE_VALUES);

/**
 * CB8 (C-029): how `get_llm_usage_daily` splits a workspace's model calls by day — by the person
 * each call was made for (`member`: its Handle's `on_behalf_of`), by provider and model, or (C-006
 * TR4c) by the scheduled task (Trigger) whose run started the goal the call worked for.
 */
export const WORKSPACE_LLM_USAGE_GROUP_BY_VALUES = ['member', 'model', 'trigger'] as const;
export type WorkspaceLlmUsageGroupBy = (typeof WORKSPACE_LLM_USAGE_GROUP_BY_VALUES)[number];
export const WorkspaceLlmUsageGroupBySchema = asEnum(WORKSPACE_LLM_USAGE_GROUP_BY_VALUES);

/** CB8 (C-031): how `platform_llm_usage_daily` splits every workspace's model calls by day. */
export const PLATFORM_LLM_USAGE_GROUP_BY_VALUES = ['workspace', 'model'] as const;
export type PlatformLlmUsageGroupBy = (typeof PLATFORM_LLM_USAGE_GROUP_BY_VALUES)[number];
export const PlatformLlmUsageGroupBySchema = asEnum(PLATFORM_LLM_USAGE_GROUP_BY_VALUES);

/**
 * S11 W1a E2 (S10 §5.4 "确定性失败分组"; victor 2026-10-23): the kind of failure a failed Task's
 * reason names, for a Skill's failure grouping (`get_skill_stats`). Closed: the free-text
 * `tasks.failure_reason` column never reaches a statistic — `taskFailureCategory` (`skill-stats.ts`)
 * maps every {@link TASK_FAILURE_REASON_VALUES} value, and anything else (a value an earlier release
 * wrote, or none) to `other`.
 *   - `no_result`: the run ended without handing back a result (`no_result`);
 *   - `worker_error`: the run failed, and its retry was used up or could not start
 *     (`worker_failed`);
 *   - `limit_reached`: the run outlived its duration limit or ran out of token budget (`timeout`,
 *     `budget_exhausted`);
 *   - `platform`: the run never started, was lost, the runtime ended it, the platform refused
 *     every model call it made, or the evaluation seal kept it from starting (`spawn_failed`,
 *     `spawn_lost`, `run_lost`, `terminated`, `model_refused`, `evaluation_withheld`,
 *     `evaluation_paused`) — the platform's side, not what the Worker did;
 *   - `other`.
 */
export const TASK_FAILURE_CATEGORY_VALUES = [
  'no_result',
  'worker_error',
  'limit_reached',
  'platform',
  'other',
] as const;
export type TaskFailureCategory = (typeof TASK_FAILURE_CATEGORY_VALUES)[number];
export const TaskFailureCategorySchema = asEnum(TASK_FAILURE_CATEGORY_VALUES);

/**
 * S11 W1a E2 (same grouping): what refused a failed Task's work — one per Task:
 *   - `output_rejected`: its result did not meet its goal step's output contract
 *     (`tasks.rejected_output`, S11 GO5d-1);
 *   - `rejected`: a person rejected one of its ActionRequests;
 *   - `expired`: one of its ActionRequests waited for a decision until it expired;
 *   - `denied`: policy denied one of its ActionRequests;
 *   - `refused`: the platform or the gate refused one before it ran (`failure_kind = refused`);
 *   - `none`: nothing refused it.
 * When more than one applies, the output contract's refusal wins (it ends the Task's run), then the
 * most recently requested refused ActionRequest. Refusals that leave no row (an observation of an
 * excluded gate, `excluded_by_policy`) are not seen here.
 */
export const TASK_REFUSAL_VALUES = [
  'output_rejected',
  'rejected',
  'expired',
  'denied',
  'refused',
  'none',
] as const;
export type TaskRefusal = (typeof TASK_REFUSAL_VALUES)[number];
export const TaskRefusalSchema = asEnum(TASK_REFUSAL_VALUES);

/**
 * S11 W1a E2-2 (S10 §5.4 "确定性失败分组"; coordinator decision 2026-10-29, fork 3 = a): where a goal
 * made from a Procedure version went wrong, for a goal that ended without being achieved — the
 * requester ended it not achieved, cancelled it after confirming it, or it failed:
 *   - `procedure_step`: a step the Procedure made (revision 1's) failed, with its failure category;
 *   - `revised_step`: a step a later plan revision added failed — its key is the requester's own
 *     text, so it is not named;
 *   - `acceptance_check`: no step failed, but a check of the goal's latest acceptance round failed
 *     or could not be evaluated;
 *   - `requester`: nothing failed — the requester ended or cancelled it.
 * A goal with more than one failed step is in each such step's group.
 */
export const PROCEDURE_FAILURE_PLACE_VALUES = [
  'procedure_step',
  'revised_step',
  'acceptance_check',
  'requester',
] as const;
export type ProcedureFailurePlace = (typeof PROCEDURE_FAILURE_PLACE_VALUES)[number];
export const ProcedureFailurePlaceSchema = asEnum(PROCEDURE_FAILURE_PLACE_VALUES);

/**
 * Legacy 502: why `propose_procedure` / `publish_procedure` refused a Procedure with 400
 * `invalid_step_reference` — its `details.reason`, beside `details.stepIndex` (the step, counted
 * from 0; `null` when the refusal is about the Procedure as a whole) and what the step names
 * (`gatekeeperId` + `operationName` for an operation step, `definitionId` + `version` for a worker
 * step, and `definitionKind` when that definition is of another kind):
 *   - `no_steps`: the Procedure has no step to publish;
 *   - `operation_not_published`: no published Operation by that name on that Gatekeeper;
 *   - `worker_not_published`: that WorkerDefinition version is not published (a draft, deprecated,
 *     discarded, or none — a draft that is not the publisher's reads as none);
 *   - `not_worker_kind`: the definition is of another kind (an entry definition) — a step runs only
 *     a worker-kind one;
 *   - `no_graph_projection`: the published version has no graph Object to link the step to.
 */
export const PROCEDURE_STEP_REFERENCE_REASON_VALUES = [
  'no_steps',
  'operation_not_published',
  'worker_not_published',
  'not_worker_kind',
  'no_graph_projection',
] as const;
export type ProcedureStepReferenceReason = (typeof PROCEDURE_STEP_REFERENCE_REASON_VALUES)[number];
export const ProcedureStepReferenceReasonSchema = asEnum(PROCEDURE_STEP_REFERENCE_REASON_VALUES);

/**
 * Why a member-management capability refused a well-formed request (`PrincipalOperationRefusedError`,
 * sent as 409 `conflict` with `details.reason`): `last_owner` (it would leave the workspace with no
 * active human owner), `self_disable` (disabling yourself), `platform_managed` (an agent or a
 * platform service account), `human_api_key` (a person signs in with a password, not an API key),
 * `reserved_name` (a display name reserved for platform identities), `disabled` (the Principal is
 * disabled — a removed membership — and its role no longer means anything: a person who should be
 * back is added again, as a new membership, legacy 730), `not_addable_back` (C-010: `add_member` with
 * a `principalId` that is no person's removed membership — a service account, or one that stopped
 * belonging to the person since). The console's copy is keyed by this type,
 * so a new reason does not compile until it has copy. Values are only ever added.
 */
export const PRINCIPAL_REFUSAL_REASON_VALUES = [
  'last_owner',
  'self_disable',
  'platform_managed',
  'human_api_key',
  'reserved_name',
  'disabled',
  'not_addable_back',
] as const;
export type PrincipalRefusalReason = (typeof PRINCIPAL_REFUSAL_REASON_VALUES)[number];
export const PrincipalRefusalReasonSchema = asEnum(PRINCIPAL_REFUSAL_REASON_VALUES);

/**
 * Turn status (design doc §9.2 DDL `activities(kind='agent_turn', status in (...))`, §13 "Turn 非法
 * 转移被拒"): `queued → running → completed | interrupted | failed`, every end state terminal. The
 * same three end states a `turnEnded` runtime event and the `TurnCompleted` outbox event carry.
 * `queued` (legacy 1180): the message is in the chat, and its Turn waits because the person's agent
 * — one process, one Turn at a time — is answering another of their chats.
 */
export const TURN_STATUS_VALUES = [
  'queued',
  'running',
  'completed',
  'interrupted',
  'failed',
] as const;
export type TurnStatus = (typeof TURN_STATUS_VALUES)[number];
export const TurnStatusSchema = asEnum(TURN_STATUS_VALUES);

/**
 * Objective outcome (S10 E1, docs/s10-evolution-plan-2026-10-04.md §3.4): "做对了吗", kept apart
 * from the execution status above ("跑完了吗"). Only the two given values are stored; `unknown` is
 * the absence of a record (`null` on the wire), the default for every Turn and Task. Lifecycle:
 * `unknown → achieved | not_achieved`, correctable once by the same giver (migrations/task/0006).
 */
export const OBJECTIVE_OUTCOME_VALUES = ['achieved', 'not_achieved'] as const;
export type ObjectiveOutcome = (typeof OBJECTIVE_OUTCOME_VALUES)[number];
export const ObjectiveOutcomeSchema = asEnum(OBJECTIVE_OUTCOME_VALUES);

// ---------------------------------------------------------------------------------------------
// S11 GoalRun, PlanRevision, StepRun (docs/goal-orchestration-and-admin-agent-plan-2026-10-16.md
// §3.1–§3.4; migrations/goal/0001). Execution state and objective outcome stay apart, as for Task.
// ---------------------------------------------------------------------------------------------

/**
 * GoalRun execution status (§3.4): `proposed → running ⇄ paused → verifying → completed`;
 * `running | paused | verifying → cancelling → cancelled`; `proposed → cancelled` (rejected or
 * expired before confirmation); any non-terminal status → `failed` (an unrecoverable engine error).
 * Terminal: `completed`, `cancelled`, `failed`.
 */
export const GOAL_RUN_STATUS_VALUES = [
  'proposed',
  'running',
  'paused',
  'verifying',
  'completed',
  'cancelling',
  'cancelled',
  'failed',
] as const;
export type GoalRunStatus = (typeof GOAL_RUN_STATUS_VALUES)[number];
export const GoalRunStatusSchema = asEnum(GOAL_RUN_STATUS_VALUES);

/**
 * Why a GoalRun is `paused` (§3.4, §4.7, §4.9) — set exactly while it is paused: the requester asked
 * (`requested`), its budget ran out (`budget_exhausted`, I-G6 — a pause, never a failure), no step
 * made progress for K decision points (`no_progress`), the requester no longer holds the authority
 * a next step needs (`authority_lost`, I-G7), a person must choose (`needs_decision`: verification
 * failed, an action was rejected or expired, a reconcile saw no effect), someone has to check a
 * target system by hand before anything else runs (`awaiting_reconcile`), or a step's Worker had
 * every model call refused by the platform (`model_refused`, legacy 589: a workspace budget of the
 * platform's, not the goal's own `budget_exhausted`; resumed by a person once it resets).
 */
export const GOAL_RUN_PAUSE_REASON_VALUES = [
  'requested',
  'budget_exhausted',
  'no_progress',
  'authority_lost',
  'needs_decision',
  'awaiting_reconcile',
  'model_refused',
] as const;
export type GoalRunPauseReason = (typeof GOAL_RUN_PAUSE_REASON_VALUES)[number];
export const GoalRunPauseReasonSchema = asEnum(GOAL_RUN_PAUSE_REASON_VALUES);

/**
 * The authority a person's pause of a GoalRun carries (S11 GO3b, goal/0004 `paused_by_authority`):
 * the requester paused their own run (`requester` — they may resume it), or a workspace owner
 * paused someone else's (`owner` — a hold: the requester cannot resume until an owner lifts it).
 * Absent when the advancer paused the run (budget, lost authority, a decision needed).
 */
export const GOAL_RUN_PAUSE_AUTHORITY_VALUES = ['requester', 'owner'] as const;
export type GoalRunPauseAuthority = (typeof GOAL_RUN_PAUSE_AUTHORITY_VALUES)[number];
export const GoalRunPauseAuthoritySchema = asEnum(GOAL_RUN_PAUSE_AUTHORITY_VALUES);

/**
 * A GoalRun's objective outcome (C-006 TR3b; docs/console-backend-followup-design-2026-12-03.md
 * §5.4, §5.12 「不判达成的结束」): one of {@link OBJECTIVE_OUTCOME_VALUES}, each resting on a basis
 * (I-G5, below), or `reported` (已汇报) — a read-only run a scheduled task started, with no
 * acceptance check at all, ended when its steps did. Nobody judged it, so it has no basis: it is
 * never a precedent and never counts in an achievement rate. A GoalRun's only — a Turn's and a
 * Task's outcome stays two-valued. The database allows `reported` only on a read-only Trigger's
 * run, written only on the `report` edge (goal/0023).
 */
export const GOAL_OUTCOME_VALUES = [...OBJECTIVE_OUTCOME_VALUES, 'reported'] as const;
export type GoalOutcome = (typeof GOAL_OUTCOME_VALUES)[number];
export const GoalOutcomeSchema = asEnum(GOAL_OUTCOME_VALUES);

/**
 * What a `completed` GoalRun's objective outcome (`achieved` / `not_achieved`,
 * {@link OBJECTIVE_OUTCOME_VALUES}; never `reported`, which rests on nothing) rests on (I-G5): a platform-run acceptance check the requester
 * confirmed (`verified_by_check`), the requester's own word (`requester`), or an independent review
 * (`reviewer_assessed`, W4). `agent_reported` — a Task outcome's basis in `wire/attribution.ts` —
 * is deliberately not one of them: neither a step's Worker nor the entry agent can declare a goal
 * achieved. Kept to these three by a DB CHECK.
 */
export const GOAL_OUTCOME_BASIS_VALUES = [
  'verified_by_check',
  'requester',
  'reviewer_assessed',
] as const;
export type GoalOutcomeBasis = (typeof GOAL_OUTCOME_BASIS_VALUES)[number];
export const GoalOutcomeBasisSchema = asEnum(GOAL_OUTCOME_BASIS_VALUES);

/**
 * RS3 (docs/goal-refutation-design-2026-12-23.md; `goal_refutations`, goal/0027): why the requester
 * says, after a GoalRun ended `achieved`, that it was not (a GoalRefutation) —
 *   - `wrong_at_completion`: the result was already wrong when the goal completed;
 *   - `surfaced_later`: it was right then, and a problem came up afterwards;
 *   - `not_by_this_run`: the result is right, but not this goal's doing (someone fixed it by hand
 *     meanwhile, or it already held before the goal started).
 * What a refuted goal counts as is the same for all three; the cause travels with the record. Not
 * a goal outcome, and not the `refuted` of a Skill draft's evaluation (the failure the draft aims
 * at is not shown fixed).
 */
export const GOAL_REFUTATION_CAUSE_VALUES = [
  'wrong_at_completion',
  'surfaced_later',
  'not_by_this_run',
] as const;
export type GoalRefutationCause = (typeof GOAL_REFUTATION_CAUSE_VALUES)[number];
export const GoalRefutationCauseSchema = asEnum(GOAL_REFUTATION_CAUSE_VALUES);

/**
 * S11 GO4a (plan §4.6, I-G5; `goal_acceptance_checks`, goal/0005): the kinds of a goal's acceptance
 * check — what the platform verifies, or the requester confirms, before a GoalRun is achieved:
 *   - `observe_predicate` (平台观察): an observe-class Operation, its params and a predicate over its
 *     result (`ObservationCheck`), observed by the platform for the requester;
 *   - `observe_absent` (平台确认不存在, S11 「门确认不存在」 B, goal/0011): an observe-class
 *     Operation that declares which of the target's answers mean "does not exist", and its params
 *     (`ObservationAbsenceCheck`), observed by the platform for the requester; met only when the
 *     gate answers the call as absent — what a goal that deletes or removes something is checked
 *     by;
 *   - `fact_predicate` (事实判定, S11 GO4c, goal/0007): a Fact of the graph between two Objects
 *     and a predicate over its properties (`FactCheck`), judged by the platform on a Fact observed
 *     since the round opened, and not by the goal's own doing;
 *   - `requester_confirm` (请求人确认): the requester says the goal is achieved — asked once every
 *     other check of the round passed. A plan with no acceptance check has one implicitly;
 *   - `review` (独立评审, S11 GO18, goal/0019): an independent reviewer Worker the platform starts
 *     scores what named steps produced against the check's criteria (`ReviewCheck`), once every
 *     check the platform makes in the round passed; the kernel works out from the scores whether
 *     it passes (`goal-review.ts` `reviewDerivation`) — the reviewer's word alone is not a
 *     verdict. A proxy indicator, not an observation of the world: an `achieved` resting on one
 *     is `reviewer_assessed`.
 * A step's own acceptance (S11 GO4b, `step_acceptance_checks`, goal/0006) has the platform's kinds
 * only (`observe_predicate`, `observe_absent`, `fact_predicate`): a step's acceptance never waits
 * on a person, and is never reviewed. A Worker step's may also hold
 *   - `observe_compare` (读数对照, OC-0): a value its Worker reported, against one the platform
 *     observes for itself (`ObserveCompareCheck`) — never a goal's own check. This version reads
 *     one a later version stored and makes none.
 */
export const GOAL_ACCEPTANCE_CHECK_KIND_VALUES = [
  'observe_predicate',
  'observe_absent',
  'fact_predicate',
  'requester_confirm',
  'review',
  'observe_compare',
] as const;
export type GoalAcceptanceCheckKind = (typeof GOAL_ACCEPTANCE_CHECK_KIND_VALUES)[number];
export const GoalAcceptanceCheckKindSchema = asEnum(GOAL_ACCEPTANCE_CHECK_KIND_VALUES);

/**
 * S11 GO4a (goal/0005): where one acceptance check of a verification round stands:
 *   - `pending` (验收中): not settled — an observation not made yet or tried again, a Fact not
 *     looked at yet or looked for again, a confirmation the requester has not given;
 *   - `passed` (通过): the observation (the Fact, GO4c) satisfied the predicate, or the requester
 *     confirmed;
 *   - `failed` (未通过): no observation (no Fact seen) satisfied the predicate by the last try —
 *     something was seen, and it was not what was expected;
 *   - `unavailable` (无法验收): nothing could be seen — the observation refused or unanswered by the
 *     last try, or no Fact that may serve as evidence by then (GO4c);
 *   - `superseded` (已作废): the round ended before the check settled — the run left verification
 *     (paused, cancelled, ended by the requester) or a newer round began.
 * Only `pending` moves, once, to one of the others. A step's acceptance checks (S11 GO4b,
 * `step_acceptance_checks`) stand the same way; a step's round ends when the step stops waiting on
 * it (it passed, failed, was superseded or cancelled) or its run stops running.
 */
export const GOAL_ACCEPTANCE_CHECK_STATUS_VALUES = [
  'pending',
  'passed',
  'failed',
  'unavailable',
  'superseded',
] as const;
export type GoalAcceptanceCheckStatus = (typeof GOAL_ACCEPTANCE_CHECK_STATUS_VALUES)[number];
export const GoalAcceptanceCheckStatusSchema = asEnum(GOAL_ACCEPTANCE_CHECK_STATUS_VALUES);

/**
 * S11 「门确认不存在」 B-c (goal/0012): where the baseline of an absence check (`observe_absent`)
 * stands — the platform's look, with the check's call, before the goal's work starts (for a check
 * a revision adds or re-calls once steps have started, before the run goes on), so that the thing's
 * absence afterwards can show it was removed while the goal ran (I-AB1: an absence check passes
 * only on a baseline that saw it):
 *   - `pending` (还没看): not looked at yet, or tried again;
 *   - `seen_present` (看到过): the gate answered with the thing — it was there;
 *   - `never_seen_present` (一开始就不在): the gate confirmed it was not there already — the check
 *     on that call can never pass (a look made after steps had started may find an earlier step's
 *     work);
 *   - `unavailable` (没看成): the look was refused, or not answered by the last try;
 *   - `superseded` (已作废): the run stopped running before it settled, or the plan in force no
 *     longer makes that call.
 * Only `pending` moves, once, to one of the others; the requester's resume takes a new baseline of
 * a check whose latest one did not see the thing.
 */
export const GOAL_ABSENCE_BASELINE_STATUS_VALUES = [
  'pending',
  'seen_present',
  'never_seen_present',
  'unavailable',
  'superseded',
] as const;
export type GoalAbsenceBaselineStatus = (typeof GOAL_ABSENCE_BASELINE_STATUS_VALUES)[number];
export const GoalAbsenceBaselineStatusSchema = asEnum(GOAL_ABSENCE_BASELINE_STATUS_VALUES);

/**
 * RS2 (docs/pre-work-baseline-design-2026-12-23.md §4, goal/0029): what the platform's look at one of
 * the goal's own checks (`observe_predicate`, `fact_predicate`) came to, made before the goal's
 * work by the rule the check itself is judged by:
 *   - `pending` (还没看): not looked at yet, or tried again;
 *   - `satisfied` (成立): the check held;
 *   - `unsatisfied` (不成立): it did not, or it could not be judged — there was no Fact, or the
 *     answer has nothing the predicate reads (`last_error` says which);
 *   - `unavailable` (没看成): the look was refused or not answered by the last try, or a Fact holds
 *     that is no evidence;
 *   - `superseded` (已作废): the run stopped running before it settled, or the plan in force no
 *     longer makes that check.
 * Only `pending` moves, once. Whether what was seen is what the check expects is not a status: it is
 * worked out from the check's `intent`, which a revision may change (`checkBaselineVerdict`).
 */
export const GOAL_CHECK_BASELINE_STATUS_VALUES = [
  'pending',
  'satisfied',
  'unsatisfied',
  'unavailable',
  'superseded',
] as const;
export type GoalCheckBaselineStatus = (typeof GOAL_CHECK_BASELINE_STATUS_VALUES)[number];
export const GoalCheckBaselineStatusSchema = asEnum(GOAL_CHECK_BASELINE_STATUS_VALUES);

/**
 * PlanRevision status: `proposed → accepted | rejected`. A revision's content never changes; which
 * accepted revision is in force is the GoalRun's `current_revision`, so "superseded" is derived
 * (an accepted revision older than the current one), not a status. Accepting requires the revision
 * to be based on the current one (I-G3's optimistic concurrency, a DB trigger).
 */
export const PLAN_REVISION_STATUS_VALUES = ['proposed', 'accepted', 'rejected'] as const;
export type PlanRevisionStatus = (typeof PLAN_REVISION_STATUS_VALUES)[number];
export const PlanRevisionStatusSchema = asEnum(PLAN_REVISION_STATUS_VALUES);

/**
 * StepRun status (§3.4): `pending` (dependencies not met) `→ ready → running` (a Task runs an
 * attempt) `⇄ waiting → succeeded | failed`; `failed → ready` for a retryable failure under the
 * attempt limit; `superseded` (a revision removed or redefined the step), `cancelled` (its GoalRun
 * was cancelled), `skipped`. Terminal: `succeeded`, `superseded`, `cancelled`, `skipped`.
 */
export const STEP_RUN_STATUS_VALUES = [
  'pending',
  'ready',
  'running',
  'waiting',
  'succeeded',
  'failed',
  'superseded',
  'cancelled',
  'skipped',
] as const;
export type StepRunStatus = (typeof STEP_RUN_STATUS_VALUES)[number];
export const StepRunStatusSchema = asEnum(STEP_RUN_STATUS_VALUES);

/**
 * GO19 (docs/procedure-steps-in-goals-design-2026-12-22.md §4.1): what one step of a goal's plan is
 * — the same words a Procedure's steps use:
 *   - `worker`: a Task of a published WorkerDefinition runs each attempt. A plan entry that does not
 *     say its kind is one, so every plan written before GO19 reads as it did;
 *   - `operation`: one call of a published execute-class Operation, raised by the platform for the
 *     goal's requester as an ActionRequest — policy and approval decide it like any other;
 *   - `approval`: a checkpoint a person passes before the steps after it may start. It approves no
 *     action.
 * A Procedure's `verify` step is no goal step: it becomes an acceptance check. The advancer runs
 * `worker` and `approval` steps so far, and a plan with an `operation` step is refused when it is
 * written (`ProposedGoalPlanSchema`, the kernel's `parsePlan`); that kind is here so that what a
 * later version stores can be read (§12 of the design).
 */
export const GOAL_STEP_KIND_VALUES = ['worker', 'operation', 'approval'] as const;
export type GoalStepKind = (typeof GOAL_STEP_KIND_VALUES)[number];
export const GoalStepKindSchema = asEnum(GOAL_STEP_KIND_VALUES);

/**
 * What a `waiting` StepRun waits on (§3.4, §4.8) — set exactly while it waits: an ActionRequest's
 * decision or execution (`approval`), a reconcile observation after an outcome-unknown action
 * (`reconcile`, §4.7), something outside the platform (`external`), or — S11 GO4b, §4.5, §4.6 — its
 * own acceptance checks once its work is done: the platform making them (`acceptance`, 验收中), or
 * a person, because a check could not be made (`acceptance_unavailable`, 无法验收: the run is paused
 * and resuming it verifies the step again). A check that was made and did not pass fails the step
 * `verification_failed` instead — the two never read alike. GO19: `step_approval`, an approval
 * step's person has yet to decide (`StepApprovalStatus`); `approval` stays an action's.
 */
export const STEP_RUN_WAITING_REASON_VALUES = [
  'approval',
  'reconcile',
  'external',
  'acceptance',
  'acceptance_unavailable',
  'step_approval',
] as const;
export type StepRunWaitingReason = (typeof STEP_RUN_WAITING_REASON_VALUES)[number];
export const StepRunWaitingReasonSchema = asEnum(STEP_RUN_WAITING_REASON_VALUES);

/**
 * Why a StepRun is `failed` (§4.7's failure classification) — set exactly while it is failed:
 *   - `transient`: the attempt's Task could not run or died (spawn failure, container crash), or
 *     an action of the step was not delivered (ActionRequest `failure_kind = not_delivered`) — a
 *     new attempt is safe;
 *   - `authority_lost`: the requester no longer holds what the step needs (Handle mint failed, 403);
 *   - `contract_violation`: the attempt ended without an accepted result — its output never met
 *     the step's output contract, or no result was reported (S11 GO5d-1: the step's first such
 *     attempt is redone once without a decision, the Worker told what was refused);
 *   - `verification_failed`: an acceptance check of the step was made and did not pass (S11
 *     GO4b) — a new attempt redoes the work, so only a person retries it;
 *   - `outcome_unknown`: an action may have run and the reconcile observation could not confirm
 *     it either way — never retried automatically;
 *   - `action_refused`: an action was refused by the gate or its target, rejected, expired or
 *     denied — asking again unchanged gets the same answer;
 *   - `not_approved` (GO19): the person an approval step asks said no, or did not answer in time —
 *     only the requester asks again, and no planning round looks for a way around it.
 * Only `transient` (within the attempt limit) and a step's first `contract_violation` are retried
 * without a decision; the others pause the GoalRun for one.
 */
export const STEP_RUN_FAILURE_CATEGORY_VALUES = [
  'transient',
  'authority_lost',
  'contract_violation',
  'verification_failed',
  'outcome_unknown',
  'action_refused',
  'not_approved',
] as const;
export type StepRunFailureCategory = (typeof STEP_RUN_FAILURE_CATEGORY_VALUES)[number];
export const StepRunFailureCategorySchema = asEnum(STEP_RUN_FAILURE_CATEGORY_VALUES);

/**
 * GO19 (design §7.4): where a StepApproval stands — one attempt of an approval step asking a person
 * whether the plan may go on. `approved` / `rejected` by that person, on the human channel;
 * `expired` when nobody decided in time (never a pass); `withdrawn` when the step was cancelled or a
 * revision removed or changed it. All four are final: asking again is a new StepApproval.
 */
export const STEP_APPROVAL_STATUS_VALUES = [
  'pending',
  'approved',
  'rejected',
  'expired',
  'withdrawn',
] as const;
export type StepApprovalStatus = (typeof STEP_APPROVAL_STATUS_VALUES)[number];
export const StepApprovalStatusSchema = asEnum(STEP_APPROVAL_STATUS_VALUES);

/** GO19a: a person's answer to a StepApproval (`decide_step_approval`). */
export const STEP_APPROVAL_DECISION_VALUES = ['approve', 'reject'] as const;
export type StepApprovalDecision = (typeof STEP_APPROVAL_DECISION_VALUES)[number];
export const StepApprovalDecisionSchema = asEnum(STEP_APPROVAL_DECISION_VALUES);

/**
 * GO19a (design §8.4): who wrote the question a StepApproval asks — the requester, the entry agent
 * that proposed the goal for them, or the goal planner in a revision they accepted. Whoever decides
 * may not see the goal, so the card says it.
 */
export const STEP_APPROVAL_PROMPT_AUTHOR_VALUES = ['requester', 'entry_agent', 'planner'] as const;
export type StepApprovalPromptAuthor = (typeof STEP_APPROVAL_PROMPT_AUTHOR_VALUES)[number];
export const StepApprovalPromptAuthorSchema = asEnum(STEP_APPROVAL_PROMPT_AUTHOR_VALUES);

/**
 * GO19a (design §13): which StepApprovals `list_step_approvals` lists — `to_decide`: pending, and
 * the caller may decide them now; `requested`: of the caller's own goals, whatever their status;
 * `decided`: the ones the caller decided.
 */
export const STEP_APPROVAL_VIEW_VALUES = ['to_decide', 'requested', 'decided'] as const;
export type StepApprovalView = (typeof STEP_APPROVAL_VIEW_VALUES)[number];
export const StepApprovalViewSchema = asEnum(STEP_APPROVAL_VIEW_VALUES);

// ---------------------------------------------------------------------------------------------
// S11 GO9a goal planning (docs/goal-orchestration-and-admin-agent-plan-2026-10-16.md §4.1, §4.3)
// ---------------------------------------------------------------------------------------------

/**
 * How far the requester lets the goal planner go on a GoalRun, given when they confirm it
 * (`goal_planner_delegations`, goal/0014, goal/0015). No row: the planner is not asked.
 *   - `propose`: when a step fails for a person, the run pauses, the planner proposes a revision of
 *     the plan and the requester decides on it (GO9a).
 *   - `apply_minor` (S11 GO9b): when a step fails for a person, the run keeps running while the
 *     planner proposes a revision; a minor one (`PlannerRevisionClass`) the platform accepts for
 *     the requester and the run goes on, a major one pauses the run for the requester to decide, as
 *     `propose` does. Under a pause the planner only proposes, as with `propose`.
 */
export const GOAL_PLANNER_MODE_VALUES = ['propose', 'apply_minor'] as const;
export type GoalPlannerMode = (typeof GOAL_PLANNER_MODE_VALUES)[number];
export const GoalPlannerModeSchema = asEnum(GOAL_PLANNER_MODE_VALUES);

/** The step failures a planning round opens for — the four that pause a GoalRun for a person's
 *  judgement on the plan: `contract_violation` after its rework, `transient` past the step's
 *  attempts, `action_refused`, `verification_failed`. */
export const PLANNING_FAILURE_CATEGORY_VALUES = [
  'contract_violation',
  'transient',
  'action_refused',
  'verification_failed',
] as const satisfies readonly StepRunFailureCategory[];
export type PlanningFailureCategory = (typeof PLANNING_FAILURE_CATEGORY_VALUES)[number];
export const PlanningFailureCategorySchema = asEnum(PLANNING_FAILURE_CATEGORY_VALUES);

/**
 * When a planning round was opened, which decides who settles what it proposes (goal/0015
 * `goal_planning_rounds.kind`):
 *   - `proposal`: the run was paused `needs_decision` — the requester decides (GO9a);
 *   - `autonomous` (S11 GO9b): the run kept running under an `apply_minor` leave — a minor revision
 *     is accepted by the platform for the requester, a major one pauses the run for them.
 */
export const PLANNING_ROUND_KIND_VALUES = ['proposal', 'autonomous'] as const;
export type PlanningRoundKind = (typeof PLANNING_ROUND_KIND_VALUES)[number];
export const PlanningRoundKindSchema = asEnum(PLANNING_ROUND_KIND_VALUES);

/**
 * S11 GO10b: the judgment point a planning round is for (goal/0016, its anchor):
 *   - `step_failure`: the failed attempt of a step the platform does not retry on its own (GO9a);
 *   - `goal_acceptance`: a verification round of the goal with a check the platform made that
 *     failed — every step succeeded, the goal's acceptance did not pass. Only ever a `proposal`
 *     round (I-PL6): the requester decides what the planner proposes.
 */
export const PLANNING_POINT_VALUES = ['step_failure', 'goal_acceptance'] as const;
export type PlanningPoint = (typeof PLANNING_POINT_VALUES)[number];
export const PlanningPointSchema = asEnum(PLANNING_POINT_VALUES);

/**
 * A planning round (goal/0014 `goal_planning_rounds`): one planner run at one failed attempt of a
 * step. `running → proposed` (its revision waits for the requester) `| applied` (S11 GO9b: an
 * `autonomous` round's minor revision, accepted by the platform for the requester) `|
 * no_revision` (the planner found no plan change that helps) `| failed` (no usable result, or no
 * planner could run) `| abandoned` (the run left the pause — or, for an `autonomous` round, the
 * running — the round was for, or its plan was revised).
 */
export const PLANNING_ROUND_STATUS_VALUES = [
  'running',
  'proposed',
  'applied',
  'no_revision',
  'failed',
  'abandoned',
] as const;
export type PlanningRoundStatus = (typeof PLANNING_ROUND_STATUS_VALUES)[number];
export const PlanningRoundStatusSchema = asEnum(PLANNING_ROUND_STATUS_VALUES);

/**
 * S11 GO9b: how much of a person's judgement a revision the planner proposed needs — the
 * platform's own rule over the plan, never the planner's say (`classifyPlannerRevision`). `major`
 * when any of {@link PLANNER_REVISION_MAJOR_REASON_VALUES} holds, otherwise `minor`. Only an
 * `autonomous` round's `minor` revision is accepted without the requester.
 */
export const PLANNER_REVISION_CLASS_VALUES = ['minor', 'major'] as const;
export type PlannerRevisionClass = (typeof PLANNER_REVISION_CLASS_VALUES)[number];
export const PlannerRevisionClassSchema = asEnum(PLANNER_REVISION_CLASS_VALUES);

/**
 * S11 GO9b: why a planner revision is `major`:
 *   - `goal_acceptance_changed`: what has to hold for the goal to be achieved changed;
 *   - `step_acceptance_changed`: a step not yet ended had its acceptance checks changed, or was
 *     removed with checks of its own;
 *   - `execution_step`: a new or changed step can act — its Worker may request actions, start
 *     Workers of its own (`nested`) or declares reconcile checks;
 *   - `gate_added`: a new or changed step reaches a gate the step it replaces (the same key in the
 *     plan in force) did not — even one the requester holds, even only to read: a revision the
 *     platform adopts on its own never widens what the run reads or calls;
 *   - `admission_blocked`: a new or changed step would not start without a person (a draft Skill
 *     to approve, a gate or capability the requester lacks, an excluded or unavailable Worker);
 *   - `stops_live_work`: a changed or removed step still has a Task running or an action in flight;
 *   - `unresolvable`: the platform could not work out what a step would be able to do;
 *   - `approval_step_changed` (GO19): an approval step is added, changed or removed, or a step no
 *     longer waits for one it depended on — who has to say yes is the requester's to change;
 *   - `deliverable_changed` (A3): the plan names another step or field as the goal's deliverable,
 *     or none any more — what the requester gets is theirs to change.
 */
export const PLANNER_REVISION_MAJOR_REASON_VALUES = [
  'goal_acceptance_changed',
  'step_acceptance_changed',
  'execution_step',
  'gate_added',
  'admission_blocked',
  'stops_live_work',
  'unresolvable',
  'approval_step_changed',
  'deliverable_changed',
] as const;
export type PlannerRevisionMajorReason = (typeof PLANNER_REVISION_MAJOR_REASON_VALUES)[number];
export const PlannerRevisionMajorReasonSchema = asEnum(PLANNER_REVISION_MAJOR_REASON_VALUES);

/**
 * Why a planning round `failed` or was `abandoned` — set exactly then:
 *   - `revision_budget_exhausted`: the run has made every revision its budget allows;
 *   - `token_budget_exhausted`: what is left of the goal's tokens is too little for a planner;
 *   - `planner_unavailable`: the workspace has no published planner WorkerDefinition (a workspace
 *     owner deprecated it);
 *   - `requester_cannot_start`: the requester cannot start a Worker now (disabled, a role that does
 *     not, the evaluation seal pausing their agents, a daily quota);
 *   - `step_keeps_failing` (S11 GO9b): the step failed again after two revisions the platform
 *     accepted for it, so the platform stops changing the plan on its own and asks the requester;
 *   - `task_failed`: the planner's Task ended without a result;
 *   - `invalid_revision`: what it proposed no longer passes the platform's checks;
 *   - `run_left_pause`: the run was resumed, cancelled or held by a workspace owner;
 *   - `run_not_running` (S11 GO9b): an `autonomous` round's run stopped running — paused, held or
 *     cancelled;
 *   - `plan_revised`: another revision was put in force.
 */
export const PLANNING_ROUND_OUTCOME_REASON_VALUES = [
  'revision_budget_exhausted',
  'token_budget_exhausted',
  'planner_unavailable',
  'requester_cannot_start',
  'step_keeps_failing',
  'task_failed',
  'invalid_revision',
  'run_left_pause',
  'run_not_running',
  'plan_revised',
] as const;
export type PlanningRoundOutcomeReason = (typeof PLANNING_ROUND_OUTCOME_REASON_VALUES)[number];
export const PlanningRoundOutcomeReasonSchema = asEnum(PLANNING_ROUND_OUTCOME_REASON_VALUES);

/** Who proposed a plan revision: a person (the requester's own revision, or the proposal they
 *  confirmed) or the goal planner (`proposed` until the requester decides — or, GO9b, until the
 *  platform accepts a minor one for them). */
export const PLAN_REVISION_PROPOSER_VALUES = ['person', 'planner'] as const;
export type PlanRevisionProposer = (typeof PLAN_REVISION_PROPOSER_VALUES)[number];
export const PlanRevisionProposerSchema = asEnum(PLAN_REVISION_PROPOSER_VALUES);

/** S11 GO9b: who accepted a plan revision — a person (`decidedBy`, by their own act), or the
 *  platform for the requester, under the `apply_minor` leave they gave when they confirmed the run
 *  (an `applied` planning round; `decidedBy` is then the requester whose leave it was). */
export const PLAN_REVISION_ACCEPTOR_VALUES = ['person', 'platform'] as const;
export type PlanRevisionAcceptor = (typeof PLAN_REVISION_ACCEPTOR_VALUES)[number];
export const PlanRevisionAcceptorSchema = asEnum(PLAN_REVISION_ACCEPTOR_VALUES);

// ---------------------------------------------------------------------------------------------
// S11 P1 ChangePlan (docs/goal-orchestration-and-admin-agent-plan-2026-10-16.md §3.1, §3.4, §5.4)
// ---------------------------------------------------------------------------------------------

/**
 * A workspace ChangeSegment's status (§3.4, P1's first cut — §5.4 "第一版收窄"). The owner previews a
 * segment (dry run, classification, digest — nothing stored) and applies it in one transaction, so a
 * segment row exists from `applied` on; verification can be re-run (`verified ⇄
 * verification_failed`); `rolled_back` is final. The states before application (`submitted`,
 * `validated`, `approved`, …) belong to segments whose proposer is not their approver, which AA3
 * brings.
 */
export const CHANGE_SEGMENT_STATUS_VALUES = [
  'applied',
  'verified',
  'verification_failed',
  'rolled_back',
] as const;
export type ChangeSegmentStatus = (typeof CHANGE_SEGMENT_STATUS_VALUES)[number];
export const ChangeSegmentStatusSchema = asEnum(CHANGE_SEGMENT_STATUS_VALUES);

/** What a ChangeItem is an intent to do (§5.4: a call of an existing publish / configuration
 *  capability): publish the next version of an ontology family (P1-A), of a Skill family, or of a
 *  `worker`-kind WorkerDefinition family (P1-D); publish a revision of a published Operation that
 *  changes how calls of it are governed, never what the gate runs (P1-E). */
export const CHANGE_ITEM_KIND_VALUES = [
  'ontology_version',
  'skill_version',
  'worker_definition_version',
  'operation_version',
] as const;
export type ChangeItemKind = (typeof CHANGE_ITEM_KIND_VALUES)[number];
export const ChangeItemKindSchema = asEnum(CHANGE_ITEM_KIND_VALUES);

/** The Operation fields an `operation_version` item may set (P1-E): what the workspace decides about
 *  calls of the Operation. Everything the gate runs — name, binding, params schema, result mapping,
 *  mode, reversibility, an ssh binding's blast radius — the gate holds every call to, and the MCP
 *  hints are the system's own claim, so neither is here. */
export const OPERATION_ITEM_FIELD_VALUES = [
  'description',
  'blast_radius',
  'auto_approvable',
  'await_decision',
  'reads',
  'writes',
] as const;
export type OperationItemField = (typeof OPERATION_ITEM_FIELD_VALUES)[number];
export const OperationItemFieldSchema = asEnum(OPERATION_ITEM_FIELD_VALUES);

/**
 * I-A4: a ChangeItem is `not_widening` only when every field it changes is on its kind's list of
 * changes proven not to widen authority; anything else is `authority_widening` and needs a person to
 * confirm that item by itself.
 */
export const CHANGE_ITEM_CLASSIFICATION_VALUES = ['not_widening', 'authority_widening'] as const;
export type ChangeItemClassification = (typeof CHANGE_ITEM_CLASSIFICATION_VALUES)[number];
export const ChangeItemClassificationSchema = asEnum(CHANGE_ITEM_CLASSIFICATION_VALUES);

/** Why one change of an item widens authority (I-A4; the kernel's whitelist classifier,
 *  `application/change-plan/classify.ts`, says where and which of these). */
export const CHANGE_WIDENING_REASON_VALUES = [
  /** A governance declaration that did not exist before (e.g. a new ActionType). */
  'added',
  /** A governance declaration that no longer exists: what it held in place falls back to a
   *  default nobody reviewed here, so its removal is not proven to narrow anything. */
  'removed',
  /** A field with a known order of strictness moved to a looser value. */
  'loosened',
  /** A field whose direction is not proven changed (any change to it needs confirmation). */
  'changed',
  /** A field no rule covers (whitelist: unknown is widening). */
  'unrecognized',
] as const;
export type ChangeWideningReasonCode = (typeof CHANGE_WIDENING_REASON_VALUES)[number];
export const ChangeWideningReasonCodeSchema = asEnum(CHANGE_WIDENING_REASON_VALUES);

/** How a segment was applied: `human` — the applier's own capability call; `platform` — the
 *  platform applied it on the workspace's behalf (workspace creation's default modules). */
export const CHANGE_CHANNEL_VALUES = ['human', 'platform'] as const;
export type ChangeChannelValue = (typeof CHANGE_CHANNEL_VALUES)[number];
export const ChangeChannelSchema = asEnum(CHANGE_CHANNEL_VALUES);

/** Where a segment's intent came from (§5.4 "一个核心，两种来源"): `pack` — a pack this deployment
 *  ships (a module is a pack with one ontology component); `admin_proposal` — a segment of an admin
 *  proposal a platform administrator's admin agent made, applied by this workspace's owner (S11
 *  AA3b-2). */
export const CHANGE_SOURCE_KIND_VALUES = ['pack', 'admin_proposal'] as const;
export type ChangeSourceKind = (typeof CHANGE_SOURCE_KIND_VALUES)[number];
export const ChangeSourceKindSchema = asEnum(CHANGE_SOURCE_KIND_VALUES);

/**
 * S11 AA3b-2 (F5): why an intent of an admin proposal's segment does not resolve in the workspace
 * it is addressed to — its owner's dry run lists each, and the segment cannot be applied while one
 * is there (409 `admin_proposal_segment_blocked`):
 *  - `name_taken`: the Worker's name here is the workspace's entry agent definition's, not a
 *    `worker` one's;
 *  - `name_ambiguous`: more than one `worker` WorkerDefinition here goes by that name;
 *  - `gate_not_enabled`: this workspace has not enabled the gate instance the intent names;
 *  - `unresolved_references`: the Worker names what is not here — a Skill with no published version
 *    (and no earlier intent of the segment publishing it), or a capability a Worker can never hold
 *    (`unresolved_references` is what publishing it would refuse with);
 *  - `operation_not_found`: the gate this workspace enabled has no published Operation by that name;
 *  - `operation_revision_invalid`: what the intent sets does not make a valid revision of the
 *    Operation as it is here (a description the rules refuse, a field the gate's own definition
 *    fixes — an ssh binding's `blast_radius`);
 *  - `worker_system_not_connected` (S11 AA5f): the Worker names a system (`systems`) this workspace
 *    has no connected gate of, and has no gates of its own yet — applying would bind it to none, and
 *    binding it later publishes its next version, which leaves this segment's item `replaced`. One
 *    blocker per such system (`connector`), with where it stands (`gateAvailability`).
 */
export const ADMIN_PROPOSAL_ITEM_BLOCKER_VALUES = [
  'name_taken',
  'name_ambiguous',
  'unresolved_references',
  'gate_not_enabled',
  'operation_not_found',
  'operation_revision_invalid',
  'worker_system_not_connected',
] as const;
export type AdminProposalItemBlocker = (typeof ADMIN_PROPOSAL_ITEM_BLOCKER_VALUES)[number];
export const AdminProposalItemBlockerSchema = asEnum(ADMIN_PROPOSAL_ITEM_BLOCKER_VALUES);

/**
 * S11 AA3c-2 (F-c1): for a `gate_not_enabled` blocker, where the gate instance the intent names
 * stands for this workspace — the pack requirements' two states short of `connected`
 * (`PACK_REQUIREMENT_STATE_VALUES`), by instance rather than by connector (for a
 * `worker_system_not_connected` one, S11 AA5f, by connector: the pack requirement's own state):
 *  - `can_enable`: the platform offers it (`enabled`, on a `platform_preset` connector): the owner
 *    enables it here (`enable_gate_instance`, with its own manifest review) and previews again;
 *  - `needs_platform`: it is not offered yet — no such instance, or not `enabled` (a new instance
 *    of the proposal's platform segment is `discovered` until a platform administrator reviews its
 *    manifest and enables it), or its connector is not offered to workspaces.
 */
export const ADMIN_PROPOSAL_GATE_AVAILABILITY_VALUES = ['can_enable', 'needs_platform'] as const;
export type AdminProposalGateAvailability =
  (typeof ADMIN_PROPOSAL_GATE_AVAILABILITY_VALUES)[number];
export const AdminProposalGateAvailabilitySchema = asEnum(ADMIN_PROPOSAL_GATE_AVAILABILITY_VALUES);

/**
 * S11 AA5f: where the gates a proposed Worker publishes in the workspace applying it come from:
 *  - `workspace`: its head here has gates of its own (possibly none, an owner's earlier choice) —
 *    kept, as a pack's install keeps them;
 *  - `apply`: it names its systems and has no gates here yet, so this apply binds it to the
 *    connected gates of those systems the owner keeps (every one unless they kept fewer; keeping
 *    none publishes `gates: []`, kept like any other choice);
 *  - `none`: it names no system and has no gates here — it publishes none.
 */
export const ADMIN_PROPOSAL_WORKER_GATE_SOURCE_VALUES = ['workspace', 'apply', 'none'] as const;
export type AdminProposalWorkerGateSource =
  (typeof ADMIN_PROPOSAL_WORKER_GATE_SOURCE_VALUES)[number];
export const AdminProposalWorkerGateSourceSchema = asEnum(ADMIN_PROPOSAL_WORKER_GATE_SOURCE_VALUES);

/**
 * An applied item's target now (S11 P1-B, read at the time of the call): `in_effect` — what the item
 * wrote is still there (the version it published is its family's head: the latest published
 * version of the ontology family, Skill or WorkerDefinition; for an Operation, its one published
 * version); `replaced` — something written later took its place; `not_installed` — the target no
 * longer exists (a family, or an Operation, with no published version).
 */
export const CHANGE_ITEM_STATE_VALUES = ['in_effect', 'replaced', 'not_installed'] as const;
export type ChangeItemState = (typeof CHANGE_ITEM_STATE_VALUES)[number];
export const ChangeItemStateSchema = asEnum(CHANGE_ITEM_STATE_VALUES);

/**
 * Who started a segment's verification run (S11 P1-E, `verify_change_segment`): `manual` — a
 * person asked for it; `system` — the platform ran it right after an install, as the person who
 * installed.
 */
export const CHANGE_VERIFICATION_TRIGGER_VALUES = ['manual', 'system'] as const;
export type ChangeVerificationTrigger = (typeof CHANGE_VERIFICATION_TRIGGER_VALUES)[number];
export const ChangeVerificationTriggerSchema = asEnum(CHANGE_VERIFICATION_TRIGGER_VALUES);

/**
 * Where a system a pack needs (a connector it `requires`) stands in this workspace (S11 P1-E; S10
 * plan §3.3 I-P3: a gate is a code component, so a pack only checks it is in place):
 * `connected` — the workspace has a gate of that connector the platform has not cut off;
 * `can_enable` — the platform offers an instance of it the owner can enable here, or the workspace's
 *   owner detached a gate of it and can reattach it (C-011);
 * `needs_platform` — neither: a platform administrator has to add or turn on an instance first.
 * (P1-E2 dropped `can_connect`: a workspace connects only the four generic transports itself, and a
 * pack never requires one of those, so a pack's system could never be in it.)
 */
export const PACK_REQUIREMENT_STATE_VALUES = ['connected', 'can_enable', 'needs_platform'] as const;
export type PackRequirementState = (typeof PACK_REQUIREMENT_STATE_VALUES)[number];
export const PackRequirementStateSchema = asEnum(PACK_REQUIREMENT_STATE_VALUES);

/**
 * Why an item of a segment cannot be rolled back now (S11 P1-B, §3.4 "逆操作遇到中间被别人改过的版本
 * 时停下不覆盖"): `replaced` — its target was changed after it (roll that change back first, or it was
 * made outside the ChangePlan core); `not_installed` — its target no longer exists; `restored_
 * version_missing` — the state it would return to is gone; `namespace_conflict` — what it would
 * restore declares a type name another ontology family has taken since (I-P1); `revision_pending`
 * — its target, an Operation, has a revision draft under review, which a rollback would neither
 * overwrite nor publish past (P1-E: publish or discard that draft first);
 * `link_endpoint_undeclared` — afterwards a LinkType end would name an ObjectType no published
 * ontology family declares: one the restored version names that is gone, or one another family
 * names that the rollback takes away (legacy 303).
 */
export const CHANGE_ROLLBACK_BLOCKER_VALUES = [
  'replaced',
  'not_installed',
  'restored_version_missing',
  'namespace_conflict',
  'revision_pending',
  'link_endpoint_undeclared',
] as const;
export type ChangeRollbackBlocker = (typeof CHANGE_ROLLBACK_BLOCKER_VALUES)[number];
export const ChangeRollbackBlockerSchema = asEnum(CHANGE_ROLLBACK_BLOCKER_VALUES);

/**
 * Which ChangeItem put a family's installed version there (S11 §3.2 `Object changed_by ChangeItem`;
 * an ontology family, a Skill or a WorkerDefinition): `recorded` — an item of an applied segment;
 * `provenance_unknown` — installed before P1, or published outside the ChangePlan core
 * (`publish_ontology_version`, `publish_skill`, `publish_worker_definition`, `seed-domain-pack`), so
 * nothing records it and it cannot be rolled back from here; `not_installed` — no published version.
 */
export const CHANGE_PROVENANCE_STATUS_VALUES = [
  'recorded',
  'provenance_unknown',
  'not_installed',
] as const;
export type ChangeProvenanceStatus = (typeof CHANGE_PROVENANCE_STATUS_VALUES)[number];
export const ChangeProvenanceStatusSchema = asEnum(CHANGE_PROVENANCE_STATUS_VALUES);

// ---------------------------------------------------------------------------------------------
// S11 AA3b Admin proposals (docs/goal-orchestration-and-admin-agent-plan-2026-10-16.md §3.1–
// §3.3, §5.4): what an admin agent proposes from its trial workspace for people to apply elsewhere
// (migration governance 0032; kernel `application/change-plan/admin-proposals.ts`).
// ---------------------------------------------------------------------------------------------

/**
 * A proposed segment's status (transitions.ts `ADMIN_PROPOSAL_SEGMENT_EDGES`; the database's
 * `admin_proposal_segments_guard` holds the same edges). `proposed` until its authority decides it:
 * `applied` (AA3b-2: by the owner of its target workspace, then `rolled_back` when that owner rolls
 * the change back) or `rejected` with a reason; or `withdrawn` by the administrator who proposed it
 * (through their agent or in the console). `rejected`, `withdrawn` and `rolled_back` are final.
 */
export const ADMIN_PROPOSAL_SEGMENT_STATUS_VALUES = [
  'proposed',
  'applied',
  'rejected',
  'withdrawn',
  'rolled_back',
] as const;
export type AdminProposalSegmentStatus = (typeof ADMIN_PROPOSAL_SEGMENT_STATUS_VALUES)[number];
export const AdminProposalSegmentStatusSchema = asEnum(ADMIN_PROPOSAL_SEGMENT_STATUS_VALUES);

/**
 * Who decides a proposed segment: `workspace` — the owner of its target workspace; `platform` — a
 * platform administrator, on the platform plane (S11 AA3c: at most one per proposal, and only
 * {@link ADMIN_PROPOSAL_PLATFORM_ITEM_KIND_VALUES} in it). When a proposal has a platform segment,
 * each of its workspace segments depends on it: it is applied only once the platform segment is.
 */
export const ADMIN_PROPOSAL_SEGMENT_AUTHORITY_VALUES = ['workspace', 'platform'] as const;
export type AdminProposalSegmentAuthority =
  (typeof ADMIN_PROPOSAL_SEGMENT_AUTHORITY_VALUES)[number];
export const AdminProposalSegmentAuthoritySchema = asEnum(ADMIN_PROPOSAL_SEGMENT_AUTHORITY_VALUES);

/**
 * What a platform segment may change (S11 AA3c F6, the whitelist): `gate_instance` — a new gate-host
 * instance, created as `create_gate_instance` creates one. Nothing else: no kind here reaches a user,
 * a member, a workspace, a platform setting, a model, a runtime image or a token (§3.2 — a guard
 * test holds the list to this). A workspace segment never carries one.
 */
export const ADMIN_PROPOSAL_PLATFORM_ITEM_KIND_VALUES = ['gate_instance'] as const;
export type AdminProposalPlatformItemKind =
  (typeof ADMIN_PROPOSAL_PLATFORM_ITEM_KIND_VALUES)[number];
export const AdminProposalPlatformItemKindSchema = asEnum(ADMIN_PROPOSAL_PLATFORM_ITEM_KIND_VALUES);

/**
 * Why a platform segment's `gate_instance` cannot be created as proposed now (S11 AA3c F-c7) — its
 * dry run on the platform plane lists each, and the segment cannot be applied while one is there
 * (409 `admin_proposal_segment_blocked`):
 *  - `gate_id_taken`: a gate instance already has that id;
 *  - `connector_preset_not_found`: this deployment ships no preset of that name;
 *  - `connector_kind_mismatch`: the connector it names is of another transport kind;
 *  - `connector_packaged`: the connector belongs to a packaged gate;
 *  - `connector_not_offerable`: the connector exists and is not `platform_preset`, so no workspace
 *    could enable the instance from the catalog.
 */
export const ADMIN_PROPOSAL_PLATFORM_ITEM_BLOCKER_VALUES = [
  'gate_id_taken',
  'connector_preset_not_found',
  'connector_kind_mismatch',
  'connector_packaged',
  'connector_not_offerable',
] as const;
export type AdminProposalPlatformItemBlocker =
  (typeof ADMIN_PROPOSAL_PLATFORM_ITEM_BLOCKER_VALUES)[number];
export const AdminProposalPlatformItemBlockerSchema = asEnum(
  ADMIN_PROPOSAL_PLATFORM_ITEM_BLOCKER_VALUES,
);

/**
 * Who withdrew a segment, or what: `agent` — the administrator through their admin agent; `human`
 * — a platform administrator in the console; `platform_segment` — the proposal's platform segment
 * was rejected or rolled back, so a workspace segment that depended on it could no longer be applied
 * (S11 AA3c, in the platform administrator's transaction).
 */
export const ADMIN_PROPOSAL_WITHDRAWN_ORIGIN_VALUES = [
  'human',
  'agent',
  'platform_segment',
] as const;
export type AdminProposalWithdrawnOrigin = (typeof ADMIN_PROPOSAL_WITHDRAWN_ORIGIN_VALUES)[number];
export const AdminProposalWithdrawnOriginSchema = asEnum(ADMIN_PROPOSAL_WITHDRAWN_ORIGIN_VALUES);

/**
 * A platform change segment's status (S11 AA3c): what a platform segment's apply recorded on the
 * platform — `applied`, then `rolled_back` when a platform administrator rolls it back.
 */
export const PLATFORM_CHANGE_SEGMENT_STATUS_VALUES = ['applied', 'rolled_back'] as const;
export type PlatformChangeSegmentStatus = (typeof PLATFORM_CHANGE_SEGMENT_STATUS_VALUES)[number];
export const PlatformChangeSegmentStatusSchema = asEnum(PLATFORM_CHANGE_SEGMENT_STATUS_VALUES);

/**
 * What a platform administrator still does after a `gate_instance` is created, before a workspace
 * can enable it (S11 AA3c F-c2), in order: `enter_shared_credential` — a `shared` instance's one
 * credential, on the gate host (`issue_gate_host_token`); `await_announce` — the gate host takes the
 * instance over and announces its Operations; `review_and_enable` — review them and set the instance
 * `enabled` (`update_gate_instance`).
 */
export const GATE_INSTANCE_NEXT_STEP_VALUES = [
  'enter_shared_credential',
  'await_announce',
  'review_and_enable',
] as const;
export type GateInstanceNextStep = (typeof GATE_INSTANCE_NEXT_STEP_VALUES)[number];
export const GateInstanceNextStepSchema = asEnum(GATE_INSTANCE_NEXT_STEP_VALUES);

/**
 * What rolling back a `gate_instance` item does to its instance (S11 AA3c F-c3): `disable` — sets it
 * `disabled` (a `lost` one comes back disabled); `already_disabled` — it is disabled already, so
 * nothing is written; `gone` — it was deleted since, so there is nothing to disable.
 */
export const PLATFORM_CHANGE_ROLLBACK_ACTION_VALUES = [
  'disable',
  'already_disabled',
  'gone',
] as const;
export type PlatformChangeRollbackAction = (typeof PLATFORM_CHANGE_ROLLBACK_ACTION_VALUES)[number];
export const PlatformChangeRollbackActionSchema = asEnum(PLATFORM_CHANGE_ROLLBACK_ACTION_VALUES);

/**
 * The fields of a gate instance a `gate_instance` item wrote that rolling it back compares (S11
 * AA3c F-c3): changed since, it is someone else's instance now, and the rollback stops (409
 * `platform_change_drifted`). Its status, display name, trust, health and Operations are not
 * compared: enabling it, renaming it and its heartbeat are what happens to an instance after it is
 * created.
 */
export const GATE_INSTANCE_DRIFT_FIELD_VALUES = [
  'connector',
  'transportKind',
  'target',
  'credentialMode',
  'manifestSource',
  'preset',
] as const;
export type GateInstanceDriftField = (typeof GATE_INSTANCE_DRIFT_FIELD_VALUES)[number];
export const GateInstanceDriftFieldSchema = asEnum(GATE_INSTANCE_DRIFT_FIELD_VALUES);

/**
 * A proposal's status, derived from its segments' and never stored (`adminProposalStatusOf`):
 * `proposed` — a segment still awaits its decision and none is applied; `partially_applied` — some
 * segment is applied and not every one; `applied` — every segment is; `closed` — none awaits a
 * decision and none is applied (rejected, withdrawn or rolled back).
 */
export const ADMIN_PROPOSAL_STATUS_VALUES = [
  'proposed',
  'partially_applied',
  'applied',
  'closed',
] as const;
export type AdminProposalStatus = (typeof ADMIN_PROPOSAL_STATUS_VALUES)[number];
export const AdminProposalStatusSchema = asEnum(ADMIN_PROPOSAL_STATUS_VALUES);

/** {@link ADMIN_PROPOSAL_STATUS_VALUES}' rule, from the segments' statuses. A proposal always has a
 *  segment when proposed; one whose segments are all gone (each target workspace purged) is
 *  `closed`. */
export function adminProposalStatusOf(
  segments: readonly AdminProposalSegmentStatus[],
): AdminProposalStatus {
  const applied = segments.filter((status) => status === 'applied').length;
  if (applied > 0) return applied === segments.length ? 'applied' : 'partially_applied';
  return segments.includes('proposed') ? 'proposed' : 'closed';
}

/**
 * What a workspace has of a pack, or of one of its components (S11 P1-C, Pack Contract v1; derived
 * from each component's current content, never stored): `not_installed` — nothing; `up_to_date` —
 * the latest version's content; `outdated` — an older version's; `customized` — content no version
 * of the pack has (published outside it, or only part of a version). The same four as a module's
 * (`ModuleInstallStatusWireSchema`, a module being a pack with one component).
 */
export const PACK_INSTALL_STATUS_VALUES = [
  'not_installed',
  'up_to_date',
  'outdated',
  'customized',
] as const;
export type PackInstallStatus = (typeof PACK_INSTALL_STATUS_VALUES)[number];
export const PackInstallStatusSchema = asEnum(PACK_INSTALL_STATUS_VALUES);

/**
 * Where a pack comes from (S11 AA5d): `builtin` — the image's own `packs/`; `extra` — the
 * deployment's extra packs directory (`EXTRA_PACKS_DIR`, the host's `config/packs/`): an applied
 * admin proposal exported as a pack, or an organization's own. Both are Pack Contract v1 and install
 * the same way; an extra pack is never a module.
 */
export const PACK_SOURCE_VALUES = ['builtin', 'extra'] as const;
export type PackSource = (typeof PACK_SOURCE_VALUES)[number];
export const PackSourceSchema = asEnum(PACK_SOURCE_VALUES);

/**
 * S11 AA5d-2: why an applied workspace segment of an admin proposal cannot be exported as a pack
 * (`export_admin_proposal_pack`, 409 `admin_proposal_pack_not_exportable`, `details.problems[].code`):
 *  - `segment_not_applied`: the segment is not `applied` now (proposed, rejected, withdrawn, or
 *    rolled back) — only what a workspace applied is exported;
 *  - `not_verified`: what it applied is not verified in that workspace now (its latest
 *    verification did not pass, or none ran) — the system's check (governance 0039);
 *  - `suspected_credentials`: something the pack would carry looks like a credential (by path, never
 *    the value) — a pack ships none, so nothing is masked into it;
 *  - `component_name_invalid`: a Skill's or Worker's name is not a pack component's (lower-case
 *    words joined by hyphens, starting with a letter) — a proposal's Worker name is free text, and a
 *    Skill's may start with a digit;
 *  - `worker_skill_outside`: a Worker mounts a Skill the segment does not bring — a pack's Worker
 *    mounts the pack's own Skills;
 *  - `component_owned`: an item changes a component a pack of this deployment has;
 *  - `pack_name_taken`: this deployment already has a different pack by the proposal's source name;
 *  - `no_components`: nothing of the segment goes into a pack (only Operation changes, say);
 *  - `not_a_valid_pack`: the files, read back by the registry's own loader, are refused or differ
 *    from what the segment applied (a Skill's text a pack file cannot keep as it is, say).
 */
export const ADMIN_PROPOSAL_PACK_EXPORT_PROBLEM_VALUES = [
  'segment_not_applied',
  'not_verified',
  'suspected_credentials',
  'component_name_invalid',
  'worker_skill_outside',
  'component_owned',
  'pack_name_taken',
  'no_components',
  'not_a_valid_pack',
] as const;
export type AdminProposalPackExportProblem =
  (typeof ADMIN_PROPOSAL_PACK_EXPORT_PROBLEM_VALUES)[number];
export const AdminProposalPackExportProblemSchema = asEnum(
  ADMIN_PROPOSAL_PACK_EXPORT_PROBLEM_VALUES,
);

// ---------------------------------------------------------------------------------------------
// §5.5 Publishable lifecycle (OntologyVersion / WorkerDefinition / Skill / Procedure / Manifest)
// ---------------------------------------------------------------------------------------------

/**
 * Publishable status (§5.5, §5.1.4, I12, I16): `draft → published → deprecated`, shared by every
 * platform meta-object that can only be published over the human channel.
 */
export const PUBLISHABLE_STATUS_VALUES = ['draft', 'published', 'deprecated'] as const;
export type PublishableStatus = (typeof PUBLISHABLE_STATUS_VALUES)[number];
export const PublishableStatusSchema = asEnum(PUBLISHABLE_STATUS_VALUES);

/**
 * Operation status (legacy 278, UX acceptance of #577): the publishable lifecycle plus one terminal
 * state, `discarded` — a draft the workspace decided not to publish (`discard_operation_draft`).
 * Unlike the other registries' drafts (`DRAFT_KIND_VALUES` below, deleted outright), an Operation
 * draft is a graph Object with an `exposes` Fact and provenance pointing at it, so it is never
 * deleted: the row stays, marked, and every directory read leaves it out. A discarded row's
 * `version` is never reused — the identity's next draft takes the version above it.
 */
export const OPERATION_STATUS_VALUES = [...PUBLISHABLE_STATUS_VALUES, 'discarded'] as const;
export type OperationStatus = (typeof OPERATION_STATUS_VALUES)[number];
export const OperationStatusSchema = asEnum(OPERATION_STATUS_VALUES);

/**
 * Draft kind (S8 W3 K2, leftover 82; `ontology_version` added by leftover 99): the
 * `Publishable`-lifecycle registries whose `draft` rows are proposer-private (I16) and can be
 * discarded (`discard_draft`, manual). The periodic expiry sweep covers only the first three
 * (`ontology_version` drafts are discard-only) — see `packages/kernel/src/application/worker/draft-lifecycle.ts`. Not
 * a fourth `PublishableStatus` value: discard/expiry delete the row outright rather than adding a
 * `discarded`/`expired` terminal status. Operation drafts are not one of these kinds: they are
 * discarded as a status (`OPERATION_STATUS_VALUES` above, `discard_operation_draft`).
 */
export const DRAFT_KIND_VALUES = [
  'worker_definition',
  'skill',
  'procedure',
  'ontology_version',
] as const;
export type DraftKind = (typeof DRAFT_KIND_VALUES)[number];
export const DraftKindSchema = asEnum(DRAFT_KIND_VALUES);

/**
 * S11 AA3a (legacy 293): who wrote a version of one of the `DRAFT_KIND_VALUES` registries.
 * - `human`: a person — a human Principal over the human channel, or by an action of theirs that
 *   writes content they reviewed (installing a pack, applying a change segment, the CLI).
 * - `agent`: not a person — an agent session through its Handle (an entry agent, a Worker's
 *   report, an admin agent), or a service Principal's API key over the human channel (an
 *   automation credential).
 * - `platform`: the kernel's own template, written with no caller — a new workspace's entry agent
 *   and platform-meta ontology, the goal planner's definition.
 * Derived by the kernel from how the row is written (a capability call's channel and the calling
 * Principal's kind), never taken from the caller, and fixed once written. Absent on rows written
 * before it was recorded (unknown). `proposedBy` stays the Principal the version is for: an entry
 * or admin agent drafts on its person's behalf, so the Principal alone does not say which wrote
 * it.
 */
export const DRAFT_ORIGIN_VALUES = ['human', 'agent', 'platform'] as const;
export type DraftOrigin = (typeof DRAFT_ORIGIN_VALUES)[number];
export const DraftOriginSchema = asEnum(DRAFT_ORIGIN_VALUES);

/**
 * E2-0b (review #493 on #764, F2): the draft kinds `reject_draft` takes — the two families whose
 * next version waits on a pending draft (`draft_pending`, S11 W1a E2-0). Rejecting deletes the row
 * like discard and expiry (no fourth `PublishableStatus` value), by the reviewer rather than the
 * proposer.
 */
export const REJECTABLE_DRAFT_KIND_VALUES = ['skill', 'procedure'] as const;
export type RejectableDraftKind = (typeof REJECTABLE_DRAFT_KIND_VALUES)[number];
export const RejectableDraftKindSchema = asEnum(REJECTABLE_DRAFT_KIND_VALUES);

// ---------------------------------------------------------------------------------------------
// §5.5 CapabilityGrant
// ---------------------------------------------------------------------------------------------

/** Grant status (§5.5): `active → revoked | expired`. */
export const GRANT_STATUS_VALUES = ['active', 'revoked', 'expired'] as const;
export type GrantStatus = (typeof GRANT_STATUS_VALUES)[number];
export const GrantStatusSchema = asEnum(GRANT_STATUS_VALUES);

// ---------------------------------------------------------------------------------------------
// §5.1.4 Connection (S2.13): `requested → completed | cancelled`.
// ---------------------------------------------------------------------------------------------

/** ConnectionRequest status (S2.13, docs/development-tasks.md S2.13; design doc §5.1.4
 *  Connection "建立"): a human-facing card produced by `request_connection`, resolved by the
 *  owner's `create_connection` (this repo's implementation of the task brief's
 *  `complete_connection`, see governance/connections/service.ts's own doc comment). */
export const CONNECTION_REQUEST_STATUS_VALUES = ['requested', 'completed', 'cancelled'] as const;
export type ConnectionRequestStatus = (typeof CONNECTION_REQUEST_STATUS_VALUES)[number];
export const ConnectionRequestStatusSchema = asEnum(CONNECTION_REQUEST_STATUS_VALUES);

/** How a gate holds the credential it acts with: `shared`, one credential for the whole gate;
 *  `connected_account`, one per Principal, entered by each member. Either way the credential goes
 *  to the gate, never to the kernel. A gate-host instance's `credentialMode` (its definition, a
 *  connector preset, the audit of creating it) and `create_connection`'s `credentialKind` take
 *  these values. Legacy 757: the one list every wire schema, the kernel and the console read. */
export const GATE_CREDENTIAL_MODE_VALUES = ['shared', 'connected_account'] as const;
export type GateCredentialMode = (typeof GATE_CREDENTIAL_MODE_VALUES)[number];
export const GateCredentialModeSchema = asEnum(GATE_CREDENTIAL_MODE_VALUES);

/** Whether `value` is one of `GATE_CREDENTIAL_MODE_VALUES`. */
export function isGateCredentialMode(value: unknown): value is GateCredentialMode {
  return (GATE_CREDENTIAL_MODE_VALUES as readonly unknown[]).includes(value);
}

// ---------------------------------------------------------------------------------------------
// §5.1.4 Operation / Capability metadata
// ---------------------------------------------------------------------------------------------

/** Operation / capability mode (§5.1.4, §9.3): observe (read-only) vs execute (governed write). */
export const OPERATION_MODE_VALUES = ['observe', 'execute'] as const;
export type OperationMode = (typeof OPERATION_MODE_VALUES)[number];
export const OperationModeSchema = asEnum(OPERATION_MODE_VALUES);

/** Blast radius (§5.1.4, §11): low auto-approves by default; medium/high require a human. */
export const BLAST_RADIUS_VALUES = ['low', 'medium', 'high'] as const;
export type BlastRadius = (typeof BLAST_RADIUS_VALUES)[number];
export const BlastRadiusSchema = asEnum(BLAST_RADIUS_VALUES);

/**
 * Policy decision (§5.1.4 Policy "allow / require_approval / deny", §5.4 I7/I8; §9.2
 * `action_requests.policy_decision` CHECK, migrations/governance/0003_action_requests.sql). Gap
 * flagged by S2.1 (see that migration's own header comment and
 * packages/kernel/src/adapters/db/governance-schema.test.ts's `KNOWN_UNMAPPED_CHECKS`): this is
 * the `packages/shared` counterpart the policy engine (S2.2) owns.
 */
export const POLICY_DECISION_VALUES = ['allow', 'require_approval', 'deny'] as const;
export type PolicyDecision = (typeof POLICY_DECISION_VALUES)[number];
export const PolicyDecisionSchema = asEnum(POLICY_DECISION_VALUES);

/** Capability channel (§5.3, §9.3): human (web/API-key) vs handle (agent Handle, MCP/tool calls). */
export const CAPABILITY_CHANNEL_VALUES = ['human', 'handle'] as const;
export type CapabilityChannel = (typeof CAPABILITY_CHANNEL_VALUES)[number];
export const CapabilityChannelSchema = asEnum(CAPABILITY_CHANNEL_VALUES);

/** WorkerDefinition kind (§5.1.4, §9.2 `worker_definitions.kind` CHECK): entry vs worker. */
export const WORKER_DEFINITION_KIND_VALUES = ['entry', 'worker'] as const;
export type WorkerDefinitionKind = (typeof WORKER_DEFINITION_KIND_VALUES)[number];
export const WorkerDefinitionKindSchema = asEnum(WORKER_DEFINITION_KIND_VALUES);

/** Platform extension mode (§7.4 `NEXTTIME_MODE`): entry / worker / interactive (your local pi) /
 *  admin (S11 AA4c-2: a platform administrator's admin agent, in its own resident container). */
export const EXTENSION_MODE_VALUES = ['entry', 'worker', 'interactive', 'admin'] as const;
export type ExtensionMode = (typeof EXTENSION_MODE_VALUES)[number];
export const ExtensionModeSchema = asEnum(EXTENSION_MODE_VALUES);

// ---------------------------------------------------------------------------------------------
// §5.1.2 Platform meta-ontology (S2.6): the ObjectTypes that "对象化平台自身" — WorkerDefinition,
// Gatekeeper, Operation, Capability, Skill, Procedure are all `objects` rows, and I16 ("平台元本体
// 对象只能经 human 通道发布；Handle 通道只能写对提议者私有的草稿") applies uniformly to all six. Kept
// here (domain layer) rather than kernel-local so both `application/gateway` (the I16 guard on the
// graph write path) and `substrate/ontology` (the object-projection helpers, e.g.
// `registerGatekeeperObject`) can import the same list without either depending on the other.
// ---------------------------------------------------------------------------------------------

export const META_ONTOLOGY_OBJECT_TYPE_VALUES = [
  'WorkerDefinition',
  'Gatekeeper',
  'Operation',
  'Capability',
  'Skill',
  'Procedure',
] as const;
export type MetaOntologyObjectType = (typeof META_ONTOLOGY_OBJECT_TYPE_VALUES)[number];
export const MetaOntologyObjectTypeSchema = asEnum(META_ONTOLOGY_OBJECT_TYPE_VALUES);

/** Whether `objectType` names one of the six platform meta-ontology ObjectTypes (I16 scope). */
export function isMetaOntologyObjectType(objectType: string): objectType is MetaOntologyObjectType {
  return (META_ONTOLOGY_OBJECT_TYPE_VALUES as readonly string[]).includes(objectType);
}

// ---------------------------------------------------------------------------------------------
// Legacy 967 stage 3 (docs/tool-result-and-budget-design-2026-11-27.md §4.6): a top-level
// delegation that handed off near its budget is continued by the platform, or not.
// ---------------------------------------------------------------------------------------------

/**
 * The kernel's verdict on a handoff (legacy 967 stage 3, W3-1; migrations/task/0020): whether a
 * Task that reported `unfinished` items stopped near its token budget's line —
 *   - `budget_share`: what is left of its budget is less than a set share of it;
 *   - `recent_calls`: what is left is less than a few of its latest calls would count;
 *   - `not_near`: neither — it handed off with room left, an honest wrap-up;
 *   - `no_budget`: it has no token budget, so there is no line to be near.
 */
export const HANDOFF_JUDGMENT_REASON_VALUES = [
  'budget_share',
  'recent_calls',
  'not_near',
  'no_budget',
] as const;
export type HandoffJudgmentReason = (typeof HANDOFF_JUDGMENT_REASON_VALUES)[number];
export const HandoffJudgmentReasonSchema = asEnum(HANDOFF_JUDGMENT_REASON_VALUES);

/**
 * Why the platform did not continue a top-level delegation that handed off near its budget
 * (`application/task/continuation.ts`; the `task.not_continued` audit and the `TaskNotContinued`
 * domain event carry it):
 *   - `continuations`: its chain has had `task.max_continuations` continuations;
 *   - `same_unfinished`: it handed off the same unfinished items as the segment it continues;
 *   - `no_progress`: it made no gate call and observed no Fact its chain had not before (W3-3b);
 *   - `authority`: its person is disabled, no longer starts Workers, or no longer has the
 *     definition enabled;
 *   - `quota`: a Task quota other than concurrency refused (the daily cost budget);
 *   - `concurrency`: its person's concurrency quota stayed full past the wait.
 */
export const TASK_NOT_CONTINUED_REASON_VALUES = [
  'continuations',
  'same_unfinished',
  'no_progress',
  'authority',
  'quota',
  'concurrency',
] as const;
export type TaskNotContinuedReason = (typeof TASK_NOT_CONTINUED_REASON_VALUES)[number];
export const TaskNotContinuedReasonSchema = asEnum(TASK_NOT_CONTINUED_REASON_VALUES);

/** The reasons that say a chain went round rather than ran out (design §4.6 「没有进展」: the
 *  same list is its early form) — the chain ends, and its people are told (`task_no_progress`). */
export const TASK_NO_PROGRESS_REASON_VALUES = [
  'same_unfinished',
  'no_progress',
] as const satisfies readonly TaskNotContinuedReason[];
export type TaskNoProgressReason = (typeof TASK_NO_PROGRESS_REASON_VALUES)[number];
export const TaskNoProgressReasonSchema = asEnum(TASK_NO_PROGRESS_REASON_VALUES);

// ---------------------------------------------------------------------------------------------
// CB7 in-app notifications (docs/console-backend-followup-design-2026-12-03.md §3 C-007;
// migrations/linkage/0004_notifications.sql). A Notification is one person's pointer to a domain
// event that concerns them — never the source of truth (the subject is), never free text.
// ---------------------------------------------------------------------------------------------

/**
 * What a notification says happened. Each kind has one subject type
 * ({@link NOTIFICATION_KIND_SUBJECT_TYPE}) and its own small `data` (wire/notification.ts), and is
 * written by one outbox consumer of `application/linkage`:
 *   - `action_request_pending`: an ActionRequest waits for the recipient's decision — they hold a
 *     grant that can decide it (I14). From `ActionRequestPending`. Legacy 1036: marked read by the
 *     platform once the request no longer waits — someone decided it, it expired or was withdrawn.
 *   - `action_request_decided`: the recipient's own ActionRequest was approved or rejected by
 *     someone else, or expired undecided. Not for a goal step's request (the goal pauses and says
 *     so). From `ActionRequestUpdated`.
 *   - `task_failed`: the recipient's Task failed — ordinary work only, not a goal step's attempt
 *     nor a planning, review or evaluation run. From `TaskUpdated`.
 *   - `goal_completed`: the recipient's GoalRun completed on the platform's or a reviewer's word
 *     (not on the recipient's own confirmation). From `GoalRunUpdated`.
 *   - `goal_failed`: the recipient's GoalRun failed. From `GoalRunUpdated`.
 *   - `goal_paused`: the recipient's GoalRun paused for a reason of the platform's, or a workspace
 *     owner holds it — never the recipient's own pause. From `GoalRunUpdated`.
 *   - `goal_awaiting_confirmation` (legacy 1065): the recipient's GoalRun waits for their word on
 *     whether it was achieved — its verification round's checks the platform makes and its reviews
 *     all passed, or it has none, and its `requester_confirm` is pending. From `GoalRunUpdated`
 *     (`ask_confirmation`). Marked read by the platform once the run no longer waits for it.
 *   - `budget_warning`: the workspace crossed 80% of a daily budget; every active owner hears of
 *     it. From `BudgetWarning` (`scope: workspace_daily`).
 *   - `trigger_auto_paused` (C-006 TR3): the platform paused the recipient's scheduled task — its
 *     scheduled runs failed as many times in a row as it allows, its creator lost the authority
 *     its action needs, or the version it pins was deprecated. From `TriggerUpdated`.
 *   - `trigger_run_skipped` (TR3): a scheduled run of the recipient's scheduled task started
 *     nothing — the first of a row of skips for one reason only (its previous goal still going,
 *     the workspace's daily cost cap unset or spent, its agents paused), not every one. From
 *     `TriggerUpdated`.
 *   - `trigger_run_failed` (TR3): starting a scheduled run's goal was refused. From
 *     `TriggerUpdated`.
 *   - `task_no_progress` (legacy 967 stage 3, W3-3c): the platform did not continue a top-level
 *     delegation because its chain went round ({@link TASK_NO_PROGRESS_REASON_VALUES}); its result
 *     stands as delivered. Its requester and every active owner hear of it — a Worker going round
 *     spends the workspace's budget. From `TaskNotContinued`.
 *   - `step_approval_pending` (GO19a): a checkpoint of a goal waits for the recipient's decision —
 *     they may decide it (design §8.3). From `StepApprovalUpdated`. Marked read by the platform once
 *     it no longer waits.
 *   - `step_approval_decided` (GO19a): a checkpoint of the recipient's own goal was approved or
 *     rejected by someone else, or nobody decided it in time. From `StepApprovalUpdated`.
 */
export const NOTIFICATION_KIND_VALUES = [
  'action_request_pending',
  'action_request_decided',
  'task_failed',
  'goal_completed',
  'goal_failed',
  'goal_paused',
  'budget_warning',
  'trigger_auto_paused',
  'trigger_run_skipped',
  'trigger_run_failed',
  'goal_awaiting_confirmation',
  'task_no_progress',
  'step_approval_pending',
  'step_approval_decided',
] as const;
export type NotificationKind = (typeof NOTIFICATION_KIND_VALUES)[number];
export const NotificationKindSchema = asEnum(NOTIFICATION_KIND_VALUES);

/** What a notification points at: the resource a reader opens to see what happened, by its own
 *  read (`get_action`, `get_task`, `get_goal`, the owner's quota page for the workspace,
 *  `get_trigger` with `list_trigger_runs`, `get_step_approval`). */
export const NOTIFICATION_SUBJECT_TYPE_VALUES = [
  'action_request',
  'task',
  'goal_run',
  'workspace',
  'trigger',
  'step_approval',
] as const;
export type NotificationSubjectType = (typeof NOTIFICATION_SUBJECT_TYPE_VALUES)[number];
export const NotificationSubjectTypeSchema = asEnum(NOTIFICATION_SUBJECT_TYPE_VALUES);

/** The one subject type of each kind — the database holds rows to it (linkage 0004's
 *  `notifications_kind_subject` CHECK) and the wire schema per kind repeats it. */
export const NOTIFICATION_KIND_SUBJECT_TYPE: Readonly<
  Record<NotificationKind, NotificationSubjectType>
> = {
  action_request_pending: 'action_request',
  action_request_decided: 'action_request',
  task_failed: 'task',
  goal_completed: 'goal_run',
  goal_failed: 'goal_run',
  goal_paused: 'goal_run',
  budget_warning: 'workspace',
  trigger_auto_paused: 'trigger',
  trigger_run_skipped: 'trigger',
  trigger_run_failed: 'trigger',
  goal_awaiting_confirmation: 'goal_run',
  task_no_progress: 'task',
  step_approval_pending: 'step_approval',
  step_approval_decided: 'step_approval',
};

/** The ActionRequest statuses an `action_request_decided` notification reports: a person's
 *  decision either way, or the wait running out. */
export const NOTIFIED_ACTION_REQUEST_DECISION_VALUES = ['approved', 'rejected', 'expired'] as const;
export type NotifiedActionRequestDecision =
  (typeof NOTIFIED_ACTION_REQUEST_DECISION_VALUES)[number];
export const NotifiedActionRequestDecisionSchema = asEnum(NOTIFIED_ACTION_REQUEST_DECISION_VALUES);

/** The same for a `step_approval_decided` notification — never `withdrawn`: a cancel or a revision
 *  of the requester's own ended the step. */
export const NOTIFIED_STEP_APPROVAL_STATUS_VALUES = [
  'approved',
  'rejected',
  'expired',
] as const satisfies readonly StepApprovalStatus[];
export type NotifiedStepApprovalStatus = (typeof NOTIFIED_STEP_APPROVAL_STATUS_VALUES)[number];
export const NotifiedStepApprovalStatusSchema = asEnum(NOTIFIED_STEP_APPROVAL_STATUS_VALUES);

// ---------------------------------------------------------------------------------------------
// C-006 scheduled tasks — Trigger, its revisions and its runs (legacy 10's Trigger;
// docs/console-backend-followup-design-2026-12-03.md §5, contract TR1 §5.12). A Trigger is a
// person's standing delegation: at given times, start a GoalRun in their name, within a budget.
// It never acts by itself — every run is a GoalRun, checked and governed like any other.
// ---------------------------------------------------------------------------------------------

/**
 * Trigger status (§5.6): `proposed → active ⇄ paused`, `active | paused → ended | deleted`,
 * `proposed → discarded`.
 *   - `proposed`: an entry agent proposed it for its person (`propose_trigger`); it never fires
 *     until that person confirms it (`confirm_trigger`, I-T1). One a person creates starts
 *     `active`.
 *   - `active`: fires at its times.
 *   - `paused`: fires no more until its creator resumes it (`resume_trigger`) — always a person,
 *     never the platform; while a workspace owner holds it, only once an owner has lifted the hold
 *     ({@link TRIGGER_PAUSE_AUTHORITY_VALUES}). Why: {@link TRIGGER_PAUSE_REASON_VALUES}.
 *   - `ended`: a one-time Trigger that ran, or one past its end date. Terminal.
 *   - `deleted`: deleted by its creator or a workspace owner. Terminal; a tombstone — its runs, its
 *     goals and their audit stay.
 *   - `discarded`: a proposal its person rejected, or one that expired unconfirmed. Terminal; it
 *     never ran.
 */
export const TRIGGER_STATUS_VALUES = [
  'proposed',
  'active',
  'paused',
  'ended',
  'deleted',
  'discarded',
] as const;
export type TriggerStatus = (typeof TRIGGER_STATUS_VALUES)[number];
export const TriggerStatusSchema = asEnum(TRIGGER_STATUS_VALUES);

/**
 * Why a Trigger is `paused` (§5.6) — set exactly while it is paused:
 *   - `requested`: its creator or a workspace owner paused it (`pause_trigger`; with what authority:
 *     {@link TRIGGER_PAUSE_AUTHORITY_VALUES});
 *   - `consecutive_failures`: its last runs failed to start, or their goals failed, as many times
 *     in a row as it allows (`pauseAfterFailures`);
 *   - `owner_authority_lost`: its creator was disabled, left the workspace, or no longer holds the
 *     role its action needs (a `procedure` Trigger needs builder or above);
 *   - `procedure_unpublished`: the Procedure version it pins — or, for a `prompt` Trigger, the
 *     read-only Worker version that carries it — was deprecated;
 *   - `platform_hold`: the platform's switch for scheduled tasks was turned off.
 * Every pause but `requested` is the platform's own: a domain event, audited, and notified to the
 * creator. Resuming is always a person's (`resume_trigger`).
 */
export const TRIGGER_PAUSE_REASON_VALUES = [
  'requested',
  'consecutive_failures',
  'owner_authority_lost',
  'procedure_unpublished',
  'platform_hold',
] as const;
export type TriggerPauseReason = (typeof TRIGGER_PAUSE_REASON_VALUES)[number];
export const TriggerPauseReasonSchema = asEnum(TRIGGER_PAUSE_REASON_VALUES);

/**
 * The authority a person's pause of a Trigger carries (`pausedByAuthority`), as a GoalRun's does
 * ({@link GOAL_RUN_PAUSE_AUTHORITY_VALUES}): its creator paused their own (`creator` — they may
 * resume it, or run it now), or a workspace owner paused someone else's (`owner` — a hold: its
 * creator can neither resume it nor run it now until an owner lifts the hold,
 * `release_trigger_hold`). An owner pausing someone else's Trigger that is already paused places
 * the hold; a pause the platform made keeps its reason. Absent when only the platform paused it,
 * and once an owner has lifted the hold.
 */
export const TRIGGER_PAUSE_AUTHORITY_VALUES = ['creator', 'owner'] as const;
export type TriggerPauseAuthority = (typeof TRIGGER_PAUSE_AUTHORITY_VALUES)[number];
export const TriggerPauseAuthoritySchema = asEnum(TRIGGER_PAUSE_AUTHORITY_VALUES);

/**
 * What a Trigger starts (§5.2, decided by the maintainer 2026-12-03, D2): a GoalRun made from a
 * published Procedure version and its parameters (`procedure` — builder or above), or a one-step,
 * read-only GoalRun that hands a sentence to a read-only Worker (`prompt` — member or above).
 */
export const TRIGGER_ACTION_KIND_VALUES = ['procedure', 'prompt'] as const;
export type TriggerActionKind = (typeof TRIGGER_ACTION_KIND_VALUES)[number];
export const TriggerActionKindSchema = asEnum(TRIGGER_ACTION_KIND_VALUES);

/**
 * A Trigger revision's status (§5.3): every change a person makes is a new revision, `confirmed`
 * as it is made; one an entry agent proposes waits for its person (`proposed`) and is `confirmed`,
 * `rejected`, or `expired` (7 days unconfirmed). The Trigger runs under its latest confirmed
 * revision; each run records which.
 */
export const TRIGGER_REVISION_STATUS_VALUES = [
  'proposed',
  'confirmed',
  'rejected',
  'expired',
] as const;
export type TriggerRevisionStatus = (typeof TRIGGER_REVISION_STATUS_VALUES)[number];
export const TriggerRevisionStatusSchema = asEnum(TRIGGER_REVISION_STATUS_VALUES);

/** Who wrote a Trigger revision: its person, in the console, or their entry agent proposing it for
 *  them (`propose_trigger`) — then it waits for that person. */
export const TRIGGER_REVISION_AUTHOR_VALUES = ['person', 'entry_agent'] as const;
export type TriggerRevisionAuthor = (typeof TRIGGER_REVISION_AUTHOR_VALUES)[number];
export const TriggerRevisionAuthorSchema = asEnum(TRIGGER_REVISION_AUTHOR_VALUES);

/** Why a TriggerRun exists: one of its scheduled times came (`schedule`); the one catch-up run for
 *  times missed while the platform was down (`catch_up`, I-T7); its creator ran it now
 *  (`manual`, `run_trigger_now`). */
export const TRIGGER_RUN_CAUSE_VALUES = ['schedule', 'catch_up', 'manual'] as const;
export type TriggerRunCause = (typeof TRIGGER_RUN_CAUSE_VALUES)[number];
export const TriggerRunCauseSchema = asEnum(TRIGGER_RUN_CAUSE_VALUES);

/** How a TriggerRun came out (§5.3): it started its GoalRun (`started`), a check before starting
 *  did not pass and nothing was started (`skipped`, {@link TRIGGER_RUN_SKIP_REASON_VALUES}), or
 *  starting the GoalRun was refused (`failed`, {@link TRIGGER_RUN_FAILURE_VALUES}). */
export const TRIGGER_RUN_OUTCOME_VALUES = ['started', 'skipped', 'failed'] as const;
export type TriggerRunOutcome = (typeof TRIGGER_RUN_OUTCOME_VALUES)[number];
export const TriggerRunOutcomeSchema = asEnum(TRIGGER_RUN_OUTCOME_VALUES);

/**
 * Why a TriggerRun started nothing (§5.8, the checks before starting, in their order):
 *   - `paused`: the time came while the Trigger was paused (a missed run, recorded);
 *   - `owner_ineligible`: its creator is no longer eligible (the Trigger pauses too,
 *     `owner_authority_lost`);
 *   - `target_unpublished`: the pinned Procedure or Worker version is no longer published (the
 *     Trigger pauses too, `procedure_unpublished`);
 *   - `overlap`: its previous run's GoalRun has not ended (I-T5);
 *   - `daily_cap_unset`: the workspace has no daily cost cap (I-T8; the owner is told to set one);
 *   - `budget`: the workspace's daily cost cap is spent;
 *   - `agents_paused`: the evaluation seal pauses the agents acting for its creator;
 *   - `missed`: a time missed while the platform was down, beyond the one catch-up run (I-T7).
 */
export const TRIGGER_RUN_SKIP_REASON_VALUES = [
  'paused',
  'owner_ineligible',
  'target_unpublished',
  'overlap',
  'daily_cap_unset',
  'budget',
  'agents_paused',
  'missed',
] as const;
export type TriggerRunSkipReason = (typeof TRIGGER_RUN_SKIP_REASON_VALUES)[number];
export const TriggerRunSkipReasonSchema = asEnum(TRIGGER_RUN_SKIP_REASON_VALUES);

/** Why starting a TriggerRun's GoalRun was refused: its plan no longer passes the plan check
 *  (`plan_refused` — e.g. a Procedure parameter its schema now refuses), it does not because an
 *  Operation it calls is no longer published in the definition the Procedure version was published
 *  with (`operation_changed`, GO19b I-G13: every later run is refused the same way until the
 *  Procedure has a new version and the Trigger names it), or the platform failed
 *  (`internal_error`). Each counts as one failure toward `pauseAfterFailures`. */
export const TRIGGER_RUN_FAILURE_VALUES = [
  'plan_refused',
  'operation_changed',
  'internal_error',
] as const;
export type TriggerRunFailure = (typeof TRIGGER_RUN_FAILURE_VALUES)[number];
export const TriggerRunFailureSchema = asEnum(TRIGGER_RUN_FAILURE_VALUES);

// ---------------------------------------------------------------------------------------------
// C-005 chat attachments (AT0 contract; docs/console-backend-followup-design-2026-12-03.md §4)
// ---------------------------------------------------------------------------------------------

/**
 * What kind of file an attachment is, judged from its content (the file name's extension is only a
 * hint, §4.2) — it decides how the platform reads it:
 *   - `text`: UTF-8 text (`.txt` `.md` `.log` `.json`, and `.csv` read as text);
 *   - `image`: a picture, given to the model with the prompt (AT3), never decoded by the platform;
 *   - `document`: a `.docx` (AT4);
 *   - `table`: a `.xlsx`, or a `.csv` read as a table (AT4);
 *   - `pdf`: a PDF (AT4; scanned pages read by text recognition, AT5).
 * Which ones a workspace accepts now is `get_attachment_limits`' `categories`.
 */
export const ATTACHMENT_CATEGORY_VALUES = ['text', 'image', 'document', 'table', 'pdf'] as const;
export type AttachmentCategory = (typeof ATTACHMENT_CATEGORY_VALUES)[number];
export const AttachmentCategorySchema = asEnum(ATTACHMENT_CATEGORY_VALUES);

/**
 * An attachment's lifecycle (§4.4; `ATTACHMENT_TRANSITIONS`, transitions.ts). A file the kernel
 * refuses while it receives it (its type, its size, the workspace's quota, a model that cannot see
 * images) never becomes an attachment: the upload answers an error and nothing is stored.
 *   - `processing`: received and stored apart, readable by no capability, while the platform checks
 *     it (`stage: 'screening'`) and reads it (`stage: 'parsing'`).
 *   - `ready`: every check passed; its person's agent may read it and a message may carry it.
 *   - `rejected`: a check refused it (a suspected credential, content held back for evaluation, an
 *     encrypted file). Its content is deleted at once; the row stays, naming why.
 *   - `failed`: reading it failed or timed out. Its content is deleted; the person may upload it
 *     again.
 *   - `removed`: removed by its uploader or a workspace owner. Its content and what was read from it
 *     are deleted; the row stays so the message that carried it can say so.
 *   - `expired`: its Chat stayed archived past the platform's retention. As `removed`.
 * `rejected`, `failed`, `removed` and `expired` are terminal.
 */
export const ATTACHMENT_STATUS_VALUES = [
  'processing',
  'ready',
  'rejected',
  'failed',
  'removed',
  'expired',
] as const;
export type AttachmentStatus = (typeof ATTACHMENT_STATUS_VALUES)[number];
export const AttachmentStatusSchema = asEnum(ATTACHMENT_STATUS_VALUES);

/** Where a `processing` attachment is (§4.4): being checked (`screening` — credentials, content
 *  held back for evaluation, encryption) or being read (`parsing`). Set exactly while it is
 *  `processing`. */
export const ATTACHMENT_STAGE_VALUES = ['screening', 'parsing'] as const;
export type AttachmentStage = (typeof ATTACHMENT_STAGE_VALUES)[number];
export const AttachmentStageSchema = asEnum(ATTACHMENT_STAGE_VALUES);
