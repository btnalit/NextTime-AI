import type { PrincipalKind, Role } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import {
  listGrantHolderPrincipalIds,
  listWorkspaceOwnerPrincipalIds,
} from '../capability/index.js';
import { roleMayDecideActionRequests } from './reads.js';
import type { ActionRequestRow } from './types.js';

/**
 * governance/approval/routing: computes the holders of one ActionRequest's `action_kind ×
 * resource_scope` (design doc §5.4 I14, §8.5 "写入业务系统的审批路由...按 I14 路由给持有该动作范围的
 * 人，不一定是发起对话的用户"; docs/development-tasks.md S2.3).
 *
 * The result feeds two things, both outside this task's scope to wire: the `ActionRequestPending`
 * outbox event's `holderPrincipalIds` field (packages/shared/src/events.ts, S2.3 addition — see
 * that field's own doc comment) so `chat`/`web` (S2.11/S2.10) can drop a system message into each
 * holder's Chat/queue; and `list_pending`/`get_action`'s own I14-scoped read (service.ts, this
 * task). `approval` never imports `chat` — enforced by .dependency-cruiser.cjs
 * `chat-and-host-bridge-must-not-import-approval-or-task` (the mirror-image rule for the other
 * direction is enforced simply by `chat` never importing this module).
 */

export interface HolderQuery {
  readonly actionKind: string;
  readonly resourceScope?: string | null | undefined;
}

/**
 * Every principal id that may approve an ActionRequest with this `action_kind`/`resource_scope`:
 * every active workspace owner (§5.8/I14 "workspace owner 视为持有一切范围") plus every principal
 * holding a matching active `capability_grants` row (`governance/capability`'s
 * `listGrantHolderPrincipalIds`), narrowed to the principals who could actually decide it (R-38,
 * maintainer decision D-13: holder = approver, one predicate) — not disabled, as a member
 * (`disabled_at is null`) or as a platform account (`users.status`, `set_user_status`): either way
 * they cannot authenticate (`application/gateway/auth.ts`) — and with a role that passes
 * `roleMayDecideActionRequests` (`reads.ts` — the same rule `approverHasScope` and
 * `application/gateway/authorize.ts` apply to `approve`; a `member` with a gatekeeper grant may
 * use the gate through a Worker but cannot approve on it). Those are the checks an `approve` call
 * itself passes — authentication, the registry `minRole`, then `decide.ts`'s I14 scope precheck —
 * so nobody receives an "Approval needed" push or system message, with the action kind and scope
 * it carries, for a request they could not decide. Deduplicated (an owner who also holds an
 * explicit grant for the same scope appears once) and in no particular order — callers that need
 * a stable order should sort the result themselves.
 */
export async function computeActionRequestHolders(
  client: PoolClient,
  workspaceId: string,
  query: HolderQuery,
): Promise<readonly string[]> {
  return (await holdersWithRole(client, workspaceId, query)).map((holder) => holder.id);
}

interface ActionRequestHolder {
  readonly id: string;
  readonly role: Role;
  readonly kind: PrincipalKind;
}

async function holdersWithRole(
  client: PoolClient,
  workspaceId: string,
  query: HolderQuery,
): Promise<readonly ActionRequestHolder[]> {
  // S5.5 leftover 34: one client, one query at a time (pg@9 rejects concurrent queries on a client).
  const owners = await listWorkspaceOwnerPrincipalIds(client, workspaceId);
  const grantHolders = await listGrantHolderPrincipalIds(client, workspaceId, {
    resourceType: query.actionKind,
    resourceId: query.resourceScope,
  });
  const candidates = [...new Set([...owners, ...grantHolders])];
  if (candidates.length === 0) return [];
  const active = await client.query<ActionRequestHolder>(
    `select p.id, p.role, p.kind
       from principals p
       left join users u on u.id = p.user_id
      where p.workspace_id = $1 and p.id = any($2::uuid[]) and p.disabled_at is null
        and (u.id is null or u.status = 'active')`,
    [workspaceId, candidates],
  );
  return active.rows.filter((row) => roleMayDecideActionRequests(row.role));
}

/** Who could decide one waiting ActionRequest, as its requester is told (C-017): how many, never
 *  who (`@nexttime/shared` `ActionRequestDecidersWire`). */
export interface ActionRequestDeciders {
  readonly owners: number;
  readonly operators: number;
  readonly requesterMayDecide: boolean;
}

/**
 * {@link ActionRequestDeciders} of each of `rows` that waits (`pending_approval`), by row id — the
 * people among {@link computeActionRequestHolders}'s answer (a service Principal is not someone to
 * ask, and may not decide every request, R-17). The requester is counted apart: they may decide
 * their own request only when they hold its scope and its `requesterCanApprove` is not `false`
 * (`decide.ts`'s `assertApproverScope`). One lookup per distinct action kind and scope, whatever
 * the number of rows.
 */
export async function countActionRequestDeciders(
  client: PoolClient,
  workspaceId: string,
  rows: readonly (Pick<ActionRequestRow, 'id' | 'status'> & DeciderQuery)[],
): Promise<ReadonlyMap<string, ActionRequestDeciders>> {
  const people = new Map<string, readonly ActionRequestHolder[]>();
  const deciders = new Map<string, ActionRequestDeciders>();
  for (const row of rows) {
    if (row.status !== 'pending_approval') continue;
    const key = JSON.stringify([row.actionKind, row.resourceScope]);
    let holders = people.get(key);
    if (holders === undefined) {
      holders = (await holdersWithRole(client, workspaceId, row)).filter(
        (holder) => holder.kind === 'human',
      );
      people.set(key, holders);
    }
    deciders.set(row.id, decidersAmong(holders, row));
  }
  return deciders;
}

/** {@link ActionRequestDeciders} of a request there is not yet (GO19b: an operation step's, on a
 *  plan's hints). */
export async function countDecidersOf(
  client: PoolClient,
  workspaceId: string,
  request: DeciderQuery,
): Promise<ActionRequestDeciders> {
  const holders = await holdersWithRole(client, workspaceId, request);
  return decidersAmong(
    holders.filter((holder) => holder.kind === 'human'),
    request,
  );
}

type DeciderQuery = Pick<
  ActionRequestRow,
  'actionKind' | 'resourceScope' | 'onBehalfOf' | 'requesterCanApprove'
>;

function decidersAmong(
  holders: readonly ActionRequestHolder[],
  request: DeciderQuery,
): ActionRequestDeciders {
  const others = holders.filter((holder) => holder.id !== request.onBehalfOf);
  const owners = others.filter((holder) => holder.role === 'owner').length;
  return {
    owners,
    operators: others.length - owners,
    requesterMayDecide: others.length < holders.length && request.requesterCanApprove !== false,
  };
}
