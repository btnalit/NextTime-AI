import {
  CALL_REFUSAL_REASONS,
  type CallRefusalReason,
  type Capability,
  type PrincipalKind,
} from '@nexttime/shared';
import { roleMayUseCapability, roleSatisfiesMinRole } from '../../governance/capability/index.js';
import type { OperationCutoff } from '../gates/index.js';
import type { ResolvedCaller } from './caller.js';

/**
 * application/gateway/authorize: decides whether a `ResolvedCaller` may invoke one capability
 * (design doc §9.3 Capability contract, §5.1.1 Role, I13/I16/I17; docs/development-tasks.md
 * S1.3, item 3 "Authorization is decided from the shared registry"). Pure, no IO — every input is
 * already in hand by the time this runs.
 *
 * Channel admission (assumption — see PR body "假设"): `Capability.channel` in
 * packages/shared/src/capabilities.ts names a single value, but its own doc comment (enums.ts:
 * "human (web/API-key) vs handle (agent Handle, MCP/tool calls)") reads as "who typically uses
 * this channel", not an exclusive whitelist — and the task brief's own worked example only rejects
 * one direction ("human-only capability via a Handle → 403"), never the reverse. Combined with
 * `governance/capability/handles.ts`'s `assertValidScope` already rejecting any `channel:'human'`
 * capability from ever appearing in a Handle's scope (I16/I17: those capabilities publish platform
 * meta-objects or perform owner-only governance actions), the coherent reading is: `channel:
 * 'human'` capabilities are exclusively human; `channel:'handle'` capabilities are available to
 * *both* channels (a human/API-key caller — e.g. a future web "explain" or audit view — is at
 * least as trusted as a Handle, so it may call anything a Handle could). A Handle caller is
 * additionally narrowed by its own `scope.capabilities` (I13 "Handle 范围大于其来源" is a ceiling,
 * not a floor).
 *
 * Role hierarchy (assumption — see PR body "假设"): design doc §5.1.1 frames Role as "which door,"
 * not a linear ladder, and `owner` (§5.1.1: "授权与策略") is described as the tenant-root role —
 * consistent with the bootstrap CLI (item 6) creating the very first Principal as `owner`, who
 * must therefore be able to call every `minRole`-gated capability including `member`-level chat
 * (S1.4/S1.8 depend on this). Naively ranking `ROLE_VALUES`'s declared order (`owner > builder >
 * operator > member > auditor`) would let a `member` satisfy `minRole:'auditor'` (`audit_query`
 * etc.) purely by index comparison — wrong, since `auditor` is deliberately the one role scoped to
 * secret-including read access (§5.1.1 "只读含密钥元数据"), not the bottom rung everyone else
 * outranks. The rule implemented here: `owner` always satisfies every `minRole` (super-role);
 * every other role satisfies `minRole:'member'` (§5.1.1 "对话、调用、观察" — the operational floor
 * every principal needs regardless of specialization) or an exact match to its own role; nothing
 * else. This is exactly what makes "member 调 grant_capability 403" (minRole:'owner') hold, while
 * also keeping `builder`/`operator` able to use the base graph/chat capabilities.
 *
 * `auditor` (review 2026-10-02 R-35 / decision D-07): strictly read-only — not "member minus
 * gates", which is what this comment used to say. Clearing `minRole` is not enough for it; it may
 * use only its explicit allowlist (side-effect-free reads plus audit and provenance tools, and its
 * own conversation with its read-only entry agent). The whole rule is `roleMayUseCapability`
 * (governance/capability/roles.ts), the one predicate this function, `entryScope({ role })` and
 * the gate paths share.
 */

export class ForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ForbiddenError';
  }
}

/** Why an Operation is cut off (`operationPlatformStatus`, application/gates/store.ts): by the
 *  platform — a catalog gate's connector deny list, or a self-connected gate's suspension (P0b) —
 *  or by the workspace's owner, who detached the gate (C-011). */
export type OperationDisabledCutoff = OperationCutoff;

