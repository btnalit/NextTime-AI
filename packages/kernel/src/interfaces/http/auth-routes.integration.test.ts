import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DISPLAY_NAME_MAX_LENGTH, LOGIN_MAX_LENGTH, maskSecretFields } from '@nexttime/shared';
import { generateKeyPair } from 'jose';
import type { CryptoKey } from 'jose';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { type PoolLike, createPool, withWorkspace } from '../../adapters/db/pool.js';
import {
  RETIRED_API_KEY_MESSAGE,
  generateApiKey,
  hashApiKey,
  withAdminClient,
} from '../../application/gateway/auth.js';
import {
  CONSOLE_SESSION_COOKIE,
  LOGIN_LOCK_MINUTES,
  LOGIN_MAX_FAILURES,
  LOGIN_TRIES_AFTER_LOCK,
  checkPassword,
  createUser,
  findUserByLogin,
  setUserPassword,
} from '../../application/identity/index.js';
import { readPlatformSettings, updatePlatformSettings } from '../../application/platform/index.js';
import { addPrincipal, createWorkspace } from '../../cli/bootstrap.js';
import { HANDLE_SIGNING_ALG, issueHandle } from '../../governance/capability/index.js';
import { createServer } from '../../index.js';

// The real password module, with its verification counted (legacy 1248).
const { verified } = vi.hoisted(() => ({ verified: { count: 0 } }));
vi.mock('../../application/identity/password.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../application/identity/password.js')>();
  return {
    ...actual,
    verifyPassword: (password: string, encoded: string) => {
      verified.count += 1;
      return actual.verifyPassword(password, encoded);
    },
  };
});

/**
 * interfaces/http/auth-routes.integration.test: the console login surface (S4.1) exercised as
 * real HTTP via `app.inject` — same convention as interfaces/explorer-contract's own integration
 * suite. DB-gated (`describe.runIf(DATABASE_URL !== undefined)`), auto-skipped locally.
 *
 * The DB is shared across test files in CI (no per-file schema reset), so every login/display
 * name used here gets a random suffix. P-A1 (docs/platform-admin-design.md §4) removed the
 * one-time setup token and `SetupPage`/`POST /api/platform/setup`/`GET /api/platform/setup-state`
 * entirely — the first administrator is pre-created by the kernel at startup
 * (`application/identity/setup.ts`'s `ensureInitialAdmin`) or via the CLI's
 * `createPlatformAdmin`, so there is no "uninitialized platform" state left to exercise here.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const CSRF_HEADERS = { 'x-requested-with': 'nexttime', 'content-type': 'application/json' };

/** Legacy 906: gives `principalId` a key of the shape minted before the `ntk_` prefix (the bare 43
 *  characters) in place of its own, and returns it. */
async function giveKeyMintedBeforeThePrefix(pool: PoolLike, principalId: string): Promise<string> {
  const oldKey = generateApiKey().slice('ntk_'.length);
  await withAdminClient(pool, (client) =>
    client.query('update principals set api_key_hash = $1 where id = $2', [
      hashApiKey(oldKey),
      principalId,
    ]),
  );
  return oldKey;
}

/** The shared pool, except that every statement starting with `failingSql` rejects — a simulated
 *  database fault in exactly one step of a route (R-15). */
