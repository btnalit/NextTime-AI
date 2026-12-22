import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';

/**
 * governance/capability/service-session-expiry.integration.test (legacy 1139): governance 0050
 * gives a service session opened before it the end of its Handle, and leaves every other session as
 * it was. The issuers' own half — a session opened from now on ends with its Handle — is in
 * platform-gates.integration.test.ts (`issue_service_handle`) and cli/bootstrap.test.ts.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');
const MIGRATION_0050 = path.join(MIGRATIONS_DIR, 'governance', '0050_service_session_expiry.sql');

const EARLY = '2030-01-01T00:00:00.000Z';
const LATE = '2030-06-01T00:00:00.000Z';
const PAST = '2020-01-01T00:00:00.000Z';

describe.runIf(DATABASE_URL !== undefined)(
  'governance 0050 — a service session ends with its Handle (integration, real Postgres)',
  () => {
    let pool: Pool;
    const workspaceId = randomUUID();
    const serviceId = randomUUID();

    // As the table owner, the way the migration itself runs.
    const asOwner = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: serviceId }, fn, { skipRoleSwitch: true });

    /** A session as a release before 0050 left it, with the ends of the Handles issued under it. */
    async function openSession(input: {
      readonly kind?: string;
      readonly status?: string;
      readonly expiresAt?: string;
      readonly handles: readonly string[];
    }): Promise<string> {
      return asOwner(async (client) => {
        const session = await client.query<{ id: string }>(
          `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status, expires_at)
           values ($1, $2, $3, $2, 'active', $4) returning id`,
          [workspaceId, serviceId, input.kind ?? 'service', input.expiresAt ?? null],
        );
        const id = session.rows[0]?.id as string;
        for (const expiresAt of input.handles) {
          await client.query(
            `insert into capability_handles
               (workspace_id, jti, session_id, on_behalf_of, scope, expires_at)
             values ($1, $2, $3, $4, '{"capabilities":["search"],"resources":{}}', $5)`,
            [workspaceId, randomUUID(), id, serviceId, expiresAt],
          );
        }
        if (input.status !== undefined) {
          await client.query('update sessions set status = $2 where id = $1', [id, input.status]);
        }
        return id;
      });
    }

    async function endOf(sessionId: string): Promise<string | null> {
      const result = await asOwner((client) =>
        client.query<{ expires_at: Date | null }>('select expires_at from sessions where id = $1', [
          sessionId,
        ]),
      );
      return result.rows[0]?.expires_at?.toISOString() ?? null;
    }

    /** 0050's one statement, run on this workspace's rows only. */
    async function backfill(): Promise<number> {
      const statement = /^update sessions s\n[\s\S]*?;$/m.exec(
        readFileSync(MIGRATION_0050, 'utf8'),
      );
      expect(statement).not.toBeNull();
      const scoped = (statement?.[0] as string).replace(
        "and s.kind = 'service'",
        "and s.workspace_id = $1 and s.kind = 'service'",
      );
      expect(scoped).toContain('$1');
      const result = await asOwner((client) => client.query(scoped, [workspaceId]));
      return result.rowCount ?? 0;
    }

    beforeAll(async () => {
      pool = createPool({ connectionString: DATABASE_URL });
      await runMigrations(pool, MIGRATIONS_DIR);
      await asOwner(async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          `service-session-expiry-${workspaceId}`,
        ]);
        await client.query(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, 'service', 'member', 'collector')`,
          [workspaceId, serviceId],
        );
      });
    });

    afterAll(async () => {
      await pool.end();
    });

    it('fills in active service sessions with no end, and nothing else', async () => {
      const live = await openSession({ handles: [LATE] });
      const over = await openSession({ handles: [PAST] });
      const several = await openSession({ handles: [LATE, EARLY] });
      const noHandle = await openSession({ handles: [] });
      const revoked = await openSession({ handles: [LATE], status: 'revoked' });
      const alreadySet = await openSession({ handles: [LATE], expiresAt: EARLY });
      const client = await openSession({ kind: 'mcp_session', handles: [LATE] });
      const entry = await openSession({ kind: 'entry', handles: [LATE] });

      expect(await backfill()).toBe(3);

      expect(await endOf(live)).toBe(LATE);
      expect(await endOf(over)).toBe(PAST);
      expect(await endOf(several)).toBe(LATE);
      expect(await endOf(noHandle)).toBeNull();
      expect(await endOf(revoked)).toBeNull();
      expect(await endOf(alreadySet)).toBe(EARLY);
      expect(await endOf(client)).toBeNull();
      expect(await endOf(entry)).toBeNull();

      // Run again, it finds nothing left to fill.
      expect(await backfill()).toBe(0);
    });
  },
);
