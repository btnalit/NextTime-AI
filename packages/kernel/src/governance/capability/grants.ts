import type { GrantStatus } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { revokeGateGrantScopedSessionHandles } from './handles.js';

/**
 * governance/capability/grants: CapabilityGrant CRUD and the I14 "does this Principal hold this
 * scope" lookup (design doc §5.1.4 CapabilityGrant, §5.4 I14, §5.5 `active → revoked | expired`;
 * migrations/governance/0002_policy.sql `capability_grants`).
 *
 * Placement note (assumption — see PR body "假设"): this file's sibling `handles.ts`'s own module
 * doc comment already flags the gap this fills ("CapabilityGrant ... is not yet implemented ...
 * lands with S2.1/S2.3, not here") — `capability_grants` is this module's own table by the design
 * doc's module list (§7.1 "governance | capability、policy、approval、..." — Capability/
 * CapabilityGrant/CapabilityHandle are one module's three concepts), even though the table itself
 * was created by S2.1's `governance/0002_policy.sql` migration file (which also holds `policies`,
 * `policy`'s own table, in the same file — a migration-file grouping choice, not a module-ownership
 * one). S2.3 (this task) is the first to need read/write access to it (I14's `approve`/`reject`
 * precheck, and the routing.ts holder-list query) — added here, in `governance/capability`, rather
 * than duplicated or placed in `governance/policy`/`governance/approval`, so there is exactly one
 * place that knows this table's row shape and query patterns, per §7.10's module contract ("每个
 * 模块拥有自己的表...不查询其他模块的表").
 *
 * Every function here takes an already-open `PoolClient`, same convention as `handles.ts` — the
 * caller is expected to already be running inside `withWorkspace(...)`.
 */

export interface CapabilityGrantScope {
  readonly [key: string]: unknown;
}

export interface CapabilityGrantRow {
  readonly workspaceId: string;
  readonly id: string;
  readonly principalId: string;
  /** The resource kind this grant covers (docs/wire-contract-conventions.md §1, 2026-09-08
   *  decision: `capability_grants.capability` renamed `resource_type` — "capability" is reserved
   *  for a registry name, never borrowed by a Grant). `'gatekeeper'` (`GATEKEEPER_GRANT_CAPABILITY`)
   *  for every grant created since R-26 / D-14 (`grant_capability` accepts nothing else); a bare
   *  I14 action_kind string for an approval-queue grant with no single resource instance
   *  (`resourceId` `null`) exists only as a historical row, still matched as before. */
  readonly resourceType: string;
  /** The specific resource this grant covers within `resourceType` (e.g. a gatekeeperId) —
   *  `null`/absent means "every resource of this type" (a wildcard grant), or, for an
   *  action_kind-scoped row, "no single resource applies"; since R-26 / D-14 `grant_capability`
   *  requires it, so a `null` only appears on historical rows. Was folded into
   *  `scope.resourceScope` before migrations/governance/0009_capability_grants_resource_type.sql
   *  promoted it to its own column. */
  readonly resourceId: string | null;
  readonly scope: CapabilityGrantScope;
  readonly status: GrantStatus;
  readonly grantedBy: string;
  readonly createdAt: Date;
  readonly revokedAt: Date | null;
  readonly expiresAt: Date | null;
}

interface CapabilityGrantDbRow {
  workspace_id: string;
  id: string;
  principal_id: string;
  resource_type: string;
  resource_id: string | null;
  scope: CapabilityGrantScope;
  status: GrantStatus;
  granted_by: string;
  created_at: Date;
  revoked_at: Date | null;
  expires_at: Date | null;
}

function mapGrantRow(row: CapabilityGrantDbRow): CapabilityGrantRow {
  return {
    workspaceId: row.workspace_id,
    id: row.id,
    principalId: row.principal_id,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    scope: row.scope,
    status: row.status,
    grantedBy: row.granted_by,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
    expiresAt: row.expires_at,
  };
}

