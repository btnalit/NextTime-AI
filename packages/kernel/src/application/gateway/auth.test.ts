import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import {
  HIGH_CONFIDENCE_SECRET_PATTERNS,
  scrubSecretValues,
} from '../../governance/redaction/index.js';
import {
  authenticateHuman,
  generateApiKey,
  hashApiKey,
  isPlatformApiKeyShape,
  isRetiredApiKeyShape,
  lookupPrincipalByApiKey,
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
});
