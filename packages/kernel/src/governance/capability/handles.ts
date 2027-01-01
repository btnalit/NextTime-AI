import { randomUUID } from 'node:crypto';
import {
  CAPABILITY_REGISTRY,
  type CapabilityScope,
  CapabilityScopeSchema,
  type HandleClaims,
  HandleClaimsSchema,
  type HandleHolder,
  HandleTokenExpired,
  HandleTokenInvalid,
  type Role,
  getCapability,
  verifyHandleToken,
} from '@nexttime/shared';
import { SignJWT } from 'jose';
import type { CryptoKey } from 'jose';
import type { PoolClient } from 'pg';
import { readAgentPolicy } from '../agent-profile/store.js';
import { quotedName } from '../redaction/index.js';
import { HANDLE_SIGNING_ALG } from './keys.js';
import { roleMayUseCapability } from './roles.js';

/** Re-exported unchanged so every existing importer of `./handles.js` keeps working — the schema
 *  and type now live in `@nexttime/shared`'s `handle-token` module (S1.7 "共享 Handle-token 原语"),
 *  this module's own public API (names, shapes, behavior) is otherwise untouched. */
export { CapabilityScopeSchema, HandleClaimsSchema };
export type { CapabilityScope, HandleClaims };

/**
 * governance/capability/handles: issue / verify / attenuate / revoke Capability Handles (design
 * doc §5.1.4, §5.4 I13, §9.2, §11; docs/development-tasks.md S1.9).
 *
 * A Handle is a short-lived, EdDSA-signed compact JWT bound to a Session (`sessions`,
 * core/0001_identity.sql). Its claims (`ws / sid / obo / scope / jti / exp / iat / par?`) are the
 * same fields recorded in `capability_handles` (migrations/governance/0001_capability_handles.sql)
 * — the token is self-describing to any verifier holding only the kernel's public key (llm-proxy,
 * S1.7, verifies locally with no DB round trip per request); this table is the kernel's own
 * revocation/lineage record.
 *
 * Holder (`HANDLE_HOLDERS`, @nexttime/shared handle-token.ts): a Handle issued under an `entry`,
 * `worker_run` or `admin_agent` session is container-held — it carries `hld: 'container'`, never
 * enters the agent container, and is only accepted from the container's own address through the
 * source binding (@nexttime/shared handle-binding.ts); every other Handle is a bearer token. The holder follows
 * from the session kind (`holderForSessionKind`), never from the caller, and every verifier in
 * this kernel re-derives it from the session row too (application/gateway/handle-auth.ts), so a
 * token minted without the claim — by a release that predates it — is still refused as a bearer.
 *
 * Every function that touches the database takes an already-open `PoolClient` (design doc S1.9
 * task brief: `issueHandle(client, ...)`) rather than a `Pool` — the caller is expected to already
 * be running inside `withWorkspace(...)` (packages/kernel/src/adapters/db/pool.ts), scoped to the
 * Handle's workspace, so that RLS (I1) and the two-argument `withWorkspace` transaction/session-var
 * contract apply uniformly across this module and the rest of the kernel. This module never calls
 * `withWorkspace` itself.
 *
 * Revocation (legacy 699 / 707, I-H1 — a revoked session has no valid Handle): a session's
 * Handles are revoked with it by the database (governance 0042's `sessions_revoked_revokes_handles`
 * trigger), whoever marks the session `revoked`. Issuing and revoking are serialised on the
 * session row: `issueHandle` reads it `for share` and refuses a revoked session or a revoked
 * parent; `revokeSession` and the trigger's UPDATE wait for an issuer holding the row, and their
 * next statement sees the Handle it inserted. Two constraints keep that cheap and keep llm-proxy in
 * step (it pages the revocation table by `revoked_at`, which is the revoking transaction's start,
 * with a 60 s overlap):
 *
 *   - a transaction that revokes stays short, far below that overlap;
 *   - a transaction that issues makes no network call (a revoker waits for it, so its length counts
 *     toward the revoker's): `application/task/spawn.ts` issues in one transaction and calls the
 *     supervisor in another.
 *
 * Authority (legacy 702, I-H2 — a disabled workspace, user or Principal has no valid Handle acting
 * for it): every Handle is issued on a stated basis (`IssuanceBasis`) — the role the caller read,
 * or the parent Handle it carries — and `issueHandle` re-checks that basis, and that the workspace,
 * the user and the Principal are not disabled, under governance 0043's authority locks, taken
 * shared (`lock_issuing_authority`). Every change of one of them takes its lock exclusive (0043's
 * triggers), and a disable revokes the sessions acting for it (0043 again, then 0042), so a change
 * either waits for the Handle and revokes it, or makes the issuer wait and refuse. The operator
 * CLI issues on no basis (`issueOperatorHandle`, `src/cli/` only — a ci:guards check), still
 * refused for a disabled Principal, user or workspace.
 *
 * The caller's credential (legacy 712): a role basis issued for a person's own request names the
 * credential that request was authenticated with ({@link PresentedCredential} — their console
 * session, or the API key they presented), and `issueHandle` checks it is still live under the
 * same locks. A password reset, a disable or a removal revokes credentials under the user's lock
 * exclusive (`revokeUserCredentials`), so it either waits for the Handle and revokes it, or
 * commits first and the issue is refused (`credential_revoked`) — never a Handle issued on a
 * credential revoked before it. A key replaced by `rotate_api_key` before the check is refused
 * the same way.
 *
 * Lock order (legacy 702, #1150 review). Whoever issues or revokes takes its locks in one global
 * order, so two of them never wait on each other in a cycle (Postgres would end one with 40P01):
 *
 *   1. the authority locks (governance 0043): workspaces, users, Principals, each sorted by id;
 *   2. session rows, by id;
 *   3. Handle rows.
 *
 * Four rules keep to it:
 *
 *   - whoever changes an authority takes its lock first, before it reads or locks any row
 *     ({@link lockAuthoritiesForChange}; several at once in the global order) — 0043's triggers
 *     take it again, re-entrantly, for a writer outside the kernel;
 *   - whoever issues takes its shared locks before it locks or inserts a row that references the
 *     Principal — a caller that inserts the session it then issues under calls
 *     {@link lockIssuingAuthority} first (the locks are re-entrant, so `issueHandle` taking them
 *     again costs nothing); then its session row, then its parent Handle row;
 *   - whoever acts on a Handle and must not commit once it is revoked takes the shared authority
 *     locks first, then holds its session row and then its Handle row ({@link holdCallerHandle});
 *   - whoever revokes more than one session takes all their rows in one statement, ordered by id,
 *     before it changes any of them or their Handles ({@link lockSessions}, {@link revokeSessions};
 *     `order by id for no key update` ahead of 0043's bulk UPDATEs). It takes live sessions only:
 *     a revoked session has no valid Handle (I-H1), so nothing locks one to revoke Handles. A later
 *     statement of the same transaction finds the sessions that statement saw already held or
 *     already revoked; a session inserted without an authority lock (`ensureEntrySession`) and
 *     committed between the two statements is taken in scan order — a cycle through it needs a
 *     third revoker on it as well, and ends at worst in a deadlock error (40P01), never in a
 *     Handle left valid. Revoking a Worker tree (`application/task/lifecycle.ts`) finds sessions
 *     new to it after it waited, children spawned meanwhile; it rolls back to a savepoint and
 *     takes the whole tree again in one statement. Only a tree that keeps growing past its
 *     attempts gets a later round in a statement of its own, and there two revokers of the same
 *     tree are enough for a cycle; it ends the same way, in 40P01 and one transaction rolled back.
 */

// -------------------------------------------------------------------------------------------
// CapabilityScope — schema/type now defined in @nexttime/shared, re-exported above.
// -------------------------------------------------------------------------------------------

/** Thrown when a `CapabilityScope` names an unknown or human-channel-only capability. */
export class ScopeValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScopeValidationError';
  }
}

/**
 * Validates a `CapabilityScope` against the shared capability registry (design doc §9.3;
 * docs/development-tasks.md S1.9): every named capability must exist, and none may be
 * human-channel-only (§5.3 item 8 "Handle 范围大于其来源" / §5.1.4 — a Handle is a `handle`-channel
 * credential by construction, so a human-only capability could never legitimately be exercised
 * through one). Does not evaluate `resources` — resource-id validity is capability-specific and
 * not modeled by the shared registry.
 *
 * Deliberately does not attempt to validate the dynamic `<gate>.<op>` pattern's concrete
 * instantiations (e.g. a real capability name like `example_gatekeeper.example_operation`,
 * generated at runtime from a Gatekeeper's published interface manifest, §5.1.4/§7.5) — no
 * Gatekeeper exists yet at S1.9 (that machinery lands in S2.4+). Only the two literal pattern rows
 * registered in packages/shared/src/capabilities.ts (`<gate>.<op>` observe, `<gate>.<op>:execute`)
 * are recognized here; a scope naming an unrecognized dynamic gate capability is rejected as
 * unknown, same as any other unregistered name, until a later task extends this check.
 */
export function assertValidScope(scope: CapabilityScope): void {
  for (const name of scope.capabilities) {
    const capability = getCapability(name);
    if (!capability) {
      throw new ScopeValidationError(`unknown capability ${quotedName(name)} in scope`);
    }
    if (capability.channel !== 'handle') {
      throw new ScopeValidationError(
        `capability "${name}" is human-channel-only and can never appear in a Handle scope`,
      );
    }
  }
}

// -------------------------------------------------------------------------------------------
// entryScope — the fixed entry-agent ceiling (design doc §5.1.4 WorkerDefinition row)
// -------------------------------------------------------------------------------------------

/**
 * Capability names that belong in the entry-agent ceiling but are not identified by the `graph`
 * group or the `propose_*` name prefix alone (§5.1.4: "`find_*`、`invoke_worker`、
 * `request_connection`、`record_decision`"; `get_task`/`get_entry_context`/`report_turn` are the
 * S1.6 per-Turn bootstrap/write-back capabilities, packages/shared/src/capabilities.ts `task`
 * group doc comment). `find_operations`/`find_workers`/`find_procedures` ("find_*") are already
 * covered by the `graph` group below and are not repeated here.
 *
 * `explain` (bug fix, found and fixed during S2.6): S1.6's entry mode
 * (`packages/platform-extension/src/modes/entry.ts`) already registers `explain` as one of its
 * five hardcoded S1 observe-group tools (design doc §7.4/§9.3, §5.1.2 explicitly lists it: "S1 只
 * 注册 observe 组工具（get_object / traverse / search / explain / get_task）") and calls it through
 * the entry Handle — but `explain`'s registry `group` is `'epistemic'`
 * (packages/shared/src/capabilities.ts), not `'graph'`, so it was never included by the `group ===
 * 'graph'` rule above and had no entry here either. Every actual `explain` call from an entry
 * agent would therefore be rejected by `authorizeCapabilityCall`'s Handle-scope check (403) — not
 * caught by any existing test (`handles.test.ts` only asserts the ceiling equals itself, and
 * `platform-extension`'s own tests run against a fake kernel that does not enforce Handle scope).
 * Listed explicitly here rather than widening the `group === 'graph'` rule to include `'epistemic'`
 * wholesale, since that group also contains `record_decision`/`verify_fact`/`resolve_conflict`/
 * etc. that are not all meant to be in the fixed ceiling (`record_decision` already has its own
 * explicit entry below; the others are deliberately excluded).
 */
