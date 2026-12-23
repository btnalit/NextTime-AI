import { randomBytes } from 'node:crypto';
import pg, { type Pool, type PoolClient } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PoolLike } from './adapters/db/pool.js';
import {
  invariantMetricsForHandlersForTests,
  setInvariantMetricsForHandlers,
} from './application/gateway/platform-state-handlers.js';
import { OutboxDispatcher } from './application/outbox/index.js';
import type { BackgroundServices } from './index.js';
import {
  DEFAULT_OUTBOX_PRUNE_DAYS,
  DEFAULT_OUTBOX_PRUNE_INTERVAL_MS,
  OUTBOX_PRUNE_INITIAL_DELAY_MS,
  createBackgroundServices,
  createInvariantMetricsStore,
  createServer,
  parseNonNegativeIntEnvVar,
  parsePositiveIntEnvVar,
  startBackgroundServicesOrExit,
} from './index.js';
import { deriveInternalCredential } from './interfaces/internal-auth/index.js';
import { SYSTEM_ACTING_CONTEXT, currentActingContext } from './substrate/audit/index.js';
import { currentCorrelationId } from './substrate/correlation/index.js';

/** The internal-plane root every server below is built with. Generated per run — never a literal
 *  that could look like a real credential. */
const INTERNAL_TOKEN = randomBytes(32).toString('hex');
/** llm-proxy's credential (R-03): every `/internal/*` route these tests call is one of llm-proxy's,
 *  and the root itself is refused there. */
const internalHeaders = {
  authorization: `Bearer ${deriveInternalCredential(INTERNAL_TOKEN, 'llm-proxy')}`,
};
const UNAUTHORIZED = { ok: false, error: { code: 'unauthorized', message: 'unauthorized' } };

/** A pool that throws if ever connected to — proves a route never touches the database. */
const unusedPool: PoolLike = {
  connect(): Promise<PoolClient> {
    throw new Error('unusedPool: connect() should not have been called');
  },
};

// Leftover 87: `createServer`'s request id is the correlation id, and from `preHandler` on it is
// the async context every handler (and what it awaits — audit, gate / supervisor clients) sees.
describe('createServer — correlation context (leftover 87)', () => {
  function serverWithProbe() {
    const app = createServer({ pool: unusedPool });
    app.post('/probe-correlation', async (request) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return { id: request.id, context: currentCorrelationId(), body: request.body };
    });
    return app;
  }

  it('a POST handler (body parsed) sees the inbound id as its async context, after an await', async () => {
    const response = await serverWithProbe().inject({
      method: 'POST',
      url: '/probe-correlation',
      headers: { 'x-correlation-id': 'turn-aaaa-bbbb-cccc' },
      payload: { hello: 'world' },
    });
    expect(response.json()).toEqual({
      id: 'turn-aaaa-bbbb-cccc',
      context: 'turn-aaaa-bbbb-cccc',
      body: { hello: 'world' },
    });
    expect(response.headers['x-correlation-id']).toBe('turn-aaaa-bbbb-cccc');
  });

  it('an invalid inbound id is replaced by a minted one, which is also the context', async () => {
    const response = await serverWithProbe().inject({
      method: 'POST',
      url: '/probe-correlation',
      headers: { 'x-correlation-id': 'has spaces' },
      payload: {},
    });
    const body = response.json() as { id: string; context: string };
    expect(body.id).not.toBe('has spaces');
    expect(body.context).toBe(body.id);
    expect(response.headers['x-correlation-id']).toBe(body.id);
  });

  it('no context leaks outside a request', () => {
    expect(currentCorrelationId()).toBeUndefined();
  });
});

