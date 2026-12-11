import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Operation } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import type {
  GatekeeperCallInput,
  GatekeeperClient,
} from '../../adapters/gatekeeper-client/index.js';
import { ApprovalDrainer } from '../../governance/approval/index.js';
import {
  importManifest,
  normalizeGateEndpoint,
  publishOperation,
  registerGatekeeper,
} from '../../governance/gatekeepers/index.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import { createAdminWithTransaction, createGatekeeperActionExecutor } from './action-executor.js';
import { dispatchCapability } from './dispatch.js';
import { setRequestActionDeps, simulateForApprovalCard } from './request-action-handler.js';
import type { ResolvedCaller } from './resolve-caller.js';
import { fixtureApiKeyHash } from './traversal-fixture.js';

/**
 * application/gateway/request-action-simulate.integration.test: the approval card's simulation
 * (DB-gated, real Postgres). A `pending_approval` request its caller does not wait on gets the
 * gate's `simulate` on its result. Legacy 1074 (site 7, docs/kernel-transactions.md §3): the gate
 * is asked after the request commits, not while the request's transaction holds the gate's
 * self_connection share lock (a suspension or an address change waits on that lock) — and, being
 * asked later, it is asked only where the executor would still send the request (a gate that
 * moved or was suspended since is not asked). The gate here is a stand-in that records what each
 * call could see from another connection; nothing leaves the process.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const RESTART_OP: Operation = {
  name: 'host.restart',
  binding: { kind: 'http', method: 'POST', path: '/restart' },
  params_schema: {},
  mode: 'execute',
  blast_radius: 'medium',
  reversibility: false,
  auto_approvable: false,
  await_decision: false,
  reads: [],
  writes: [],
};

interface SimulateCall {
  readonly endpoint: string;
  readonly host: unknown;
  /** The request's row was visible from another connection when the gate was asked. */
  readonly requestCommitted: boolean;
  /** A suspension or an address change could have taken the self connection's lock then. */
  readonly selfConnectionLockFree: boolean;
}

const unused = async (): Promise<never> => {
  throw new Error('these tests only simulate');
};

