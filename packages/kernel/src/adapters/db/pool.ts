import { Pool } from 'pg';
import type { PoolClient, PoolConfig } from 'pg';
import { inTransactionScope } from '../../substrate/tx-external-call/index.js';

/**
 * adapters/db/pool: Postgres connection pool and the `withWorkspace` transaction helper that
 * sets the RLS session variables every governed query relies on (design doc §9.2 RLS predicate,
 * invariant I1; docs/development-tasks.md R2).
 */

/** Thrown when a pool cannot be constructed because no connection string is available. */
export class DatabaseConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseConfigError';
  }
}

/** Thrown when `withWorkspace` is called without both a workspaceId and a principalId. */
export class InvalidWorkspaceContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidWorkspaceContextError';
  }
}

export interface CreatePoolOptions {
  /** Overrides `DATABASE_URL`. Mainly for tests; production code should rely on the env var. */
  connectionString?: string;
  /** Extra `pg` Pool options merged in on top of the connection string. */
  poolConfig?: Omit<PoolConfig, 'connectionString'>;
  /**
   * Receives the errors `pg` raises on behalf of an *idle* pooled client — a backend terminated
   * (`FATAL 57P01`, e.g. a Postgres restart or `drop database … with (force)`), a network
   * partition. `pg` emits them on the Pool's own 'error' event, and an EventEmitter 'error' with
   * no listener is an uncaught exception that kills the process — so `createPool` always installs
   * one. Defaults to `logIdleClientErrorToStderr`; `main()` (index.ts) redirects it to the kernel
   * logger once that exists.
   */
  onIdleClientError?: (err: Error) => void;
  /**
   * Receives the errors `pg` raises on a client that is *checked out* — handed to a caller and
   * not yet released — when its backend ends the connection between two statements: FATAL
   * `25P03` from `idle_in_transaction_session_timeout`, `57P01` from a Postgres restart, a
   * dropped socket. `pg-pool` takes its own idle listener off a client while it is checked out,
   * so without this the client's 'error' has no listener and ends the process (legacy 1069). The
   * caller learns all the same: its next statement on that client rejects, the transaction is
   * gone, and the pool drops the client when it is released. Defaults to
   * `logCheckedOutClientErrorToStderr`; `main()` (index.ts) redirects it to the kernel logger.
   */
  onCheckedOutClientError?: (err: Error) => void;
}

/** The default `onIdleClientError`: one stderr line, deliberately not a silent no-op — an idle
 *  client dying is how a Postgres restart or failover first shows up. */
export function logIdleClientErrorToStderr(err: Error): void {
  process.stderr.write(`adapters/db/pool: idle client error: ${err.message}\n`);
}

/** The default `onCheckedOutClientError`: one stderr line. A checked-out client ended by its
 *  backend is a transaction that was cut — worth seeing, never worth a crash. */
export function logCheckedOutClientErrorToStderr(err: Error): void {
  process.stderr.write(`adapters/db/pool: checked-out client error: ${err.message}\n`);
}

/**
 * The limits of the kernel's own pool (legacy 1069; `createKernelPool`). Each ends only a wait
 * that is already stuck:
 *
 * - `connectionTimeoutMillis`: a caller waits at most 30 s for a connection — a free one when all
 *   are in use, or a new one being opened — and then gets an error instead of waiting forever.
 * - `idle_in_transaction_session_timeout` (sent when the session opens): Postgres ends a session
 *   that sits inside a transaction without running a statement for 5 minutes, which releases the
 *   locks it holds. The longest wait the kernel makes on something else while a transaction is
 *   open is a worker-supervisor call, bounded at 30 s (`DEFAULT_SUPERVISOR_CLIENT_TIMEOUT_MS`); a
 *   transaction idle for ten times that is stuck, not slow. A statement that is running (waiting
 *   on a lock included) is not idle and is not affected.
 *
 * No `statement_timeout` yet: its value waits for real slow-query samples (RS1). The CLIs —
 * migrate, purge, scrub, compact — keep a plain `createPool()` with none of these. The console's
 * `purge_workspace` does run on this pool, but only runs statements inside its transaction, so the
 * idle limit never reaches it; a statement timeout would, and has to leave room for it.
 */
export const KERNEL_POOL_LIMITS = {
  connectionTimeoutMillis: 30_000,
  idle_in_transaction_session_timeout: 300_000,
} as const satisfies Omit<PoolConfig, 'connectionString'>;

/**
 * Builds a `pg` Pool from `DATABASE_URL` (or `options.connectionString`). Throws
 * `DatabaseConfigError` synchronously instead of letting `pg` fall back to its own
 * PG*-env-var defaults, so a missing configuration fails fast and loudly. Always attaches an
 * 'error' listener to the pool (see `CreatePoolOptions.onIdleClientError`) and one to every client
 * while it is checked out (see `CreatePoolOptions.onCheckedOutClientError`).
 */
