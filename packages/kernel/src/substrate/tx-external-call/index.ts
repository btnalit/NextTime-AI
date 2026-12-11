import { AsyncLocalStorage } from 'node:async_hooks';
import diagnosticsChannel from 'node:diagnostics_channel';
import { fileURLToPath } from 'node:url';

/**
 * substrate/tx-external-call (legacy 1074; the rule is docs/kernel-transactions.md): no waiting on
 * another process while a database transaction is open, unless the wait is registered.
 *
 * - The transaction helpers (`withWorkspace`, `withPlatform`) and the three places that open a
 *   transaction by hand (the outbox delivery, the approval expiry, the Turn recovery at startup)
 *   run their body in `inTransactionScope`. The scope closes when the body returns, so work the
 *   body started and did not wait for is not counted against it later.
 * - Every port that reaches another process is wrapped where it enters the application
 *   (`guardExternalPort`, `guardExternalFunction`): the gatekeeper client, the worker-supervisor
 *   client, the fetch used for owner-supplied addresses. Wrapped there, not in the adapters, so a
 *   test's fake client is checked exactly as the real one is. Node's own `fetch` is watched too
 *   (the `undici:request:create` channel), for direct calls such as a health probe.
 * - A call made in an open scope must sit inside `externalCallInTransaction(tier, reason, fn)`.
 *   A registration answers for the transaction it was made in. A transaction that encloses it —
 *   one whose body waits on a nested transaction on another connection — waits on the same call
 *   and needs a registration of its own, made at its own level.
 *   Tier `A` is a wait while the transaction holds a lock another session may want: forbidden by
 *   the rule, registered only until it is rewritten, and the stage-exit condition is that none
 *   is left. Tier `B` is a bounded (≤ 30 s), read-only wait with no such lock: allowed once
 *   registered. The counts of both are pinned in scripts/guards/tx-external-calls-baseline.json
 *   and only go down (scripts/guards/ratchet-shrinks.mjs).
 * - An unregistered call throws `ExternalCallInTransactionError` under
 *   `KERNEL_TX_EXTERNAL_CALL=throw` (the kernel's vitest config sets it); otherwise it is let
 *   through and warned about once per call site, so a path the tests do not reach still shows up
 *   in the log.
 *
 * Which tier a registered call is cannot be checked here (Postgres keeps row locks on the tuples,
 * not in `pg_locks`); the author says it at the call site and the kernel seat reviews it.
 */

export type TxExternalCallTier = 'A' | 'B';

interface TransactionState {
  readonly label: string;
  /** The transaction whose body opened this one (on another connection), if any. */
  readonly parent: TransactionState | undefined;
  open: boolean;
}

interface Registration {
  readonly tier: TxExternalCallTier;
  readonly reason: string;
  /** The innermost transaction open where the call was registered: the one it answers for. */
  readonly scope: TransactionState | undefined;
  /** The registration this one was made inside, if any. */
  readonly outer: Registration | undefined;
}

const transactions = new AsyncLocalStorage<TransactionState>();
const registrations = new AsyncLocalStorage<Registration>();

export const TX_EXTERNAL_CALL_MODE_ENV = 'KERNEL_TX_EXTERNAL_CALL';

/** Runs a transaction's body in its scope. The scope is closed once the body settles, whatever
 *  is still running that it started. A transaction opened inside another one's body (its own
 *  connection, its own locks) answers for its own waits: a registration made outside it does not
 *  cover it, and one made inside it does not cover the transaction around it. */
export async function inTransactionScope<T>(label: string, body: () => Promise<T>): Promise<T> {
  const state: TransactionState = { label, parent: transactions.getStore(), open: true };
  try {
    return await transactions.run(state, body);
  } finally {
    state.open = false;
  }
}

/** Starts work the open transaction does not wait for (a background drain, a fire-and-forget
 *  push), outside its scope, so the work's own external calls are not counted against it. */
export function outsideTransaction<T>(start: () => T): T {
  return transactions.exit(() => registrations.exit(start));
}

/** A registered wait on another process while a transaction is open. `reason` says why the call
 *  cannot move out of the transaction; the tier is the rule's (module doc). It answers for the
 *  innermost transaction open here, and keeps the registrations already made around it. */
export function externalCallInTransaction<T>(
  tier: TxExternalCallTier,
  reason: string,
  call: () => Promise<T>,
): Promise<T> {
  return registrations.run(
    { tier, reason, scope: transactions.getStore(), outer: registrations.getStore() },
    call,
  );
}

export class ExternalCallInTransactionError extends Error {
  readonly target: string;
  readonly transaction: string;
  constructor(target: string, transaction: string, site: string) {
    super(`${violationMessage(target, transaction)} — at ${site}`);
    this.name = 'ExternalCallInTransactionError';
    this.target = target;
    this.transaction = transaction;
  }
}

function violationMessage(target: string, transaction: string): string {
  return `${target} was called while a ${transaction} transaction is open (legacy 1074, docs/kernel-transactions.md): move it after the commit or before the transaction, or register it with externalCallInTransaction`;
}

function throwing(): boolean {
  return process.env[TX_EXTERNAL_CALL_MODE_ENV] === 'throw';
}