describe.runIf(DATABASE_URL !== undefined)(
  'request_action: the approval card simulation (legacy 1074 site 7, integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let ownerId: string;
    let connector: string;
    const calls: SimulateCall[] = [];
    let answer: (input: GatekeeperCallInput) => Promise<{ description: string; detail?: unknown }>;
    const paramsOf = (input: GatekeeperCallInput) =>
      (input.params ?? {}) as Record<string, unknown>;

    async function admin<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
      return withWorkspace(pool, { workspaceId, principalId: ownerId }, fn, {
        skipRoleSwitch: true,
      });
    }

    /** What another connection sees while the gate is being asked. */
    async function seenFromAnotherConnection(gatekeeperId: string, host: unknown) {
      const requestCommitted = await admin(async (client) => {
        const result = await client.query<{ n: number }>(
          `select count(*)::int as n from action_requests
            where workspace_id = $1 and gatekeeper_id = $2 and params ->> 'host' = $3`,
          [workspaceId, gatekeeperId, String(host)],
        );
        return (result.rows[0]?.n ?? 0) > 0;
      });
      // The exclusive form a suspension or an address change takes (lockSelfConnectionState
      // 'change'), tried rather than waited for; released when this transaction ends.
      const selfConnectionLockFree = await admin(async (client) => {
        const result = await client.query<{ free: boolean }>(
          'select pg_try_advisory_xact_lock(hashtext($1::text)) as free',
          [`self_connection:${workspaceId}:${gatekeeperId}`],
        );
        return result.rows[0]?.free === true;
      });
      return { requestCommitted, selfConnectionLockFree };
    }

    const gatekeeperIdByEndpoint = new Map<string, string>();
    const recordingGate: GatekeeperClient = {
      describeOperations: unused,
      observe: unused,
      simulate: async (target, input) => {
        const gatekeeperId = gatekeeperIdByEndpoint.get(target.endpoint) ?? '';
        calls.push({
          endpoint: target.endpoint,
          host: paramsOf(input).host,
          ...(await seenFromAnotherConnection(gatekeeperId, paramsOf(input).host)),
        });
        return answer(input);
      },
      apply: unused,
      lookupApply: unused,
      revert: unused,
      health: unused,
      storeConnectedAccount: unused,
      deleteConnectedAccount: unused,
    };

    function ownerCaller(): ResolvedCaller {
      return {
        channel: 'human',
        apiKeyHash: fixtureApiKeyHash(ownerId),
        principal: { workspaceId, id: ownerId, kind: 'human', role: 'owner', displayName: null },
        session: {
          workspaceId,
          id: randomUUID(),
          principalId: ownerId,
          kind: 'web',
          onBehalfOf: ownerId,
          status: 'active',
          createdAt: new Date(),
          expiresAt: null,
        },
      };
    }

    /** A gate the workspace connected itself, with `RESTART_OP` published. */
    async function connectGate(): Promise<{ gatekeeperId: string; endpoint: string }> {
      const endpoint = `http://simulate-${randomUUID().slice(0, 8)}.invalid:8080`;
      const gatekeeperId = await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          const activity = await startActivity(client, workspaceId, {
            kind: 'test.connection',
            principalId: ownerId,
          });
          const { gatekeeperId: id } = await registerGatekeeper(client, workspaceId, {
            name: `simulate-gate-${randomUUID().slice(0, 8)}`,
            transportKind: 'http',
            target: 'simulate-system',
            endpoint,
            activityId: activity.id,
            registeredBy: { id: ownerId, kind: 'human' },
          });
          await importManifest(client, workspaceId, {
            gatekeeperId: id,
            operations: [RESTART_OP],
            proposedBy: { id: ownerId, kind: 'human' },
            activityId: activity.id,
          });
          await publishOperation(client, workspaceId, { gatekeeperId: id, name: RESTART_OP.name });
          return id;
        },
      );
      await admin((client) =>
        client.query(
          `insert into workspace_self_connections
             (workspace_id, gatekeeper_object_id, connector, target, endpoint, endpoint_key,
              connected_by)
           values ($1, $2, $3, 'simulate-system', $4, $5, $6)`,
          [
            workspaceId,
            gatekeeperId,
            connector,
            endpoint,
            normalizeGateEndpoint(endpoint),
            ownerId,
          ],
        ),
      );
      gatekeeperIdByEndpoint.set(endpoint, gatekeeperId);
      return { gatekeeperId, endpoint };
    }

    function restart(gatekeeperId: string, params: Record<string, unknown>) {
      return dispatchCapability({ pool }, ownerCaller(), 'request_action', {
        gatekeeperId,
        operation: RESTART_OP.name,
        params,
      }) as Promise<{ id: string; status: string; simulate?: unknown }>;
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      const adminWithTransaction = createAdminWithTransaction(pool);
      setRequestActionDeps({
        gatekeeperClient: recordingGate,
        drainer: new ApprovalDrainer({
          executor: createGatekeeperActionExecutor({
            gatekeeperClient: recordingGate,
            withTransaction: adminWithTransaction,
          }),
          withTransaction: adminWithTransaction,
        }),
      });

      workspaceId = randomUUID();
      ownerId = randomUUID();
      connector = `simulate-${randomUUID().slice(0, 8)}`;
      await admin(async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          'simulate-workspace',
        ]);
        await client.query(
          `insert into principals (workspace_id, id, kind, role, display_name, api_key_hash)
           values ($1, $2, 'human', 'owner', 'simulate owner', $3)`,
          [workspaceId, ownerId, fixtureApiKeyHash(ownerId)],
        );
        await client.query(
          "insert into connectors (name, kind, mode) values ($1, 'http', 'self_serve')",
          [connector],
        );
      });
    });

    beforeEach(() => {
      calls.length = 0;
      answer = async (input) => ({ description: `would restart ${String(paramsOf(input).host)}` });
    });

    afterAll(async () => {
      await pool.end();
    });

    it('asks the gate after the request commits, with no lock of its transaction held, and puts the answer on the result', async () => {
      const { gatekeeperId, endpoint } = await connectGate();

      const result = await restart(gatekeeperId, { host: 'web-1' });

      expect(result).toMatchObject({
        status: 'pending_approval',
        simulate: { description: 'would restart web-1' },
      });
      expect(calls).toEqual([
        { endpoint, host: 'web-1', requestCommitted: true, selfConnectionLockFree: true },
      ]);
    });

    it("hides a secret param's value in the gate's answer and in a failure's reason (legacy 185)", async () => {
      const { gatekeeperId } = await connectGate();

      answer = async (input) => ({
        description: 'would restart',
        detail: {
          command: `restart ${String(paramsOf(input).host)} --password ${String(paramsOf(input).password)}`,
        },
      });
      const answered = await restart(gatekeeperId, {
        host: 'web-2',
        password: 'sim-literal-one-0123',
      });
      expect(JSON.stringify(answered.simulate)).toContain('restart web-2 --password');
      expect(JSON.stringify(answered.simulate)).not.toContain('sim-literal-one-0123');

      answer = async (input) => {
        throw new Error(`gate refused: bad password ${String(paramsOf(input).password)}`);
      };
      const failed = await restart(gatekeeperId, {
        host: 'web-3',
        password: 'sim-literal-two-4567',
      });
      expect(failed).toMatchObject({ status: 'pending_approval', simulate: { unavailable: true } });
      expect(JSON.stringify(failed.simulate)).toContain('gate refused: bad password');
      expect(JSON.stringify(failed.simulate)).not.toContain('sim-literal-two-4567');
    });

    it('does not ask a gate that moved since the request was made (legacy 701): the request stands, the card says why', async () => {
      const { gatekeeperId, endpoint } = await connectGate();
      const first = await restart(gatekeeperId, { host: 'web-4' });
      expect(first).toMatchObject({ status: 'pending_approval' });
      expect(calls.map((call) => call.endpoint)).toEqual([endpoint]);

      // An approved address change moves the self connection and the Gatekeeper together.
      const moved = `http://simulate-moved-${randomUUID().slice(0, 8)}.invalid:8080`;
      gatekeeperIdByEndpoint.set(moved, gatekeeperId);
      await admin(async (client) => {
        await client.query(
          `update workspace_self_connections set endpoint = $3, endpoint_key = $4
            where workspace_id = $1 and gatekeeper_object_id = $2`,
          [workspaceId, gatekeeperId, moved, normalizeGateEndpoint(moved)],
        );
        await client.query(
          `update objects set properties = jsonb_set(properties, '{endpoint}', to_jsonb($3::text))
            where workspace_id = $1 and id = $2`,
          [workspaceId, gatekeeperId, moved],
        );
      });

      // The same call again lands on the same pending request (its default idempotency key).
      const again = await restart(gatekeeperId, { host: 'web-4' });
      expect(again).toMatchObject({
        id: first.id,
        status: 'pending_approval',
        simulate: { unavailable: true },
      });
      expect(JSON.stringify(again.simulate)).toContain('gate_address_changed');
      expect(calls.map((call) => call.endpoint)).toEqual([endpoint]);
    });

    it('does not ask a gate the platform suspended since, nor one that is no longer registered', async () => {
      const { gatekeeperId } = await connectGate();
      const made = await restart(gatekeeperId, { host: 'web-5' });
      expect(made).toMatchObject({ status: 'pending_approval' });
      expect(calls).toHaveLength(1);
      const row = await admin(async (client) => {
        const result = await client.query<{
          operation_digest: string | null;
          gate_endpoint_key: string | null;
        }>(
          'select operation_digest, gate_endpoint_key from action_requests where workspace_id = $1 and id = $2',
          [workspaceId, made.id],
        );
        return result.rows[0];
      });
      const actionRequest = {
        operationDigest: row?.operation_digest ?? null,
        gateEndpointKey: row?.gate_endpoint_key ?? null,
      };
      const request = {
        gatekeeperId,
        operationName: RESTART_OP.name,
        operationParams: { host: 'web-5' },
        onBehalfOf: ownerId,
      };

      await admin((client) =>
        client.query(
          `update workspace_self_connections set suspended_at = now(), suspended_by_user_id = gen_random_uuid()
            where workspace_id = $1 and gatekeeper_object_id = $2`,
          [workspaceId, gatekeeperId],
        ),
      );
      const suspended = await simulateForApprovalCard(pool, workspaceId, request, actionRequest);
      expect(suspended).toMatchObject({ unavailable: true });
      expect(JSON.stringify(suspended)).toContain('operation_disabled');

      const gone = await simulateForApprovalCard(
        pool,
        workspaceId,
        { ...request, gatekeeperId: randomUUID() },
        actionRequest,
      );
      expect(gone).toMatchObject({ unavailable: true });
      expect(JSON.stringify(gone)).toContain('not registered');

      expect(calls).toHaveLength(1);
    });
  },
);