const GRANT_COLUMNS =
  'workspace_id, id, principal_id, resource_type, resource_id, scope, status, granted_by, created_at, revoked_at, expires_at';

/** The `capability_grants.resource_type` value that represents "may act on this Gatekeeper" (S2.13
 *  `connect_gatekeeper`'s own convention — `agent-host-runtime.ts`'s `ensureEntryHandle` already
 *  reads it via `listActiveGrantResourceScopes(..., {resourceType: GATEKEEPER_RESOURCE_SCOPE_KEY})`,
 *  same literal string as `governance/policy/engine.ts`'s `GATEKEEPER_RESOURCE_SCOPE_KEY` — not
 *  imported from there to avoid a needless cross-submodule dependency for one string constant;
 *  both names are documented as the same convention, see lane2's own "semantic drift" note on this
 *  column mixing two vocabularies before docs/wire-contract-conventions.md's rename). Used here for
 *  two authority-tightening fixes (review job 652a4abc, item 2 and item 4):
 *   - `MATCHING_GRANT_WHERE`/`listGrantHolderPrincipalIds` also accept a `'gatekeeper'` grant
 *     scoped to the same resource id as satisfying I14 for *any* `action_kind` at that gate
 *     (item 2's "decide and document" — decision: yes, a principal trusted to act on a Gatekeeper
 *     at all is trusted to approve any of its Operations; §5.8 already frames `operator` role as
 *     only "进队列", capability scope as what actually decides "能批哪条").
 *   - `grantCapability`/`revokeCapabilityGrant` revoke the principal's entry-session Handle(s)
 *     whenever the changed grant's `resourceType` is this value (item 4).
 */
export const GATEKEEPER_GRANT_CAPABILITY = 'gatekeeper';

// -------------------------------------------------------------------------------------------
// grantCapability / revokeCapabilityGrant — the `grant_capability` / `revoke_capability`
// capabilities' service half (packages/shared/src/capabilities.ts governance group). Both
// external writers pass only a per-gate grant (`'gatekeeper'` + a `resourceId`): the
// `grant_capability` `paramsSchema` admits nothing else (R-26 / D-14) and `connectGatekeeper`
// always names its one Gatekeeper. `GrantCapabilityInput` stays general so tests can still seed
// the historical row shapes the read paths below keep evaluating.
// -------------------------------------------------------------------------------------------

export interface GrantCapabilityInput {
  readonly principalId: string;
  readonly resourceType: string;
  readonly resourceId?: string;
  readonly grantedBy: string;
  readonly expiresAt?: Date;
}

/** What granting a scope did: `created` false when the Principal already held an active grant of
 *  it, in which case `grant` is that one, unchanged. `expiredGrantIds`: grants of the scope found
 *  past their expiry and marked `expired` on the way (usually none). */
export interface CapabilityGrantOutcome {
  readonly grant: CapabilityGrantRow;
  readonly created: boolean;
  readonly expiredGrantIds: readonly string[];
}

/** How many times the insert is tried when the grant it met is gone before it is read back. */
const GRANT_ATTEMPTS = 2;

/**
 * Grants `input.principalId` one scope (`resourceType` × `resourceId`) — once (legacy 647). A
 * Principal holds at most one active grant of a scope (migrations/governance/0041's unique index),
 * so granting what is already held returns the grant held, as it is (its grantor, time and expiry),
 * and writes nothing: no second row, and no Handle reissued, since nothing was widened. A grant
 * revoked or expired does not hold the scope; granting it again creates a new grant.
 *
 * An active row past its `expires_at` no longer grants anything (`MATCHING_GRANT_WHERE`) but still
 * holds the scope's one place in the index, which cannot read the clock — so it is marked `expired`
 * first (active → expired, design §5.5), and the new grant takes its place.
 *
 * Two grants of one scope racing: the insert names the index as its arbiter (`on conflict ... do
 * nothing`), so the one that loses waits for the other to commit and then returns its grant. Should
 * that grant be revoked between the insert and the read (each statement sees what is committed when
 * it starts), the scope is free again and the insert is tried once more (#493 on #1036).
 */