const ENTRY_CEILING_EXTRA_CAPABILITY_NAMES = [
  'get_task',
  'get_entry_context',
  'report_turn',
  'invoke_worker',
  'request_connection',
  'record_decision',
  // S10 E1 (docs/s10-evolution-plan-2026-10-04.md §5.3): the Turn's Procedure claim and a
  // Procedure `verify` step's Task outcome. Entry-only — neither is in the Worker ceiling, so a
  // Worker can never grade its own Task.
  'record_procedure_followed',
  'report_task_outcome',
  'explain',
  // S2.9: `list_allowed_operations`/`report_task_result` are WorkerRun-only in practice (a Worker
  // never has a Task/WorkerRun of its own to report on — see WORKER_INFRASTRUCTURE_CAPABILITY_NAMES's
  // own doc comment below), but must appear in the entry ceiling too, or `computeChildHandleScope`'s
  // parent-intersection (application/task/handle-mint.ts) would silently drop them from every
  // WorkerRun a (structurally always non-`unconstrained`) entry Handle invokes — the one real path
  // `invoke_worker` is reached through today. Harmless if an entry Handle ever called either: the
  // former only ever describes the caller's own (empty, for entry) gate resource scope, and the
  // latter's handler 403s on any `claims.sid` with no matching WorkerRun row.
  'list_allowed_operations',
  'report_task_result',
  // Legacy 155: worker mode reports its run's tool calls — the same reason, the same 403 (no
  // WorkerRun for an entry session's `claims.sid`).
  'report_tool_calls',
  // The concrete capability behind the `<gate>.<op>` observe placeholder below (S2.12 fix): an
  // entry agent's projected gate tools call it (packages/platform-extension modes/entry.ts). Mode
  // `observe`, so the "no execute-mode capability in the entry ceiling" invariant holds by
  // construction — an execute-class Operation is refused by its handler, never governed here.
  'observe_operation',
  // S11 GO5c (plan §4.3, §7.2 item 2): the entry agent reads the goals it proposed for its person
  // — on a Handle, only the obo's own runs, whatever their role (application/goal views.ts) — to
  // answer "how is it going" and say what waits on them. `propose_goal` itself joins through the
  // `propose_` prefix below. None of the goal operations does: they are human-channel only.
  'get_goal',
  'list_goals',
  'get_goal_revision',
  'list_goal_unresolved_actions',
  // S11 GO17: the obo's own earlier goals of the same kind, read before writing a plan.
  'find_goal_precedents',
  // S10 E3-3 (I-E4, §5.5 封闭 / 防噪): how the evaluations of its person's own Skill drafts came
  // out, on the dev cases only — read before proposing a Skill's next version.
  'get_skill_draft_verdicts',
  // C-006 TR3c (§5.5): its person's own scheduled tasks — on a Handle only the obo's, whatever their
  // role (application/trigger views.ts) — read before proposing one or a change to one, and to say
  // how they ran. `propose_trigger` joins through the `propose_` prefix; every change is the
  // person's, on the human channel.
  'list_triggers',
  'get_trigger',
  'list_trigger_runs',
  // C-005 AT2 (§4.7): the files its person sent in a message — on a Handle only the obo's own
  // Chats', and the content only once a message carried it (application/attachment reads.ts).
  'list_chat_attachments',
  'get_attachment',
  'read_attachment',
] as const;

/**
 * The observe-class Gatekeeper Operation pattern (§5.1.4: "门上的 observe 类 Operation" is part of
 * the entry ceiling; "没有门上的 execute" — the execute-class pattern, `<gate>.<op>:execute`, is
 * deliberately never added here). This is the same placeholder registry row every entry and
 * Worker Handle's observe-mode gate access projects through (packages/shared/src/capabilities.ts
 * `gate` group doc comment) — concrete per-Gatekeeper Operation names are resolved at grant time
 * (S2.4+), not by this fixed ceiling.
 */
const ENTRY_CEILING_GATE_OBSERVE_CAPABILITY_NAME = '<gate>.<op>';

/**
 * Builds the fixed set of capability names in the entry-agent ceiling (design doc §5.1.4): every
 * `graph`-group capability (observe-only by construction — includes `find_*`), every capability
 * whose name starts with `propose_` (spans the `ontology`/`meta`/`worker` groups), the
 * observe-class gate pattern, and the extra fixed names above. Never includes an execute-mode
 * capability, `request_action`, or the gate execute pattern (§5.3 item 11 "入口 agent 的 Handle 含
 * execute 能力" is one of the relationships that must never exist), nor a human-channel one —
 * `assertValidScope` refuses those in any Handle (legacy 145: `propose_entry_template_upgrade` is a
 * person's request, made in the console).
 */
function buildEntryCeilingCapabilityNames(): readonly string[] {
  const names = new Set<string>();
  for (const capability of CAPABILITY_REGISTRY) {
    if (capability.channel !== 'handle') continue;
    // S11 AA3b: `propose_admin_proposal` is an admin agent's only (`adminAgentOnly`), and no other
    // Handle carries one (`issueHandle`).
    if (capability.adminAgentOnly) continue;
    if (capability.group === 'graph' || capability.name.startsWith('propose_')) {
      names.add(capability.name);
    }
  }
  names.add(ENTRY_CEILING_GATE_OBSERVE_CAPABILITY_NAME);
  for (const name of ENTRY_CEILING_EXTRA_CAPABILITY_NAMES) {
    names.add(name);
  }
  return Object.freeze([...names]);
}

/** The entry-agent capability ceiling (design doc §5.1.4), computed once at module load. */
export const ENTRY_CEILING_CAPABILITIES: readonly string[] = buildEntryCeilingCapabilityNames();

// -------------------------------------------------------------------------------------------
// WORKER_CEILING_CAPABILITIES — the fixed platform ceiling for a WorkerRun's Handle (design doc
// §7.4 mode table, `worker` row: "Handle 内各门的 Operation（observe 直接调，execute 经
// request_action）、图的 observe 与 assert_fact、propose_*"; docs/development-tasks.md S2.7).
// Distinct from `ENTRY_CEILING_CAPABILITIES`: a Worker may hold `assert_fact`/`supersede_fact`/
// `invalidate_fact` (entry may not — see `ENTRY_CEILING_EXTRA_CAPABILITY_NAMES`'s doc comment,
// those three never start with `propose_`) and both gate-projection patterns, including the
// execute one (`<gate>.<op>:execute`) — entry's ceiling never includes it at all.
//
// This is the *maximum* any WorkerRun Handle could ever carry, not what a specific WorkerRun
// actually gets: `application/task/invoke.ts`'s `computeChildHandleScope` further narrows this
// ceiling by (a) the invoked WorkerDefinition's own declared `capabilities` (defaults to this
// ceiling minus every execute-class name and `invoke_worker` / `find_workers` when the definition
// does not declare one — least privilege; legacy 642) and (b) a hard requirement that any execute-class capability the definition declares
// must already be present in the *calling* Handle's own scope, or the whole `invoke_worker` call
// is rejected (never silently dropped) — see that function's own doc comment for the full rule,
// including why this is the literal mechanism behind "入口 Handle 请求含 execute 的子 Handle 被拒"
// (docs/development-tasks.md S2.7 acceptance).
// -------------------------------------------------------------------------------------------

const WORKER_CEILING_EXTRA_CAPABILITY_NAMES = [
  'assert_fact',
  'supersede_fact',
  'invalidate_fact',
  'get_task',
  'invoke_worker',
  'request_action',
  // S2.9 — see WORKER_INFRASTRUCTURE_CAPABILITY_NAMES's own doc comment below.
  'list_allowed_operations',
  'report_task_result',
  // Legacy 155 — likewise.
  'report_tool_calls',
  // Leftover 98: worker mode calls observe-class gate tools through `observe_operation` (as entry
  // and interactive modes do) and only execute-class ones through `request_action`. Mode
  // `observe`, approval-exempt by design (§11 "观察免审"); who may observe is decided per call by
  // `observeRefusal` (application/gates/observe-access.ts), never by a gate scope — so a Worker of a
  // member holding no Grant can still read. Also infrastructure — see below.
  'observe_operation',
  // S10 E3-3: a Worker proposes Skills too (propose_skill) — the dev verdicts of its person's own
  // drafts, as in the entry ceiling.
  'get_skill_draft_verdicts',
] as const;

const WORKER_CEILING_GATE_EXECUTE_CAPABILITY_NAME = '<gate>.<op>:execute';

/**
 * S11 GO5c (plan §4.4): `propose_*` names a Worker's ceiling leaves out. A goal is proposed by the
 * entry agent for its person (or by the person), never by a Worker: a step's Worker that could
 * propose goals would start teams of its own outside the advancer, which alone manages a goal's
 * budget and dependencies — the reason a step's Handle carries no `invoke_worker` unless its plan
 * says `nested`. (A W2 planner proposes revisions through its own capability, not this one.)
 */
const WORKER_CEILING_EXCLUDED_PROPOSE_NAMES: ReadonlySet<string> = new Set([
  'propose_goal',
  // C-006 (§5.4, §5.5): a scheduled task is proposed by the entry agent for its person, never by a
  // Worker — an unattended run must not set up runs of its own.
  'propose_trigger',
]);

function buildWorkerCeilingCapabilityNames(): readonly string[] {
  const names = new Set<string>();
  for (const capability of CAPABILITY_REGISTRY) {
    // Human-channel names never reach a Handle (`assertValidScope`; see the entry ceiling above).
    if (capability.channel !== 'handle') continue;
    if (WORKER_CEILING_EXCLUDED_PROPOSE_NAMES.has(capability.name)) continue;
    // S11 AA3b: as for the entry ceiling — `propose_admin_proposal` is an admin agent's only.
    if (capability.adminAgentOnly) continue;
    if (capability.group === 'graph' || capability.name.startsWith('propose_')) {
      names.add(capability.name);
    }
  }
  names.add(ENTRY_CEILING_GATE_OBSERVE_CAPABILITY_NAME);
  names.add(WORKER_CEILING_GATE_EXECUTE_CAPABILITY_NAME);
  for (const name of WORKER_CEILING_EXTRA_CAPABILITY_NAMES) {
    names.add(name);
  }
  return Object.freeze([...names]);
}

/** The WorkerRun capability ceiling (design doc §7.4 `worker` mode row), computed once at module
 *  load. See this section's own doc comment above for how it differs from
 *  `ENTRY_CEILING_CAPABILITIES` and how it is actually narrowed per-invocation. */
export const WORKER_CEILING_CAPABILITIES: readonly string[] = buildWorkerCeilingCapabilityNames();

/**
 * S2.9 protocol plumbing every WorkerRun's Handle must always carry, regardless of what its
 * WorkerDefinition declares (or omits) and regardless of the invoking Handle's own scope beyond
 * simply being an entry Handle (§5.3 item 8 "Handle 范围大于其来源" is still honored — both names
 * are also in `ENTRY_CEILING_EXTRA_CAPABILITY_NAMES` above, so the ordinary parent-intersection in
 * `application/task/handle-mint.ts`'s `computeChildHandleScope` legitimately grants them, never a
 * bypass of the subset check). `computeChildHandleScope` force-unions these into
 * `declaredCapabilities` before narrowing, so no WorkerDefinition author can omit them by
 * declaring an explicit `capabilities` list that leaves them out.
 *
 * No name here is execute-class and none is a privilege escalation on its own:
 * `list_allowed_operations` only describes what the same Handle may already call (execute-class
 * Operations inside its own `resources.gatekeeper` when it also holds `request_action`,
 * observe-class ones `observeRefusal` accepts — §9.3 "结果带 epistemic_status", a description,
 * not a grant); `observe_operation` is decided per
 * call by that same predicate (see its own comment in the list below); and
 * `report_task_result`'s handler independently authenticates by checking the calling Handle's own
 * `claims.sid` against the addressed Task's own WorkerRun `session_id` (never trusts a
 * caller-supplied `taskId`/`workerRunId`), so holding the capability name alone lets a Worker
 * report only *its own* Task's result, never another WorkerRun's.
 */
