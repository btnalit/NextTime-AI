import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PrincipalKind, Role } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import type { PoolLike } from '../../adapters/db/pool.js';
import { withWorkspace } from '../../adapters/db/pool.js';
import {
  type PresentedCredential,
  isPresentedCredentialLive,
  lockIssuingAuthority,
} from '../../governance/capability/index.js';
import { PLATFORM_API_KEY_PREFIX } from '../../governance/redaction/index.js';

/**
 * application/gateway/auth: the human channel — `Authorization: Bearer <API key>` → sha256 →
 * `principals.api_key_hash` → Principal, plus create/reuse a `sessions` row of `kind='web'`
 * (design doc §5.1.1 Session, §9.2; docs/development-tasks.md S1.3, item 1).
 *
 * Placement (see PR body "假设"): `workspaces`/`principals`/`sessions` (migrations/core/
 * 0001_identity.sql) are not claimed by any module in design doc §7.1's module table (that table
 * lists gateway's own state ownership as "无"), yet 0001_identity.sql's own comments twice name
 * "the gateway" as the reader/writer of `api_key_hash` and `sessions` — so this module is, in
 * practice, identity's owner. Placed under `application/` (not `interfaces/`) because it composes
 * a DB read (adapters, allowed from application) with governance/capability's Handle-verification
 * service interface (governance, allowed from application) — exactly the kind of orchestration
 * `application/{chat,task,host-bridge,worker}` already do for their own domains (design doc
 * §7.10's layer table). `interfaces/http` calls this module; it never reaches into substrate or
 * governance directly (depcruise `kernel-interfaces-must-not-reach-into-substrate-directly`).
 *
 * The pre-workspace `api_key_hash` lookup: `withWorkspace()` (adapters/db/pool.ts) requires a
 * non-empty `workspaceId`/`principalId` up front, but at this point neither is known yet — that
 * is the whole reason `api_key_hash` is a globally unique column (0001_identity.sql comment).
 * The fix already established by packages/kernel/src/substrate/invariants.test.ts's
 * `adminInsertWorkspace` (bootstrapping the very first row in a workspace that does not exist
 * yet) is reused here as `withAdminClient`: pass throwaway `randomUUID()` placeholders for both
 * GUCs and `skipRoleSwitch: true`. Since skipping the role switch leaves the connection on the
 * superuser login role — which bypasses RLS unconditionally — those two GUC values are inert;
 * only `skipRoleSwitch` does the actual work of making the global lookup possible.
 */

export interface PrincipalRow {
  readonly workspaceId: string;
  readonly id: string;
  readonly kind: PrincipalKind;
  readonly role: Role;
  readonly displayName: string | null;
}

export interface SessionRow {
  readonly workspaceId: string;
  readonly id: string;
  readonly principalId: string;
  readonly kind: string;
  readonly onBehalfOf: string;
  readonly status: string;
  readonly createdAt: Date;
  readonly expiresAt: Date | null;
}

export interface AuthenticatedHuman {
  readonly principal: PrincipalRow;
  readonly session: SessionRow;
}

/** {@link authenticateHuman}'s result: also the `principals.api_key_hash` the key matched
 *  (legacy 712) — the hash, never the key. */
export interface AuthenticatedApiKeyHuman extends AuthenticatedHuman {
  readonly apiKeyHash: string;
}

interface PrincipalDbRow {
  workspace_id: string;
  id: string;
  kind: string;
  role: string;
  display_name: string | null;
}

interface SessionDbRow {
  workspace_id: string;
  id: string;
  principal_id: string;
  kind: string;
  on_behalf_of: string;
  status: string;
  created_at: Date;
  expires_at: Date | null;
}

function mapPrincipalRow(row: PrincipalDbRow): PrincipalRow {
  return {
    workspaceId: row.workspace_id,
    id: row.id,
    // `kind`/`role` are DB-CHECK-constrained to packages/shared's PrincipalKind/Role value sets
    // (migrations/core/0001_identity.sql) — cast, not re-validated, same convention
    // substrate/graph/sql-store.ts uses for `epistemic_status`.
    kind: row.kind as PrincipalKind,
    role: row.role as Role,
    displayName: row.display_name,
  };
}

