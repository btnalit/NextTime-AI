import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HandleClaims, Role } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import type {
  TaskSpawnInput,
  TaskSpawnOutcome,
  TaskSupervisorClientPort,
  TaskSupervisorStatus,
} from '../../adapters/supervisor-client/index.js';
import {
  entryScope,
  generateEphemeralHandleKeyPair,
  grantCapability,
  issueHandle,
} from '../../governance/capability/index.js';
import { registerGatekeeper } from '../../governance/gatekeepers/registry.js';
import { mapCapabilityError } from '../../interfaces/http/capability-route.js';
import { configureTaskRuntime, resetTaskRuntimeForTests } from '../task/runtime.js';
import { proposeWorkerDefinition, publishWorkerDefinition } from '../worker/index.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * Legacy 642 (external review 2026-12-05, X2): a Worker the entry agent delegates to whose
 * WorkerDefinition declares no `capabilities` — the built-in packs' `ops-runner` and
 * `knowledge-researcher` are such — gets the platform's default, and that default held
 * `invoke_worker` and `find_workers`. Worker mode has no tool for either (legacy 981), but any
 * process in the Worker's container can call `POST /api/cap/<name>` with the run's own Handle, so a
 * read-only Worker that a log line or a document talked into it could start any published Worker
 * that declares `request_action` on one of its own gates, with an input of its choosing — and
 * `computeChildHandleScope` hands that grandchild `request_action` (`delegatedRequestAction`).
 *
 * Each case goes through `dispatchCapability` with the Handle the WorkerRun was actually minted
 * with (`capability_handles` by the run's session, never the Task's snapshot) — the same call a
 * process in the container makes — for a member, a builder and an owner who started the Worker
 * (docs: the handle-scope review method).
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

/** Every spawn starts and stays `running` — no container, nothing ends on its own. */
class RunningSupervisorClient implements TaskSupervisorClientPort {
  readonly spawnCalls: TaskSpawnInput[] = [];

  async spawn(input: TaskSpawnInput): Promise<TaskSpawnOutcome> {
    this.spawnCalls.push(input);
    return { containerId: `container-${input.workerRunId}`, ip: '198.51.100.30' };
  }

  async terminate(): Promise<boolean> {
    return true;
  }

  async status(workerRunId: string): Promise<TaskSupervisorStatus | undefined> {
    return {
      workerRunId,
      status: 'running',
      exitCode: undefined,
      containerId: `container-${workerRunId}`,
      ip: '198.51.100.30',
      startedAt: new Date().toISOString(),
      finishedAt: undefined,
      reason: undefined,
    };
  }
}

async function refusal(call: Promise<unknown>) {
  let thrown: unknown;
  try {
    await call;
  } catch (err) {
    thrown = err;
  }
  if (thrown === undefined) throw new Error('expected the call to be refused');
  return mapCapabilityError(thrown);
}