export function createPool(options: CreatePoolOptions = {}): Pool {
  const connectionString = options.connectionString ?? process.env.DATABASE_URL;
  if (!connectionString) {
    throw new DatabaseConfigError(
      'DATABASE_URL is not set and no connectionString was provided to createPool()',
    );
  }
  const pool = new Pool({ ...options.poolConfig, connectionString });
  pool.on('error', options.onIdleClientError ?? logIdleClientErrorToStderr);
  const onCheckedOutClientError =
    options.onCheckedOutClientError ?? logCheckedOutClientErrorToStderr;
  const checkedOutListener = (err: Error) => onCheckedOutClientError(err);
  pool.on('acquire', (client) => client.on('error', checkedOutListener));
  pool.on('release', (_err, client) => client.removeListener('error', checkedOutListener));
  return pool;
}

/**
 * The kernel's own pool: `createPool` with `KERNEL_POOL_LIMITS`. Only `main()` (index.ts) builds
 * one; every CLI builds a plain `createPool()`, so a migration, a purge or a scrub that holds a
 * transaction open for long is not cut by the kernel's limits.
 */
export function createKernelPool(options: Omit<CreatePoolOptions, 'poolConfig'> = {}): Pool {
  return createPool({ ...options, poolConfig: KERNEL_POOL_LIMITS });
}

export interface WorkspaceContext {
  workspaceId: string;
  principalId: string;
}

export interface WithWorkspaceOptions {
  /**
   * Skip `SET LOCAL ROLE nexttime_app` and stay on the connection's login role for this
   * transaction (design doc S1.1: the compose Postgres login user is a superuser and therefore
   * bypasses RLS). Only for admin/bootstrap operations that must run before RLS can even apply
   * — e.g. creating a workspace before any principal exists in it, or looking a principal up by
   * `api_key_hash` before its workspace is known. Default `false`.
   */
  skipRoleSwitch?: boolean;
}

/**
 * The subset of `pg.Pool` that `withWorkspace` needs. Declared explicitly (rather than
 * requiring the concrete `Pool` class) so unit tests can exercise the transaction/session-var
 * orchestration with a fake pool and client, with no Postgres involved.
 */
export interface PoolLike {
  connect(): Promise<PoolClient>;
}

/**
 * Runs `fn(client)` inside a transaction after setting the two RLS session variables (design
 * doc I1) that every workspace-scoped policy predicate reads:
 *
 *   set_config('app.workspace_id', <workspaceId>, true)
 *   set_config('app.principal_id', <principalId>, true)
 *
 * ...and then, unless `options.skipRoleSwitch` is set, switching the transaction onto the
 * non-login `nexttime_app` role (`SET LOCAL ROLE nexttime_app`) so RLS actually applies —
 * the connection authenticates as a superuser, which would otherwise bypass every policy below
 * (design doc S1.1). A superuser can `SET ROLE` to any role regardless of membership, so this
 * needs no additional grant.
 *
 * The third argument to `set_config` (`is_local = true`) is load-bearing, and so is running the
 * role switch as `SET LOCAL ROLE` rather than plain `SET ROLE`: both scope to the current
 * transaction and are cleared automatically on COMMIT/ROLLBACK. Pool connections are reused
 * across unrelated requests — a session-wide `set_config` or role change would leak one
 * caller's workspace/principal/privilege level into the next request served by the same pooled
 * connection.
 *
 * On any error thrown by `fn` (or by a statement inside the transaction), the transaction is
 * rolled back and the original error is rethrown unchanged.
 */
export async function withWorkspace<T>(
  pool: PoolLike,
  context: WorkspaceContext,
  fn: (client: PoolClient) => Promise<T>,
  options: WithWorkspaceOptions = {},
): Promise<T> {
  if (!context.workspaceId || !context.principalId) {
    throw new InvalidWorkspaceContextError(
      'withWorkspace requires a non-empty workspaceId and principalId',
    );
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("select set_config('app.workspace_id', $1, true)", [context.workspaceId]);
    await client.query("select set_config('app.principal_id', $1, true)", [context.principalId]);
    if (!options.skipRoleSwitch) {
      await client.query('set local role nexttime_app');
    }

    // Legacy 1074: the body runs in the transaction's scope, so a wait on another process
    // inside it is checked (substrate/tx-external-call).
    const result = await inTransactionScope('workspace', () => fn(client));

    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {
      // Best-effort: the connection may already be unusable (e.g. it died mid-transaction).
      // The original error below is what matters to the caller.
    });
    throw err;
  } finally {
    client.release();
  }
}