export const WORKER_INFRASTRUCTURE_CAPABILITY_NAMES: readonly string[] = Object.freeze([
  'list_allowed_operations',
  'report_task_result',
  // Legacy 155: worker mode reports the tool calls of its run as they finish. Like
  // `report_task_result`, authenticated by the Handle's own `claims.sid` (the run is the session's,
  // never one the body names): a Worker writes only its own run's records, so the name alone
  // widens nothing.
  'report_tool_calls',
  // S2.12 host run: worker mode reads its own Task on `context` (platform-extension modes/worker.ts
  // `get_task {taskId}`) before it can do anything — a WorkerDefinition that declares an explicit
  // `capabilities` list without it produced a Worker that 403'd on its very first kernel call and
  // ran with no task input. Reading your own Task is infrastructure, not a declared need.
  'get_task',
  // Leftover 98: worker mode's observe-class gate tools call it. Force-unioned (not just defaulted
  // via `defaultWorkerCapabilities`) because WorkerDefinitions published before this — the
  // ops-runner template's explicit list among them — declare `capabilities` without it, and would
  // otherwise lose every read the moment worker mode stopped routing reads through
  // `request_action`. Not a widening: since D4 was revoked (2026-09-27) any Handle in the
  // workspace may observe; `observeRefusal` still applies the member's AgentProfile / the
  // AgentPolicy cap per call, and every call is audited. Still parent-intersected like the rest
  // (an entry Handle holds it — ENTRY_CEILING_EXTRA_CAPABILITY_NAMES).
  'observe_operation',
]);

/** Names in `WORKER_CEILING_CAPABILITIES` that are execute-class (design doc §5.3 item 11 "入口
 *  agent 的 Handle 含 execute 能力" is one of the relationships that must never exist — this is the
 *  fixed, exact list of what "execute-class" means for that check, not a heuristic over the
 *  string shape). */
export const EXECUTE_CLASS_CAPABILITY_NAMES: ReadonlySet<string> = new Set([
  WORKER_CEILING_GATE_EXECUTE_CAPABILITY_NAME,
  'request_action',
]);

export function isExecuteClassCapability(name: string): boolean {
  return EXECUTE_CLASS_CAPABILITY_NAMES.has(name);
}

/** The only names that change state a read-only run's step keeps: the Worker reporting its own
 *  run — authenticated by the Handle's own session ({@link WORKER_INFRASTRUCTURE_CAPABILITY_NAMES}).
 *  They write that run's own records and, like any run's report, the Facts it asserts: whether those
 *  are written goes by what was declared for the Worker (`application/task/fact-declaration.ts`),
 *  not by this list. */
const READ_ONLY_RUN_REPORTING_NAMES: ReadonlySet<string> = new Set([
  'report_task_result',
  'report_tool_calls',
]);

/**
 * C-006 (I-T3; legacy 1032): what a read-only run's step may hold — a scheduled task's run with
 * `readOnly`, a `prompt` one always — the one place that says so (`task/step-attempt.ts`'s
 * `resolveStepAuthority` applies it to what the step declares and to the Handle it gets). An allow
 * list, not an exclusion: `mode: 'observe'` names (graph reads, observing a gate's systems — §11
 * 观察免审 — reading its own Task) and the Worker reporting its own run; nothing else, so no
 * execute-class name ({@link isExecuteClassCapability}), no proposal (`propose_*`), no graph-write
 * name, and no state-changing name added later unless it is named here. An unattended run only looks
 * and reports: nothing it does waits on a person's decision later — an action would queue for
 * approval, a proposal (a Skill, a Procedure, a Fact) for review. An unregistered name is not
 * held (a Handle scope never names one — `assertValidScope`).
 */
export function isReadOnlyRunCapability(name: string): boolean {
  return READ_ONLY_RUN_REPORTING_NAMES.has(name) || getCapability(name)?.mode === 'observe';
}

/**
 * A WorkerDefinition's resource scoping, as far as this module needs it. No `WorkerDefinition`
 * type exists yet (design doc §9.2's `worker_definitions` table and its TS projection land in
 * S2.6) — this is deliberately the minimal local shape `entryScope` needs today (assumption, see
 * PR body "假设"): once S2.6 defines the real type, a caller can pass any object that is
 * structurally compatible (a `.resources` map of the same shape), or this local type can be
 * replaced with an import from that module.
 */
export interface EntryWorkerDefinitionInput {
  /** Per-capability-key resource scope to merge into the returned CapabilityScope's `resources`. */
  readonly resources?: Readonly<Record<string, readonly string[]>>;
}

/**
 * Builds the fixed entry-agent Handle ceiling (design doc §5.1.4). `capabilities` is always
 * exactly `ENTRY_CEILING_CAPABILITIES` — it does not vary by `definition`, because the ceiling is
 * fixed platform policy, not something a WorkerDefinition author can widen. `resources` is taken
 * from `definition.resources` (e.g. which Gatekeepers/objects this entry WorkerDefinition may
 * observe) and defaults to `{}` (no resource access) when omitted.
 */
export function entryScope(
  definition: EntryWorkerDefinitionInput = {},
  options: EntryScopeOptions = {},
): CapabilityScope {
  const role = options.role;
  const capabilities =
    role === undefined
      ? [...ENTRY_CEILING_CAPABILITIES]
      : ENTRY_CEILING_CAPABILITIES.filter((name) =>
          roleMayUseCapability(role, getCapability(name)),
        );
  // R-35: a gate scope means nothing to a Handle with no capability that reads it (an auditor's),
  // so it is not carried at all.
  const carriesGates = capabilities.some((name) => GATE_SCOPE_READERS.has(name));
  const resources: Record<string, string[]> = {};
  for (const [key, ids] of Object.entries(definition.resources ?? {})) {
    if (key === 'gatekeeper' && !carriesGates) continue;
    resources[key] = [...ids];
  }
  return { capabilities, resources };
}

/** The entry-ceiling capabilities that read `resources.gatekeeper`: `invoke_worker` attenuates a
 *  Worker's gates from it, `list_allowed_operations` lists its execute-class tools from it. */
const GATE_SCOPE_READERS: ReadonlySet<string> = new Set([
  'invoke_worker',
  'list_allowed_operations',
]);

/**
 * W5.5 (STATUS leftover 18): the on-behalf-of Principal's role, when the issuer knows it. With a
 * role, `entryScope` keeps only the ceiling capabilities that role may use (`roleMayUseCapability`,
 * roles.ts — the one role predicate `authorizeCapabilityCall` and the gate paths also call) —
 * concretely, a `member`'s entry Handle does not carry the five `minRole:'builder'` `propose_*`
 * capabilities the fixed ceiling includes, and (R-35 / D-07) an `auditor`'s carries only its
 * read-only allowlist plus its own conversation: no gate capability, no `invoke_worker`, no
 * graph write. Without a role (tests, callers that only need the abstract ceiling such as
 * `application/worker/definitions.ts`'s declared-capability validation) the full ceiling is
 * returned exactly as before.
 */
export interface EntryScopeOptions {
  readonly role?: Role;
}

// -------------------------------------------------------------------------------------------
// ADMIN_AGENT_CEILING_CAPABILITIES — the fixed ceiling for an admin agent's Handle (S11 AA1;
// docs/goal-orchestration-and-admin-agent-plan-2026-10-16.md §5.2, §5.7, I-A1, I-A2)
// -------------------------------------------------------------------------------------------

/**
 * Every capability an admin agent's Handle may ever carry — an `admin_agent` session's
 * (`@nexttime/shared` `SESSION_KIND_VALUES`; its Principal is the administrator's own human
 * Principal, so this ceiling and the session kind are what keep the agent from acting as the
 * person). A literal list, never derived from a group or a name prefix: a capability added to the
 * registry later joins only when someone adds it here, and the CI guard test
 * (`handles.test.ts`) states this exact set. It holds only in a trial workspace: the Handle is not
 * issued, and no call through one is served, anywhere else (I-A6, `application/admin-agent`'s
 * `not_trial_workspace`, S11 AA3a).
 *
 * Reads (coordinator decision on AA1, 2026-11-01): the workspace's graph, the
 * definitions an administrator works on (Skills, Procedures, ontology types and versions,
 * WorkerDefinitions — plan §5.2 "读定义类能力"), the goals it may read (on a Handle only its
 * person's own runs, application/goal views.ts), observe-class gate calls (decided per call by
 * `observeRefusal`, as for the entry agent) and, since AA2, the platform's state as an agent may
 * see it (group `platform_state`: redacted, `adminAgentOnly` — no other Handle carries it,
 * `issueHandle` below). Those two gate calls are the only reads with side
 * effects (`ADMIN_AGENT_CEILING_SIDE_EFFECTS`): an observation records what it saw — an Activity
 * and the observed Facts, under the person's Principal as the entry agent's do — and its Activity
 * records the admin agent's session beside it (`sessionKind`, `sessionId`; fixed once written,
 * core/0052, S11 AA4-0, legacy 584), as its audit row does.
 *
 * Drafts (S11 AA3a, plan F3): the five draft proposals (`ADMIN_AGENT_CEILING_PROPOSALS`) — a
 * draft is private to its proposer until a person publishes it, over the human channel.
 *
 * Admin proposals (S11 AA3b, group `admin_proposal`, `adminAgentOnly`): an admin proposal for the owners of
 * the workspaces it names to apply or reject (`propose_admin_proposal`), its own administrator's
 * proposals read back, and withdrawing one. Nothing changes in a target workspace until its owner
 * applies a segment there, in the console.
 *
 * Trial runs (S11 AA5a-1, the AA5 plan's F1 and F2; plan §5.8 steps 2 and 4): in its trial
 * workspace it asks for a connection to a system (`request_connection` — a card a platform
 * administrator completes with the credentials, in the console) and tries out what it drafted
 * there once a person published it (`invoke_worker` — the Worker gets the Worker ceiling, never
 * anything only an admin agent holds; its writes are ActionRequests a person decides). Both hold
 * only in a trial workspace: the dispatcher's authority check refuses every call outside one, the
 * two handlers check the workspace's purpose again themselves (`application/admin-agent/trial.ts`
 * `assertAdminAgentInTrialWorkspace`), and the database refuses to record either for any other
 * workspace (task 0013, governance 0037).
 *
 * Two rules hold it there, both checked when the module loads (`buildAdminAgentCeiling`):
 *
 *   a) What the agent writes must never read as its person's own: a record it proposed carries the
 *      session kind beside the Principal (plan I-A7, STATUS legacy 293). A write joins only when
 *      its handler records that — a draft's `origin` is `agent` through any Handle, an Operation
 *      draft's proposer kind is `agent` (worker/0013, core/0051, `draftOriginOf`), a connection
 *      request's and a Task's `admin_agent_session_id` (governance/0037, task/0013) — and only by
 *      being named in `ADMIN_AGENT_CEILING_PROPOSALS` or `ADMIN_AGENT_CEILING_WRITES`: no
 *      `record_decision`, goal proposal or report here. AA3b adds `propose_admin_proposal` the same
 *      way, and one write, `agent_withdraw_admin_proposal`: taking back a proposal it made,
 *      recorded `withdrawn_origin = 'agent'`. AA5a-1 adds `request_connection` (a proposal) and
 *      `invoke_worker` (a write), and writes that are there for the Worker it starts, never for
 *      itself: `report_task_result`, and `report_tool_calls` since legacy 155
 *      (`ADMIN_AGENT_CEILING_FOR_ITS_WORKERS` — a Worker's Handle
 *      keeps only what its parent's holds, and the handler refuses every session but the
 *      WorkerRun's own).
 *   b) Approving, publishing, applying, rolling back and confirming an item are a person's acts in
 *      the console. Every one of them is human-channel (`assertValidScope` refuses those in any
 *      Handle), and the dispatcher refuses an `admin_agent` session's call to anything outside
 *      this list whatever its Handle claims (application/gateway/dispatch.ts) — the same
 *      administrator, signed in to the console, still can.
 */