describe.runIf(DATABASE_URL !== undefined)(
  'legacy 642 — a Worker of a definition without `capabilities` starts no Worker (integration, real Postgres)',
  () => {
    let pool: Pool;
    let privateKey: Awaited<ReturnType<typeof generateEphemeralHandleKeyPair>>['privateKey'];
    let workspaceId: string;
    let ownerId: string;
    let gatekeeperId: string;
    let supervisor: RunningSupervisorClient;
    /** No `capabilities`, one gate — an installed `ops-runner`'s shape. */
    let plain: string;
    /** Declares `request_action` on the same gate — what a plain Worker must not be able to start. */
    let acting: string;
    /** Declares `invoke_worker` itself — nesting a definition asks for still works. */
    let nesting: string;

    async function admin<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
      return withWorkspace(pool, { workspaceId, principalId: ownerId }, fn, {
        skipRoleSwitch: true,
      });
    }

    async function inTx<T>(
      principalId: string,
      fn: (client: PoolClient) => Promise<T>,
    ): Promise<T> {
      return withWorkspace(pool, { workspaceId, principalId }, fn);
    }

    async function newPrincipal(role: Role): Promise<string> {
      const id = randomUUID();
      await admin((client) =>
        client.query(
          "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', $3, $4)",
          [workspaceId, id, role, `l642-${role}-${id.slice(0, 8)}`],
        ),
      );
      return id;
    }

    async function publish(definition: Record<string, unknown>): Promise<string> {
      const proposed = await inTx(ownerId, (client) =>
        proposeWorkerDefinition(client, workspaceId, ownerId, {
          origin: 'human',
          kind: 'worker',
          definition,
        }),
      );
      await inTx(ownerId, (client) =>
        publishWorkerDefinition(client, workspaceId, ownerId, {
          definitionId: proposed.id,
          version: proposed.version,
        }),
      );
      return proposed.id;
    }

    /** The entry agent of `principalId` (granted the gate), as its Handle is issued. */
    async function entryCaller(
      principalId: string,
      role: Role,
    ): Promise<ResolvedCaller & { channel: 'handle' }> {
      await inTx(ownerId, (client) =>
        grantCapability(client, workspaceId, {
          principalId,
          resourceType: 'gatekeeper',
          resourceId: gatekeeperId,
          grantedBy: ownerId,
        }),
      );
      const sessionId = await inTx(principalId, async (client) => {
        const result = await client.query<{ id: string }>(
          `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
           values ($1, $2, 'entry', $2, 'active') returning id`,
          [workspaceId, principalId],
        );
        return result.rows[0]?.id as string;
      });
      const issued = await inTx(ownerId, (client) =>
        issueHandle(client, {
          sessionId,
          scope: entryScope({ resources: { gatekeeper: [gatekeeperId] } }, { role }),
          ttlSeconds: 3600,
          privateKey,
          basis: { kind: 'role', role, credential: null },
        }),
      );
      return {
        channel: 'handle',
        claims: {
          ws: issued.workspaceId,
          sid: issued.sessionId,
          obo: issued.onBehalfOf,
          scope: issued.scope,
          jti: issued.jti,
          iat: Math.floor(issued.issuedAt.getTime() / 1000),
          exp: Math.floor(issued.expiresAt.getTime() / 1000),
        },
      };
    }

    /** The Handle Task `taskId`'s WorkerRun was minted with — what a process in its container
     *  presents to `/api/cap/<name>`. */
    async function workerOf(taskId: string): Promise<ResolvedCaller & { channel: 'handle' }> {
      const row = await admin(async (client) => {
        const result = await client.query<{
          session_id: string;
          jti: string;
          on_behalf_of: string;
          scope: HandleClaims['scope'];
          expires_at: Date;
        }>(
          `select wr.session_id, h.jti, h.on_behalf_of, h.scope, h.expires_at
             from worker_runs wr
             join capability_handles h
               on h.workspace_id = wr.workspace_id and h.session_id = wr.session_id
            where wr.workspace_id = $1 and wr.task_id = $2`,
          [workspaceId, taskId],
        );
        return result.rows[0];
      });
      if (!row) throw new Error(`no WorkerRun Handle for Task ${taskId}`);
      return {
        channel: 'handle',
        claims: {
          ws: workspaceId,
          sid: row.session_id,
          obo: row.on_behalf_of,
          scope: row.scope,
          jti: row.jti,
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(new Date(row.expires_at).getTime() / 1000),
        },
      };
    }

    async function tasksFor(principalId: string): Promise<number> {
      return admin(async (client) => {
        const result = await client.query<{ n: number }>(
          'select count(*)::int as n from tasks where workspace_id = $1 and on_behalf_of = $2',
          [workspaceId, principalId],
        );
        return result.rows[0]?.n ?? 0;
      });
    }

    const invoke = (caller: ResolvedCaller, definitionId: string) =>
      dispatchCapability({ pool }, caller, 'invoke_worker', {
        definitionId,
        version: 1,
        input: { task: 'look at the containers' },
      }) as Promise<{ id: string; status: string }>;

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      privateKey = (await generateEphemeralHandleKeyPair()).privateKey;
      workspaceId = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: randomUUID() },
        (client) =>
          client.query('insert into workspaces (id, name) values ($1, $2)', [
            workspaceId,
            'legacy-642-default-worker-derivation',
          ]),
        { skipRoleSwitch: true },
      );
      ownerId = randomUUID();
      await admin((client) =>
        client.query(
          "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', 'owner', 'owner')",
          [workspaceId, ownerId],
        ),
      );
      gatekeeperId = await admin(async (client) => {
        const activity = await client.query<{ id: string }>(
          `insert into activities (workspace_id, kind, status, started_by)
           values ($1, 'test.connection', 'running', $2) returning id`,
          [workspaceId, ownerId],
        );
        const gate = await registerGatekeeper(client, workspaceId, {
          name: 'l642-containers',
          transportKind: 'http',
          target: 'l642-system',
          endpoint: 'https://l642-gate.example.invalid',
          activityId: activity.rows[0]?.id ?? '',
          registeredBy: { id: ownerId, kind: 'human' },
        });
        return gate.gatekeeperId;
      });
      plain = await publish({
        name: 'l642-plain',
        systemPrompt: 'You look at containers and report what you see.',
        gates: [gatekeeperId],
      });
      acting = await publish({
        name: 'l642-acting',
        systemPrompt: 'You restart containers.',
        capabilities: ['get_object', 'observe_operation', 'request_action'],
        gates: [gatekeeperId],
      });
      nesting = await publish({
        name: 'l642-nesting',
        systemPrompt: 'You hand container work to another Worker.',
        capabilities: ['get_object', 'find_workers', 'invoke_worker'],
        gates: [gatekeeperId],
      });
      supervisor = new RunningSupervisorClient();
      configureTaskRuntime({ pool, privateKey, supervisorClient: supervisor });
    });

    afterAll(async () => {
      resetTaskRuntimeForTests();
      await pool.end();
    });

    it.each(['member', 'builder', 'owner'] as const)(
      'a %s’s entry agent delegates to it: the minted Handle holds neither invoke_worker nor find_workers, so the Worker can neither find nor start one — not one that may act on its gate',
      async (role) => {
        const principalId = await newPrincipal(role);
        const entry = await entryCaller(principalId, role);
        // The entry agent itself still delegates — to either definition.
        expect(entry.claims?.scope.capabilities).toContain('invoke_worker');
        const started = await invoke(entry, plain);
        expect(started.status).toBe('running');

        const worker = await workerOf(started.id);
        expect(worker.claims.scope.capabilities).not.toContain('invoke_worker');
        expect(worker.claims.scope.capabilities).not.toContain('find_workers');
        // Everything else it had is still there: it reads, observes its systems and reports.
        expect(worker.claims.scope.capabilities).toEqual(
          expect.arrayContaining([
            'get_object',
            'observe_operation',
            'get_task',
            'report_task_result',
          ]),
        );
        expect(worker.claims.scope.capabilities).not.toContain('request_action');

        // What a process in its container can do with the run's own Handle.
        expect((await refusal(invoke(worker, acting))).status).toBe(403);
        expect(
          (await refusal(dispatchCapability({ pool }, worker, 'find_workers', { need: '' })))
            .status,
        ).toBe(403);
        expect(await tasksFor(principalId)).toBe(1);
      },
    );

    it('a definition that declares invoke_worker still nests, within its caller’s gates: its Worker starts the acting one, which holds request_action on that gate only', async () => {
      const principalId = await newPrincipal('member');
      const entry = await entryCaller(principalId, 'member');
      const started = await invoke(entry, nesting);
      const nester = await workerOf(started.id);
      expect(nester.claims.scope.capabilities).toEqual(
        expect.arrayContaining(['find_workers', 'invoke_worker']),
      );
      expect(nester.claims.scope.capabilities).not.toContain('request_action');

      const child = await invoke(nester, acting);
      expect(child.status).toBe('running');
      const actor = await workerOf(child.id);
      expect(actor.claims.scope.capabilities).toContain('request_action');
      expect(actor.claims.scope.resources.gatekeeper).toEqual([gatekeeperId]);
      expect(await tasksFor(principalId)).toBe(2);
    });
  },
);
