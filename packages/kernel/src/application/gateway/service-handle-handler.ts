import { type Role, getCapability, sessionShortId } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import {
  endSessionWithHandle,
  issueHandle,
  lockIssuingAuthority,
  roleMayUseCapability,
} from '../../governance/capability/index.js';
import { serviceHandleResources } from '../gates/index.js';
import { getConfiguredTaskRuntime } from '../task/index.js';
import { type CapabilityHandler, requirePresentedCredential } from './capability-handler.js';
import { handleNoteFrom, shownHandleNote } from './handles-handlers.js';
import {
  PrincipalNotFoundError,
  PrincipalOperationRefusedError,
  isInternalPrincipalDisplayName,
} from './members-handlers.js';

/**
 * application/gateway/service-handle-handler: `issue_service_handle` (P-B1; docs/platform-admin-
 * design.md §6.3 "外部运行时 … 签发仍在工作区'访问'页（service Principal + Handle，替代
 * `issue-service-handle` CLI）"). The CLI's `issueServiceHandleFromCli` step for step — a `service`
 * session for the named Principal, then `issueHandle` with the requested capability list — on the
 * workspace plane, owner only (registry `minRole`). `issueHandle`'s own `assertValidScope` refuses
 * any `channel:'human'` capability, so a service Handle can never carry a member-management or
 * platform capability whatever the page asks for. The token is returned once and never stored.
 * Review 2026-10-02 R-36: the platform's internal service Principals are refused, and the
 * requested capabilities are narrowed by the service Principal's role, like every other issuer's.
 * Legacy 690: and its gates are the service Principal's own, by `issue_handle`'s rule.
 */

const DEFAULT_SERVICE_HANDLE_TTL_SECONDS = 365 * 24 * 60 * 60;

export class ServicePrincipalRequiredError extends Error {
  constructor(principalId: string) {
    super(`issue_service_handle: principal ${principalId} is not an active service Principal`);
    this.name = 'ServicePrincipalRequiredError';
  }
}

/**
 * The target must be an active `service` Principal the workspace manages. Review 2026-10-02 R-36
 * (the kernel half of leftover 88, whose fix was UI-only): never one of the platform's internal
 * service Principals (`__gatekeeper_service__`, `__draft_reaper__`, …) — a Handle on
 * `__gatekeeper_service__` with `assert_fact` would write Facts indistinguishable from a gate's own
 * observations — refused like every other workspace-side operation on them (`platform_managed`,
 * members-handlers.ts). Returns the Principal's role for the scope narrowing below.
 */
async function requireServicePrincipal(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
): Promise<Role> {
  const result = await client.query<{
    kind: string;
    role: Role;
    display_name: string | null;
    disabled_at: Date | null;
  }>(
    'select kind, role, display_name, disabled_at from principals where workspace_id = $1 and id = $2',
    [workspaceId, principalId],
  );
  const row = result.rows[0];
  if (!row) throw new PrincipalNotFoundError(workspaceId, principalId);
  if (row.kind !== 'service' || row.disabled_at !== null) {
    throw new ServicePrincipalRequiredError(principalId);
  }
  if (isInternalPrincipalDisplayName(row.display_name)) {
    throw new PrincipalOperationRefusedError(
      'platform_managed',
      `issue_service_handle: principal ${principalId} is managed by the platform, not from a workspace`,
    );
  }
  return row.role;
}

export const issueServiceHandleHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { privateKey } = getConfiguredTaskRuntime();
  const input = params as {
    principalId: string;
    scope: string[];
    ttlSeconds?: number;
    note?: string;
  };
  // Legacy 168: refused before anything is written when it looks like a credential.
  const note = handleNoteFrom(input.note);
  // Legacy 702 (governance 0043): the authority locks before the service Principal is read, and
  // before the session row below references it; `issueHandle` re-checks the role under them.
  await lockIssuingAuthority(client, workspaceId, input.principalId);
  const role = await requireServicePrincipal(client, workspaceId, input.principalId);
  // R-36: the third Handle issuer applies the same role narrowing as the other two (W5.5,
  // `entryScope({ role })` / issue-handle-handler.ts): a capability the service Principal's role
  // may not use (`roleMayUseCapability` — its `minRole`, and since R-35 the auditor's read-only
  // allowlist) is dropped — a member-role key never receives builder-only `propose_*`, an
  // auditor-role key nothing that writes. Dropped silently, as `issue_handle` drops what exceeds
  // its ceiling; the returned `scope` is what the Handle carries. S11 GO5c: so is a capability made
  // only for a person (`actsForPerson`, `propose_goal`) — dispatch would refuse it on this Handle.
  // S11 AA2: and one only an admin agent calls (`adminAgentOnly`) — `issueHandle` would refuse it.
  const capabilities = [...new Set(input.scope)].filter((name) => {
    const capability = getCapability(name);
    return (
      roleMayUseCapability(role, capability) &&
      !capability?.actsForPerson &&
      !capability?.adminAgentOnly
    );
  });

  const sessionResult = await client.query<{ id: string }>(
    `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status, note)
     values ($1, $2, 'service', $2, 'active', $3)
     returning id`,
    [workspaceId, input.principalId, note],
  );
  const sessionId = sessionResult.rows[0]?.id;
  if (!sessionId)
    throw new Error('issue_service_handle: session INSERT ... RETURNING produced no row');

  // Legacy 690: its gates, by `issue_handle`'s rule — the service Principal's own gate Grants now,
  // when a capability reads them (application/gates/execute-access.ts `serviceHandleResources`).
  const resources = await serviceHandleResources(
    client,
    workspaceId,
    input.principalId,
    capabilities,
  );

  const issued = await issueHandle(client, {
    sessionId,
    scope: { capabilities, resources },
    ttlSeconds: input.ttlSeconds ?? DEFAULT_SERVICE_HANDLE_TTL_SECONDS,
    privateKey,
    // Legacy 712: and only while the cookie or API key of the person issuing it is still live —
    // checked under the service Principal's locks: revoking the person's credentials does not
    // revoke a service Handle (it is not theirs), so a revocation that commits after this check
    // orders after the issue either way.
    basis: {
      kind: 'role',
      role,
      credential: requirePresentedCredential('issue_service_handle', ctx),
    },
  });
  // Legacy 1139: the session lives exactly as long as its Handle, as `issue_handle`'s does.
  await endSessionWithHandle(client, issued);
  return {
    result: {
      handle: issued.token,
      principalId: input.principalId,
      sessionId: issued.sessionId,
      // Legacy 168: how `list_handles` names this session, and the note given it.
      sessionShortId: sessionShortId(issued.sessionId),
      sessionNote: shownHandleNote(note),
      expiresAt: issued.expiresAt.toISOString(),
      scope: issued.scope,
    },
    resourceType: 'session',
    resourceId: sessionId,
  };
};
