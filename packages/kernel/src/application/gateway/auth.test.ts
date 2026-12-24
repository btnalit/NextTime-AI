import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool, QueryResult } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { lockAuthoritiesForChange } from '../../governance/capability/index.js';
import {
  HIGH_CONFIDENCE_SECRET_PATTERNS,
  scrubSecretValues,
} from '../../governance/redaction/index.js';
import { createUser, createUserSession, revokeUserSession } from '../identity/index.js';
import {
  authenticateHuman,
  generateApiKey,
  hashApiKey,
  isPlatformApiKeyShape,
  isRetiredApiKeyShape,
  lookupMembershipPrincipal,
  lookupPrincipalByApiKey,
  openWebSession,
  withAdminClient,
} from './auth.js';

/**
 * application/gateway/auth.test: `hashApiKey` unit tests (pure) plus DB-gated integration tests
 * for the human channel's DB-backed lookups (docs/development-tasks.md S1.3, item 1) — same
 * `describe.runIf(DATABASE_URL !== undefined)` pattern as substrate/invariants.test.ts.
 */

describe('hashApiKey', () => {
  it('is deterministic sha256 hex', () => {
    expect(hashApiKey('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('different inputs hash differently', () => {
    expect(hashApiKey('key-a')).not.toBe(hashApiKey('key-b'));
  });
});

/** A key of the shape the kernel minted before the `ntk_` prefix (legacy 906): 32 random bytes in
 *  base64url, bare. */
function preprefixKey(): string {
  return generateApiKey().slice('ntk_'.length);
}

describe('isPlatformApiKeyShape (legacy 906: a key minted before the prefix never authenticates)', () => {
  it('accepts every key generateApiKey mints', () => {
    for (let i = 0; i < 200; i += 1) expect(isPlatformApiKeyShape(generateApiKey())).toBe(true);
  });

  it('refuses a key minted before the prefix, and anything else that is not exactly the prefix and 43 base64url characters', () => {
    const tail = preprefixKey();
    for (const token of [
      tail,
      `ntk_${tail.slice(1)}`,
      `ntk_${tail}A`,
      `NTK_${tail}`,
      `ntk_${tail.slice(1)}=`,
      `ntk_${tail.slice(1)}+`,
      `ntk_${tail.slice(1)}/`,
      `ntk_${tail}\n`,
      ` ntk_${tail}`,
      `xntk_${tail}`,
      'ntk_',
      '',
      'eyJhbGciOiJFZERTQSJ9.e30.c2ln',
    ]) {
      expect(isPlatformApiKeyShape(token), JSON.stringify(token)).toBe(false);
    }
  });

  it('isRetiredApiKeyShape names only the bare shape minted before, never a key of today or a Handle', () => {
    const tail = preprefixKey();
    expect(isRetiredApiKeyShape(tail)).toBe(true);
    for (const token of [
      generateApiKey(),
      tail.slice(1),
      `${tail}A`,
      `${tail.slice(1)}=`,
      'eyJhbGciOiJFZERTQSJ9.e30.c2ln',
    ]) {
      expect(isRetiredApiKeyShape(token), token).toBe(false);
    }
  });

  it('every key it accepts is one the redaction hides wherever it is pasted — the full set and the high-confidence one', () => {
    for (const key of [
      generateApiKey(),
      generateApiKey(),
      `ntk_${'A'.repeat(43)}`,
      `ntk_${'-'.repeat(43)}`,
      `ntk_${'_'.repeat(43)}`,
      `ntk_${'0'.repeat(43)}`,
    ]) {
      expect(isPlatformApiKeyShape(key)).toBe(true);
      for (const text of [key, `my key is ${key}, keep it`, `{"note":"${key}"}`]) {
        expect(scrubSecretValues(text).value).not.toContain(key.slice(4));
        expect(
          scrubSecretValues(text, { patterns: HIGH_CONFIDENCE_SECRET_PATTERNS }).value,
        ).not.toContain(key.slice(4));
      }
    }
  });
});

const DATABASE_URL = process.env.DATABASE_URL;

const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

describe.runIf(DATABASE_URL !== undefined)('gateway/auth — integration (real Postgres)', () => {
  let pool: Pool;
  let workspaceId: string;

  async function adminInsertWorkspace(name: string): Promise<string> {
    const id = randomUUID();
    await withWorkspace(
      pool,
      { workspaceId: id, principalId: randomUUID() },
      async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [id, name]);
      },
      { skipRoleSwitch: true },
    );
    return id;
  }

  function adminExec(sql: string, params: unknown[]): Promise<QueryResult> {
    return withWorkspace(
      pool,
      { workspaceId, principalId: randomUUID() },
      (client) => client.query(sql, params),
      { skipRoleSwitch: true },
    );
  }

  async function adminInsertPrincipalWithKey(opts: {
    role: string;
    displayName: string;
    apiKey: string;
  }): Promise<string> {
    const id = randomUUID();
    await withWorkspace(
      pool,
      { workspaceId, principalId: id },
      async (client) => {
        await client.query(
          `insert into principals (workspace_id, id, kind, role, display_name, api_key_hash)
           values ($1, $2, 'human', $3, $4, $5)`,
          [workspaceId, id, opts.role, opts.displayName, hashApiKey(opts.apiKey)],
        );
      },
      { skipRoleSwitch: true },
    );
    return id;
  }

  beforeAll(async () => {
    pool = createPool();
    await runMigrations(pool, MIGRATIONS_DIR);
    workspaceId = await adminInsertWorkspace('gateway-auth-test-workspace');
  });

  afterAll(async () => {
    await pool.end();
  });

  it('lookupPrincipalByApiKey finds a principal by its key before the workspace is known', async () => {
    const apiKey = generateApiKey();
    const principalId = await adminInsertPrincipalWithKey({
      role: 'member',
      displayName: 'Alice',
      apiKey,
    });

    const found = await lookupPrincipalByApiKey(pool, apiKey);
    expect(found?.id).toBe(principalId);
    expect(found?.workspaceId).toBe(workspaceId);
    expect(found?.role).toBe('member');
  });

  it('lookupPrincipalByApiKey returns null for an unknown key', async () => {
    const found = await lookupPrincipalByApiKey(pool, generateApiKey());
    expect(found).toBeNull();
  });

  it('a key minted before the ntk_ prefix resolves to no Principal although its hash is registered (legacy 906)', async () => {
    const oldKey = preprefixKey();
    await adminInsertPrincipalWithKey({ role: 'owner', displayName: 'Old', apiKey: oldKey });

    expect(await lookupPrincipalByApiKey(pool, oldKey)).toBeNull();
    expect(await authenticateHuman(pool, oldKey)).toBeNull();
    const sessions = await withWorkspace(
      pool,
      { workspaceId, principalId: randomUUID() },
      (client) =>
        client.query(
          `select 1 from sessions s join principals p
              on p.workspace_id = s.workspace_id and p.id = s.principal_id
            where p.api_key_hash = $1`,
          [hashApiKey(oldKey)],
        ),
      { skipRoleSwitch: true },
    );
    expect(sessions.rows).toHaveLength(0);
  });

  it('authenticateHuman creates a web session on first call and reuses it on the next', async () => {
    const apiKey = generateApiKey();
    await adminInsertPrincipalWithKey({ role: 'member', displayName: 'Bob', apiKey });

    const first = await authenticateHuman(pool, apiKey);
    expect(first?.session.kind).toBe('web');
    expect(first?.session.onBehalfOf).toBe(first?.principal.id);

    const second = await authenticateHuman(pool, apiKey);
    expect(second?.session.id).toBe(first?.session.id);
  });

  it('authenticateHuman returns null for an unknown key (no session created)', async () => {
    const result = await authenticateHuman(pool, generateApiKey());
    expect(result).toBeNull();
  });

  it('authenticateHuman opens a new web session once the last one was revoked', async () => {
    const apiKey = generateApiKey();
    await adminInsertPrincipalWithKey({ role: 'member', displayName: 'Carol', apiKey });
    const first = await authenticateHuman(pool, apiKey);
    await adminExec("update sessions set status = 'revoked' where workspace_id = $1 and id = $2", [
      workspaceId,
      first?.session.id,
    ]);

    const second = await authenticateHuman(pool, apiKey);
    expect(second?.session.status).toBe('active');
    expect(second?.session.id).not.toBe(first?.session.id);
  });

  // Legacy 1192: a caller is looked up in one transaction, and their session opened in the next.
  it.each<[string, (as: { principalId: string; consoleSessionId: string }) => Promise<unknown>]>([
    [
      'their membership was disabled',
      ({ principalId }) =>
        adminExec('update principals set disabled_at = now() where id = $1', [principalId]),
    ],
    ['they signed out', ({ consoleSessionId }) => revokeUserSession(pool, consoleSessionId)],
  ])('openWebSession opens nothing for a person looked up before %s', async (_name, change) => {
    const { id: userId } = await createUser(pool, {
      login: `auth-${randomUUID().slice(0, 8)}`,
      displayName: 'Dave',
      platformRole: 'user',
    });
    const principalId = await adminInsertPrincipalWithKey({
      role: 'member',
      displayName: 'Dave',
      apiKey: generateApiKey(),
    });
    await adminExec('update principals set user_id = $2 where id = $1', [principalId, userId]);
    const { id: consoleSessionId } = await createUserSession(pool, userId);
    const principal = await lookupMembershipPrincipal(pool, { userId, workspaceId });
    if (!principal) throw new Error('no membership');
    await change({ principalId, consoleSessionId });

    const credential = { kind: 'console_session', userId, consoleSessionId } as const;
    expect(await openWebSession(pool, principal, credential)).toBeNull();
    const { rows } = await adminExec('select 1 from sessions where principal_id = $1', [
      principalId,
    ]);
    expect(rows).toEqual([]);
  });

  it('openWebSession opens nothing for a key replaced since it was looked up', async () => {
    const apiKey = generateApiKey();
    await adminInsertPrincipalWithKey({ role: 'member', displayName: 'Erin', apiKey });
    const principal = await lookupPrincipalByApiKey(pool, apiKey);
    if (!principal) throw new Error('unknown key');
    const { id: principalId } = principal;
    await adminExec('update principals set api_key_hash = $2 where id = $1', [
      principalId,
      hashApiKey(generateApiKey()),
    ]);

    const credential = { kind: 'api_key', principalId, apiKeyHash: hashApiKey(apiKey) } as const;
    expect(await openWebSession(pool, principal, credential)).toBeNull();
  });

  it('opens no session for a key being replaced just then: it waits for that change and reads it', async () => {
    const apiKey = generateApiKey();
    const principalId = await adminInsertPrincipalWithKey({
      role: 'member',
      displayName: 'Frank',
      apiKey,
    });
    let authentication: ReturnType<typeof authenticateHuman> | undefined;
    await withAdminClient(pool, async (client) => {
      await lockAuthoritiesForChange(client, { principalIds: [principalId] });
      const { rows } = await client.query<{ pid: number }>('select pg_backend_pid() as pid');
      authentication = authenticateHuman(pool, apiKey);
      await vi.waitFor(async () => {
        const waiting = await pool.query(
          'select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))',
          [rows[0]?.pid],
        );
        expect(waiting.rows).toHaveLength(1);
      }, 5000);
      await client.query('update principals set api_key_hash = $2 where id = $1', [
        principalId,
        hashApiKey(generateApiKey()),
      ]);
    });
    expect(await authentication).toBeNull();
  });
});
