import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Operation, Role } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { setAgentPolicy, setAgentProfile } from '../../governance/agent-profile/index.js';
import {
  ActionInDoubtError,
  type ActionRequestRow,
  approveActionRequest,
  getActionRequest,
} from '../../governance/approval/index.js';
import {
  HandleRevoked,
  grantCapability,
  lockIssuingAuthority,
  revokeCapabilityGrant,
} from '../../governance/capability/index.js';
import {
  deprecateOperation,
  getPublishedOperation,
  importManifest,
  openGateDetachment,
  operationRecordDigest,
  proposeOperation,
  publishOperation,
  registerGatekeeper,
} from '../../governance/gatekeepers/index.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import { disablePrincipalHandler } from '../gateway/members-handlers.js';
import {
  type GovernedRequestRefusal,
  type GovernedRequestResult,
  raiseGovernedRequest,
} from './governed-request.js';

/**
 * application/gates/governed-request.integration.test (GO19b-1, docs/procedure-steps-in-goals-
 * design-2026-12-22.md §9.2), on real Postgres and without a gate: the function calls none. What a
 * request through `request_action` does is proved by application/gateway/request-action*.test.ts;
 * here is what those cannot reach — the platform's own request, for a goal's operation step:
 *   - I-G11: the platform gets no request a Worker of the same requester would not get — every
 *     check, in one table, for both;
 *   - it refuses to run without the requester's authority locks, and a disable waits for it;
 *   - I-G13: the definition compared with the confirmed one is the one the request is written from;
 *   - params that hold `[redacted]` raise nothing and name where, for a person to settle;
 *   - I-G4: a step's identity replays its request, and an outcome in doubt is refused;
 *   - I-G11, I-G12 whoever writes: the database takes a platform request only for the attempt an
 *     operation step of the requester's own running goal is about to start, once, and only of the
 *     Operation and definition its plan entry names (governance/0052).
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

function operation(name: string, overrides: Partial<Operation> = {}): Operation {
  return {
    name,
    binding: { kind: 'http', method: 'POST', path: `/${name}` },
    params_schema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
    mode: 'execute',
    blast_radius: 'low',
    reversibility: false,
    auto_approvable: true,
    await_decision: false,
    reads: [],
    writes: ['Container'],
    target: { object_type: 'Container', params: ['id'] },
    ...overrides,
  };
}

const RESTART = operation('container.restart');
const REMOVE = operation('container.remove', { blast_radius: 'high', auto_approvable: false });
const RETIRED = operation('container.retired');
const INSPECT = operation('container.inspect', {
  binding: { kind: 'http', method: 'GET', path: '/container.inspect' },
  mode: 'observe',
  writes: [],
  target: undefined,
});
/** Proposed by the requester, never published. */
const DRAFT = operation('container.draft');
/** What an MCP server declares of a tool that may auto-approve on a vetted instance. */
const TOOL = operation('tool.sync', {
  binding: { kind: 'mcp', tool_name: 'sync' },
  destructive_hint: false,
  idempotent_hint: true,
  target: undefined,
  writes: [],
});

interface Scene {
  readonly workspaceId: string;
  readonly ownerId: string;
  readonly requesterId: string;
  readonly gatekeeperId: string;
  /** The requester's Grant for the gate; absent when the scene gives none. */
  readonly grantId: string | undefined;
  /** An operation step of a running goal of the requester's, about to start its first attempt. What it
   *  calls is written into its plan entry as a call is made ({@link Call}). */
  readonly stepRunId: string;
}

