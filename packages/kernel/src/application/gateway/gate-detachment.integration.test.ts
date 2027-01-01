import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AvailableGateInstanceWire,
  GatekeeperDetachPreviewWire,
  GatekeeperDetachResultWire,
  GatekeeperDetailWire,
  GatekeeperListItemWire,
  Operation,
  PackWire,
  PreviewGateInstanceEnableResultWire,
  Role,
} from '@nexttime/shared';
import { generateKeyPair } from 'jose';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import type { GateTarget, GatekeeperClient } from '../../adapters/gatekeeper-client/index.js';
import { createGateConnectionSecrets } from '../../adapters/gatekeeper-client/index.js';
import { OutboundTargetRefusedError } from '../../adapters/outbound-target/index.js';
import {
  ApprovalDrainer,
  getActionRequest,
  requestAction,
} from '../../governance/approval/index.js';
import { HANDLE_SIGNING_ALG, issueHandle } from '../../governance/capability/index.js';
import {
  closeGateDetachment,
  getPublishedOperation,
  openGateDetachment,
  operationRecordDigest,
  publishOperation,
} from '../../governance/gatekeepers/index.js';
import { mapCapabilityError } from '../../interfaces/http/capability-route.js';
import { upsertAnnouncement } from '../gates/index.js';
import { type UserRow, createPlatformAdmin } from '../identity/index.js';
import { readPackRequirements } from '../packs/index.js';
import { createAdminWithTransaction, createGatekeeperActionExecutor } from './action-executor.js';
import { setConnectionHandlerDeps } from './connection-handlers.js';
import { setCredentialPresenceDeps } from './credential-presence.js';
import { dispatchCapability } from './dispatch.js';
import { textNamesOperation } from './gate-dependents.js';
import { setGatekeeperReadHandlerDeps } from './gatekeeper-read-handlers.js';
import { setRequestActionDeps } from './request-action-handler.js';
import type { ResolvedCaller } from './resolve-caller.js';
import { humanCaller, newWorkspace } from './traversal-fixture.js';

/**
 * application/gateway/gate-detachment.integration (C-011): a workspace's owner detaches a gate and
 * reattaches it — `preview_gatekeeper_detach`, `detach_gatekeeper`, `reattach_gatekeeper` — through
 * `dispatchCapability`, against real Postgres (a private database: some cases change what the
 * platform offers) and a fake gate client that records every call to a gate.
 *
 * What it proves: the preview finds what names the gate and nothing else, and writes nothing; from
 * the detach on no path calls the gate and nothing that authorizes a call stands or can be made;
 * a request racing the detach is either rejected by it or refused; reattaching passes what
 * connecting anew would and brings no authority back; a database role that is the workspace's own
 * can neither erase nor rewrite a detachment.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');
const GATE_TOKEN = 'gate-detachment-test-gate-token-0123456789';

const operation = (name: string, overrides: Partial<Operation> = {}): Operation => ({
  name,
  binding: { kind: 'http', method: 'GET', path: `/${name}` },
  params_schema: {},
  mode: 'observe',
  blast_radius: 'low',
  reversibility: false,
  auto_approvable: true,
  await_decision: false,
  reads: [],
  writes: [],
  ...overrides,
});
const READ = operation('stock.get');
const ACT = operation('stock.order', {
  mode: 'execute',
  binding: { kind: 'http', method: 'POST', path: '/orders' },
});
const RISKY = operation('stock.purge', {
  mode: 'execute',
  blast_radius: 'high',
  auto_approvable: false,
  binding: { kind: 'http', method: 'POST', path: '/purge' },
});

/** A gate that answers everything and records who was called. */
function createRecordingGate() {
  const calls: string[] = [];
  const note = (what: string, target: GateTarget) => calls.push(`${what} ${target.endpoint}`);
  const client: GatekeeperClient = {
    describeOperations: async (target) => {
      note('describe', target);
      return { operations: [READ, ACT, RISKY] };
    },
    observe: async (target) => {
      note('observe', target);
      return { data: { ok: true } } as never;
    },
    simulate: async (target) => {
      note('simulate', target);
      throw new Error('not in this file');
    },
    apply: async (target) => {
      note('apply', target);
      throw new Error('not in this file');
    },
    lookupApply: async (target) => {
      note('lookup', target);
      throw new Error('not in this file');
    },
    revert: async (target) => {
      note('revert', target);
      throw new Error('not in this file');
    },
    health: async (target) => {
      note('health', target);
      return { status: 'ok' };
    },
    storeConnectedAccount: async () => {},
    deleteConnectedAccount: async () => {},
    credentialPresence: async (target) => {
      note('presence', target);
      return { credentialMode: 'connected_account', present: true };
    },
  };
  return { client, calls };
}

describe('textNamesOperation', () => {
  it('a compound name counts as a whole name only; a plain word only where it is written as an Operation', () => {
    expect(textNamesOperation('call stock.get first', 'stock.get')).toBe(true);
    expect(textNamesOperation('call stock.get_all first', 'stock.get')).toBe(false);
    expect(textNamesOperation('read `in_stock.get`', 'stock.get')).toBe(false);
    expect(textNamesOperation('stockXget', 'stock.get')).toBe(false);
    expect(textNamesOperation('list the containers', 'list')).toBe(false);
    expect(textNamesOperation('use docker.list, then stop', 'list')).toBe(true);
    expect(textNamesOperation('use `list`', 'list')).toBe(true);
    expect(textNamesOperation('use `listing`', 'list')).toBe(false);
  });
});

