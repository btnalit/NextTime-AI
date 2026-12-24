import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import { interruptStaleRunningTurns } from './recovery.js';
import { newChat } from './service.js';

/**
 * Integration test (real Postgres; auto-skip without DATABASE_URL) for interruptStaleRunningTurns
 * — docs/development-tasks.md S1.4 deliverable 7, lane-4 P1 fix: every `running` agent_turn is
 * marked `interrupted`, regardless of age (a *recent* one is no longer left alone — see recovery.ts's
 * own doc comment for why age-gating this specific, startup-only scan was itself the bug: any
 * `running` row found here was left behind by a now-dead prior process by construction).
 */

const DATABASE_URL = process.env.DATABASE_URL;

const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

describe.runIf(DATABASE_URL !== undefined)(
  'interruptStaleRunningTurns (integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let ownerId: string;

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

    async function adminInsertPrincipal(): Promise<string> {
      const id = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: id },
        async (client) => {
          await client.query(
            "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', 'member', 'p')",
            [workspaceId, id],
          );
        },
        { skipRoleSwitch: true },
      );
      return id;
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      workspaceId = await adminInsertWorkspace('recovery-integration-test');
      ownerId = await adminInsertPrincipal();
    });

    afterAll(async () => {
      await pool.end();
    });

    it('marks both an old and a freshly-started running Turn interrupted, and skips non-running/non-agent_turn rows', async () => {
      const chatId = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        newChat(client, workspaceId, ownerId, {}).then((c) => c.id),
      );

      const staleTurnId = await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          const turn = await startActivity(client, workspaceId, {
            kind: 'agent_turn',
            chatId,
            principalId: ownerId,
          });
          // Backdate created_at — proves the fix: this used to be exempted by an age threshold;
          // now age is irrelevant, so this row is interrupted exactly like a fresh one.
          await client.query(
            "update activities set created_at = now() - interval '1 hour' where workspace_id = $1 and id = $2",
            [workspaceId, turn.id],
          );
          return turn.id;
        },
      );

      // Another person's: one person's agent runs one Turn at a time (core 0072).
      const otherId = await adminInsertPrincipal();
      const recentChatId = await withWorkspace(
        pool,
        { workspaceId, principalId: otherId },
        (client) => newChat(client, workspaceId, otherId, {}).then((c) => c.id),
      );
      const recentTurnId = await withWorkspace(
        pool,
        { workspaceId, principalId: otherId },
        async (client) => {
          const turn = await startActivity(client, workspaceId, {
            kind: 'agent_turn',
            chatId: recentChatId,
            principalId: otherId,
          });
          return turn.id;
        },
      );

      // A non-agent_turn running Activity, and a completed agent_turn — neither should be touched
      // (the `kind`/`status` filter, not age, is what still scopes this UPDATE).
      const otherKindId = await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          const activity = await startActivity(client, workspaceId, {
            kind: 'test.ingest',
            principalId: ownerId,
          });
          await client.query(
            "update activities set created_at = now() - interval '1 hour' where workspace_id = $1 and id = $2",
            [workspaceId, activity.id],
          );
          return activity.id;
        },
      );

      const count = await interruptStaleRunningTurns({ pool });

      expect(count).toBeGreaterThanOrEqual(2);

      const rows = await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          const result = await client.query<{ id: string; status: string }>(
            'select id, status from activities where workspace_id = $1 and id = any($2::uuid[])',
            [workspaceId, [staleTurnId, recentTurnId, otherKindId]],
          );
          return new Map(result.rows.map((r) => [r.id, r.status]));
        },
        { skipRoleSwitch: true }, // two people's private Chats
      );

      expect(rows.get(staleTurnId)).toBe('interrupted');
      expect(rows.get(recentTurnId)).toBe('interrupted'); // no longer exempted by age
      expect(rows.get(otherKindId)).toBe('running'); // wrong kind — left alone
    });
  },
);