export async function ensureCapabilityGrant(
  client: PoolClient,
  workspaceId: string,
  input: GrantCapabilityInput,
): Promise<CapabilityGrantOutcome> {
  const scope = [workspaceId, input.principalId, input.resourceType, input.resourceId ?? null];
  const sameScope = `workspace_id = $1 and principal_id = $2 and resource_type = $3
       and resource_id is not distinct from $4::uuid and status = 'active'`;
  const expired = await client.query<{ id: string }>(
    `update capability_grants set status = 'expired'
     where ${sameScope} and expires_at is not null and expires_at <= now()
     returning id`,
    scope,
  );
  const expiredGrantIds = expired.rows.map((row) => row.id);

  for (let attempt = 1; attempt <= GRANT_ATTEMPTS; attempt += 1) {
    const inserted = await client.query<CapabilityGrantDbRow>(
      `insert into capability_grants (workspace_id, principal_id, resource_type, resource_id, scope, granted_by, expires_at)
       values ($1, $2, $3, $4::uuid, $5::jsonb, $6, $7)
       on conflict (workspace_id, principal_id, resource_type, resource_id) where status = 'active'
       do nothing
       returning ${GRANT_COLUMNS}`,
      [
        ...scope,
        // New grants never carry a `scope` (leftover 80, 2026-09-25): nothing reads it, the column
        // stays only for historical rows.
        '{}',
        input.grantedBy,
        input.expiresAt ?? null,
      ],
    );
    const row = inserted.rows[0];
    if (row) {
      const mapped = mapGrantRow(row);
      // Item 4 fix: a new `'gatekeeper'` Grant widens what this principal may reach through their
      // entry agent — force their cached entry Handle(s) to reissue on the next Turn rather than
      // waiting for `ensureEntryHandle`'s own ttl-driven reissue window (see
      // `revokeEntrySessionHandles`'s own doc comment). S11 AA5a-1: their admin agent's Handle
      // too, which carries the same Grants in a trial workspace
      // (`revokeGateGrantScopedSessionHandles`).
      if (mapped.resourceType === GATEKEEPER_GRANT_CAPABILITY) {
        await revokeGateGrantScopedSessionHandles(client, workspaceId, mapped.principalId);
      }
      return { grant: mapped, created: true, expiredGrantIds };
    }
    const held = await client.query<CapabilityGrantDbRow>(
      `select ${GRANT_COLUMNS} from capability_grants where ${sameScope}`,
      scope,
    );
    const heldRow = held.rows[0];
    if (heldRow) return { grant: mapGrantRow(heldRow), created: false, expiredGrantIds };
  }
  throw new Error(
    `grantCapability: the scope was held by a grant revoked before it could be read, ${GRANT_ATTEMPTS} times`,
  );
}

/** `ensureCapabilityGrant`'s grant alone: the new one, or the one already held. */
export async function grantCapability(
  client: PoolClient,
  workspaceId: string,
  input: GrantCapabilityInput,
): Promise<CapabilityGrantRow> {
  return (await ensureCapabilityGrant(client, workspaceId, input)).grant;
}

export class GrantNotFoundError extends Error {
  constructor(workspaceId: string, grantId: string) {
    super(`CapabilityGrant not found: workspace ${workspaceId}, id ${grantId}`);
    this.name = 'GrantNotFoundError';
  }
}

/** Revokes an active grant (§5.5 `active → revoked`). Idempotent in the "already revoked" sense is
 *  deliberately *not* offered — revoking an already-revoked/expired grant throws
 *  `GrantNotFoundError`, since the `where status = 'active'` predicate below matches no row for
 *  either case and this module cannot tell them apart from "never existed" without a second query;
 *  callers that need to distinguish should read the row first via `getGrant`. */