const ADMIN_AGENT_CEILING_CAPABILITY_NAMES = [
  // graph: the workspace's objects, Facts and what can run on them
  'get_object',
  'traverse',
  'search',
  'list_facts',
  'state_at',
  'graph_freshness',
  'graph_overview',
  'find_operations',
  'find_workers',
  'find_procedures',
  'explain',
  // definitions
  'list_skills',
  'get_skill',
  'get_skill_draft_verdicts',
  'list_procedures',
  'get_type',
  'list_types',
  'validate',
  'list_ontology_versions',
  'list_worker_definitions',
  // drafts (S11 AA3a): private to the proposer until a person publishes them
  'propose_skill',
  'propose_procedure',
  'propose_worker_definition',
  'propose_operation',
  'propose_ontology_change',
  // goals
  'get_goal',
  'list_goals',
  'get_goal_revision',
  'list_goal_unresolved_actions',
  // Tasks and gates, observe-class only
  'get_task',
  'list_allowed_operations',
  'observe_operation',
  ENTRY_CEILING_GATE_OBSERVE_CAPABILITY_NAME,
  // S11 AA5a-1: for a Worker it starts, never for itself (`ADMIN_AGENT_CEILING_FOR_ITS_WORKERS`)
  'report_task_result',
  'report_tool_calls',
  // the platform, redacted (S11 AA2): only an admin agent's Handle carries these (`adminAgentOnly`)
  'platform_state_gates',
  'platform_state_connectors',
  'platform_state_audit',
  'platform_state_runtime',
  'platform_state_updates',
  'platform_state_invariants',
  // admin proposals (S11 AA3b): what it proposes for people to apply elsewhere, from its trial
  // workspace, and its own administrator's proposals read back (`adminAgentOnly`)
  'propose_admin_proposal',
  'agent_list_admin_proposals',
  'agent_get_admin_proposal',
  'agent_withdraw_admin_proposal',
  // S11 AA4c: the workspaces its administrator lets it propose to, by id (`adminAgentOnly`)
  'agent_list_proposal_targets',
  // S11 AA5g-2: asking owners to install a pack — an admin proposal (`adminAgentOnly`)
  'propose_pack_install',
  // S11 AA5g-1: the deployment's capability packs and this trial workspace's state of each
  // (`adminAgentOnly`; installing one stays a workspace owner's, in the console)
  'agent_list_packs',
  // S11 AA5a-1: trial runs, in its trial workspace only — a connection a platform administrator
  // completes, and a published Worker started to try it out
  'request_connection',
  'invoke_worker',
] as const;

/** The registry groups an admin-agent capability may come from. `governance` (`request_action`),
 *  `ingest`, `platform` and any group added later are not among them: a new group — one for code
 *  hosting, say — joins only by changing this set and the guard test (I-A2). `connection` joins in
 *  S11 AA5a-1 for `request_connection` alone: every other capability of the group is human-channel
 *  (creating, completing and rotating a connection are a person's), which the ceiling refuses. */
const ADMIN_AGENT_CEILING_GROUPS: ReadonlySet<string> = new Set([
  'graph',
  'epistemic',
  'meta',
  'ontology',
  'worker',
  'goal',
  'task',
  'gate',
  'connection',
  'platform_state',
  'admin_proposal',
]);

/** The ceiling's propose-class capabilities (S11 AA3a): each writes a private draft whose `origin`
 *  (or, for an Operation, its proposer kind) says an agent wrote it. A literal list as the ceiling
 *  is — another propose-class capability joins only by being named here, once its handler records
 *  who wrote what it proposes (rule a above). */
const ADMIN_AGENT_CEILING_PROPOSALS: ReadonlySet<string> = new Set([
  'propose_skill',
  'propose_procedure',
  'propose_worker_definition',
  'propose_operation',
  'propose_ontology_change',
  // S11 AA3b: an admin proposal, `origin = 'agent'` always (migrations/governance/0032).
  'propose_admin_proposal',
  // S11 AA5g-2: the same, of `pack_install` segments only (governance 0040).
  'propose_pack_install',
  // S11 AA5a-1: a connection request, which records the admin agent session that made it
  // (`connection_requests.admin_agent_session_id`, migrations/governance/0037); trial workspace only.
  'request_connection',
]);

/** The ceiling's write-mode capabilities. Each record says an agent made it. S11 AA3b: withdrawing
 *  an admin proposal its administrator proposed — the segment guard derives
 *  `withdrawn_origin = 'agent'` from the trial workspace's transaction
 *  (migrations/governance/0032), and it only ever takes back what the agent itself offered. S11
 *  AA5a-1: starting a published Worker in its trial workspace — the Task records the admin agent
 *  session that started it (`tasks.admin_agent_session_id`, migrations/task/0013). A literal list
 *  as the ceiling is. */
const ADMIN_AGENT_CEILING_WRITES: ReadonlySet<string> = new Set([
  'agent_withdraw_admin_proposal',
  'invoke_worker',
]);

/** S11 AA5a-1: the write-mode Worker infrastructure (`WORKER_INFRASTRUCTURE_CAPABILITY_NAMES`) the
 *  ceiling holds only so a Worker it starts with `invoke_worker` keeps it. A child Handle holds
 *  what its parent holds (`computeChildHandleScope`'s parent intersection, I13), so without
 *  `report_task_result` here every such Worker lost it and could never hand its result back. The
 *  agent itself never writes through it: the handler serves only the WorkerRun whose session is
 *  the calling Handle's (`findWorkerRunBySessionId`), an admin agent session has none, so its own
 *  call is refused (403) and nothing is recorded; admin mode registers no tool for it. The entry
 *  ceiling holds it for the same reason (`ENTRY_CEILING_EXTRA_CAPABILITY_NAMES`). A literal list
 *  as the ceiling is; every name must also be Worker infrastructure. */
const ADMIN_AGENT_CEILING_FOR_ITS_WORKERS: ReadonlySet<string> = new Set([
  'report_task_result',
  // Legacy 155: the same, for the tool calls its run reports.
  'report_tool_calls',
]);

/** The ceiling's observe-class capabilities that declare side effects (`sideEffects: true`): the
 *  observe-class gate calls, which record their observation. The `propose_*` drafts above write
 *  too, but by their mode, not this flag — so they are not here. A literal list as the ceiling is
 *  — another observe-class capability with side effects joins only by being named here. */
const ADMIN_AGENT_CEILING_SIDE_EFFECTS: ReadonlySet<string> = new Set([
  'observe_operation',
  ENTRY_CEILING_GATE_OBSERVE_CAPABILITY_NAME,
]);

/** Thrown while the module loads when `ADMIN_AGENT_CEILING_CAPABILITY_NAMES` breaks a rule of the
 *  ceiling — the kernel does not start with an admin agent ceiling wider than its rules allow. */
export class AdminAgentCeilingError extends Error {
  constructor(name: string, rule: string) {
    super(`admin agent ceiling: "${name}" ${rule}`);
    this.name = 'AdminAgentCeilingError';
  }
}

/** Checks every name against the ceiling's rules (this section's doc comment) and freezes it. */
export function buildAdminAgentCeiling(names: readonly string[]): readonly string[] {
  for (const name of names) {
    const capability = getCapability(name);
    if (!capability) throw new AdminAgentCeilingError(name, 'is not a registered capability');
    if (capability.channel !== 'handle') {
      throw new AdminAgentCeilingError(
        name,
        'is human-channel: a person decides it in the console, never an agent (I-A1)',
      );
    }
    if (capability.scope === 'platform') {
      throw new AdminAgentCeilingError(
        name,
        'is a platform capability: only a platform administrator in the console calls it (I-A1)',
      );
    }
    if (!ADMIN_AGENT_CEILING_GROUPS.has(capability.group)) {
      throw new AdminAgentCeilingError(
        name,
        `is in group "${capability.group}", which the admin agent ceiling does not admit (I-A2)`,
      );
    }
    if (isExecuteClassCapability(name)) {
      throw new AdminAgentCeilingError(name, 'is execute-class');
    }
    if (
      ADMIN_AGENT_CEILING_FOR_ITS_WORKERS.has(name) &&
      !WORKER_INFRASTRUCTURE_CAPABILITY_NAMES.includes(name)
    ) {
      throw new AdminAgentCeilingError(
        name,
        'is named in ADMIN_AGENT_CEILING_FOR_ITS_WORKERS but is not Worker infrastructure (WORKER_INFRASTRUCTURE_CAPABILITY_NAMES)',
      );
    }
    if (
      capability.mode !== 'observe' &&
      !(capability.mode === 'propose' && ADMIN_AGENT_CEILING_PROPOSALS.has(name)) &&
      !(capability.mode === 'write' && ADMIN_AGENT_CEILING_WRITES.has(name)) &&
      !(capability.mode === 'write' && ADMIN_AGENT_CEILING_FOR_ITS_WORKERS.has(name))
    ) {
      throw new AdminAgentCeilingError(
        name,
        `has mode "${capability.mode}": a write joins the ceiling only as a propose-class capability named in ADMIN_AGENT_CEILING_PROPOSALS, or a write named in ADMIN_AGENT_CEILING_WRITES, whose handler records that an agent wrote it (legacy 293)`,
      );
    }
    if (capability.sideEffects && !ADMIN_AGENT_CEILING_SIDE_EFFECTS.has(name)) {
      throw new AdminAgentCeilingError(
        name,
        'has side effects: an observe-class capability that writes joins only by being named in ADMIN_AGENT_CEILING_SIDE_EFFECTS',
      );
    }
  }
  return Object.freeze([...new Set(names)]);
}

/** The admin agent's capability ceiling (S11 AA1), computed and checked once at module load. */
export const ADMIN_AGENT_CEILING_CAPABILITIES: readonly string[] = buildAdminAgentCeiling(
  ADMIN_AGENT_CEILING_CAPABILITY_NAMES,
);

const ADMIN_AGENT_CEILING_SET: ReadonlySet<string> = new Set(ADMIN_AGENT_CEILING_CAPABILITIES);

/** Whether an admin agent's Handle may carry (and its session call) `name`. */
export function isAdminAgentCeilingCapability(name: string): boolean {
  return ADMIN_AGENT_CEILING_SET.has(name);
}

/** The session kind an admin agent runs under (migration core 0049). */
export const ADMIN_AGENT_SESSION_KIND = 'admin_agent';

/**
 * Builds an admin agent's Handle scope: `ADMIN_AGENT_CEILING_CAPABILITIES`, narrowed by the
 * administrator's role in this workspace when given (`roleMayUseCapability`, as `entryScope` does
 * — being a platform administrator gives no workspace role), with `resources` copied in. A gate
 * scope is carried only with a capability that reads it (R-35, as `entryScope`).
 */
export function adminAgentScope(
  resources: Readonly<Record<string, readonly string[]>> = {},
  options: EntryScopeOptions = {},
): CapabilityScope {
  const role = options.role;
  const capabilities =
    role === undefined
      ? [...ADMIN_AGENT_CEILING_CAPABILITIES]
      : ADMIN_AGENT_CEILING_CAPABILITIES.filter((name) =>
          roleMayUseCapability(role, getCapability(name)),
        );
  const carriesGates = capabilities.some((name) => GATE_SCOPE_READERS.has(name));
  const scoped: Record<string, string[]> = {};
  for (const [key, ids] of Object.entries(resources)) {
    if (key === 'gatekeeper' && !carriesGates) continue;
    scoped[key] = [...ids];
  }
  return { capabilities, resources: scoped };
}

// -------------------------------------------------------------------------------------------
// HandleClaims — schema/type now defined in @nexttime/shared, re-exported above.
// -------------------------------------------------------------------------------------------

// -------------------------------------------------------------------------------------------
// Errors
// -------------------------------------------------------------------------------------------

/** Thrown by `verifyHandle` when the token's `exp` claim is in the past. */
export class HandleExpired extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HandleExpired';
  }
}

/** Thrown by `verifyHandle` when `isRevoked(jti)` reports the token has been revoked. */
export class HandleRevoked extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HandleRevoked';
  }
}

/** Thrown by `verifyHandle` for a malformed token: bad signature, bad shape, wrong algorithm. */
export class HandleInvalid extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'HandleInvalid';
  }
}

/** Thrown by `attenuate` when the requested child scope/ttl is not a subset of the parent's. */
export class AttenuationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AttenuationError';
  }
}

