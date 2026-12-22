import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CapabilityScope, Role } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import { SqlGraphStore } from '../../substrate/graph/index.js';
import { newChat } from '../chat/index.js';
import { recordEgressObservations } from '../host-bridge/index.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * application/gateway/explain-run-record.integration.test: DB-gated (real Postgres; auto-skip
 * without DATABASE_URL), dispatch-level (legacy 1171). A WorkerRun's record on its Activity belongs
 * to its Task, so `explain` and `causal_chain` show it by `get_task`'s rule (D-21, legacy 417): the
 * requester, the workspace owner in the console, and the run's own Handle. Everyone else reads the
 * step with the run's two ids. The record is written the way production writes it
 * (`recordEgressObservations`); Tasks, runs and sessions are seeded under the admin login role, as
 * task-operation-visibility.integration.test.ts does.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const HOSTNAME = 'record.example.com';
const SCOPE: CapabilityScope = { capabilities: ['explain', 'causal_chain'], resources: {} };

type Metadata = Record<string, unknown>;

interface SeededRun {
  readonly taskId: string;
  readonly workerRunId: string;
  readonly sessionId: string;
  readonly activityId: string;
}

describe.runIf(DATABASE_URL !== undefined)(
  'a WorkerRun’s record in provenance reads (integration, real Postgres; legacy 1171)',
  () => {
    const store = new SqlGraphStore();
    let pool: Pool;
    let workspaceId: string;
    let ownerId: string;
    let requesterId: string;
    let otherMemberId: string;
    let builderId: string;
    let auditorId: string;

    function human(principalId: string, role: Role): ResolvedCaller {
      return {
        channel: 'human',
        principal: { workspaceId, id: principalId, kind: 'human', role, displayName: null },
        session: {
          workspaceId,
          id: randomUUID(),
          principalId,
          kind: 'web',
          onBehalfOf: principalId,
          status: 'active',
          createdAt: new Date(),
          expiresAt: null,
        },
      };
    }

    function handle(obo: string, sid: string = randomUUID()): ResolvedCaller {
      const now = Math.floor(Date.now() / 1000);
      return {
        channel: 'handle',
        claims: {
          ws: workspaceId,
          sid,
          obo,
          scope: SCOPE,
          jti: randomUUID(),
          iat: now,
          exp: now + 600,
        },
      };
    }

    async function admin<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
      return withWorkspace(pool, { workspaceId, principalId: ownerId }, fn, {
        skipRoleSwitch: true,
      });
    }

    async function insertPrincipal(role: Role): Promise<string> {
      const id = randomUUID();
      await admin((client) =>
        client.query(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, 'human', $3, $3)`,
          [workspaceId, id, role],
        ),
      );
      return id;
    }

    async function observe(sourceId: string): Promise<void> {
      await recordEgressObservations({ pool, log: () => {} }, [
        {
          sourceId,
          hostname: HOSTNAME,
          port: 443,
          bytesIn: 1,
          bytesOut: 2,
          allowed: true,
          at: new Date().toISOString(),
        },
      ]);
    }

    /** One Task of `requesterId` with one run — its Activity as `spawnWorkerRun` starts it — and one
     *  observation recorded on it. `sessionObo` differs from the requester only to exercise the
     *  run's own Handle on its own. */
    async function seedRun(sessionObo: string = requesterId): Promise<SeededRun> {
      const run = await admin(async (client) => {
        const session = await client.query<{ id: string }>(
          `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
           values ($1, $2, 'worker_run', $2, 'active') returning id`,
          [workspaceId, sessionObo],
        );
        const sessionId = session.rows[0]?.id as string;
        const task = await client.query<{ id: string }>(
          `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id,
                              worker_definition_version, input)
           values ($1, 'running', $2, $3, 1, '{}'::jsonb) returning id`,
          [workspaceId, requesterId, randomUUID()],
        );
        const taskId = task.rows[0]?.id as string;
        const workerRunId = randomUUID();
        const activity = await startActivity(client, workspaceId, {
          kind: 'worker_run',
          principalId: requesterId,
          metadata: { taskId, workerRunId },
        });
        await client.query(
          `insert into worker_runs (workspace_id, id, status, task_id, session_id, activity_id)
           values ($1, $2, 'running', $3, $4, $5)`,
          [workspaceId, workerRunId, taskId, sessionId, activity.id],
        );
        return { taskId, workerRunId, sessionId, activityId: activity.id };
      });
      await observe(`worker:${workspaceId}:${run.workerRunId}`);
      return run;
    }

    /** A Fact that replaced another, both produced by `activityId`: a `causal_chain` of two steps. */
    async function seedFact(activityId: string): Promise<string> {
      return withWorkspace(pool, { workspaceId, principalId: requesterId }, async (client) => {
        const host = await store.upsertObject(client, workspaceId, {
          objectType: 'test.host',
          identity: { hostname: `run-record-${randomUUID()}` },
        });
        const service = await store.upsertObject(client, workspaceId, {
          objectType: 'test.service',
          identity: { name: `run-record-${randomUUID()}` },
        });
        const asserter = { id: requesterId, kind: 'human' } as const;
        const input = {
          linkType: 'test.runs_on',
          sourceObjectId: service.id,
          targetObjectId: host.id,
          activityId,
        };
        const replaced = await store.assertFact(client, workspaceId, asserter, input);
        const fact = await store.supersedeFact(client, workspaceId, asserter, {
          ...input,
          factId: replaced.id,
          authority: 'own_origin',
        });
        return fact.id;
      });
    }

    async function explained(caller: ResolvedCaller, nodeId: string): Promise<Metadata> {
      const step = (await dispatchCapability({ pool }, caller, 'explain', { nodeId })) as {
        activity: { metadata: Metadata } | null;
      };
      if (step.activity === null) throw new Error('explain answered no Activity');
      return step.activity.metadata;
    }

    async function chained(caller: ResolvedCaller, factId: string): Promise<Metadata[]> {
      const result = (await dispatchCapability({ pool }, caller, 'causal_chain', { factId })) as {
        chain: readonly { activity: { metadata: Metadata } | null }[];
      };
      expect(result.chain).toHaveLength(2);
      return result.chain.map(({ activity }) => {
        if (activity === null) throw new Error('causal_chain answered a step with no Activity');
        return activity.metadata;
      });
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      workspaceId = randomUUID();
      ownerId = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2)', [
            workspaceId,
            'explain-run-record',
          ]);
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'human', 'owner', 'owner')`,
            [workspaceId, ownerId],
          );
        },
        { skipRoleSwitch: true },
      );
      requesterId = await insertPrincipal('member');
      otherMemberId = await insertPrincipal('member');
      builderId = await insertPrincipal('builder');
      auditorId = await insertPrincipal('auditor');
    });

    afterAll(async () => {
      await pool.end();
    });

    it('whoever may read the Task reads its run’s record, from the Activity and from a Fact it produced', async () => {
      // The run's session acts for another member here, so only the run's own session admits it.
      const run = await seedRun(otherMemberId);
      const factId = await seedFact(run.activityId);
      const readers: readonly ResolvedCaller[] = [
        human(requesterId, 'member'),
        human(ownerId, 'owner'),
        handle(requesterId),
        handle(otherMemberId, run.sessionId),
      ];
      for (const caller of readers) {
        for (const metadata of [
          await explained(caller, run.activityId),
          await explained(caller, factId),
          ...(await chained(caller, factId)),
        ]) {
          expect(metadata).toEqual({
            taskId: run.taskId,
            workerRunId: run.workerRunId,
            egress: [expect.objectContaining({ hostname: HOSTNAME, port: 443, allowed: true })],
          });
        }
      }
    });

    it('everyone else reads the step with the run’s two ids, whatever else its Activity records', async () => {
      const run = await seedRun();
      const factId = await seedFact(run.activityId);
      await admin((client) =>
        client.query(
          `update activities set metadata = metadata || '{"laterRecord": {"note": "x"}}'::jsonb
            where workspace_id = $1 and id = $2`,
          [workspaceId, run.activityId],
        ),
      );
      const readers: readonly ResolvedCaller[] = [
        human(otherMemberId, 'member'),
        human(builderId, 'builder'),
        human(auditorId, 'auditor'),
        handle(otherMemberId),
        // The owner's view of every Task is the console's, not their agent's (legacy 417).
        handle(ownerId),
      ];
      for (const caller of readers) {
        for (const metadata of [
          await explained(caller, run.activityId),
          await explained(caller, factId),
          ...(await chained(caller, factId)),
        ]) {
          expect(metadata).toEqual({ taskId: run.taskId, workerRunId: run.workerRunId });
        }
      }
    });

    it('a run Activity that is not its Task’s own reads as its ids only', async () => {
      const run = await seedRun();
      const stray = await admin((client) =>
        startActivity(client, workspaceId, {
          kind: 'worker_run',
          principalId: requesterId,
          metadata: { taskId: run.taskId, workerRunId: run.workerRunId, egress: [] },
        }),
      );
      expect(await explained(human(requesterId, 'member'), stray.id)).toEqual({
        taskId: run.taskId,
        workerRunId: run.workerRunId,
      });
      const bare = await admin((client) =>
        startActivity(client, workspaceId, { kind: 'worker_run', metadata: { egress: [] } }),
      );
      expect(await explained(human(ownerId, 'owner'), bare.id)).toEqual({});
    });

    it('a Turn’s record stays with its Chat’s readers', async () => {
      const turnId = await withWorkspace(
        pool,
        { workspaceId, principalId: requesterId },
        async (client) => {
          const chat = await newChat(client, workspaceId, requesterId, {});
          const turn = await startActivity(client, workspaceId, {
            kind: 'agent_turn',
            chatId: chat.id,
            principalId: requesterId,
          });
          return turn.id;
        },
      );
      await observe(`entry:${workspaceId}:${requesterId}`);
      for (const caller of [human(requesterId, 'member'), handle(requesterId)]) {
        expect(await explained(caller, turnId)).toEqual({
          egress: [expect.objectContaining({ hostname: HOSTNAME })],
        });
      }
      await expect(explained(human(otherMemberId, 'member'), turnId)).rejects.toMatchObject({
        name: 'ExplainNodeNotFoundError',
      });
    });
  },
);