export async function revokeCapabilityGrant(
  client: PoolClient,
  workspaceId: string,
  grantId: string,
): Promise<CapabilityGrantRow> {
  const result = await client.query<CapabilityGrantDbRow>(
    `update capability_grants set status = 'revoked', revoked_at = now()
     where workspace_id = $1 and id = $2 and status = 'active'
     returning ${GRANT_COLUMNS}`,
    [workspaceId, grantId],
  );
  const row = result.rows[0];
  if (!row) throw new GrantNotFoundError(workspaceId, grantId);
  const mapped = mapGrantRow(row);

  // Item 4 fix (review job 652a4abc lane2 P1: "revoking a connect_gatekeeper Grant leaves the
  // gate in the entry Handle up to ~21.6h") — force the principal's cached entry Handle(s) to
  // reissue on their next Turn rather than continuing to carry a gate this Grant just revoked.
  // S11 AA5a-1: their admin agent's Handle too (`revokeGateGrantScopedSessionHandles`).
  if (mapped.resourceType === GATEKEEPER_GRANT_CAPABILITY) {
    await revokeGateGrantScopedSessionHandles(client, workspaceId, mapped.principalId);
  }
  return mapped;
}

/**
 * C-011: the grants of one gate that are in force, oldest first — what `detach_gatekeeper` revokes
 * and its preview lists. A grant of every gate (`resource_id` null, historical) is not this gate's.
 */
export async function listGatekeeperGrants(
  client: PoolClient,
  workspaceId: string,
  gatekeeperId: string,
): Promise<readonly CapabilityGrantRow[]> {
  const result = await client.query<CapabilityGrantDbRow>(
    `select ${GRANT_COLUMNS} from capability_grants where ${GATEKEEPER_GRANTS_IN_FORCE}
      order by created_at, id`,
    [workspaceId, GATEKEEPER_GRANT_CAPABILITY, gatekeeperId],
  );
  return result.rows.map(mapGrantRow);
}

/**
 * C-011: revokes every grant of one gate at once (active → revoked), for `detach_gatekeeper`, and
 * returns them. The caller issues the holders new Handles (`revokeWorkspaceEntrySessionHandles`
 * with them as `adminAgentsOf`), as {@link revokeCapabilityGrant} does for one.
 */
export async function revokeGatekeeperGrants(
  client: PoolClient,
  workspaceId: string,
  gatekeeperId: string,
): Promise<readonly CapabilityGrantRow[]> {
  const result = await client.query<CapabilityGrantDbRow>(
    `update capability_grants set status = 'revoked', revoked_at = now()
      where ${GATEKEEPER_GRANTS_IN_FORCE}
      returning ${GRANT_COLUMNS}`,
    [workspaceId, GATEKEEPER_GRANT_CAPABILITY, gatekeeperId],
  );
  return result.rows.map(mapGrantRow);
}

const GATEKEEPER_GRANTS_IN_FORCE = `workspace_id = $1 and resource_type = $2 and resource_id = $3
        and status = 'active' and (expires_at is null or expires_at > now())`;

export async function getGrant(
  client: PoolClient,
  workspaceId: string,
  grantId: string,
): Promise<CapabilityGrantRow | null> {
  const result = await client.query<CapabilityGrantDbRow>(
    `select ${GRANT_COLUMNS} from capability_grants where workspace_id = $1 and id = $2`,
    [workspaceId, grantId],
  );
  const row = result.rows[0];
  return row ? mapGrantRow(row) : null;
}

/**
 * `list_grants` (S3.11, docs/development-tasks.md "中台控制面"): every CapabilityGrant in the
 * workspace, optionally narrowed to one Principal, newest first. Every status (active/revoked/
 * expired) is included — the console's "成员与授权" page needs to show what was revoked, not just
 * what is currently active (unlike `hasActiveGrant`/`listGrantHolderPrincipalIds` above, which are
 * I14's "does an *active* grant exist" question, not a directory read).
 */