/** Why `issueHandle` refused a session, parent or authority that exists: the session or the
 *  parent Handle is revoked (legacy 699, I-H1); the Principal it acts for, their user or their
 *  workspace is disabled (`acting_principal_disabled`, I-H2), or what the Handle was computed from
 *  changed before it could be issued (`authority_changed`: the Principal holds another role than
 *  the role basis, or belongs to another user than when the issue began) — legacy 702. A parent
 *  Handle revoked meanwhile is `parent_revoked`; one that expired is refused by its remaining
 *  lifetime, with no code. The console session or API key the request was made with, revoked or
 *  expired since it was authenticated, is `credential_revoked` (legacy 712); so is the session a
 *  Turn's message was sent in, revoked since (legacy 1180). */
export type HandleIssuanceRefusal =
  | 'session_revoked'
  | 'parent_revoked'
  | 'acting_principal_disabled'
  | 'authority_changed'
  | 'credential_revoked';

/** Thrown by `issueHandle` for an invalid issuance request (unknown session, non-positive ttl) or,
 *  with a `code`, for a session, parent Handle or authority that no longer allows it. */
export class HandleIssuanceError extends Error {
  readonly code: HandleIssuanceRefusal | undefined;
  constructor(message: string, code?: HandleIssuanceRefusal) {
    super(message);
    this.name = 'HandleIssuanceError';
    this.code = code;
  }
}

// -------------------------------------------------------------------------------------------
// issueHandle
// -------------------------------------------------------------------------------------------

/**
 * Legacy 702: what a Handle is issued under — the authority {@link issueHandle} checks again once
 * it holds the issuance locks (governance 0043). Every caller names one; there is no default.
 * Whatever the basis, the Principal the Handle acts for must not be disabled — nor their user,
 * nor their workspace (`acting_principal_disabled`, I-H2) — and must still belong to the user the
 * locks were taken for (`authority_changed`).
 *
 *   - `role`: the scope was computed from the Principal's role (`entryScope`, `adminAgentScope`,
 *     a goal step's parent scope, a crash retry's or a continuation's `retryScopeNow` (a
 *     continuation's narrowed further to the previous segment's Handle), `issue_handle`, a service
 *     Handle's role narrowing, a planner's, reviewer's or evaluation Task's fixed set on behalf of
 *     its requester). Issued only while the role is still `role`; in the middle of a role change
 *     the issue is refused (`authority_changed`) and the caller's next attempt is computed from the
 *     new role. Never relaxed to "either role". An admin agent's caller also runs its own I-A3
 *     check (the platform role) after taking the locks (`lockIssuingAuthority`).
 *     `credential` (legacy 712): the credential the person's own request was authenticated with
 *     ({@link PresentedCredential}), issued only while it is still live (`credential_revoked`) —
 *     `issue_handle`, `issue_service_handle`, `invoke_worker` from the human channel — or, for an
 *     entry agent's Turn, the session its message was sent in ({@link SenderSession}, legacy 1180);
 *     `null` when the platform issues on the person's standing authority with no request of theirs
 *     in hand (a goal step, a planner, reviewer or evaluation Task, a crash retry, a delegation's
 *     continuation, an admin agent). With `null` nothing here asks whether the grant the work was
 *     started under still stands, so a crash retry and a continuation ask it first, from the Task
 *     (legacy 1118, `application/task/delegation-origin.ts`).
 *   - `parent`: the scope was narrowed from a caller's Handle (`attenuate`, `invoke_worker` from a
 *     Handle). Issued only while that Handle is not revoked (`parent_revoked`).
 *
 * The operator CLI's bootstrap computes its scope from no role and issues through
 * {@link issueOperatorHandle} (no basis; the disabled checks still apply), which `pnpm ci:guards`
 * allows under `src/cli/` only.
 */
export type IssuanceBasis =
  | {
      readonly kind: 'role';
      readonly role: Role;
      readonly credential: PresentedCredential | SenderSession | null;
    }
  | { readonly kind: 'parent'; readonly parentJti: string };

/**
 * Legacy 712: the human-channel credential a request was authenticated with
 * (application/gateway/resolve-caller.ts) — a console session (`user_sessions`, the cookie's) or,
 * with no console login behind it, the API key the calling Principal presented, by the
 * `principals.api_key_hash` it hashed to (the hash, never the key). Checked under the issuance
 * locks ({@link IssuanceBasis}): the session must still be live, and the key still the
 * Principal's — a reset, a disable or a password change clears it, `rotate_api_key` replaces it
 * (#1180 review). Neither a sign-out nor a rotation takes the authority locks, so one that commits
 * after the check leaves the Handle issued, as it leaves every Handle issued before it; whether a
 * rotation should revoke those is a question of its own, not this check's.
 */
export type PresentedCredential =
  | {
      readonly kind: 'console_session';
      readonly userId: string;
      readonly consoleSessionId: string;
    }
  | { readonly kind: 'api_key'; readonly principalId: string; readonly apiKeyHash: string };

/**
 * Legacy 1180: the `web` session a message was sent in (`sessions`, one per Principal while it
 * lasts), recorded on its Turn. By the time a Turn starts, the request that sent the message is
 * over, and so may its console login be (a sign-out ends a login, not what was asked before it);
 * this session is revoked exactly when the person's access is taken back — a password reset or
 * change, a disabled account, membership or workspace (`revokeUserCredentials`, governance 0043's
 * triggers) — and each of those takes the authority locks, so none passes unseen
 * ({@link IssuanceBasis}). Its expiry does not count.
 *
 * `apiKeyId`: the message came with an API key ({@link presentedApiKeyId}), which must still be the
 * Principal's: `rotate_api_key` takes the same locks and leaves the session alone. As legacy 1118
 * has it for a Task's follow-up work (application/task/delegation-origin.ts).
 */
export interface SenderSession {
  readonly kind: 'web_session';
  readonly sessionId: string;
  readonly apiKeyId?: string;
}

export interface IssueHandleParams extends OperatorIssueHandleParams {
  /** What the Handle is issued under ({@link IssuanceBasis}). */
  readonly basis: IssuanceBasis;
}

/** {@link issueOperatorHandle}'s parameters: {@link IssueHandleParams} without a basis. */
export interface OperatorIssueHandleParams {
  readonly sessionId: string;
  readonly scope: CapabilityScope;
  /** Handle lifetime in seconds from issuance; must be positive. */
  readonly ttlSeconds: number;
  /** Set only when this Handle is the product of `attenuate`. */
  readonly parentJti?: string;
  /**
   * Absolute upper bound (epoch seconds) on the issued `exp` — set by `attenuate` to the parent
   * Handle's own `exp`. `ttlSeconds` alone is relative to *this* call's own `Date.now()`, computed
   * after an `await` (the session lookup below); a caller that derived `ttlSeconds` from the
   * parent's remaining time using an earlier `Date.now()` call can therefore end up with
   * `iatSeconds + ttlSeconds` landing a second (or more) past the parent's actual `exp` if a
   * whole-second boundary falls between the two calls — tens of milliseconds apart is enough. That
   * would violate the `capability_handles_inheritance` trigger's `expires_at <= parent's` check
   * (migrations/governance/0008), turning a benign timing race into an intermittent, hard-to-debug
   * child-Handle-mint failure. Clamping here, against the caller's own already-known ceiling,
   * closes it structurally rather than relying on every future `ttlSeconds` computation to get the
   * timing exactly right.
   */
  readonly notAfterSeconds?: number;
  readonly privateKey: CryptoKey;
}

export interface IssuedHandle {
  readonly token: string;
  readonly jti: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  /** Copied from the session row (I13) — never equal to a caller-supplied value. */
  readonly onBehalfOf: string;
  readonly scope: CapabilityScope;
  readonly issuedAt: Date;
  readonly expiresAt: Date;
  readonly parentJti?: string;
  /** `container` for an `entry` / `worker_run` session's Handle (`holderForSessionKind`). */
  readonly holder: HandleHolder;
  /** M1: the models the Handle may call (its `mdl` claim, `handleAllowsModel`) — the workspace's
   *  allowed list when it was minted. Absent: the list was `[]`, every model allowed. */
  readonly models?: readonly string[];
}

interface SessionRow {
  workspace_id: string;
  on_behalf_of: string;
  kind: string;
  status: string;
}

/**
 * The session kinds whose Handles are container-held: the entry agent's (`entry`), a WorkerRun's
 * (`worker_run`) and, S11 AA1, an admin agent's (`admin_agent`, plan §5.2 "Handle 用来源绑定（I19），
 * 不出容器"). The platform mints these for an agent container it runs, so it can keep them outside
 * that container; every other kind is a member's own client (`mcp_session`, via `issue_handle`) or
 * an external runtime (`service`), which must hold its token itself.
 */
export const CONTAINER_HELD_SESSION_KINDS: ReadonlySet<string> = new Set([
  'entry',
  'worker_run',
  ADMIN_AGENT_SESSION_KIND,
]);

export function holderForSessionKind(kind: string | undefined): HandleHolder {
  return kind !== undefined && CONTAINER_HELD_SESSION_KINDS.has(kind) ? 'container' : 'bearer';
}

/**
 * Issues a new Handle: reads `workspace_id`/`on_behalf_of`/`kind` from the `sessionId`'s session
 * row (I13 — `obo` is never accepted as a parameter; the holder follows from `kind`,
 * `holderForSessionKind`), signs an EdDSA compact JWT, and records the `capability_handles` row in
 * the same transaction the caller's `client` is already part of.
 *
 * `client` must already be inside a `withWorkspace(...)` transaction scoped to the session's
 * workspace (this function does not itself set RLS session variables or open a transaction) —
 * both the session lookup and the `capability_handles` insert are subject to RLS (I1), so a
 * `client` scoped to a different workspace than the session's simply sees/writes nothing, rather
 * than silently issuing a Handle into the wrong workspace.
 *
 * Legacy 702: first the issuance locks (governance 0043, {@link lockIssuingAuthority}), then every
 * read this function decides on. Under them it refuses a disabled Principal, user or workspace
 * (`acting_principal_disabled`) and an authority other than `params.basis` names
 * (`authority_changed`, {@link IssuanceBasis}). A writer that changes any of them waits for this
 * transaction and then revokes what it inserted; one that came first is seen here.
 *
 * Legacy 699 (I-H1): refuses a session that is revoked (`session_revoked`) and, for a child under
 * its parent's own session (`attenuate`) or on its parent's authority, a parent Handle that is
 * (`parent_revoked`). Both rows are read `for share`, so a transaction revoking either waits for
 * this one to commit and then revokes what it inserted (module comment). governance 0042's insert
 * trigger refuses the same two session-level cases as the wall behind this.
 */
export async function issueHandle(
  client: PoolClient,
  params: IssueHandleParams,
): Promise<IssuedHandle> {
  return issue(client, params, params.basis);
}

/**
 * The operator CLI's bootstrap Handle (`issue-service-handle`, src/cli/bootstrap.ts): issued under
 * the locks like any other and refused like any other for a disabled Principal, user or workspace
 * (I-H2), but on no basis — the operator acts with host-level trust and computed the scope from
 * no role, and the service Principal it names may have been created in the same transaction.
 * `pnpm ci:guards` refuses a call to it outside `src/cli/`.
 */
export async function issueOperatorHandle(
  client: PoolClient,
  params: OperatorIssueHandleParams,
): Promise<IssuedHandle> {
  return issue(client, params, null);
}

/**
 * Legacy 702 (governance 0043): takes the issuance locks for a Handle acting for `principalId` —
 * its workspace, its user, itself, shared, in that order — and returns the user read just before
 * them. {@link issueHandle} takes them itself; a caller takes them first when, before it issues, it
 * locks or inserts a row that references the Principal (a new session, an activity, an audit row)
 * — every writer takes its exclusive lock before it touches such a row, so an issuer that took them
 * after would wait on that writer while holding the row it waits for. Taking them again is free:
 * advisory locks are re-entrant within a transaction. Refuses a transaction not at READ COMMITTED.
 */