function mapSessionRow(row: SessionDbRow): SessionRow {
  return {
    workspaceId: row.workspace_id,
    id: row.id,
    principalId: row.principal_id,
    kind: row.kind,
    onBehalfOf: row.on_behalf_of,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

/** sha256 of the raw API key, hex-encoded — matches `principals.api_key_hash` (never the raw key). */
export function hashApiKey(rawApiKey: string): string {
  return createHash('sha256').update(rawApiKey, 'utf8').digest('hex');
}

const API_KEY_BYTES = 32;

/**
 * Generates a fresh raw API key (S3.11 `create_principal`/`rotate_api_key` reuse — moved out of
 * `cli/bootstrap.ts`'s former private copy, docs/development-tasks.md S3.11 "reuse the bootstrap
 * CLI's key generation + sha256 hashing path ... factor a shared function if needed, no duplicate
 * hashing code"). Never logged; the caller is responsible for returning it to its caller exactly
 * once and storing only `hashApiKey(...)` of it.
 *
 * `ntk_` and 32 random bytes in base64url, 47 characters (legacy 906): the prefix is what every
 * redaction recognises it by (substrate/redaction `PREFIXED_PLATFORM_KEY`), so a key pasted
 * anywhere is hidden without hiding the digests and public keys that share its 43-character tail.
 * Only a key of this shape authenticates ({@link isPlatformApiKeyShape}): one minted before the
 * prefix — the bare 43 characters, which no redaction hides any more — resolves to no Principal.
 */
export function generateApiKey(): string {
  return `${PLATFORM_API_KEY_PREFIX}${randomBytes(API_KEY_BYTES).toString('base64url')}`;
}

/** {@link generateApiKey}'s shape: the prefix, then 32 bytes in base64url without padding. */
const PLATFORM_API_KEY_SHAPE = new RegExp(
  `^${PLATFORM_API_KEY_PREFIX}[A-Za-z0-9_-]{${Math.ceil((API_KEY_BYTES * 4) / 3)}}$`,
);

/**
 * Whether `rawApiKey` has the shape of a key the kernel mints now ({@link generateApiKey}). The
 * one check every raw key passes before it is looked up ({@link lookupPrincipalByApiKey}): a key
 * minted before the `ntk_` prefix (legacy 906) never authenticates, on any route — a key of that
 * shape pasted into a chat or a note is no longer hidden (release.md §3.230), so it must not be
 * worth anything to whoever reads it. Only the hash of a key is stored, so this cannot be told
 * from the database; it is told from the key presented. Every key this accepts is one the
 * redaction hides wherever it is pasted (`PREFIXED_PLATFORM_KEY`; auth.test.ts pins both).
 */
export function isPlatformApiKeyShape(rawApiKey: string): boolean {
  return PLATFORM_API_KEY_SHAPE.test(rawApiKey);
}

/** A key as the kernel minted it before the `ntk_` prefix: the bare 32 bytes in base64url. */
const RETIRED_API_KEY_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/**
 * Whether `token` has the shape of a key minted before the `ntk_` prefix — never a Handle (a
 * compact JWT has two dots). Only to tell its holder why it was refused
 * ({@link RETIRED_API_KEY_MESSAGE}); it is never looked up, whether or not it was ever issued.
 */
export function isRetiredApiKeyShape(token: string): boolean {
  return RETIRED_API_KEY_SHAPE.test(token);
}

/** What a caller presenting a key of the retired shape is told: the shape says nothing secret, and
 *  an integration that stopped working after an upgrade says why in its own log. */
export const RETIRED_API_KEY_MESSAGE =
  "API keys issued before the ntk_ prefix no longer work: a workspace owner rotates a service account's key; a person signs in with a password (a platform administrator can reset it)";

/** The cause of the bearer channel's 401 for a key of the retired shape ({@link
 *  isRetiredApiKeyShape}), so the route answers {@link RETIRED_API_KEY_MESSAGE}. */
export class RetiredApiKeyFormat extends Error {
  constructor() {
    super('API key issued before the ntk_ prefix');
    this.name = 'RetiredApiKeyFormat';
  }
}

/**
 * Runs `fn` on a connection that stays on the superuser login role (RLS bypassed) with no
 * meaningful workspace/principal GUCs set — for lookups that must run before a workspace is
 * known (see this file's module doc). Never for anything but a read of a globally-unique column.
 */
export function withAdminClient<T>(
  pool: PoolLike,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return withWorkspace(pool, { workspaceId: randomUUID(), principalId: randomUUID() }, fn, {
    skipRoleSwitch: true,
  });
}

/**
 * Looks up the Principal a raw API key is issued to. `null`, with no query, for a key not of the
 * shape the kernel mints ({@link isPlatformApiKeyShape}: one minted before the `ntk_` prefix);
 * otherwise the lookup of its hash ({@link lookupPrincipalByApiKeyHash}). The one way a raw key
 * becomes a Principal — the bearer channel ({@link authenticateHuman}) and the console's
 * bind-an-API-key route both come here — so no route can resolve a key without the shape check.
 */
export async function lookupPrincipalByApiKey(
  pool: PoolLike,
  rawApiKey: string,
): Promise<PrincipalRow | null> {
  if (!isPlatformApiKeyShape(rawApiKey)) return null;
  return lookupPrincipalByApiKeyHash(pool, hashApiKey(rawApiKey));
}

/**
 * Looks up a Principal by the sha256 hash of its API key. `null` if no such key is registered —
 * or (S3.11 `disable_principal`) if it is registered but `disabled_at is not null`: a disabled
 * Principal's key must stop authenticating immediately, and this is the one place the human
 * channel resolves a key to a Principal, so excluding it here (rather than checking
 * `disabledAt` after the fact) closes the path with no separate post-hoc check a caller could
 * forget. Not exported: a hash says nothing of the key's shape, so a raw key reaches this only
 * through {@link lookupPrincipalByApiKey}.
 */
async function lookupPrincipalByApiKeyHash(
  pool: PoolLike,
  apiKeyHash: string,
): Promise<PrincipalRow | null> {
  return withAdminClient(pool, async (client) => {
    const result = await client.query<PrincipalDbRow>(
      // P-A1: a disabled platform user (`users.status`) is out on every channel, not only the
      // console cookie — the API key of any of their membership Principals stops authenticating.
      // P-A2: a disabled workspace (`workspaces.status`, `set_workspace_status`) is closed on
      // every channel too — the console path already filters memberships by it
      // (identity/users.ts `authenticateUserInWorkspace`); this is the API-key channel's half.
      `select p.workspace_id, p.id, p.kind, p.role, p.display_name
         from principals p
         join workspaces w on w.id = p.workspace_id
         left join users u on u.id = p.user_id
        where p.api_key_hash = $1 and p.disabled_at is null
          and w.status = 'active'
          and (u.id is null or u.status = 'active')`,
      [apiKeyHash],
    );
    const row = result.rows[0];
    return row ? mapPrincipalRow(row) : null;
  });
}

/**
 * Review 2026-10-02 R-06 (maintainer decision D-05): whether `principalId` is the workspace's only
 * active (`disabled_at is null`) **human** owner — the one "last owner" rule of both planes: the
 * workspace's `set_principal_role`/`disable_principal` (members-handlers.ts) and the platform's
 * `set_membership_role`/`remove_membership` (platform-handlers.ts). A service Principal never
 * counts, whatever its role, so a service owner cannot stand in for the last person. Here, with
 * identity's other rules (this file's module doc), rather than in either handler module, so the
 * platform plane does not import the workspace plane's handlers. Call it from the transaction
 * that is about to demote, disable or remove `principalId`: it takes `for update` on every active
 * human owner row, so two concurrent calls against the same last two owners cannot both observe
 * "2 remain" and both proceed (the second re-reads after the first commits). `false` for a
 * Principal that is not currently an active human owner — demoting or disabling one can never
 * reduce the count. `nexttime_app` holds `update` on `principals` (migrations/core/
 * 0001_identity.sql), which `select ... for update` also requires; the platform plane reaches the
 * rows through 0019's `principals_platform_admin` policy.
 */
export async function isLastActiveHumanOwner(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
): Promise<boolean> {
  const result = await client.query<{ id: string }>(
    `select id from principals
     where workspace_id = $1 and kind = 'human' and role = 'owner' and disabled_at is null
     for update`,
    [workspaceId],
  );
  return result.rows.length === 1 && result.rows[0]?.id === principalId;
}

/** Legacy 245: the workspace's active human owners — the people a member can ask for what only an
 *  owner does — with the name each goes by now: the live `users.display_name` for a linked person,
 *  else the Principal's own column (`list_principals`' rule, members-handlers.ts). "Active human
 *  owner" is `isLastActiveHumanOwner`'s set: `kind = 'human'`, `role = 'owner'`, not disabled. In
 *  the order they became Principals. */
export async function listActiveHumanOwners(
  client: PoolClient,
  workspaceId: string,
): Promise<readonly { readonly principalId: string; readonly displayName: string | null }[]> {
  const result = await client.query<{ id: string; display_name: string | null }>(
    `select p.id, coalesce(u.display_name, p.display_name) as display_name
     from principals p left join users u on u.id = p.user_id
     where p.workspace_id = $1 and p.kind = 'human' and p.role = 'owner' and p.disabled_at is null
     order by p.created_at, p.id`,
    [workspaceId],
  );
  return result.rows.map((row) => ({ principalId: row.id, displayName: row.display_name }));
}

/** The `kind='web'` session `principal` acts in (`on_behalf_of` = the principal itself — a human
 *  always acts on its own behalf, I13), if one is neither revoked nor expired. */
async function readWebSession(
  client: PoolClient,
  principal: PrincipalRow,
): Promise<SessionRow | undefined> {
  const result = await client.query<SessionDbRow>(
    `select workspace_id, id, principal_id, kind, on_behalf_of, status, created_at, expires_at
     from sessions
     where workspace_id = $1 and principal_id = $2 and kind = 'web' and on_behalf_of = $2
       and status <> 'revoked' and (expires_at is null or expires_at > now())
     order by created_at desc, id desc
     limit 1`,
    [principal.workspaceId, principal.id],
  );
  const row = result.rows[0];
  return row && mapSessionRow(row);
}

/**
 * {@link readWebSession}, or a new one. `client` must already be inside a `withWorkspace()`
 * transaction scoped to `principal.workspaceId`.
 */
export async function createOrReuseWebSession(
  client: PoolClient,
  principal: PrincipalRow,
): Promise<SessionRow> {
  const existing = await readWebSession(client, principal);
  if (existing) return existing;

  const inserted = await client.query<SessionDbRow>(
    `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
     values ($1, $2, 'web', $2, 'active')
     returning workspace_id, id, principal_id, kind, on_behalf_of, status, created_at, expires_at`,
    [principal.workspaceId, principal.id],
  );
  const row = inserted.rows[0];
  if (row === undefined) {
    throw new Error('createOrReuseWebSession: INSERT ... RETURNING produced no row');
  }
  return mapSessionRow(row);
}

/**
 * The `web` session of a caller who signed in with `credential`: the one there is, or a new one.
 *
 * A new one is opened only while the credential still stands and the Principal is not disabled,
 * read under the authority locks (governance 0043). Taking a person's access back revokes every
 * session of theirs under the same locks, so one opened here is either revoked with the others or
 * not opened at all, never left as a session from after the revocation (legacy 1192: what was sent
 * in a session that is not revoked may start). `null`: no longer so.
 */
export async function openWebSession(
  pool: PoolLike,
  principal: PrincipalRow,
  credential: PresentedCredential,
): Promise<SessionRow | null> {
  const { workspaceId, id: principalId } = principal;
  return withWorkspace(pool, { workspaceId, principalId }, async (client) => {
    const existing = await readWebSession(client, principal);
    if (existing) return existing;
    await lockIssuingAuthority(client, workspaceId, principalId);
    const active = await client.query(
      'select 1 from principals where workspace_id = $1 and id = $2 and disabled_at is null',
      [workspaceId, principalId],
    );
    if (active.rows.length === 0) return null;
    if (!(await isPresentedCredentialLive(client, workspaceId, credential))) return null;
    return createOrReuseWebSession(client, principal);
  });
}

/**
 * The human channel: looks up the Principal `rawApiKey` is issued to ({@link
 * lookupPrincipalByApiKey}, admin path), then creates/reuses its `web` Session
 * ({@link openWebSession}). Returns `null` — never throws — when no Principal has this key (any
 * more), or the token is not of a key's shape (a Handle JWT, a key minted before the `ntk_` prefix), so
 * the caller (resolve-caller.ts) can fall through to the Handle channel before deciding the whole
 * Bearer token is unauthenticated.
 */
export async function authenticateHuman(
  pool: PoolLike,
  rawApiKey: string,
): Promise<AuthenticatedApiKeyHuman | null> {
  const principal = await lookupPrincipalByApiKey(pool, rawApiKey);
  if (!principal) return null;
  const apiKeyHash = hashApiKey(rawApiKey);

  const session = await openWebSession(pool, principal, {
    kind: 'api_key',
    principalId: principal.id,
    apiKeyHash,
  });
  return session && { principal, session, apiKeyHash };
}

/**
 * S4.1 (design doc §7.11 "工作区上下文按请求给"): the console-session channel's equivalent of
 * {@link lookupPrincipalByApiKeyHash} — resolves the human Principal that is `userId`'s
 * membership in `workspaceId` (`principals.user_id`, migration 0019). Admin path for the same
 * reason as the API-key lookup (the workspace GUC cannot be trusted before the membership is
 * confirmed), pinned to one (workspace, user) pair by the `principals_workspace_user_key` unique
 * index. `null` when the user has no membership there, the Principal is disabled, or the
 * workspace itself is `disabled` (0019 `workspaces.status`) — all three read as "no access".
 */
export async function lookupMembershipPrincipal(
  pool: PoolLike,
  ref: { readonly userId: string; readonly workspaceId: string },
): Promise<PrincipalRow | null> {
  return withAdminClient(pool, async (client) => {
    // S8 W4 (audit S15 "同一个人三个名字"): `coalesce(u.display_name, p.display_name)` — same fix
    // as `members-handlers.ts`'s `PRINCIPAL_DETAIL_COLUMNS` (that file's own doc comment), applied
    // here too since this is what feeds `caller.principal.displayName` (dispatch.ts) for every
    // cookie-session call, including `get_workspace`'s `caller` field the Sidebar/`useWorkspaceIdentity`
    // read — without it, the two would disagree whenever a user renamed themselves after joining.
    const result = await client.query<PrincipalDbRow>(
      `select p.workspace_id, p.id, p.kind, p.role, coalesce(u.display_name, p.display_name) as display_name
         from principals p
         join workspaces w on w.id = p.workspace_id
         left join users u on u.id = p.user_id
        where p.workspace_id = $1
          and p.user_id = $2
          and p.kind = 'human'
          and p.disabled_at is null
          and w.status = 'active'`,
      [ref.workspaceId, ref.userId],
    );
    const row = result.rows[0];
    return row ? mapPrincipalRow(row) : null;
  });
}

/**
 * The console-session channel's counterpart of {@link authenticateHuman}: membership Principal
 * (above) + its create-or-reused `web` Session, so the rest of the gateway sees exactly the same
 * `AuthenticatedHuman` an API key would have produced. `null` = no membership; a `null` session =
 * the console session or the membership was taken back since it was read ({@link openWebSession}).
 */
export async function authenticateUserInWorkspace(
  pool: PoolLike,
  ref: {
    readonly userId: string;
    readonly consoleSessionId: string;
    readonly workspaceId: string;
  },
): Promise<{ readonly principal: PrincipalRow; readonly session: SessionRow | null } | null> {
  const principal = await lookupMembershipPrincipal(pool, ref);
  if (!principal) return null;
  const { userId, consoleSessionId } = ref;
  const session = await openWebSession(pool, principal, {
    kind: 'console_session',
    userId,
    consoleSessionId,
  });
  return { principal, session };
}