// -------------------------------------------------------------------------------------------
// S8 W1-C (leftover 48 pagination list): `list_grants` keyset cursor — same
// `(date_trunc('milliseconds', created_at), id)` shape docs/wire-contract-conventions.md §3
// names, `desc` (newest first), preserving `listGrants`'s own pre-existing `order by created_at
// desc` for the no-`limit` case. One private cursor copy per list (this codebase's established
// convention — see `governance/approval/reads.ts`'s own doc comment).
// -------------------------------------------------------------------------------------------
export const DEFAULT_LIST_GRANTS_LIMIT = 100;
export const MAX_LIST_GRANTS_LIMIT = 500;

const GRANT_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function encodeListGrantsCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.toISOString()}|${id}`, 'utf8').toString('base64url');
}

function decodeListGrantsCursor(
  cursor: string | undefined,
): { readonly createdAt: string; readonly id: string } | null {
  if (!cursor) return null;
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const sepIndex = decoded.lastIndexOf('|');
    if (sepIndex < 0) return null;
    const createdAt = decoded.slice(0, sepIndex);
    const id = decoded.slice(sepIndex + 1);
    if (!createdAt || Number.isNaN(Date.parse(createdAt)) || !GRANT_UUID_PATTERN.test(id)) {
      return null;
    }
    return { createdAt, id };
  } catch {
    return null;
  }
}

export interface ListGrantsFilter {
  readonly principalId?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ListGrantsPage {
  readonly items: readonly CapabilityGrantRow[];
  readonly nextCursor?: string;
  readonly truncated?: true;
}

export async function listGrants(
  client: PoolClient,
  workspaceId: string,
  filter: ListGrantsFilter = {},
): Promise<ListGrantsPage> {
  const requestedLimit = filter.limit ?? DEFAULT_LIST_GRANTS_LIMIT;
  const limit = Math.min(Math.max(requestedLimit, 1), MAX_LIST_GRANTS_LIMIT);
  const cursor = decodeListGrantsCursor(filter.cursor);

  const result = await client.query<CapabilityGrantDbRow>(
    `select ${GRANT_COLUMNS} from capability_grants
     where workspace_id = $1
       and ($2::uuid is null or principal_id = $2)
       and (
         $3::timestamptz is null
         or (date_trunc('milliseconds', created_at), id) < ($3::timestamptz, $4::uuid)
       )
     order by date_trunc('milliseconds', created_at) desc, id desc
     limit $5`,
    [
      workspaceId,
      filter.principalId ?? null,
      cursor?.createdAt ?? null,
      cursor?.id ?? null,
      limit + 1,
    ],
  );

  const rows = result.rows.slice(0, limit).map(mapGrantRow);
  const last = rows[rows.length - 1];
  const nextCursor =
    result.rows.length > limit && last
      ? encodeListGrantsCursor(last.createdAt, last.id)
      : undefined;
  const truncated = requestedLimit > MAX_LIST_GRANTS_LIMIT ? (true as const) : undefined;
  return {
    items: rows,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    ...(truncated !== undefined ? { truncated } : {}),
  };
}

// -------------------------------------------------------------------------------------------
// I14 — "the approver must hold an active capability_grants row for the action_kind (as
// resourceType) × resource_scope (as resourceId)". `capability_grants.resource_id is null` is this
// module's documented wildcard convention (see `CapabilityGrantRow.resourceId`'s own doc comment)
// — a grant with no resourceId covers every resource for that resourceType, matching
// migrations/governance/0002_policy.sql's own worked SQL example (now against the renamed
// columns, migrations/governance/0009_capability_grants_resource_type.sql).
// -------------------------------------------------------------------------------------------

export interface ScopeMatch {
  readonly principalId: string;
  readonly resourceType: string;
  readonly resourceId?: string | null | undefined;
}

/**
 * Item 2 decision (review job 652a4abc, "decide and document whether capability='gatekeeper'
 * grants satisfy I14 for that gate — recommended yes"): **yes** — a `'gatekeeper'` grant scoped to
 * the same resource id (the ActionRequest's `gatekeeper_id`, see `GATEKEEPER_GRANT_CAPABILITY`'s
 * own doc comment) satisfies I14 for *any* `action_kind` at that Gatekeeper, in addition to an
 * exact `resource_type = action_kind` grant. Rationale: I14's `action_kind`-exact grant already
 * lets a workspace scope an approver narrowly ("this operator may only approve
 * `container.restart`"); a `'gatekeeper'` grant is the *coarser* delegation ("this operator may
 * act on this Gatekeeper at all", the same grant `connect_gatekeeper`/`grant_capability
 * {resourceType:'gatekeeper'}` writes for entry-Handle gate access, S2.13) — a principal already
 * trusted with that broader authority is necessarily trusted with the narrower "approve one
 * Operation on it" (§5.8 "角色 operator 只是进队列；能批哪条由 capability 范围决定" already frames
 * capability scope, not role, as the actual decision surface; this widens what counts as a
 * matching scope, not who reaches the check). `$4 is not null` guards the added OR-branch so it
 * never fires for an ActionRequest with no `resource_scope` on file (pre-item-2 rows, or a future
 * non-Gatekeeper `action_kind`) — an unscoped `'gatekeeper'` grant has nothing meaningful to match
 * there.
 */
// `resource_id::text = $4`, not `resource_id = $4` (W7 fix): `capability_grants.resource_id` is
// `uuid` (0009_capability_grants_resource_type.sql), but the value compared against it is an
// ActionRequest's `resource_scope` — free `text`. With a bare `=` Postgres infers `$4` as uuid and
// aborts the whole query with 22P02 for any scope that is not a uuid string (a seeded
// `e2e-approve-flow`, or any future non-Gatekeeper action kind), which took the I14 approver
// precheck and — worse, silently — application/linkage's ActionRequestUpdated consumer down with
// it (no status line ever reached the chat). Comparing as text keeps the exact-uuid semantics for
// real ids (uuid::text is canonical lowercase, the same form every kernel-generated id has) and
// simply never matches a non-uuid scope against a uuid-scoped grant, which is the right answer.
const MATCHING_GRANT_WHERE = `
  workspace_id = $1
  and principal_id = $2
  and status = 'active'
  and (expires_at is null or expires_at > now())
  and (
    (resource_type = $3 and (resource_id is null or resource_id::text = $4))
    or (
      $4 is not null
      and resource_type = '${GATEKEEPER_GRANT_CAPABILITY}'
      and (resource_id is null or resource_id::text = $4)
    )
  )