/** Legacy 220: a call to an Operation that is cut off (P-B1, C-011) — still a `ForbiddenError`
 *  everywhere it is answered (403 `forbidden`, the message starting `operation_disabled:`), and
 *  named, so the dispatcher can audit it as a refused gate call (`auditPlatformGateRefusal`). */
export class OperationDisabledError extends ForbiddenError {
  readonly refusalCode = 'operation_disabled' as const;
  readonly gatekeeperId: string;
  readonly operationName: string;
  readonly cutoff: OperationDisabledCutoff | undefined;
  constructor(
    message: string,
    gatekeeperId: string,
    operationName: string,
    cutoff: OperationDisabledCutoff | undefined,
  ) {
    super(message);
    this.name = 'OperationDisabledError';
    this.gatekeeperId = gatekeeperId;
    this.operationName = operationName;
    this.cutoff = cutoff;
  }
}

/**
 * Batch D3: why {@link authorizeCapabilityCall} (or {@link assertActsForPerson}) refused a call — a
 * fixed set, so it can name a refusal in an audit row and label a counter (never free text). The
 * set and what each reason means live in `@nexttime/shared` (`CALL_REFUSAL_REASONS`, legacy 666),
 * so the console names a refused audit row's reason from the same list.
 */
export { CALL_REFUSAL_REASONS, type CallRefusalReason };

export interface CallRefusalResource {
  readonly type: string;
  /** A row's id as stored — never the caller's own text. */
  readonly id: string;
}

/**
 * A {@link ForbiddenError} raised by this file's checks, with the {@link CallRefusalReason}. Every
 * transport still answers it as the 403 `forbidden` it always was (`instanceof ForbiddenError`),
 * and its `name` stays `ForbiddenError`, so the request logs read as before; dispatch.ts reads
 * `reason` to audit a Handle's refusal (`auditHandleCallRefusal`) and to count every one.
 *
 * `resource`: what the call was refused for, when the refusal was decided on a row the caller can
 * see rather than on who is calling (`fact-retire.ts`) — the audit row then names it.
 */
export class CapabilityCallRefusedError extends ForbiddenError {
  readonly reason: CallRefusalReason;
  readonly capabilityName: string;
  readonly resource?: CallRefusalResource;

  constructor(
    capabilityName: string,
    reason: CallRefusalReason,
    message: string,
    resource?: CallRefusalResource,
  ) {
    super(message);
    this.reason = reason;
    this.capabilityName = capabilityName;
    if (resource !== undefined) this.resource = resource;
  }
}

/**
 * S11 GO5c (`Capability.actsForPerson`): refuses a call made for a Principal that is not a person.
 * The human channel checks it in {@link authorizeCapabilityCall} (the caller's row is in hand); the
 * handle channel in `dispatch.ts`, which reads the `obo`'s kind — a Handle's claims carry none.
 */
export function assertActsForPerson(capability: Capability, kind: PrincipalKind | undefined): void {
  if (!capability.actsForPerson || kind === 'human') return;
  throw new CapabilityCallRefusedError(
    capability.name,
    'not_for_person',
    `capability "${capability.name}" is made only for a person, and this call is for ${kind === undefined ? 'no known Principal' : `a ${kind} Principal`}`,
  );
}

/** Re-exported from governance (`governance/capability/roles.ts`, W5.5) so existing importers and
 *  `authorize.test.ts` keep working; the rule itself now lives one layer down because Handle
 *  issuance applies it too (see `authorizeCapabilityCall`'s doc comment). */
export { roleSatisfiesMinRole };