describe.runIf(DATABASE_URL !== undefined)(
  'C-011: detaching a gate from a workspace (integration, real Postgres)',
  () => {
    let cluster: Pool;
    let databaseName: string;
    let pool: Pool;
    let admin: UserRow;
    let workspaceId: string;
    let ownerId: string;
    let memberId: string;
    let gate: ReturnType<typeof createRecordingGate>;
    let guard: (url: string) => Promise<void>;
    const secrets = createGateConnectionSecrets(GATE_TOKEN);

    const as = <T>(caller: ResolvedCaller, name: string, params: Record<string, unknown>) =>
      dispatchCapability({ pool }, caller, name, params) as Promise<T>;
    const asOwner = <T>(name: string, params: Record<string, unknown> = {}) =>
      as<T>(humanCaller(workspaceId, ownerId, 'owner'), name, params);
    const asMember = <T>(name: string, params: Record<string, unknown> = {}) =>
      as<T>(humanCaller(workspaceId, memberId, 'member'), name, params);
    const asAdmin = <T>(name: string, params: Record<string, unknown> = {}) =>
      as<T>(
        {
          channel: 'platform',
          user: {
            id: admin.id,
            login: admin.login,
            displayName: admin.displayName,
            platformRole: 'admin',
            mustChangePassword: false,
            consoleSessionId: randomUUID(),
          },
        },
        name,
        params,
      );
    /** The member's entry agent (`observe_operation`) or a Worker of theirs (`request_action`). */
    const asAgent = <T>(name: string, params: Record<string, unknown>, gatekeeperId: string) => {
      const now = Math.floor(Date.now() / 1000);
      return as<T>(
        {
          channel: 'handle',
          claims: {
            ws: workspaceId,
            sid: randomUUID(),
            obo: memberId,
            scope: { capabilities: [name], resources: { gatekeeper: [gatekeeperId] } },
            jti: randomUUID(),
            iat: now,
            exp: now + 600,
          },
        },
        name,
        params,
      );
    };

    async function refusal(call: Promise<unknown>) {
      const error = await call.then(
        () => {
          throw new Error('the call was expected to be refused');
        },
        (err: unknown) => err,
      );
      const { status, code, details } = mapCapabilityError(error);
      return { status, code, ...(details !== undefined ? { details } : {}) };
    }
    const DETACHED = (gatekeeperId: string) => ({
      status: 409,
      code: 'gatekeeper_detached',
      details: { gatekeeperId },
    });

    const inWorkspace = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: ownerId }, fn);
    const rowsOf = async <T extends object>(sql: string, ...params: unknown[]) =>
      (await pool.query<T>(sql, params)).rows;

    /** A live Handle of `principalId`'s own session of `kind`; returns its `jti`. */
    const handleOf = async (principalId: string, kind: string, role: Role): Promise<string> => {
      const { privateKey } = await generateKeyPair(HANDLE_SIGNING_ALG, { crv: 'Ed25519' });
      const sessionId = randomUUID();
      await inWorkspace((client) =>
        client.query(
          `insert into sessions (workspace_id, id, principal_id, kind, on_behalf_of, status)
           values ($1, $2, $3, $4, $3, 'ready')`,
          [workspaceId, sessionId, principalId, kind],
        ),
      );
      const { jti } = await inWorkspace((client) =>
        issueHandle(client, {
          sessionId,
          scope: { capabilities: ['observe_operation'], resources: {} },
          ttlSeconds: 600,
          privateKey,
          basis: { kind: 'role', role, credential: null },
        }),
      );
      return jti;
    };
    const revokedOf = async (
      jtis: readonly string[],
    ): Promise<readonly (boolean | undefined)[]> => {
      const rows = await rowsOf<{ jti: string; revoked: boolean }>(
        'select jti, revoked_at is not null as revoked from capability_handles where jti = any($1)',
        jtis,
      );
      return jtis.map((jti) => rows.find((row) => row.jti === jti)?.revoked);
    };

    /** Rows of other modules the preview reads, written past their triggers: this file is about
     *  who names the gate, not about how each came to be. */
    async function seed(statements: readonly [string, unknown[]][]): Promise<void> {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query('set local session_replication_role = replica');
        for (const [sql, params] of statements) await client.query(sql, params);
        await client.query('commit');
      } catch (err) {
        await client.query('rollback');
        throw err;
      } finally {
        client.release();
      }
    }

    /** A gate the workspace connects itself, its three Operations published. */
    async function selfGate(name = `Warehouse ${randomUUID().slice(0, 8)}`) {
      const endpoint = `http://detach-${randomUUID().slice(0, 8)}.invalid:8080/gate`;
      const { connectionSecret } = await asOwner<{ connectionSecret: string }>(
        'mint_connection_secret',
      );
      const { gatekeeperId } = await asOwner<{ gatekeeperId: string }>('create_connection', {
        kind: 'http',
        target: name,
        endpoint,
        connectionSecret,
      });
      await inWorkspace(async (client) => {
        for (const { name } of [READ, ACT, RISKY]) {
          await publishOperation(client, workspaceId, { gatekeeperId, name });
        }
      });
      gate.calls.length = 0;
      return { gatekeeperId, name, endpoint };
    }

    /** A platform gate instance offered to every workspace. */
    async function platformInstance(endpoint?: string, connector?: string): Promise<string> {
      const gateId = `detach-${randomUUID().slice(0, 8)}`;
      const client = await pool.connect();
      try {
        await client.query('begin');
        await upsertAnnouncement(
          client,
          {
            gateId,
            connector: connector ?? `${gateId}-system`,
            transportKind: 'http',
            endpoint: endpoint ?? `https://${gateId}.example.invalid`,
            displayName: `Gate ${gateId}`,
            operations: [READ, ACT, RISKY],
          },
          'gate',
        );
        await client.query("update gate_instances set status = 'enabled' where gate_id = $1", [
          gateId,
        ]);
        await client.query('commit');
      } finally {
        client.release();
      }
      return gateId;
    }

    async function enable(gateId: string): Promise<string> {
      const { manifestDigest } = await asOwner<PreviewGateInstanceEnableResultWire>(
        'preview_gate_instance_enable',
        { gateId },
      );
      const { gatekeeperId } = await asOwner<{ gatekeeperId: string }>('enable_gate_instance', {
        gateId,
        manifestDigest,
      });
      return gatekeeperId;
    }

    async function detach(gatekeeperId: string): Promise<GatekeeperDetachResultWire> {
      const { name, previewDigest } = await asOwner<GatekeeperDetachPreviewWire>(
        'preview_gatekeeper_detach',
        { gatekeeperId },
      );
      return asOwner('detach_gatekeeper', { gatekeeperId, confirmName: name, previewDigest });
    }

    /** A request of `op` for the member, in `client`'s transaction. */
    async function requestOn(client: PoolClient, gatekeeperId: string, op: Operation = ACT) {
      const published = await getPublishedOperation(client, workspaceId, gatekeeperId, op.name);
      if (!published) throw new Error(`${op.name} is not published`);
      return requestAction(client, workspaceId, {
        gatekeeperId,
        actionKind: op.name,
        resourceScope: gatekeeperId,
        blastRadius: op.blast_radius,
        operationAutoApprovable: op.auto_approvable,
        awaitDecision: false,
        onBehalfOf: memberId,
        actorRuntime: 'pi',
        requesterScope: {
          capabilities: ['request_action'],
          resources: { gatekeeper: [gatekeeperId] },
        },
        idempotencyKey: randomUUID(),
        operationDigest: operationRecordDigest(published),
      });
    }

    const allow = async (gatekeeperId: string, operationVersion = 1) =>
      asOwner('set_policy', {
        policy: { gatekeeperId, actionKindTag: ACT.name, autoApprove: true, operationVersion },
      });

    async function someoneWaitsFor(gatekeeperId: string): Promise<void> {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const [row] = await rowsOf<{ n: number }>(
          `select count(*)::int as n from pg_locks
            where locktype = 'advisory' and not granted
              and objid::bigint = (hashtext($1)::bigint & 4294967295)`,
          `self_connection:${workspaceId}:${gatekeeperId}`,
        );
        if ((row?.n ?? 0) > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('nothing waited for the gate');
    }

    beforeAll(async () => {
      cluster = createPool();
      databaseName = `nexttime_gate_detachment_${randomUUID().replace(/-/g, '')}`;
      await cluster.query(`create database "${databaseName}"`);
      const url = new URL(DATABASE_URL as string);
      url.pathname = `/${databaseName}`;
      pool = createPool({ connectionString: url.toString() });
      await runMigrations(pool, MIGRATIONS_DIR);
      admin = await createPlatformAdmin(pool, {
        login: 'detach-admin',
        displayName: 'Detach Admin',
        password: 'gate-detachment-password-1',
      });
      const workspace = await newWorkspace(pool, 'gate-detachment', ['owner', 'member']);
      workspaceId = workspace.workspaceId;
      ownerId = workspace.principals.get('owner') as string;
      memberId = workspace.principals.get('member') as string;
    });

    afterAll(async () => {
      setCredentialPresenceDeps({});
      setGatekeeperReadHandlerDeps({});
      await pool?.end();
      await cluster?.query(`drop database if exists "${databaseName}" with (force)`);
      await cluster?.end();
    });

    beforeEach(() => {
      gate = createRecordingGate();
      guard = async () => {};
      setConnectionHandlerDeps({
        gatekeeperClient: gate.client,
        connectionSecrets: secrets,
        outboundTargetGuard: (url) => guard(url),
      });
      setGatekeeperReadHandlerDeps({ gatekeeperClient: gate.client });
      setCredentialPresenceDeps({ gatekeeperClient: gate.client });
      setRequestActionDeps({
        gatekeeperClient: gate.client,
        drainer: { drainGatekeeper: async () => {} } as unknown as ApprovalDrainer,
      });
    });

    it('the preview lists what names the gate, and only that; it writes nothing and contacts nothing', async () => {
      const { gatekeeperId, name } = await selfGate();
      const other = await selfGate();
      await asOwner('connect_gatekeeper', { gatekeeperId, principalId: memberId });
      await asOwner('connect_gatekeeper', {
        gatekeeperId: other.gatekeeperId,
        principalId: memberId,
      });
      await allow(gatekeeperId);
      const request = await inWorkspace((client) => requestOn(client, gatekeeperId, RISKY));

      const ids = Object.fromEntries(
        [
          'worker',
          'otherWorker',
          'mounted',
          'named',
          'unrelated',
          'byOperation',
          'byWorker',
          'byOther',
          'byCheck',
          'task',
          'paused',
          'ended',
          'otherTask',
          'goal',
          'narrowedGoal',
          'endedGoal',
        ].map((key) => [key, randomUUID()]),
      ) as Record<string, string>;
      const definition = (id: string, version: number, status: string, body: object) =>
        [
          `insert into worker_definitions (workspace_id, id, version, kind, status, definition, proposed_by)
           values ($1, $2, $3, 'worker', $4, $5, $6)`,
          [workspaceId, id, version, status, JSON.stringify(body), ownerId],
        ] as [string, unknown[]];
      const skill = (id: string, name: string, markdown: string) =>
        [
          `insert into skills (workspace_id, id, version, status, name, description, markdown, proposed_by)
           values ($1, $2, 1, 'published', $3, 'd', $4, $5)`,
          [workspaceId, id, name, markdown, ownerId],
        ] as [string, unknown[]];
      const procedure = (id: string, name: string, steps: object[], status = 'published') =>
        [
          `insert into procedures (workspace_id, id, version, status, name, description, steps, proposed_by)
           values ($1, $2, 1, $3, $4, 'd', $5, $6)`,
          [workspaceId, id, status, name, JSON.stringify(steps), ownerId],
        ] as [string, unknown[]];
      const task = (id: string, name: string, status: string, procedureId: string) =>
        [
          [
            `insert into triggers (workspace_id, id, created_by, status, pause_reason, revision, chat_id, next_run_at, ended_at)
             values ($1, $2, $3, $4, case when $4 = 'paused' then 'platform_hold' end, 1, $5,
                     case when $4 = 'active' then now() + interval '1 day' end,
                     case when $4 = 'ended' then now() end)`,
            [workspaceId, id, memberId, status, randomUUID()],
          ],
          [
            `insert into trigger_revisions
               (workspace_id, trigger_id, revision, status, author, name, schedule_kind,
                cron_expression, timezone, action_kind, procedure_id, procedure_version, read_only,
                budget_max_tokens, budget_max_steps, budget_max_revisions,
                budget_max_wall_clock_seconds, pause_after_failures, decided_at)
             values ($1, $2, 1, 'confirmed', 'person', $3, 'cron', '0 9 * * *', 'UTC', 'procedure',
                     $4, 1, true, 1000, 5, 0, 600, 3, now())`,
            [workspaceId, id, name, procedureId],
          ],
        ] as [string, unknown[]][];
      const goal = (id: string, statement: string, status: string, step: object) =>
        [
          [
            `insert into goal_runs (workspace_id, id, status, on_behalf_of, statement,
               current_revision, budget_max_tokens, budget_max_steps, budget_max_revisions,
               budget_max_wall_clock_seconds, confirmed_at, ended_at)
             values ($1, $2, $3, $4, $5, 1, 1000, 5, 0, 600, now(),
                     case when $3 = 'cancelled' then now() end)`,
            [workspaceId, id, status, memberId, statement],
          ],
          [
            `insert into plan_revisions (workspace_id, goal_run_id, revision, status, plan, proposed_by, decided_by, decided_at)
             values ($1, $2, 1, 'accepted', $3, $4, $4, now())`,
            [workspaceId, id, JSON.stringify({ steps: [step] }), memberId],
          ],
        ] as [string, unknown[]][];
      const workerStep = { key: 'a', worker: { definitionId: ids.worker, version: 1 } };
      await seed([
        // Version 1 declares the gate and mounts a Skill; version 2, its draft, does not.
        definition(ids.worker as string, 1, 'published', {
          name: 'Buyer',
          systemPrompt: 'x',
          gates: [gatekeeperId.toUpperCase()],
          skills: ['restocking'],
        }),
        definition(ids.worker as string, 2, 'draft', { name: 'Buyer', systemPrompt: 'x' }),
        definition(ids.otherWorker as string, 1, 'published', {
          name: 'Other',
          systemPrompt: `mentions "${gatekeeperId}"`,
          gates: [other.gatekeeperId],
        }),
        skill(ids.mounted as string, 'restocking', 'Order when low.'),
        skill(ids.named as string, 'stock check', 'Call `stock.get`, then report.'),
        skill(ids.unrelated as string, 'writing', 'Write plainly.'),
        procedure(ids.byOperation as string, 'By operation', [
          { kind: 'operation', gatekeeperId, operationName: ACT.name },
        ]),
        procedure(ids.byWorker as string, 'By worker', [
          { kind: 'worker', definitionId: ids.worker, version: 1 },
        ]),
        procedure(ids.byOther as string, 'By other', [
          { kind: 'worker', definitionId: ids.worker, version: 2 },
          { kind: 'operation', gatekeeperId: other.gatekeeperId, operationName: ACT.name },
        ]),
        procedure(
          ids.byCheck as string,
          'By check',
          [{ kind: 'verify', description: 'v', check: { gatekeeperId, operation: READ.name } }],
          'deprecated',
        ),
        ...task(ids.task as string, 'Nightly order', 'active', ids.byWorker as string),
        ...task(ids.paused as string, 'Weekly check', 'paused', ids.byCheck as string),
        ...task(ids.ended as string, 'Old', 'ended', ids.byWorker as string),
        ...task(ids.otherTask as string, 'Elsewhere', 'active', ids.byOther as string),
        ...goal(ids.goal as string, 'Keep the shelves full\nmore', 'running', workerStep),
        // The step's own `gates` replace its Worker's.
        ...goal(ids.narrowedGoal as string, 'Elsewhere', 'running', {
          ...workerStep,
          spec: { gates: [other.gatekeeperId] },
        }),
        ...goal(ids.endedGoal as string, 'Done', 'cancelled', workerStep),
      ]);

      const before = await rowsOf('select count(*)::int as n from workspace_gate_detachments');
      const preview = await asOwner<GatekeeperDetachPreviewWire>('preview_gatekeeper_detach', {
        gatekeeperId,
      });
      expect(preview).toEqual({
        gatekeeperId,
        name,
        operations: [READ.name, ACT.name, RISKY.name].sort(),
        grants: [{ principalId: memberId, name: 'gate-detachment member' }],
        autoApprovedOperations: [ACT.name],
        workers: [{ id: ids.worker, version: 1, name: 'Buyer' }],
        skills: [
          { id: ids.mounted, version: 1, name: 'restocking', relation: 'worker' },
          { id: ids.named, version: 1, name: 'stock check', relation: 'text' },
        ],
        procedures: [
          { id: ids.byOperation, version: 1, name: 'By operation' },
          { id: ids.byWorker, version: 1, name: 'By worker' },
        ],
        scheduledTasks: [
          { id: ids.task, name: 'Nightly order', status: 'active' },
          { id: ids.paused, name: 'Weekly check', status: 'paused' },
        ],
        goals: [{ id: ids.goal, statement: 'Keep the shelves full' }],
        actionRequests: {
          pendingCount: 1,
          pending: [
            {
              id: request.id,
              operationName: RISKY.name,
              requestedByName: 'gate-detachment member',
              requestedAt: request.requestedAt.toISOString(),
            },
          ],
          approvedCount: 0,
          executingCount: 0,
        },
        addressChangePending: false,
        previewDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(gate.calls).toEqual([]);
      expect(await rowsOf('select count(*)::int as n from workspace_gate_detachments')).toEqual(
        before,
      );
      // A gate nothing but its own Operations names.
      await asOwner('revoke_capability', {
        grantId: (
          await rowsOf<{ id: string }>(
            "select id from capability_grants where resource_id = $1 and status = 'active'",
            other.gatekeeperId,
          )
        )[0]?.id,
      });
    });

    it('detaching ends every authority to call the gate, and every path to it is refused without contacting it', async () => {
      const { gatekeeperId, name, endpoint } = await selfGate();
      await asOwner('connect_gatekeeper', { gatekeeperId, principalId: memberId });
      await allow(gatekeeperId);
      const approved = await inWorkspace((client) => requestOn(client, gatekeeperId));
      expect(approved.status).toBe('auto_approved');
      const pending = await inWorkspace((client) => requestOn(client, gatekeeperId, RISKY));
      const { connectionSecret } = await asOwner<{ connectionSecret: string }>(
        'mint_connection_secret',
      );
      const move = { gatekeeperId, endpoint: `${endpoint}-new`, connectionSecret };
      const { previewDigest: moveDigest } = await asOwner<{ previewDigest: string }>(
        'preview_gate_address_change',
        move,
      );
      const proposal = await asOwner<{ id: string }>('propose_gate_address_change', {
        ...move,
        previewDigest: moveDigest,
      });
      // The member's entry agent and admin agent hold Handles; so does the owner's entry agent.
      const handles = [
        await handleOf(memberId, 'entry', 'member'),
        await handleOf(ownerId, 'entry', 'owner'),
        await handleOf(memberId, 'mcp_session', 'member'),
        await handleOf(memberId, 'admin_agent', 'member'),
      ];
      const observe = () =>
        asAgent(
          'observe_operation',
          { gatekeeperId, operation: READ.name, params: {} },
          gatekeeperId,
        );
      await observe();
      expect(gate.calls.filter((call) => call.startsWith('observe'))).toHaveLength(1);
      gate.calls.length = 0;

      const preview = await asOwner<GatekeeperDetachPreviewWire>('preview_gatekeeper_detach', {
        gatekeeperId,
      });
      expect(preview).toMatchObject({
        addressChangePending: true,
        actionRequests: { pendingCount: 1, approvedCount: 1, executingCount: 0 },
      });
      const confirm = { gatekeeperId, confirmName: name, previewDigest: preview.previewDigest };

      // Refused, and nothing of it done: another role, another name, another state than previewed.
      for (const capability of ['preview_gatekeeper_detach', 'reattach_gatekeeper']) {
        expect(await refusal(asMember(capability, { gatekeeperId }))).toMatchObject({
          status: 403,
        });
      }
      expect(await refusal(asMember('detach_gatekeeper', confirm))).toMatchObject({ status: 403 });
      expect(
        await refusal(asOwner('detach_gatekeeper', { ...confirm, confirmName: `${name}x` })),
      ).toEqual({ status: 400, code: 'gatekeeper_name_mismatch', details: { gatekeeperId } });
      await asOwner('connect_gatekeeper', { gatekeeperId, principalId: ownerId });
      expect(await refusal(asOwner('detach_gatekeeper', confirm))).toEqual({
        status: 409,
        code: 'gatekeeper_detach_preview_changed',
        details: { gatekeeperId },
      });
      expect((await getGate(gatekeeperId)).detachment).toBeUndefined();

      const { previewDigest } = await asOwner<GatekeeperDetachPreviewWire>(
        'preview_gatekeeper_detach',
        { gatekeeperId },
      );
      // A new request meanwhile changes no preview: the detach counts what is there.
      const late = await inWorkspace((client) => requestOn(client, gatekeeperId, RISKY));
      gate.calls.length = 0;
      const result = await asOwner<GatekeeperDetachResultWire>('detach_gatekeeper', {
        gatekeeperId,
        confirmName: ` ${name} `,
        previewDigest,
      });
      expect(result).toEqual({
        gatekeeperId,
        detachedAt: expect.any(String),
        revokedGrantCount: 2,
        autoApprovalsTurnedOff: [ACT.name],
        rejectedActionRequestCount: 2,
        addressChangeWithdrawn: true,
      });

      // What stood is over, each in its own record.
      expect(
        await rowsOf(
          `select count(*) filter (where status = 'active')::int as active,
                  count(*) filter (where status = 'revoked' and revoked_at is not null)::int as revoked
             from capability_grants where resource_id = $1`,
          gatekeeperId,
        ),
      ).toEqual([{ active: 0, revoked: 2 }]);
      expect(
        await rowsOf(
          `select auto_approve, operation_digest, operation_version, set_by
             from gatekeeper_policies where gatekeeper_id = $1`,
          gatekeeperId,
        ),
      ).toEqual([
        { auto_approve: false, operation_digest: null, operation_version: null, set_by: ownerId },
      ]);
      expect(
        await rowsOf(
          'select status, withdrawn_by from gate_address_changes where id = $1',
          proposal.id,
        ),
      ).toEqual([{ status: 'withdrawn', withdrawn_by: ownerId }]);
      for (const { id } of [pending, late]) {
        expect(
          await rowsOf(
            `select a.status, d.status as decision, d.decided_by, d.rationale ->> 'reason' as reason
               from action_requests a
               join decisions d on d.workspace_id = a.workspace_id and d.id = a.approval_decision_id
              where a.id = $1`,
            id,
          ),
        ).toEqual([
          {
            status: 'rejected',
            decision: 'rejected',
            decided_by: ownerId,
            reason: `gatekeeper_detached: "${name}" was detached from the workspace`,
          },
        ]);
      }
      expect(await revokedOf(handles)).toEqual([true, true, false, true]);
      const [audit] = await rowsOf<{ payload: { detached: object } }>(
        "select payload from audit_records where action = 'detach_gatekeeper' and resource_id = $1 and payload ? 'detached'",
        gatekeeperId,
      );
      expect(audit?.payload.detached).toMatchObject({
        name,
        revokedGrants: expect.arrayContaining([
          { id: expect.any(String), principalId: memberId },
          { id: expect.any(String), principalId: ownerId },
        ]),
        autoApprovalsTurnedOff: [ACT.name],
        rejectedActionRequestIds: [pending.id, late.id],
        withdrawnAddressChangeId: proposal.id,
      });

      // Every path: said as detached, the gate not asked.
      const refused = DETACHED(gatekeeperId);
      const disabled = expect.objectContaining({
        refusalCode: 'operation_disabled',
        cutoff: 'gatekeeper_detached',
      });
      await expect(observe()).rejects.toEqual(disabled);
      await expect(
        asAgent(
          'request_action',
          { gatekeeperId, operation: ACT.name, params: {}, idempotencyKey: randomUUID() },
          gatekeeperId,
        ),
      ).rejects.toEqual(disabled);
      expect(await refusal(inWorkspace((client) => requestOn(client, gatekeeperId)))).toEqual(
        refused,
      );
      expect(
        await refusal(asOwner('connect_gatekeeper', { gatekeeperId, principalId: memberId })),
      ).toEqual(refused);
      expect(
        await refusal(
          asOwner('grant_capability', {
            principalId: memberId,
            resourceType: 'gatekeeper',
            resourceId: gatekeeperId,
          }),
        ),
      ).toEqual(refused);
      expect(await refusal(allow(gatekeeperId))).toEqual(refused);
      expect(
        await refusal(
          asOwner('set_auto_approved_action_kind', {
            gatekeeperId,
            actionKindTag: ACT.name,
            actionRequestId: approved.id,
          }),
        ),
      ).toEqual(refused);
      expect(await refusal(asOwner('preview_gatekeeper_resync', { gatekeeperId }))).toEqual(
        refused,
      );
      expect(
        await refusal(
          asOwner('refresh_operation_governance', { gatekeeperId, manifestDigest: 'x' }),
        ),
      ).toEqual(refused);
      const fresh = await asOwner<{ connectionSecret: string }>('mint_connection_secret');
      expect(await refusal(asOwner('preview_gate_address_change', { ...move, ...fresh }))).toEqual(
        refused,
      );
      // Previewed before the detach, proposed after it.
      expect(
        await refusal(
          asOwner('propose_gate_address_change', { ...move, previewDigest: moveDigest }),
        ),
      ).toEqual(refused);
      // The request approved before: refused when its turn comes.
      const executor = createGatekeeperActionExecutor({
        gatekeeperClient: gate.client,
        withTransaction: createAdminWithTransaction(pool),
      });
      const row = await inWorkspace((client) => getActionRequest(client, workspaceId, approved.id));
      if (!row) throw new Error('the approved request is gone');
      expect(row.status).toBe('auto_approved');
      expect(await executor.execute(row)).toMatchObject({
        ok: false,
        failureKind: 'refused',
        reason: expect.stringContaining('detached'),
      });
      expect(gate.calls).toEqual([]);

      // And how it reads, to everyone.
      const shown = await getGate(gatekeeperId, asMember);
      expect(shown.detachment).toEqual({
        detachedAt: result.detachedAt,
        detachedByName: 'gate-detachment owner',
      });
      expect(shown.health).toBeUndefined();
      expect(shown.operations.map((op) => op.name).sort()).toEqual(preview.operations);
      const { items } = await asMember<{ items: GatekeeperListItemWire[] }>('list_gatekeepers');
      expect(items.find((item) => item.id === gatekeeperId)?.detached).toBe(true);
      expect(items.filter((item) => item.detached).length).toBe(1);
      const { gates } = await asMember<{ gates: { gateId: string; reason?: string }[] }>(
        'execution_readiness',
        { includeGateHealth: true },
      );
      expect(gates.find((entry) => entry.gateId === gatekeeperId)?.reason).toBe('detached');
      await asMember('get_agent_profile', { includeGateHealth: true });
      expect(gate.calls.filter((call) => call.endsWith(endpoint))).toEqual([]);

      expect(await refusal(asOwner('detach_gatekeeper', { ...confirm, previewDigest }))).toEqual(
        refused,
      );
      expect(await refusal(asOwner('preview_gatekeeper_detach', { gatekeeperId }))).toEqual(
        refused,
      );
    });

    async function getGate(
      gatekeeperId: string,
      call: typeof asOwner = asOwner,
    ): Promise<GatekeeperDetailWire> {
      return call<GatekeeperDetailWire>('get_gatekeeper', { gatekeeperId });
    }

    it('a request racing the detach is rejected by it, or refused — never left awaiting a decision', async () => {
      const first = await selfGate();
      const preview = await asOwner<GatekeeperDetachPreviewWire>('preview_gatekeeper_detach', {
        gatekeeperId: first.gatekeeperId,
      });
      // The request is made and not committed yet: the detach waits for it, and rejects it.
      let detaching: Promise<GatekeeperDetachResultWire> | undefined;
      const request = await inWorkspace(async (client) => {
        const made = await requestOn(client, first.gatekeeperId, RISKY);
        detaching = asOwner<GatekeeperDetachResultWire>('detach_gatekeeper', {
          gatekeeperId: first.gatekeeperId,
          confirmName: first.name,
          previewDigest: preview.previewDigest,
        });
        await someoneWaitsFor(first.gatekeeperId);
        return made;
      });
      expect((await detaching)?.rejectedActionRequestCount).toBe(1);
      expect(await rowsOf('select status from action_requests where id = $1', request.id)).toEqual([
        { status: 'rejected' },
      ]);
      // The other way round is the refusal the test above reads from `requestAction` itself: the
      // check is made under the lock the detach holds until it commits.
    });

    describe('a request approved before the detach, its turn after the reattach', () => {
      const statusOf = async (id: string) =>
        (
          await rowsOf<{ status: string }>('select status from action_requests where id = $1', id)
        )[0]?.status;
      /** The gate's queue drains; what became of the request. */
      async function drained(gatekeeperId: string, requestId: string) {
        expect(await statusOf(requestId)).toBe('auto_approved');
        gate.calls.length = 0;
        const withTransaction = createAdminWithTransaction(pool);
        const executor = createGatekeeperActionExecutor({
          gatekeeperClient: gate.client,
          withTransaction,
        });
        await new ApprovalDrainer({ executor, withTransaction }).drainGatekeeper(
          workspaceId,
          ownerId,
          gatekeeperId,
        );
        return inWorkspace((client) => getActionRequest(client, workspaceId, requestId));
      }
      /** Reattached: the gate is sent none of what was approved before. */
      async function drainedWithoutCalling(gatekeeperId: string, requestId: string) {
        await asOwner('reattach_gatekeeper', { gatekeeperId });
        expect(await drained(gatekeeperId, requestId)).toMatchObject({
          status: 'failed',
          failureKind: 'refused',
        });
        expect(gate.calls).toEqual([]);
      }
      async function grantAndAllow(gatekeeperId: string) {
        await asOwner('connect_gatekeeper', { gatekeeperId, principalId: memberId });
        await allow(gatekeeperId);
      }
      async function allowedGate() {
        const made = await selfGate();
        await grantAndAllow(made.gatekeeperId);
        return made;
      }

      it('behind one awaiting a decision, which the detach rejects: refused', async () => {
        const { gatekeeperId } = await allowedGate();
        const front = await inWorkspace((client) => requestOn(client, gatekeeperId, RISKY));
        const behind = await inWorkspace((client) => requestOn(client, gatekeeperId));
        await detach(gatekeeperId);
        expect(await statusOf(front.id)).toBe('rejected');
        await drainedWithoutCalling(gatekeeperId, behind.id);

        // One made since, on authority given anew, is sent — whatever became of another gate.
        await grantAndAllow(gatekeeperId);
        const since = await inWorkspace((client) => requestOn(client, gatekeeperId));
        await detach((await selfGate()).gatekeeperId);
        await drained(gatekeeperId, since.id);
        expect(gate.calls).toEqual([expect.stringMatching(/^apply /)]);
      });

      it('made after the detach’s transaction began, before it had the gate’s lock: refused', async () => {
        const { gatekeeperId } = await allowedGate();
        const request = await inWorkspace(async (client) => {
          // A request's time is read to the millisecond: apart enough to tell the two starts.
          await client.query('select pg_sleep(0.01)');
          const made = await inWorkspace((other) => requestOn(other, gatekeeperId));
          await openGateDetachment(client, workspaceId, gatekeeperId, ownerId);
          return made;
        });
        await drainedWithoutCalling(gatekeeperId, request.id);
      });
    });

    it('a reattach whose transaction began before the detach it waited for closes it, after it', async () => {
      const { gatekeeperId } = await selfGate();
      const closed = await inWorkspace(async (client) => {
        const { detachedAt } = await detach(gatekeeperId);
        const reattachedAt = await closeGateDetachment(client, workspaceId, gatekeeperId, ownerId);
        return { detachedAt: new Date(detachedAt), reattachedAt };
      });
      expect(closed.reattachedAt?.getTime()).toBeGreaterThanOrEqual(closed.detachedAt.getTime());
    });

    it('a gate with no origin record, which no call reads as detached, is not detached', async () => {
      const { gatekeeperId } = await selfGate();
      await seed([
        ['delete from workspace_self_connections where gatekeeper_object_id = $1', [gatekeeperId]],
      ]);
      await expect(detach(gatekeeperId)).rejects.toThrow(/no origin record/);
    });

    it('a service Principal that owns the workspace cannot reject, by detaching, what only a person may decide (R-17)', async () => {
      const { gatekeeperId, name } = await selfGate();
      const botId = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        (client) =>
          client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'service', 'owner', 'bot')`,
            [workspaceId, botId],
          ),
        { skipRoleSwitch: true },
      );
      const human = humanCaller(workspaceId, botId, 'owner');
      const bot: ResolvedCaller =
        human.channel === 'human'
          ? { ...human, principal: { ...human.principal, kind: 'service' } }
          : human;
      await inWorkspace((client) => requestOn(client, gatekeeperId, RISKY));
      const { previewDigest } = await as<GatekeeperDetachPreviewWire>(
        bot,
        'preview_gatekeeper_detach',
        { gatekeeperId },
      );
      expect(
        await refusal(
          as(bot, 'detach_gatekeeper', { gatekeeperId, confirmName: name, previewDigest }),
        ),
      ).toMatchObject({ status: 403 });
      // Rolled back whole: still attached.
      expect((await getGate(gatekeeperId)).detachment).toBeUndefined();
    });

    it('reattaching a gate the workspace connected itself: what connecting it anew would check, and no authority back', async () => {
      const { gatekeeperId, endpoint } = await selfGate();
      expect(await refusal(asOwner('reattach_gatekeeper', { gatekeeperId }))).toEqual({
        status: 409,
        code: 'gatekeeper_not_detached',
        details: { gatekeeperId },
      });
      await asOwner('connect_gatekeeper', { gatekeeperId, principalId: memberId });
      await allow(gatekeeperId);
      await detach(gatekeeperId);
      const reattach = () => asOwner('reattach_gatekeeper', { gatekeeperId });

      await asAdmin('suspend_self_connection', { workspaceId, gatekeeperId, reason: 'review' });
      expect(await refusal(reattach())).toMatchObject({ code: 'self_connection_suspended' });
      await asAdmin('resume_self_connection', { workspaceId, gatekeeperId });

      const mode = (
        await rowsOf<{ mode: string }>("select mode from connectors where name = 'http'")
      )[0]?.mode;
      await pool.query("update connectors set mode = 'disabled' where name = 'http'");
      expect(await refusal(reattach())).toMatchObject({ code: 'connector_not_self_serve' });
      await pool.query("update connectors set mode = $1 where name = 'http'", [mode]);

      guard = async (url) => {
        expect(url).toBe(endpoint);
        throw new OutboundTargetRefusedError(url, 'platform-subnet', '');
      };
      expect(await refusal(reattach())).toMatchObject({ code: 'connection_target_refused' });
      guard = async () => {};
      expect((await getGate(gatekeeperId)).detachment).toBeDefined();

      // An entry agent's Handle was issued without this gate: its next Turn gets one that has it.
      const entry = await handleOf(memberId, 'entry', 'member');
      expect(await reattach()).toEqual({ gatekeeperId, reattachedAt: expect.any(String) });
      expect(await revokedOf([entry])).toEqual([true]);
      const shown = await getGate(gatekeeperId);
      expect(shown.detachment).toBeUndefined();
      expect(shown.health).toBeDefined();
      await asAgent(
        'observe_operation',
        { gatekeeperId, operation: READ.name, params: {} },
        gatekeeperId,
      );
      expect(
        await rowsOf(
          "select 1 from capability_grants where resource_id = $1 and status = 'active'",
          gatekeeperId,
        ),
      ).toEqual([]);
      const asked = await inWorkspace((client) => requestOn(client, gatekeeperId));
      expect(asked.status).toBe('pending_approval');
      // Detached and reattached again: one row each time, the first one untouched.
      await detach(gatekeeperId);
      expect(
        await rowsOf(
          `select reattached_by is not null as closed from workspace_gate_detachments
            where gatekeeper_object_id = $1 order by detached_at`,
          gatekeeperId,
        ),
      ).toEqual([{ closed: true }, { closed: false }]);
    });

    it('a platform gate instance: detached for this workspace only, not enabled again over it, and reattached while the platform offers it', async () => {
      const gateId = await platformInstance();
      const gatekeeperId = await enable(gateId);
      const elsewhere = await newWorkspace(pool, 'gate-detachment-elsewhere', ['owner']);
      const elsewhereOwner = humanCaller(
        elsewhere.workspaceId,
        elsewhere.principals.get('owner') as string,
        'owner',
      );
      const { manifestDigest } = await as<PreviewGateInstanceEnableResultWire>(
        elsewhereOwner,
        'preview_gate_instance_enable',
        { gateId },
      );
      await as(elsewhereOwner, 'enable_gate_instance', { gateId, manifestDigest });
      await detach(gatekeeperId);

      const available = async (caller: ResolvedCaller) =>
        (
          await as<{ items: AvailableGateInstanceWire[] }>(
            caller,
            'list_available_gate_instances',
            {},
          )
        ).items.find((item) => item.gateId === gateId);
      expect(await available(humanCaller(workspaceId, ownerId, 'owner'))).toMatchObject({
        gatekeeperId,
        detached: true,
      });
      expect(await available(elsewhereOwner)).not.toHaveProperty('detached');

      const refused = DETACHED(gatekeeperId);
      expect(await refusal(asOwner('preview_gate_instance_enable', { gateId }))).toEqual(refused);
      expect(await refusal(asOwner('enable_gate_instance', { gateId, manifestDigest }))).toEqual(
        refused,
      );
      expect(await refusal(asMember('request_gate_instance_enable', { gateId }))).toEqual(refused);
      expect(
        await refusal(asOwner('refresh_operation_governance', { gatekeeperId, manifestDigest })),
      ).toEqual(refused);

      // A pack or a proposed Worker that needs the system: the workspace's own gate to reattach, not
      // an instance to enable, which is refused above.
      const standing = () =>
        inWorkspace(async (client) => {
          const [found] = await readPackRequirements(client, workspaceId, [`${gateId}-system`]);
          return found;
        });
      const ofGate = { id: gatekeeperId, name: expect.any(String) };
      const needs = { gatekeepers: [], offered: [], detached: [] };
      expect(await standing()).toMatchObject({ ...needs, state: 'can_enable', detached: [ofGate] });

      const setStatus = (status: string) =>
        pool.query('update gate_instances set status = $2 where gate_id = $1', [gateId, status]);
      await setStatus('disabled');
      expect(await standing()).toMatchObject({ ...needs, state: 'needs_platform' });
      expect(await refusal(asOwner('reattach_gatekeeper', { gatekeeperId }))).toMatchObject({
        code: 'gate_not_enabled',
      });
      await setStatus('enabled');
      await pool.query("update connectors set mode = 'disabled' where name = $1", [
        `${gateId}-system`,
      ]);
      expect(await standing()).toMatchObject({ ...needs, state: 'needs_platform' });
      await pool.query("update connectors set mode = 'platform_preset' where name = $1", [
        `${gateId}-system`,
      ]);
      await asOwner('reattach_gatekeeper', { gatekeeperId });
      expect(await available(humanCaller(workspaceId, ownerId, 'owner'))).not.toHaveProperty(
        'detached',
      );
      expect(await standing()).toMatchObject({
        ...needs,
        state: 'connected',
        gatekeepers: [ofGate],
      });
    });

    it('list_packs: a pack that needs the system names the detached gate, the one to reattach', async () => {
      const gatekeeperId = await enable(await platformInstance(undefined, 'docker'));
      const needed = async () =>
        (await asOwner<{ items: PackWire[] }>('list_packs', {})).items.find(
          (pack) => pack.name === 'ops-base',
        )?.requirements;
      const ofGate = { id: gatekeeperId, name: expect.any(String) };
      const connected = [{ connector: 'docker', state: 'connected', gatekeepers: [ofGate] }];
      expect(await needed()).toMatchObject(connected);
      expect((await needed())?.[0]).not.toHaveProperty('detached');
      await detach(gatekeeperId);
      expect(await needed()).toMatchObject([
        {
          connector: 'docker',
          state: 'can_enable',
          gatekeepers: [],
          offered: [],
          detached: [ofGate],
        },
      ]);
    });

    it('a detached gate the workspace connected itself, now at a platform instance’s address: enabling the instance links it and reattaches it', async () => {
      const { gatekeeperId, endpoint } = await selfGate();
      await detach(gatekeeperId);
      const gateId = await platformInstance(endpoint);
      expect(await refusal(asOwner('reattach_gatekeeper', { gatekeeperId }))).toMatchObject({
        code: 'endpoint_is_platform_gate',
      });
      expect(await enable(gateId)).toBe(gatekeeperId);
      expect((await getGate(gatekeeperId)).detachment).toBeUndefined();
      expect(
        await rowsOf(
          'select reattached_by from workspace_gate_detachments where gatekeeper_object_id = $1',
          gatekeeperId,
        ),
      ).toEqual([{ reattached_by: ownerId }]);
      const [audit] = await rowsOf<{ payload: { reattached?: object } }>(
        "select payload from audit_records where action = 'gatekeeper.self_connection_linked' and resource_id = $1",
        gatekeeperId,
      );
      expect(audit?.payload.reattached).toMatchObject({ detachedBy: ownerId });
    });

    it('the database: one open detachment per gate, closed once, never erased, rewritten or read from another workspace', async () => {
      const { gatekeeperId } = await selfGate();
      await detach(gatekeeperId);
      const run = (sql: string, ...params: unknown[]) =>
        inWorkspace(async (client) => (await client.query(sql, params)).rowCount);
      const insert = `insert into workspace_gate_detachments
        (workspace_id, gatekeeper_object_id, detached_by, reattached_by, reattached_at)
        values ($1, $2, $3, $4, case when $4::uuid is null then null else now() end)`;
      await expect(run(insert, workspaceId, gatekeeperId, ownerId, null)).rejects.toMatchObject({
        constraint: 'workspace_gate_detachments_open',
      });
      await expect(run(insert, workspaceId, gatekeeperId, ownerId, ownerId)).rejects.toThrow(
        /row-level security/,
      );
      await expect(run('delete from workspace_gate_detachments')).rejects.toThrow(
        /permission denied/,
      );
      await expect(
        run('update workspace_gate_detachments set detached_at = now()'),
      ).rejects.toThrow(/permission denied/);
      await asOwner('reattach_gatekeeper', { gatekeeperId });
      // A closed one is out of an update's reach.
      expect(
        await run(
          `update workspace_gate_detachments set reattached_at = now() + interval '1 day'
            where gatekeeper_object_id = $1`,
          gatekeeperId,
        ),
      ).toBe(0);
      const elsewhere = await newWorkspace(pool, 'gate-detachment-other', ['owner']);
      expect(
        await withWorkspace(
          pool,
          {
            workspaceId: elsewhere.workspaceId,
            principalId: elsewhere.principals.get('owner') as string,
          },
          async (client) =>
            (await client.query('select 1 from workspace_gate_detachments')).rowCount,
        ),
      ).toBe(0);
    });
  },
);