`;

/** Whether `match.principalId` holds an active, unexpired grant covering `resourceType` ×
 *  `resourceId` — the owner-override half of I14 ("the workspace owner counts as holding every
 *  scope") is layered on separately by callers (e.g. `governance/approval/service.ts`'s I14
 *  precheck), not by this function, so it stays a pure "does a grant row exist" question. See
 *  `MATCHING_GRANT_WHERE`'s own doc comment for the item-2 "gatekeeper grant satisfies I14"
 *  widening this also applies. */
export async function hasActiveGrant(
  client: PoolClient,
  workspaceId: string,
  match: ScopeMatch,
): Promise<boolean> {
  const result = await client.query(
    `select 1 from capability_grants where ${MATCHING_GRANT_WHERE} limit 1`,
    [workspaceId, match.principalId, match.resourceType, match.resourceId ?? null],
  );
  return (result.rowCount ?? 0) > 0;
}

export interface ScopeQuery {
  readonly resourceType: string;
  readonly resourceId?: string | null | undefined;
}

/** Every principal id with an active, unexpired grant covering `resourceType` × `resourceId` —
 *  the grant half of `governance/approval/routing.ts`'s I14 holder computation (the workspace
 *  owner(s) are the other half, `listWorkspaceOwnerPrincipalIds` below). Same item-2 "gatekeeper
 *  grant satisfies I14" widening as `hasActiveGrant`/`MATCHING_GRANT_WHERE` above, kept as its own
 *  literal SQL (a `distinct principal_id` projection, not the `exists`-shaped
 *  `MATCHING_GRANT_WHERE`) rather than factored into one shared string, since the two queries
 *  select different columns. */
export async function listGrantHolderPrincipalIds(
  client: PoolClient,
  workspaceId: string,
  query: ScopeQuery,
): Promise<readonly string[]> {
  const result = await client.query<{ principal_id: string }>(
    `select distinct principal_id from capability_grants
     where workspace_id = $1
       and status = 'active'
       and (expires_at is null or expires_at > now())
       and (
         (resource_type = $2 and (resource_id is null or resource_id::text = $3))
         or (
           $3 is not null
           and resource_type = '${GATEKEEPER_GRANT_CAPABILITY}'
           and (resource_id is null or resource_id::text = $3)
         )
       )`,
    [workspaceId, query.resourceType, query.resourceId ?? null],
  );
  return result.rows.map((row) => row.principal_id);
}

// -------------------------------------------------------------------------------------------
// listActiveGrantResourceScopes (S2.13): the mechanism that flows a `connect_gatekeeper` Grant
// into an entry Handle's own `resources.gatekeeper` scope at issuance time
// (`application/host-bridge/agent-host-runtime.ts`'s `ensureEntryHandle` — that seam was
// documented as missing by `governance/capability/handles.ts`'s own "Known seam for S2.4/S2.13"
// note, which this closes). Distinct from `hasActiveGrant`/`listGrantHolderPrincipalIds` above,
// which answer I14's "does this principal cover this one resource" question for a *known*
// resource; this answers the dual question, "every resource this principal is covered for under
// this resourceType" — there is no fixed resource in hand yet, a Handle's scope is being built
// from scratch.
// -------------------------------------------------------------------------------------------

export interface ActiveGrantResourceScopeQuery {
  readonly principalId: string;
  readonly resourceType: string;
}

/** Every distinct, non-null `resourceId` from `match.principalId`'s active, unexpired grants for
 *  `match.resourceType` — a grant with no `resourceId` (the wildcard-coverage convention,
 *  `CapabilityGrantRow.resourceId`'s own doc comment) is skipped: it covers every resource for
 *  I14 purposes, but there is no single id to add to a Handle's finite `resources[key]` list. */
export async function listActiveGrantResourceScopes(
  client: PoolClient,
  workspaceId: string,
  query: ActiveGrantResourceScopeQuery,
): Promise<readonly string[]> {
  const result = await client.query<{ resource_id: string }>(
    `select distinct resource_id from capability_grants
     where workspace_id = $1
       and principal_id = $2
       and resource_type = $3
       and status = 'active'
       and (expires_at is null or expires_at > now())
       and resource_id is not null`,
    [workspaceId, query.principalId, query.resourceType],
  );
  return result.rows.map((row) => row.resource_id);
}

// -------------------------------------------------------------------------------------------
// Workspace owner — "the workspace owner counts as holding every scope" (this task's own I14
// wording; §5.8 does not otherwise special-case `owner` for approval, but §5.1.1 already frames
// `owner` as the tenant-root role — see application/gateway/authorize.ts's `roleSatisfiesMinRole`
// doc comment for the same "owner is a super-role" reading applied to `minRole`). Only an active
// owner (`disabled_at is null`) counts (R-38): a disabled owner cannot authenticate, so routing
// approvals to one only leaks the request to someone who can no longer decide it.
// -------------------------------------------------------------------------------------------

export async function isWorkspaceOwner(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
): Promise<boolean> {
  const result = await client.query(
    `select 1 from principals
     where workspace_id = $1 and id = $2 and role = 'owner' and disabled_at is null limit 1`,
    [workspaceId, principalId],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function listWorkspaceOwnerPrincipalIds(
  client: PoolClient,
  workspaceId: string,
): Promise<readonly string[]> {
  const result = await client.query<{ id: string }>(
    `select id from principals where workspace_id = $1 and role = 'owner' and disabled_at is null`,
    [workspaceId],
  );
  return result.rows.map((row) => row.id);
}