/**
 * Authorizes `caller` to invoke `capability`. Throws `ForbiddenError` (→ HTTP 403) if not — never
 * returns a boolean, so a call site cannot forget to check the result.
 *
 * **`minRole` on the handle channel is enforced at issuance, not here** (W5.5, STATUS leftover 18;
 * previously a documented gap — see this file's git history for the original ~40-line note). The
 * `channel === 'handle'` branch below still checks scope membership only, on purpose: this
 * function is pure/no-IO and a Handle's claims carry no role. What changed is the *ceiling*: every
 * entry Handle is now issued through `governance/capability/handles.ts`'s `entryScope({ role })`,
 * which drops from `ENTRY_CEILING_CAPABILITIES` every capability the on-behalf-of Principal's role
 * may not use (the same `roleMayUseCapability` rule the human branch uses — `minRole`, plus the
 * auditor's allowlist since R-35 — moved to governance so both layers share it). All three
 * production issuers apply the role —
 * `application/host-bridge/agent-host-runtime.ts`'s `ensureEntryHandle` (resolved from the
 * principals row, and part of its cache-freshness key), `issue-handle-handler.ts` (from the
 * calling Principal) and, since review 2026-10-02 R-36, `service-handle-handler.ts` (the service
 * Principal's own role filters the requested capability list; the operator CLI's
 * `issue-service-handle` is the one issuer that does not, though it refuses an `actsForPerson`
 * capability, S11 GO5c). `computeChildHandleScope` (application/task/handle-mint.ts) intersects a
 * Worker's scope with its parent's, so a `member`'s Workers inherit the same narrowing. A role
 * change (`applyRoleChange`, application/task/role-change.ts, legacy 699) ends the sessions whose
 * Handles the old role narrowed, so the narrowing (or widening) takes effect on the next Turn
 * rather than at ttl, and ends the Workers and service keys that hold more than the new role
 * allows. `authorize.test.ts`'s "does not
 * apply minRole to handle callers — scope alone governs" case therefore still holds: scope is the
 * whole contract here, and the scope is what became role-aware.
 */
export function authorizeCapabilityCall(caller: ResolvedCaller, capability: Capability): void {
  // P-A1 (docs/platform-admin-design.md §7): the platform plane is its own channel. A
  // `scope:'platform'` capability is reachable only by a platform caller (a console session whose
  // user is `platform_role = 'admin'`, resolved as such by resolve-caller.ts), and a platform
  // caller can reach nothing else — it has no workspace to act in. Principals and Handles get
  // 403 here regardless of role or scope.
  if (capability.scope === 'platform') {
    if (caller.channel !== 'platform') {
      throw new CapabilityCallRefusedError(
        capability.name,
        'platform_scope',
        `capability "${capability.name}" requires a platform administrator`,
      );
    }
    return;
  }
  if (caller.channel === 'platform') {
    throw new CapabilityCallRefusedError(
      capability.name,
      'workspace_scope',
      `capability "${capability.name}" is workspace-scoped; select a workspace to call it`,
    );
  }

  if (capability.channel === 'human' && caller.channel !== 'human') {
    throw new CapabilityCallRefusedError(
      capability.name,
      'human_channel_only',
      `capability "${capability.name}" is human-channel-only`,
    );
  }

  // S11 AA2 (`Capability.adminAgentOnly`): the one exception to "a human caller may call what a
  // Handle could" (this file's doc comment) — only an admin agent's Handle reads the platform's
  // state. Which session a Handle belongs to is not in its claims; dispatch.ts checks that.
  if (capability.adminAgentOnly && caller.channel !== 'handle') {
    throw new CapabilityCallRefusedError(
      capability.name,
      'admin_agent_only',
      `capability "${capability.name}" is only an admin agent's`,
    );
  }

  if (caller.channel === 'handle') {
    if (!caller.claims.scope.capabilities.includes(capability.name)) {
      throw new CapabilityCallRefusedError(
        capability.name,
        'not_in_scope',
        `capability "${capability.name}" is not in the calling handle's scope`,
      );
    }
    return;
  }

  if (!roleMayUseCapability(caller.principal.role, capability)) {
    const auditorReadOnly =
      caller.principal.role === 'auditor' &&
      roleSatisfiesMinRole(caller.principal.role, capability.minRole);
    throw new CapabilityCallRefusedError(
      capability.name,
      auditorReadOnly ? 'auditor_read_only' : 'role',
      auditorReadOnly
        ? `principal role "auditor" is read-only: capability "${capability.name}" is not on the auditor's allowlist (R-35 / D-07)`
        : `principal role "${caller.principal.role}" does not satisfy capability "${capability.name}"'s minRole "${capability.minRole}"`,
    );
  }
  assertActsForPerson(capability, caller.principal.kind);
}