export async function lockIssuingAuthority(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
): Promise<string | null> {
  const result = await client.query<{ user_id: string | null }>(
    'select lock_issuing_authority($1, $2) as user_id',
    [workspaceId, principalId],
  );
  return result.rows[0]?.user_id ?? null;
}

/**
 * GO19b-1: throws unless this transaction holds the issuance locks for `principalId`
 * ({@link lockIssuingAuthority}: its workspace, its user when it has one, itself) — for code that
 * decides by the Principal's authority but runs after row locks, where taking them itself would
 * turn the lock order around. A programming error, never an answer to a caller: nothing catches it
 * by type.
 */
export async function assertIssuingAuthorityHeld(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
): Promise<void> {
  // `7241034`: governance 0043's lock class, registered in adapters/db/advisory-lock-namespaces.ts
  // (which governance may not import; its test refuses a number the registry does not list).
  // `pg_locks` shows the two keys of an advisory lock unsigned (`classid`, `objid`, with `objsubid`
  // 2), and `authority_lock_instance` is a signed hash: compared modulo 2^32. Shared or exclusive
  // alike, and only this backend's own: a transaction-level lock lasts until the transaction ends.
  const result = await client.query<{ held: boolean }>(
    `select not exists (
       select from (
         select authority_lock_instance('workspace', $1::uuid) as key
         union all select authority_lock_instance('principal', $2::uuid)
         union all select authority_lock_instance('user', p.user_id) from principals p
                    where p.workspace_id = $1::uuid and p.id = $2::uuid and p.user_id is not null
       ) wanted
       where not exists (
         select from pg_locks l
          where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted
            and l.database = (select oid from pg_database where datname = current_database())
            and l.classid = 7241034 and l.objsubid = 2
            and l.objid = (wanted.key::bigint & 4294967295)::oid)) as held`,
    [workspaceId, principalId],
  );
  if (result.rows[0]?.held !== true) {
    throw new Error(
      `the issuance locks for principal ${principalId} are not held — lockIssuingAuthority comes first in this transaction`,
    );
  }
}

/**
 * Legacy 702 (governance 0043): every writer of an authority — a disable, a role or platform-role
 * change, a membership moved to another user — takes its exclusive locks here first, before it
 * reads or locks any row: in one call, or in several that follow the global order (workspaces,
 * users, Principals; each call sorts by id). Several handlers lock rows an issuer may be waiting to
 * reference before they change the authority (`isLastActiveHumanOwner` takes `for update` on every
 * owner's row), and the BEFORE UPDATE trigger, which takes the same lock, fires only after the
 * row is locked. The trigger is what covers a writer outside the kernel (an admin client,
 * hand-written SQL); there a deadlock is possible, and Postgres then aborts one of the two
 * transactions — never a Handle left valid.
 */
export async function lockAuthoritiesForChange(
  client: PoolClient,
  authorities: {
    readonly workspaceIds?: readonly string[];
    readonly userIds?: readonly string[];
    readonly principalIds?: readonly string[];
  },
): Promise<void> {
  await client.query('select lock_authorities($1::uuid[], $2::uuid[], $3::uuid[])', [
    [...(authorities.workspaceIds ?? [])],
    [...(authorities.userIds ?? [])],
    [...(authorities.principalIds ?? [])],
  ]);
}

/** The authority under the locks: refuses a disabled Principal, user or workspace — the predicate
 *  `application/gateway/handle-auth.ts` applies to every call, a missing row disabled — a
 *  Principal moved to another user since the locks were taken, and a basis that no longer holds
 *  (`null`, the operator's: none to check). */
async function assertIssuingAuthority(
  client: PoolClient,
  at: {
    readonly workspaceId: string;
    readonly principalId: string;
    readonly lockedUserId: string | null;
  },
  basis: IssuanceBasis | null,
  parent: { readonly revoked: boolean } | undefined,
): Promise<void> {
  const result = await client.query<{ role: Role; user_id: string | null; disabled: boolean }>(
    `select p.role, p.user_id,
            (p.disabled_at is not null
             or coalesce(u.status = 'disabled', false)
             or w.status = 'disabled') as disabled
       from principals p
       join workspaces w on w.id = p.workspace_id
       left join users u on u.id = p.user_id
      where p.workspace_id = $1 and p.id = $2`,
    [at.workspaceId, at.principalId],
  );
  const row = result.rows[0];
  if (!row || row.disabled) {
    throw new HandleIssuanceError(
      `the Principal "${at.principalId}", their user or their workspace is disabled; no Handle is issued for them`,
      'acting_principal_disabled',
    );
  }
  if (basis?.kind === 'role' && basis.credential !== null) {
    if (basis.credential.kind === 'web_session') {
      await assertSenderSessionLive(client, at.workspaceId, basis.credential);
    } else {
      await assertPresentedCredentialLive(client, at.workspaceId, basis.credential);
    }
  }
  if (row.user_id !== at.lockedUserId) {
    throw new HandleIssuanceError(
      `the Principal "${at.principalId}" belongs to another user since this issue began`,
      'authority_changed',
    );
  }
  if (basis?.kind === 'role' && row.role !== basis.role) {
    throw new HandleIssuanceError(
      `the Principal "${at.principalId}" is ${quotedName(row.role)} now, not ${quotedName(basis.role)} as this Handle was computed for`,
      'authority_changed',
    );
  }
  if (basis?.kind === 'parent' && (parent === undefined || parent.revoked)) {
    throw new HandleIssuanceError(
      `parent Handle "${basis.parentJti}" is revoked; no Handle is issued on its authority`,
      'parent_revoked',
    );
  }
}

/** Legacy 712: whether the credential a request was authenticated with still stands — a console
 *  session by `console_session_is_live` (governance 0045: the application role reads no
 *  `user_sessions` in a workspace transaction), an API key by the calling Principal's key still
 *  being the one presented (cleared or replaced is not). A missing row is not live. */
export async function isPresentedCredentialLive(
  client: PoolClient,
  workspaceId: string,
  credential: PresentedCredential,
): Promise<boolean> {
  const result =
    credential.kind === 'console_session'
      ? await client.query<{ live: boolean }>('select console_session_is_live($1, $2) as live', [
          credential.userId,
          credential.consoleSessionId,
        ])
      : await client.query<{ live: boolean }>(
          `select coalesce(api_key_hash = $3, false) as live from principals
            where workspace_id = $1 and id = $2`,
          [workspaceId, credential.principalId, credential.apiKeyHash],
        );
  return result.rows[0]?.live === true;
}

/** Refuses a credential revoked or expired since the request was authenticated. The message names
 *  no id: it goes back to the caller. */
async function assertPresentedCredentialLive(
  client: PoolClient,
  workspaceId: string,
  credential: PresentedCredential,
): Promise<void> {
  if (!(await isPresentedCredentialLive(client, workspaceId, credential))) {
    throw new HandleIssuanceError(
      credential.kind === 'console_session'
        ? 'the console session this call was made with was signed out, revoked or expired while it ran; sign in again'
        : 'the API key this call was made with was revoked or replaced while it ran',
      'credential_revoked',
    );
  }
}

/**
 * The id (core 0070's `principals.api_key_id`) of the API key a call presented: what is recorded
 * when the call starts work that may go on after it — never the key nor its hash, which would
 * outlive the key there. Read by the hash the call presented, in one statement, never as "the
 * Principal's key now": a key replaced since the call was authenticated is refused
 * (`credential_revoked`), and one replaced after this read leaves the work with the old id.
 */
export async function presentedApiKeyId(
  client: PoolClient,
  workspaceId: string,
  credential: Extract<PresentedCredential, { readonly kind: 'api_key' }>,
): Promise<string> {
  const key = await client.query<{ api_key_id: string }>(
    `select api_key_id from principals
      where workspace_id = $1 and id = $2 and api_key_hash = $3 and api_key_id is not null`,
    [workspaceId, credential.principalId, credential.apiKeyHash],
  );
  const apiKeyId = key.rows[0]?.api_key_id;
  if (apiKeyId === undefined) {
    throw new HandleIssuanceError(
      'the API key this call was made with was revoked or replaced while it ran',
      'credential_revoked',
    );
  }
  return apiKeyId;
}

/** Legacy 1180: refuses once the session a message was sent in is revoked, or the API key it came
 *  with is no longer the Principal's ({@link SenderSession}); a missing row is. The message names
 *  no id. */
async function assertSenderSessionLive(
  client: PoolClient,
  workspaceId: string,
  sentIn: SenderSession,
): Promise<void> {
  const result = await client.query(
    `select 1 from sessions s
      where s.workspace_id = $1 and s.id = $2 and s.kind = 'web' and s.status <> 'revoked'
        and ($3::uuid is null or exists (
              select 1 from principals p
               where p.workspace_id = s.workspace_id and p.id = s.principal_id
                 and p.api_key_id = $3::uuid))`,
    [workspaceId, sentIn.sessionId, sentIn.apiKeyId ?? null],
  );
  if (result.rows.length === 0) {
    throw new HandleIssuanceError(
      'the access this message was sent with was revoked since',
      'credential_revoked',
    );
  }
}

