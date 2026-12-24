import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import { newChat } from '../chat/index.js';
import type { EgressObservationInput } from './egress-observations.js';
import { recordEgressObservations } from './egress-observations.js';

/**
 * Integration test (real Postgres; auto-skip without DATABASE_URL) for
 * `recordEgressObservations` — docs/development-tasks.md S1.10 kernel gap deliverable: a running
 * Turn gets `metadata.egress` appended and a matching `outbox` row exists.
 */

const DATABASE_URL = process.env.DATABASE_URL;

const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

describe.runIf(DATABASE_URL !== undefined)(
  'recordEgressObservations (integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let principalId: string;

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

    async function adminInsertPrincipal(forWorkspaceId: string): Promise<string> {
      const id = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId: forWorkspaceId, principalId: id },
        async (client) => {
          await client.query(
            "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', 'member', 'p')",
            [forWorkspaceId, id],
          );
        },
        { skipRoleSwitch: true },
      );
      return id;
    }

    /** `adminSessionId`: an admin agent's Turn under that session (S11 AA4c-2), as `sendChatMessage`
     *  records it — the Chat's own kind is not what attribution reads. */
    async function startRunningTurn(adminSessionId?: string): Promise<string> {
      return withWorkspace(pool, { workspaceId, principalId }, async (client) => {
        const chat = await newChat(client, workspaceId, principalId, {});
        const turn = await startActivity(client, workspaceId, {
          kind: 'agent_turn',
          chatId: chat.id,
          principalId,
          ...(adminSessionId === undefined
            ? {}
            : { metadata: { sessionKind: 'admin_agent', sessionId: adminSessionId } }),
        });
        return turn.id;
      });
    }

    async function readActivity(
      activityId: string,
    ): Promise<{ status: string; metadata: Record<string, unknown> }> {
      return withWorkspace(pool, { workspaceId, principalId }, async (client) => {
        const result = await client.query<{ status: string; metadata: Record<string, unknown> }>(
          'select status, metadata from activities where workspace_id = $1 and id = $2',
          [workspaceId, activityId],
        );
        const row = result.rows[0];
        if (!row) throw new Error('activity not found');
        return row;
      });
    }

    async function readOutboxEvents(): Promise<
      readonly { event_type: string; payload: Record<string, unknown> }[]
    > {
      return withWorkspace(pool, { workspaceId, principalId }, async (client) => {
        const result = await client.query<{
          event_type: string;
          payload: Record<string, unknown>;
        }>(
          `select event_type, payload from outbox
           where workspace_id = $1 and event_type = 'EgressObserved'
           order by id asc`,
          [workspaceId],
        );
        return result.rows;
      });
    }

    function observation(overrides: Partial<EgressObservationInput> = {}): EgressObservationInput {
      return {
        sourceId: `entry:${workspaceId}:${principalId}`,
        hostname: 'example.com',
        port: 443,
        bytesIn: 4096,
        bytesOut: 128,
        allowed: true,
        at: new Date().toISOString(),
        ...overrides,
      };
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      workspaceId = await adminInsertWorkspace('egress-observations-integration-test');
    });

    afterAll(async () => {
      await pool.end();
    });

    // A fresh principal per test (not one shared across the whole describe block, in beforeAll):
    // `startRunningTurn()` deliberately leaves its Turn `status = 'running'` in several tests
    // (that's the scenario under test) — sharing one principal across tests would let an earlier
    // test's still-running Turn leak into a later test's "no running Turn" / "most recent Turn"
    // assertions. `workspaceId` itself is still shared; only identity, not the workspace, needs to
    // be test-local here.
    beforeEach(async () => {
      principalId = await adminInsertPrincipal(workspaceId);
    });

    it("attributes an admin agent container's egress to its admin Turn, and the entry container's to the entry Turn (S11 AA4c-2)", async () => {
      // The same person, both agents running at once in this workspace.
      const entryTurnId = await startRunningTurn();
      const adminTurnId = await startRunningTurn(randomUUID());

      const result = await recordEgressObservations({ pool }, [
        observation({
          sourceId: `admin:${workspaceId}:${principalId}`,
          hostname: 'registry.example.org',
          allowed: false,
          reason: 'deny_all',
        }),
        observation({ hostname: 'example.com' }),
      ]);

      expect(result).toMatchObject({ attributedToRunningTurn: 2, skippedUnknownSource: 0 });
      const admin = await readActivity(adminTurnId);
      expect(admin.metadata.egress).toEqual([
        expect.objectContaining({
          hostname: 'registry.example.org',
          allowed: false,
          reason: 'deny_all',
        }),
      ]);
      const entry = await readActivity(entryTurnId);
      expect(entry.metadata.egress).toEqual([expect.objectContaining({ hostname: 'example.com' })]);
    });

    it('drops an admin agent observation when that person has no admin Turn — never onto the entry Turn (S11 AA4c-2)', async () => {
      const entryTurnId = await startRunningTurn();

      const result = await recordEgressObservations({ pool }, [
        observation({ sourceId: `admin:${workspaceId}:${principalId}`, allowed: false }),
      ]);

      expect(result).toMatchObject({ attributedToRunningTurn: 0, skippedNoTurn: 1 });
      const entry = await readActivity(entryTurnId);
      expect(entry.metadata.egress).toBeUndefined();
    });

    it('appends the observation to a running Turn and enqueues one EgressObserved event', async () => {
      const turnId = await startRunningTurn();

      const result = await recordEgressObservations({ pool }, [
        observation({ hostname: 'example.com', reason: undefined }),
      ]);

      expect(result).toEqual({
        attributedToRunningTurn: 1,
        attributedToRecentTurn: 0,
        skippedUnknownSource: 0,
        skippedNoTurn: 0,
        attributedToWorkerRun: 0,
        skippedNoWorkerRun: 0,
      });

      const activity = await readActivity(turnId);
      expect(activity.status).toBe('running');
      const egress = activity.metadata.egress as readonly Record<string, unknown>[];
      expect(egress).toHaveLength(1);
      expect(egress[0]).toMatchObject({
        hostname: 'example.com',
        port: 443,
        bytesIn: 4096,
        bytesOut: 128,
        allowed: true,
      });

      const events = await readOutboxEvents();
      const forThisTurn = events.filter((e) => e.payload.activityId === turnId);
      expect(forThisTurn).toHaveLength(1);
      expect(forThisTurn[0]?.payload).toMatchObject({
        type: 'EgressObserved',
        workspaceId,
        activityId: turnId,
        domain: 'example.com',
        bytes: 4096 + 128,
      });
    });

    it('falls back to the most recent agent_turn when none is running, and skips unknown sourceId/no-turn cases', async () => {
      const turnId = await startRunningTurn();
      await withWorkspace(pool, { workspaceId, principalId }, (client) =>
        client.query(
          "update activities set status = 'completed', ended_at = now() where workspace_id = $1 and id = $2",
          [workspaceId, turnId],
        ),
      );

      const result = await recordEgressObservations({ pool }, [
        observation({ hostname: 'fallback.example.com' }),
        observation({ sourceId: 'not-a-recognized-format' }),
      ]);

      expect(result.attributedToRecentTurn).toBe(1);
      expect(result.attributedToRunningTurn).toBe(0);
      expect(result.skippedUnknownSource).toBe(1);

      const activity = await readActivity(turnId);
      const egress = activity.metadata.egress as readonly Record<string, unknown>[];
      expect(egress.some((e) => e.hostname === 'fallback.example.com')).toBe(true);
    });

    // Legacy 1180: egress-proxy reports in batches, and a queued Turn starts within a second.
    it('a connection of the Turn before, reported during the next one, is shown on the one it was made in', async () => {
      const complete = (turnId: string) =>
        withWorkspace(pool, { workspaceId, principalId }, (client) =>
          client.query(
            "update activities set status = 'completed', ended_at = now() where workspace_id = $1 and id = $2",
            [workspaceId, turnId],
          ),
        );
      const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
      const first = await startRunningTurn();
      await pause();
      const at = new Date().toISOString();
      await pause();
      await complete(first);
      const second = await startRunningTurn();

      const result = await recordEgressObservations({ pool }, [
        observation({ hostname: 'late.example.com', at }),
      ]);

      expect(result).toMatchObject({ attributedToRunningTurn: 0, attributedToRecentTurn: 1 });
      const hostsOf = async (turnId: string) =>
        ((await readActivity(turnId)).metadata.egress as { hostname: string }[] | undefined)?.map(
          (entry) => entry.hostname,
        );
      expect(await hostsOf(first)).toEqual(['late.example.com']);
      expect(await hostsOf(second)).toBeUndefined();
      await complete(second);
    });

    it('reports skippedNoTurn when the principal has no running or recent agent_turn', async () => {
      const freshWorkspaceId = await adminInsertWorkspace('egress-observations-no-turn-test');
      const freshPrincipalId = await adminInsertPrincipal(freshWorkspaceId);

      const result = await recordEgressObservations({ pool, recentTurnWindowMinutes: 5 }, [
        {
          sourceId: `entry:${freshWorkspaceId}:${freshPrincipalId}`,
          hostname: 'nobody-home.example.com',
          port: 443,
          bytesIn: 0,
          bytesOut: 0,
          allowed: true,
          at: new Date().toISOString(),
        },
      ]);

      expect(result.skippedNoTurn).toBe(1);
      expect(result.attributedToRunningTurn).toBe(0);
      expect(result.attributedToRecentTurn).toBe(0);
    });

    // S2.7: worker: sourceId path (docs/development-tasks.md S2.7 "Egress attribution for
    // workers"). No `application/task` service call here — this test seeds the `worker_runs` row
    // and its Activity directly (the same "insert the minimal row this function needs" style the
    // rest of this file already uses for `chats`/`activities`), since wiring a full
    // `invoke_worker` spawn is `application/task`'s own integration test's job, not this file's.
    it('appends a worker: observation to its WorkerRun Activity and enqueues one EgressObserved event', async () => {
      const { workerRunId, activityId } = await withWorkspace(
        pool,
        { workspaceId, principalId },
        async (client) => {
          const activity = await startActivity(client, workspaceId, {
            kind: 'worker_run',
            principalId,
          });
          const taskResult = await client.query<{ id: string }>(
            `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id, worker_definition_version)
             values ($1, 'running', $2, $3, 1)
             returning id`,
            [workspaceId, principalId, randomUUID()],
          );
          const taskId = taskResult.rows[0]?.id;
          if (!taskId) throw new Error('failed to seed task');
          const workerRunResult = await client.query<{ id: string }>(
            `insert into worker_runs (workspace_id, status, task_id, depth, attempt, activity_id)
             values ($1, 'running', $2, 0, 1, $3)
             returning id`,
            [workspaceId, taskId, activity.id],
          );
          const insertedWorkerRunId = workerRunResult.rows[0]?.id;
          if (!insertedWorkerRunId) throw new Error('failed to seed worker_run');
          return { workerRunId: insertedWorkerRunId, activityId: activity.id };
        },
      );

      const result = await recordEgressObservations({ pool }, [
        observation({
          sourceId: `worker:${workspaceId}:${workerRunId}`,
          hostname: 'worker.example.com',
        }),
      ]);

      expect(result).toEqual({
        attributedToRunningTurn: 0,
        attributedToRecentTurn: 0,
        skippedUnknownSource: 0,
        skippedNoTurn: 0,
        attributedToWorkerRun: 1,
        skippedNoWorkerRun: 0,
      });

      const activity = await readActivity(activityId);
      const egress = activity.metadata.egress as readonly Record<string, unknown>[];
      expect(egress).toHaveLength(1);
      expect(egress[0]).toMatchObject({ hostname: 'worker.example.com' });

      const events = await readOutboxEvents();
      expect(events.some((e) => e.payload.activityId === activityId)).toBe(true);
    });

    it('reports skippedNoWorkerRun for an unknown workerRunId', async () => {
      const result = await recordEgressObservations({ pool }, [
        observation({
          sourceId: `worker:${workspaceId}:${randomUUID()}`,
          hostname: 'ghost.example.com',
        }),
      ]);
      expect(result.skippedNoWorkerRun).toBe(1);
      expect(result.attributedToWorkerRun).toBe(0);
    });

    it('keeps metadata.egress bounded to the last 200 entries', async () => {
      const turnId = await startRunningTurn();
      const seeded = Array.from({ length: 200 }, (_, i) => ({
        hostname: `seed-${i}.example.com`,
        allowed: true,
        at: new Date().toISOString(),
      }));
      await withWorkspace(pool, { workspaceId, principalId }, (client) =>
        client.query(
          "update activities set metadata = jsonb_set(metadata, '{egress}', $3::jsonb) where workspace_id = $1 and id = $2",
          [workspaceId, turnId, JSON.stringify(seeded)],
        ),
      );

      await recordEgressObservations({ pool }, [observation({ hostname: 'newest.example.com' })]);

      const activity = await readActivity(turnId);
      const egress = activity.metadata.egress as readonly Record<string, unknown>[];
      expect(egress).toHaveLength(200);
      expect(egress[egress.length - 1]).toMatchObject({ hostname: 'newest.example.com' });
      expect(egress[0]).toMatchObject({ hostname: 'seed-1.example.com' });
      expect(egress.some((e) => e.hostname === 'seed-0.example.com')).toBe(false);
    });
  },
);