function poolFailingOn(pool: Pool, failingSql: string): PoolLike {
  return {
    connect: async (): Promise<PoolClient> => {
      const client = await pool.connect();
      return new Proxy(client, {
        get(target, prop, receiver) {
          if (prop === 'query') {
            return (text: unknown, ...rest: unknown[]) =>
              typeof text === 'string' && text.startsWith(failingSql)
                ? Promise.reject(new Error('simulated database fault'))
                : (target.query as (...args: unknown[]) => unknown).call(target, text, ...rest);
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  };
}

describe.runIf(DATABASE_URL !== undefined)(
  'auth-routes — integration (real Postgres, HTTP via app.inject)',
  () => {
    let pool: Pool;
    let privateKey: CryptoKey;
    let publicKey: CryptoKey;

    function appWithKeys() {
      return createServer({
        pool,
        loadHandlePublicKey: async () => publicKey,
        loadHandlePrivateKey: async () => privateKey,
      });
    }

    function setCookieHeader(headers: Record<string, unknown>): string {
      const raw = headers['set-cookie'];
      const first = Array.isArray(raw) ? raw[0] : raw;
      if (typeof first !== 'string') throw new Error('no Set-Cookie header');
      return first;
    }

    function cookieValue(setCookie: string): string {
      const match = new RegExp(`^${CONSOLE_SESSION_COOKIE}=([^;]*)`).exec(setCookie);
      if (!match?.[1]) throw new Error(`unexpected Set-Cookie: ${setCookie}`);
      return match[1];
    }

    async function loginAs(
      app: ReturnType<typeof createServer>,
      login: string,
      password: string,
    ): Promise<string> {
      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: CSRF_HEADERS,
        payload: { login, password },
      });
      if (response.statusCode !== 200) {
        throw new Error(`loginAs("${login}") failed: ${response.statusCode} ${response.body}`);
      }
      return cookieValue(setCookieHeader(response.headers));
    }

    function signIn(app: ReturnType<typeof createServer>, login: string, password: string) {
      return app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: CSRF_HEADERS,
        payload: { login, password },
      });
    }

    /** The `user.login_locked` rows about `login`'s account (legacy 1248), oldest first. */
    async function lockRows(login: string) {
      const result = await withAdminClient(pool, (client) =>
        client.query<{
          user_id: string;
          workspace_id: string | null;
          actor_principal_id: string | null;
          actor_user_id: string | null;
          acting_through: string | null;
          acting_session_id: string | null;
          resource_type: string;
          resource_id: string;
          payload: Record<string, unknown>;
        }>(
          `select u.id as user_id, a.workspace_id, a.actor_principal_id, a.actor_user_id,
                  a.acting_through, a.acting_session_id, a.resource_type, a.resource_id, a.payload
             from audit_records a join users u on u.id::text = a.resource_id::text
            where a.action = 'user.login_locked' and u.login = $1
            order by a.created_at`,
          [login],
        ),
      );
      return result.rows;
    }

    /** `createWorkspace`/`addPrincipal` (cli/bootstrap.ts) already wire `ensureUserForHumanPrincipal`
     *  — every Principal they create is linked to a passwordless user (its derived login, returned
     *  as `ownerLogin`/`login`) — so a console-authenticated member fixture only needs a password. */
    async function setPasswordForLogin(
      login: string,
      password: string,
      mustChangePassword = false,
    ): Promise<string> {
      const user = await findUserByLogin(pool, login);
      if (!user) throw new Error(`fixture: no user for login "${login}"`);
      await setUserPassword(pool, user.id, password, { mustChangePassword });
      return user.id;
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      const pair = await generateKeyPair(HANDLE_SIGNING_ALG, { crv: 'Ed25519' });
      privateKey = pair.privateKey;
      publicKey = pair.publicKey;
    });

    afterAll(async () => {
      await pool.end();
    });

    // ---- POST /api/auth/login -------------------------------------------------------------------

    describe('POST /api/auth/login', () => {
      const login = `login-test-${randomUUID().slice(0, 8)}`;
      const password = 'correct horse battery staple';
      let userId: string;

      beforeAll(async () => {
        const user = await createUser(pool, { login, displayName: 'Login Test', password });
        userId = user.id;
      });

      it('a bad password → 401 bad_credentials', async () => {
        const app = appWithKeys();
        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: CSRF_HEADERS,
          payload: { login, password: 'wrong-password' },
        });
        expect(response.statusCode).toBe(401);
        expect(response.json()).toMatchObject({ ok: false, error: { code: 'bad_credentials' } });
      });

      it('legacy 837: a login holding half of a surrogate pair → 400 unstorable_text, not looked up as U+FFFD', async () => {
        const app = appWithKeys();
        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: CSRF_HEADERS,
          payload: { login: `${login}${'\u{1F600}'[0]}`, password },
        });
        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({
          ok: false,
          error: {
            code: 'unstorable_text',
            message: expect.stringContaining('holds an unpaired surrogate'),
          },
        });
      });

      it('5 bad passwords lock the account; even the right password is then refused, 401 bad_credentials', async () => {
        const app = appWithKeys();
        for (let i = 0; i < 4; i++) {
          const response = await signIn(app, login, 'still-wrong');
          expect(response.statusCode).toBe(401);
        }
        const response = await signIn(app, login, password);
        expect(response.statusCode).toBe(401);
        expect(response.headers['set-cookie']).toBeUndefined();
        expect(response.json()).toMatchObject({ ok: false, error: { code: 'bad_credentials' } });
        expect(await lockRows(login)).toHaveLength(1);
      });

      it('setUserPassword resets the lock; a good login now succeeds with a cookie', async () => {
        await setUserPassword(pool, userId, password, { mustChangePassword: false });
        const app = appWithKeys();
        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: CSRF_HEADERS,
          payload: { login, password },
        });
        expect(response.statusCode).toBe(200);
        expect(response.headers['set-cookie']).toBeTruthy();
      });

      it('GET /api/auth/me with the cookie → user + memberships; without a cookie → 401', async () => {
        const app = appWithKeys();
        const token = await loginAs(app, login, password);
        const me = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          headers: { cookie: `${CONSOLE_SESSION_COOKIE}=${token}` },
        });
        expect(me.statusCode).toBe(200);
        expect(me.json().result.user.login).toBe(login);
        expect(me.json().result.memberships).toEqual([]);

        const noCookie = await app.inject({ method: 'GET', url: '/api/auth/me' });
        expect(noCookie.statusCode).toBe(401);
      });

      it('R-43: parallel wrong passwords get exactly LOGIN_MAX_FAILURES guesses — the rest are refused as locked, and so is the right password', async () => {
        const parallelLogin = `r43-${randomUUID().slice(0, 8)}`;
        await createUser(pool, { login: parallelLogin, displayName: 'R43 Parallel', password });
        const attempts = 12;

        const results = await Promise.all(
          Array.from({ length: attempts }, (_, i) =>
            checkPassword(pool, parallelLogin, `wrong-password-${i}`, 'sign_in'),
          ),
        );

        const reasons = results.map((result) => (result.ok ? 'ok' : result.reason));
        expect(reasons.filter((reason) => reason === 'bad_credentials')).toHaveLength(
          LOGIN_MAX_FAILURES,
        );
        expect(reasons.filter((reason) => reason === 'locked')).toHaveLength(
          attempts - LOGIN_MAX_FAILURES,
        );
        expect(await checkPassword(pool, parallelLogin, password, 'sign_in')).toMatchObject({
          ok: false,
          reason: 'locked',
        });
        // One lock, one row, however many attempts met it.
        expect(await lockRows(parallelLogin)).toHaveLength(1);
      }, 30_000);

      // Legacy 1248: one answer for every sign-in that is turned down.
      describe('a sign-in that is turned down (legacy 1248)', () => {
        async function newLogin(): Promise<string> {
          const name = `l1248-${randomUUID().slice(0, 8)}`;
          await createUser(pool, { login: name, displayName: 'Legacy 1248', password });
          return name;
        }

        async function fail(login: string, times: number): Promise<void> {
          for (let i = 0; i < times; i++) {
            expect(await checkPassword(pool, login, `wrong-password-${i}`, 'sign_in')).toEqual({
              ok: false,
              reason: 'bad_credentials',
            });
          }
        }

        /** The lock's minutes have passed. */
        async function runOut(login: string): Promise<void> {
          const updated = await withAdminClient(pool, (client) =>
            client.query(
              `update users set locked_until = now() - interval '1 second'
                where login = $1 and locked_until > now()`,
              [login],
            ),
          );
          expect(updated.rowCount).toBe(1);
        }

        it('reads the same and does the same work: a wrong password, a login nobody has, a locked account', async () => {
          const app = appWithKeys();
          const open = await newLogin();
          const locked = await newLogin();
          await fail(locked, LOGIN_MAX_FAILURES);

          const answers = [];
          for (const [name, given] of [
            [open, 'wrong-password'],
            [`nobody-${randomUUID().slice(0, 8)}`, 'wrong-password'],
            [locked, 'wrong-password'],
            [locked, password],
          ] as const) {
            verified.count = 0;
            const response = await signIn(app, name, given);
            expect(verified.count).toBe(1);
            // Each request has its own time and correlation id.
            const { date: _date, 'x-correlation-id': _id, ...headers } = response.headers;
            answers.push({ status: response.statusCode, headers, body: response.body });
          }
          expect(answers[0]).toMatchObject({ status: 401 });
          expect(JSON.parse(answers[0]?.body ?? '')).toMatchObject({
            error: { code: 'bad_credentials' },
          });
          for (const answer of answers.slice(1)) expect(answer).toEqual(answers[0]);
        }, 30_000);

        it('the lock is one platform audit row naming the account and no actor; attempts refused by it add none', async () => {
          const name = await newLogin();
          const before = Date.now();
          await fail(name, LOGIN_MAX_FAILURES - 1);
          expect(await lockRows(name)).toEqual([]);
          await fail(name, 1);
          await checkPassword(pool, name, 'wrong-password', 'sign_in');
          await checkPassword(pool, name, password, 'sign_in');

          const rows = await lockRows(name);
          expect(rows).toHaveLength(1);
          const [row] = rows;
          expect(row).toMatchObject({
            workspace_id: null,
            actor_principal_id: null,
            // Whoever typed the passwords is not signed in: not the account's own person.
            actor_user_id: null,
            acting_through: 'system',
            acting_session_id: null,
            resource_type: 'user',
            resource_id: row?.user_id,
          });
          expect(Object.keys(row?.payload ?? {}).sort()).toEqual([
            'attributedActor',
            'during',
            'lockedUntil',
            'login',
          ]);
          expect(row?.payload).toMatchObject({
            login: name,
            attributedActor: false,
            during: 'sign_in',
          });
          const lockedUntil = Date.parse(String(row?.payload.lockedUntil));
          expect(lockedUntil).toBeGreaterThanOrEqual(before + LOGIN_LOCK_MINUTES * 60_000);
          expect(lockedUntil).toBeLessThanOrEqual(Date.now() + LOGIN_LOCK_MINUTES * 60_000 + 1000);
          expect(maskSecretFields(row?.payload)).toEqual(row?.payload);
        }, 30_000);

        it('the right password as the last try left is no lock: signed in, no row', async () => {
          const name = await newLogin();
          await fail(name, LOGIN_MAX_FAILURES - 1);
          expect((await signIn(appWithKeys(), name, password)).statusCode).toBe(200);
          expect(await lockRows(name)).toEqual([]);
        }, 30_000);

        it('a row that cannot be written changes neither the lock nor the answer, and is logged', async () => {
          const name = await newLogin();
          await fail(name, LOGIN_MAX_FAILURES - 1);
          const failing = createServer({
            pool: poolFailingOn(pool, 'insert into audit_records'),
            loadHandlePublicKey: async () => publicKey,
            loadHandlePrivateKey: async () => privateKey,
          });
          const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
          try {
            const response = await signIn(failing, name, 'wrong-password');
            expect(response.statusCode).toBe(401);
            expect(response.json()).toMatchObject({ error: { code: 'bad_credentials' } });
            expect(logged).toHaveBeenCalledWith(
              expect.stringContaining('audit of a login lock (user '),
            );
          } finally {
            logged.mockRestore();
          }
          expect(await lockRows(name)).toEqual([]);
          expect(await checkPassword(pool, name, password, 'sign_in')).toMatchObject({
            reason: 'locked',
          });
        }, 30_000);

        it('the log says an attempt met a lock and whose account it is, never what was typed', async () => {
          const name = await newLogin();
          await fail(name, LOGIN_MAX_FAILURES);
          const lines: string[] = [];
          const logged = createServer(
            {
              pool,
              loadHandlePublicKey: async () => publicKey,
              loadHandlePrivateKey: async () => privateKey,
            },
            { logger: { level: 'info', stream: { write: (line: string) => lines.push(line) } } },
          );
          try {
            await signIn(logged, name, 'typed-by-somebody');
            await signIn(logged, `nobody-${name}`, 'typed-by-somebody');
          } finally {
            await logged.close();
          }
          const user = await findUserByLogin(pool, name);
          const refused = lines
            .map((line) => JSON.parse(line) as Record<string, unknown>)
            .filter((entry) => entry.event === 'login_refused');
          expect(refused).toHaveLength(1);
          expect(refused[0]).toMatchObject({
            route: '/api/auth/login',
            reason: 'locked',
            userId: user?.id,
          });
          expect(lines.join('')).not.toContain('typed-by-somebody');
          expect(lines.join('')).not.toContain(`nobody-${name}`);
        }, 30_000);

        it(`a lock that has run out leaves ${LOGIN_TRIES_AFTER_LOCK} tries: the right password gets in after a slip`, async () => {
          const name = await newLogin();
          await fail(name, LOGIN_MAX_FAILURES);
          await runOut(name);
          await fail(name, LOGIN_TRIES_AFTER_LOCK - 1);
          expect(await checkPassword(pool, name, password, 'sign_in')).toMatchObject({ ok: true });
          expect(await lockRows(name)).toHaveLength(1);
        }, 30_000);

        it(`a lock that has run out leaves ${LOGIN_TRIES_AFTER_LOCK} tries: using them up locks the account again, another row`, async () => {
          const name = await newLogin();
          await fail(name, LOGIN_MAX_FAILURES);
          for (const locks of [2, 3]) {
            await runOut(name);
            await fail(name, LOGIN_TRIES_AFTER_LOCK);
            expect(await checkPassword(pool, name, password, 'sign_in')).toMatchObject({
              reason: 'locked',
            });
            expect(await lockRows(name)).toHaveLength(locks);
          }
        }, 30_000);

        it(`parallel attempts on a lock that has run out get ${LOGIN_TRIES_AFTER_LOCK} tries between them`, async () => {
          const name = await newLogin();
          await fail(name, LOGIN_MAX_FAILURES);
          await runOut(name);
          const results = await Promise.all(
            Array.from({ length: 12 }, (_, i) =>
              checkPassword(pool, name, `parallel-wrong-${i}`, 'sign_in'),
            ),
          );
          expect(
            results.filter((result) => !result.ok && result.reason === 'bad_credentials'),
          ).toHaveLength(LOGIN_TRIES_AFTER_LOCK);
          expect(await lockRows(name)).toHaveLength(2);
        }, 30_000);

        it('a sign-in starts the count over, before any lock and after one has run out', async () => {
          const name = await newLogin();
          await fail(name, LOGIN_MAX_FAILURES - 1);
          expect(await checkPassword(pool, name, password, 'sign_in')).toMatchObject({ ok: true });
          await fail(name, LOGIN_MAX_FAILURES);
          await runOut(name);
          expect(await checkPassword(pool, name, password, 'sign_in')).toMatchObject({ ok: true });
          await fail(name, LOGIN_MAX_FAILURES - 1);
          expect(await checkPassword(pool, name, password, 'sign_in')).toMatchObject({ ok: true });
        }, 30_000);
      });
    });

    // ---- POST /api/auth/bind-api-key (R-28) -----------------------------------------------------

    describe('POST /api/auth/bind-api-key', () => {
      const password = 'correct horse battery staple';

      it('moves the key’s membership onto the calling user and leaves a principal.user_rebound audit row {from, to}', async () => {
        const created = await createWorkspace(pool, `auth-routes-bind-ws-${randomUUID()}`, 'Owner');
        const formerUser = await findUserByLogin(pool, created.ownerLogin);
        if (!formerUser) throw new Error('createWorkspace linked no user');
        const login = `bind-test-${randomUUID().slice(0, 8)}`;
        const caller = await createUser(pool, { login, displayName: 'Bind Caller', password });
        const app = appWithKeys();
        const cookie = await loginAs(app, login, password);

        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/bind-api-key',
          headers: { ...CSRF_HEADERS, cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
          payload: { apiKey: created.apiKey },
        });
        expect(response.statusCode).toBe(200);
        expect(
          response.json().result.memberships.map((m: { principalId: string }) => m.principalId),
        ).toContain(created.ownerPrincipalId);

        const audit = await withAdminClient(pool, (client) =>
          client.query<{
            workspace_id: string | null;
            actor_user_id: string | null;
            acting_through: string | null;
            acting_session_id: string | null;
            payload: { workspaceId?: string; from?: string; to?: string };
          }>(
            `select workspace_id, actor_user_id, acting_through, acting_session_id, payload
               from audit_records
              where action = 'principal.user_rebound' and resource_id = $1`,
            [created.ownerPrincipalId],
          ),
        );
        expect(audit.rows).toHaveLength(1);
        expect(audit.rows[0]).toMatchObject({
          workspace_id: null,
          actor_user_id: caller.id,
          // Legacy 977: the person by hand, as their own capability calls are.
          acting_through: 'person',
          acting_session_id: null,
          payload: { workspaceId: created.workspaceId, from: formerUser.id, to: caller.id },
        });
      }, 30_000);

      // Legacy 725: only an active membership of the caller's in that workspace clashes; a removed
      // one stops belonging to the caller and the bound key's membership takes its place.
      it('legacy 906: a person’s key minted before the ntk_ prefix → 401 invalid_api_key, the membership stays where it was', async () => {
        const created = await createWorkspace(
          pool,
          `auth-routes-bind-old-${randomUUID()}`,
          'Owner',
        );
        const formerUser = await findUserByLogin(pool, created.ownerLogin);
        if (!formerUser) throw new Error('createWorkspace linked no user');
        const oldKey = await giveKeyMintedBeforeThePrefix(pool, created.ownerPrincipalId);
        const login = `bind-old-${randomUUID().slice(0, 8)}`;
        await createUser(pool, { login, displayName: 'Bind Old', password });
        const app = appWithKeys();
        const cookie = await loginAs(app, login, password);

        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/bind-api-key',
          headers: { ...CSRF_HEADERS, cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
          payload: { apiKey: oldKey },
        });
        expect(response.statusCode).toBe(401);
        expect(response.json()).toEqual({
          ok: false,
          error: { code: 'invalid_api_key', message: RETIRED_API_KEY_MESSAGE },
        });
        const owner = await withAdminClient(pool, (client) =>
          client.query<{ user_id: string | null }>('select user_id from principals where id = $1', [
            created.ownerPrincipalId,
          ]),
        );
        expect(owner.rows[0]?.user_id).toBe(formerUser.id);
      });

      it('a removed membership of the caller’s there no longer blocks the bind; an active one does (already_member)', async () => {
        const login = `bind-back-${randomUUID().slice(0, 8)}`;
        const caller = await createUser(pool, { login, displayName: 'Bind Back', password });
        const removedThere = await createWorkspace(pool, `auth-bind-rm-${randomUUID()}`, 'Owner');
        const activeThere = await createWorkspace(pool, `auth-bind-on-${randomUUID()}`, 'Owner');
        const theirs = await withAdminClient(pool, async (client) => {
          const insert = (workspace: string, removed: boolean) =>
            client.query<{ id: string }>(
              `insert into principals (workspace_id, kind, role, display_name, user_id, disabled_at)
               values ($1, 'human', 'member', 'Bind Back', $2, case when $3 then now() end)
               returning id`,
              [workspace, caller.id, removed],
            );
          return {
            removed: (await insert(removedThere.workspaceId, true)).rows[0]?.id,
            active: (await insert(activeThere.workspaceId, false)).rows[0]?.id,
          };
        });
        const app = appWithKeys();
        const cookie = await loginAs(app, login, password);
        const bind = (apiKey: string) =>
          app.inject({
            method: 'POST',
            url: '/api/auth/bind-api-key',
            headers: { ...CSRF_HEADERS, cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
            payload: { apiKey },
          });

        const bound = await bind(removedThere.apiKey);
        expect(bound.statusCode).toBe(200);
        const rows = await withAdminClient(pool, (client) =>
          client.query<{ id: string; user_id: string | null; disabled: boolean }>(
            `select id, user_id, disabled_at is not null as disabled from principals
              where workspace_id = $1 and id = any($2::uuid[])`,
            [removedThere.workspaceId, [theirs.removed, removedThere.ownerPrincipalId]],
          ),
        );
        expect(rows.rows.find((row) => row.id === theirs.removed)).toMatchObject({
          user_id: null,
          disabled: true,
        });
        expect(rows.rows.find((row) => row.id === removedThere.ownerPrincipalId)).toMatchObject({
          user_id: caller.id,
          disabled: false,
        });
        const audit = await withAdminClient(pool, (client) =>
          client.query<{ payload: Record<string, unknown> }>(
            `select payload from audit_records
              where action = 'principal.user_rebound' and resource_id = $1`,
            [removedThere.ownerPrincipalId],
          ),
        );
        expect(audit.rows[0]?.payload.detachedPrincipals).toEqual([
          { workspaceId: removedThere.workspaceId, principalId: theirs.removed, userId: caller.id },
        ]);

        const refused = await bind(activeThere.apiKey);
        expect(refused.statusCode).toBe(409);
        expect(refused.json().error.code).toBe('already_member');
      }, 30_000);

      // Legacy 725: the bind takes the lock of the user the key belongs to now, as well as the
      // caller's — a membership given to that user meanwhile (`add_membership` holds the same
      // lock) is seen, and the user it still has a membership for is not deleted from under it.
      it('waits for the former user’s lock: a membership given to that user meanwhile keeps it (not deleted, no 500)', async () => {
        const created = await createWorkspace(pool, `auth-bind-race-${randomUUID()}`, 'Owner');
        const elsewhere = await createWorkspace(pool, `auth-bind-else-${randomUUID()}`, 'Owner');
        const formerUser = await findUserByLogin(pool, created.ownerLogin);
        if (!formerUser) throw new Error('createWorkspace linked no user');
        const login = `bind-race-${randomUUID().slice(0, 8)}`;
        const caller = await createUser(pool, { login, displayName: 'Bind Race', password });
        const app = appWithKeys();
        const cookie = await loginAs(app, login, password);

        let go!: () => void;
        const going = new Promise<void>((resolve) => {
          go = resolve;
        });
        let locked!: () => void;
        const holding = new Promise<void>((resolve) => {
          locked = resolve;
        });
        const writer = withAdminClient(pool, async (client) => {
          await client.query('select lock_authorities($1::uuid[], $2::uuid[], $3::uuid[])', [
            [],
            [formerUser.id],
            [],
          ]);
          locked();
          await going;
          await client.query(
            `insert into principals (workspace_id, kind, role, display_name, user_id)
             values ($1, 'human', 'member', 'Bind Race Former', $2)`,
            [elsewhere.workspaceId, formerUser.id],
          );
        });
        await holding;

        const bound = app.inject({
          method: 'POST',
          url: '/api/auth/bind-api-key',
          headers: { ...CSRF_HEADERS, cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
          payload: { apiKey: created.apiKey },
        });
        try {
          for (let attempt = 0; ; attempt += 1) {
            const { rows } = await pool.query<{ waiting: number }>(
              `select count(*)::int as waiting from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'
                  and position('lock_authorities' in query) > 0`,
            );
            if ((rows[0]?.waiting ?? 0) > 0) break;
            if (attempt > 200) throw new Error('the bind never waited on the former user’s lock');
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        } finally {
          go();
        }
        await writer;
        const response = await bound;
        expect(response.statusCode).toBe(200);
        expect(await findUserByLogin(pool, created.ownerLogin)).toMatchObject({
          id: formerUser.id,
        });
        const audit = await withAdminClient(pool, (client) =>
          client.query<{ payload: Record<string, unknown> }>(
            `select payload from audit_records
              where action = 'principal.user_rebound' and resource_id = $1`,
            [created.ownerPrincipalId],
          ),
        );
        expect(audit.rows[0]?.payload).toMatchObject({
          from: formerUser.id,
          to: caller.id,
          formerUserDeleted: false,
        });
      }, 30_000);

      // Legacy 725: the key moved to another user between the bind's first read and its locks
      // (it held the first user's lock and waited for it) — the bind starts over and takes the
      // new user's lock, rather than go on without it.
      it('starts over when the key moved to another user while it waited, and waits for that user’s lock too', async () => {
        const created = await createWorkspace(pool, `auth-bind-moved-${randomUUID()}`, 'Owner');
        const elsewhere = await createWorkspace(pool, `auth-bind-mv-else-${randomUUID()}`, 'Owner');
        const firstUser = await findUserByLogin(pool, created.ownerLogin);
        if (!firstUser) throw new Error('createWorkspace linked no user');
        const movedLogin = `bind-moved-to-${randomUUID().slice(0, 8)}`;
        const movedTo = await withAdminClient(pool, (client) =>
          client.query<{ id: string }>(
            'insert into users (login, display_name) values ($1, $1) returning id',
            [movedLogin],
          ),
        );
        const movedToId = movedTo.rows[0]?.id;
        if (!movedToId) throw new Error('no user inserted');
        const login = `bind-mv-${randomUUID().slice(0, 8)}`;
        const caller = await createUser(pool, { login, displayName: 'Bind Moved', password });
        const app = appWithKeys();
        const cookie = await loginAs(app, login, password);

        const gate = () => {
          let open!: () => void;
          const opened = new Promise<void>((resolve) => {
            open = resolve;
          });
          return { open, opened };
        };
        const lockAll = (client: PoolClient, userIds: string[], principalIds: string[]) =>
          client.query('select lock_authorities($1::uuid[], $2::uuid[], $3::uuid[])', [
            [],
            userIds,
            principalIds,
          ]);
        // Holds the user the key is about to move to, and gives it a membership elsewhere.
        const holdsMovedTo = gate();
        const releaseMovedTo = gate();
        const giver = withAdminClient(pool, async (client) => {
          await lockAll(client, [movedToId], []);
          holdsMovedTo.open();
          await releaseMovedTo.opened;
          await client.query(
            `insert into principals (workspace_id, kind, role, display_name, user_id)
             values ($1, 'human', 'member', 'Bind Moved To', $2)`,
            [elsewhere.workspaceId, movedToId],
          );
        });
        await holdsMovedTo.opened;
        // Moves the key's Principal from the first user to that one, under the first's lock.
        const holdsFirst = gate();
        const releaseFirst = gate();
        const mover = withAdminClient(pool, async (client) => {
          await lockAll(client, [firstUser.id], [created.ownerPrincipalId]);
          await client.query(
            'update principals set user_id = $3 where workspace_id = $1 and id = $2',
            [created.workspaceId, created.ownerPrincipalId, movedToId],
          );
          holdsFirst.open();
          await releaseFirst.opened;
        });
        await holdsFirst.opened;

        const waiters = async () =>
          (
            await pool.query<{ pid: number; xact_start: Date }>(
              `select pid, xact_start from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'
                  and position('lock_authorities' in query) > 0`,
            )
          ).rows;
        const waitedOn = async (
          what: string,
          isNew: (row: { pid: number; xact_start: Date }) => boolean,
        ) => {
          for (let attempt = 0; ; attempt += 1) {
            const found = (await waiters()).find(isNew);
            if (found) return found;
            if (attempt > 200) throw new Error(`the bind never waited on ${what}`);
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        };
        const bound = app.inject({
          method: 'POST',
          url: '/api/auth/bind-api-key',
          headers: { ...CSRF_HEADERS, cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
          payload: { apiKey: created.apiKey },
        });
        try {
          const first = await waitedOn('the first user’s lock', () => true);
          releaseFirst.open();
          await mover;
          // The second wait is another transaction: the first one was rolled back.
          await waitedOn(
            'the lock of the user the key moved to',
            (row) =>
              row.pid !== first.pid || row.xact_start.getTime() !== first.xact_start.getTime(),
          );
        } finally {
          releaseFirst.open();
          releaseMovedTo.open();
        }
        await giver;
        const response = await bound;
        expect(response.statusCode).toBe(200);
        const audit = await withAdminClient(pool, (client) =>
          client.query<{ payload: Record<string, unknown> }>(
            `select payload from audit_records
              where action = 'principal.user_rebound' and resource_id = $1`,
            [created.ownerPrincipalId],
          ),
        );
        expect(audit.rows).toHaveLength(1);
        expect(audit.rows[0]?.payload).toMatchObject({
          from: movedToId,
          to: caller.id,
          formerUserDeleted: false,
        });
        expect(await findUserByLogin(pool, movedLogin)).toMatchObject({ id: movedToId });
      }, 30_000);

      // Legacy 727: a key that keeps moving to yet another user, on every try, is refused with
      // its own code — not `already_claimed`, which says the account it belongs to has a
      // password (none of these do) — and nothing is written.
      it('a key that moved again on every try is refused with bind_contended, nothing written', async () => {
        const created = await createWorkspace(pool, `auth-bind-churn-${randomUUID()}`, 'Owner');
        const firstUser = await findUserByLogin(pool, created.ownerLogin);
        if (!firstUser) throw new Error('createWorkspace linked no user');
        const others = await withAdminClient(pool, async (client) => {
          const ids: string[] = [];
          for (let index = 0; index < 3; index += 1) {
            const inserted = await client.query<{ id: string }>(
              'insert into users (login, display_name) values ($1, $1) returning id',
              [`bind-churn-${index}-${randomUUID().slice(0, 8)}`],
            );
            const id = inserted.rows[0]?.id;
            if (!id) throw new Error('no user inserted');
            ids.push(id);
          }
          return ids;
        });
        const chain = [firstUser.id, ...others];
        const login = `bind-churn-${randomUUID().slice(0, 8)}`;
        await createUser(pool, { login, displayName: 'Bind Churn', password });
        const app = appWithKeys();
        const cookie = await loginAs(app, login, password);

        const gate = () => {
          let open!: () => void;
          const opened = new Promise<void>((resolve) => {
            open = resolve;
          });
          return { open, opened };
        };
        // Mover i holds the lock of the user the key belongs to on try i + 1, and moves the key
        // on to the next user once that try waits for it.
        const movers = chain.slice(0, 3).map((holder, index) => {
          const held = gate();
          const release = gate();
          const done = withAdminClient(pool, async (client) => {
            await client.query('select lock_authorities($1::uuid[], $2::uuid[], $3::uuid[])', [
              [],
              [holder],
              [],
            ]);
            held.open();
            await release.opened;
            await client.query(
              'update principals set user_id = $3 where workspace_id = $1 and id = $2',
              [created.workspaceId, created.ownerPrincipalId, chain[index + 1]],
            );
          });
          return { held, release, done };
        });
        await Promise.all(movers.map((mover) => mover.held.opened));

        // `xact_start` as text keeps its microseconds: each try is a new transaction, maybe on
        // the same connection.
        const waiting = async (seen: ReadonlySet<string>) => {
          for (let attempt = 0; ; attempt += 1) {
            const { rows } = await pool.query<{ tx: string }>(
              `select pid::text || '/' || xact_start::text as tx from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'
                  and position('lock_authorities' in query) > 0`,
            );
            const found = rows.find((row) => !seen.has(row.tx));
            if (found) return found.tx;
            if (attempt > 200) throw new Error('the bind never waited on the next user’s lock');
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        };
        const bound = app.inject({
          method: 'POST',
          url: '/api/auth/bind-api-key',
          headers: { ...CSRF_HEADERS, cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
          payload: { apiKey: created.apiKey },
        });
        const seen = new Set<string>();
        try {
          for (const mover of movers) {
            seen.add(await waiting(seen));
            mover.release.open();
            await mover.done;
          }
        } finally {
          for (const mover of movers) mover.release.open();
        }
        const response = await bound;
        expect(seen.size).toBe(3);
        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject({ ok: false, error: { code: 'bind_contended' } });

        const principal = await withAdminClient(pool, (client) =>
          client.query<{ user_id: string }>(
            'select user_id from principals where workspace_id = $1 and id = $2',
            [created.workspaceId, created.ownerPrincipalId],
          ),
        );
        expect(principal.rows[0]?.user_id).toBe(others[2]);
        const audit = await withAdminClient(pool, (client) =>
          client.query(
            `select 1 from audit_records
              where action = 'principal.user_rebound' and resource_id = $1`,
            [created.ownerPrincipalId],
          ),
        );
        expect(audit.rowCount).toBe(0);
        const users = await withAdminClient(pool, (client) =>
          client.query<{ id: string }>('select id from users where id = any($1::uuid[])', [chain]),
        );
        expect(users.rows.map((row) => row.id).sort()).toEqual([...chain].sort());
      }, 30_000);
    });

    // ---- POST /api/auth/claim -------------------------------------------------------------------
    // Self-service migration for a pre-S4.1 human Principal: its passwordless user (backfill or
    // `ensureUserForHumanPrincipal`) becomes login-able. The API key *is* the proof of identity
    // (`claimIdentityOnClient`'s own doc comment) — never the cookie — so every test below
    // authenticates with `Authorization: Bearer <api key>`, never a cookie.

    describe('POST /api/auth/claim', () => {
      const password = 'correct horse battery staple';
      let workspaceId: string;

      /** A fresh `kind='human'` Principal in `workspaceId`, linked (by `addPrincipal`) to a brand
       *  new passwordless user — i.e. an API key nothing has claimed yet. */
      async function freshClaimableApiKey(): Promise<string> {
        const added = await addPrincipal(
          pool,
          workspaceId,
          `Claim Fixture ${randomUUID().slice(0, 8)}`,
        );
        return added.apiKey;
      }

      beforeAll(async () => {
        const created = await createWorkspace(
          pool,
          `auth-routes-claim-ws-${randomUUID()}`,
          'Owner',
        );
        workspaceId = created.workspaceId;
      });

      it('claims the passwordless identity behind an API key → 200, cookie, login works, cap call works', async () => {
        const apiKey = await freshClaimableApiKey();
        const login = `claim-test-${randomUUID().slice(0, 8)}`;

        const app = appWithKeys();
        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/claim',
          headers: { ...CSRF_HEADERS, authorization: `Bearer ${apiKey}` },
          payload: { login, displayName: 'Claimed Identity', password },
        });
        expect(response.statusCode).toBe(200);
        const body = response.json();
        expect(body.ok).toBe(true);
        expect(body.result.user.login).toBe(login);
        expect(body.result.user.displayName).toBe('Claimed Identity');
        expect(body.result.user.platformRole).toBe('user');
        expect(body.result.user.mustChangePassword).toBe(false);
        expect(response.headers['set-cookie']).toBeTruthy();

        // R-28: the claim left a platform audit row, attributed to the claiming user.
        const claimed = await withAdminClient(pool, (client) =>
          client.query<{
            workspace_id: string | null;
            actor_user_id: string | null;
            resource_id: string | null;
            acting_through: string | null;
            acting_session_id: string | null;
            payload: { workspaceId?: string; login?: string };
          }>(
            `select workspace_id, actor_user_id, resource_id, acting_through, acting_session_id, payload
               from audit_records
              where action = 'user.identity_claimed' and actor_user_id = $1`,
            [body.result.user.id],
          ),
        );
        expect(claimed.rows).toHaveLength(1);
        expect(claimed.rows[0]).toMatchObject({
          workspace_id: null,
          resource_id: body.result.user.id,
          // Legacy 977: claiming a login with one's own key is the person by hand.
          acting_through: 'person',
          acting_session_id: null,
          payload: { workspaceId, login },
        });

        const loginResponse = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: CSRF_HEADERS,
          payload: { login, password },
        });
        expect(loginResponse.statusCode).toBe(200);
        const cookie = cookieValue(setCookieHeader(loginResponse.headers));

        const listChats = await app.inject({
          method: 'POST',
          url: '/api/cap/list_chats',
          headers: {
            ...CSRF_HEADERS,
            cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}`,
            'x-workspace-id': workspaceId,
          },
          payload: {},
        });
        expect(listChats.statusCode).toBe(200);
      });

      it('a second claim on the same API key → 409 already_claimed', async () => {
        const apiKey = await freshClaimableApiKey();
        const app = appWithKeys();
        const first = await app.inject({
          method: 'POST',
          url: '/api/auth/claim',
          headers: { ...CSRF_HEADERS, authorization: `Bearer ${apiKey}` },
          payload: {
            login: `claim-dup-${randomUUID().slice(0, 8)}`,
            displayName: 'First',
            password,
          },
        });
        expect(first.statusCode).toBe(200);

        const second = await app.inject({
          method: 'POST',
          url: '/api/auth/claim',
          headers: { ...CSRF_HEADERS, authorization: `Bearer ${apiKey}` },
          payload: {
            login: `claim-dup-again-${randomUUID().slice(0, 8)}`,
            displayName: 'Second',
            password,
          },
        });
        expect(second.statusCode).toBe(409);
        expect(second.json()).toMatchObject({ ok: false, error: { code: 'already_claimed' } });
      });

      it('a login already used by another user → 409 login_taken', async () => {
        const takenLogin = `claim-taken-${randomUUID().slice(0, 8)}`;
        const firstApiKey = await freshClaimableApiKey();
        const app = appWithKeys();
        const first = await app.inject({
          method: 'POST',
          url: '/api/auth/claim',
          headers: { ...CSRF_HEADERS, authorization: `Bearer ${firstApiKey}` },
          payload: { login: takenLogin, displayName: 'Taker', password },
        });
        expect(first.statusCode).toBe(200);

        const secondApiKey = await freshClaimableApiKey();
        const second = await app.inject({
          method: 'POST',
          url: '/api/auth/claim',
          headers: { ...CSRF_HEADERS, authorization: `Bearer ${secondApiKey}` },
          payload: { login: takenLogin, displayName: 'Wants Same Login', password },
        });
        expect(second.statusCode).toBe(409);
        expect(second.json()).toMatchObject({ ok: false, error: { code: 'login_taken' } });
      });

      it('legacy 309: a login or displayName over its cap → 400 naming the caps, the key still claimable', async () => {
        const apiKey = await freshClaimableApiKey();
        const app = appWithKeys();
        const claim = (login: string, displayName: string) =>
          app.inject({
            method: 'POST',
            url: '/api/auth/claim',
            headers: { ...CSRF_HEADERS, authorization: `Bearer ${apiKey}` },
            payload: { login, displayName, password },
          });
        for (const [login, displayName] of [
          ['l'.repeat(LOGIN_MAX_LENGTH + 1), 'Fine'],
          [`claim-long-${randomUUID().slice(0, 8)}`, 'n'.repeat(DISPLAY_NAME_MAX_LENGTH + 1)],
        ] as const) {
          const refused = await claim(login, displayName);
          expect(refused.statusCode).toBe(400);
          expect(refused.json().error).toMatchObject({ code: 'invalid_params' });
          expect(refused.json().error.message).toContain(`at most ${LOGIN_MAX_LENGTH}`);
          expect(refused.json().error.message).toContain(`at most ${DISPLAY_NAME_MAX_LENGTH}`);
        }
        const claimed = await claim(
          `claim-cap-${randomUUID().slice(0, 8)}`,
          'n'.repeat(DISPLAY_NAME_MAX_LENGTH),
        );
        expect(claimed.statusCode).toBe(200);
      });

      it('missing Authorization header → 401', async () => {
        const app = appWithKeys();
        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/claim',
          headers: CSRF_HEADERS,
          payload: {
            login: `claim-noauth-${randomUUID().slice(0, 8)}`,
            displayName: 'Nope',
            password,
          },
        });
        expect(response.statusCode).toBe(401);
        expect(response.json()).toMatchObject({ ok: false, error: { code: 'unauthorized' } });
      });

      it('an unknown API key → 401', async () => {
        const app = appWithKeys();
        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/claim',
          headers: { ...CSRF_HEADERS, authorization: 'Bearer not-a-real-api-key' },
          payload: {
            login: `claim-badkey-${randomUUID().slice(0, 8)}`,
            displayName: 'Nope',
            password,
          },
        });
        expect(response.statusCode).toBe(401);
        expect(response.json()).toMatchObject({ ok: false, error: { code: 'unauthorized' } });
      });

      it('legacy 906: an API key minted before the ntk_ prefix → 401, and the identity behind it stays unclaimed', async () => {
        const added = await addPrincipal(
          pool,
          workspaceId,
          `Claim Old ${randomUUID().slice(0, 8)}`,
        );
        const oldKey = await giveKeyMintedBeforeThePrefix(pool, added.principalId);
        const login = `claim-old-${randomUUID().slice(0, 8)}`;
        const app = appWithKeys();
        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/claim',
          headers: { ...CSRF_HEADERS, authorization: `Bearer ${oldKey}` },
          payload: { login, displayName: 'Old Key', password },
        });
        expect(response.statusCode).toBe(401);
        expect(response.json()).toEqual({
          ok: false,
          error: { code: 'unauthorized', message: RETIRED_API_KEY_MESSAGE },
        });
        expect(response.headers['set-cookie']).toBeUndefined();
        expect(await findUserByLogin(pool, login)).toBeNull();
      });

      it('a cookie with no Authorization header → 401 (the API key is the proof of identity, not the cookie)', async () => {
        const apiKey = await freshClaimableApiKey();
        const login = `claim-cookieonly-${randomUUID().slice(0, 8)}`;
        const app = appWithKeys();
        const claimed = await app.inject({
          method: 'POST',
          url: '/api/auth/claim',
          headers: { ...CSRF_HEADERS, authorization: `Bearer ${apiKey}` },
          payload: { login, displayName: 'Cookie Only', password },
        });
        expect(claimed.statusCode).toBe(200);
        const cookie = await loginAs(app, login, password);

        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/claim',
          headers: { ...CSRF_HEADERS, cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
          payload: {
            login: `claim-should-not-happen-${randomUUID().slice(0, 8)}`,
            displayName: 'Nope',
            password,
          },
        });
        expect(response.statusCode).toBe(401);
      });

      it('missing X-Requested-With → 403 csrf_header_required', async () => {
        const apiKey = await freshClaimableApiKey();
        const app = appWithKeys();
        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/claim',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          payload: {
            login: `claim-nocsrf-${randomUUID().slice(0, 8)}`,
            displayName: 'Nope',
            password,
          },
        });
        expect(response.statusCode).toBe(403);
        expect(response.json()).toMatchObject({
          ok: false,
          error: { code: 'csrf_header_required' },
        });
      });

      it('a weak password → 400 weak_password', async () => {
        const apiKey = await freshClaimableApiKey();
        const app = appWithKeys();
        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/claim',
          headers: { ...CSRF_HEADERS, authorization: `Bearer ${apiKey}` },
          payload: {
            login: `claim-weak-${randomUUID().slice(0, 8)}`,
            displayName: 'Weak Password',
            password: 'short1',
          },
        });
        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({ ok: false, error: { code: 'weak_password' } });
      });

      it('a Handle token as Bearer → 401 (a Handle cannot claim an identity)', async () => {
        const added = await addPrincipal(
          pool,
          workspaceId,
          `Handle Fixture ${randomUUID().slice(0, 8)}`,
        );
        const token = await withWorkspace(
          pool,
          { workspaceId, principalId: added.principalId },
          async (client) => {
            const sessionResult = await client.query<{ id: string }>(
              `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
               values ($1, $2, 'entry', $2, 'active') returning id`,
              [workspaceId, added.principalId],
            );
            const sessionRow = sessionResult.rows[0];
            if (!sessionRow) throw new Error('fixture: session insert produced no row');
            const issued = await issueHandle(client, {
              sessionId: sessionRow.id,
              // A handle-channel capability: `assertValidScope` refuses human-only names such as list_chats.
              scope: { capabilities: ['get_task'], resources: {} },
              ttlSeconds: 3600,
              privateKey,
              basis: { kind: 'role', role: 'member', credential: null },
            });
            return issued.token;
          },
        );

        const app = appWithKeys();
        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/claim',
          headers: { ...CSRF_HEADERS, authorization: `Bearer ${token}` },
          payload: {
            login: `claim-handle-${randomUUID().slice(0, 8)}`,
            displayName: 'Nope',
            password,
          },
        });
        expect(response.statusCode).toBe(401);
        expect(response.json()).toMatchObject({ ok: false, error: { code: 'unauthorized' } });
      });
    });

    // ---- /api/cap/* through the console-session channel ------------------------------------------

    describe('/api/cap/list_chats through the console-session channel', () => {
      const password = 'correct horse battery staple';
      let workspaceId: string;
      let ownerApiKey: string;
      let memberLogin: string;
      let adminOnlyLogin: string;

      beforeAll(async () => {
        const created = await createWorkspace(pool, `auth-routes-cap-ws-${randomUUID()}`, 'Owner');
        workspaceId = created.workspaceId;
        ownerApiKey = created.apiKey;

        // `createWorkspace` already links the owner Principal to a passwordless user (its own
        // derived `ownerLogin`) — only a password is needed to make it a console member.
        memberLogin = created.ownerLogin;
        await setPasswordForLogin(memberLogin, password);

        adminOnlyLogin = `admin-only-${randomUUID().slice(0, 8)}`;
        await createUser(pool, {
          login: adminOnlyLogin,
          displayName: 'Admin Only',
          password,
          platformRole: 'admin',
        });
      });

      it('a platform admin with no memberships anywhere → 403 workspace_required', async () => {
        const app = appWithKeys();
        const cookie = await loginAs(app, adminOnlyLogin, password);
        const response = await app.inject({
          method: 'POST',
          url: '/api/cap/list_chats',
          headers: { ...CSRF_HEADERS, cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
          payload: {},
        });
        expect(response.statusCode).toBe(403);
        expect(response.json()).toMatchObject({ ok: false, error: { code: 'workspace_required' } });
      });

      it('naming a workspace the caller has no membership in → 403 forbidden (generic)', async () => {
        const app = appWithKeys();
        const cookie = await loginAs(app, adminOnlyLogin, password);
        const response = await app.inject({
          method: 'POST',
          url: '/api/cap/list_chats',
          headers: {
            ...CSRF_HEADERS,
            cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}`,
            'x-workspace-id': workspaceId,
          },
          payload: {},
        });
        expect(response.statusCode).toBe(403);
        expect(response.json()).toMatchObject({ ok: false, error: { code: 'forbidden' } });
      });

      it('a workspace member with X-Workspace-Id → 200', async () => {
        const app = appWithKeys();
        const cookie = await loginAs(app, memberLogin, password);
        const response = await app.inject({
          method: 'POST',
          url: '/api/cap/list_chats',
          headers: {
            ...CSRF_HEADERS,
            cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}`,
            'x-workspace-id': workspaceId,
          },
          payload: {},
        });
        expect(response.statusCode).toBe(200);
        expect(response.json().ok).toBe(true);
      });

      it('the same call without X-Requested-With → 403 csrf_header_required', async () => {
        const app = appWithKeys();
        const cookie = await loginAs(app, memberLogin, password);
        const response = await app.inject({
          method: 'POST',
          url: '/api/cap/list_chats',
          headers: {
            'content-type': 'application/json',
            cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}`,
            'x-workspace-id': workspaceId,
          },
          payload: {},
        });
        expect(response.statusCode).toBe(403);
        expect(response.json()).toMatchObject({
          ok: false,
          error: { code: 'csrf_header_required' },
        });
      });

      it('an API key Bearer header with no cookie still works (API key path untouched)', async () => {
        const app = appWithKeys();
        const response = await app.inject({
          method: 'POST',
          url: '/api/cap/list_chats',
          headers: { authorization: `Bearer ${ownerApiKey}`, 'content-type': 'application/json' },
          payload: {},
        });
        expect(response.statusCode).toBe(200);
      });

      it('legacy 906: a service account’s key minted before the ntk_ prefix → 401 unauthorized, saying why', async () => {
        const created = await createWorkspace(pool, `auth-routes-old-svc-${randomUUID()}`, 'Owner');
        const service = await withAdminClient(pool, async (client) => {
          const id = randomUUID();
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'service', 'member', 'Old integration')`,
            [created.workspaceId, id],
          );
          return id;
        });
        const oldKey = await giveKeyMintedBeforeThePrefix(pool, service);
        const app = appWithKeys();
        const response = await app.inject({
          method: 'POST',
          url: '/api/cap/list_chats',
          headers: { authorization: `Bearer ${oldKey}`, 'content-type': 'application/json' },
          payload: {},
        });
        expect(response.statusCode).toBe(401);
        expect(response.json()).toEqual({
          ok: false,
          error: { code: 'unauthorized', message: RETIRED_API_KEY_MESSAGE },
        });
        // A key that was never issued, of any other shape, is told nothing more.
        const unknown = await app.inject({
          method: 'POST',
          url: '/api/cap/list_chats',
          headers: {
            authorization: `Bearer ${generateApiKey()}`,
            'content-type': 'application/json',
          },
          payload: {},
        });
        expect(unknown.statusCode).toBe(401);
        expect(unknown.json()).toMatchObject({
          error: { code: 'unauthorized', message: 'unauthorized' },
        });
      });
    });

    // ---- must_change_password gate ----------------------------------------------------------------

    describe('must_change_password', () => {
      const tempPassword = 'temporary-password-1';
      const newPassword = 'correct horse battery staple 2';
      let workspaceId: string;
      let login: string;

      beforeAll(async () => {
        const created = await createWorkspace(pool, `auth-routes-mcp-ws-${randomUUID()}`, 'Owner');
        workspaceId = created.workspaceId;
        const added = await addPrincipal(pool, workspaceId, 'Temp User', 'member');
        // `addPrincipal` already links this Principal to a passwordless user (its own derived
        // `login`) — set a temporary password with `mustChangePassword: true`.
        login = added.login;
        await setPasswordForLogin(login, tempPassword, true);
      });

      it('login succeeds even though mustChangePassword is set → 200', async () => {
        const app = appWithKeys();
        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: CSRF_HEADERS,
          payload: { login, password: tempPassword },
        });
        expect(response.statusCode).toBe(200);
        expect(response.json().result.user.mustChangePassword).toBe(true);
      });

      it('/api/cap/list_chats → 403 password_change_required', async () => {
        const app = appWithKeys();
        const cookie = await loginAs(app, login, tempPassword);
        const response = await app.inject({
          method: 'POST',
          url: '/api/cap/list_chats',
          headers: {
            ...CSRF_HEADERS,
            cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}`,
            'x-workspace-id': workspaceId,
          },
          payload: {},
        });
        expect(response.statusCode).toBe(403);
        expect(response.json()).toMatchObject({
          ok: false,
          error: { code: 'password_change_required' },
        });
      });

      it('GET /api/auth/me still works (200)', async () => {
        const app = appWithKeys();
        const cookie = await loginAs(app, login, tempPassword);
        const response = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          headers: { cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
        });
        expect(response.statusCode).toBe(200);
      });

      it('POST /api/auth/password with the wrong current password → 401', async () => {
        const app = appWithKeys();
        const cookie = await loginAs(app, login, tempPassword);
        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/password',
          headers: { ...CSRF_HEADERS, cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
          payload: { currentPassword: 'not-the-current-password', newPassword },
        });
        expect(response.statusCode).toBe(401);
      });

      it('POST /api/auth/password with the right current password + new → 200, mustChangePassword false; then list_chats → 200', async () => {
        const app = appWithKeys();
        const cookie = await loginAs(app, login, tempPassword);
        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/password',
          headers: { ...CSRF_HEADERS, cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
          payload: { currentPassword: tempPassword, newPassword },
        });
        expect(response.statusCode).toBe(200);
        expect(response.json().result.user.mustChangePassword).toBe(false);

        const listChats = await app.inject({
          method: 'POST',
          url: '/api/cap/list_chats',
          headers: {
            ...CSRF_HEADERS,
            cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}`,
            'x-workspace-id': workspaceId,
          },
          payload: {},
        });
        expect(listChats.statusCode).toBe(200);
      });
    });

    // ---- PATCH /api/auth/me --------------------------------------------------------------------

    describe('PATCH /api/auth/me', () => {
      const login = `patch-test-${randomUUID().slice(0, 8)}`;
      const password = 'correct horse battery staple';

      beforeAll(async () => {
        await createUser(pool, { login, displayName: 'Old Name', password });
      });

      it('updates displayName → 200', async () => {
        const app = appWithKeys();
        const cookie = await loginAs(app, login, password);
        const response = await app.inject({
          method: 'PATCH',
          url: '/api/auth/me',
          headers: { ...CSRF_HEADERS, cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
          payload: { displayName: 'New Name' },
        });
        expect(response.statusCode).toBe(200);
        expect(response.json().result.user.displayName).toBe('New Name');
      });

      it('an empty displayName → 400', async () => {
        const app = appWithKeys();
        const cookie = await loginAs(app, login, password);
        const response = await app.inject({
          method: 'PATCH',
          url: '/api/auth/me',
          headers: { ...CSRF_HEADERS, cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
          payload: { displayName: '' },
        });
        expect(response.statusCode).toBe(400);
      });

      it('legacy 309: a displayName longer than DISPLAY_NAME_MAX_LENGTH → 400 naming the cap; at the cap → 200', async () => {
        const app = appWithKeys();
        const cookie = await loginAs(app, login, password);
        const patch = (displayName: string) =>
          app.inject({
            method: 'PATCH',
            url: '/api/auth/me',
            headers: { ...CSRF_HEADERS, cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
            payload: { displayName },
          });
        const over = await patch('n'.repeat(DISPLAY_NAME_MAX_LENGTH + 1));
        expect(over.statusCode).toBe(400);
        expect(over.json().error).toMatchObject({ code: 'invalid_params' });
        expect(over.json().error.message).toContain(`at most ${DISPLAY_NAME_MAX_LENGTH}`);
        const at = await patch('n'.repeat(DISPLAY_NAME_MAX_LENGTH));
        expect(at.statusCode).toBe(200);
        expect(at.json().result.user.displayName).toHaveLength(DISPLAY_NAME_MAX_LENGTH);
      });
    });

    // ---- POST /api/auth/logout -------------------------------------------------------------------

    describe('POST /api/auth/logout', () => {
      const login = `logout-test-${randomUUID().slice(0, 8)}`;
      const password = 'correct horse battery staple';

      beforeAll(async () => {
        await createUser(pool, { login, displayName: 'Logout Test', password });
      });

      it('clears the cookie (Max-Age=0) and revokes it server-side — the old cookie then 401s', async () => {
        const app = appWithKeys();
        const cookie = await loginAs(app, login, password);

        const logoutResponse = await app.inject({
          method: 'POST',
          url: '/api/auth/logout',
          headers: { ...CSRF_HEADERS, cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
          // CSRF_HEADERS declares a JSON content type; Fastify rejects an empty JSON body (400).
          payload: {},
        });
        expect(logoutResponse.statusCode).toBe(200);
        const setCookie = setCookieHeader(logoutResponse.headers);
        expect(setCookie).toMatch(/Max-Age=0/);

        const me = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          headers: { cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
        });
        expect(me.statusCode).toBe(401);
      });

      it('R-15: a revocation that fails (500) still clears the cookie', async () => {
        const cookie = await loginAs(appWithKeys(), login, password);
        // Same database, but the one statement that revokes the session fails.
        const failing = createServer({
          pool: poolFailingOn(pool, 'update user_sessions set revoked_at = now() where id = $1'),
          loadHandlePublicKey: async () => publicKey,
          loadHandlePrivateKey: async () => privateKey,
        });

        const response = await failing.inject({
          method: 'POST',
          url: '/api/auth/logout',
          headers: { ...CSRF_HEADERS, cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
          payload: {},
        });
        expect(response.statusCode).toBe(500);
        expect(setCookieHeader(response.headers)).toMatch(
          new RegExp(`^${CONSOLE_SESSION_COOKIE}=; Max-Age=0;`),
        );
      });

      it('R-15: no cookie at all → 200, and the browser is still told to drop it', async () => {
        const response = await appWithKeys().inject({
          method: 'POST',
          url: '/api/auth/logout',
          headers: CSRF_HEADERS,
          payload: {},
        });
        expect(response.statusCode).toBe(200);
        expect(setCookieHeader(response.headers)).toMatch(/Max-Age=0/);
      });
    });

    // ---- POST /api/auth/password: revocation and policy (R-13) ----------------------------------

    describe('POST /api/auth/password revokes the user’s other credentials (R-13)', () => {
      const password = 'correct horse battery staple';
      let workspaceId: string;
      let ownerPrincipalId: string;
      let ownerApiKey: string;
      let login: string;

      beforeAll(async () => {
        const created = await createWorkspace(pool, `auth-routes-r13-ws-${randomUUID()}`, 'Owner');
        workspaceId = created.workspaceId;
        ownerPrincipalId = created.ownerPrincipalId;
        ownerApiKey = created.apiKey;
        login = created.ownerLogin;
        await setPasswordForLogin(login, password);
      });

      function changePassword(
        app: ReturnType<typeof createServer>,
        cookie: string,
        currentPassword: string,
        newPassword: string,
      ) {
        return app.inject({
          method: 'POST',
          url: '/api/auth/password',
          headers: { ...CSRF_HEADERS, cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
          payload: { currentPassword, newPassword },
        });
      }

      function me(app: ReturnType<typeof createServer>, cookie: string) {
        return app.inject({
          method: 'GET',
          url: '/api/auth/me',
          headers: { cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
        });
      }

      /** Legacy 965: the platform audit rows of `who`'s own password changes. */
      async function passwordChangedRows(who: string) {
        return (
          await withAdminClient(pool, (client) =>
            client.query<{
              actor_user_id: string | null;
              actor_principal_id: string | null;
              resource_type: string | null;
              resource_id: string | null;
              acting_through: string | null;
              acting_session_id: string | null;
              payload: Record<string, unknown>;
              user_id: string;
            }>(
              `select a.actor_user_id, a.actor_principal_id, a.resource_type, a.resource_id::text,
                      a.acting_through, a.acting_session_id, a.payload, u.id as user_id
                 from audit_records a join users u on u.login = $1
                where a.workspace_id is null and a.action = 'user.password_changed'
                  and a.resource_id = u.id`,
              [who],
            ),
          )
        ).rows;
      }

      it('a new password under the platform minimum is refused (400 weak_password), the same rule the reset applies', async () => {
        const previous = await withAdminClient(pool, (client) => readPlatformSettings(client));
        await withAdminClient(pool, (client) =>
          updatePlatformSettings(client, { passwordMinLength: 40 }, null),
        );
        try {
          const app = appWithKeys();
          const cookie = await loginAs(app, login, password);
          const rowsBefore = (await passwordChangedRows(login)).length;
          const response = await changePassword(
            app,
            cookie,
            password,
            'only-thirty-characters-long!!!',
          );
          expect(response.statusCode).toBe(400);
          expect(response.json()).toMatchObject({ ok: false, error: { code: 'weak_password' } });
          // Legacy 965: refused before anything changes, so no row (review #493 on #1627).
          expect(await passwordChangedRows(login)).toHaveLength(rowsBefore);
        } finally {
          await withAdminClient(pool, (client) =>
            updatePlatformSettings(
              client,
              { passwordMinLength: previous.settings.passwordMinLength },
              null,
            ),
          );
        }
      });

      it('keeps the session making the change and the running Workers; revokes the other console session, the mcp_session and entry Handles and the API key', async () => {
        const app = appWithKeys();
        const making = await loginAs(app, login, password);
        const other = await loginAs(app, login, password);
        /** A Handle under a fresh session of `kind` on the owner's behalf. */
        const handleUnder = (kind: 'mcp_session' | 'entry' | 'worker_run') =>
          withWorkspace(
            pool,
            { workspaceId, principalId: ownerPrincipalId },
            async (client) => {
              const session = await client.query<{ id: string }>(
                `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
                 values ($1, $2, $3, $2, 'active') returning id`,
                [workspaceId, ownerPrincipalId, kind],
              );
              const sessionId = session.rows[0]?.id;
              if (!sessionId) throw new Error('no session row');
              return issueHandle(client, {
                sessionId,
                scope: { capabilities: ['search'], resources: {} },
                ttlSeconds: 3600,
                privateKey,
                basis: { kind: 'role', role: 'owner', credential: null },
              });
            },
            { skipRoleSwitch: true },
          );
        const mcp = await handleUnder('mcp_session');
        const entry = await handleUnder('entry');
        const worker = await handleUnder('worker_run');
        const keyBefore = await app.inject({
          method: 'POST',
          url: '/api/cap/get_workspace',
          headers: { authorization: `Bearer ${ownerApiKey}`, 'content-type': 'application/json' },
          payload: {},
        });
        expect(keyBefore.statusCode).toBe(200);
        // Every console session of the user's still live — `other` and any an earlier test here
        // left signed in — but the one making the change.
        const otherConsoleSessions =
          Number(
            (
              await withAdminClient(pool, (client) =>
                client.query<{ n: string }>(
                  `select count(*)::text as n from user_sessions s join users u on u.id = s.user_id
                  where u.login = $1 and s.revoked_at is null and s.expires_at > now()`,
                  [login],
                ),
              )
            ).rows[0]?.n,
          ) - 1;
        expect(otherConsoleSessions).toBeGreaterThanOrEqual(1);

        const response = await changePassword(
          app,
          making,
          password,
          'correct horse battery staple, changed',
        );
        expect(response.statusCode).toBe(200);

        // Legacy 965: one platform row, the user's own, with what the change revoked in counts —
        // the other console sessions and the one membership — and no password.
        const rows = await passwordChangedRows(login);
        expect(rows).toHaveLength(1);
        const [row] = rows;
        expect(row).toMatchObject({
          actor_user_id: row?.user_id,
          actor_principal_id: null,
          resource_type: 'user',
          resource_id: row?.user_id,
          // Legacy 977: 「经由：本人」 finds it, as it finds the administrator's reset.
          acting_through: 'person',
          acting_session_id: null,
        });
        expect(row?.payload).toMatchObject({
          login,
          required: false,
          consoleSessionsRevoked: otherConsoleSessions,
          membershipAccessRevoked: 1,
        });
        expect(JSON.stringify(row?.payload)).not.toContain('correct horse');
        // No field reads as a secret's: the audit pages and the kernel's reads mask by name, and a
        // count under `…Credentials…` showed as `[redacted]` (web-e2e on #1627).
        expect(maskSecretFields(row?.payload)).toEqual(row?.payload);

        expect((await me(app, making)).statusCode).toBe(200);
        expect((await me(app, other)).statusCode).toBe(401);
        const keyAfter = await app.inject({
          method: 'POST',
          url: '/api/cap/get_workspace',
          headers: { authorization: `Bearer ${ownerApiKey}`, 'content-type': 'application/json' },
          payload: {},
        });
        expect(keyAfter.statusCode).toBe(401);
        const revokedAt = async (jti: string) =>
          (
            await withAdminClient(pool, (client) =>
              client.query<{ revoked_at: Date | null }>(
                'select revoked_at from capability_handles where jti = $1',
                [jti],
              ),
            )
          ).rows[0]?.revoked_at ?? null;
        expect(await revokedAt(mcp.jti)).not.toBeNull();
        expect(await revokedAt(entry.jti)).not.toBeNull();
        // A Worker the person started keeps its LLM access through their own password change.
        expect(await revokedAt(worker.jti)).toBeNull();
      }, 30_000);

      it('wrong current passwords count toward the login lockout: the 5th locks, then 423 even with the right one', async () => {
        const user = `r13-lock-${randomUUID().slice(0, 8)}`;
        await createUser(pool, { login: user, displayName: 'R13 Lock', password });
        const app = appWithKeys();
        const cookie = await loginAs(app, user, password);
        for (let i = 0; i < 5; i++) {
          const wrong = await changePassword(app, cookie, `wrong-${i}-password`, `${password} new`);
          expect(wrong.statusCode).toBe(401);
        }
        const locked = await changePassword(app, cookie, password, `${password} new`);
        expect(locked.statusCode).toBe(423);
        expect(locked.json()).toMatchObject({ ok: false, error: { code: 'locked' } });
        // Legacy 965: a refused change changed nothing and writes no row (the lockout counts it).
        expect(await passwordChangedRows(user)).toEqual([]);
        // Legacy 1248: the lock is the same event here, so the same row.
        const [lock, ...others] = await lockRows(user);
        expect(others).toEqual([]);
        expect(lock).toMatchObject({
          actor_user_id: null,
          acting_through: 'system',
          payload: { during: 'password_change' },
        });
      }, 30_000);
    });

    // ---- a disabled user --------------------------------------------------------------------------

    describe('a disabled user', () => {
      const login = `disabled-test-${randomUUID().slice(0, 8)}`;
      const password = 'correct horse battery staple';
      let userId: string;
      let cookie: string;

      beforeAll(async () => {
        const user = await createUser(pool, { login, displayName: 'Disabled Test', password });
        userId = user.id;
        const app = appWithKeys();
        cookie = await loginAs(app, login, password);
        await withWorkspace(
          pool,
          { workspaceId: randomUUID(), principalId: randomUUID() },
          async (client) => {
            await client.query("update users set status = 'disabled' where id = $1", [userId]);
          },
          { skipRoleSwitch: true },
        );
      });

      it('an existing cookie now 401s', async () => {
        const app = appWithKeys();
        const me = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          headers: { cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
        });
        expect(me.statusCode).toBe(401);
      });

      it('a fresh login attempt → 403 disabled', async () => {
        const app = appWithKeys();
        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: CSRF_HEADERS,
          payload: { login, password },
        });
        expect(response.statusCode).toBe(403);
        expect(response.json()).toMatchObject({ ok: false, error: { code: 'disabled' } });
      });
    });
  },
);
