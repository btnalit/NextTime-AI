import type { HandleClaims } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import {
  HandleIssuanceError,
  type PresentedCredential,
} from '../../governance/capability/index.js';

/**
 * Legacy 1118 (docs/tool-result-and-budget-design-2026-11-27.md §4.6 N7 「授权被收回链就停」): the
 * grant a delegation was started under, when the person can take it back per piece of work
 * (task/0022, whose header says what holds):
 *
 *   - `sessionId`: the MCP client's or service's session whose Handle called `invoke_worker` —
 *     taken back when the session is revoked (by the person with `revoke_handle`, or by the
 *     platform on a role or password change);
 *   - `apiKeyId`: the API key a person's own human-channel `invoke_worker` was authenticated with,
 *     by its id (core 0070's `principals.api_key_id`; never the key nor its hash, which would
 *     outlive the key on the Task) — taken back once it is no longer theirs (cleared by a disable,
 *     a reset or a password change; replaced by `rotate_api_key`: each gives another id or none).
 *
 * Neither for work started from the entry agent's sessions (the container holds them and they turn
 * over), a console session (a sign-out or an expiry ends a login, not a grant) or by the platform
 * itself. A Task a Worker starts and a Task continuing another carry the origin of the Task they
 * come from, so a crash retry (lifecycle.ts) and a continuation (continuation.ts) anywhere in a
 * tree or chain answer to the grant its head was started under.
 *
 * Checked when the platform is about to start more work with no request of the person's in hand —
 * the retry's and the continuation's Handles are issued on the person's role — and not while a
 * Worker already runs: revoking a client's session revokes that session's Handles only, not the
 * Handles of the Workers it started, which run their segment out (bounded by their own Handle's
 * lifetime and budget, and the person can cancel them).
 */
export interface DelegationOrigin {
  readonly sessionId: string | null;
  readonly apiKeyId: string | null;
}

export const NO_DELEGATION_ORIGIN: DelegationOrigin = { sessionId: null, apiKeyId: null };

/** Why the grant a Task was started under no longer stands. */
export type DelegationOriginTakenBack = 'caller_revoked' | 'api_key_revoked';

/** The session kinds a person revokes to take back what they gave a client. */
const CLIENT_SESSION_KINDS: readonly string[] = ['mcp_session', 'service'];

/**
 * The origin of a top-level `invoke_worker` call: the caller's session when it is an MCP client's
 * or a service's, or the API key the human-channel call came with. A Worker's own call takes its
 * Task's origin instead ({@link readTaskDelegationOrigin}).
 *
 * The key's id is read by the hash the call presented, in one statement, never as "the person's
 * key now": a key replaced since the call was authenticated is refused here (`credential_revoked`,
 * as legacy 712's check refuses it when the Worker's Handle is issued), and one replaced after
 * this read leaves the Task with the old id, taken back from the start — never the new key's.
 */
export async function delegationOriginOfCall(
  client: PoolClient,
  workspaceId: string,
  caller: { readonly claims?: HandleClaims; readonly credential?: PresentedCredential },
): Promise<DelegationOrigin> {
  if (caller.claims) {
    const session = await client.query<{ kind: string }>(
      'select kind from sessions where workspace_id = $1 and id = $2',
      [workspaceId, caller.claims.sid],
    );
    const kind = session.rows[0]?.kind;
    return kind !== undefined && CLIENT_SESSION_KINDS.includes(kind)
      ? { sessionId: caller.claims.sid, apiKeyId: null }
      : NO_DELEGATION_ORIGIN;
  }
  if (caller.credential?.kind === 'api_key') {
    const key = await client.query<{ api_key_id: string }>(
      `select api_key_id from principals
        where workspace_id = $1 and id = $2 and api_key_hash = $3 and api_key_id is not null`,
      [workspaceId, caller.credential.principalId, caller.credential.apiKeyHash],
    );
    const apiKeyId = key.rows[0]?.api_key_id;
    if (apiKeyId === undefined) {
      throw new HandleIssuanceError(
        'the API key this call was made with was revoked or replaced while it ran',
        'credential_revoked',
      );
    }
    return { sessionId: null, apiKeyId };
  }
  return NO_DELEGATION_ORIGIN;
}

/** The origin `taskId` was started under — for a Task started from it (a Worker's own
 *  `invoke_worker`), which carries the same. */
export async function readTaskDelegationOrigin(
  client: PoolClient,
  workspaceId: string,
  taskId: string,
): Promise<DelegationOrigin> {
  const result = await client.query<{
    origin_session_id: string | null;
    origin_api_key_id: string | null;
  }>('select origin_session_id, origin_api_key_id from tasks where workspace_id = $1 and id = $2', [
    workspaceId,
    taskId,
  ]);
  const row = result.rows[0];
  if (!row) throw new Error(`readTaskDelegationOrigin: no Task ${taskId}`);
  return { sessionId: row.origin_session_id, apiKeyId: row.origin_api_key_id };
}

/**
 * Whether the person took back the grant `taskId` was started under: its client's session is
 * revoked (`caller_revoked`), or its API key is no longer the person's (`api_key_revoked`). Only
 * a revocation counts for a session, not its own expiry. `null` while it stands, and for a Task
 * started under no such grant.
 */
export async function delegationOriginTakenBack(
  client: PoolClient,
  workspaceId: string,
  taskId: string,
): Promise<DelegationOriginTakenBack | null> {
  const result = await client.query<{ taken_back: DelegationOriginTakenBack | null }>(
    `select case
              when t.origin_session_id is not null and exists (
                     select 1 from sessions s
                      where s.workspace_id = t.workspace_id and s.id = t.origin_session_id
                        and s.status = 'revoked'
                   ) then 'caller_revoked'
              when t.origin_api_key_id is not null and not exists (
                     select 1 from principals p
                      where p.workspace_id = t.workspace_id and p.id = t.on_behalf_of
                        and p.api_key_id = t.origin_api_key_id
                   ) then 'api_key_revoked'
            end as taken_back
       from tasks t
      where t.workspace_id = $1 and t.id = $2`,
    [workspaceId, taskId],
  );
  return result.rows[0]?.taken_back ?? null;
}
