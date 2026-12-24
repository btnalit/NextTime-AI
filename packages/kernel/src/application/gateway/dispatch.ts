import { createHash } from 'node:crypto';
import type { Capability, PrincipalKind } from '@nexttime/shared';
import {
  AUDIT_WITHHELD_VALUE,
  UnstorableTextError,
  boundedEcho,
  findUnstorableText,
  getCapability,
  operationTargetRefusalOf,
  storableValue,
} from '@nexttime/shared';
import { withPlatform } from '../../adapters/db/platform-context.js';
import type { PoolLike } from '../../adapters/db/pool.js';
import { withWorkspace } from '../../adapters/db/pool.js';
import { GatekeeperClientError, gateRefusalOf } from '../../adapters/gatekeeper-client/index.js';
import { ActionInDoubtError } from '../../governance/approval/index.js';
import {
  ADMIN_AGENT_SESSION_KIND,
  isAdminAgentCeilingCapability,
} from '../../governance/capability/index.js';
import { redactConnectionAddressesIn } from '../../governance/connections/index.js';
import { OperationDefinitionUnreadableError } from '../../governance/gatekeepers/index.js';
import {
  ObserveParamsCarryCredentialsError,
  quotedName,
  redactSuspectedSecrets,
  redactedForAudit,
  tailCountsOf,
} from '../../governance/redaction/index.js';
import type { ActingContextHandle } from '../../substrate/audit/index.js';
import {
  PERSON_ACTING_CONTEXT,
  runWithActingContext,
  writeAudit,
} from '../../substrate/audit/index.js';
import {
  type AdminAgentAuthorityFacts,
  type AdminAgentRefusalReason,
  AdminAgentRefused,
  adminAgentEnabled,
  adminAgentRefusalOf,
  readAdminAgentAuthorityFacts,
} from '../admin-agent/index.js';
import { AdminProposalTargetRejectedRepeatedlyError } from '../change-plan/admin-proposal-breaker.js';
import {
  EvaluationContentWithheldError,
  EvaluationProbeHoldError,
  type SealOptions,
  assertNoSealHold,
  recordEvaluationWithheld,
  recordProbeHoldRefusal,
  sealWithholds,
} from '../eval-seal/index.js';
import {
  GoalStepClosedError,
  TaskOutputRejectedError,
  recordRejectedOutput,
} from '../task/index.js';
import { auditedHandlerPayload, ownAuditParams } from './audit-copy.js';
import {
  CapabilityCallRefusedError,
  ForbiddenError,
  OperationDisabledError,
  assertActsForPerson,
  authorizeCapabilityCall,
} from './authorize.js';
import {
  actingContextForHandle,
  auditHandleCallRefusal,
  countPersonRefusal,
} from './call-refusals.js';
import type { CapabilityHandlerContext } from './capability-handler.js';
import {
  type EvaluationSession,
  evaluationAuditAction,
  evaluationSealAllowance,
  readEvaluationSession,
  runEvaluationSessionCall,
} from './evaluation-session.js';
import { CAPABILITY_HANDLERS } from './handlers.js';
import { InvalidCapabilityParamsError, checkIntentReason } from './invalid-params.js';
import { MAX_PARAMS_VALUES, exceedsValueBudget } from './params-budget.js';
import { UnknownOperationError } from './request-action-handler.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * application/gateway/dispatch: `POST /api/cap/<name>`'s business logic (design doc §9.3, I11;
 * docs/development-tasks.md S1.3, items 3-4). `interfaces/http` calls only `dispatchCapability` —
 * everything below (registry lookup, authorization, param validation, the transaction, the audit
 * write) is this module's job, keeping `interfaces/http` a thin HTTP adapter that never reaches
 * into substrate directly (depcruise `kernel-interfaces-must-not-reach-into-substrate-directly`).
 *
 * I11 mechanism: a capability with a wired handler (handlers.ts) runs inside exactly one
 * `withWorkspace()` transaction that also calls `writeAudit` before returning — if the audit
 * insert throws (e.g. a forced failure in a test, or a real constraint violation), `withWorkspace`
 * rolls back the *whole* transaction, so the handler's own writes (once S1.4+ wires a write
 * capability here) never persist either. A capability with no wired handler
 * (`CapabilityNotImplementedError`, HTTP 501) never opens a transaction at all — nothing was
 * "executed", so there is nothing to audit.
 *
 * **Two-phase handlers** (S2.4, `CapabilityHandlerResult.afterCommit` — capability-handler.ts):
 * a handler may return `afterCommit(pool)` alongside its phase-1 `result`. Phase 1 (this
 * function's existing behavior, unchanged) runs the handler inside the one transaction, writes
 * the audit row for the *phase-1* result, and commits — this is deliberately correct as-is: the
 * phase-1 result (e.g. `request_action`'s `{actionRequestId, status}`) is what actually happened
 * inside this transaction, and any phase-2 state transitions (approve-triggered execution, etc.)
 * write their own audit rows through the governed service functions that perform them, same as
 * every other multi-step governed flow in this codebase. Only once the transaction has committed
 * (so the row a phase-2 continuation needs to see — e.g. a human approving it from a different
 * connection — is actually visible outside this call) does `dispatchCapability` invoke
 * `afterCommit(deps.pool)` and use *its* resolved value as the capability's real `result`. A
 * handler with no `afterCommit` behaves exactly as before. `afterCommit` is intentionally generic
 * and tiny (one function, `pool` in, `unknown` out) — `request_action` (this task) is the first
 * user; S2.7's `invoke_worker` (a long, possibly-async wait with the same "must not hold the
 * request's own transaction open" constraint) is expected to need the identical shape. An error
 * thrown by `afterCommit` propagates and is mapped exactly like any other handler error — the
 * phase-1 work has already committed by then regardless (it is not, and cannot be, rolled back by
 * a phase-2 failure). Legacy 1089: so the audit says how such a call ended, a second row in a
 * transaction of its own (`auditAfterCommitFailure`) — the call's own row stays as it was.
 */

export class CapabilityNotFoundError extends Error {
  constructor(name: string) {
    super(`unknown capability ${quotedName(name)}`);
    this.name = 'CapabilityNotFoundError';
  }
}

export { InvalidCapabilityParamsError } from './invalid-params.js';

/** S11 GO12 (I-Q4): params carrying an Operation (`report_task_result`'s `proposedOperations[]`)
 *  whose `target` declaration is refused — the reason, where, and why, in the message, since the
 *  issues stay in the kernel; `undefined` for any other params problem. */
function targetRefusalReason(
  issues: Parameters<typeof operationTargetRefusalOf>[0],
): string | undefined {
  const refusal = operationTargetRefusalOf(issues);
  if (refusal === undefined) return undefined;
  const where = [...refusal.at, ...refusal.path].map(String).join('.');
  return `${where}: ${refusal.reason} (${boundedEcho(refusal.message, 300)})`;
}

/**
 * Legacy 320: params holding U+0000, which Postgres `text` / `jsonb` cannot store — or, legacy 837,
 * half of a surrogate pair, which `jsonb` cannot (`@nexttime/shared` `storable-text.ts`) — are
 * refused with `UnstorableTextError`, before the call's transaction opens, for every capability
 * whose handler does not settle it itself (`HANDLERS_SETTLING_UNSTORABLE_TEXT`): the field may be
 * a name, an id or a setting, and storing a stand-in would act on something other than what was
 * asked; the caller is told where and can send it again. Before this, the call reached its first
 * write (at the latest its own audit row) and failed as a bare 500 after doing nothing — or, for
 * half a pair in a field written only to a `text` column, stored it as U+FFFD. Re-exported here
 * for the interfaces' error mapping.
 */
export { UnstorableTextError } from '@nexttime/shared';

/**
 * Legacy 320: capabilities whose params are content already produced elsewhere — a Worker's final
 * report, the entry agent's Turn summary, a collector's observed data — so their handler stores
 * U+0000 as the visible `\u{0}` (`storableValue`) and records that it did, instead of the call
 * being refused: refusing would lose the work behind it (the Task's result, the Turn's end, a
 * collection run every cycle), and the sender cannot always produce the text any other way. Each
 * handler decides field by field (`worker-result-handler.ts` still refuses a proposed Operation
 * holding it anywhere but its description, as an import does). Every other capability is refused
 * by `UnstorableTextError`.
 */
export const HANDLERS_SETTLING_UNSTORABLE_TEXT: ReadonlySet<string> = new Set([
  'report_task_result',
  // Legacy 155: a run's tool calls, already made.
  'report_tool_calls',
  'report_turn',
  'submit_observations',
]);

export class CapabilityNotImplementedError extends Error {
  constructor(name: string) {
    super(`capability "${name}" is not implemented yet`);
    this.name = 'CapabilityNotImplementedError';
  }
}

/**
 * S11 AA1: the session a Handle's call came through, when it is an admin agent's — written into
 * every audit row of the call (I-A7, coordinator constraint a): the row's actor is the
 * administrator's own Principal, and this is what says the agent did it, not the person.
 */
interface ActingSession {
  readonly sessionKind: typeof ADMIN_AGENT_SESSION_KIND;
  readonly sessionId: string;
}

/** Why the dispatcher refused an admin agent's call: the authority check (I-A3), or a capability
 *  outside `ADMIN_AGENT_CEILING_CAPABILITIES` whatever the Handle's scope says (I-A1, I-A2 —
 *  approving, publishing, applying, rolling back and confirming are a person's, in the console). */
export type AdminAgentCallRefusal = AdminAgentRefusalReason | 'outside_ceiling';

/** Thrown by {@link dispatchCapability} for an admin agent's call it refuses (403). */
export class AdminAgentCallRefusedError extends ForbiddenError {
  readonly refusal: AdminAgentCallRefusal;
  constructor(name: string, refusal: AdminAgentCallRefusal) {
    super(
      refusal === 'outside_ceiling'
        ? `capability "${name}" is outside the admin agent's ceiling: a person does this in the console`
        : `the admin agent may not act: ${refusal}`,
    );
    this.name = 'AdminAgentCallRefusedError';
    this.refusal = refusal;
  }
}

/**
 * S11 AA2 (`Capability.adminAgentOnly`): thrown by {@link dispatchCapability} (403) for a Handle
 * call to what only an admin agent reads that does not come through an admin agent's session —
 * whatever its scope says (`issueHandle` gives no other session's Handle one, so such a Handle was
 * not issued by the kernel, or an internal caller built it). Audited as a refusal.
 */
export class AdminAgentOnlyError extends ForbiddenError {
  constructor(name: string) {
    super(`capability "${name}" is only an admin agent's`);
    this.name = 'AdminAgentOnlyError';
  }
}

/**
 * S11 AA1 (I-A3, I-A1/I-A2): an admin agent's call is checked here for every capability dispatched,
 * whoever built the caller — `authenticateHandle` refuses its Handle too, but internal callers
 * build Handle callers of their own. Its person must still be allowed one now, and the capability
 * must be in its ceiling: the Handle's scope is not trusted for that. Returns what it checked.
 */
async function assertAdminAgentCall(
  client: Parameters<typeof readAdminAgentAuthorityFacts>[0],
  workspaceId: string,
  principalId: string,
  name: string,
): Promise<AdminAgentAuthorityFacts & { readonly userId: string }> {
  const enabled = adminAgentEnabled();
  const facts = enabled
    ? await readAdminAgentAuthorityFacts(client, workspaceId, principalId)
    : undefined;
  const refusal = adminAgentRefusalOf(facts, enabled);
  if (refusal !== null) throw new AdminAgentCallRefusedError(name, refusal);
  // `adminAgentRefusalOf` refuses a Principal with no platform user (`no_platform_user`).
  if (facts === undefined || facts.userId === null) {
    throw new AdminAgentCallRefusedError(name, 'no_platform_user');
  }
  if (!isAdminAgentCeilingCapability(name)) {
    throw new AdminAgentCallRefusedError(name, 'outside_ceiling');
  }
  return { ...facts, userId: facts.userId };
}

/** `actingSession` as audit payload fields (none for any other session). */
function actingSessionFields(actingSession: ActingSession | undefined): Record<string, string> {
  return actingSession === undefined
    ? {}
    : { sessionKind: actingSession.sessionKind, sessionId: actingSession.sessionId };
}

/**
 * S3.7 (docs/wire-contract-conventions.md §5): thrown by `dispatchCapability` when
 * `KERNEL_VALIDATE_RESULTS=1` is set and a capability's actual result does not match its own
 * registered `resultSchema` — an internal bug (the handler drifted from the contract its own
 * registry entry declares), never a caller-input problem, so this is deliberately not shaped like
 * `InvalidCapabilityParamsError`; `interfaces/http`/`interfaces/ws` fall through to their generic
 * 500/INTERNAL_ERROR mapping for it, same as any other unmapped internal `Error`.
 */
export class CapabilityResultValidationError extends Error {
  readonly issues: unknown;
  constructor(name: string, issues: unknown) {
    super(
      `capability "${name}" returned a result that does not match its own resultSchema (KERNEL_VALIDATE_RESULTS=1) — this is an internal contract bug, not a caller error`,
    );
    this.name = 'CapabilityResultValidationError';
    this.issues = issues;
  }
}

/**
 * Env var gating `dispatchCapability`'s own result-shape self-check (docs/wire-contract-
 * conventions.md §5, S3.7 "为每个 capability 增加 resultSchema... 结果校验只在测试/CI 跑，不进生产").
 * Unset in production (default): zero runtime cost, zero behavior change — every capability
 * result is returned exactly as the handler produced it, same as before this flag existed. Set to
 * `'1'` in `vitest.base.ts` (kernel unit + integration tests) and in CI's `quality` job, so every
 * existing test exercises every dispatched capability's own contract for free. Read fresh on every
 * call (not cached at module load) so a test can toggle it per-case.
 */
const RESULT_VALIDATION_ENV_VAR = 'KERNEL_VALIDATE_RESULTS';

/** Exported for a narrow unit test (dispatch.test.ts) that does not want to depend on vitest.base
 *  .ts's own global env wiring to prove the flag itself works. */
export function isResultValidationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[RESULT_VALIDATION_ENV_VAR] === '1';
}

function validateResultAgainstSchema(capability: Capability, name: string, result: unknown): void {
  if (!isResultValidationEnabled()) return;
  if (!capability.resultSchema) return;
  const parsed = capability.resultSchema.safeParse(result);
  if (!parsed.success) {
    throw new CapabilityResultValidationError(name, parsed.error.issues);
  }
}

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `audit_records.resource_id` is a uuid column (migrations/core/0004_audit.sql). A handler that
 * returns a non-uuid `resourceId` (a quota key, an operation name, …) must not turn the whole
 * capability call into a 500 at the audit INSERT — the row is written with `resource_id = null`
 * and the raw reference preserved in the payload instead, so the call still succeeds and the
 * audit trail still says what was touched. Handlers should still return uuids where they have
 * them; this is the safety net, not the convention.
 */
export function auditResourceRef(resourceId: string | undefined): {
  readonly resourceId: string | undefined;
  readonly resourceRef: string | undefined;
} {
  if (resourceId === undefined || UUID_SHAPE.test(resourceId)) {
    return { resourceId, resourceRef: undefined };
  }
  return { resourceId: undefined, resourceRef: resourceId };
}

export interface DispatchDeps {
  readonly pool: PoolLike;
}

/** The acting (workspaceId, principalId) for RLS + audit attribution — I13: always the Handle's
 *  `on_behalf_of` for a handle caller, never a session/agent id of its own. */
function callerContext(caller: ResolvedCaller): { workspaceId: string; principalId: string } {
  if (caller.channel === 'human') {
    return { workspaceId: caller.principal.workspaceId, principalId: caller.principal.id };
  }
  if (caller.channel === 'handle') {
    return { workspaceId: caller.claims.ws, principalId: caller.claims.obo };
  }
  // Unreachable: dispatchCapability takes the platform branch before asking. Kept total so a
  // future caller kind is a compile error here rather than an undefined workspace downstream.
  throw new Error('callerContext: a platform caller has no workspace context');
}

function lookupCapabilityOrThrow(name: string): Capability {
  const capability = getCapability(name);
  if (!capability) throw new CapabilityNotFoundError(name);
  return capability;
}

/**
 * The copy of a call's params written into `audit_records.payload` below. The audit log is read by
 * every auditor and kept, so a credential in it is one more place to leak from.
 *
 * Every channel's params are redacted by #526's rule (governance/redaction/credential-review.ts,
 * `redactSuspectedSecrets` with the call-argument rule): every string or number under a field whose
 * name names a secret (`password`, `apiKey`, `pageToken` — `@nexttime/shared`'s
 * `namesASecretField`, the rule the console masks by), and every value that looks like a secret
 * wherever it is (a JWT, `Bearer …`, `PGPASSWORD=…` — the patterns that scrub a Turn's tool calls).
 * A Handle-channel call's params come from an agent, which can be talked into passing its own
 * Handle; a person's call can carry a password or a token pasted into a field; a platform call's
 * `create_user` carries one by design. So the audit copy hides exactly what the console would
 * hide, and what an approval counts. Only the audit copy is redacted — the handler gets the params
 * as sent — and the payload's `redactedValues` says how many values were replaced; of them,
 * `redactedTails` the values the tail check hid to the end of their line, and `redactedTailChars`
 * the characters those tails hid (only when above 0).
 *
 * S2.13 (design doc §11 "凭证不进内核进程"; `Capability.redactedParamKeys`'s own doc comment,
 * packages/shared/src/capabilities.ts): then every field named in `capability.redactedParamKeys`
 * is replaced whole by the placeholder, whatever it holds — `create_connection`'s `credentials`.
 */
function auditParams(
  capability: Capability,
  params: Record<string, unknown>,
): {
  readonly params: Record<string, unknown>;
  readonly withheldParams?: readonly string[];
  readonly redactedValues?: number;
  readonly redactedTails?: number;
  readonly redactedTailChars?: number;
  readonly unstorableEscaped?: number;
} {
  // Unbounded walks: the params already passed their schema, and the copy keeps their shape. What
  // a param holds that no audit may (C-005 AT4c-2: a worksheet's name, `ownAuditParams`) first;
  // then gate addresses (S11 AA3c-1, `redactConnectionAddressesIn`): the connection rule cuts
  // query parameters the value patterns do not know as credentials (`sig=`, `X-Amz-Signature=`).
  const addresses = redactConnectionAddressesIn(ownAuditParams(capability.name, params));
  const redacted = redactSuspectedSecrets(addresses.value, { secretFields: true });
  const replaced = redacted.count + addresses.count;
  let audited = redacted.value as Record<string, unknown>;
  if (capability.redactedParamKeys && capability.redactedParamKeys.length > 0) {
    audited = { ...audited };
    for (const key of capability.redactedParamKeys) {
      if (key in audited) audited[key] = '[redacted]';
    }
  }
  // S10 E3-1b: content the capability keeps out of the audit trail altogether (an evaluation
  // case's), replaced whole and named, so the record says what it does not hold.
  const withheld = (capability.auditWithheldParamKeys ?? []).filter((key) => key in audited);
  if (withheld.length > 0) {
    audited = { ...audited };
    for (const key of withheld) audited[key] = AUDIT_WITHHELD_VALUE;
  }
  // Legacy 320 / 837: only a capability in `HANDLERS_SETTLING_UNSTORABLE_TEXT` gets here with
  // U+0000 or half a surrogate pair in its params (every other one was refused); the audit copy
  // stores them as `\u{0}` / U+FFFD and says how many, so the row records the call instead of
  // failing it.
  const storable = storableValue(audited);
  audited = storable.value;
  return {
    params: audited,
    ...(withheld.length > 0 ? { withheldParams: withheld } : {}),
    ...(replaced > 0 ? { redactedValues: replaced } : {}),
    // Of those, the values the tail check hid to the end of their line (design §4.2).
    ...tailCountsOf(redacted),
    ...(storable.escaped > 0 ? { unstorableEscaped: storable.escaped } : {}),
  };
}

/**
 * UX acceptance of #538 ("审计只增不减"): a call a gate refused (`gateRefusalOf` — the gate said this
 * call as made will not run: a definition mismatch, params its schema refuses, no credential, …)
 * leaves an audit row too, so a refused call can be reconstructed from the audit log. The call's
 * own transaction rolled back with the refusal, so this row is written in one of its own: the
 * call's action, its redacted params as on a successful call, `outcome: 'refused'`, and `refusal`
 * with the gate's code and, for a call that named an Operation, that Operation and the definition
 * digests on both sides (`runningDigest` only when the gate reported a well-formed one). Never the
 * gate's message, which can carry target-system text. Not `Decision`: no person decided anything.
 * Failing to write it is logged and never replaces the refusal itself.
 */
async function auditGateRefusal(
  deps: DispatchDeps,
  call: {
    readonly workspaceId: string;
    readonly principalId: string;
    readonly channel: string;
    readonly capability: Capability;
    readonly name: string;
    readonly params: Record<string, unknown>;
    readonly err: unknown;
    readonly actingSession?: ActingSession;
  },
): Promise<void> {
  if (!(call.err instanceof GatekeeperClientError)) return;
  const refusal = gateRefusalOf(call.err);
  if (refusal === undefined) return;
  const gateCall = call.err.call;
  const gatekeeperId =
    typeof call.params.gatekeeperId === 'string' ? call.params.gatekeeperId : undefined;
  const resourceRef = auditResourceRef(gatekeeperId);
  try {
    await withWorkspace(
      deps.pool,
      { workspaceId: call.workspaceId, principalId: call.principalId },
      (client) =>
        writeAudit(client, {
          workspaceId: call.workspaceId,
          actorPrincipalId: call.principalId,
          action: call.name,
          resourceType: gatekeeperId !== undefined ? 'gatekeeper' : undefined,
          resourceId: resourceRef.resourceId,
          payload: {
            channel: call.channel,
            onBehalfOf: call.principalId,
            ...actingSessionFields(call.actingSession),
            ...auditParams(call.capability, call.params),
            ...(resourceRef.resourceRef !== undefined
              ? { resourceRef: resourceRef.resourceRef }
              : {}),
            outcome: 'refused',
            refusal: {
              code: refusal.code,
              status: refusal.status,
              // Legacy 700: the outbound-target rule, a closed name — never the endpoint.
              ...(refusal.details !== undefined ? { reason: refusal.details.reason } : {}),
              ...(gateCall !== undefined
                ? {
                    operation: gateCall.operation,
                    approvedDigest: gateCall.approvedDigest,
                    ...(gateCall.runningDigest !== undefined
                      ? { runningDigest: gateCall.runningDigest }
                      : {}),
                  }
                : {}),
            },
          },
        }),
    );
  } catch (auditErr) {
    const detail = auditErr instanceof Error ? auditErr.message : String(auditErr);
    // One log line whatever the values carry: a line break would let them forge entries.
    console.error(
      `[kernel] audit of a gate refusal failed (capability=${call.name}, code=${refusal.code}): ${detail}`.replace(
        /\n|\r/g,
        '',
      ),
    );
  }
}

/** The capabilities that call a gate's Operation (`observe_operation`, and `request_action` on
 *  either mode) — the calls `auditPlatformGateRefusal` records the platform's own refusals of. */
const GATE_CALL_CAPABILITIES: ReadonlySet<string> = new Set([
  'observe_operation',
  'request_action',
]);

/** What `auditPlatformGateRefusal` records of a refusal: the code and status the caller was
 *  answered with and the Operation (`refusal`), and whether the row may keep the call's params. */
interface PlatformGateRefusal {
  readonly refusal: Record<string, unknown>;
  readonly keepsParams: boolean;
}

function platformGateRefusalOf(err: unknown): PlatformGateRefusal | undefined {
  if (err instanceof OperationDisabledError) {
    return {
      refusal: {
        code: err.refusalCode,
        status: 403,
        operation: err.operationName,
        ...(err.cutoff !== undefined ? { cutoff: err.cutoff } : {}),
      },
      keepsParams: true,
    };
  }
  if (err instanceof OperationDefinitionUnreadableError) {
    return {
      refusal: { code: err.code, status: 409, operation: err.operationName },
      keepsParams: true,
    };
  }
  if (err instanceof ObserveParamsCarryCredentialsError) {
    // How many values were refused and where — the detector's paths: field names only, a name
    // that itself looks like a secret scrubbed (`credential-review.ts`'s `segment`), the same as
    // an observe row's `credentialReview`. Never a value, nor a piece of one.
    return {
      refusal: {
        code: err.code,
        status: 400,
        operation: err.operationName,
        suspectedSecretValues: err.details.suspectedSecretValues,
        suspectedSecretPaths: err.details.suspectedSecretPaths,
      },
      keepsParams: false,
    };
  }
  return undefined;
}

/**
 * Legacy 220 (coordinator 2026-11-18, option A): a call to a gate's Operation the platform refuses
 * itself, for the Operation's state, before anything is sent — the platform disabled the Operation
 * (`OperationDisabledError`, P-B1), its stored definition does not parse so there is no approved
 * definition to hold the gate to (`OperationDefinitionUnreadableError`), or an observe call's
 * params carry a literal credential (`ObserveParamsCarryCredentialsError`, legacy 175) — leaves the
 * same audit row a call the gate refuses does (`auditGateRefusal`), in a transaction of its own
 * since the call's rolled back with the refusal: the call's action, `outcome: 'refused'`, and
 * `refusal` with the code and status the caller was answered with and the Operation. An execute
 * call these stop at its run is already recorded alike (`action_request.fail`, `failureKind:
 * 'refused'`). Refusals of the caller (a role, the AgentPolicy, the member's AgentProfile, a Task's
 * observation scope) and names that are not there are not this kind, and are not recorded here.
 *
 * The credential refusal's row holds no value of the call's Operation params, nor any piece of
 * one: its `params` copy keeps only `gatekeeperId` and `operation`, and its `refusal` says how many
 * values were refused (`suspectedSecretValues`) and where (`suspectedSecretPaths`, within the
 * Operation params). Failing to write a row is logged and never replaces the refusal itself.
 */
async function auditPlatformGateRefusal(
  deps: DispatchDeps,
  call: {
    readonly workspaceId: string;
    readonly principalId: string;
    readonly channel: string;
    readonly capability: Capability;
    readonly name: string;
    readonly params: Record<string, unknown>;
    readonly err: unknown;
    /** An evaluation session's call is recorded under its own action, naming the capability, as
     *  `auditUnknownOperation`'s (its fixture calls raise none of these refusals today). */
    readonly auditAction?: string;
    readonly actingSession?: ActingSession;
  },
): Promise<void> {
  if (!GATE_CALL_CAPABILITIES.has(call.name)) return;
  const refused = platformGateRefusalOf(call.err);
  if (refused === undefined) return;
  const gatekeeperId =
    typeof call.params.gatekeeperId === 'string' ? call.params.gatekeeperId : undefined;
  const resourceRef = auditResourceRef(gatekeeperId);
  // The credential refusal keeps no Operation params: only the gate and the Operation named.
  const audited = auditParams(
    call.capability,
    refused.keepsParams
      ? call.params
      : {
          ...(gatekeeperId !== undefined ? { gatekeeperId } : {}),
          ...(call.params.operation !== undefined ? { operation: call.params.operation } : {}),
        },
  );
  try {
    await withWorkspace(
      deps.pool,
      { workspaceId: call.workspaceId, principalId: call.principalId },
      (client) =>
        writeAudit(client, {
          workspaceId: call.workspaceId,
          actorPrincipalId: call.principalId,
          action: call.auditAction ?? call.name,
          resourceType: gatekeeperId !== undefined ? 'gatekeeper' : undefined,
          resourceId: resourceRef.resourceId,
          payload: {
            ...(call.auditAction !== undefined && call.auditAction !== call.name
              ? { capability: call.name }
              : {}),
            channel: call.channel,
            onBehalfOf: call.principalId,
            ...actingSessionFields(call.actingSession),
            ...audited,
            ...(resourceRef.resourceRef !== undefined
              ? { resourceRef: resourceRef.resourceRef }
              : {}),
            outcome: 'refused',
            refusal: refused.refusal,
          },
        }),
    );
  } catch (auditErr) {
    const detail = auditErr instanceof Error ? auditErr.message : String(auditErr);
    // One log line whatever the values carry: a line break would let them forge entries.
    console.error(
      `[kernel] audit of a platform refusal of a gate call failed (capability=${call.name}, code=${String(refused.refusal.code)}): ${detail}`.replace(
        /\n|\r/g,
        '',
      ),
    );
  }
}

/**
 * S10 E3-1c: a call refused by the evaluation seal (`EvaluationContentWithheldError`) leaves the
 * seal's own audit row (`recordEvaluationWithheld`: where, for whom, which capability) — never the
 * call's params or result, either of which may be the very content. Once per refusal: one already
 * recorded where it was raised (a Worker start) is left as it is.
 */
async function auditEvaluationWithheld(
  deps: DispatchDeps,
  call: {
    readonly workspaceId: string;
    readonly principalId: string;
    readonly channel: string;
    readonly name: string;
    readonly err: unknown;
    readonly actingSession?: ActingSession;
  },
): Promise<void> {
  if (!(call.err instanceof EvaluationContentWithheldError) || call.err.recorded) return;
  call.err.recorded = true;
  await recordEvaluationWithheld(deps.pool, {
    workspaceId: call.workspaceId,
    principalId: call.principalId,
    channel: call.channel,
    ...(call.actingSession ? { actingSession: call.actingSession } : {}),
    where: call.err.where,
    capability: call.name,
    ...(call.err.where === 'capability_result' ? { rolledBack: call.err.rolledBack } : {}),
  });
}

/**
 * S10 E3-2c: a call refused because the Principal it would run for is paused by the evaluation
 * seal (`EvaluationProbeHoldError`: a Handle's call for that Principal, a person's message to their
 * paused entry agent, a person starting an evaluation while the evaluation Principal is paused)
 * leaves the pause's refusal row (`recordProbeHoldRefusal`) — which call, for whom, not its params.
 * Once per refusal, like the seal's own.
 */
async function auditProbeHold(
  deps: DispatchDeps,
  call: {
    readonly workspaceId: string;
    readonly principalId: string;
    readonly channel: string;
    readonly name: string;
    readonly err: unknown;
    readonly actingSession?: ActingSession;
  },
): Promise<void> {
  if (!(call.err instanceof EvaluationProbeHoldError) || call.err.recorded) return;
  call.err.recorded = true;
  await recordProbeHoldRefusal(deps.pool, {
    ...(call.actingSession ? { actingSession: call.actingSession } : {}),
    workspaceId: call.workspaceId,
    principalId: call.principalId,
    ...(call.err.heldPrincipalId !== call.principalId
      ? { heldPrincipalId: call.err.heldPrincipalId }
      : {}),
    channel: call.channel,
    path: 'capability_call',
    capability: call.name,
  });
}

/**
 * S10 E3-1c: the error a Handle's call failed with, checked like a result — its message and
 * details can carry what a gate or a Worker answered. Returns what to throw: the seal's refusal
 * (audited) when that text carries evaluation content, else `err` itself. A check that cannot run
 * fails closed, as a result's does: `err` is not handed on, a fixed error takes its place, and the
 * log line names the capability and why the check failed — never `err`'s text.
 */
/** What a Handle's call fails with when the error it failed with could not be checked. */
export const UNCHECKED_ERROR_MESSAGE =
  'the call failed, and its error could not be checked for content reserved for evaluation, so it was withheld';

async function sealedError(
  deps: DispatchDeps,
  call: {
    readonly workspaceId: string;
    readonly principalId: string;
    readonly channel: string;
    readonly name: string;
    readonly actingSession?: ActingSession;
  },
  err: unknown,
  options: SealOptions = {},
): Promise<unknown> {
  if (
    call.channel !== 'handle' ||
    !(err instanceof Error) ||
    err instanceof EvaluationContentWithheldError ||
    err instanceof EvaluationProbeHoldError
  ) {
    return err;
  }
  const text = { message: err.message, details: (err as { details?: unknown }).details };
  let carries: boolean;
  try {
    carries = await withWorkspace(
      deps.pool,
      { workspaceId: call.workspaceId, principalId: call.principalId },
      (client) => sealWithholds(client, call.workspaceId, text, options),
    );
  } catch (checkErr) {
    const why = checkErr instanceof Error ? checkErr.message : String(checkErr);
    console.error(
      `[kernel] evaluation seal: could not check the error of a failed ${call.name} call, so it was withheld: ${why}`.replace(
        /\n|\r/g,
        '',
      ),
    );
    return new Error(UNCHECKED_ERROR_MESSAGE);
  }
  if (!carries) return err;
  const withheld = new EvaluationContentWithheldError('capability_error');
  await auditEvaluationWithheld(deps, { ...call, err: withheld });
  return withheld;
}

/**
 * S11 GO3a (I-G9): a call refused because the goal step it would add work to is closed
 * (`GoalStepClosedError` — a `request_action`, or a nested `invoke_worker`, from a Worker whose step
 * was cancelled or has ended) leaves an audit row, written in its own transaction like
 * `auditGateRefusal`'s, since the call's own rolled back with the refusal: the call's action, its
 * redacted params, `outcome: 'refused'`, and `refusal` with the step and the status it was in.
 * Failing to write it is logged and never replaces the refusal itself.
 *
 * S11 GO3c (I-G4): a `request_action` refused because the step has an earlier request of the same
 * Operation whose outcome is unknown and not yet reconciled (`ActionInDoubtError`) leaves the same
 * row, its `refusal` naming that request (`code: 'action_in_doubt'`). Legacy 967 W3-3d: one refused
 * because the chain a Task continues has such a request is audited against that Task.
 */
async function auditGoalStepClosed(
  deps: DispatchDeps,
  call: {
    readonly workspaceId: string;
    readonly principalId: string;
    readonly channel: string;
    readonly capability: Capability;
    readonly name: string;
    readonly params: Record<string, unknown>;
    readonly err: unknown;
    readonly actingSession?: ActingSession;
  },
): Promise<void> {
  const err = call.err;
  if (!(err instanceof GoalStepClosedError) && !(err instanceof ActionInDoubtError)) return;
  const refusal =
    err instanceof GoalStepClosedError
      ? { code: 'goal_step_closed', status: 409, stepStatus: err.stepStatus }
      : {
          code: 'action_in_doubt',
          status: 409,
          inDoubtActionRequestId: err.inDoubtActionRequestId,
        };
  const resource =
    err instanceof GoalStepClosedError
      ? { type: 'step_run', id: err.stepRunId }
      : err.scope.kind === 'step'
        ? { type: 'step_run', id: err.scope.stepRunId }
        : { type: 'task', id: err.scope.taskId };
  try {
    await withWorkspace(
      deps.pool,
      { workspaceId: call.workspaceId, principalId: call.principalId },
      (client) =>
        writeAudit(client, {
          workspaceId: call.workspaceId,
          actorPrincipalId: call.principalId,
          action: call.name,
          resourceType: resource.type,
          resourceId: resource.id,
          payload: {
            channel: call.channel,
            onBehalfOf: call.principalId,
            ...actingSessionFields(call.actingSession),
            ...auditParams(call.capability, call.params),
            outcome: 'refused',
            refusal,
          },
        }),
    );
  } catch (auditErr) {
    const detail = auditErr instanceof Error ? auditErr.message : String(auditErr);
    console.error(
      `[kernel] audit of a closed-goal-step refusal failed (capability=${call.name}): ${detail}`.replace(
        /\n|\r/g,
        '',
      ),
    );
  }
}

/**
 * S11 AA5a-2 (F6; coordinator 2026-11-02: "熔断触发时写一行审计"): a `propose_admin_proposal` the
 * breaker refused — a target that has rejected too many of the administrator's proposals lately
 * (`AdminProposalTargetRejectedRepeatedlyError`) — leaves an audit row in the trial workspace,
 * written in its own transaction like `auditGateRefusal`'s, since the call's own rolled back with
 * the refusal: the call's action, its redacted params, `outcome: 'refused'`, and `refusal` with the
 * rule, the target, when it opens again and the rejected segments it counted (proposal and segment
 * ids and when each was rejected — never what the owners wrote; a platform administrator reads that
 * on the platform's admin proposals page). Failing to write it is logged and never replaces the
 * refusal itself.
 */
async function auditTargetRejectedRepeatedly(
  deps: DispatchDeps,
  call: {
    readonly workspaceId: string;
    readonly principalId: string;
    readonly channel: string;
    readonly capability: Capability;
    readonly name: string;
    readonly params: Record<string, unknown>;
    readonly err: unknown;
    readonly actingSession?: ActingSession;
  },
): Promise<void> {
  const err = call.err;
  if (!(err instanceof AdminProposalTargetRejectedRepeatedlyError)) return;
  try {
    await withWorkspace(
      deps.pool,
      { workspaceId: call.workspaceId, principalId: call.principalId },
      (client) =>
        writeAudit(client, {
          workspaceId: call.workspaceId,
          actorPrincipalId: call.principalId,
          action: call.name,
          payload: {
            channel: call.channel,
            onBehalfOf: call.principalId,
            ...actingSessionFields(call.actingSession),
            ...auditParams(call.capability, call.params),
            outcome: 'refused',
            refusal: {
              code: err.code,
              status: 429,
              segment: err.details.segment,
              targetWorkspaceId: err.tripped.targetWorkspaceId,
              rejectionLimit: err.details.rejectionLimit,
              windowDays: err.details.windowDays,
              reopensAt: err.details.reopensAt,
              rejections: err.tripped.rejections.map((rejection) => ({
                proposalId: rejection.proposalId,
                segmentId: rejection.segmentId,
                rejectedAt: rejection.decidedAt.toISOString(),
              })),
            },
          },
        }),
    );
  } catch (auditErr) {
    const detail = auditErr instanceof Error ? auditErr.message : String(auditErr);
    console.error(
      `[kernel] audit of a repeated-rejection refusal failed (capability=${call.name}): ${detail}`.replace(
        /\n|\r/g,
        '',
      ),
    );
  }
}

/**
 * Legacy 232: a `request_action` refused for naming nothing the gate runs (`UnknownOperationError`)
 * leaves an audit row, as such a call did when it still became an ActionRequest ("审计只增不减"),
 * written in its own transaction like `auditGateRefusal`'s. The requested name is caller-chosen
 * text, so the row holds its length and sha256 instead of the name — enough to match a name you
 * already have, nothing an auditor's view echoes back. Failing to write it is logged and never
 * replaces the refusal itself.
 */
async function auditUnknownOperation(
  deps: DispatchDeps,
  call: {
    readonly workspaceId: string;
    readonly principalId: string;
    readonly channel: string;
    readonly capability: Capability;
    readonly name: string;
    readonly params: Record<string, unknown>;
    readonly err: unknown;
    /** S10 E3-2a: an evaluation session's call is recorded under its own action (`evaluation
     *  .fixture_call`), naming the capability — never as a call a gate refused. */
    readonly auditAction?: string;
    readonly actingSession?: ActingSession;
  },
): Promise<void> {
  const err = call.err;
  if (!(err instanceof UnknownOperationError)) return;
  const { operation, ...rest } = call.params;
  const requested = typeof operation === 'string' ? operation : '';
  const resourceRef = auditResourceRef(err.details.gatekeeperId);
  try {
    await withWorkspace(
      deps.pool,
      { workspaceId: call.workspaceId, principalId: call.principalId },
      (client) =>
        writeAudit(client, {
          workspaceId: call.workspaceId,
          actorPrincipalId: call.principalId,
          action: call.auditAction ?? call.name,
          resourceType: 'gatekeeper',
          resourceId: resourceRef.resourceId,
          payload: {
            ...(call.auditAction !== undefined && call.auditAction !== call.name
              ? { capability: call.name }
              : {}),
            channel: call.channel,
            onBehalfOf: call.principalId,
            ...actingSessionFields(call.actingSession),
            ...auditParams(call.capability, rest),
            ...(resourceRef.resourceRef !== undefined
              ? { resourceRef: resourceRef.resourceRef }
              : {}),
            requestedOperation: {
              length: requested.length,
              sha256: createHash('sha256').update(requested, 'utf8').digest('hex'),
            },
            outcome: 'refused',
            refusal: {
              code: err.code,
              status: 404,
              operationStatus: err.details.operationStatus,
            },
          },
        }),
    );
  } catch (auditErr) {
    const detail = auditErr instanceof Error ? auditErr.message : String(auditErr);
    console.error(
      `[kernel] audit of an unknown-operation refusal failed (capability=${call.name}): ${detail}`.replace(
        /\n|\r/g,
        '',
      ),
    );
  }
}

/**
 * S11 GO5d-1 (plan §4.5, §4.7): a `report_task_result` refused because its `output` breaks the goal
 * step's output contract (`TaskOutputRejectedError`) is recorded on the Task — the output as it
 * would have been stored and where it did not match (`recordRejectedOutput`; only while the Task
 * has not ended) — with an audit row, in a transaction of their own like `auditGateRefusal`'s,
 * since the call's own rolled back with the refusal. The step's next attempt, if one is needed, is
 * told what to fix from it. The row's `refusal` holds the count and the places, never a value.
 * Failing to write either is logged and never replaces the refusal itself.
 */
async function recordRefusedOutput(
  deps: DispatchDeps,
  call: {
    readonly workspaceId: string;
    readonly principalId: string;
    readonly channel: string;
    readonly capability: Capability;
    readonly name: string;
    readonly params: Record<string, unknown>;
    readonly err: unknown;
    readonly actingSession?: ActingSession;
  },
): Promise<void> {
  const err = call.err;
  if (!(err instanceof TaskOutputRejectedError)) return;
  try {
    await withWorkspace(
      deps.pool,
      { workspaceId: call.workspaceId, principalId: call.principalId },
      async (client) => {
        const recorded = await recordRejectedOutput(client, call.workspaceId, err);
        await writeAudit(client, {
          workspaceId: call.workspaceId,
          actorPrincipalId: call.principalId,
          action: call.name,
          resourceType: 'task',
          resourceId: err.taskId,
          payload: {
            channel: call.channel,
            onBehalfOf: call.principalId,
            ...actingSessionFields(call.actingSession),
            ...auditParams(call.capability, call.params),
            outcome: 'refused',
            refusal: {
              code: 'output_contract',
              status: 400,
              problemCount: err.problemCount,
              // The places are the output's keys — the Worker's text, under the audit rule.
              ...redactedForAudit({ places: err.problems.map((problem) => problem.path) }),
              recorded,
            },
          },
        });
      },
    );
  } catch (recordErr) {
    const detail = recordErr instanceof Error ? recordErr.message : String(recordErr);
    console.error(
      `[kernel] record of a refused output failed (capability=${call.name}): ${detail}`.replace(
        /\n|\r/g,
        '',
      ),
    );
  }
}

/**
 * S11 AA1: an admin agent's call the dispatcher refused (`AdminAgentCallRefusedError`) leaves an
 * audit row, in its own transaction like `auditGateRefusal`'s — its own rolled back with the
 * refusal: the capability, its redacted params, the acting session, `outcome: 'refused'` and the
 * refusal (`outside_ceiling`, or why its person may not run one now). A call outside the ceiling
 * means a Handle that should not exist, so the row is how it is found. Failing to write it is
 * logged and never replaces the refusal itself. S11 AA2: so does a call to what only an admin agent
 * reads from any other session (`AdminAgentOnlyError`, refusal code `admin_agent_only`) — a probe
 * for the platform's state.
 */
async function auditAdminAgentRefusal(
  deps: DispatchDeps,
  call: {
    readonly workspaceId: string;
    readonly principalId: string;
    readonly channel: string;
    readonly capability: Capability;
    readonly name: string;
    readonly params: Record<string, unknown>;
    readonly err: unknown;
    readonly actingSession?: ActingSession;
  },
): Promise<void> {
  const err = call.err;
  if (!(err instanceof AdminAgentCallRefusedError) && !(err instanceof AdminAgentOnlyError)) return;
  const refusal =
    err instanceof AdminAgentCallRefusedError
      ? { code: 'admin_agent_refused', status: 403, reason: err.refusal }
      : { code: 'admin_agent_only', status: 403 };
  try {
    await withWorkspace(
      deps.pool,
      { workspaceId: call.workspaceId, principalId: call.principalId },
      (client) =>
        writeAudit(client, {
          workspaceId: call.workspaceId,
          actorPrincipalId: call.principalId,
          action: call.name,
          payload: {
            channel: call.channel,
            onBehalfOf: call.principalId,
            ...actingSessionFields(call.actingSession),
            ...auditParams(call.capability, call.params),
            outcome: 'refused',
            refusal,
          },
        }),
    );
  } catch (auditErr) {
    const detail = auditErr instanceof Error ? auditErr.message : String(auditErr);
    console.error(
      `[kernel] audit of an admin agent refusal failed (capability=${call.name}): ${detail}`.replace(
        /\n|\r/g,
        '',
      ),
    );
  }
}

/** What the caller of a capability is told when its call fails: the code and status the wire
 *  carries (`mapCapabilityError`, interfaces/http — a layer this one cannot import). */
export type AfterCommitErrorOf = (
  err: unknown,
  capability: string,
) => { readonly code: string; readonly status: number };

let afterCommitErrorOf: AfterCommitErrorOf | undefined;

/** Legacy 1089: set once by the composition root (index.ts); `undefined` clears it (tests). Unset,
 *  a call that fails after it committed is still recorded, as `internal_error`. */
export function setAfterCommitErrorOf(errorOf: AfterCommitErrorOf | undefined): void {
  afterCommitErrorOf = errorOf;
}

const UNMAPPED_AFTER_COMMIT = { code: 'internal_error', status: 500 } as const;

/** What the second row adds to the call's own fields (`auditAfterCommitFailure`). */
interface AfterCommitOutcome {
  readonly afterCommit: true;
  readonly outcome: 'failed';
  readonly failure: { readonly code: string; readonly status: number };
}

/**
 * Legacy 1089: a call whose continuation after its commit (`afterCommit`) refused or failed has
 * stood — its own row says what it was asked and is kept — but that row cannot say how it ended:
 * `refresh_operation_governance` refusing `manifest_changed` read the same as one with nothing to
 * refresh. So a second row, in a transaction of its own like the refusals' above, written by
 * `write`: the same action, resource and audit copy of the params as the call's own row, and
 * {@link AfterCommitOutcome}: `outcome: 'failed'` with `failure: {code, status}`, what the caller
 * was told — a 409 as much as a 500. Never `refused`: a refused row is a call that took no effect
 * (the console says so, `auditRefusal`; operation stats leave it out), and this call's commit
 * stands. `afterCommit: true` tells the row from the call's own, and a reader that counts calls
 * leaves it out (`platform_state_audit`). By code and status only: never the error's message or
 * details, which can quote what the call read (a gate's answer, a database's).
 *
 * An admin agent's refusal is left to `auditAdminAgentRefusal`, which writes this row's kind
 * already. A handler's own row for its failure (`create_connection`'s `connection.not_created`,
 * #1769) is the domain's record of it, beside this one — the "two rows, not duplicates" split
 * `refresh_operation_governance` documents. Failing to write it is logged by the error's name only
 * and never replaces the error the caller gets.
 */
async function auditAfterCommitFailure(
  name: string,
  err: unknown,
  write: (outcome: AfterCommitOutcome) => Promise<unknown>,
): Promise<void> {
  if (err instanceof AdminAgentCallRefusedError || err instanceof AdminAgentOnlyError) return;
  try {
    const { code, status } = afterCommitErrorOf?.(err, name) ?? UNMAPPED_AFTER_COMMIT;
    await write({ afterCommit: true, outcome: 'failed', failure: { code, status } });
  } catch (auditErr) {
    const why = auditErr instanceof Error ? auditErr.name : typeof auditErr;
    console.error(
      `[kernel] audit of a call that failed after it committed failed (capability=${name}): ${why}`.replace(
        /\n|\r/g,
        '',
      ),
    );
  }
}

/**
 * Dispatches one capability call. Throws `CapabilityNotFoundError` (404), `ForbiddenError` (403,
 * authorize.ts), `InvalidCapabilityParamsError` (400), `UnstorableTextError` (400, legacy 320),
 * `CapabilityNotImplementedError` (501), or —
 * only when `KERNEL_VALIDATE_RESULTS=1` — `CapabilityResultValidationError`; resolves with the
 * handler's `result` on success.
 */
export async function dispatchCapability(
  deps: DispatchDeps,
  caller: ResolvedCaller,
  name: string,
  rawParams: unknown,
): Promise<unknown> {
  // Batch D3 (migration core 0054): every audit row this call writes, in whichever transaction,
  // records what it acts through — a person's own session from the start; a Handle's once its
  // session's kind is read (below, and in `auditHandleCallRefusal`). Closed when the call settles.
  return runWithActingContext(
    caller.channel === 'handle' ? undefined : PERSON_ACTING_CONTEXT,
    (acting) => dispatchInActingContext(deps, caller, name, rawParams, acting),
  );
}

/**
 * Batch D3: a refused authorization (authorize.ts) — a Handle's audited in its own transaction
 * (call-refusals.ts, within the hourly limit), a person's only counted — then thrown on as it was.
 */
async function recordCallRefusal(
  deps: DispatchDeps,
  caller: ResolvedCaller,
  err: CapabilityCallRefusedError,
  rawParams: unknown,
  acting: ActingContextHandle,
  sessionKind?: string,
): Promise<void> {
  if (caller.channel !== 'handle') {
    countPersonRefusal(caller.channel, err.capabilityName, err.reason);
    return;
  }
  await auditHandleCallRefusal(deps, {
    workspaceId: caller.claims.ws,
    principalId: caller.claims.obo,
    sessionId: caller.claims.sid,
    capability: err.capabilityName,
    reason: err.reason,
    ...(err.resource !== undefined ? { resource: err.resource } : {}),
    rawParams,
    acting,
    ...(sessionKind !== undefined ? { sessionKind } : {}),
  });
}

async function dispatchInActingContext(
  deps: DispatchDeps,
  caller: ResolvedCaller,
  name: string,
  rawParams: unknown,
  acting: ActingContextHandle,
): Promise<unknown> {
  const capability = lookupCapabilityOrThrow(name);

  try {
    authorizeCapabilityCall(caller, capability);
  } catch (err) {
    if (err instanceof CapabilityCallRefusedError) {
      await recordCallRefusal(deps, caller, err, rawParams, acting);
    }
    throw err;
  }

  // Before Zod: an oversized collection would cost one issue per element (params-budget.ts).
  if (exceedsValueBudget(rawParams)) {
    const reason = `params hold more than ${MAX_PARAMS_VALUES} values (array elements and object members)`;
    throw new InvalidCapabilityParamsError(
      name,
      [{ code: 'too_big', path: [], maximum: MAX_PARAMS_VALUES, message: reason }],
      reason,
    );
  }
  const parsed = capability.paramsSchema.safeParse(rawParams ?? {});
  if (!parsed.success) {
    throw new InvalidCapabilityParamsError(
      name,
      parsed.error.issues,
      targetRefusalReason(parsed.error.issues) ?? checkIntentReason(parsed.error.issues),
    );
  }
  if (!HANDLERS_SETTLING_UNSTORABLE_TEXT.has(name)) {
    const unstorable = findUnstorableText(parsed.data);
    if (unstorable) throw new UnstorableTextError(`capability "${name}"`, unstorable);
  }

  const handler = CAPABILITY_HANDLERS.get(name);
  // `typeof … === 'function'` rather than a truthiness check: the registry lookup above already
  // proved `name` is a known capability, and this makes the dynamic call's target explicit
  // (CodeQL js/unvalidated-dynamic-method-call) — a Map entry is never a prototype property.
  if (typeof handler !== 'function') throw new CapabilityNotImplementedError(name);

  // P-A1 (docs/platform-admin-design.md §7): a platform-scope capability runs in a platform
  // transaction — `app.platform = on`, still `nexttime_app` — with no workspace and no Principal,
  // and its audit row is the platform shape (`workspace_id is null`, `actor_user_id`).
  // authorizeCapabilityCall above already guaranteed `caller.channel === 'platform'` here.
  if (capability.scope === 'platform') {
    if (caller.channel !== 'platform') {
      throw new ForbiddenError(`capability "${name}" requires a platform administrator`);
    }
    const platformUser = { id: caller.user.id, login: caller.user.login };
    const platformResult = await withPlatform(
      deps.pool,
      { userId: platformUser.id },
      async (client) => {
        const result = await handler(client, '', parsed.data, {
          channel: 'human',
          principalId: '',
          platformUser,
        });
        const resourceRef = auditResourceRef(result.resourceId);
        await writeAudit(client, {
          workspaceId: null,
          actorPrincipalId: null,
          actorUserId: platformUser.id,
          action: name,
          resourceType: result.resourceType,
          resourceId: resourceRef.resourceId,
          payload: {
            // S11 AA3c-1: first, as on the workspace path, so the fixed fields below always win;
            // through the same audit copy (audit-copy.ts).
            ...auditedHandlerPayload(result.auditPayload),
            channel: 'platform',
            actorLogin: platformUser.login,
            ...auditParams(
              capability,
              result.auditedParams ?? (parsed.data as Record<string, unknown>),
            ),
            ...(resourceRef.resourceRef !== undefined
              ? { resourceRef: resourceRef.resourceRef }
              : {}),
          },
        });
        return result;
      },
    );
    const platformFinal = platformResult.afterCommit
      ? await platformResult.afterCommit(deps.pool).catch(async (err: unknown) => {
          // Legacy 1089: as on the workspace path below, in the platform shape of the call's row.
          await auditAfterCommitFailure(name, err, (outcome) => {
            const resourceRef = auditResourceRef(platformResult.resourceId);
            return withPlatform(deps.pool, { userId: platformUser.id }, (client) =>
              writeAudit(client, {
                workspaceId: null,
                actorPrincipalId: null,
                actorUserId: platformUser.id,
                action: name,
                resourceType: platformResult.resourceType,
                resourceId: resourceRef.resourceId,
                payload: {
                  channel: 'platform',
                  actorLogin: platformUser.login,
                  ...auditParams(
                    capability,
                    platformResult.auditedParams ?? (parsed.data as Record<string, unknown>),
                  ),
                  ...(resourceRef.resourceRef !== undefined
                    ? { resourceRef: resourceRef.resourceRef }
                    : {}),
                  ...outcome,
                },
              }),
            );
          });
          throw err;
        })
      : platformResult.result;
    validateResultAgainstSchema(capability, name, platformFinal);
    return platformFinal;
  }

  if (caller.channel === 'platform') {
    // authorizeCapabilityCall already refused this pairing; the check narrows `caller` for the
    // workspace path below.
    throw new ForbiddenError(`capability "${name}" is workspace-scoped`);
  }
  const { workspaceId, principalId } = callerContext(caller);
  const onBehalfOf = principalId;
  // S10 E3-2a: set once the call is known to come from an evaluation Task's Worker (below).
  let evaluation: EvaluationSession | null = null;
  let sealOptions: SealOptions = {};
  // S11 AA1: set once the call is known to come through an admin agent's session (below).
  let actingSession = undefined as ActingSession | undefined;
  // S11 AA2: with it, once its authority is checked, the platform user it acts for.
  let adminAgent = undefined as { sessionId: string; userId: string } | undefined;
  // Batch D3: the kind of the session a Handle was issued under, once read (below).
  let handleSessionKind = undefined as string | undefined;

  const handlerResult = await withWorkspace(
    deps.pool,
    { workspaceId, principalId },
    async (client) => {
      // P-A2 (`set_workspace_status`): a disabled workspace is closed on every channel *per call*,
      // not only at authentication — a WebSocket authenticated before the disable would otherwise
      // keep dispatching (and `send_chat_message` would re-mint an entry session the disable just
      // revoked). One primary-key read; `workspaces` is readable by the application role (0001).
      const workspaceRow = await client.query<{ status: string }>(
        'select status from workspaces where id = $1',
        [workspaceId],
      );
      if (workspaceRow.rows[0]?.status !== 'active') {
        throw new ForbiddenError('workspace_disabled: this workspace is disabled');
      }
      // S11 AA1 (I-A1–I-A3): an admin agent's call — its Principal is the administrator's own, so
      // the session kind is what tells it apart. Checked before anything else the call does, and
      // recorded on every audit row it leaves.
      if (caller.channel === 'handle' && caller.claims.sid) {
        const session = await client.query<{ kind: string }>(
          'select kind from sessions where workspace_id = $1 and id = $2',
          [workspaceId, caller.claims.sid],
        );
        handleSessionKind = session.rows[0]?.kind;
        // Batch D3: what every row of this call acts through, from the Handle's session.
        acting.set(actingContextForHandle(handleSessionKind, caller.claims.sid));
        if (handleSessionKind === ADMIN_AGENT_SESSION_KIND) {
          actingSession = { sessionKind: ADMIN_AGENT_SESSION_KIND, sessionId: caller.claims.sid };
          const facts = await assertAdminAgentCall(client, workspaceId, principalId, name);
          adminAgent = { sessionId: caller.claims.sid, userId: facts.userId };
        }
      }
      // S11 AA2: what only an admin agent reads, through any other session — refused here whatever
      // the Handle's scope (authorizeCapabilityCall already refused every caller but a Handle).
      if (capability.adminAgentOnly && adminAgent === undefined) {
        throw new AdminAgentOnlyError(name);
      }
      // S10 E3-2c (legacy 514): no agent acting for a Principal the evaluation seal has paused
      // gets anything done — every Handle call for it is refused before it runs, the same way
      // whichever call it is (application/eval-seal hold.ts).
      if (caller.channel === 'handle') {
        await assertNoSealHold(client, workspaceId, principalId);
      }
      // S11 GO5c: a capability made only for a person, on a Handle — whoever the Handle acts for
      // must be one (a service Handle's `obo` is the service Principal itself). The human channel
      // checked the caller's own kind in `authorizeCapabilityCall`.
      if (capability.actsForPerson && caller.channel === 'handle') {
        const obo = await client.query<{ kind: PrincipalKind }>(
          'select kind from principals where workspace_id = $1 and id = $2',
          [workspaceId, principalId],
        );
        assertActsForPerson(capability, obo.rows[0]?.kind);
      }
      // S10 E3-2a (application/eval-session): an evaluation Task's Worker is closed in — its call
      // runs through the second layer (`evaluation-session.ts`) instead of the capability's own
      // handler, and what it gets back may carry its own Task's input and its case's fixture
      // answers (`evaluationSealAllowance`) and nothing else of an evaluation's.
      if (caller.channel === 'handle' && caller.claims.sid) {
        evaluation = await readEvaluationSession(client, workspaceId, caller.claims.sid);
        if (evaluation) sealOptions = { allow: evaluationSealAllowance(evaluation) };
      }
      const handlerCtx: CapabilityHandlerContext = {
        channel: caller.channel,
        principalId,
        scope: caller.channel === 'handle' ? caller.claims.scope : undefined,
        // S2.7 addition (purely additive, alongside `scope` above): `invoke_worker`'s child-Handle
        // minting needs the caller's full Handle claims (jti/sid/exp, not just scope) to attenuate
        // from and to look up its own WorkerRun (I18 depth) — this is the only place that has
        // verified claims in hand.
        ...(caller.channel === 'handle' ? { claims: caller.claims } : {}),
        // S3.11 addition (purely additive, alongside `scope`/`claims` above): the already-resolved
        // human Principal row (resolve-caller.ts), so a handler needing "who am I / what's my
        // role" (get_workspace's own `caller` field) never re-queries `principals` a second time.
        ...(caller.channel === 'human'
          ? {
              principal: {
                id: caller.principal.id,
                kind: caller.principal.kind,
                role: caller.principal.role,
                displayName: caller.principal.displayName,
              },
              webSessionId: caller.session.id,
            }
          : {}),
        // S8 W1-C addition, purely additive alongside `principal` above: only set when this
        // human-channel call authenticated via the S4.1 console-session cookie *and* that login
        // is a platform administrator (`capability-handler.ts`'s own `consoleUser` doc comment —
        // resolve_refs's `workspace` kind is the first reader).
        ...(caller.channel === 'human' && caller.user
          ? { consoleUser: { platformRole: caller.user.platformRole } }
          : {}),
        // S11 AA2: an admin agent's session and its administrator, checked above.
        ...(adminAgent ? { adminAgent } : {}),
        // Legacy 759: the Handle's session kind, read above, so a handler need not read it again.
        ...(caller.channel === 'handle' && caller.claims.sid
          ? { handleSessionKind: handleSessionKind ?? null }
          : {}),
        // Legacy 712: what this human-channel call was authenticated with — the cookie's console
        // session, or (no console login behind it) the API key it presented, by its hash. A Handle
        // issued for this call is refused under the authority locks once it is revoked or, for a
        // key, replaced. A human caller with neither carries none, and the three capabilities that
        // issue on it refuse to run (`requirePresentedCredential`).
        ...(caller.channel === 'human' && caller.user
          ? {
              presentedCredential: {
                kind: 'console_session' as const,
                userId: caller.user.id,
                consoleSessionId: caller.user.consoleSessionId,
              },
            }
          : caller.channel === 'human' && caller.apiKeyHash !== undefined
            ? {
                presentedCredential: {
                  kind: 'api_key' as const,
                  principalId: caller.principal.id,
                  apiKeyHash: caller.apiKeyHash,
                },
              }
            : {}),
      };
      // An evaluation session's call is answered by application/eval-session, except `get_task`
      // of its own Task, which the capability's own handler answers like any other call.
      const answered = evaluation
        ? await runEvaluationSessionCall(
            client,
            workspaceId,
            evaluation,
            name,
            parsed.data,
            handlerCtx,
          )
        : null;
      // Checked again where it is called (CodeQL js/unvalidated-dynamic-method-call): the check
      // after the lookup is in the enclosing function, not this callback.
      if (typeof handler !== 'function') throw new CapabilityNotImplementedError(name);
      const result = answered ?? (await handler(client, workspaceId, parsed.data, handlerCtx));
      // S10 E3-1c (I-E4): nothing a Handle gets back carries evaluation content — a suite's
      // canary or a verbatim run of a holdout case. Checked inside the call's own transaction, so
      // what a refused call wrote is rolled back as well as its result withheld (a result produced
      // after commit is checked below).
      if (
        caller.channel === 'handle' &&
        (await sealWithholds(client, workspaceId, result.result, sealOptions))
      ) {
        throw new EvaluationContentWithheldError('capability_result');
      }
      const resourceRef = auditResourceRef(result.resourceId);
      await writeAudit(client, {
        workspaceId,
        actorPrincipalId: principalId,
        action: evaluation ? evaluationAuditAction(name) : name,
        resourceType: result.resourceType,
        resourceId: resourceRef.resourceId,
        payload: {
          // First, so the fixed fields below always win over a handler's additions; through the
          // audit copy (audit-copy.ts, S11 AA3c-1).
          ...auditedHandlerPayload(result.auditPayload),
          channel: caller.channel,
          onBehalfOf,
          ...actingSessionFields(actingSession),
          ...auditParams(
            capability,
            result.auditedParams ?? (parsed.data as Record<string, unknown>),
          ),
          ...(resourceRef.resourceRef !== undefined
            ? { resourceRef: resourceRef.resourceRef }
            : {}),
        },
      });
      return result;
    },
  ).catch(async (thrown: unknown) => {
    // S11 AA5a-1: a handler that checks an admin agent's authority again itself
    // (`application/admin-agent/trial.ts`) refuses like the check above, and is audited the same.
    const err =
      thrown instanceof AdminAgentRefused && actingSession !== undefined
        ? new AdminAgentCallRefusedError(name, thrown.reason)
        : thrown;
    const refused = {
      workspaceId,
      principalId,
      channel: caller.channel,
      capability,
      name,
      params: parsed.data as Record<string, unknown>,
      err,
      ...(evaluation ? { auditAction: evaluationAuditAction(name) } : {}),
      ...(actingSession ? { actingSession } : {}),
    };
    // Batch D3: a Handle's call for a Principal that is not a person, refused by
    // `assertActsForPerson` above, or one its handler refused on the row it would change
    // (fact-retire.ts) — audited like every other authorization refusal.
    if (err instanceof CapabilityCallRefusedError) {
      await recordCallRefusal(deps, caller, err, parsed.data, acting, handleSessionKind);
    }
    await auditAdminAgentRefusal(deps, refused);
    await auditGateRefusal(deps, refused);
    await auditPlatformGateRefusal(deps, refused);
    await auditEvaluationWithheld(deps, refused);
    await auditProbeHold(deps, refused);
    await auditUnknownOperation(deps, refused);
    await auditGoalStepClosed(deps, refused);
    await auditTargetRejectedRepeatedly(deps, refused);
    await recordRefusedOutput(deps, refused);
    throw await sealedError(deps, refused, err, sealOptions);
  });

  const sealed = {
    workspaceId,
    principalId,
    channel: caller.channel,
    name,
    ...(actingSession ? { actingSession } : {}),
  };
  const finalResult = handlerResult.afterCommit
    ? await handlerResult.afterCommit(deps.pool).catch(async (err: unknown) => {
        // S11 AA2: an admin agent's authority checked again after the call committed
        // (application/admin-agent/platform-state.ts) refuses like the first check, and is audited.
        const refused =
          err instanceof AdminAgentRefused && actingSession !== undefined
            ? new AdminAgentCallRefusedError(name, err.reason)
            : err;
        await auditAdminAgentRefusal(deps, {
          ...sealed,
          capability,
          params: parsed.data as Record<string, unknown>,
          err: refused,
        });
        await auditAfterCommitFailure(name, refused, (outcome) => {
          const resourceRef = auditResourceRef(handlerResult.resourceId);
          return withWorkspace(deps.pool, { workspaceId, principalId }, (client) =>
            writeAudit(client, {
              workspaceId,
              actorPrincipalId: principalId,
              action: evaluation ? evaluationAuditAction(name) : name,
              resourceType: handlerResult.resourceType,
              resourceId: resourceRef.resourceId,
              payload: {
                channel: caller.channel,
                onBehalfOf,
                ...actingSessionFields(actingSession),
                ...auditParams(
                  capability,
                  handlerResult.auditedParams ?? (parsed.data as Record<string, unknown>),
                ),
                ...(resourceRef.resourceRef !== undefined
                  ? { resourceRef: resourceRef.resourceRef }
                  : {}),
                ...outcome,
              },
            }),
          );
        });
        throw await sealedError(deps, sealed, refused, sealOptions);
      })
    : handlerResult.result;
  // S10 E3-1c: a result produced after the call committed (`invoke_worker`'s `wait`, the Worker's
  // outcome) — withheld the same way, though the call itself stands.
  if (
    caller.channel === 'handle' &&
    handlerResult.afterCommit &&
    (await withWorkspace(deps.pool, { workspaceId, principalId }, (client) =>
      sealWithholds(client, workspaceId, finalResult, sealOptions),
    ))
  ) {
    const withheld = new EvaluationContentWithheldError('capability_result', false);
    await auditEvaluationWithheld(deps, { ...sealed, err: withheld });
    throw withheld;
  }
  validateResultAgainstSchema(capability, name, finalResult);
  return finalResult;
}