describe.runIf(DATABASE_URL !== undefined)(
  'application/gates — raiseGovernedRequest: one path for a person, a Worker and the platform (GO19b-1, integration)',
  () => {
    let pool: Pool;

    const asOwnerOfTables = <T>(workspaceId: string, fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: randomUUID() }, fn, { skipRoleSwitch: true });
    /** As the kernel runs a workspace call: `nexttime_app`, RLS on. */
    const inScene = <T>(
      at: Pick<Scene, 'workspaceId' | 'ownerId'>,
      fn: (client: PoolClient) => Promise<T>,
    ) => withWorkspace(pool, { workspaceId: at.workspaceId, principalId: at.ownerId }, fn);

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
    });

    afterAll(async () => {
      await pool.end();
    });

    /** A workspace with an owner and a requester (the owner too, when `role` is `owner`), a gate
     *  with its Operations, the requester's Grant for it, and a running goal step of theirs. */
    async function scene(
      options: { role?: Role; granted?: boolean; transport?: 'http' | 'mcp' } = {},
    ): Promise<Scene> {
      const { role = 'builder', granted = true, transport = 'http' } = options;
      const workspaceId = randomUUID();
      const ownerId = randomUUID();
      const requesterId = role === 'owner' ? ownerId : randomUUID();
      await asOwnerOfTables(workspaceId, async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          'governed-request',
        ]);
        const people: readonly (readonly [string, Role])[] =
          requesterId === ownerId
            ? [[ownerId, 'owner']]
            : [
                [ownerId, 'owner'],
                [requesterId, role],
              ];
        for (const [id, its] of people) {
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'human', $3, 'Governed Request Fixture')`,
            [workspaceId, id, its],
          );
        }
      });
      const at = { workspaceId, ownerId };
      const { gatekeeperId, grantId } = await inScene(at, async (client) => {
        const activity = await startActivity(client, workspaceId, {
          kind: 'test.connection',
          principalId: ownerId,
        });
        const gate = await registerGatekeeper(client, workspaceId, {
          name: 'governed-request-gate',
          transportKind: transport,
          target: 'example-containers',
          endpoint: `https://gate-${workspaceId}.example.invalid`,
          activityId: activity.id,
          registeredBy: { id: ownerId, kind: 'human' },
        });
        const published = transport === 'mcp' ? [TOOL] : [RESTART, REMOVE, RETIRED, INSPECT];
        await importManifest(client, workspaceId, {
          gatekeeperId: gate.gatekeeperId,
          operations: published,
          proposedBy: { id: ownerId, kind: 'human' },
          activityId: activity.id,
        });
        for (const { name } of published) {
          await publishOperation(client, workspaceId, { gatekeeperId: gate.gatekeeperId, name });
        }
        if (transport === 'http') {
          await proposeOperation(client, workspaceId, {
            gatekeeperId: gate.gatekeeperId,
            operation: DRAFT,
            proposedBy: { id: requesterId, kind: 'human' },
            activityId: activity.id,
          });
        }
        const grant = granted
          ? await grantCapability(client, workspaceId, {
              principalId: requesterId,
              resourceType: 'gatekeeper',
              resourceId: gate.gatekeeperId,
              grantedBy: ownerId,
            })
          : undefined;
        return { gatekeeperId: gate.gatekeeperId, grantId: grant?.id };
      });
      const stepRunId = await seedStep(workspaceId, requesterId);
      return { workspaceId, ownerId, requesterId, gatekeeperId, grantId, stepRunId };
    }

    /** A running goal with one operation step, `ready` — written with the guards off, as the advancer
     *  would leave them. */
    const seedStep = (workspaceId: string, requesterId: string) =>
      asOwnerOfTables(workspaceId, async (client) => {
        await client.query('set local session_replication_role = replica');
        const goal = await client.query<{ id: string }>(
          `insert into goal_runs (workspace_id, status, on_behalf_of, statement, current_revision,
             confirmed_at, budget_max_tokens, budget_max_steps, budget_max_revisions,
             budget_max_wall_clock_seconds)
           values ($1, 'running', $2, 'a goal', 1, now(), 100000, 10, 5, 3600) returning id`,
          [workspaceId, requesterId],
        );
        const goalRunId = goal.rows[0]?.id;
        await client.query(
          `insert into plan_revisions (workspace_id, goal_run_id, revision, status, plan,
             proposed_by, decided_by, decided_at)
           values ($1, $2, 1, 'accepted', '{"steps":[{"key":"s","kind":"operation"}]}', $3, $3, now())`,
          [workspaceId, goalRunId, requesterId],
        );
        const step = await client.query<{ id: string }>(
          `insert into step_runs (workspace_id, goal_run_id, step_key, introduced_in_revision, kind,
             status, attempt_count)
           values ($1, $2, 's', 1, 'operation', 'ready', 0) returning id`,
          [workspaceId, goalRunId],
        );
        return step.rows[0]?.id as string;
      });

    /** Writes with the guards off. */
    const raw = (at: Scene, sql: string, params: readonly unknown[]) =>
      asOwnerOfTables(at.workspaceId, async (client) => {
        await client.query('set local session_replication_role = replica');
        await client.query(sql, [...params]);
      });

    /** The step's plan entry names this Operation, in this definition. */
    const confirmStep = (at: Scene, operation: object) =>
      raw(
        at,
        `update plan_revisions p
            set plan = jsonb_build_object('steps', jsonb_build_array(jsonb_build_object(
                  'key', 's', 'kind', 'operation', 'operation', $2::jsonb)))
           from step_runs s
          where s.id = $1 and p.workspace_id = s.workspace_id and p.goal_run_id = s.goal_run_id`,
        [at.stepRunId, JSON.stringify(operation)],
      );

    /** The step made its attempts up to this one, and is about to start the next. */
    const attemptsMade = (at: Scene, attempts: number) =>
      raw(at, 'update step_runs set attempt_count = $2 where id = $1', [at.stepRunId, attempts]);

    /** A live Handle of the requester's that covers the gate — what a Worker started while they
     *  could act on it holds. */
    const openHandle = (at: Scene) =>
      inScene(at, async (client) => {
        const [sessionId, jti] = [randomUUID(), randomUUID()];
        const scope = {
          capabilities: ['request_action'],
          resources: { gatekeeper: [at.gatekeeperId] },
        };
        await client.query(
          `insert into sessions (id, workspace_id, principal_id, kind, on_behalf_of, status)
           values ($1, $2, $3, 'worker_run', $3, 'active')`,
          [sessionId, at.workspaceId, at.requesterId],
        );
        await client.query(
          `insert into capability_handles
             (workspace_id, jti, session_id, on_behalf_of, scope, expires_at)
           values ($1, $2, $3, $4, $5::jsonb, now() + interval '10 minutes')`,
          [at.workspaceId, jti, sessionId, at.requesterId, JSON.stringify(scope)],
        );
        return { sessionId, jti, scope };
      });

    const publishedDigest = (at: Scene, name: string) =>
      inScene(at, async (client) => {
        const live = await getPublishedOperation(client, at.workspaceId, at.gatekeeperId, name);
        if (!live) throw new Error(`no published ${name}`);
        return operationRecordDigest(live);
      });

    interface Call {
      readonly operationName?: string;
      readonly params?: Record<string, unknown>;
      readonly gatekeeperId?: string;
      /** For the platform: the digest the step was confirmed with. */
      readonly digest?: string;
      /** For the platform: the attempt of the step, its first without. */
      readonly attempt?: number;
      /** Whose authority locks the transaction takes first; `null`: none. */
      readonly locked?: string | null;
    }

    const PARAMS = { id: 'web' };
    const SOME_DIGEST = '0'.repeat(64);

    /** The request a Worker's Handle, the platform, or a person raises, in `client`'s transaction. */
    async function raiseIn(
      client: PoolClient,
      at: Scene,
      kind: 'human' | 'handle' | 'platform',
      call: Call & { handle?: Awaited<ReturnType<typeof openHandle>> },
    ): Promise<GovernedRequestResult> {
      const locked = call.locked === undefined ? at.requesterId : call.locked;
      if (locked !== null) await lockIssuingAuthority(client, at.workspaceId, locked);
      const origin =
        kind === 'platform'
          ? {
              kind,
              stepRunId: at.stepRunId,
              stepAttempt: call.attempt ?? 1,
              operationDigest: call.digest ?? SOME_DIGEST,
            }
          : kind === 'handle' && call.handle
            ? { kind, idempotencyKey: `test:${randomUUID()}`, ...call.handle }
            : { kind: 'human' as const, idempotencyKey: `test:${randomUUID()}` };
      return raiseGovernedRequest(client, at.workspaceId, {
        origin,
        onBehalfOf: at.requesterId,
        gatekeeperId: call.gatekeeperId ?? at.gatekeeperId,
        operationName: call.operationName ?? RESTART.name,
        params: call.params ?? PARAMS,
      });
    }

    async function raise(at: Scene, kind: 'human' | 'handle' | 'platform', call: Call = {}) {
      const handle = kind === 'handle' ? await openHandle(at) : undefined;
      if (kind === 'platform') {
        await confirmStep(at, {
          gatekeeperId: call.gatekeeperId ?? at.gatekeeperId,
          name: call.operationName ?? RESTART.name,
          digest: call.digest ?? SOME_DIGEST,
        });
        await attemptsMade(at, (call.attempt ?? 1) - 1);
      }
      return inScene(at, (client) => raiseIn(client, at, kind, { ...call, handle }));
    }

    function requested(result: GovernedRequestResult): ActionRequestRow {
      if (result.kind !== 'requested') {
        throw new Error(`expected a request, got ${JSON.stringify(result.refusal)}`);
      }
      return result.actionRequest;
    }

    function refusalOf(result: GovernedRequestResult): GovernedRequestRefusal {
      if (result.kind !== 'refused') throw new Error(`requested ${result.actionRequest.status}`);
      return result.refusal;
    }

    const requestsIn = (at: Scene) =>
      inScene(at, async (client) => {
        const { rows } = await client.query<{ n: number }>(
          'select count(*)::int as n from action_requests where workspace_id = $1',
          [at.workspaceId],
        );
        return rows[0]?.n;
      });

    /** The gate as a platform catalog instance the workspace enabled. */
    const linkToCatalog = (
      at: Scene,
      instance: { kind: 'http' | 'mcp'; trust: 'byo' | 'vetted'; disabledOperations?: string[] },
    ) =>
      asOwnerOfTables(at.workspaceId, async (client) => {
        const connector = `governed-${randomUUID().slice(0, 8)}`;
        await client.query(
          `insert into connectors (name, kind, mode, disabled_operations)
           values ($1, $2, 'platform_preset', $3::jsonb)`,
          [connector, instance.kind, JSON.stringify(instance.disabledOperations ?? [])],
        );
        await client.query(
          `insert into gate_instances
             (gate_id, connector, display_name, transport_kind, endpoint, status, trust)
           values ($1, $1, $1, $2, $3, 'enabled', $4)`,
          [connector, instance.kind, `https://${connector}.example.invalid`, instance.trust],
        );
        await client.query(
          `insert into workspace_gate_links (workspace_id, gate_id, gatekeeper_object_id, enabled_by)
           values ($1, $2, $3, $4)`,
          [at.workspaceId, connector, at.gatekeeperId, at.ownerId],
        );
      });

    /** Polls until a backend of this database waits on a lock while running a statement that
     *  contains `fragment`. */
    async function waitUntilBlocked(fragment: string): Promise<void> {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const { rows } = await pool.query<{ waiting: number }>(
          `select count(*)::int as waiting from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
              and position($1 in query) > 0`,
          [fragment],
        );
        if ((rows[0]?.waiting ?? 0) > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`no statement containing "${fragment}" ever waited on a lock`);
    }

    function latch(): { readonly wait: Promise<void>; readonly open: () => void } {
      let open!: () => void;
      const wait = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { wait, open };
    }

    describe('I-G11: the platform gets no request a Worker of the same requester would not get', () => {
      /** What came of one call: the row's status, or why nothing was requested. */
      const conclusion = (result: GovernedRequestResult) =>
        result.kind === 'requested' ? result.actionRequest.status : result.refusal.reason;

      const cases: readonly {
        readonly name: string;
        readonly scene?: Parameters<typeof scene>[0];
        /** What changed since the Worker was started and the step confirmed. */
        readonly change?: (at: Scene) => Promise<unknown>;
        readonly call?: Call;
        /** One conclusion for both — or, for a gate out of reach, the Worker's `denied` row (I7) and
         *  the step's refusal, which writes none. */
        readonly expected: string | { readonly handle: string; readonly platform: string };
      }[] = [
        { name: 'a low Operation of a granted gate', expected: 'auto_approved' },
        {
          name: 'the Grant was revoked',
          change: (at) =>
            inScene(at, (client) =>
              revokeCapabilityGrant(client, at.workspaceId, at.grantId as string),
            ),
          expected: { handle: 'denied', platform: 'gate_not_granted' },
        },
        {
          name: 'the requester excluded the gate (AgentProfile)',
          change: (at) =>
            inScene(at, (client) =>
              setAgentProfile(client, at.workspaceId, at.requesterId, at.requesterId, {
                excludedGatekeepers: [at.gatekeeperId],
              }),
            ),
          expected: { handle: 'denied', platform: 'gate_not_granted' },
        },
        {
          name: 'the workspace capped the gate out (AgentPolicy)',
          change: (at) =>
            inScene(at, (client) =>
              setAgentPolicy(client, at.workspaceId, at.ownerId, {
                allowedGatekeepers: [randomUUID()],
              }),
            ),
          expected: { handle: 'denied', platform: 'gate_not_granted' },
        },
        {
          name: 'the workspace capped an owner’s gate out (AgentPolicy)',
          scene: { role: 'owner' },
          change: (at) =>
            inScene(at, (client) =>
              setAgentPolicy(client, at.workspaceId, at.ownerId, {
                allowedGatekeepers: [randomUUID()],
              }),
            ),
          expected: { handle: 'denied', platform: 'gate_not_granted' },
        },
        {
          name: 'the requester became an auditor (R-35)',
          change: (at) =>
            asOwnerOfTables(at.workspaceId, (client) =>
              client.query(`update principals set role = 'auditor' where id = $1`, [
                at.requesterId,
              ]),
            ),
          expected: 'role',
        },
        {
          name: 'the platform disabled the Operation (connector deny list)',
          change: (at) =>
            linkToCatalog(at, {
              kind: 'http',
              trust: 'vetted',
              disabledOperations: [RESTART.name],
            }),
          expected: 'disabled_by_platform',
        },
        {
          name: 'the workspace’s owner detached the gate (C-011)',
          change: async (at) => {
            await linkToCatalog(at, { kind: 'http', trust: 'vetted' });
            await inScene(at, (client) =>
              openGateDetachment(client, at.workspaceId, at.gatekeeperId, at.ownerId),
            );
          },
          expected: 'gatekeeper_detached',
        },
        {
          name: 'the requester turned autoApproveLow off',
          change: (at) =>
            inScene(at, (client) =>
              setAgentProfile(client, at.workspaceId, at.requesterId, at.requesterId, {
                autoApproveLow: false,
              }),
            ),
          expected: 'pending_approval',
        },
        {
          name: 'the workspace lets no member auto-approve',
          change: (at) =>
            inScene(at, (client) =>
              setAgentPolicy(client, at.workspaceId, at.ownerId, {
                allowMemberAutoApproveLow: false,
              }),
            ),
          expected: 'pending_approval',
        },
        {
          name: 'params that carry a suspected credential',
          call: { params: { ...PARAMS, password: 'correct-horse-battery' } },
          expected: 'pending_approval',
        },
        {
          name: 'a high Operation',
          call: { operationName: REMOVE.name },
          expected: 'pending_approval',
        },
        {
          name: 'an MCP tool of an endpoint nobody vetted',
          scene: { transport: 'mcp' },
          call: { operationName: TOOL.name },
          expected: 'pending_approval',
        },
        {
          name: 'the same MCP tool on a vetted instance',
          scene: { transport: 'mcp' },
          change: (at) => linkToCatalog(at, { kind: 'mcp', trust: 'vetted' }),
          call: { operationName: TOOL.name },
          expected: 'auto_approved',
        },
        {
          name: 'an observe-class Operation',
          call: { operationName: INSPECT.name },
          expected: 'not_execute_class',
        },
        {
          name: 'the Operation was deprecated',
          change: (at) =>
            inScene(at, (client) =>
              deprecateOperation(client, at.workspaceId, {
                gatekeeperId: at.gatekeeperId,
                name: RETIRED.name,
              }),
            ),
          call: { operationName: RETIRED.name },
          expected: 'unknown_operation',
        },
        {
          name: 'an Operation nobody defined',
          call: { operationName: 'container.nothing' },
          expected: 'unknown_operation',
        },
        {
          name: 'a gate that is not registered',
          call: { gatekeeperId: randomUUID() },
          expected: 'gate_not_enabled',
        },
      ];

      it.each(cases)('$name', async ({ scene: options, change, call = {}, expected }) => {
        const at = await scene(options);
        const name = call.operationName ?? RESTART.name;
        const digest = await publishedDigest(at, name).catch(() => SOME_DIGEST);
        await change?.(at);

        const worker = await raise(at, 'handle', call);
        const before = await requestsIn(at);
        const platform = await raise(at, 'platform', { ...call, digest });

        expect({ handle: conclusion(worker), platform: conclusion(platform) }).toEqual(
          typeof expected === 'string' ? { handle: expected, platform: expected } : expected,
        );
        // A refusal writes nothing.
        expect(await requestsIn(at)).toBe((before ?? 0) + (platform.kind === 'requested' ? 1 : 0));
      });

      it('an owner without a Grant: "an owner covers every gate" is a person’s own, never the platform’s', async () => {
        const at = await scene({ role: 'owner', granted: false });
        const digest = await publishedDigest(at, RESTART.name);
        expect(requested(await raise(at, 'human')).status).toBe('auto_approved');
        expect(refusalOf(await raise(at, 'platform', { digest }))).toEqual({
          reason: 'gate_not_granted',
        });
        await inScene(at, (client) =>
          grantCapability(client, at.workspaceId, {
            principalId: at.ownerId,
            resourceType: 'gatekeeper',
            resourceId: at.gatekeeperId,
            grantedBy: at.ownerId,
          }),
        );
        expect(requested(await raise(at, 'platform', { digest })).status).toBe('auto_approved');
      });

      it('a draft waits for a person when a Worker asks for it (I17); a step names a published Operation only', async () => {
        const at = await scene();
        const call = { operationName: DRAFT.name };
        expect(requested(await raise(at, 'handle', call)).status).toBe('pending_approval');
        expect(refusalOf(await raise(at, 'platform', call))).toEqual({
          reason: 'unknown_operation',
          operationStatus: 'none',
        });
      });

      it('the row names the requester, the platform as the runtime, the step and the gate; the requester may not approve a high one', async () => {
        const at = await scene();
        const row = requested(
          await raise(at, 'platform', {
            operationName: REMOVE.name,
            digest: await publishedDigest(at, REMOVE.name),
          }),
        );
        expect(row).toMatchObject({
          status: 'pending_approval',
          onBehalfOf: at.requesterId,
          actorRuntime: 'platform',
          stepRunId: at.stepRunId,
          parentWorkerRunId: null,
          resourceScope: at.gatekeeperId,
          blastRadius: 'high',
          params: PARAMS,
          target: { type: 'Container', params: ['id'], identity: ['web'] },
        });
        await expect(
          inScene(at, (client) =>
            approveActionRequest(client, at.workspaceId, {
              actionRequestId: row.id,
              approverPrincipalId: at.requesterId,
              approverRole: 'builder',
            }),
          ),
        ).rejects.toThrow(/may not approve\/reject its own ActionRequest/);
      });
    });

    it('a requester whose agents the evaluation seal pauses: no step of theirs acts, until it is released', async () => {
      const at = await scene();
      const digest = await publishedDigest(at, RESTART.name);
      await raw(
        at,
        `insert into eval_seal_holds (workspace_id, principal_id, hits, places)
         values ($1, $2, 3, '{}')`,
        [at.workspaceId, at.requesterId],
      );
      expect(refusalOf(await raise(at, 'platform', { digest }))).toEqual({
        reason: 'agents_paused',
      });
      expect(await requestsIn(at)).toBe(0);
      // The person themselves is not paused, and a Handle's call is refused before it gets here.
      expect(requested(await raise(at, 'human')).status).toBe('auto_approved');
      await raw(
        at,
        `update eval_seal_holds
            set status = 'released', released_at = now(), released_by = $2, release_reason = 'looked'
          where workspace_id = $1`,
        [at.workspaceId, at.ownerId],
      );
      expect(requested(await raise(at, 'platform', { digest })).status).toBe('auto_approved');
    });

    describe('the authority locks the caller takes first', () => {
      it.each(['handle', 'platform'] as const)(
        '%s: refuses to run without them, or with another Principal’s, and writes nothing',
        async (kind) => {
          const at = await scene();
          const digest = await publishedDigest(at, RESTART.name);
          for (const locked of [null, at.ownerId]) {
            await expect(raise(at, kind, { digest, locked })).rejects.toThrow(
              /the issuance locks for principal .* are not held/,
            );
          }
          expect(await requestsIn(at)).toBe(0);
        },
      );

      it('a person’s own call takes none, as before', async () => {
        const at = await scene();
        expect(requested(await raise(at, 'human', { locked: null })).status).toBe('auto_approved');
      });

      it('a disable of the requester waits for a request the platform is raising', async () => {
        const at = await scene();
        const digest = await publishedDigest(at, RESTART.name);
        await confirmStep(at, {
          gatekeeperId: at.gatekeeperId,
          name: RESTART.name,
          digest,
        });
        const raised = latch();
        const release = latch();
        const order: string[] = [];
        const raising = inScene(at, async (client) => {
          const row = requested(await raiseIn(client, at, 'platform', { digest }));
          raised.open();
          await release.wait;
          order.push('request');
          return row;
        });
        await Promise.race([raised.wait, raising]);
        const disabling = inScene(at, (client) =>
          disablePrincipalHandler(
            client,
            at.workspaceId,
            { principalId: at.requesterId },
            { channel: 'human', principalId: at.ownerId },
          ),
        ).then(() => order.push('disable'));
        await waitUntilBlocked('lock_authorities');
        release.open();
        expect((await raising).status).toBe('auto_approved');
        await disabling;
        expect(order).toEqual(['request', 'disable']);
      });

      it('a Worker whose Handle was revoked raises nothing', async () => {
        const at = await scene();
        const handle = await openHandle(at);
        await inScene(at, (client) =>
          client.query('update capability_handles set revoked_at = now() where jti = $1', [
            handle.jti,
          ]),
        );
        await expect(
          inScene(at, (client) => raiseIn(client, at, 'handle', { handle })),
        ).rejects.toBeInstanceOf(HandleRevoked);
        expect(await requestsIn(at)).toBe(0);
      });
    });

    describe('I-G13: the definition the step was confirmed with', () => {
      /** Publishes a second version of RESTART, one that calls another path. */
      const publishAnother = (at: Scene) =>
        inScene(at, async (client) => {
          const activity = await startActivity(client, at.workspaceId, {
            kind: 'test.revision',
            principalId: at.ownerId,
          });
          await proposeOperation(client, at.workspaceId, {
            gatekeeperId: at.gatekeeperId,
            operation: { ...RESTART, binding: { kind: 'http', method: 'POST', path: '/v2' } },
            proposedBy: { id: at.ownerId, kind: 'human' },
            activityId: activity.id,
          });
          await publishOperation(client, at.workspaceId, {
            gatekeeperId: at.gatekeeperId,
            name: RESTART.name,
          });
        });

      it('another version was published since: nothing is requested; confirmed again, the request carries the new one', async () => {
        const at = await scene();
        const confirmed = await publishedDigest(at, RESTART.name);
        await publishAnother(at);
        const live = await publishedDigest(at, RESTART.name);
        expect(live).not.toBe(confirmed);

        expect(refusalOf(await raise(at, 'platform', { digest: confirmed }))).toEqual({
          reason: 'definition_changed',
        });
        expect(await requestsIn(at)).toBe(0);
        expect(requested(await raise(at, 'platform', { digest: live })).operationDigest).toBe(live);
      });

      it('another version is published the moment the definition has been read: the request carries the one that was compared, never the new', async () => {
        const at = await scene();
        const confirmed = await publishedDigest(at, RESTART.name);
        await confirmStep(at, {
          gatekeeperId: at.gatekeeperId,
          name: RESTART.name,
          digest: confirmed,
        });
        const row = await inScene(at, async (client) => {
          const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
          let published = false;
          const spy = vi.spyOn(client, 'query').mockImplementation((async (...args: unknown[]) => {
            const result = await query(...args);
            if (!published && String(args[0]).includes(`'status' = 'published'`)) {
              published = true;
              await publishAnother(at);
            }
            return result;
          }) as never);
          try {
            return requested(await raiseIn(client, at, 'platform', { digest: confirmed }));
          } finally {
            spy.mockRestore();
          }
        });
        expect(await publishedDigest(at, RESTART.name)).not.toBe(confirmed);
        expect(row.operationDigest).toBe(confirmed);
      });
    });

    describe('params that hold the mark a scrub leaves ([redacted])', () => {
      it.each([
        { name: 'as the value', params: { id: '[redacted]' }, paths: ['id'] },
        { name: 'inside a text', params: { id: 'web --key=[redacted]' }, paths: ['id'] },
        {
          name: 'deep inside',
          params: { id: 'web', env: [{ name: 'A' }, { value: '[redacted]' }] },
          paths: ['env[1].value'],
        },
        {
          name: 'in several places',
          params: { id: '[redacted]', note: 'was [redacted]' },
          paths: ['id', 'note'],
        },
      ])(
        'the platform requests nothing and says where — $name; a Worker’s own call is as before',
        async ({ params, paths }) => {
          const at = await scene();
          const digest = await publishedDigest(at, RESTART.name);
          expect(refusalOf(await raise(at, 'platform', { digest, params }))).toEqual({
            reason: 'redacted_params',
            count: paths.length,
            paths,
          });
          expect(await requestsIn(at)).toBe(0);
          expect(requested(await raise(at, 'handle', { params })).params).toEqual(params);
        },
      );

      it('in a name: refused too', async () => {
        const at = await scene();
        const digest = await publishedDigest(at, RESTART.name);
        const params = { id: 'web', labels: { '[redacted]': 'x' } };
        expect(refusalOf(await raise(at, 'platform', { digest, params }))).toMatchObject({
          reason: 'redacted_params',
          count: 1,
        });
        expect(await requestsIn(at)).toBe(0);
      });

      it('a requester who may no longer act on the gate is told that first, not what the params hold', async () => {
        const at = await scene({ granted: false });
        const digest = await publishedDigest(at, RESTART.name);
        expect(
          refusalOf(await raise(at, 'platform', { digest, params: { id: '[redacted]' } })),
        ).toEqual({ reason: 'gate_not_granted' });
      });
    });

    describe('I-G4: the identity of a step’s action', () => {
      /** The request as the executor left it — written with the guards off. */
      const settle = (at: Scene, id: string, status: string, failureKind: string | null = null) =>
        asOwnerOfTables(at.workspaceId, async (client) => {
          await client.query('set local session_replication_role = replica');
          await client.query(
            'update action_requests set status = $2, failure_kind = $3 where id = $1',
            [id, status, failureKind],
          );
        });

      const attemptOf = async (at: Scene, id: string) =>
        (
          await inScene(at, (client) =>
            client.query<{ step_attempt: number | null }>(
              'select step_attempt from action_requests where id = $1',
              [id],
            ),
          )
        ).rows[0]?.step_attempt;

      it('a request given back is held to the confirmed definition too (I-G13)', async () => {
        const at = await scene();
        const digest = await publishedDigest(at, RESTART.name);
        const first = requested(await raise(at, 'platform', { digest }));
        await settle(at, first.id, 'executed');
        await raw(at, 'update action_requests set operation_digest = $2 where id = $1', [
          first.id,
          `sha256:${SOME_DIGEST}`,
        ]);
        expect(refusalOf(await raise(at, 'platform', { digest, attempt: 2 }))).toEqual({
          reason: 'definition_changed',
        });
      });

      it('the same action of one step is its one request, executed or not; other params are another', async () => {
        const at = await scene();
        const digest = await publishedDigest(at, RESTART.name);
        const first = requested(await raise(at, 'platform', { digest }));
        expect(requested(await raise(at, 'platform', { digest })).id).toBe(first.id);
        await settle(at, first.id, 'executed');
        // A later attempt gets it back with the number of the one it was made for.
        const replayed = requested(await raise(at, 'platform', { digest, attempt: 2 }));
        expect(replayed).toMatchObject({ id: first.id, status: 'executed' });
        expect(await attemptOf(at, first.id)).toBe(1);
        const other = requested(
          await raise(at, 'platform', { digest, attempt: 2, params: { id: 'db' } }),
        );
        expect(await attemptOf(at, other.id)).toBe(2);
        expect(other.id).not.toBe(first.id);
        expect(await requestsIn(at)).toBe(2);
      });

      it('an outcome nobody has settled refuses the same Operation with other params (ActionInDoubtError)', async () => {
        const at = await scene();
        const digest = await publishedDigest(at, RESTART.name);
        const first = requested(await raise(at, 'platform', { digest }));
        await settle(at, first.id, 'failed', 'outcome_unknown');
        await expect(
          raise(at, 'platform', { digest, attempt: 2, params: { id: 'db' } }),
        ).rejects.toBeInstanceOf(ActionInDoubtError);
        expect(await requestsIn(at)).toBe(1);
        const row = await inScene(at, (client) =>
          getActionRequest(client, at.workspaceId, first.id),
        );
        expect(row?.status).toBe('failed');
      });
    });

    describe('the database holds it whoever writes (governance/0052, goal/0031)', () => {
      const refusedBy = (attempt: Promise<unknown>) =>
        attempt.then(
          () => 'written',
          (err: Error) => err.message,
        );

      describe('a platform request', () => {
        const goalSet = (at: Scene, columns: string) =>
          raw(
            at,
            `update goal_runs g set ${columns} from step_runs s
              where s.id = $1 and g.workspace_id = s.workspace_id and g.id = s.goal_run_id`,
            [at.stepRunId],
          );
        const stepSet = (at: Scene, columns: string) =>
          raw(at, `update step_runs set ${columns} where id = $1`, [at.stepRunId]);

        it.each<[string, (at: Scene) => Promise<unknown>, RegExp]>([
          [
            'a paused goal',
            (at) => goalSet(at, `status = 'paused', pause_reason = 'needs_decision'`),
            /acts only for a running goal run, not paused \(I-G11\)/,
          ],
          [
            'a read-only goal',
            (at) =>
              goalSet(
                at,
                'read_only = true, trigger_id = gen_random_uuid(), trigger_run_id = gen_random_uuid()',
              ),
            /a read-only goal run takes no action \(I-G11\)/,
          ],
          [
            'another person’s goal',
            (at) => goalSet(at, `on_behalf_of = '${at.ownerId}'`),
            /acts for the goal run's requester, nobody else \(I-G11\)/,
          ],
          [
            'a Worker’s step',
            (at) => stepSet(at, `kind = 'worker'`),
            /acts only for an operation step, not worker \(I-G11\)/,
          ],
          [
            'an ended step',
            (at) => stepSet(at, `status = 'cancelled', ended_at = now()`),
            /the attempt its step is about to start, not attempt 1 of a cancelled step with 0 made \(I-G12\)/,
          ],
          [
            'an attempt under way',
            (at) => stepSet(at, `status = 'running', attempt_count = 1`),
            /not attempt 1 of a running step with 1 made \(I-G12\)/,
          ],
          [
            'an attempt that is not the next',
            (at) => stepSet(at, 'attempt_count = 1'),
            /not attempt 1 of a ready step with 1 made \(I-G12\)/,
          ],
          [
            'another definition than the plan’s',
            (at) =>
              confirmStep(at, {
                gatekeeperId: at.gatekeeperId,
                name: RESTART.name,
                digest: SOME_DIGEST,
              }),
            /in the definition confirmed there \(I-G13\)/,
          ],
          [
            'another Operation than the plan’s',
            async (at) =>
              confirmStep(at, {
                gatekeeperId: at.gatekeeperId,
                name: REMOVE.name,
                digest: await publishedDigest(at, RESTART.name),
              }),
            /requests the Operation its step's plan entry names/,
          ],
          [
            // Two gates may publish the same definition, under one digest.
            'another gate than the plan’s',
            async (at) =>
              confirmStep(at, {
                gatekeeperId: randomUUID(),
                name: RESTART.name,
                digest: await publishedDigest(at, RESTART.name),
              }),
            /requests the Operation its step's plan entry names/,
          ],
          [
            'a plan entry that names no definition',
            (at) => confirmStep(at, { gatekeeperId: at.gatekeeperId, name: RESTART.name }),
            /in the definition confirmed there \(I-G13\)/,
          ],
        ])('is not taken for %s: an error, no row', async (_name, change, message) => {
          const at = await scene();
          const digest = await publishedDigest(at, RESTART.name);
          await confirmStep(at, { gatekeeperId: at.gatekeeperId, name: RESTART.name, digest });
          await change(at);
          expect(
            await refusedBy(inScene(at, (client) => raiseIn(client, at, 'platform', { digest }))),
          ).toMatch(message);
          expect(await requestsIn(at)).toBe(0);
        });

        it('names a definition, even where the plan entry names none (I-G13)', async () => {
          const at = await scene();
          await confirmStep(at, { gatekeeperId: at.gatekeeperId, name: RESTART.name });
          const insert = (digest: string | null) =>
            refusedBy(
              inScene(at, (client) =>
                client.query(
                  `insert into action_requests (workspace_id, status, gatekeeper_id, action_kind,
                     blast_radius, policy_decision, on_behalf_of, actor_runtime, step_run_id,
                     step_attempt, operation_digest)
                   values ($1, 'pending_approval', $2, $3, 'low', 'require_approval', $4, 'platform',
                     $5, 1, $6)`,
                  [
                    at.workspaceId,
                    at.gatekeeperId,
                    RESTART.name,
                    at.requesterId,
                    at.stepRunId,
                    digest,
                  ],
                ),
              ),
            );
          expect(await insert(null)).toMatch(/in the definition confirmed there \(I-G13\)/);
          const digest = await publishedDigest(at, RESTART.name);
          await confirmStep(at, { gatekeeperId: at.gatekeeperId, name: RESTART.name, digest });
          expect(await insert(null)).toMatch(/in the definition confirmed there \(I-G13\)/);
          expect(await insert(digest)).toBe('written');
        });

        it('says in the audit that the platform asked, for which step and attempt; a person’s request says none of it', async () => {
          const at = await scene();
          const digest = await publishedDigest(at, RESTART.name);
          const asked = requested(await raise(at, 'platform', { digest }));
          const own = requested(await raise(at, 'human', { params: { id: 'db' } }));
          const payloadOf = async (id: string) =>
            (
              await asOwnerOfTables(at.workspaceId, (client) =>
                client.query<{ payload: Record<string, unknown> }>(
                  `select payload from audit_records
                    where workspace_id = $1 and resource_id = $2
                      and action = 'action_request.request'`,
                  [at.workspaceId, id],
                ),
              )
            ).rows.map((row) => row.payload);
          expect(await payloadOf(asked.id)).toEqual([
            expect.objectContaining({
              actorRuntime: 'platform',
              stepRunId: at.stepRunId,
              stepAttempt: 1,
            }),
          ]);
          const [plain] = await payloadOf(own.id);
          expect(plain).toBeDefined();
          for (const key of ['actorRuntime', 'stepRunId', 'stepAttempt']) {
            expect(plain).not.toHaveProperty(key);
          }
        });

        it('is one per attempt (I-G12), and keeps its step, its attempt, its origin and whom it is for', async () => {
          const at = await scene();
          const digest = await publishedDigest(at, RESTART.name);
          const row = requested(await raise(at, 'platform', { digest }));
          expect(await refusedBy(raise(at, 'platform', { digest, params: { id: 'db' } }))).toMatch(
            /action_requests_step_attempt_uidx/,
          );
          const set = (columns: string) =>
            refusedBy(
              inScene(at, (client) =>
                client.query(`update action_requests set ${columns} where id = $1`, [row.id]),
              ),
            );
          expect(await set('step_attempt = 2')).toMatch(/the step a request was raised in/);
          expect(await set(`actor_runtime = 'pi'`)).toMatch(/where a request came from/);
          expect(await set(`on_behalf_of = '${at.ownerId}'`)).toMatch(
            /whom the platform requested/,
          );
        });

        it('names its step and attempt and no WorkerRun; no other request names an attempt; there are three origins', async () => {
          const at = await scene();
          const insert = (runtime: string, columns: Record<string, unknown>) => {
            const names = [
              'workspace_id',
              'status',
              'gatekeeper_id',
              'action_kind',
              'blast_radius',
              'policy_decision',
            ];
            const values: unknown[] = [
              at.workspaceId,
              'pending_approval',
              at.gatekeeperId,
              RESTART.name,
              'low',
              'require_approval',
            ];
            for (const [name, value] of Object.entries({
              on_behalf_of: at.requesterId,
              actor_runtime: runtime,
              ...columns,
            })) {
              names.push(name);
              values.push(value);
            }
            return refusedBy(
              asOwnerOfTables(at.workspaceId, async (client) => {
                // Triggers off: what is left are the table's own constraints.
                await client.query('set local session_replication_role = replica');
                await client.query(
                  `insert into action_requests (${names.join(', ')})
                   values (${values.map((_, i) => `$${i + 1}`).join(', ')})`,
                  values,
                );
              }),
            );
          };
          const step = { step_run_id: at.stepRunId };
          const run = { parent_worker_run_id: randomUUID() };
          expect(await insert('platform', {})).toMatch(/action_requests_platform_origin/);
          expect(await insert('platform', step)).toMatch(/action_requests_platform_origin/);
          expect(await insert('platform', { ...step, step_attempt: 1, ...run })).toMatch(
            /action_requests_platform_origin/,
          );
          expect(await insert('platform', { ...step, step_attempt: 0 })).toMatch(
            /action_requests_step_attempt_origin/,
          );
          expect(await insert('pi', { ...step, step_attempt: 1, ...run })).toMatch(
            /action_requests_step_attempt_origin/,
          );
          expect(await insert('pi', { ...step, ...run })).toBe('written');
          expect(await insert('human', {})).toBe('written');
        });
      });

      describe('an operation step', () => {
        /** A step with a request of its first attempt, not started. */
        async function asked(): Promise<{ at: Scene; id: string }> {
          const at = await scene();
          const digest = await publishedDigest(at, RESTART.name);
          return { at, id: requested(await raise(at, 'platform', { digest })).id };
        }
        const move = (at: Scene, columns: string) =>
          refusedBy(
            inScene(at, (client) =>
              client.query(`update step_runs set ${columns} where id = $1`, [at.stepRunId]),
            ),
          );
        const start = (id: string | null, attempt = 1) =>
          `status = 'running', attempt_count = ${attempt}, action_request_id = ${id === null ? 'null' : `'${id}'`}`;
        const outcome = (at: Scene, id: string, columns: string) =>
          raw(at, `update action_requests set ${columns} where id = $1`, [id]);

        it('starts only with a request the platform made for it', async () => {
          const { at, id } = await asked();
          const none = /starts with a request the platform made for that step, not/;
          expect(await move(at, start(null))).toMatch(none);
          expect(await move(at, start(randomUUID()))).toMatch(none);
          const persons = requested(await raise(at, 'human', { params: { id: 'db' } }));
          expect(await move(at, start(persons.id))).toMatch(none);
          const other = { ...at, stepRunId: await seedStep(at.workspaceId, at.requesterId) };
          const digest = await publishedDigest(at, RESTART.name);
          const others = requested(await raise(other, 'platform', { digest }));
          expect(await move(at, start(others.id))).toMatch(none);
          expect(await move(at, start(id))).toBe('written');
        });

        it('keeps the request of an attempt until the next starts, which may be given it back', async () => {
          const { at, id } = await asked();
          expect(await move(at, start(id))).toBe('written');
          const kept = /the request of an attempt is recorded when the attempt starts/;
          expect(await move(at, 'action_request_id = null')).toMatch(kept);
          expect(
            await move(
              at,
              `status = 'failed', failure_category = 'verification_failed', action_request_id = null`,
            ),
          ).toMatch(kept);
          expect(
            await move(at, `status = 'failed', failure_category = 'verification_failed'`),
          ).toBe('written');
          expect(await move(at, `status = 'ready', failure_category = null`)).toBe('written');
          expect(await move(at, start(id, 2))).toBe('written');
        });

        it.each([
          ['executed', `status = 'executed'`, true],
          ['verified', `status = 'verified'`, true],
          [
            'of unknown outcome, its effect seen',
            `status = 'failed', failure_kind = 'outcome_unknown', reconciliation = 'effect_seen',
             reconciliation_decision_id = gen_random_uuid()`,
            true,
          ],
          [
            'of unknown outcome, its effect absent',
            `status = 'failed', failure_kind = 'outcome_unknown', reconciliation = 'effect_absent',
             reconciliation_decision_id = gen_random_uuid()`,
            false,
          ],
          ['of unknown outcome', `status = 'failed', failure_kind = 'outcome_unknown'`, false],
          ['refused by its gate', `status = 'failed', failure_kind = 'refused'`, false],
          ['withdrawn', `status = 'withdrawn'`, false],
          ['rejected', `status = 'rejected', approval_decision_id = gen_random_uuid()`, false],
          ['expired', `status = 'expired'`, false],
          ['still executing', `status = 'executing'`, false],
          [
            'approved, not run',
            `status = 'approved', approval_decision_id = gen_random_uuid()`,
            false,
          ],
        ])('with its request %s: succeeds only when that ran', async (_name, columns, ran) => {
          const { at, id } = await asked();
          expect(await move(at, start(id))).toBe('written');
          await outcome(at, id, columns);
          expect(await move(at, `status = 'succeeded', ended_at = now()`)).toMatch(
            ran ? /^written$/ : /succeeds only once its request ran, not .* \(I-G12\)/,
          );
        });

        it('a step of another kind records no request', async () => {
          const { at, id } = await asked();
          expect(
            await refusedBy(
              raw(
                at,
                `update step_runs set kind = 'worker', action_request_id = $2 where id = $1`,
                [at.stepRunId, id],
              ),
            ),
          ).toMatch(/step_runs_action_request_kind/);
        });
      });
    });
  },
);