/** The first open transaction, from the innermost outwards, that this call would wait in with no
 *  registration of its own. An enclosing transaction waits on its nested one, so the walk goes on
 *  through every one still open; a closed one ends it (the work its body started and did not wait
 *  for is not counted against it, nor against what encloses it). */
function unregisteredOpenTransaction(): TransactionState | undefined {
  const registered = new Set<TransactionState>();
  for (
    let registration = registrations.getStore();
    registration;
    registration = registration.outer
  ) {
    if (registration.scope) registered.add(registration.scope);
  }
  for (let state = transactions.getStore(); state?.open; state = state.parent) {
    if (!registered.has(state)) return state;
  }
  return undefined;
}

let warn: (line: string) => void = (line) => {
  process.emitWarning(line, { code: 'KERNEL_TX_EXTERNAL_CALL' });
};
const warned = new Set<string>();
/** How many distinct call sites are warned about before the rest go unsaid (a bound on the set). */
const WARNED_SITES_CAP = 200;

/** Where the once-per-site warnings go (the composition root points it at the kernel's log). */
export function setExternalCallWarningSink(sink: (line: string) => void): void {
  warn = sink;
}

const THIS_FILE = fileURLToPath(import.meta.url);

/** Stack frames read to find the call site: a direct fetch is seen from inside undici, many frames
 *  below the caller. */
const CALL_SITE_FRAMES = 60;

/** The first stack frame outside this module and the proxies it builds: where the call was made. */
function callSite(): string {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = CALL_SITE_FRAMES;
  const stack = new Error().stack ?? '';
  Error.stackTraceLimit = limit;
  const frames = stack.split('\n').slice(1);
  for (const frame of frames) {
    if (frame.includes(THIS_FILE)) continue;
    if (frame.includes('node:') || frame.includes('node_modules')) continue;
    if (frame.includes('<anonymous>')) continue; // a built-in such as `new Promise`
    return frame.trim().replace(/^at /, '');
  }
  return 'unknown';
}

function warnOnce(target: string, transaction: string): void {
  const site = callSite();
  const key = `${target}|${transaction}|${site}`;
  if (warned.has(key) || warned.size >= WARNED_SITES_CAP) return;
  warned.add(key);
  warn(`${violationMessage(target, transaction)} — at ${site}`);
}

/** The check every wrapped port runs before it calls out. Under `throw` the violation is also
 *  kept (`takeExternalCallViolations`), so a caller that swallows the error — a best-effort stop
 *  in a `try`/`catch` — still fails its test. */
export function checkExternalCall(target: string): void {
  const state = unregisteredOpenTransaction();
  if (!state) return;
  if (throwing()) {
    const error = new ExternalCallInTransactionError(target, state.label, callSite());
    violations.push(error.message);
    throw error;
  }
  warnOnce(target, state.label);
}

const GUARDED = Symbol('txExternalCallGuarded');

/** Wraps a port whose methods reach another process: each method checks first, then calls the
 *  port's own method on the port itself (so class instances with private fields work). Wrapping
 *  twice is a no-op. */
export function guardExternalPort<T extends object>(port: T, name: string): T {
  if ((port as { [GUARDED]?: true })[GUARDED]) return port;
  return new Proxy(port, {
    get(target, property) {
      if (property === GUARDED) return true;
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== 'function') return value;
      const method = value as (...args: unknown[]) => unknown;
      return (...args: unknown[]) => {
        checkExternalCall(`${name}.${String(property)}`);
        return method.apply(target, args);
      };
    },
  });
}

/** `guardExternalPort` for a bare function (a `fetch` implementation). */
export function guardExternalFunction<F extends (...args: never[]) => unknown>(
  fn: F,
  name: string,
): F {
  if ((fn as unknown as { [GUARDED]?: true })[GUARDED]) return fn;
  const guarded = ((...args: Parameters<F>) => {
    checkExternalCall(name);
    return fn(...args);
  }) as unknown as F & { [GUARDED]?: true };
  guarded[GUARDED] = true;
  return guarded;
}

// Under `throw`, every violation since the last read, for the test that made it to fail on (the
// kernel's vitest.setup.ts reads it after each test): a port's, which also threw, and a direct
// fetch's, which could not (below).
const violations: string[] = [];

/** Under `throw`: the unregistered calls made in an open transaction since the last read. */
export function takeExternalCallViolations(): string[] {
  return violations.splice(0, violations.length);
}

// Node's own fetch, for calls that go through no port (a health probe). A channel subscriber
// cannot fail the request, so under `throw` the violation is only kept. Only the method is named:
// an owner-supplied address's path or query can carry a secret, and the warning goes to the
// kernel's log, which an agent can read; the call site says where it was made.

diagnosticsChannel.subscribe('undici:request:create', (message) => {
  const state = unregisteredOpenTransaction();
  if (!state) return;
  const request = (message as { request?: { method?: string } }).request;
  const target = `fetch ${request?.method ?? 'GET'}`;
  if (throwing()) {
    violations.push(`${violationMessage(target, state.label)} — at ${callSite()}`);
    return;
  }
  warnOnce(target, state.label);
});

/** Tests only: forget which sites were warned about. */
export function resetExternalCallWarningsForTests(): void {
  warned.clear();
  violations.length = 0;
}