async function issue(
  client: PoolClient,
  params: OperatorIssueHandleParams,
  basis: IssuanceBasis | null,
): Promise<IssuedHandle> {
  assertValidScope(params.scope);
  if (!Number.isFinite(params.ttlSeconds) || params.ttlSeconds <= 0) {
    throw new HandleIssuanceError(`ttlSeconds must be a positive number, got ${params.ttlSeconds}`);
  }
  if (basis?.kind === 'parent' && basis.parentJti !== params.parentJti) {
    throw new HandleIssuanceError(
      "a Handle issued on its parent's authority names that parent as its parentJti",
    );
  }

  // Legacy 702: where the session acts, unlocked (`on_behalf_of` never changes, governance 0001),
  // only to know which locks to take; then the locks; then the reads this function decides on.
  const located = await client.query<{ workspace_id: string; on_behalf_of: string }>(
    'select workspace_id, on_behalf_of from sessions where id = $1',
    [params.sessionId],
  );
  const at = located.rows[0];
  if (!at) {
    throw new HandleIssuanceError(`no session found for sessionId "${params.sessionId}"`);
  }
  const lockedUserId = await lockIssuingAuthority(client, at.workspace_id, at.on_behalf_of);

  const sessionResult = await client.query<SessionRow>(
    'select workspace_id, on_behalf_of, kind, status from sessions where id = $1 for share',
    [params.sessionId],
  );
  const sessionRow = sessionResult.rows[0];
  if (!sessionRow) {
    throw new HandleIssuanceError(`no session found for sessionId "${params.sessionId}"`);
  }
  if (sessionRow.status === 'revoked') {
    throw new HandleIssuanceError(
      `session "${params.sessionId}" is revoked; no Handle is issued under it`,
      'session_revoked',
    );
  }
  let parentRow: { revoked: boolean; session_id: string } | undefined;
  if (params.parentJti !== undefined) {
    const parent = await client.query<{ revoked: boolean; session_id: string }>(
      `select revoked_at is not null as revoked, session_id from capability_handles
        where workspace_id = $1 and jti = $2 for share`,
      [sessionRow.workspace_id, params.parentJti],
    );
    parentRow = parent.rows[0];
    // A child under the parent's own session (`attenuate`) is the Handle a revocation of the
    // session must reach. A child under a new Worker run session (`worker_run`, minted from its
    // caller's Handle) names its parent as lineage, and its caller has checked the authority:
    // `invoke_worker` against the caller's live Handle (`basis: parent`, refused below), a crash
    // retry (`lifecycle.ts`) by the person's authority now (`basis: role`), from the failed run's
    // Handle that was revoked when it failed. No other kind of session is opened from a parent
    // Handle; one that ever is gets refused here (and by governance 0042's trigger) until that is
    // decided.
    if (
      parentRow?.revoked === true &&
      (parentRow.session_id === params.sessionId || sessionRow.kind !== 'worker_run')
    ) {
      throw new HandleIssuanceError(
        `parent Handle "${params.parentJti}" is revoked; no child is issued from it under its session`,
        'parent_revoked',
      );
    }
  }
  await assertIssuingAuthority(
    client,
    {
      workspaceId: sessionRow.workspace_id,
      principalId: sessionRow.on_behalf_of,
      lockedUserId,
    },
    basis,
    parentRow,
  );

  // S11 AA1 (I-A2): no issuance path gives an admin agent more than its ceiling — `issue_handle`
  // never opens an `admin_agent` session, and one that is opened (application/admin-agent) issues
  // through here.
  if (sessionRow.kind === ADMIN_AGENT_SESSION_KIND) {
    const outside = params.scope.capabilities.filter(
      (name) => !isAdminAgentCeilingCapability(name),
    );
    if (outside.length > 0) {
      throw new HandleIssuanceError(
        `an admin agent's Handle cannot carry ${outside.map((name) => quotedName(name)).join(', ')}: outside ADMIN_AGENT_CEILING_CAPABILITIES`,
      );
    }
  } else {
    // S11 AA2: and the other way round — what only an admin agent reads (`adminAgentOnly`, the
    // platform's state) is in no other session's Handle, whoever issues it (the operator CLI's
    // `issue-service-handle` included). The dispatcher refuses such a call anyway.
    const agentOnly = params.scope.capabilities.filter(
      (name) => getCapability(name)?.adminAgentOnly,
    );
    if (agentOnly.length > 0) {
      throw new HandleIssuanceError(
        `only an admin agent's Handle carries ${agentOnly.map((name) => quotedName(name)).join(', ')}: this is a "${sessionRow.kind}" session`,
      );
    }
  }

  const holder = holderForSessionKind(sessionRow.kind);
  const jti = randomUUID();
  const iatSeconds = Math.floor(Date.now() / 1000);
  const expSeconds = Math.min(
    iatSeconds + Math.floor(params.ttlSeconds),
    params.notAfterSeconds ?? Number.POSITIVE_INFINITY,
  );
  if (expSeconds <= iatSeconds) {
    throw new HandleIssuanceError(
      `notAfterSeconds (${params.notAfterSeconds}) clamps expiry to ${expSeconds}, which is not ` +
        `after issuance (${iatSeconds}) — the parent handle has (or is about to) expire`,
    );
  }

  // M1 (`handleAllowsModel`): the models this Handle may call are the workspace's allowed list as
  // it stands now — read on every mint, a child's included: the list is the workspace's own
  // setting, not authority a parent passes down, so a narrowed (or widened) list reaches the next
  // Handle minted under it. `[]` allows every model and puts no ceiling on the Handle.
  const { allowedModels } = await readAgentPolicy(client, sessionRow.workspace_id);

  const claims: HandleClaims = {
    ws: sessionRow.workspace_id,
    sid: params.sessionId,
    obo: sessionRow.on_behalf_of,
    scope: params.scope,
    jti,
    iat: iatSeconds,
    exp: expSeconds,
    ...(params.parentJti !== undefined ? { par: params.parentJti } : {}),
    ...(holder === 'container' ? { hld: 'container' as const } : {}),
    ...(allowedModels.length > 0 ? { mdl: [...allowedModels] } : {}),
  };

  const token = await new SignJWT(claims)
    .setProtectedHeader({ alg: HANDLE_SIGNING_ALG })
    .sign(params.privateKey);

  await client.query(
    `insert into capability_handles
       (workspace_id, jti, session_id, on_behalf_of, parent_jti, scope, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [
      sessionRow.workspace_id,
      jti,
      params.sessionId,
      sessionRow.on_behalf_of,
      params.parentJti ?? null,
      JSON.stringify(params.scope),
      new Date(expSeconds * 1000).toISOString(),
    ],
  );

  return {
    token,
    jti,
    workspaceId: sessionRow.workspace_id,
    sessionId: params.sessionId,
    onBehalfOf: sessionRow.on_behalf_of,
    scope: params.scope,
    issuedAt: new Date(iatSeconds * 1000),
    expiresAt: new Date(expSeconds * 1000),
    ...(params.parentJti !== undefined ? { parentJti: params.parentJti } : {}),
    holder,
    ...(claims.mdl !== undefined ? { models: claims.mdl } : {}),
  };
}

// -------------------------------------------------------------------------------------------
// verifyHandle
// -------------------------------------------------------------------------------------------

export interface VerifyHandleOptions {
  readonly publicKey: CryptoKey;
  /**
   * Revocation lookup, keyed by `jti`. `llm-proxy` (S1.7) syncs a local revocation set on a
   * period rather than calling back to the kernel per request (design doc §7.7); the kernel's own
   * `createDbRevocationCheck` below is a direct per-call DB lookup, suitable for kernel-internal
   * verification where an extra query is cheap.
   */
  readonly isRevoked: (jti: string) => Promise<boolean> | boolean;
}

/**
 * Verifies a Handle's EdDSA signature and standard JWT claims (algorithm pinned to `EdDSA` —
 * never trusts a token's own `alg` header, closing the classic alg-confusion hole), validates the
 * decoded claims against `HandleClaimsSchema`, and checks revocation. Returns the validated
 * `HandleClaims` on success; throws `HandleExpired`, `HandleRevoked`, or `HandleInvalid`
 * otherwise — never the raw `jose` error.
 *
 * The signature/claims-shape half delegates to `@nexttime/shared`'s `verifyHandleToken` (S1.7
 * "共享 Handle-token 原语" — the same function `llm-proxy` calls); this function's own job is
 * layering the kernel's revocation check on top and translating the shared module's
 * `HandleTokenExpired`/`HandleTokenInvalid` into this module's pre-existing `HandleExpired`/
 * `HandleInvalid` classes, so every existing caller of `verifyHandle` sees the exact same error
 * types and behavior as before this refactor.
 */
export async function verifyHandle(
  token: string,
  options: VerifyHandleOptions,
): Promise<HandleClaims> {
  let claims: HandleClaims;
  try {
    claims = await verifyHandleToken(token, options.publicKey);
  } catch (err) {
    if (err instanceof HandleTokenExpired) {
      throw new HandleExpired('handle token is expired');
    }
    if (err instanceof HandleTokenInvalid) {
      throw new HandleInvalid('handle token failed signature or claims verification', {
        cause: err,
      });
    }
    throw err;
  }

  if (await options.isRevoked(claims.jti)) {
    throw new HandleRevoked(`handle ${claims.jti} has been revoked`);
  }

  return claims;
}

/**
 * A DB-backed `isRevoked` check for `verifyHandle`: looks up the `capability_handles` row for
 * `jti` and reports revoked if it is missing (fail closed — a `jti` this workspace's
 * `capability_handles` has no record of is never treated as valid) or has `revoked_at` set.
 */
export function createDbRevocationCheck(client: PoolClient): (jti: string) => Promise<boolean> {
  return async (jti: string): Promise<boolean> => {
    const result = await client.query<{ revoked_at: Date | null }>(
      'select revoked_at from capability_handles where jti = $1',
      [jti],
    );
    const row = result.rows[0];
    if (!row) return true;
    return row.revoked_at !== null;
  };
}

/**
 * #1746 review: holds the caller's own session row and then its Handle row `for share` until the
 * transaction ends — lock order steps 2 and 3 (module comment), after the caller's shared authority
 * locks ({@link lockIssuingAuthority}) — and refuses with {@link HandleRevoked} when either is gone
 * or was revoked after the call was authenticated (`createDbRevocationCheck` reads the Handle
 * unlocked, in a transaction of its own).
 *
 * For a call whose writes must not commit once its Handle is revoked: `request_action`, whose
 * ActionRequest decides whether a crashed Worker is run again (`application/task/lifecycle.ts`,
 * legacy 1064). Every revoker locks the session row (`for no key update`, {@link lockSessions};
 * marking it `revoked` takes the same lock) or updates the Handle row before it changes them, and
 * both conflict with these share locks. So a revocation either waits for the call to commit, and
 * its next statement sees what the call wrote, or comes first, and the call reads the session or
 * the Handle revoked here and writes nothing.
 */
export async function holdCallerHandle(
  client: PoolClient,
  workspaceId: string,
  sessionId: string,
  jti: string,
): Promise<void> {
  const session = await client.query<{ status: string }>(
    'select status from sessions where workspace_id = $1 and id = $2 for share',
    [workspaceId, sessionId],
  );
  const sessionStatus = session.rows[0]?.status;
  if (sessionStatus === undefined || sessionStatus === 'revoked') {
    throw new HandleRevoked('the session this call was made under was revoked while it ran');
  }
  const handle = await client.query<{ revoked: boolean }>(
    `select revoked_at is not null as revoked from capability_handles
      where workspace_id = $1 and jti = $2 and session_id = $3 for share`,
    [workspaceId, jti, sessionId],
  );
  if (handle.rows[0]?.revoked !== false) {
    throw new HandleRevoked('the Handle this call was made with was revoked while it ran');
  }
}

// -------------------------------------------------------------------------------------------
// attenuate
// -------------------------------------------------------------------------------------------

export interface AttenuateOptions {
  readonly privateKey: CryptoKey;
  readonly publicKey: CryptoKey;
  readonly isRevoked: (jti: string) => Promise<boolean> | boolean;
  /**
   * Child Handle lifetime in seconds. Omit to inherit the parent's exact remaining ttl. If given,
   * must not exceed the parent's remaining ttl (design doc S1.9 task brief: "ttl ≤ parent
   * remaining") — a larger value is an `AttenuationError`, not silently clamped, so a caller never
   * mistakes a request for a longer-lived Handle than it actually got.
   */
  readonly ttlSeconds?: number;
}

/**
 * The subset-check core of attenuation (design doc §5.3 item 8 "Handle 范围大于其来源"): every
 * axis of `childScope` must already be present in `parentScope`. Extracted out of `attenuate`
 * (S2.7) so `application/task/invoke.ts`'s child-Handle minting — which mints a Handle bound to a
 * *new* `worker_run` session rather than reusing the parent's own session, so it cannot call
 * `attenuate` itself (see that function's own doc comment: "does not start a new session") — can
 * reuse the exact same security-critical narrowing check rather than re-implementing it. Throws
 * `AttenuationError` on the first violation found (capabilities checked before resources); never
 * returns a partial result.
 */
export function assertScopeIsSubset(
  parentScope: CapabilityScope,
  childScope: CapabilityScope,
): void {
  const parentCapabilities = new Set(parentScope.capabilities);
  for (const name of childScope.capabilities) {
    if (!parentCapabilities.has(name)) {
      throw new AttenuationError(
        `capability "${name}" is not in the parent handle's scope — attenuation can only narrow`,
      );
    }
  }

  for (const [resourceKey, ids] of Object.entries(childScope.resources)) {
    const parentIds = new Set(parentScope.resources[resourceKey] ?? []);
    for (const id of ids) {
      if (!parentIds.has(id)) {
        throw new AttenuationError(
          `resource "${resourceKey}:${id}" is not in the parent handle's scope — attenuation can only narrow`,
        );
      }
    }
  }
}

