import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from './migrate.js';
import { createPool, withWorkspace } from './pool.js';

/**
 * adapters/db/principal-api-key-id.integration.test (legacy 1118, core 0070): the API key a
 * Principal holds has an id, and the id changes whenever the key does — a new key or a replaced
 * one gets a new id, a cleared one (by any write, the disabling one core 0059 rewrites included)
 * takes it away, and nothing else moves it. A Task started with the key records the id
 * (task/0022), never the key's hash.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');
const MIGRATION_0070 = path.join(MIGRATIONS_DIR, 'core', '0070_principal_api_key_id.sql');
const CONSTRAINT = 'principals_api_key_id_with_hash';

const newKeyHash = () => randomBytes(32).toString('hex');

describe.runIf(DATABASE_URL !== undefined)(
  'adapters/db — an API key’s id changes with the key (integration, real Postgres)',
  () => {
    let pool: Pool;
    const workspaceId = randomUUID();
    const ownerId = randomUUID();

    const asApp = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: ownerId }, fn);
    const asSuperuser = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: ownerId }, fn, { skipRoleSwitch: true });

    /** Runs `fn` as the superuser on a transaction that is always rolled back. */
    async function rolledBack<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('begin');
        return await fn(client);
      } finally {
        await client.query('rollback');
        client.release();
      }
    }

    async function service(label: string, hash: string | null = newKeyHash()): Promise<string> {
      const id = randomUUID();
      await asSuperuser((client) =>
        client.query(
          `insert into principals (workspace_id, id, kind, role, display_name, api_key_hash)
           values ($1, $2, 'service', 'member', $3, $4)`,
          [workspaceId, id, label, hash],
        ),
      );
      return id;
    }

    async function keyOf(id: string) {
      const result = await asSuperuser((client) =>
        client.query<{ hash: string | null; keyId: string | null }>(
          `select api_key_hash as hash, api_key_id as "keyId" from principals
            where workspace_id = $1 and id = $2`,
          [workspaceId, id],
        ),
      );
      const row = result.rows[0];
      if (!row) throw new Error(`no Principal ${id}`);
      return row;
    }

    const write = (id: string, set: string, params: readonly unknown[] = []) =>
      asApp((client) =>
        client.query(`update principals set ${set} where workspace_id = $1 and id = $2`, [
          workspaceId,
          id,
          ...params,
        ]),
      );

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      await asSuperuser(async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          'principal-api-key-id',
        ]);
        await client.query(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, 'human', 'owner', 'Key Owner')`,
          [workspaceId, ownerId],
        );
      });
    });

    afterAll(async () => {
      await pool?.end();
    });

    it('a key gets an id of its own when it is issued; no key, no id, whatever the write names', async () => {
      const keyed = await service('Issued a key');
      const other = await service('Issued another');
      const first = await keyOf(keyed);
      expect(first.keyId).toMatch(/^[0-9a-f-]{36}$/);
      expect((await keyOf(other)).keyId).not.toBe(first.keyId);

      const keyless = await service('No key', null);
      expect(await keyOf(keyless)).toEqual({ hash: null, keyId: null });
      await asSuperuser((client) =>
        client.query(
          `insert into principals (workspace_id, id, kind, role, display_name, api_key_id)
           values ($1, $2, 'service', 'member', 'An id with no key', $3)`,
          [workspaceId, randomUUID(), randomUUID()],
        ),
      );
      const written = await asSuperuser((client) =>
        client.query<{ n: number }>(
          `select count(*)::int as n from principals
            where workspace_id = $1 and display_name = 'An id with no key' and api_key_id is null`,
          [workspaceId],
        ),
      );
      expect(written.rows[0]?.n).toBe(1);
    });

    it('replacing the key gives a new id, clearing it takes the id away, and nothing else moves it', async () => {
      const id = await service('Rotated');
      const issued = await keyOf(id);

      // Not a new key: the same hash written again, another column, or the id itself.
      await write(id, 'api_key_hash = api_key_hash');
      await write(id, "display_name = 'Rotated, renamed'");
      await write(id, 'api_key_id = $3', [randomUUID()]);
      expect(await keyOf(id)).toEqual(issued);

      // `rotate_api_key`.
      const rotatedHash = newKeyHash();
      await write(id, 'api_key_hash = $3', [rotatedHash]);
      const rotated = await keyOf(id);
      expect(rotated.hash).toBe(rotatedHash);
      expect(rotated.keyId).not.toBeNull();
      expect(rotated.keyId).not.toBe(issued.keyId);

      // A reset or a password change.
      await write(id, 'api_key_hash = null');
      expect(await keyOf(id)).toEqual({ hash: null, keyId: null });

      // A key issued again is another key.
      await write(id, 'api_key_hash = $3', [issued.hash]);
      const reissued = await keyOf(id);
      expect(reissued.keyId).not.toBeNull();
      expect([issued.keyId, rotated.keyId]).not.toContain(reissued.keyId);
    });

    it('disabling a service Principal that holds a key succeeds and clears the key and its id together (core 0059 clears the key in a trigger, so this one must not fire only on `UPDATE OF api_key_hash`)', async () => {
      const id = await service('Disabled');
      expect((await keyOf(id)).keyId).not.toBeNull();
      // The write names only `disabled_at`; the key is cleared by 0059's trigger, not by the write.
      const written = await asApp((client) =>
        client.query<{ api_key_hash: string | null; api_key_id: string | null; disabled: boolean }>(
          `update principals set disabled_at = now() where workspace_id = $1 and id = $2
           returning api_key_hash, api_key_id, disabled_at is not null as disabled`,
          [workspaceId, id],
        ),
      );
      expect(written.rows).toEqual([{ api_key_hash: null, api_key_id: null, disabled: true }]);
      expect(await keyOf(id)).toEqual({ hash: null, keyId: null });
    });

    it('a key without an id, or an id without a key, is refused by the constraint should the trigger not run', async () => {
      const id = await service('Unguarded');
      for (const set of ['api_key_id = null', 'api_key_hash = null']) {
        const err = await rolledBack(async (client) => {
          await client.query('alter table principals disable trigger principals_rekey_api_key_id');
          return client
            .query(`update principals set ${set} where workspace_id = $1 and id = $2`, [
              workspaceId,
              id,
            ])
            .then(
              () => undefined,
              (caught: { constraint?: string }) => caught,
            );
        });
        expect(err?.constraint, set).toBe(CONSTRAINT);
      }
    });

    it('the migration gives every key already issued an id, and a second run changes nothing', async () => {
      const migration = readFileSync(MIGRATION_0070, 'utf8');
      const before = await service('Issued before 0070');
      const keyless = await service('No key before 0070', null);
      const result = await rolledBack(async (client) => {
        // As the row stood before 0070: a key with no id.
        await client.query(`alter table principals drop constraint ${CONSTRAINT}`);
        await client.query('alter table principals disable trigger principals_rekey_api_key_id');
        await client.query(
          'update principals set api_key_id = null where workspace_id = $1 and id = $2',
          [workspaceId, before],
        );
        await client.query('alter table principals enable trigger principals_rekey_api_key_id');
        await client.query(migration);
        const once = await client.query<{ id: string; api_key_id: string | null }>(
          'select id, api_key_id from principals where workspace_id = $1 and id = any($2::uuid[])',
          [workspaceId, [before, keyless]],
        );
        await client.query(migration);
        const twice = await client.query<{ id: string; api_key_id: string | null }>(
          'select id, api_key_id from principals where workspace_id = $1 and id = any($2::uuid[])',
          [workspaceId, [before, keyless]],
        );
        const constraint = await client.query(
          `select 1 from pg_constraint
            where conrelid = 'principals'::regclass and conname = $1 and convalidated`,
          [CONSTRAINT],
        );
        return { once: once.rows, twice: twice.rows, constraint: constraint.rowCount };
      });
      const idOf = (rows: readonly { id: string; api_key_id: string | null }[], id: string) =>
        rows.find((row) => row.id === id)?.api_key_id;
      expect(idOf(result.once, before)).toMatch(/^[0-9a-f-]{36}$/);
      expect(idOf(result.once, keyless)).toBeNull();
      expect(idOf(result.twice, before)).toBe(idOf(result.once, before));
      expect(result.constraint).toBe(1);
    });
  },
);