// Legacy 241: V8's own JSON.parse message quotes a slice of the input (`Unexpected token … "…" is
// not valid JSON`), so a malformed body carrying a credential would land in the 4xx log line —
// and the kernel's logs are readable through the docker gate's `container.logs_tail`. The kernel
// keeps Fastify's default JSON parser, which answers and logs the fixed
// FST_ERR_CTP_INVALID_JSON_BODY / FST_ERR_CTP_EMPTY_JSON_BODY instead and drops the parse error.
// These cases pin that, so a Fastify upgrade or a custom parser that brings V8's message back fails
// here.
describe('createServer — a malformed JSON body stays out of the log (legacy 241)', () => {
  /** A synthetic credential, short enough that V8's message would quote all of it: the message
   *  quotes the whole input when it is short, else about ten characters either side of the error. */
  const SECRET = 'zqxjwvk';

  function serverWithCapturedLog() {
    const lines: string[] = [];
    const app = createServer(
      { pool: unusedPool },
      { logger: { level: 'info', stream: { write: (line: string) => lines.push(line) } } },
    );
    return { app, lines };
  }

  const bodies: readonly (readonly [string, string, string])[] = [
    ['a bare credential', `{"apiKey":${SECRET}}`, 'FST_ERR_CTP_INVALID_JSON_BODY'],
    [
      'a stray token right before the credential, deep in the body',
      `{"note":"${'n'.repeat(200)}","password": x"${SECRET}"}`,
      'FST_ERR_CTP_INVALID_JSON_BODY',
    ],
    ['nothing but the credential', SECRET, 'FST_ERR_CTP_INVALID_JSON_BODY'],
    ['cut off after the credential', `{"apiKey":"${SECRET}",`, 'FST_ERR_CTP_INVALID_JSON_BODY'],
    ['a prototype key', `{"__proto__":{"key":"${SECRET}"}}`, 'FST_ERR_CTP_INVALID_JSON_BODY'],
    ['empty', '', 'FST_ERR_CTP_EMPTY_JSON_BODY'],
  ];

  for (const url of ['/api/cap/list_tasks', '/api/auth/login']) {
    for (const [name, payload, code] of bodies) {
      it(`POST ${url}, body ${name}: 400 ${code}, and neither the log nor the reply quotes it`, async () => {
        const { app, lines } = serverWithCapturedLog();
        const response = await app.inject({
          method: 'POST',
          url,
          headers: { 'content-type': 'application/json' },
          payload,
        });
        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({ code });
        expect(response.body).not.toContain(SECRET);
        // The refusal is logged — so the assertion below reads a real 4xx line, not silence.
        const refusals = lines
          .map((line) => JSON.parse(line) as { err?: { code?: string } })
          .filter((entry) => entry.err?.code === code);
        expect(refusals).toHaveLength(1);
        expect(lines.join('')).not.toContain(SECRET);
        await app.close();
      });
    }
  }
});

// Legacy P3 (#1774 credentials review): a database error's `detail`, `where` and `internalQuery`
// quote the failing row or statement with its values, and pino's own `err` serializer copies them
// into the line; the kernel's log is readable through the docker gate's `container.logs_tail`.
// access-log.test.ts covers `loggedError` itself; this pins that the kernel's own logger uses it.
describe('createServer — a database error logged by the kernel keeps no value of its row (#1774 P3)', () => {
  const SECRET = 'zqxjwvkpmbtr';

  it("app.log.error(err) keeps the error's code and table and none of its detail, where or internalQuery", async () => {
    const lines: string[] = [];
    const app = createServer(
      { pool: unusedPool },
      { logger: { level: 'info', stream: { write: (line: string) => lines.push(line) } } },
    );
    const error = Object.assign(
      new pg.DatabaseError(
        'duplicate key value violates unique constraint "attachments_pkey"',
        0,
        'error',
      ),
      {
        code: '23505',
        table: 'attachments',
        constraint: 'attachments_pkey',
        detail: `Key (filename)=(${SECRET}.txt) already exists.`,
        where: `SQL statement "UPDATE attachments SET filename = '${SECRET}.txt'"`,
        internalQuery: `UPDATE attachments SET filename = '${SECRET}.txt'`,
      },
    );
    app.log.error(error);
    await app.close();
    const logged = lines
      .map((line) => JSON.parse(line) as { err?: Record<string, unknown> })
      .filter((entry) => entry.err !== undefined);
    expect(logged).toHaveLength(1);
    expect(logged[0]?.err).toMatchObject({
      code: '23505',
      table: 'attachments',
      constraint: 'attachments_pkey',
    });
    expect(lines.join('')).not.toContain(SECRET);
  });
});

// #1731 (credentials seat, P1): Fastify logs `req.url` whole — the `incoming request` line comes
// before any route, hook or check, and its 404 writes the URL into the message — and the kernel's
// log is readable through the docker gate's `container.logs_tail`. A query carries free text (an
// upload's file name, the Explorer's search), so the access log keeps the path and each
// parameter's name, never a value (interfaces/http/access-log.ts). The refused upload with a
// person signed in (400 credentials_in_text) is attachment-route.integration.test.ts's.
describe('createServer — a query value stays out of the access log (#1731)', () => {
  /** A synthetic credential: what a file name pasted from a config would hold. */
  const SECRET = 'zqxjwvkpmbtr';

  function serverWithCapturedLog() {
    const lines: string[] = [];
    const app = createServer(
      { pool: unusedPool },
      { logger: { level: 'info', stream: { write: (line: string) => lines.push(line) } } },
    );
    const entries = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    return { app, lines, entries };
  }

  const cases: readonly (readonly [string, 'GET' | 'POST' | 'PUT', string, number, string])[] = [
    [
      'an upload with no one signed in',
      'POST',
      `/api/attachments?chatId=00000000-0000-4000-8000-000000000000&filename=password%3D${SECRET}.txt`,
      401,
      '/api/attachments?chatId=REDACTED&filename=REDACTED',
    ],
    [
      'a route that ignores its query',
      'GET',
      `/api/health?search=${SECRET}&limit=5`,
      200,
      '/api/health?search=REDACTED&limit=REDACTED',
    ],
    [
      'an unknown route',
      'PUT',
      `/api/attachments?filename=${SECRET}.txt#${SECRET}`,
      404,
      '/api/attachments?filename=REDACTED',
    ],
  ];

  for (const [name, method, url, status, kept] of cases) {
    it(`${name}: ${status}, and the log keeps ${kept}`, async () => {
      const { app, lines, entries } = serverWithCapturedLog();
      const response = await app.inject({
        method,
        url,
        headers: { 'content-type': 'application/octet-stream' },
        payload: method === 'GET' ? undefined : 'x',
      });
      expect(response.statusCode).toBe(status);
      // A real line names the request — so the assertion below reads it, not silence.
      const incoming = entries().filter((entry) => entry.msg === 'incoming request');
      expect(incoming).toHaveLength(1);
      expect((incoming[0]?.req as { url?: string }).url).toBe(kept);
      if (status === 404) {
        expect(entries().map((entry) => entry.msg)).toContain(`Route ${method}:${kept} not found`);
      }
      expect(lines.join('')).not.toContain(SECRET);
      await app.close();
    });
  }
});