/**
 * Verifies `parentToken` (signature, expiry, revocation — the same checks `verifyHandle` makes,
 * since an already-invalid parent can never legitimately produce a child) and issues a child
 * Handle bound to the *same session* as the parent (design doc §5.1.4 "子 Handle 是自身 Handle 的
 * 衰减" — attenuation narrows scope, it does not start a new session), recording `parentJti` as
 * lineage. The child scope must be a subset of the parent's on every axis (`assertScopeIsSubset`
 * above):
 *
 *   - `capabilities`: every name in `subsetScope.capabilities` must be in the parent's.
 *   - `resources`: for every resource key in `subsetScope.resources`, every id must be in the
 *     parent's ids for that key (a key absent from the parent's `resources` has no ids at all).
 *   - `ttl`: the child's expiry must not exceed the parent's remaining ttl (see `ttlSeconds` doc).
 *
 * Any violation throws `AttenuationError`, never a partially-narrowed Handle. The allowed models
 * (`mdl`, M1) are not an axis the parent passes down: the child carries the workspace's list as it
 * stands at its own mint, which can be wider than the parent's when the list widened in between.
 *
 * **The session is an authority.** `get_task` returns a Task's raw input only to a Handle whose
 * `sid` is that Task's WorkerRun session (legacy 184, application/gateway's `getTaskHandler`), so
 * a child of a Worker's Handle reads it too. No production caller attenuates a Worker Handle
 * today; one that hands the child to anything but that Worker must mint a new session instead
 * (review of #549).
 */
export async function attenuate(
  client: PoolClient,
  parentToken: string,
  subsetScope: CapabilityScope,
  options: AttenuateOptions,
): Promise<IssuedHandle> {
  assertValidScope(subsetScope);

  const parentClaims = await verifyHandle(parentToken, options);

  assertScopeIsSubset(parentClaims.scope, subsetScope);

  const parentRemainingSeconds = parentClaims.exp - Math.floor(Date.now() / 1000);
  const ttlSeconds = options.ttlSeconds ?? parentRemainingSeconds;
  if (ttlSeconds > parentRemainingSeconds) {
    throw new AttenuationError(
      `requested ttlSeconds (${ttlSeconds}) exceeds the parent handle's remaining ttl ` +
        `(${parentRemainingSeconds})`,
    );
  }

  return issueHandle(client, {
    sessionId: parentClaims.sid,
    scope: subsetScope,
    ttlSeconds,
    parentJti: parentClaims.jti,
    // See IssueHandleParams.notAfterSeconds's own doc comment: closes the timing race between
    // this function's ttlSeconds computation (above) and issueHandle's own, later Date.now() call.
    notAfterSeconds: parentClaims.exp,
    privateKey: options.privateKey,
    // The parent carries the authority (legacy 702): re-read under the authority locks, it must
    // still be unrevoked, and the Principal not disabled nor moved to another user.
    basis: { kind: 'parent', parentJti: parentClaims.jti },
  });
}

// -------------------------------------------------------------------------------------------
// revocation
// -------------------------------------------------------------------------------------------

/**
 * Revokes a single Handle by `jti` (idempotent — revoking an already-revoked or unknown `jti` is
 * a no-op, not an error). `jti` values are `randomUUID()`-generated and therefore globally unique
 * regardless of workspace, so no `workspaceId` parameter is needed for correctness; RLS (I1)
 * still confines which row `client`'s transaction can see/update to its own workspace.
 *
 * Only that Handle: a child attenuated from it stays valid (the kernel's Handle check does not
 * walk the parent chain). To end everything under a session, use {@link revokeSession}.
 */
export async function revokeHandle(client: PoolClient, jti: string): Promise<void> {
  await client.query(
    'update capability_handles set revoked_at = now() where jti = $1 and revoked_at is null',
    [jti],
  );
}

/**
 * Revokes every Handle issued under a session (docs/development-tasks.md S1.9:
 * "revokeSession(client, sessionId) — all handles of a session").
 *
 * Legacy 699: locks the session row first (`for no key update`, the lock an UPDATE of it takes),
 * so a concurrent `issueHandle` holding it `for share` — attenuating a child under this session,
 * say, while its Worker is terminated — commits before the UPDATE below takes its snapshot, and
 * that child is revoked with the rest; an issuer that comes second reads its parent revoked and
 * refuses. The session itself is left as it is: the Grant / Profile / AgentPolicy callers below
 * revoke Handles so the next Turn is issued fresh ones under the same live session (an admin agent
 * session ending would end its Chats' Turns). A caller ending the session marks it `revoked`
 * instead, and governance 0042's trigger revokes its Handles.
 *
 * A re-issue that came first (`ensureEntryHandle`, say) may carry a gate scope read from the
 * Grants before the revoking change committed, and stays valid after this. That widens nothing:
 * a gate call is judged against the Grants as they are when it runs (R-37 / D-20), and llm-proxy
 * reads no gate scope. The serialisation here is about which Handles exist, not about the scope a
 * Handle was cut from.
 */
export async function revokeSession(client: PoolClient, sessionId: string): Promise<void> {
  await revokeSessions(client, [sessionId]);
}

/**
 * Ends a session when the one Handle it was opened for expires (review 2026-10-02 R-12, legacy
 * 1139): an external client's (`issue_handle`) and a service's (`issue_service_handle`, the
 * operator CLI). So the platform's external-runtime inventory (`list_external_runtimes`,
 * application/gates/store.ts) lists it while it can be used and drops it afterwards. Called in the
 * transaction that opened the session, by the opener: an entry agent's or an admin agent's session
 * outlives its Handles, and a Worker's ends with its run.
 */
export async function endSessionWithHandle(
  client: PoolClient,
  issued: Pick<IssuedHandle, 'workspaceId' | 'sessionId' | 'expiresAt'>,
): Promise<void> {
  await client.query('update sessions set expires_at = $3 where workspace_id = $1 and id = $2', [
    issued.workspaceId,
    issued.sessionId,
    issued.expiresAt,
  ]);
}

/**
 * Lock order step 2 (module comment): takes `sessionIds`' rows in one statement, ordered by id,
 * with the lock an UPDATE of them takes (`for no key update`), so two transactions revoking
 * overlapping sets wait on each other in one direction only. A caller that marks sessions
 * `revoked` takes them here first, then UPDATEs them; sessions in several workspaces may be taken
 * at once where the caller's transaction sees them all (a platform transaction, the admin client).
 */
export async function lockSessions(
  client: PoolClient,
  sessionIds: readonly string[],
): Promise<void> {
  if (sessionIds.length === 0) return;
  await client.query(
    'select 1 from sessions where id = any($1::uuid[]) order by id for no key update',
    [[...sessionIds]],
  );
}

/**
 * {@link revokeSession} for several sessions of the caller's workspace at once: their rows in one
 * statement, ordered by id ({@link lockSessions}), then every Handle issued under them.
 */
export async function revokeSessions(
  client: PoolClient,
  sessionIds: readonly string[],
): Promise<void> {
  if (sessionIds.length === 0) return;
  await lockSessions(client, sessionIds);
  await client.query(
    'update capability_handles set revoked_at = now() where session_id = any($1::uuid[]) and revoked_at is null',
    [[...sessionIds]],
  );
}

/**
 * Revokes every Handle issued under `principalId`'s own `kind='entry'` session(s) (authority-
 * tightening fix, review job 652a4abc lane2 P1: "revoking a `connect_gatekeeper` Grant leaves the
 * gate in the entry Handle up to ~21.6h" — item 4, "Grant changes become visible"). Called by
 * `grants.ts`'s `grantCapability`/`revokeCapabilityGrant` whenever the changed grant's
 * `capability` is `'gatekeeper'` (the same convention `agent-host-runtime.ts`'s `ensureEntryHandle`
 * already reads via `listActiveGrantResourceScopes` — S2.13), so a cached entry Handle minted
 * before the change is forced to reissue on this principal's very next Turn: `ensureEntryHandle`
 * now also re-reads the principal's current Grant coverage on every `startTurn` and reissues on a
 * difference (belt), but revoking here closes the window immediately — `verifyHandle`'s revocation
 * check fails a revoked `jti` the instant agent-host (or any other Handle verifier) next uses it,
 * rather than waiting for the next Turn to even start (suspenders).
 *
 * Queries `sessions` directly, the same established pattern `issueHandle` above already uses for
 * this table (governance/capability is not `sessions`' owning module, but every Handle-issuance
 * function here has always needed to read it to resolve `workspace_id`/`on_behalf_of` — see this
 * module's own doc comment). Idempotent: a principal with no entry session yet (never started a
 * Turn) or one whose Handles are already revoked is a silent no-op, matching `revokeSession`'s own
 * contract.
 */
export async function revokeEntrySessionHandles(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
): Promise<void> {
  const result = await client.query<{ id: string }>(
    `select id from sessions
     where workspace_id = $1 and principal_id = $2 and on_behalf_of = $2 and kind = 'entry'
       and status <> 'revoked'`,
    [workspaceId, principalId],
  );
  await revokeSessions(
    client,
    result.rows.map((row) => row.id),
  );
}

/**
 * S11 AA5a-1: `revokeEntrySessionHandles` plus the principal's own `admin_agent` session — every
 * Handle that carries the principal's gate Grants as `resources.gatekeeper` (`ensureEntryHandle`,
 * and since AA5a-1 `ensureAdminAgentHandle`, so a Worker the admin agent starts in its trial
 * workspace may ask for actions on them). `grants.ts` calls this whenever a `'gatekeeper'` Grant is
 * made or revoked, so neither agent keeps a gate set its person no longer has. It revokes Handles
 * only (`revokeSession`): the admin agent's session stays live and its next Turn is issued a
 * Handle under it with the current Grants. The admin agent's Handle never holds `request_action`
 * itself (its ceiling excludes execute-class capabilities).
 */
export async function revokeGateGrantScopedSessionHandles(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
): Promise<void> {
  const result = await client.query<{ id: string }>(
    `select id from sessions
     where workspace_id = $1 and principal_id = $2 and on_behalf_of = $2
       and kind in ('entry', 'admin_agent') and status <> 'revoked'`,
    [workspaceId, principalId],
  );
  await revokeSessions(
    client,
    result.rows.map((row) => row.id),
  );
}

/**
 * R-37 / D-20: `revokeEntrySessionHandles` for every principal of the workspace at once — a
 * workspace-wide change to what an entry Handle may carry (the AgentPolicy gate cap,
 * `set_agent_policy`) reaches every member's entry agent. Each entry agent mints a fresh Handle on
 * its next Turn (`ensureEntryHandle`); a revoked `jti` fails every Handle verifier immediately.
 * Idempotent, a no-op for a workspace with no entry session yet.
 *
 * C-011: `adminAgentsOf` names the principals whose admin agent is to be issued a new Handle too —
 * those a detached gate was granted to (`revokeGateGrantScopedSessionHandles`) — so both kinds are
 * taken in the one statement the lock order asks for.
 */
export async function revokeWorkspaceEntrySessionHandles(
  client: PoolClient,
  workspaceId: string,
  adminAgentsOf: readonly string[] = [],
): Promise<void> {
  const result = await client.query<{ id: string }>(
    `select id from sessions
     where workspace_id = $1 and principal_id = on_behalf_of and status <> 'revoked'
       and (kind = 'entry' or (kind = 'admin_agent' and principal_id = any($2::uuid[])))`,
    [workspaceId, [...adminAgentsOf]],
  );
  await revokeSessions(
    client,
    result.rows.map((row) => row.id),
  );
}

/**
 * R-05 (review 2026-10-02): every Handle issued under any session acting on `principalId`'s
 * behalf — the entry agent's `entry` session(s), `issue_handle`'s `mcp_session`s and every
 * running Worker's `worker_run` session (`application/task/handle-mint.ts` copies the human's
 * `on_behalf_of` onto it). `disable_principal` calls this: a disabled member keeps no LLM or
 * capability access through any of them, including a Worker mid-Task. `revokeSessions` writes
 * `capability_handles.revoked_at`, which llm-proxy picks up through its revocation sync. Live
 * sessions only, like every revoker here (a revoked session has no valid Handle, I-H1): after
 * `disable_principal`'s own UPDATE, governance 0043's trigger has revoked them, and this finds none.
 */
export async function revokeOnBehalfOfSessionHandles(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
): Promise<void> {
  const result = await client.query<{ id: string }>(
    `select id from sessions where workspace_id = $1 and on_behalf_of = $2 and status <> 'revoked'`,
    [workspaceId, principalId],
  );
  await revokeSessions(
    client,
    result.rows.map((row) => row.id),
  );
}