describe('GET /api/health', () => {
  it('responds with status ok, with no database access', async () => {
    const app = createServer({ pool: unusedPool });

    const response = await app.inject({ method: 'GET', url: '/api/health' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
  });

  // Startup fail-fast followup (docs/development-tasks.md "the health endpoint must not report ok
  // before background services are up").
  it('with isBackgroundReady omitted, still reports ok — a test exercising only the HTTP surface must not depend on background services', async () => {
    const app = createServer({ pool: unusedPool }, {});

    const response = await app.inject({ method: 'GET', url: '/api/health' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
  });

  it('with isBackgroundReady() === false, reports 503 {status:"starting"}, not ok', async () => {
    const app = createServer({ pool: unusedPool }, { isBackgroundReady: () => false });

    const response = await app.inject({ method: 'GET', url: '/api/health' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'starting' });
  });

  it('with isBackgroundReady() === true, reports 200 ok', async () => {
    const app = createServer({ pool: unusedPool }, { isBackgroundReady: () => true });

    const response = await app.inject({ method: 'GET', url: '/api/health' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
  });
});

// Startup fail-fast followup (docs/development-tasks.md, "found by the web e2e workflow"): a
// throwing startup recovery scan (e.g. a missing migration — "relation ... does not exist")
// previously left `main()` logging the error and silently continuing to serve traffic with the
// outbox dispatcher never started. `startBackgroundServicesOrExit` is the extracted, injectable
// wrapper `main()` now calls instead of awaiting `background.start()` directly.
describe('startBackgroundServicesOrExit — startup fail-fast (docs/development-tasks.md)', () => {
  it('a throwing recovery/background-start function logs fatal, stops the background services, and exits(1) — never rethrows', async () => {
    const startError = new Error('relation "chat_turns" does not exist');
    const stop = vi.fn();
    const throwingBackground: Pick<BackgroundServices, 'start' | 'stop'> = {
      start: vi.fn().mockRejectedValue(startError),
      stop,
    };
    const fatal = vi.fn();
    const exit = vi.fn();

    await startBackgroundServicesOrExit(throwingBackground, { fatal }, exit);

    expect(fatal).toHaveBeenCalledTimes(1);
    expect(fatal.mock.calls[0]?.[0]).toMatchObject({ err: startError });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('a successful background.start() logs nothing and never exits', async () => {
    const start = vi.fn().mockResolvedValue(undefined);
    const stop = vi.fn();
    const succeedingBackground: Pick<BackgroundServices, 'start' | 'stop'> = { start, stop };
    const fatal = vi.fn();
    const exit = vi.fn();

    await startBackgroundServicesOrExit(succeedingBackground, { fatal }, exit);

    expect(start).toHaveBeenCalledTimes(1);
    expect(fatal).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });
});

describe('/internal/* routes are wired into the composition root (S1.7 → main)', () => {
  it('GET /internal/handle-revocations answers through the injected lister, no database access', async () => {
    const now = new Date().toISOString();
    const app = createServer(
      { pool: unusedPool, listRevokedSince: async () => ({ revoked: [], now }) },
      { internalAuth: { token: INTERNAL_TOKEN } },
    );

    const response = await app.inject({
      method: 'GET',
      url: '/internal/handle-revocations',
      headers: internalHeaders,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ revoked: [], now, hasMore: false });
  });

  it('POST /internal/llm-usage rejects a malformed batch with 400 before touching the database', async () => {
    const app = createServer({ pool: unusedPool }, { internalAuth: { token: INTERNAL_TOKEN } });

    const response = await app.inject({
      method: 'POST',
      url: '/internal/llm-usage',
      headers: internalHeaders,
      payload: { not: 'an array' },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ ok: false, error: { code: 'invalid_body' } });
  });
});

// P2-9 fix: `Number(env)` on an unvalidated env var silently becomes `NaN`, which turns a
// reaper's deadline math / `setInterval` cadence into a tight loop instead of a startup error.
describe('parsePositiveIntEnvVar', () => {
  it('returns undefined when the env var is unset', () => {
    expect(parsePositiveIntEnvVar('X', undefined)).toBeUndefined();
  });

  it('parses a valid positive integer string', () => {
    expect(parsePositiveIntEnvVar('X', '5000')).toBe(5000);
  });

  it('throws on a non-numeric value', () => {
    expect(() => parsePositiveIntEnvVar('X', 'not-a-number')).toThrow(/X="not-a-number"/);
  });

  it('throws on an empty string', () => {
    expect(() => parsePositiveIntEnvVar('X', '')).toThrow();
  });

  it('throws on zero', () => {
    expect(() => parsePositiveIntEnvVar('X', '0')).toThrow();
  });

  it('throws on a negative number', () => {
    expect(() => parsePositiveIntEnvVar('X', '-100')).toThrow();
  });

  it('throws on Infinity', () => {
    expect(() => parsePositiveIntEnvVar('X', 'Infinity')).toThrow();
  });
});

describe('the internal plane is behind the shared-secret guard (fix/internal-plane-auth)', () => {
  const listRevokedSince = async () => ({ revoked: [], now: new Date().toISOString() });

  it('401s GET /internal/handle-revocations without an Authorization header, never reaching the lister', async () => {
    let listerCalls = 0;
    const app = createServer(
      {
        pool: unusedPool,
        listRevokedSince: async () => {
          listerCalls += 1;
          return listRevokedSince();
        },
      },
      { internalAuth: { token: INTERNAL_TOKEN } },
    );

    const response = await app.inject({ method: 'GET', url: '/internal/handle-revocations' });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(UNAUTHORIZED);
    expect(listerCalls).toBe(0);
  });

  it('401s with a wrong token and does not echo either token', async () => {
    const app = createServer(
      { pool: unusedPool, listRevokedSince },
      { internalAuth: { token: INTERNAL_TOKEN } },
    );
    const wrong = randomBytes(32).toString('hex');

    const response = await app.inject({
      method: 'GET',
      url: '/internal/handle-revocations',
      headers: { authorization: `Bearer ${wrong}` },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(UNAUTHORIZED);
    expect(response.body).not.toContain(wrong);
    expect(response.body).not.toContain(INTERNAL_TOKEN);
  });

  it('401s every internal route, including POST /internal/llm-usage and /internal/egress, before body validation', async () => {
    const app = createServer({ pool: unusedPool }, { internalAuth: { token: INTERNAL_TOKEN } });

    for (const url of ['/internal/llm-usage', '/internal/egress']) {
      const response = await app.inject({ method: 'POST', url, payload: { not: 'valid' } });
      expect(response.statusCode, url).toBe(401);
      expect(response.json()).toEqual(UNAUTHORIZED);
    }
  });

  it('rejects a peer inside NEXTTIME_SUBNET_WORKERS even with the right token, and accepts the same request from elsewhere', async () => {
    const app = createServer(
      { pool: unusedPool, listRevokedSince },
      { internalAuth: { token: INTERNAL_TOKEN, workersSubnet: '203.0.113.0/24' } },
    );

    const fromWorker = await app.inject({
      method: 'GET',
      url: '/internal/handle-revocations',
      headers: internalHeaders,
      remoteAddress: '203.0.113.9',
    });
    expect(fromWorker.statusCode).toBe(401);
    expect(fromWorker.json()).toEqual(UNAUTHORIZED);

    const fromControl = await app.inject({
      method: 'GET',
      url: '/internal/handle-revocations',
      headers: internalHeaders,
      remoteAddress: '198.51.100.9',
    });
    expect(fromControl.statusCode).toBe(200);
  });

  it('R-03: refuses the root and another service’s credential on an llm-proxy route; every registered /internal/ route has an allow-list entry (createServer would not build otherwise)', async () => {
    const app = createServer(
      { pool: unusedPool, listRevokedSince },
      { internalAuth: { token: INTERNAL_TOKEN } },
    );
    await app.ready();

    for (const presented of [
      INTERNAL_TOKEN,
      deriveInternalCredential(INTERNAL_TOKEN, 'gate'),
      deriveInternalCredential(INTERNAL_TOKEN, 'agent-host'),
    ]) {
      const response = await app.inject({
        method: 'GET',
        url: '/internal/handle-revocations',
        headers: { authorization: `Bearer ${presented}` },
      });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual(UNAUTHORIZED);
    }
  });

  it('is fail-closed when createServer is given no internalAuth: 401 even with a token', async () => {
    const app = createServer({ pool: unusedPool, listRevokedSince });

    const response = await app.inject({
      method: 'GET',
      url: '/internal/handle-revocations',
      headers: internalHeaders,
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(UNAUTHORIZED);
  });

  it('leaves the capability API and health check untouched (no internal token required or consulted)', async () => {
    const app = createServer({ pool: unusedPool }, { internalAuth: { token: INTERNAL_TOKEN } });

    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: 'ok' });

    // /api/cap/* keeps its own (Handle / API-key) 401 for a missing Authorization header — the
    // guard's body shape is never what answers here (capability-route.ts owns this response).
    const cap = await app.inject({ method: 'POST', url: '/api/cap/get_object', payload: {} });
    expect(cap.statusCode).toBe(401);
    expect(cap.headers['www-authenticate']).toBeUndefined();
  });
});

describe('parseNonNegativeIntEnvVar', () => {
  it('returns undefined when the env var is unset', () => {
    expect(parseNonNegativeIntEnvVar('X', undefined)).toBeUndefined();
  });

  it('accepts 0 (the OUTBOX_PRUNE_DAYS "disable" sentinel)', () => {
    expect(parseNonNegativeIntEnvVar('X', '0')).toBe(0);
  });

  it('parses a valid positive integer string', () => {
    expect(parseNonNegativeIntEnvVar('X', '7')).toBe(7);
  });

  it('throws on a negative number', () => {
    expect(() => parseNonNegativeIntEnvVar('X', '-1')).toThrow(/not a non-negative/);
  });

  it('throws on a non-numeric value', () => {
    expect(() => parseNonNegativeIntEnvVar('X', 'nope')).toThrow(/not a non-negative/);
  });
});

/**
 * `createBackgroundServices`'s outbox-prune loop (fix/invoke-worker-wait-and-outbox-prune) — unit
 * tests (fake `pg` pool, no Postgres; `vi.useFakeTimers()`), mirroring
 * `application/outbox/dispatcher.test.ts`'s own `OutboxDispatcher.start/stop` fake-timer style.
 * `OutboxDispatcher.prototype.pruneDispatched` is spied directly (rather than emulating its own
 * `delete from outbox` SQL a second time here — already covered by dispatcher.test.ts) so these
 * tests exercise only what this file itself adds: the scheduling (initial delay, interval,
 * `outboxPruneDays:0` disables, `onOutboxPruneComplete`/`onOutboxPruneError`, `stop()` clears both
 * timers).
 */
describe('createBackgroundServices: outbox-prune loop', () => {
  /** Supports exactly what start() itself queries: the one query `interruptStaleRunningTurns` (its
   *  own synchronous recovery scan, application/chat/recovery.ts) issues — see recovery.test.ts's
   *  own identical fake pool — and, before it, the list of workspaces whose platform ontology is
   *  brought up to date (legacy 530), here none. Nothing else in createBackgroundServices()/start() queries the pool eagerly:
   *  every other reaper here only queries from inside its own setInterval tick, none of which
   *  this suite ever advances into. */
  function createRecoveryOnlyFakePool(): { pool: Pool; queries: string[] } {
    const queries: string[] = [];
    const client = {
      query: vi.fn(async (text: string) => {
        const t = text.trim();
        queries.push(t.split('\n')[0] ?? t);
        if (t === 'BEGIN' || t === 'COMMIT' || t === 'ROLLBACK') return { rows: [], rowCount: 0 };
        if (t.startsWith('update activities')) return { rows: [], rowCount: 0 };
        throw new Error(`unexpected query against fake pool: ${t}`);
      }),
      release: vi.fn(),
    };
    const pool = {
      connect: vi.fn(async () => client as unknown as PoolClient),
      query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    };
    return { pool: pool as unknown as Pool, queries };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    // Spies first: a `setTimeout` / `setInterval` spied while the fake clock was installed would
    // otherwise be "restored" to the fake clock's function after `useRealTimers`, and every later
    // test in this file would get timers that never fire.
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('runs the first prune tick after OUTBOX_PRUNE_INITIAL_DELAY_MS (not a full interval), with the default days, then schedules the recurring tick at the default interval', async () => {
    const { pool } = createRecoveryOnlyFakePool();
    const pruneSpy = vi.spyOn(OutboxDispatcher.prototype, 'pruneDispatched').mockResolvedValue(3);
    // The recurring interval's own delay is asserted directly off the `setInterval` call rather
    // than by actually waiting out a real DEFAULT_OUTBOX_PRUNE_INTERVAL_MS (6h) of fake time —
    // doing that would also have to step through every other reaper's own faster timer in this
    // file (the outbox dispatcher's 200ms poll alone is 100k+ firings over 6h), which is correct
    // but far too slow for a unit test.
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const background = createBackgroundServices({ pool, kind: 'fake' });

    await background.start();
    expect(pruneSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(9_999);
    expect(pruneSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(pruneSpy).toHaveBeenCalledTimes(1);
    expect(pruneSpy).toHaveBeenCalledWith(DEFAULT_OUTBOX_PRUNE_DAYS);

    const pruneIntervalCall = setIntervalSpy.mock.calls.find(
      ([, delay]) => delay === DEFAULT_OUTBOX_PRUNE_INTERVAL_MS,
    );
    expect(pruneIntervalCall).toBeDefined();

    background.stop();
  });

  it('respects custom outboxPruneDays/outboxPruneIntervalMs', async () => {
    const { pool } = createRecoveryOnlyFakePool();
    const pruneSpy = vi.spyOn(OutboxDispatcher.prototype, 'pruneDispatched').mockResolvedValue(0);
    const background = createBackgroundServices({
      pool,
      kind: 'fake',
      outboxPruneDays: 30,
      outboxPruneIntervalMs: 60_000,
    });

    await background.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pruneSpy).toHaveBeenCalledTimes(1);
    expect(pruneSpy).toHaveBeenCalledWith(30);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(pruneSpy).toHaveBeenCalledTimes(2);

    background.stop();
  });

  it('outboxPruneDays: 0 disables the prune loop entirely — no setTimeout is ever scheduled for it', async () => {
    const { pool } = createRecoveryOnlyFakePool();
    const pruneSpy = vi.spyOn(OutboxDispatcher.prototype, 'pruneDispatched').mockResolvedValue(0);
    // `setTimeout` (as opposed to `setInterval`) is used nowhere else in `createBackgroundServices`
    // — only the outbox-prune loop's own initial delay and (S3.8) the invariant-check loop's own
    // initial delay — so its total absence, with the latter also opted out via
    // `invariantCheckIntervalMs: 0`, proves the prune loop's timer never started, with no need to
    // advance fake time at all (let alone the 7 real days that would otherwise have to elapse to
    // be sure nothing was merely scheduled far in the future — which would also drag every other
    // reaper's own faster timer through that same span, the same cost this suite's other
    // rewritten test avoids).
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const background = createBackgroundServices({
      pool,
      kind: 'fake',
      outboxPruneDays: 0,
      invariantCheckIntervalMs: 0,
    });

    await background.start();

    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(pruneSpy).not.toHaveBeenCalled();
    background.stop();
  });

  it('calls onOutboxPruneComplete with { deleted } after a successful tick', async () => {
    const { pool } = createRecoveryOnlyFakePool();
    vi.spyOn(OutboxDispatcher.prototype, 'pruneDispatched').mockResolvedValue(5);
    const onOutboxPruneComplete = vi.fn();
    const background = createBackgroundServices({ pool, kind: 'fake', onOutboxPruneComplete });

    await background.start();
    await vi.advanceTimersByTimeAsync(OUTBOX_PRUNE_INITIAL_DELAY_MS);

    expect(onOutboxPruneComplete).toHaveBeenCalledTimes(1);
    expect(onOutboxPruneComplete).toHaveBeenCalledWith({ deleted: 5 });
    background.stop();
  });

  it('routes a rejected pruneDispatched to onOutboxPruneError instead of an unhandled rejection', async () => {
    const { pool } = createRecoveryOnlyFakePool();
    const boom = new Error('boom');
    vi.spyOn(OutboxDispatcher.prototype, 'pruneDispatched').mockRejectedValue(boom);
    const onOutboxPruneError = vi.fn();
    const onOutboxPruneComplete = vi.fn();
    const background = createBackgroundServices({
      pool,
      kind: 'fake',
      onOutboxPruneError,
      onOutboxPruneComplete,
    });

    await background.start();
    await vi.advanceTimersByTimeAsync(OUTBOX_PRUNE_INITIAL_DELAY_MS);

    expect(onOutboxPruneError).toHaveBeenCalledTimes(1);
    expect(onOutboxPruneError).toHaveBeenCalledWith(boom);
    expect(onOutboxPruneComplete).not.toHaveBeenCalled();
    background.stop();
  });

  it('stop() clears both the initial-delay timer and the interval timer', async () => {
    const { pool } = createRecoveryOnlyFakePool();
    const pruneSpy = vi.spyOn(OutboxDispatcher.prototype, 'pruneDispatched').mockResolvedValue(0);
    const background = createBackgroundServices({ pool, kind: 'fake' });

    // Case A: stop() before the initial delay even fires.
    await background.start();
    background.stop();
    await vi.advanceTimersByTimeAsync(DEFAULT_OUTBOX_PRUNE_INTERVAL_MS * 2);
    expect(pruneSpy).not.toHaveBeenCalled();

    // Case B: stop() after the first tick — the recurring interval must not fire either.
    pruneSpy.mockClear();
    const background2 = createBackgroundServices({ pool, kind: 'fake' });
    await background2.start();
    await vi.advanceTimersByTimeAsync(OUTBOX_PRUNE_INITIAL_DELAY_MS);
    expect(pruneSpy).toHaveBeenCalledTimes(1);
    background2.stop();
    await vi.advanceTimersByTimeAsync(DEFAULT_OUTBOX_PRUNE_INTERVAL_MS * 2);
    expect(pruneSpy).toHaveBeenCalledTimes(1);
  });
});

// Batch D3 (#1028 review, mutation B13): whatever the scheduled loops write is the kernel's own
// work — `acting_through = 'system'` (substrate/audit/acting-context.ts) — from `start()`'s own
// startup scan and from every timer it sets, while the caller of `start()` stays outside it.
describe('createBackgroundServices: what the scheduled loops act through', () => {
  it("every query start() and its timers make runs as 'system'; the caller is left outside", async () => {
    const seen: { text: string; acting: unknown }[] = [];
    const client = {
      query: vi.fn(async (text: string) => {
        seen.push({ text: text.trim(), acting: currentActingContext() });
        return { rows: [], rowCount: 0 };
      }),
      release: vi.fn(),
    };
    const pool = {
      connect: vi.fn(async () => client as unknown as PoolClient),
      query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    };
    const background = createBackgroundServices({
      pool: pool as unknown as Pool,
      kind: 'fake',
      approvalReaperIntervalMs: 20,
      outboxPruneDays: 0,
      invariantCheckIntervalMs: 0,
    });
    try {
      await background.start();
      expect(currentActingContext()).toBeUndefined();
      const startup = seen.length;
      expect(startup).toBeGreaterThan(0);
      // The approval reaper's scan, from its own `setInterval` tick.
      await vi.waitFor(() =>
        expect(
          seen
            .slice(startup)
            .some((query) => query.text.startsWith('select workspace_id, id from action_requests')),
        ).toBe(true),
      );
    } finally {
      background.stop();
    }
    expect(seen.filter((query) => query.acting !== SYSTEM_ACTING_CONTEXT)).toEqual([]);
  });
});

// Kernel review of #1774 (at4c-processing-error-log-ids): when one attachment's processing throws,
// `onAttachmentProcessingError` is told which one — `main()` logs its ids beside the error's kind
// (`processingErrorLogEntry`); a sweep's own scan failing has no attachment to name.
describe('createBackgroundServices: an attachment processing error names its attachment', () => {
  const row = {
    workspace_id: '11111111-1111-4111-8111-111111111111',
    id: '22222222-2222-4222-8222-222222222222',
    uploaded_by: '33333333-3333-4333-8333-333333333333',
    category: 'text',
    created_at: new Date('2026-12-01T00:00:00.000Z'),
  };

  function poolWith(onQuery: (text: string) => { rows: unknown[] }): Pool {
    const client = {
      query: vi.fn(async (text: string) => ({ rowCount: 0, ...onQuery(text.trim()) })),
      release: vi.fn(),
    };
    return {
      connect: vi.fn(async () => client as unknown as PoolClient),
      query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    } as unknown as Pool;
  }
  const quiet = { approvalReaperIntervalMs: 0, outboxPruneDays: 0, invariantCheckIntervalMs: 0 };

  it('passes the attachment that threw, as its uploader read it', async () => {
    const boom = new Error('boom');
    const pool = poolWith((text) => {
      if (
        text.startsWith(
          'select workspace_id, id, uploaded_by, category, created_at from attachments',
        )
      )
        return { rows: [row] };
      if (text.includes("set_config('app.workspace_id'")) throw boom;
      return { rows: [] };
    });
    const onAttachmentProcessingError = vi.fn();
    const background = createBackgroundServices({
      pool,
      kind: 'fake',
      ...quiet,
      attachmentProcessingSweepIntervalMs: 0,
      onAttachmentProcessingError,
    });
    try {
      await background.start();
      await vi.waitFor(() => expect(onAttachmentProcessingError).toHaveBeenCalled());
    } finally {
      background.stop();
    }
    expect(onAttachmentProcessingError).toHaveBeenCalledWith(boom, {
      workspaceId: row.workspace_id,
      attachmentId: row.id,
      uploadedBy: row.uploaded_by,
    });
  });

  it('passes no attachment when the sweep’s own scan throws', async () => {
    const boom = new Error('scan');
    const pool = poolWith((text) => {
      if (
        text.startsWith(
          'select workspace_id, id, uploaded_by, category, created_at from attachments',
        )
      )
        throw boom;
      return { rows: [] };
    });
    const onAttachmentProcessingError = vi.fn();
    const background = createBackgroundServices({
      pool,
      kind: 'fake',
      ...quiet,
      attachmentProcessingSweepIntervalMs: 0,
      onAttachmentProcessingError,
    });
    try {
      await background.start();
      await vi.waitFor(() => expect(onAttachmentProcessingError).toHaveBeenCalled());
    } finally {
      background.stop();
    }
    expect(onAttachmentProcessingError.mock.calls).toEqual([[boom]]);
  });
});

// C-005 AT4c (docs/attachment-parser-design-2026-12-11.md §7.6): the parser's health, probed by the
// background services every 30 seconds for `platform_status` — and nothing where there is none.
describe('createBackgroundServices: the attachment parser probe', () => {
  const emptyPool = {
    connect: vi.fn(async () => ({
      query: vi.fn(async () => ({ rowCount: 0, rows: [] })),
      release: vi.fn(),
    })),
    query: vi.fn(async () => ({ rowCount: 0, rows: [] })),
  } as unknown as Pool;
  const quiet = {
    approvalReaperIntervalMs: 0,
    outboxPruneDays: 0,
    invariantCheckIntervalMs: 0,
    attachmentProcessingSweepIntervalMs: 0,
  };
  /** A parser whose `/healthz` gives `answer` (changed by the test) and counts its calls. */
  const parserAnswering = (first: boolean | Error) => {
    const state = { answer: first, calls: 0 };
    return {
      state,
      port: {
        parse: () => Promise.reject(new Error('the probe handed a file over')),
        healthy: async () => {
          state.calls += 1;
          if (state.answer instanceof Error) throw state.answer;
          return state.answer;
        },
      },
    };
  };

  it('probes at start and on its interval; the last answer is what platform_status lists, until stopped', async () => {
    const { attachmentParserHealth } = await import('./application/attachment/index.js');
    const parser = parserAnswering(true);
    const background = createBackgroundServices({
      pool: emptyPool,
      kind: 'fake',
      ...quiet,
      attachmentParser: parser.port,
      attachmentParserProbeIntervalMs: 20,
    });
    try {
      await background.start();
      await vi.waitFor(() => expect(attachmentParserHealth()?.status).toBe('ok'));
      expect(attachmentParserHealth()).toMatchObject({
        service: 'attachment-parser',
        detail: expect.stringMatching(/^answered its health check at /),
      });
      parser.state.answer = false;
      await vi.waitFor(() => expect(attachmentParserHealth()?.status).toBe('down'));
      parser.state.answer = true;
      await vi.waitFor(() => expect(attachmentParserHealth()?.status).toBe('ok'));
      // A probe that throws is a parser down, never an error of the services.
      parser.state.answer = new Error('gone');
      await vi.waitFor(() => expect(attachmentParserHealth()?.status).toBe('down'));
      expect(attachmentParserHealth()?.detail).toMatch(
        /^did not answer its health check at .*: documents, tables and PDFs are still taken, and one it has not read half an hour after its upload fails$/,
      );
    } finally {
      background.stop();
    }
    // Stopped: no processor installed, nothing listed, no more probes.
    expect(attachmentParserHealth()).toBeNull();
    const after = parser.state.calls;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(parser.state.calls).toBe(after);
  });

  it('listed as unknown until its first answer', async () => {
    const { attachmentParserHealth } = await import('./application/attachment/index.js');
    let answer: (healthy: boolean) => void = () => {};
    const background = createBackgroundServices({
      pool: emptyPool,
      kind: 'fake',
      ...quiet,
      attachmentParser: {
        parse: () => Promise.reject(new Error('the probe handed a file over')),
        healthy: () =>
          new Promise<boolean>((resolve) => {
            answer = resolve;
          }),
      },
      attachmentParserProbeIntervalMs: 0,
    });
    try {
      await background.start();
      expect(attachmentParserHealth()).toEqual({
        service: 'attachment-parser',
        status: 'unknown',
        detail: 'not probed yet: the kernel asks its health check every 30 seconds',
      });
      answer(true);
      await vi.waitFor(() => expect(attachmentParserHealth()?.status).toBe('ok'));
    } finally {
      background.stop();
    }
  });

  it('with no parser: never listed, and documents, tables and PDFs are not taken', async () => {
    const { attachmentParserConfigured, attachmentParserHealth } = await import(
      './application/attachment/index.js'
    );
    const background = createBackgroundServices({ pool: emptyPool, kind: 'fake', ...quiet });
    try {
      await background.start();
      expect(attachmentParserHealth()).toBeNull();
      expect(attachmentParserConfigured()).toBe(false);
    } finally {
      background.stop();
    }
  });

  it('0 probes once, at start', async () => {
    const { attachmentParserConfigured } = await import('./application/attachment/index.js');
    const parser = parserAnswering(true);
    const background = createBackgroundServices({
      pool: emptyPool,
      kind: 'fake',
      ...quiet,
      attachmentParser: parser.port,
      attachmentParserProbeIntervalMs: 0,
    });
    try {
      await background.start();
      expect(attachmentParserConfigured()).toBe(true);
      await vi.waitFor(() => expect(parser.state.calls).toBe(1));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(parser.state.calls).toBe(1);
    } finally {
      background.stop();
    }
  });
});

// S11 AA2b: an admin agent's `platform_state_invariants` reads the scheduler tick's snapshot
// through the store `createBackgroundServices` hands the handlers — unwired, it would answer
// `not_run` for good and nothing else would notice.
describe('createBackgroundServices: the invariant snapshot platform_state_invariants reads', () => {
  afterEach(() => {
    setInvariantMetricsForHandlers(undefined);
    vi.useRealTimers();
  });

  it('hands the handlers the store it is given', () => {
    const store = createInvariantMetricsStore();
    createBackgroundServices({
      pool: unusedPool as unknown as Pool,
      kind: 'fake',
      invariantMetrics: store,
    });
    expect(invariantMetricsForHandlersForTests()).toBe(store);
    createBackgroundServices({ pool: unusedPool as unknown as Pool, kind: 'fake' });
    expect(invariantMetricsForHandlersForTests()).toBeUndefined();
  });

  it('keeps the latest run and when it ran, null before the first', () => {
    vi.useFakeTimers();
    const store = createInvariantMetricsStore();
    expect(store.snapshot()).toEqual({ results: [], lastRunAt: null });
    vi.setSystemTime(new Date('2026-11-01T10:00:00.000Z'));
    store.record([{ invariant: 'I4', violations: 2, sample: ['row-a'] }]);
    vi.setSystemTime(new Date('2026-11-01T11:00:00.000Z'));
    const latest = [{ invariant: 'I4', violations: 0, sample: [] }];
    store.record(latest);
    expect(store.snapshot()).toEqual({
      results: latest,
      lastRunAt: new Date('2026-11-01T11:00:00.000Z'),
    });
  });
});
