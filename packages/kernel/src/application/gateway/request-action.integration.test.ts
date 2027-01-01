import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GatekeeperBase,
  InMemoryIdempotencyStore,
  TransportTimeoutError,
  createGatekeeperServer,
  operationDefinitionDigest,
} from '@nexttime/gatekeeper-base';
import type { Transport, TransportInvokeResult } from '@nexttime/gatekeeper-base';
import type { Operation, Role } from '@nexttime/shared';
import type { FastifyInstance } from 'fastify';
import { Client, type Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import {
  type GateTarget,
  type GatekeeperClient,
  GatekeeperTimeoutError,
  HttpGatekeeperClient,
  deriveConnectionSecret,
} from '../../adapters/gatekeeper-client/index.js';
import { createOutboundTargetGuard } from '../../adapters/outbound-target/index.js';
import { setAgentPolicy, setAgentProfile } from '../../governance/agent-profile/index.js';
import {
  ActionInDoubtError,
  ApprovalDrainer,
  NO_OPERATION_DEFINITION,
  approveActionRequest,
  getActionRequest,
  listStepActionOutcomes,
  reconcileActionRequest,
  rejectActionRequest,
  stepIdempotencyKey,
} from '../../governance/approval/index.js';
import { revokeHandle } from '../../governance/capability/handles.js';
import {
  HandleRevoked,
  entryScope,
  grantCapability,
  revokeCapabilityGrant,
} from '../../governance/capability/index.js';
import {
  deprecateOperation,
  importManifest,
  proposeOperation,
  publishOperation,
  registerGatekeeper,
} from '../../governance/gatekeepers/index.js';
import { ObserveParamsCarryCredentialsError } from '../../governance/redaction/index.js';
import { queryAudit } from '../../substrate/audit/index.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import { SqlGraphStore } from '../../substrate/graph/index.js';
import { GoalStepClosedError, terminateWorkerRunRow } from '../task/index.js';
import {
  createAdminWithTransaction,
  createGatekeeperActionExecutor,
  reapStaleExecutingActionRequests,
} from './action-executor.js';
import { dispatchCapability } from './dispatch.js';
import {
  ActionRequestDeniedError,
  UnknownOperationError,
  setRequestActionDeps,
} from './request-action-handler.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * The port a "connection refused" case calls: nothing can listen on port 0 (`listen(0)` means "any
 * free port"), so on Linux a connect to it is always refused. A port taken from a listener that was
 * then closed could be handed to the next `listen(0)` — here or in a test file running beside this
 * one — and the call would reach that server instead (legacy 437).
 */
const REFUSED_PORT = 0;

/**
 * Integration tests (real Postgres + a real fake Gatekeeper HTTP server; auto-skip without
 * DATABASE_URL) for `request_action` end-to-end, including the S2.4 two-phase fix (coordinator
 * review, PR #42 — see request-action-handler.ts's own module doc comment for the full
 * phase-1/phase-2 decision table). Three scenarios specifically exercise what the single-phase
 * version got wrong:
 *
 *   1. `await_decision:true`, approved from a genuinely separate connection ~150ms after the
 *      call starts → must actually observe the approval and execute (a single-phase handler
 *      polling its own still-open transaction could never see it — this would just time out).
 *   2. `auto_approved` → the gate is only ever called once the ActionRequest row is visible from
 *      a second pool connection (proven from *inside* the fake gate's own transport, not
 *      inferred) — the single-phase version called `apply` while the row (and its audit/outbox
 *      rows) were still uncommitted.
 *   3. The async drain consumer and phase 2's own execution attempt racing on the same row still
 *      apply exactly once.
 *
 * The fake Gatekeeper is a *real* `@nexttime/gatekeeper-base` `GatekeeperBase` + Fastify server on
 * a real local port — this exercises the actual HTTP wire (adapters/gatekeeper-client ⇄
 * gatekeeper-base/server.ts), not an in-process fake of the client port.
 *
 * R-01 / maintainer decision D-01: the fake gate is registered the way a self-connected gate is
 * (`registerGatekeeper` with a connection-secret salt, no catalog instance at its address), so it is
 * configured with — and every kernel call presents — its own derived connection secret, never
 * GATE_TEST_TOKEN itself. Its loopback address is allowed past the owner-supplied-URL predicate
 * (R-27) explicitly; the predicate's own cases are unit tests.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');
// review lane 5, P1-1: every /gate/* route now requires Authorization: Bearer <token> — this
// test's own fake gate server and every HttpGatekeeperClient it talks to share this fixed value.
const GATE_TEST_TOKEN = 'gate-integration-test-token-0123456789abcdef';
const GATE_CONNECTION_SALT = 'e'.repeat(32);
const ALLOW_LOOPBACK = createOutboundTargetGuard({
  policy: { platformSubnets: [], allowHosts: ['127.0.0.1'] },
});

function testGatekeeperClient(): HttpGatekeeperClient {
  return new HttpGatekeeperClient({ token: GATE_TEST_TOKEN, outboundTargetGuard: ALLOW_LOOPBACK });
}

function humanCaller(
  workspaceId: string,
  principalId: string,
  role: Role = 'owner',
): ResolvedCaller {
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Records every `invoke()` call, and — for `execute`-mode operations — proves the ActionRequest
 * row is visible (`status = 'executing'`) from a *second*, independently-acquired connection at
 * the moment the gate is actually invoked. This is exactly the property the pre-fix single-phase
 * handler violated (it called `apply` while the row was still sitting inside the still-open
 * phase-1 transaction, invisible to every other connection).
 */
class RecordingTransport implements Transport {
  readonly kind = 'http' as const;
  readonly calls: Record<string, number> = {};
  /** The params each operation was last invoked with — what actually reached the gate. */
  readonly lastParams: Record<string, unknown> = {};
  readonly visibilityChecks: Record<string, boolean> = {};
  private readonly pool: Pool;
  private readonly workspaceId: string;

  constructor(pool: Pool, workspaceId: string) {
    this.pool = pool;
    this.workspaceId = workspaceId;
  }

  async invoke(operation: Operation, params: unknown): Promise<TransportInvokeResult> {
    this.calls[operation.name] = (this.calls[operation.name] ?? 0) + 1;
    this.lastParams[operation.name] = params;

    if (operation.mode === 'execute') {
      const client = await this.pool.connect();
      try {
        const result = await client.query<{ n: number }>(
          `select count(*)::int as n from action_requests
           where workspace_id = $1 and action_kind = $2 and status = 'executing'`,
          [this.workspaceId, operation.name],
        );
        this.visibilityChecks[operation.name] = (result.rows[0]?.n ?? 0) >= 1;
      } finally {
        client.release();
      }
    }

    if (operation.name === 'observe.stock') {
      return { data: { items: [{ sku: 'X1', qty: 7 }] } };
    }
    // `slowMs` simulates a long-running effect (STATUS leftover 105's inline-wait test).
    const slowMs = (params as { slowMs?: unknown } | undefined)?.slowMs;
    if (typeof slowMs === 'number') await sleep(slowMs);
    // `gateTimeout` simulates the gate's own exec timeout killing the call (R-51): the gate
    // records the key as outcome unknown and answers 409 `apply_outcome_unknown`.
    if ((params as { gateTimeout?: unknown } | undefined)?.gateTimeout === true) {
      throw new TransportTimeoutError('fake transport: command timed out and was killed');
    }
    return { data: { ok: true, operation: operation.name, params } };
  }
}

const OBSERVE_OP: Operation = {
  name: 'observe.stock',
  binding: { kind: 'http', method: 'GET', path: '/stock' },
  params_schema: {},
  mode: 'observe',
  blast_radius: 'low',
  reversibility: false,
  auto_approvable: true,
  await_decision: false,
  reads: [],
  writes: [],
  result_mapping: {
    jmes_path: 'items[]',
    object_type: 'test.Stock',
    identity_keys: ['sku'],
    attributes: { quantity: 'qty' },
  },
};

const AUTO_OP: Operation = {
  name: 'auto.op',
  binding: { kind: 'http', method: 'POST', path: '/auto' },
  params_schema: {},
  mode: 'execute',
  blast_radius: 'low',
  reversibility: false,
  auto_approvable: true,
  await_decision: false,
  reads: [],
  writes: [],
};

const PENDING_OP: Operation = {
  name: 'pending.op',
  binding: { kind: 'http', method: 'POST', path: '/pending' },
  params_schema: {},
  mode: 'execute',
  blast_radius: 'medium',
  reversibility: false,
  auto_approvable: false,
  await_decision: true,
  reads: [],
  writes: [],
};

const DRAFT_OP: Operation = {
  name: 'draft.op',
  binding: { kind: 'http', method: 'POST', path: '/draft' },
  params_schema: {},
  mode: 'execute',
  blast_radius: 'low',
  reversibility: false,
  auto_approvable: true,
  await_decision: false,
  reads: [],
  writes: [],
};

/** `awaitDecisionTimeoutMs` for this whole suite — short enough that the two "let it time out"
 *  tests stay fast, long enough that the ~150ms-delayed external-approve tests comfortably land
 *  within budget (phase 2 polls every 200ms — see request-action-handler.ts's
 *  `PHASE2_POLL_INTERVAL_MS`). */
const AWAIT_DECISION_TIMEOUT_MS = 800;
const APPROVE_DELAY_MS = 150;

async function waitForActionRequestByStatus(
  pool: Pool,
  workspaceId: string,
  actionKind: string,
  status: string,
): Promise<string> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const client = await pool.connect();
    let id: string | undefined;
    try {
      const result = await client.query<{ id: string }>(
        `select id from action_requests
         where workspace_id = $1 and action_kind = $2 and status = $3
         order by requested_at desc limit 1`,
        [workspaceId, actionKind, status],
      );
      id = result.rows[0]?.id;
    } finally {
      client.release();
    }
    if (id) return id;
    await sleep(20);
  }
  throw new Error(
    `timed out waiting for an action_requests row: action_kind=${actionKind} status=${status}`,
  );
}

describe.runIf(DATABASE_URL !== undefined)(
  'request_action (integration, real Postgres + fake gate)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let ownerId: string;
    let gatekeeperId: string;
    let fakeGateApp: FastifyInstance;
    let gateTarget: GateTarget;
    let transport: RecordingTransport;
    let drainer: ApprovalDrainer;
    // Item 1 fix fixtures (review job 652a4abc): a member with no grant at all, a member holding
    // an active capability='gatekeeper' grant scoped to `gatekeeperId`, and an auditor (excluded
    // outright regardless of any grant).
    let memberNoGrantId: string;
    let memberWithGrantId: string;
    let auditorId: string;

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

    async function adminInsertPrincipal(
      displayName: string,
      role: Role = 'owner',
    ): Promise<string> {
      const id = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: id },
        async (client) => {
          await client.query(
            'insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, $3, $4, $5)',
            [workspaceId, id, 'human', role, displayName],
          );
        },
        { skipRoleSwitch: true },
      );
      return id;
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      workspaceId = await adminInsertWorkspace('request-action-test-workspace');
      ownerId = await adminInsertPrincipal('owner');

      transport = new RecordingTransport(pool, workspaceId);
      const gate = new GatekeeperBase({
        manifest: [OBSERVE_OP, AUTO_OP, PENDING_OP, DRAFT_OP],
        transport,
        credentialResolver: { resolve: async () => ({}) },
        idempotencyStore: new InMemoryIdempotencyStore(),
      });
      fakeGateApp = createGatekeeperServer({
        gate,
        token: deriveConnectionSecret(GATE_TEST_TOKEN, workspaceId, GATE_CONNECTION_SALT),
      });
      await fakeGateApp.listen({ port: 0, host: '127.0.0.1' });
      const address = fakeGateApp.server.address() as AddressInfo;
      const endpoint = `http://127.0.0.1:${address.port}`;
      gateTarget = {
        endpoint,
        credential: { kind: 'connection', workspaceId, salt: GATE_CONNECTION_SALT },
      };

      await withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
        const activity = await startActivity(client, workspaceId, {
          kind: 'test.connection',
          principalId: ownerId,
        });
        const registered = await registerGatekeeper(client, workspaceId, {
          name: 'test-gate',
          transportKind: 'http',
          target: 'example-system',
          endpoint,
          connectionSecretSalt: GATE_CONNECTION_SALT,
          activityId: activity.id,
          registeredBy: { id: ownerId, kind: 'human' },
        });
        gatekeeperId = registered.gatekeeperId;

        await importManifest(client, workspaceId, {
          gatekeeperId,
          operations: [OBSERVE_OP, AUTO_OP, PENDING_OP, DRAFT_OP],
          proposedBy: { id: ownerId, kind: 'human' },
          activityId: activity.id,
        });
        await publishOperation(client, workspaceId, { gatekeeperId, name: OBSERVE_OP.name });
        await publishOperation(client, workspaceId, { gatekeeperId, name: AUTO_OP.name });
        await publishOperation(client, workspaceId, { gatekeeperId, name: PENDING_OP.name });
        // DRAFT_OP is deliberately never published.
      });

      memberNoGrantId = await adminInsertPrincipal('member-no-grant', 'member');
      memberWithGrantId = await adminInsertPrincipal('member-with-grant', 'member');
      auditorId = await adminInsertPrincipal('auditor', 'auditor');
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        grantCapability(client, workspaceId, {
          principalId: memberWithGrantId,
          resourceType: 'gatekeeper',
          resourceId: gatekeeperId,
          grantedBy: ownerId,
        }),
      );

      const gatekeeperClient = testGatekeeperClient();
      const adminWithTransaction = createAdminWithTransaction(pool);
      setRequestActionDeps({
        gatekeeperClient,
        // P2-2 fix: phase 2 now routes execution through an ApprovalDrainer rather than calling
        // an ActionExecutor directly — a *separate* instance from `drainer` below (constructed
        // the same way `createServer()`/`createBackgroundServices()` build two independent
        // instances in production), deliberately not shared, so this suite's own race test below
        // (`drainer.drainGatekeeper(...)` racing this handler's own internal drainer) exercises
        // the real cross-instance race the DB-level row lock — not either drainer's in-memory
        // single-flight set — is what actually has to make safe.
        drainer: new ApprovalDrainer({
          executor: createGatekeeperActionExecutor({
            gatekeeperClient,
            withTransaction: adminWithTransaction,
          }),
          withTransaction: adminWithTransaction,
        }),
        awaitDecisionTimeoutMs: AWAIT_DECISION_TIMEOUT_MS,
      });

      drainer = new ApprovalDrainer({
        executor: createGatekeeperActionExecutor({
          gatekeeperClient: testGatekeeperClient(),
          withTransaction: adminWithTransaction,
        }),
        withTransaction: adminWithTransaction,
      });
    });

    afterAll(async () => {
      await fakeGateApp.close();
      await pool.end();
    });

    /** #1746 review: `request_action` holds the session and the Handle a Handle caller made its
     *  call with until the request commits, and refuses one the workspace holds no live row for
     *  (`holdCallerHandle`). Writes `caller`'s session — unless its claims name one already there —
     *  and its Handle row, live, and returns the caller. */
    async function liveHandle(caller: ResolvedCaller): Promise<ResolvedCaller> {
      if (caller.channel !== 'handle') return caller;
      const { sid, jti, obo, scope, exp } = caller.claims;
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
        await client.query(
          `insert into sessions (id, workspace_id, principal_id, kind, on_behalf_of, status)
           values ($1, $2, $3, 'worker_run', $3, 'active') on conflict do nothing`,
          [sid, workspaceId, obo],
        );
        await client.query(
          `insert into capability_handles
             (workspace_id, jti, session_id, on_behalf_of, scope, expires_at)
           values ($1, $2, $3, $4, $5::jsonb, to_timestamp($6))`,
          [workspaceId, jti, sid, obo, JSON.stringify(scope), exp],
        );
      });
      return caller;
    }

    /** A row left `executing` an hour ago (the reaper tests' staleness window is 30 min). */
    async function seedStaleExecutingRow(params: Record<string, unknown>): Promise<string> {
      return withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
        const result = await client.query<{ id: string }>(
          `insert into action_requests (
             workspace_id, status, gatekeeper_id, action_kind, blast_radius, policy_decision,
             await_decision, on_behalf_of, actor_runtime, executing_at, params
           ) values ($1, 'executing', $2, $3, 'low', 'allow', false, $4, 'pi',
             now() - interval '1 hour', $5::jsonb)
           returning id`,
          [workspaceId, gatekeeperId, AUTO_OP.name, ownerId, JSON.stringify(params)],
        );
        return result.rows[0]?.id as string;
      });
    }

    async function readReplayState(
      actionRequestId: string,
    ): Promise<{ status: string; replayAttempts: number } | undefined> {
      return withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
        const result = await client.query<{ status: string; replay_attempts: number }>(
          'select status, replay_attempts from action_requests where workspace_id = $1 and id = $2',
          [workspaceId, actionRequestId],
        );
        const found = result.rows[0];
        return found ? { status: found.status, replayAttempts: found.replay_attempts } : undefined;
      });
    }

    it('observe path calls the gate and writes an observed Fact', async () => {
      const caller = humanCaller(workspaceId, ownerId);
      const result = (await dispatchCapability({ pool }, caller, 'request_action', {
        gatekeeperId,
        operation: 'observe.stock',
        params: {},
      })) as { status: string; data: unknown; observedFactCount: number };

      expect(result.status).toBe('ok');
      expect(result.observedFactCount).toBe(1);

      const graphStore = new SqlGraphStore();
      const facts = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        graphStore.neighbors(client, workspaceId, {
          objectId: gatekeeperId,
          direction: 'out',
          linkType: 'observed',
        }),
      );
      expect(facts.length).toBeGreaterThanOrEqual(1);
      expect(facts[0]?.epistemicStatus).toBe('observed');
    });

    // Legacy 175 (governance/redaction/credential-review.ts `reviewObserveParams`): both ways into
    // an observation review its params first, on every channel. A literal credential (a JWT, a
    // vendor key, a Bearer token, …) is refused before anything happens; any other suspected value
    // — under a secret-named field, or query text that only mentions one — passes, reaches the
    // gate as sent, and the audit row records how many and where, its audit copy redacted.
    describe('observe params credential review (legacy 175)', () => {
      /** Synthetic — `.gitleaks.toml` allows fixtures spelled out from the alphabet. */
      const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';
      /** A Handle-shaped compact JWT; `.gitleaks.toml` allows its signature segment. */
      const JWT_KEY =
        'eyJhbGciOiJFZERTQSJ9.eyJ3cyI6IndzMSIsIm9ibyI6InAxIn0.c2lnbmF0dXJlLWJ5dGVzLWhlcmU';

      function handleCaller(): ResolvedCaller {
        const now = Math.floor(Date.now() / 1000);
        return {
          channel: 'handle',
          claims: {
            ws: workspaceId,
            sid: randomUUID(),
            obo: ownerId,
            scope: {
              capabilities: ['request_action', 'observe_operation'],
              resources: { gatekeeper: [gatekeeperId] },
            },
            jti: randomUUID(),
            iat: now,
            exp: now + 600,
          },
        };
      }

      const ways = [
        ['observe_operation', 'human'],
        ['request_action', 'human'],
        ['observe_operation', 'handle'],
        ['request_action', 'handle'],
      ] as const;

      function callerFor(channel: 'human' | 'handle'): ResolvedCaller {
        return channel === 'human' ? humanCaller(workspaceId, ownerId) : handleCaller();
      }

      async function auditRows(action: string) {
        return withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          queryAudit(client, workspaceId, {
            actorPrincipalId: ownerId,
            action,
            resourceType: 'gatekeeper',
            resourceId: gatekeeperId,
            limit: 1000,
          }),
        );
      }

      async function activityCount(): Promise<number> {
        return withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
          const result = await client.query<{ n: number }>(
            `select count(*)::int as n from activities
             where workspace_id = $1 and kind = 'gatekeeper_observe'`,
            [workspaceId],
          );
          return result.rows[0]?.n ?? 0;
        });
      }

      /** The audit rows `capability` left since `before` (the ids an earlier read returned). */
      async function newAuditRows(capability: string, before: ReadonlySet<string>) {
        return (await auditRows(capability)).filter((row) => !before.has(row.id));
      }

      async function auditIds(capability: string): Promise<ReadonlySet<string>> {
        return new Set((await auditRows(capability)).map((row) => row.id));
      }

      it.each(ways)(
        '%s (%s channel) refuses a literal credential: nothing reaches the gate, and the refusal is audited without the params (legacy 220)',
        async (capability, channel) => {
          const callsBefore = transport.calls['observe.stock'] ?? 0;
          const auditBefore = await auditIds(capability);
          const activitiesBefore = await activityCount();
          const marker = `north-${randomUUID()}`;

          const thrown = await dispatchCapability({ pool }, callerFor(channel), capability, {
            gatekeeperId,
            operation: 'observe.stock',
            params: { warehouse: marker, filter: `Authorization: Bearer ${FAKE}` },
          }).catch((err: unknown) => err);

          expect(thrown).toBeInstanceOf(ObserveParamsCarryCredentialsError);
          expect((thrown as ObserveParamsCarryCredentialsError).details).toEqual({
            suspectedSecretValues: 1,
            suspectedSecretPaths: ['filter'],
          });
          expect((thrown as Error).message).not.toContain(FAKE);
          expect(transport.calls['observe.stock'] ?? 0).toBe(callsBefore);
          expect(await activityCount()).toBe(activitiesBefore);

          // Legacy 220 (coordinator: the row never holds the params or a piece of a credential —
          // the code, the field names and the Operation only): one refused row, in its own
          // transaction, whose `params` copy names the gate and the Operation and nothing else.
          const added = await newAuditRows(capability, auditBefore);
          expect(added).toHaveLength(1);
          const row = added[0];
          expect(row?.actorPrincipalId).toBe(ownerId);
          expect(row?.payload).toMatchObject({
            channel,
            onBehalfOf: ownerId,
            outcome: 'refused',
            refusal: {
              code: 'credentials_in_observe_params',
              status: 400,
              operation: 'observe.stock',
              suspectedSecretValues: 1,
              suspectedSecretPaths: ['filter'],
            },
          });
          expect((row?.payload as { params?: unknown }).params).toEqual({
            gatekeeperId,
            operation: 'observe.stock',
          });
          const stored = JSON.stringify(row);
          for (const piece of [FAKE, FAKE.slice(0, 8), 'Bearer', 'Authorization', marker]) {
            expect(stored).not.toContain(piece);
          }
        },
      );

      it.each(ways)(
        '%s (%s channel) refuses a key that is itself a credential, and audits where it was without the key (legacy 220)',
        async (capability, channel) => {
          const auditBefore = await auditIds(capability);
          const marker = `plain-${randomUUID()}`;
          const [header, , signature] = JWT_KEY.split('.') as [string, string, string];

          await expect(
            dispatchCapability({ pool }, callerFor(channel), capability, {
              gatekeeperId,
              operation: 'observe.stock',
              params: { nested: { [JWT_KEY]: marker } },
            }),
          ).rejects.toBeInstanceOf(ObserveParamsCarryCredentialsError);

          const added = await newAuditRows(capability, auditBefore);
          expect(added).toHaveLength(1);
          expect(added[0]?.payload).toMatchObject({
            channel,
            params: { gatekeeperId, operation: 'observe.stock' },
            refusal: {
              code: 'credentials_in_observe_params',
              suspectedSecretValues: 1,
              // Where it was, the key that is the credential scrubbed (`segment`).
              suspectedSecretPaths: ['nested.[redacted]'],
            },
          });
          const stored = JSON.stringify(added[0]);
          for (const piece of [JWT_KEY, header, signature, marker]) {
            expect(stored).not.toContain(piece);
          }
        },
      );

      it.each(ways)(
        '%s (%s channel) audits a refused credential whose path is cut at an emoji (review #501 on #1452)',
        async (capability, channel) => {
          // A field name past 64 characters is cut; one with half an emoji at the cut was text
          // jsonb refuses, and the refused call's row was lost.
          const atTheCut = `${'x'.repeat(63)}😀`;
          const auditBefore = await auditIds(capability);

          await expect(
            dispatchCapability({ pool }, callerFor(channel), capability, {
              gatekeeperId,
              operation: 'observe.stock',
              params: { [`${atTheCut}tail`]: `Bearer ${FAKE}` },
            }),
          ).rejects.toBeInstanceOf(ObserveParamsCarryCredentialsError);

          const added = await newAuditRows(capability, auditBefore);
          expect(added).toHaveLength(1);
          expect(added[0]?.payload).toMatchObject({
            channel,
            refusal: {
              code: 'credentials_in_observe_params',
              suspectedSecretValues: 1,
              suspectedSecretPaths: [`${'x'.repeat(63)}…`],
            },
          });
          expect(JSON.stringify(added[0])).not.toContain(FAKE);
        },
      );

      it('records a passed call whose secret-named field is cut at an emoji (review #501 on #1452)', async () => {
        // The same cut in the row of a call that passed the review: it failed the whole call.
        const atTheCut = `${'x'.repeat(63)}😀`;
        const cursor = `cursor-${randomUUID()}`;
        const result = (await dispatchCapability(
          { pool },
          callerFor('human'),
          'observe_operation',
          { gatekeeperId, operation: 'observe.stock', params: { [`${atTheCut}Token`]: cursor } },
        )) as { status: string };
        expect(result.status).toBe('ok');

        const rows = await auditRows('observe_operation');
        const row = rows.find((r) => JSON.stringify(r.payload).includes(`${'x'.repeat(63)}…`));
        expect(row?.payload).toMatchObject({
          credentialReview: {
            suspectedSecretValues: 1,
            suspectedSecretPaths: [`${'x'.repeat(63)}…`],
          },
        });
        expect(JSON.stringify(rows)).not.toContain(cursor);
      });

      async function actionRequestCount(): Promise<number> {
        return withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
          const result = await client.query<{ n: number }>(
            'select count(*)::int as n from action_requests where workspace_id = $1',
            [workspaceId],
          );
          return result.rows[0]?.n ?? 0;
        });
      }

      it.each(ways)(
        '%s (%s channel) refuses half of a surrogate pair in a param, value or key, before anything is written (legacy 837)',
        async (capability, channel) => {
          // Before, an observe call sent the half on to the gate, while its audit row — made
          // storable — recorded U+FFFD there: the row did not hold what ran. Now it is refused as
          // U+0000 is: 400 `unstorable_text`, where and which character, nothing sent.
          const half = '\u{1F600}'[0] as string;
          const cases = [
            [{ warehouse: `north ${half}` }, ['params', 'warehouse'], 'value'],
            [{ [`ware${half}house`]: 'north' }, ['params', 'ware\\u{D83D}house'], 'key'],
          ] as const;
          for (const [params, path, where] of cases) {
            const callsBefore = transport.calls['observe.stock'] ?? 0;
            const auditBefore = await auditIds(capability);
            const activitiesBefore = await activityCount();
            const requestsBefore = await actionRequestCount();

            await expect(
              dispatchCapability({ pool }, callerFor(channel), capability, {
                gatekeeperId,
                operation: 'observe.stock',
                params,
              }),
            ).rejects.toMatchObject({
              name: 'UnstorableTextError',
              code: 'unstorable_text',
              details: { path, in: where, character: 'lone_surrogate' },
            });

            expect(transport.calls['observe.stock'] ?? 0).toBe(callsBefore);
            expect(await activityCount()).toBe(activitiesBefore);
            expect(await actionRequestCount()).toBe(requestsBefore);
            expect(await newAuditRows(capability, auditBefore)).toEqual([]);
          }
        },
      );

      it('refuses an execute request with half of a surrogate pair before its ActionRequest is written (legacy 837)', async () => {
        // jsonb refuses half a pair: the ActionRequest's `params` write failed (22P02), and the
        // call with it — a bare 500, and no audit row for the request.
        const half = '\u{1F600}'[0] as string;
        const auditBefore = await auditIds('request_action');
        const requestsBefore = await actionRequestCount();

        await expect(
          dispatchCapability({ pool }, callerFor('human'), 'request_action', {
            gatekeeperId,
            operation: PENDING_OP.name,
            params: { note: `restart after ${half}` },
          }),
        ).rejects.toMatchObject({
          name: 'UnstorableTextError',
          details: { path: ['params', 'note'], in: 'value', character: 'lone_surrogate' },
          message: expect.stringContaining('holds an unpaired surrogate'),
        });

        expect(await actionRequestCount()).toBe(requestsBefore);
        expect(await newAuditRows('request_action', auditBefore)).toEqual([]);
      });

      it.each(ways)(
        '%s (%s channel) passes a value under a secret-named field to the gate as sent, and the audit row records it redacted',
        async (capability, channel) => {
          const cursor = `cursor-${randomUUID()}`;
          const result = (await dispatchCapability({ pool }, callerFor(channel), capability, {
            gatekeeperId,
            operation: 'observe.stock',
            params: { pageToken: cursor, pageSize: 50 },
          })) as { status: string };
          expect(result.status).toBe('ok');
          expect(transport.lastParams['observe.stock']).toEqual({
            pageToken: cursor,
            pageSize: 50,
          });

          const rows = await auditRows(capability);
          const row = rows.find(
            (r) =>
              (r.payload as { params?: { params?: { pageSize?: unknown } } }).params?.params
                ?.pageSize === 50 && JSON.stringify(r.payload).includes('credentialReview'),
          );
          expect(row).toBeDefined();
          expect(JSON.stringify(rows)).not.toContain(cursor);
          expect(row?.payload).toMatchObject({
            channel,
            credentialReview: { suspectedSecretValues: 1, suspectedSecretPaths: ['pageToken'] },
            params: {
              gatekeeperId,
              operation: 'observe.stock',
              params: { pageToken: '[redacted]', pageSize: 50 },
            },
            redactedValues: 1,
          });
        },
      );

      it.each(ways)(
        '%s (%s channel) passes query text that only mentions a credential, and the audit row records it redacted',
        async (capability, channel) => {
          const marker = `north-${randomUUID()}`;
          const filter = '{app="api"} |= "Authorization: failed"';
          const result = (await dispatchCapability({ pool }, callerFor(channel), capability, {
            gatekeeperId,
            operation: 'observe.stock',
            params: { warehouse: marker, filter },
          })) as { status: string };
          expect(result.status).toBe('ok');
          expect(transport.lastParams['observe.stock']).toEqual({ warehouse: marker, filter });

          const row = (await auditRows(capability)).find((r) =>
            JSON.stringify(r.payload).includes(marker),
          );
          expect(row?.payload).toMatchObject({
            channel,
            credentialReview: { suspectedSecretValues: 1, suspectedSecretPaths: ['filter'] },
            params: {
              params: { warehouse: marker, filter: '{app="api"} |= "Authorization: [redacted]' },
            },
            redactedValues: 1,
          });
        },
      );

      it('ordinary params record no credentialReview', async () => {
        const marker = `north-${randomUUID()}`;
        await dispatchCapability({ pool }, humanCaller(workspaceId, ownerId), 'observe_operation', {
          gatekeeperId,
          operation: 'observe.stock',
          params: { warehouse: marker, limit: 20 },
        });
        const row = (await auditRows('observe_operation')).find((r) =>
          JSON.stringify(r.payload).includes(marker),
        );
        expect(row?.payload).not.toHaveProperty('credentialReview');
        expect(row?.payload).not.toHaveProperty('redactedValues');
      });
    });

    // Authority-tightening fix (review job 652a4abc lane3 P1-5 / lane2 P1, item 1): a non-owner
    // human caller of request_action must hold an active capability='gatekeeper' Grant for the
    // target gate; auditor is excluded outright. Leftover 97 (maintainer 2026-09-27 "也放开吧"):
    // observe_operation on the human channel needs no Grant any more — only the auditor rule stays.
    describe('human-channel gate on request_action/observe_operation (item 1, leftover 97)', () => {
      /** Capability-dispatch audit rows `actor` has for `action` on this Gatekeeper. */
      async function humanGateAuditCount(actor: string, action: string): Promise<number> {
        const rows = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          queryAudit(client, workspaceId, {
            actorPrincipalId: actor,
            action,
            resourceType: 'gatekeeper',
            resourceId: gatekeeperId,
            limit: 1000,
          }),
        );
        return rows.length;
      }

      it('leftover 97: request_action reading an observe-class Operation needs no grant on the human channel either, audited once', async () => {
        const caller = humanCaller(workspaceId, memberNoGrantId, 'member');
        const before = await humanGateAuditCount(memberNoGrantId, 'request_action');
        await expect(
          dispatchCapability({ pool }, caller, 'request_action', {
            gatekeeperId,
            operation: 'observe.stock',
            params: {},
          }),
        ).resolves.toMatchObject({ status: 'ok' });
        expect(await humanGateAuditCount(memberNoGrantId, 'request_action')).toBe(before + 1);
      });

      it('request_action for an unpublished (unclassified, I17) Operation still needs the grant on the human channel', async () => {
        const caller = humanCaller(workspaceId, memberNoGrantId, 'member');
        await expect(
          dispatchCapability({ pool }, caller, 'request_action', {
            gatekeeperId,
            operation: DRAFT_OP.name,
            params: {},
          }),
        ).rejects.toThrow(/holds no active|forbidden/i);
      });

      it('leftover 97: a member with no grant observes through observe_operation on the human channel, audited once per call', async () => {
        const caller = humanCaller(workspaceId, memberNoGrantId, 'member');
        const before = await humanGateAuditCount(memberNoGrantId, 'observe_operation');
        const result = (await dispatchCapability({ pool }, caller, 'observe_operation', {
          gatekeeperId,
          operation: 'observe.stock',
          params: {},
        })) as { status: string; observedFactCount: number };
        expect(result.status).toBe('ok');
        expect(await humanGateAuditCount(memberNoGrantId, 'observe_operation')).toBe(before + 1);
      });

      it('leftover 97: the predicate still applies on the human channel — an execute-class or unpublished Operation is refused by observe_operation', async () => {
        const caller = humanCaller(workspaceId, memberNoGrantId, 'member');
        await expect(
          dispatchCapability({ pool }, caller, 'observe_operation', {
            gatekeeperId,
            operation: PENDING_OP.name,
            params: {},
          }),
        ).rejects.toThrow(/execute-class/);
        await expect(
          dispatchCapability({ pool }, caller, 'observe_operation', {
            gatekeeperId,
            operation: DRAFT_OP.name,
            params: {},
          }),
        ).rejects.toThrow(/not found|Operation/);
      });

      // AgentProfile / AgentPolicy configure the member's *agent* (S3.13), not the person's own
      // console reads — the human channel runs `observeRefusal` with no exclusions.
      it('leftover 97: a member’s own My Agent exclusion and the AgentPolicy gate cap do not restrict their own console reads', async () => {
        const excludingMemberId = await adminInsertPrincipal('member-human-excluding', 'member');
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          setAgentProfile(client, workspaceId, excludingMemberId, ownerId, {
            excludedGatekeepers: [gatekeeperId],
          }),
        );
        const caller = humanCaller(workspaceId, excludingMemberId, 'member');
        await expect(
          dispatchCapability({ pool }, caller, 'observe_operation', {
            gatekeeperId,
            operation: 'observe.stock',
            params: {},
          }),
        ).resolves.toMatchObject({ status: 'ok' });

        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          setAgentPolicy(client, workspaceId, ownerId, { allowedGatekeepers: [randomUUID()] }),
        );
        try {
          await expect(
            dispatchCapability({ pool }, caller, 'observe_operation', {
              gatekeeperId,
              operation: 'observe.stock',
              params: {},
            }),
          ).resolves.toMatchObject({ status: 'ok' });
        } finally {
          await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            setAgentPolicy(client, workspaceId, ownerId, { allowedGatekeepers: [] }),
          );
        }
      });

      it('an execute-class request_action on the human channel without a Grant is still refused, and creates no ActionRequest', async () => {
        const caller = humanCaller(workspaceId, memberNoGrantId, 'member');
        const countPending = () =>
          withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
            const rows = await client.query<{ n: number }>(
              'select count(*)::int as n from action_requests where workspace_id = $1 and action_kind = $2',
              [workspaceId, PENDING_OP.name],
            );
            return rows.rows[0]?.n ?? 0;
          });
        const before = await countPending();
        await expect(
          dispatchCapability({ pool }, caller, 'request_action', {
            gatekeeperId,
            operation: PENDING_OP.name,
            params: { qty: 1 },
          }),
        ).rejects.toThrow(/holds no active|forbidden/i);
        expect(await countPending()).toBe(before);
      });

      it('403s an auditor even though they hold no grant to begin with — on request_action and on observe_operation', async () => {
        const caller = humanCaller(workspaceId, auditorId, 'auditor');
        await expect(
          dispatchCapability({ pool }, caller, 'request_action', {
            gatekeeperId,
            operation: 'observe.stock',
            params: {},
          }),
        ).rejects.toThrow(/auditor/i);
        await expect(
          dispatchCapability({ pool }, caller, 'observe_operation', {
            gatekeeperId,
            operation: 'observe.stock',
            params: {},
          }),
        ).rejects.toThrow(/auditor/i);
      });

      it('allows a member holding an active gatekeeper grant for this gate', async () => {
        const caller = humanCaller(workspaceId, memberWithGrantId, 'member');
        const result = (await dispatchCapability({ pool }, caller, 'observe_operation', {
          gatekeeperId,
          operation: 'observe.stock',
          params: {},
        })) as { status: string };
        expect(result.status).toBe('ok');
      });

      it('a grant for a different gatekeeper does not authorize this one', async () => {
        // A person's own Grant is asked for before any Gatekeeper lookup (`raiseGovernedRequest`)
        // for anything but a published observe-class Operation (leftover 97), so an
        // arbitrary id that names no real Gatekeeper is enough to prove the grant is scoped,
        // without registering a second real gate.
        const otherGate = randomUUID();
        const caller = humanCaller(workspaceId, memberWithGrantId, 'member');
        await expect(
          dispatchCapability({ pool }, caller, 'request_action', {
            gatekeeperId: otherGate,
            operation: 'observe.stock',
            params: {},
          }),
        ).rejects.toThrow(/holds no active|forbidden/i);
      });
    });

    // Item 2 fix (review job 652a4abc: "resource_scope never populated (NULL) → scoped grants
    // never match"): every governed request now snapshots its own Gatekeeper as resource_scope.
    it('item 2: a governed request persists resource_scope = gatekeeperId', async () => {
      const caller = humanCaller(workspaceId, ownerId);
      const result = (await dispatchCapability({ pool }, caller, 'request_action', {
        gatekeeperId,
        operation: PENDING_OP.name,
        params: { qty: 424242 },
      })) as { status: string; id: string };
      expect(result.status).toBe('pending_approval');

      const resourceScope = await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          const row = await client.query<{ resource_scope: string | null }>(
            'select resource_scope from action_requests where workspace_id = $1 and id = $2',
            [workspaceId, result.id],
          );
          return row.rows[0]?.resource_scope;
        },
      );
      expect(resourceScope).toBe(gatekeeperId);

      // Root-cause fix (CI failure, run 34215183787): every other test in this file shares one
      // Gatekeeper/drainer queue across the whole describe block ("遇 pending 停" — the drainer
      // stops at the first still-`pending_approval` row for a Gatekeeper, ascending
      // `requested_at`) — leaving this row pending forever (nothing else in this test ever
      // approves/rejects it) permanently blocked every later `auto_approved`/`approved` row on
      // this same Gatekeeper from ever reaching `executed`. Reject it so the queue is clear for
      // the tests that run after this one, the same way a real caller would eventually resolve
      // any pending_approval row.
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        rejectActionRequest(client, workspaceId, {
          actionRequestId: result.id,
          approverPrincipalId: ownerId,
          approverRole: 'owner',
        }),
      );
    });

    // S2.12 fix: `observe_operation` — the capability an entry agent's projected `<gate>.<op>`
    // tools call. Exercised through dispatchCapability with a *Handle* caller carrying exactly
    // `entryScope(...)`, so authorize.ts's Handle-scope check runs for real (the class of gap that
    // let `explain` 403 unnoticed in S2.6: extension tests never enforce Handle scope).
    describe('observe_operation via an entry-scoped Handle caller', () => {
      function entryHandleCaller(
        gatekeepers: readonly string[] = [gatekeeperId],
        obo: string = ownerId,
      ): ResolvedCaller {
        const now = Math.floor(Date.now() / 1000);
        return {
          channel: 'handle',
          claims: {
            ws: workspaceId,
            sid: randomUUID(),
            obo,
            scope: entryScope(
              gatekeepers.length > 0 ? { resources: { gatekeeper: [...gatekeepers] } } : {},
            ),
            jti: randomUUID(),
            iat: now,
            exp: now + 600,
          },
        };
      }

      /** A Worker-shaped Handle: holds `request_action` (and the worker-infrastructure
       *  `list_allowed_operations`) with a gate scope that does NOT name this test's Gatekeeper. */
      function workerHandleCaller(obo: string): ResolvedCaller {
        const now = Math.floor(Date.now() / 1000);
        return {
          channel: 'handle',
          claims: {
            ws: workspaceId,
            sid: randomUUID(),
            obo,
            scope: {
              capabilities: ['request_action', 'list_allowed_operations'],
              resources: { gatekeeper: [randomUUID()] },
            },
            jti: randomUUID(),
            iat: now,
            exp: now + 600,
          },
        };
      }

      /** A Handle whose gate scope names this test's Gatekeeper (the owner's, so the gate is
       *  executable for it), holding `list_allowed_operations` plus `extra` — a Worker of a
       *  WorkerDefinition that declares the gate, with or without `request_action`. */
      function gateScopedCaller(extra: readonly string[]): ResolvedCaller {
        const now = Math.floor(Date.now() / 1000);
        return {
          channel: 'handle',
          claims: {
            ws: workspaceId,
            sid: randomUUID(),
            obo: ownerId,
            scope: {
              capabilities: ['list_allowed_operations', ...extra],
              resources: { gatekeeper: [gatekeeperId] },
            },
            jti: randomUUID(),
            iat: now,
            exp: now + 600,
          },
        };
      }

      /** How many capability-dispatch audit rows `actor` has for `action` on this Gatekeeper. */
      async function gateAuditCount(actor: string, action: string): Promise<number> {
        const rows = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          queryAudit(client, workspaceId, {
            actorPrincipalId: actor,
            action,
            resourceType: 'gatekeeper',
            resourceId: gatekeeperId,
            limit: 1000,
          }),
        );
        return rows.length;
      }

      async function listedOperationNames(caller: ResolvedCaller): Promise<string[]> {
        const result = (await dispatchCapability(
          { pool },
          caller,
          'list_allowed_operations',
          {},
        )) as { items: { gatekeeperId: string; name: string }[] };
        return result.items
          .filter((item) => item.gatekeeperId === gatekeeperId)
          .map((item) => item.name)
          .sort();
      }

      // Design doc §11 "门上的观察" — decision D4 revoked 2026-09-27 ("只读调用不需要授权"): a Handle
      // observes a gate its member was never granted, whether its `resources.gatekeeper` names
      // another gate or is absent. Still audited exactly as before — one `observe_operation` row per
      // call, actor = the Handle's member.
      it('observes through a Gatekeeper outside the Handle scope — no Grant needed — and audits it', async () => {
        for (const caller of [
          entryHandleCaller([randomUUID()], memberNoGrantId),
          entryHandleCaller([], memberNoGrantId),
        ]) {
          const before = await gateAuditCount(memberNoGrantId, 'observe_operation');
          const result = (await dispatchCapability({ pool }, caller, 'observe_operation', {
            gatekeeperId,
            operation: 'observe.stock',
            params: {},
          })) as { status: string; observedFactCount: number };
          expect(result.status).toBe('ok');
          expect(await gateAuditCount(memberNoGrantId, 'observe_operation')).toBe(before + 1);
        }
      });

      // Same rule on request_action's observe branch: a Worker-shaped Handle whose gate scope names
      // a different Gatekeeper observes through this one (audited as `request_action`) — the
      // observe path never reaches governance/policy's coverage check and no longer needs it.
      it('request_action on an observe-class Operation runs for a Handle whose scope does not cover the gate, and is audited', async () => {
        const before = await gateAuditCount(memberNoGrantId, 'request_action');
        const result = (await dispatchCapability(
          { pool },
          workerHandleCaller(memberNoGrantId),
          'request_action',
          { gatekeeperId, operation: 'observe.stock', params: {} },
        )) as { status: string };
        expect(result.status).toBe('ok');
        expect(await gateAuditCount(memberNoGrantId, 'request_action')).toBe(before + 1);
      });

      // Tool projection agrees with enforcement: the ungranted member's entry Handle is offered the
      // gate's observe tool (the call above succeeds for it) and none of its execute-class ones; a
      // Handle whose gate scope carries the Grant and that holds `request_action` still gets the
      // execute ones (unchanged).
      it('list_allowed_operations projects the ungranted gate’s observe Operations, never its execute ones', async () => {
        expect(await listedOperationNames(entryHandleCaller([], memberNoGrantId))).toEqual([
          'observe.stock',
        ]);
        expect(await listedOperationNames(workerHandleCaller(memberNoGrantId))).toEqual([
          'observe.stock',
        ]);
        expect(await listedOperationNames(gateScopedCaller(['request_action']))).toEqual(
          [AUTO_OP.name, OBSERVE_OP.name, PENDING_OP.name].sort(),
        );
      });

      // Staging real-model run 2026-11-06: a Worker whose WorkerDefinition named the gate but not
      // `request_action` carried the gate in `resources.gatekeeper` and no `request_action`, was
      // listed `tickets.create`, and its call was a 403. Execute-class Operations are reached only
      // through `request_action`, so a Handle without it — that Worker, or an entry Handle carrying
      // the Grant — is listed the observe ones alone, and the call it would have made is refused.
      it('list_allowed_operations lists no execute Operation to a Handle without request_action, even for a gate in its scope', async () => {
        expect(await listedOperationNames(gateScopedCaller([]))).toEqual([OBSERVE_OP.name]);
        expect(await listedOperationNames(entryHandleCaller([gatekeeperId]))).toEqual([
          OBSERVE_OP.name,
        ]);
        await expect(
          dispatchCapability({ pool }, gateScopedCaller([]), 'request_action', {
            gatekeeperId,
            operation: AUTO_OP.name,
            params: { qty: 1 },
          }),
        ).rejects.toThrow(/not in the calling handle's scope/);
      });

      // The two conditions that still refuse an observation: the member's own AgentProfile
      // exclusion and the workspace AgentPolicy gate cap — enforced per call, and the projection
      // drops the tool for exactly the same member.
      it('refuses (and does not project) a gate the member excluded on My Agent, on both observe paths', async () => {
        const excludedMemberId = await adminInsertPrincipal('member-excluded-gate', 'member');
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          setAgentProfile(client, workspaceId, excludedMemberId, ownerId, {
            excludedGatekeepers: [gatekeeperId],
          }),
        );
        await expect(
          dispatchCapability(
            { pool },
            entryHandleCaller([gatekeeperId], excludedMemberId),
            'observe_operation',
            { gatekeeperId, operation: 'observe.stock', params: {} },
          ),
        ).rejects.toThrow(/excluded_by_profile/);
        await expect(
          dispatchCapability({ pool }, workerHandleCaller(excludedMemberId), 'request_action', {
            gatekeeperId,
            operation: 'observe.stock',
            params: {},
          }),
        ).rejects.toThrow(/excluded_by_profile/);
        expect(await listedOperationNames(entryHandleCaller([], excludedMemberId))).toEqual([]);
      });

      it('refuses (and does not project) a gate the workspace AgentPolicy cap leaves out', async () => {
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          setAgentPolicy(client, workspaceId, ownerId, { allowedGatekeepers: [randomUUID()] }),
        );
        try {
          await expect(
            dispatchCapability(
              { pool },
              entryHandleCaller([], memberNoGrantId),
              'observe_operation',
              { gatekeeperId, operation: 'observe.stock', params: {} },
            ),
          ).rejects.toThrow(/excluded_by_policy/);
          expect(await listedOperationNames(entryHandleCaller([], memberNoGrantId))).toEqual([]);
        } finally {
          await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            setAgentPolicy(client, workspaceId, ownerId, { allowedGatekeepers: [] }),
          );
        }
      });

      it('runs a published observe-class Operation and returns its data', async () => {
        const result = (await dispatchCapability(
          { pool },
          entryHandleCaller(),
          'observe_operation',
          {
            gatekeeperId,
            operation: 'observe.stock',
            params: {},
          },
        )) as { status: string; data: unknown; observedFactCount: number };
        expect(result.status).toBe('ok');
        expect(result.observedFactCount).toBe(1);
      });

      it('refuses an execute-class Operation (403-shaped ForbiddenError), never creating an ActionRequest', async () => {
        await expect(
          dispatchCapability({ pool }, entryHandleCaller(), 'observe_operation', {
            gatekeeperId,
            operation: 'auto.op',
            params: {},
          }),
        ).rejects.toThrow(/execute-class/);
      });

      it('treats an unpublished Operation as not found (I17), not as a governed request', async () => {
        await expect(
          dispatchCapability({ pool }, entryHandleCaller(), 'observe_operation', {
            gatekeeperId,
            operation: 'draft.op',
            params: {},
          }),
        ).rejects.toThrow(/not found|Operation/);
      });

      it('an entry Handle still cannot call request_action at all (ceiling invariant)', async () => {
        await expect(
          dispatchCapability({ pool }, entryHandleCaller(), 'request_action', {
            gatekeeperId,
            operation: 'observe.stock',
            params: {},
          }),
        ).rejects.toThrow(/not in|scope|forbidden/i);
      });

      // R-37 / D-20: a Worker's Handle keeps the gates it was minted with; execution re-checks them
      // against what its member may act on now — refused at call time (a recorded `denied`
      // ActionRequest, the gate never called) and dropped from the Worker's execute tool list.
      it('R-37: a Worker Handle minted with the gate loses execute on it once My Agent excludes it, the AgentPolicy caps it out, or the Grant is revoked', async () => {
        const memberId = await adminInsertPrincipal('member-r37-worker', 'member');
        const grant = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          grantCapability(client, workspaceId, {
            principalId: memberId,
            resourceType: 'gatekeeper',
            resourceId: gatekeeperId,
            grantedBy: ownerId,
          }),
        );
        function workerFor(obo: string): ResolvedCaller {
          const now = Math.floor(Date.now() / 1000);
          return {
            channel: 'handle',
            claims: {
              ws: workspaceId,
              sid: randomUUID(),
              obo,
              scope: {
                capabilities: ['request_action', 'list_allowed_operations'],
                resources: { gatekeeper: [gatekeeperId] },
              },
              jti: randomUUID(),
              iat: now,
              exp: now + 600,
            },
          };
        }
        let qty = 100;
        const execute = (obo: string) => {
          qty += 1;
          return liveHandle(workerFor(obo)).then(
            (caller) =>
              dispatchCapability({ pool }, caller, 'request_action', {
                gatekeeperId,
                operation: AUTO_OP.name,
                params: { qty },
              }) as Promise<{ status: string }>,
          );
        };
        const deniedCount = () =>
          withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
            const result = await client.query<{ n: string }>(
              `select count(*) as n from action_requests
               where workspace_id = $1 and on_behalf_of = $2 and action_kind = $3 and status = 'denied'`,
              [workspaceId, memberId, AUTO_OP.name],
            );
            return Number(result.rows[0]?.n ?? 0);
          });
        const expectRefused = async (obo: string) => {
          const calls = transport.calls[AUTO_OP.name] ?? 0;
          await expect(execute(obo)).rejects.toBeInstanceOf(ActionRequestDeniedError);
          expect(transport.calls[AUTO_OP.name] ?? 0).toBe(calls);
        };

        // Baseline: granted, nothing excluded — executes, and the tools are offered.
        await expect(execute(memberId)).resolves.toMatchObject({ status: 'executed' });
        expect(await listedOperationNames(workerFor(memberId))).toEqual(
          [AUTO_OP.name, OBSERVE_OP.name, PENDING_OP.name].sort(),
        );

        // 1. The member unticks the gate on My Agent.
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          setAgentProfile(client, workspaceId, memberId, ownerId, {
            excludedGatekeepers: [gatekeeperId],
          }),
        );
        const deniedBefore = await deniedCount();
        await expectRefused(memberId);
        expect(await deniedCount()).toBe(deniedBefore + 1); // the denial leaves its trace
        expect(await listedOperationNames(workerFor(memberId))).toEqual([]);
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          setAgentProfile(client, workspaceId, memberId, ownerId, { excludedGatekeepers: [] }),
        );

        // 2. The owner caps the gate out — for every member's Worker, the owner's own included.
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          setAgentPolicy(client, workspaceId, ownerId, { allowedGatekeepers: [randomUUID()] }),
        );
        try {
          await expectRefused(memberId);
          await expect(execute(ownerId)).rejects.toBeInstanceOf(ActionRequestDeniedError);
          expect(await listedOperationNames(workerFor(memberId))).toEqual([]);
        } finally {
          await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            setAgentPolicy(client, workspaceId, ownerId, { allowedGatekeepers: [] }),
          );
        }
        await expect(execute(memberId)).resolves.toMatchObject({ status: 'executed' });

        // 3. The member's Grant is revoked: observation stays (no Grant needed), execution goes.
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          revokeCapabilityGrant(client, workspaceId, grant.id),
        );
        await expectRefused(memberId);
        expect(await listedOperationNames(workerFor(memberId))).toEqual([OBSERVE_OP.name]);

        // The owner holds every scope: a Worker the owner started directly keeps the gate.
        await expect(execute(ownerId)).resolves.toMatchObject({ status: 'executed' });
      });
    });

    it('auto-approve executes exactly once, and the gate is only called once the row is visible from another connection', async () => {
      const caller = humanCaller(workspaceId, ownerId);
      const before = transport.calls[AUTO_OP.name] ?? 0;

      const result = (await dispatchCapability({ pool }, caller, 'request_action', {
        gatekeeperId,
        operation: AUTO_OP.name,
        params: { qty: 1 },
      })) as { status: string; id: string; data?: unknown };

      expect(result.status).toBe('executed');
      expect(transport.calls[AUTO_OP.name]).toBe(before + 1);
      expect(transport.visibilityChecks[AUTO_OP.name]).toBe(true);
    });

    // S3.13 regression guard (found in CI, not reproducible on a machine with no local
    // Postgres): an earlier version of this feature fed the *resolved* `effective.autoApproveLow`
    // into the policy engine's narrowing check while `AgentPolicy.allowMemberAutoApproveLow`'s
    // compiled-in default was `false` — so *every* workspace with no `agent_policies` row (every
    // other test in this file included) got low-blast-radius auto-approval silently disabled. R-21
    // / D-16 now does feed the resolved value (the owner's policy is an enforced narrowing) and
    // flipped that default to `true` in the same change. These tests pin all of it: a principal
    // with no AgentProfile row and no policy row keeps auto-approval; a principal whose own
    // AgentProfile says `false`, or any principal in a workspace whose AgentPolicy says `false`,
    // sees `request_action` require approval on an otherwise-auto-approved, low-blast-radius
    // Operation.
    it('S3.13: a principal whose own AgentProfile explicitly sets autoApproveLow:false has an otherwise-auto-approved low-blast-radius request narrowed to require_approval', async () => {
      const narrowedMemberId = await adminInsertPrincipal('member-narrowed-auto-approve', 'member');
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        grantCapability(client, workspaceId, {
          principalId: narrowedMemberId,
          resourceType: 'gatekeeper',
          resourceId: gatekeeperId,
          grantedBy: ownerId,
        }),
      );
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        setAgentProfile(client, workspaceId, narrowedMemberId, ownerId, { autoApproveLow: false }),
      );

      const caller = humanCaller(workspaceId, narrowedMemberId, 'member');
      const before = transport.calls[AUTO_OP.name] ?? 0;

      const result = (await dispatchCapability({ pool }, caller, 'request_action', {
        gatekeeperId,
        operation: AUTO_OP.name,
        params: { qty: 2 },
      })) as { status: string; id: string };

      expect(result.status).toBe('pending_approval'); // narrowed — would otherwise auto-approve
      expect(transport.calls[AUTO_OP.name]).toBe(before); // the gate was never called

      // Clean up: same convention as the "does not jump ahead" test above — the ApprovalDrainer
      // will not let a *later* ActionRequest execute while an *earlier* one on the same Gatekeeper
      // is still `pending_approval`; leaving this row unresolved would silently block every later
      // test's own AUTO_OP call on this same `gatekeeperId` from ever reaching `executed`.
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        rejectActionRequest(client, workspaceId, {
          actionRequestId: result.id,
          approverPrincipalId: ownerId,
          approverRole: 'owner',
        }),
      );
      await drainer.drainGatekeeper(workspaceId, ownerId, gatekeeperId);
    });

    it('S3.13: a principal with no AgentProfile row at all still auto-approves (the compiled-in AgentPolicy default never narrows on its own)', async () => {
      const untouchedMemberId = await adminInsertPrincipal('member-no-agent-profile', 'member');
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        grantCapability(client, workspaceId, {
          principalId: untouchedMemberId,
          resourceType: 'gatekeeper',
          resourceId: gatekeeperId,
          grantedBy: ownerId,
        }),
      );
      // No setAgentProfile call — this principal has never touched S3.13 at all.

      const caller = humanCaller(workspaceId, untouchedMemberId, 'member');
      const before = transport.calls[AUTO_OP.name] ?? 0;

      const result = (await dispatchCapability({ pool }, caller, 'request_action', {
        gatekeeperId,
        operation: AUTO_OP.name,
        params: { qty: 3 },
      })) as { status: string; id: string };

      expect(result.status).toBe('executed');
      expect(transport.calls[AUTO_OP.name]).toBe(before + 1);
    });

    it('R-21 / D-16: the AgentPolicy allowMemberAutoApproveLow:false narrows every requester — no profile row, or a stored profile true, alike', async () => {
      const noProfileId = await adminInsertPrincipal('member-policy-narrowed', 'member');
      const optedInId = await adminInsertPrincipal('member-policy-narrowed-opted-in', 'member');
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
        for (const principalId of [noProfileId, optedInId]) {
          await grantCapability(client, workspaceId, {
            principalId,
            resourceType: 'gatekeeper',
            resourceId: gatekeeperId,
            grantedBy: ownerId,
          });
        }
        // Stored while the policy still allowed it.
        await setAgentProfile(client, workspaceId, optedInId, ownerId, { autoApproveLow: true });
        await setAgentPolicy(client, workspaceId, ownerId, { allowMemberAutoApproveLow: false });
      });

      const pendingIds: string[] = [];
      try {
        for (const [principalId, qty] of [
          [noProfileId, 4],
          [optedInId, 5],
        ] as const) {
          const before = transport.calls[AUTO_OP.name] ?? 0;
          const result = (await dispatchCapability(
            { pool },
            humanCaller(workspaceId, principalId, 'member'),
            'request_action',
            { gatekeeperId, operation: AUTO_OP.name, params: { qty } },
          )) as { status: string; id: string };
          pendingIds.push(result.id);
          expect(result.status).toBe('pending_approval'); // the owner's narrowing applies
          expect(transport.calls[AUTO_OP.name]).toBe(before); // the gate was never called
        }
      } finally {
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
          await setAgentPolicy(client, workspaceId, ownerId, { allowMemberAutoApproveLow: true });
          // Same cleanup convention as the S3.13 test above: an unresolved pending row would block
          // every later AUTO_OP on this Gatekeeper behind it (drainer ordering).
          for (const actionRequestId of pendingIds) {
            await rejectActionRequest(client, workspaceId, {
              actionRequestId,
              approverPrincipalId: ownerId,
              approverRole: 'owner',
            });
          }
        });
        await drainer.drainGatekeeper(workspaceId, ownerId, gatekeeperId);
      }
    });

    // P2-2 fix (review job 652a4abc): phase 2's inline execution now routes through the
    // ApprovalDrainer's per-Gatekeeper "遇 pending 停" ordering instead of calling the
    // ActionExecutor directly — a later auto_approved request must not execute ahead of an
    // earlier still-pending_approval row on the same Gatekeeper.
    it('an auto_approved request does not jump ahead of an earlier pending_approval row on the same Gatekeeper (drainer ordering)', async () => {
      const caller = humanCaller(workspaceId, ownerId);

      const pendingResult = (await dispatchCapability({ pool }, caller, 'request_action', {
        gatekeeperId,
        operation: PENDING_OP.name,
        params: { qty: 6001 },
      })) as { status: string; id: string };
      expect(pendingResult.status).toBe('pending_approval');

      const before = transport.calls[AUTO_OP.name] ?? 0;

      const autoResult = (await dispatchCapability({ pool }, caller, 'request_action', {
        gatekeeperId,
        operation: AUTO_OP.name,
        params: { qty: 6002 },
      })) as { status: string; id: string };

      expect(autoResult.status).toBe('auto_approved'); // not yet executed — blocked behind pendingResult
      expect(transport.calls[AUTO_OP.name]).toBe(before); // the gate was never called for it

      const row = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        getActionRequest(client, workspaceId, autoResult.id),
      );
      expect(row?.status).toBe('auto_approved');

      // Unblock the queue, then drain it: rejecting the blocking row alone would leave
      // `autoResult`'s row sitting `auto_approved` (unexecuted) forever — `auto_approved` has no
      // reject/expire edge of its own (packages/shared/src/transitions.ts) — which would then
      // block *every later* test's own auto-execution on this same shared Gatekeeper under the
      // very drainer ordering this test just proved.
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        rejectActionRequest(client, workspaceId, {
          actionRequestId: pendingResult.id,
          approverPrincipalId: ownerId,
          approverRole: 'owner',
        }),
      );
      await drainer.drainGatekeeper(workspaceId, ownerId, gatekeeperId);
    });

    // P2-1 fix (review job 652a4abc): a policy `deny` decision must leave a durable trace — the
    // row, its `action_request.request` audit entry, and the outbox event all commit even though
    // the capability call itself still throws (403-shaped `ActionRequestDeniedError`).
    it('denied leaves a trace: the row and its audit record commit even though the call still throws', async () => {
      const now = Math.floor(Date.now() / 1000);
      const uncoveredCaller: ResolvedCaller = {
        channel: 'handle',
        claims: {
          ws: workspaceId,
          sid: randomUUID(),
          obo: ownerId,
          // Holds request_action but not this Gatekeeper's resource scope — governance/policy/
          // engine.ts's own doc comment: "deny... checked first".
          scope: { capabilities: ['request_action'], resources: { gatekeeper: [randomUUID()] } },
          jti: randomUUID(),
          iat: now,
          exp: now + 600,
        },
      };

      await expect(
        dispatchCapability({ pool }, await liveHandle(uncoveredCaller), 'request_action', {
          gatekeeperId,
          operation: AUTO_OP.name,
          params: { qty: 9001 },
        }),
      ).rejects.toThrow(/denied/i);

      const row = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        client.query<{ id: string; status: string }>(
          `select id, status from action_requests
           where workspace_id = $1 and gatekeeper_id = $2 and action_kind = $3
           order by requested_at desc limit 1`,
          [workspaceId, gatekeeperId, AUTO_OP.name],
        ),
      );
      const deniedRow = row.rows[0];
      expect(deniedRow?.status).toBe('denied');

      const auditRows = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        queryAudit(client, workspaceId, {
          resourceType: 'action_request',
          resourceId: deniedRow?.id,
          limit: 5,
        }),
      );
      expect(auditRows.some((r) => r.action === 'action_request.request')).toBe(true);
    });

    // P1-1 fix (review job 652a4abc): request_action now always derives (or accepts) an
    // idempotency key, so a retry with the same intent returns the existing ActionRequest instead
    // of creating and executing a second one. Placed here (before "an unclassified operation"
    // below) deliberately — that test leaves a permanent, never-resolved pending_approval row on
    // this shared Gatekeeper, and P2-2's drainer-ordering fix means every later auto_approved
    // request on the same Gatekeeper would otherwise queue forever behind it.
    //
    // R-53 (2026-10-02 review, decision D-12): the derived default key only dedupes against a row
    // still in flight. Once the first row is terminal an identical call is a new intent — a
    // legitimate repeat (restart, check, restart) must apply again, not replay the first result.
    it('a repeat call with identical (gatekeeperId, operation, params) and no explicit idempotencyKey, after the first one executed, is a new ActionRequest that applies again', async () => {
      const caller = humanCaller(workspaceId, ownerId);
      const params = { qty: 4200 };

      const first = (await dispatchCapability({ pool }, caller, 'request_action', {
        gatekeeperId,
        operation: AUTO_OP.name,
        params,
      })) as { status: string; id: string };
      expect(first.status).toBe('executed');

      const before = transport.calls[AUTO_OP.name] ?? 0;

      const second = (await dispatchCapability({ pool }, caller, 'request_action', {
        gatekeeperId,
        operation: AUTO_OP.name,
        params,
      })) as { status: string; id: string };

      expect(second.id).not.toBe(first.id);
      expect(second.status).toBe('executed');
      expect(transport.calls[AUTO_OP.name]).toBe(before + 1); // applied again
    });

    it('an identical call made while the first one still awaits approval collapses onto the same ActionRequest', async () => {
      const caller = humanCaller(workspaceId, ownerId);
      const params = { qty: 4300 };
      const before = transport.calls[PENDING_OP.name] ?? 0;

      const first = (await dispatchCapability({ pool }, caller, 'request_action', {
        gatekeeperId,
        operation: PENDING_OP.name,
        params,
      })) as { status: string; id: string };
      expect(first.status).toBe('pending_approval');

      const second = (await dispatchCapability({ pool }, caller, 'request_action', {
        gatekeeperId,
        operation: PENDING_OP.name,
        params,
      })) as { status: string; id: string };
      expect(second.id).toBe(first.id);
      expect(second.status).toBe('pending_approval');

      // Approve and drain it, so no pending row is left to hold up later tests' requests on this
      // shared Gatekeeper — and it applies exactly once.
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        approveActionRequest(client, workspaceId, {
          actionRequestId: first.id,
          approverPrincipalId: ownerId,
          approverRole: 'owner',
        }),
      );
      await drainer.drainGatekeeper(workspaceId, ownerId, gatekeeperId);
      expect(transport.calls[PENDING_OP.name]).toBe(before + 1);
    });

    // The explicit key keeps its meaning (D-12): one ActionRequest per key, whatever its status —
    // here a replay of an already-`executed` row.
    it('an explicit idempotencyKey collapses a repeat call onto the same ActionRequest even with different params', async () => {
      const caller = humanCaller(workspaceId, ownerId);
      const idempotencyKey = randomUUID();

      const first = (await dispatchCapability({ pool }, caller, 'request_action', {
        gatekeeperId,
        operation: AUTO_OP.name,
        params: { qty: 4201 },
        idempotencyKey,
      })) as { status: string; id: string };
      expect(first.status).toBe('executed');

      const before = transport.calls[AUTO_OP.name] ?? 0;

      const second = (await dispatchCapability({ pool }, caller, 'request_action', {
        gatekeeperId,
        operation: AUTO_OP.name,
        params: { qty: 4202 }, // different params — the explicit key still wins
        idempotencyKey,
      })) as { status: string; id: string };

      expect(second.id).toBe(first.id);
      expect(transport.calls[AUTO_OP.name]).toBe(before); // the gate was not called again
    });

    it('await_decision:true resolves once a *different connection* approves it mid-wait, and executes exactly once', async () => {
      const caller = humanCaller(workspaceId, ownerId);
      const before = transport.calls[PENDING_OP.name] ?? 0;

      const resultPromise = dispatchCapability({ pool }, caller, 'request_action', {
        gatekeeperId,
        operation: PENDING_OP.name,
        params: { qty: 2 },
      }) as Promise<{ status: string; id: string; data?: unknown }>;

      // Deliberately a separate connection/transaction, not the one phase 1 used — this is exactly
      // what a human's `approve()` call looks like in production.
      await sleep(APPROVE_DELAY_MS);
      const actionRequestId = await waitForActionRequestByStatus(
        pool,
        workspaceId,
        PENDING_OP.name,
        'pending_approval',
      );
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        approveActionRequest(client, workspaceId, {
          actionRequestId,
          approverPrincipalId: ownerId,
          approverRole: 'owner',
        }),
      );

      const result = await resultPromise;
      expect(result.status).toBe('executed');
      expect(result.data).toBeDefined();
      expect(transport.calls[PENDING_OP.name]).toBe(before + 1);
      expect(transport.visibilityChecks[PENDING_OP.name]).toBe(true);

      const finalRow = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        getActionRequest(client, workspaceId, actionRequestId),
      );
      expect(finalRow?.status).toBe('executed');
    });

    it('the async drain consumer racing phase 2 on the same approved row still executes exactly once', async () => {
      const caller = humanCaller(workspaceId, ownerId);
      const before = transport.calls[PENDING_OP.name] ?? 0;

      const resultPromise = dispatchCapability({ pool }, caller, 'request_action', {
        gatekeeperId,
        operation: PENDING_OP.name,
        params: { qty: 3 },
      }) as Promise<{ status: string; id: string; data?: unknown }>;

      const actionRequestId = await waitForActionRequestByStatus(
        pool,
        workspaceId,
        PENDING_OP.name,
        'pending_approval',
      );
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        approveActionRequest(client, workspaceId, {
          actionRequestId,
          approverPrincipalId: ownerId,
          approverRole: 'owner',
        }),
      );

      // Race the drainer (what the outbox consumer / periodic tick would trigger) directly against
      // phase 2's own poll-and-execute — both may attempt `startActionRequestExecution` on the same
      // row; the row lock + conditional UPDATE must let only one of them actually call `apply`.
      const [result] = await Promise.all([
        resultPromise,
        drainer.drainGatekeeper(workspaceId, ownerId, gatekeeperId),
      ]);

      expect(result.status).toBe('executed');
      expect(transport.calls[PENDING_OP.name]).toBe(before + 1);

      const finalRow = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        getActionRequest(client, workspaceId, actionRequestId),
      );
      expect(finalRow?.status).toBe('executed');
    });

    // P1-2 fix (review job 652a4abc): `requestActionHandler` resolves the calling Handle's own
    // WorkerRun via `claims.sid` and threads it through as `parent_worker_run_id` — previously
    // never set by any production caller, leaving `application/task/reaper.ts`'s
    // ActionRequestPending routing consumer (already correctly implemented, see
    // `reaper.integration.test.ts`) with nothing to route back to.
    it('a Worker-Handle caller sets parent_worker_run_id on the created ActionRequest', async () => {
      const taskResult = await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        (client) =>
          client.query<{ id: string }>(
            `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id, worker_definition_version)
             values ($1, 'running', $2, $3, 1) returning id`,
            [workspaceId, ownerId, randomUUID()],
          ),
      );
      const taskId = taskResult.rows[0]?.id as string;

      const sessionId = await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          const result = await client.query<{ id: string }>(
            `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
             values ($1, $2, 'worker_run', $3, 'active') returning id`,
            [workspaceId, ownerId, ownerId],
          );
          return result.rows[0]?.id as string;
        },
      );

      const workerRunId = await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          const result = await client.query<{ id: string }>(
            `insert into worker_runs (workspace_id, status, task_id, session_id, depth, attempt)
             values ($1, 'running', $2, $3, 0, 1) returning id`,
            [workspaceId, taskId, sessionId],
          );
          return result.rows[0]?.id as string;
        },
      );

      const now = Math.floor(Date.now() / 1000);
      const workerCaller: ResolvedCaller = {
        channel: 'handle',
        claims: {
          ws: workspaceId,
          sid: sessionId,
          obo: ownerId,
          scope: { capabilities: ['request_action'], resources: { gatekeeper: [gatekeeperId] } },
          jti: randomUUID(),
          iat: now,
          exp: now + 600,
        },
      };

      const result = (await dispatchCapability(
        { pool },
        await liveHandle(workerCaller),
        'request_action',
        { gatekeeperId, operation: PENDING_OP.name, params: { qty: 777 } },
      )) as { status: string; id: string };
      expect(result.status).toBe('pending_approval');

      const row = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        getActionRequest(client, workspaceId, result.id),
      );
      expect(row?.parentWorkerRunId).toBe(workerRunId);
      expect(row?.stepRunId).toBeNull();
    });

    // #1746 review (credentials seat): a crash retry revokes the crashed run's Handle tree and then,
    // in the same transaction, decides from the requests that tree made whether to run the Worker
    // again (`application/task/lifecycle.ts`, legacy 1064). A request authenticated before the
    // revocation must not commit after that decision: it holds its session and Handle until it
    // commits (`holdCallerHandle`), so the two take turns, whichever comes first.
    describe('#1746 review: a Worker request in flight while its run is revoked', () => {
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

      /** A gate the test opens by hand. */
      function latch(): { readonly wait: Promise<void>; readonly open: () => void } {
        let open!: () => void;
        const wait = new Promise<void>((resolve) => {
          open = resolve;
        });
        return { wait, open };
      }

      /** A running Worker of a running Task — its session, its run and its live Handle; given
       *  `parent`, a run that `parent` started (`invoke_worker`), one level down. */
      async function runningWorker(
        parent?: string,
      ): Promise<{ caller: ResolvedCaller; workerRunId: string }> {
        const ids = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerId },
          async (client) => {
            const task = await client.query<{ id: string }>(
              `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id,
                 worker_definition_version)
               values ($1, 'running', $2, $3, 1) returning id`,
              [workspaceId, ownerId, randomUUID()],
            );
            const session = await client.query<{ id: string }>(
              `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
               values ($1, $2, 'worker_run', $2, 'active') returning id`,
              [workspaceId, ownerId],
            );
            const run = await client.query<{ id: string }>(
              `insert into worker_runs (workspace_id, status, task_id, session_id,
                 parent_worker_run_id, depth, attempt)
               values ($1, 'running', $2, $3, $4, $5, 1) returning id`,
              [
                workspaceId,
                task.rows[0]?.id,
                session.rows[0]?.id,
                parent ?? null,
                parent === undefined ? 0 : 1,
              ],
            );
            return {
              sessionId: session.rows[0]?.id as string,
              workerRunId: run.rows[0]?.id as string,
            };
          },
        );
        const now = Math.floor(Date.now() / 1000);
        const caller = await liveHandle({
          channel: 'handle',
          claims: {
            ws: workspaceId,
            sid: ids.sessionId,
            obo: ownerId,
            scope: { capabilities: ['request_action'], resources: { gatekeeper: [gatekeeperId] } },
            jti: randomUUID(),
            iat: now,
            exp: now + 600,
          },
        });
        return { caller, workerRunId: ids.workerRunId };
      }

      /** Whose request is in flight when the run that ends is revoked: the run itself, or a run it
       *  started and that is still running (its Handle goes with its parent's tree). */
      const inFlight = {
        'the run that crashed': async () => {
          const worker = await runningWorker();
          return { ...worker, crashed: worker.workerRunId };
        },
        'a live run the crashed run started': async () => {
          const parent = await runningWorker();
          const child = await runningWorker(parent.workerRunId);
          return { ...child, crashed: parent.workerRunId };
        },
      };
      const requesters = Object.keys(inFlight) as (keyof typeof inFlight)[];

      const requestsOf = async (client: PoolClient, workerRunId: string): Promise<number> => {
        const result = await client.query<{ n: number }>(
          `select count(*)::int as n from action_requests
            where workspace_id = $1 and parent_worker_run_id = $2`,
          [workspaceId, workerRunId],
        );
        return result.rows[0]?.n ?? 0;
      };

      it.each(requesters)(
        'the request first (%s): the revocation waits for it to commit, and the decision after it sees the request',
        async (requester) => {
          const { caller, workerRunId, crashed } = await inFlight[requester]();
          // The gate's row, held `for update`, stops the request at its INSERT (the foreign key takes
          // that row `for key share`) — after it took its session and Handle.
          const gateHeld = latch();
          const release = latch();
          const holder = withWorkspace(
            pool,
            { workspaceId, principalId: ownerId },
            async (client) => {
              await client.query(
                'select 1 from objects where workspace_id = $1 and id = $2 for update',
                [workspaceId, gatekeeperId],
              );
              gateHeld.open();
              await release.wait;
            },
          );
          await gateHeld.wait;
          const request = dispatchCapability({ pool }, caller, 'request_action', {
            gatekeeperId,
            operation: PENDING_OP.name,
            params: { qty: 1746 },
          }) as Promise<{ status: string }>;
          let seenAfterRevocation: number | undefined;
          let revocation: Promise<void> | undefined;
          try {
            await waitUntilBlocked('insert into action_requests');
            revocation = withWorkspace(
              pool,
              { workspaceId, principalId: ownerId },
              async (client) => {
                await terminateWorkerRunRow(client, workspaceId, ownerId, crashed, 'crashed');
                seenAfterRevocation = await requestsOf(client, workerRunId);
              },
            );
            await waitUntilBlocked('order by id for no key update');
          } finally {
            release.open();
            await holder;
          }
          await expect(request).resolves.toMatchObject({ status: 'pending_approval' });
          await revocation;
          expect(seenAfterRevocation).toBe(1);
        },
      );

      it.each(requesters)(
        'the revocation first (%s): the request waits for it, is refused as unauthorized, and writes nothing',
        async (requester) => {
          const { caller, workerRunId, crashed } = await inFlight[requester]();
          const revoked = latch();
          const release = latch();
          const revocation = withWorkspace(
            pool,
            { workspaceId, principalId: ownerId },
            async (client) => {
              await terminateWorkerRunRow(client, workspaceId, ownerId, crashed, 'crashed');
              revoked.open();
              await release.wait;
            },
          );
          await revoked.wait;
          const request = dispatchCapability({ pool }, caller, 'request_action', {
            gatekeeperId,
            operation: PENDING_OP.name,
            params: { qty: 1747 },
          }).catch((err: unknown) => err);
          try {
            await waitUntilBlocked('from sessions where workspace_id = $1 and id = $2 for share');
          } finally {
            release.open();
            await revocation;
          }
          expect(await request).toBeInstanceOf(HandleRevoked);
          expect(
            await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
              requestsOf(client, workerRunId),
            ),
          ).toBe(0);
        },
      );

      // #1747 review: `revokeHandle` changes the Handle row alone and leaves the session as it is
      // (no production caller today). Against it, the Handle row's own `for share` is the lock.
      it('a Handle revoked on its own, the request first: the revocation waits for it to commit', async () => {
        const { caller, workerRunId } = await runningWorker();
        if (caller.channel !== 'handle') throw new Error('a Handle caller');
        const gateHeld = latch();
        const release = latch();
        const holder = withWorkspace(
          pool,
          { workspaceId, principalId: ownerId },
          async (client) => {
            await client.query(
              'select 1 from objects where workspace_id = $1 and id = $2 for update',
              [workspaceId, gatekeeperId],
            );
            gateHeld.open();
            await release.wait;
          },
        );
        await gateHeld.wait;
        const request = dispatchCapability({ pool }, caller, 'request_action', {
          gatekeeperId,
          operation: PENDING_OP.name,
          params: { qty: 1750 },
        }) as Promise<{ status: string }>;
        let revocation: Promise<void> | undefined;
        try {
          await waitUntilBlocked('insert into action_requests');
          revocation = withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            revokeHandle(client, caller.claims.jti),
          );
          await waitUntilBlocked('update capability_handles set revoked_at = now() where jti = $1');
        } finally {
          release.open();
          await holder;
        }
        await expect(request).resolves.toMatchObject({ status: 'pending_approval' });
        await revocation;
        expect(
          await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            requestsOf(client, workerRunId),
          ),
        ).toBe(1);
      });

      it('a Handle revoked on its own, the revocation first: the request waits for it and is refused', async () => {
        const { caller, workerRunId } = await runningWorker();
        if (caller.channel !== 'handle') throw new Error('a Handle caller');
        const revoked = latch();
        const release = latch();
        const revocation = withWorkspace(
          pool,
          { workspaceId, principalId: ownerId },
          async (client) => {
            await revokeHandle(client, caller.claims.jti);
            revoked.open();
            await release.wait;
          },
        );
        await revoked.wait;
        const request = dispatchCapability({ pool }, caller, 'request_action', {
          gatekeeperId,
          operation: PENDING_OP.name,
          params: { qty: 1751 },
        }).catch((err: unknown) => err);
        try {
          await waitUntilBlocked('as revoked from capability_handles');
        } finally {
          release.open();
          await revocation;
        }
        expect(await request).toBeInstanceOf(HandleRevoked);
        expect(
          await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            requestsOf(client, workerRunId),
          ),
        ).toBe(0);
      });

      it('a session marked revoked is refused even where its Handle row was left live', async () => {
        const { caller, workerRunId } = await runningWorker();
        if (caller.channel !== 'handle') throw new Error('a Handle caller');
        // governance 0042's trigger revokes a revoked session's Handles; with triggers off (as a
        // replica applies rows) the session's own status still refuses the call.
        await withWorkspace(
          pool,
          { workspaceId, principalId: ownerId },
          async (client) => {
            await client.query('set local session_replication_role = replica');
            await client.query(
              `update sessions set status = 'revoked' where workspace_id = $1 and id = $2`,
              [workspaceId, caller.claims.sid],
            );
          },
          { skipRoleSwitch: true },
        );
        await expect(
          dispatchCapability({ pool }, caller, 'request_action', {
            gatekeeperId,
            operation: PENDING_OP.name,
            params: { qty: 1749 },
          }),
        ).rejects.toBeInstanceOf(HandleRevoked);
        expect(
          await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            requestsOf(client, workerRunId),
          ),
        ).toBe(0);
      });

      it('fails closed: a Handle the workspace holds no row for is refused, and writes nothing', async () => {
        const { caller, workerRunId } = await runningWorker();
        if (caller.channel !== 'handle') throw new Error('a Handle caller');
        const unknown: ResolvedCaller = {
          ...caller,
          claims: { ...caller.claims, jti: randomUUID() },
        };
        await expect(
          dispatchCapability({ pool }, unknown, 'request_action', {
            gatekeeperId,
            operation: PENDING_OP.name,
            params: { qty: 1748 },
          }),
        ).rejects.toBeInstanceOf(HandleRevoked);
        expect(
          await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            requestsOf(client, workerRunId),
          ),
        ).toBe(0);
      });
    });

    /** A running GoalRun, one StepRun in `stepStatus` and its attempt's running Worker — written
     *  with the guards off, as the advancer would leave them. */
    const seedGoalStepWorker = (
      goalStatus: 'running' | 'cancelling',
      stepStatus: 'running' | 'cancelled',
    ) =>
      withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          await client.query('set local session_replication_role = replica');
          const goal = await client.query<{ id: string }>(
            `insert into goal_runs (workspace_id, status, on_behalf_of, statement, current_revision,
               confirmed_at, budget_max_tokens, budget_max_steps, budget_max_revisions,
               budget_max_wall_clock_seconds)
             values ($1, $3, $2, 'a goal', 1, now(), 100000, 10, 5, 3600) returning id`,
            [workspaceId, ownerId, goalStatus],
          );
          const goalRunId = goal.rows[0]?.id as string;
          await client.query(
            `insert into plan_revisions (workspace_id, goal_run_id, revision, status, plan,
               proposed_by, decided_by, decided_at)
             values ($1, $2, 1, 'accepted', '{"steps":[{"key":"s"}]}', $3, $3, now())`,
            [workspaceId, goalRunId, ownerId],
          );
          const step = await client.query<{ id: string }>(
            `insert into step_runs (workspace_id, goal_run_id, step_key, introduced_in_revision,
               status, attempt_count, ended_at)
             values ($1, $2, 's', 1, $3, 1, case when $3 = 'running' then null else now() end)
             returning id`,
            [workspaceId, goalRunId, stepStatus],
          );
          const stepRunId = step.rows[0]?.id as string;
          const task = await client.query<{ id: string }>(
            `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id,
               worker_definition_version, goal_run_id, step_run_id, plan_revision, step_attempt,
               run_config_snapshot)
             values ($1, 'running', $2, $3, 1, $4, $5, 1, 1, '{"definition":{"version":1}}')
             returning id`,
            [workspaceId, ownerId, randomUUID(), goalRunId, stepRunId],
          );
          const session = await client.query<{ id: string }>(
            `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
             values ($1, $2, 'worker_run', $2, 'active') returning id`,
            [workspaceId, ownerId],
          );
          const sessionId = session.rows[0]?.id as string;
          await client.query(
            `insert into worker_runs (workspace_id, status, task_id, session_id, depth, attempt)
             values ($1, 'running', $2, $3, 1, 1)`,
            [workspaceId, task.rows[0]?.id, sessionId],
          );
          return { stepRunId, sessionId };
        },
        { skipRoleSwitch: true },
      );

    it('S11 GO1: a Worker whose Task runs for a goal step records that StepRun on its request', async () => {
      const seeded = await seedGoalStepWorker('running', 'running');

      const now = Math.floor(Date.now() / 1000);
      const result = (await dispatchCapability(
        { pool },
        await liveHandle({
          channel: 'handle',
          claims: {
            ws: workspaceId,
            sid: seeded.sessionId,
            obo: ownerId,
            scope: { capabilities: ['request_action'], resources: { gatekeeper: [gatekeeperId] } },
            jti: randomUUID(),
            iat: now,
            exp: now + 600,
          },
        }),
        'request_action',
        { gatekeeperId, operation: PENDING_OP.name, params: { qty: 778 } },
      )) as { status: string; id: string };
      expect(result.status).toBe('pending_approval');

      const row = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        getActionRequest(client, workspaceId, result.id),
      );
      expect(row?.stepRunId).toBe(seeded.stepRunId);
      // What the advancer reads of the step: status, failure_kind and what a person found (GO3c),
      // and the request's identity (GO3d: matched against the step's reconcile declarations) —
      // never the reason text.
      const outcomes = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        listStepActionOutcomes(client, workspaceId, seeded.stepRunId),
      );
      expect(outcomes).toEqual([
        {
          id: result.id,
          status: 'pending_approval',
          failureKind: null,
          reconciliation: null,
          reexecuted: false,
          idempotencyKey: stepIdempotencyKey({
            stepRunId: seeded.stepRunId,
            gatekeeperId,
            actionKind: PENDING_OP.name,
            params: { qty: 778 },
          }),
        },
      ]);
    });

    it('GO19b (I-G11): a Worker’s request holds its requester’s authority before it waits for its step — the order the advancer takes them in', async () => {
      const seeded = await seedGoalStepWorker('running', 'running');
      const now = Math.floor(Date.now() / 1000);
      const caller = await liveHandle({
        channel: 'handle',
        claims: {
          ws: workspaceId,
          sid: seeded.sessionId,
          obo: ownerId,
          scope: { capabilities: ['request_action'], resources: { gatekeeper: [gatekeeperId] } },
          jti: randomUUID(),
          iat: now,
          exp: now + 600,
        },
      });
      // Somebody has the step: the request waits for it with every lock it took before.
      const step = await pool.connect();
      try {
        await step.query('begin');
        await step.query('select 1 from step_runs where id = $1 for update', [seeded.stepRunId]);
        const requesting = dispatchCapability({ pool }, caller, 'request_action', {
          gatekeeperId,
          operation: PENDING_OP.name,
          params: { qty: 1912 },
        });
        let held: boolean | undefined;
        for (let attempt = 0; attempt < 200 && held === undefined; attempt += 1) {
          const { rows } = await pool.query<{ held: boolean }>(
            `select exists (
                select from pg_locks l
                 where l.pid = a.pid and l.granted and l.locktype = 'advisory'
                   and l.classid = 7241034 and l.objsubid = 2
                   and l.objid = (authority_lock_instance('principal', $1::uuid)::bigint
                                  & 4294967295)::oid) as held
               from pg_stat_activity a
              where a.datname = current_database() and a.wait_event_type = 'Lock'
                and a.query like '%step_runs%'`,
            [ownerId],
          );
          held = rows[0]?.held;
          if (held === undefined) await new Promise((resolve) => setTimeout(resolve, 25));
        }
        await step.query('rollback');
        await requesting;
        expect(held).toBe(true);
      } finally {
        step.release();
      }
    });

    it('S11 GO3a (I-G9): a Worker of a cancelled goal step raises nothing — refused 409, no request written', async () => {
      const seeded = await seedGoalStepWorker('cancelling', 'cancelled');
      const now = Math.floor(Date.now() / 1000);
      await expect(
        dispatchCapability(
          { pool },
          {
            channel: 'handle',
            claims: {
              ws: workspaceId,
              sid: seeded.sessionId,
              obo: ownerId,
              scope: {
                capabilities: ['request_action'],
                resources: { gatekeeper: [gatekeeperId] },
              },
              jti: randomUUID(),
              iat: now,
              exp: now + 600,
            },
          },
          'request_action',
          { gatekeeperId, operation: PENDING_OP.name, params: { qty: 779 } },
        ),
      ).rejects.toBeInstanceOf(GoalStepClosedError);
      const outcomes = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        listStepActionOutcomes(client, workspaceId, seeded.stepRunId),
      );
      expect(outcomes).toEqual([]);
      // The refused call is still in the audit log ("审计只增不减"), against the step.
      const audit = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        client.query<{ action: string; resource_type: string; payload: Record<string, unknown> }>(
          `select action, resource_type, payload from audit_records
            where workspace_id = $1 and resource_id = $2`,
          [workspaceId, seeded.stepRunId],
        ),
      );
      expect(audit.rows).toEqual([
        expect.objectContaining({
          action: 'request_action',
          resource_type: 'step_run',
          payload: expect.objectContaining({
            outcome: 'refused',
            refusal: { code: 'goal_step_closed', status: 409, stepStatus: 'cancelled' },
          }),
        }),
      ]);
    });

    it('S11 GO3c (I-G4): a goal step makes each request once — a repeat, whatever key it names, replays it, also past an unknown outcome; another call of that Operation waits for the reconcile', async () => {
      const seeded = await seedGoalStepWorker('running', 'running');
      const workerCaller = (): ResolvedCaller => {
        const now = Math.floor(Date.now() / 1000);
        return {
          channel: 'handle',
          claims: {
            ws: workspaceId,
            sid: seeded.sessionId,
            obo: ownerId,
            scope: { capabilities: ['request_action'], resources: { gatekeeper: [gatekeeperId] } },
            jti: randomUUID(),
            iat: now,
            exp: now + 600,
          },
        };
      };
      type Result = {
        status: string;
        id: string;
        failureKind?: string;
        reconciliation?: unknown;
      };
      const call = async (params: Record<string, unknown>, idempotencyKey?: string) =>
        dispatchCapability({ pool }, await liveHandle(workerCaller()), 'request_action', {
          gatekeeperId,
          operation: AUTO_OP.name,
          params,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        }) as Promise<Result>;
      const asOwner = <T>(fn: (client: PoolClient) => Promise<T>) =>
        withWorkspace(pool, { workspaceId, principalId: ownerId }, fn);
      // Earlier tests leave requests awaiting approval on this shared gate, and its queue stops at
      // the first ("遇 pending 停"); this test's auto-approved calls must run now. Resolve them, as
      // a person eventually would.
      const waiting = await asOwner((client) =>
        client.query<{ id: string }>(
          `select id from action_requests
            where workspace_id = $1 and gatekeeper_id = $2 and status = 'pending_approval'`,
          [workspaceId, gatekeeperId],
        ),
      );
      for (const row of waiting.rows) {
        await asOwner((client) =>
          rejectActionRequest(client, workspaceId, {
            actionRequestId: row.id,
            approverPrincipalId: ownerId,
            approverRole: 'owner',
          }),
        );
      }
      const calls = () => transport.calls[AUTO_OP.name] ?? 0;
      const before = calls();
      // The gate's exec timeout kills the call: the outcome is unknown (R-51).
      const inDoubt = { gateTimeout: true, marker: randomUUID() };

      const first = await call(inDoubt, `made-up-${randomUUID()}`);
      expect(first).toMatchObject({ status: 'failed', failureKind: 'outcome_unknown' });
      expect(calls()).toBe(before + 1);

      // The same intent again — under another key the model made up, or none (a later attempt of
      // the step is a new Worker session): the same request, not run again.
      await expect(call(inDoubt, `made-up-${randomUUID()}`)).resolves.toMatchObject({
        id: first.id,
        status: 'failed',
        failureKind: 'outcome_unknown',
      });
      await expect(call(inDoubt)).resolves.toMatchObject({ id: first.id });
      expect(calls()).toBe(before + 1);

      // Another call of that Operation could repeat the effect: refused until a person checks, and
      // the refusal is audited against the step.
      await expect(call({ qty: 9 })).rejects.toBeInstanceOf(ActionInDoubtError);
      expect(calls()).toBe(before + 1);
      const refusals = await asOwner((client) =>
        queryAudit(client, workspaceId, {
          resourceType: 'step_run',
          resourceId: seeded.stepRunId,
          action: 'request_action',
        }),
      );
      expect(refusals.map((row) => row.payload)).toContainEqual(
        expect.objectContaining({
          outcome: 'refused',
          refusal: { code: 'action_in_doubt', status: 409, inDoubtActionRequestId: first.id },
        }),
      );

      // The requester finds no effect: the Operation is free again. The same request still
      // replays, now with the finding — nothing runs it again without the requester's decision.
      await asOwner((client) =>
        reconcileActionRequest(client, workspaceId, {
          actionRequestId: first.id,
          deciderPrincipalId: ownerId,
          verdict: 'effect_absent',
        }),
      );
      await expect(call({ qty: 9 })).resolves.toMatchObject({ status: 'executed' });
      await expect(call(inDoubt)).resolves.toMatchObject({
        id: first.id,
        status: 'failed',
        reconciliation: { verdict: 'effect_absent', reexecute: false },
      });
      expect(calls()).toBe(before + 2);

      // The requester decides to run it again: the next call is a new request, run anew.
      await asOwner((client) =>
        reconcileActionRequest(client, workspaceId, {
          actionRequestId: first.id,
          deciderPrincipalId: ownerId,
          reexecute: true,
        }),
      );
      const rerun = await call(inDoubt);
      expect(rerun.id).not.toBe(first.id);
      expect(rerun).toMatchObject({ status: 'failed', failureKind: 'outcome_unknown' });
      expect(calls()).toBe(before + 3);
      await expect(call(inDoubt)).resolves.toMatchObject({ id: rerun.id });
      expect(calls()).toBe(before + 3);
    });

    // Legacy 232: a name that names nothing on the gate used to become a `pending_approval` row
    // (blast_radius medium) whose action_kind — any caller-chosen string — sat in approvers' queues
    // and the audit log, and could never execute (legacy K). It is now refused at the boundary.
    describe('legacy 232: a name the gate holds no definition for is refused at the boundary', () => {
      const countRows = (actionKind: string) =>
        withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
          const result = await client.query<{ n: number }>(
            'select count(*)::int as n from action_requests where workspace_id = $1 and action_kind = $2',
            [workspaceId, actionKind],
          );
          return result.rows[0]?.n ?? 0;
        });

      function inScopeHandle(): ResolvedCaller {
        const now = Math.floor(Date.now() / 1000);
        return {
          channel: 'handle',
          claims: {
            ws: workspaceId,
            sid: randomUUID(),
            obo: ownerId,
            scope: { capabilities: ['request_action'], resources: { gatekeeper: [gatekeeperId] } },
            jti: randomUUID(),
            iat: now,
            exp: now + 600,
          },
        };
      }

      it('an unknown name: 404 unknown_operation, no ActionRequest, an audit row without the name', async () => {
        const name = 'password=synthetic-not-a-secret <b>approve me</b>';
        for (const caller of [humanCaller(workspaceId, ownerId), inScopeHandle()]) {
          const err = await dispatchCapability({ pool }, caller, 'request_action', {
            gatekeeperId,
            operation: name,
            params: { note: 'x' },
          }).catch((e: unknown) => e);
          expect(err).toBeInstanceOf(UnknownOperationError);
          const refused = err as UnknownOperationError;
          expect(refused.code).toBe('unknown_operation');
          expect(refused.details).toEqual({ gatekeeperId, operationStatus: 'none' });
          expect(refused.message).not.toContain('synthetic');
          expect(refused.message).toContain('list_allowed_operations');
        }
        expect(await countRows(name)).toBe(0);

        const audit = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          queryAudit(client, workspaceId, {
            resourceType: 'gatekeeper',
            resourceId: gatekeeperId,
            limit: 20,
          }),
        );
        const refusals = audit.filter(
          (row) =>
            row.action === 'request_action' &&
            (row.payload as { refusal?: { code?: string } }).refusal?.code === 'unknown_operation',
        );
        expect(refusals.length).toBeGreaterThanOrEqual(2);
        for (const row of refusals) {
          const payload = row.payload as Record<string, unknown>;
          expect(JSON.stringify(payload)).not.toContain('synthetic');
          expect(payload.outcome).toBe('refused');
          expect(payload.requestedOperation).toEqual({
            length: name.length,
            sha256: createHash('sha256').update(name, 'utf8').digest('hex'),
          });
          expect(payload.params).toEqual({ gatekeeperId, params: { note: 'x' } });
        }
      });

      it('a deprecated Operation: 404 unknown_operation saying so, no ActionRequest', async () => {
        const RETIRED: Operation = { ...PENDING_OP, name: 'retired.op' };
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
          const activity = await startActivity(client, workspaceId, {
            kind: 'test.revision',
            principalId: ownerId,
          });
          await proposeOperation(client, workspaceId, {
            gatekeeperId,
            operation: RETIRED,
            proposedBy: { id: ownerId, kind: 'human' },
            activityId: activity.id,
          });
          await publishOperation(client, workspaceId, { gatekeeperId, name: RETIRED.name });
          await deprecateOperation(client, workspaceId, { gatekeeperId, name: RETIRED.name });
        });
        const err = await dispatchCapability(
          { pool },
          humanCaller(workspaceId, ownerId),
          'request_action',
          { gatekeeperId, operation: RETIRED.name, params: {} },
        ).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(UnknownOperationError);
        expect((err as UnknownOperationError).details.operationStatus).toBe('deprecated');
        expect(await countRows(RETIRED.name)).toBe(0);
      });

      it('a draft Operation still goes to approval (I17), never auto-executed', async () => {
        const caller = humanCaller(workspaceId, ownerId);
        const result = (await dispatchCapability({ pool }, caller, 'request_action', {
          gatekeeperId,
          operation: DRAFT_OP.name,
          params: { qty: 232 },
        })) as { status: string; id: string };
        expect(result.status).toBe('pending_approval');
        const row = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          getActionRequest(client, workspaceId, result.id),
        );
        expect(row?.blastRadius).toBe('medium');
        expect(row?.operationDigest).not.toBe(NO_OPERATION_DEFINITION);
      });

      // Review #493 M1: a draft counts only when the caller may see it (D-26: its proposer, the
      // owner, a builder). Anyone else's draft must answer exactly what no draft answers, or the
      // 404 / pending difference tells a member's agent which names others have drafted (I17).
      it("a member's agent gets the same 404 for someone else's draft as for a name that does not exist; its own draft still goes to approval", async () => {
        const memberId = await adminInsertPrincipal(`member-232-${randomUUID()}`, 'member');
        const OWN: Operation = { ...PENDING_OP, name: 'member.own.draft' };
        const OTHERS_ON_RETIRED: Operation = { ...PENDING_OP, name: 'retired.then.redrafted' };
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
          await grantCapability(client, workspaceId, {
            principalId: memberId,
            resourceType: 'gatekeeper',
            resourceId: gatekeeperId,
            grantedBy: ownerId,
          });
          const activity = await startActivity(client, workspaceId, {
            kind: 'test.revision',
            principalId: ownerId,
          });
          await proposeOperation(client, workspaceId, {
            gatekeeperId,
            operation: OWN,
            proposedBy: { id: memberId, kind: 'human' },
            activityId: activity.id,
          });
          // Published, revised by the owner (a v2 draft), then v1 deprecated: the member must
          // read "deprecated" (public history), never that a new draft exists.
          await proposeOperation(client, workspaceId, {
            gatekeeperId,
            operation: OTHERS_ON_RETIRED,
            proposedBy: { id: ownerId, kind: 'human' },
            activityId: activity.id,
          });
          await publishOperation(client, workspaceId, {
            gatekeeperId,
            name: OTHERS_ON_RETIRED.name,
          });
          await proposeOperation(client, workspaceId, {
            gatekeeperId,
            operation: { ...OTHERS_ON_RETIRED, description: 'revised' },
            proposedBy: { id: ownerId, kind: 'human' },
            activityId: activity.id,
          });
          await deprecateOperation(client, workspaceId, {
            gatekeeperId,
            name: OTHERS_ON_RETIRED.name,
          });
        });

        const now = Math.floor(Date.now() / 1000);
        const memberHandle = (): ResolvedCaller => ({
          channel: 'handle',
          claims: {
            ws: workspaceId,
            sid: randomUUID(),
            obo: memberId,
            scope: { capabilities: ['request_action'], resources: { gatekeeper: [gatekeeperId] } },
            jti: randomUUID(),
            iat: now,
            exp: now + 600,
          },
        });
        const refusalOf = async (caller: ResolvedCaller, operation: string) => {
          const err = await dispatchCapability({ pool }, caller, 'request_action', {
            gatekeeperId,
            operation,
            params: {},
          }).catch((e: unknown) => e);
          expect(err).toBeInstanceOf(UnknownOperationError);
          const refused = err as UnknownOperationError;
          return { code: refused.code, message: refused.message, details: refused.details };
        };

        // DRAFT_OP is the owner's import draft — invisible to a member.
        const draftRowsBefore = await countRows(DRAFT_OP.name);
        const othersDraft = await refusalOf(memberHandle(), DRAFT_OP.name);
        const missing = await refusalOf(memberHandle(), 'no.such.operation.anywhere');
        expect(othersDraft).toEqual(missing);
        expect(othersDraft.details.operationStatus).toBe('none');
        // The same holds on the member's own console.
        expect(
          await refusalOf(humanCaller(workspaceId, memberId, 'member'), DRAFT_OP.name),
        ).toEqual(
          await refusalOf(
            humanCaller(workspaceId, memberId, 'member'),
            'no.such.operation.anywhere',
          ),
        );
        expect(await countRows(DRAFT_OP.name)).toBe(draftRowsBefore);
        // Review #493 on #593 (P3): nor do the two take different paths — the same statements,
        // so the time a refusal takes does not tell them apart either.
        const statementsFor = async (operation: string): Promise<string[]> => {
          const original = Client.prototype.query;
          const texts: string[] = [];
          Client.prototype.query = function (this: Client, ...args: unknown[]) {
            const query = args[0];
            texts.push(
              typeof query === 'string' ? query : ((query as { text?: string })?.text ?? ''),
            );
            return (original as (...rest: unknown[]) => unknown).apply(this, args);
          } as typeof original;
          try {
            await refusalOf(memberHandle(), operation);
          } finally {
            Client.prototype.query = original;
          }
          return texts;
        };
        const draftStatements = await statementsFor(DRAFT_OP.name);
        expect(draftStatements.length).toBeGreaterThan(0);
        expect(draftStatements).toEqual(await statementsFor('no.such.operation.anywhere'));

        const overRetired = await refusalOf(memberHandle(), OTHERS_ON_RETIRED.name);
        expect(overRetired.details.operationStatus).toBe('deprecated');

        const own = (await dispatchCapability(
          { pool },
          await liveHandle(memberHandle()),
          'request_action',
          { gatekeeperId, operation: OWN.name, params: {} },
        )) as { status: string };
        expect(own.status).toBe('pending_approval');

        // The owner's agent sees every draft (D-26): the owner's re-draft goes to approval.
        const ownerSees = (await dispatchCapability(
          { pool },
          await liveHandle(inScopeHandle()),
          'request_action',
          { gatekeeperId, operation: OTHERS_ON_RETIRED.name, params: {} },
        )) as { status: string };
        expect(ownerSees.status).toBe('pending_approval');
      });

      it('a Handle whose scope does not cover the gate is still denied (403), so a 404 tells it nothing about the gate', async () => {
        const now = Math.floor(Date.now() / 1000);
        const uncovered: ResolvedCaller = {
          channel: 'handle',
          claims: {
            ws: workspaceId,
            sid: randomUUID(),
            obo: ownerId,
            scope: { capabilities: ['request_action'], resources: { gatekeeper: [randomUUID()] } },
            jti: randomUUID(),
            iat: now,
            exp: now + 600,
          },
        };
        await expect(
          dispatchCapability({ pool }, await liveHandle(uncovered), 'request_action', {
            gatekeeperId,
            operation: 'never.heard.of.it',
            params: {},
          }),
        ).rejects.toBeInstanceOf(ActionRequestDeniedError);
      });
    });

    // P1-3 fix (review job 652a4abc): "crash/DB failure between apply success and
    // markActionRequestExecuted leaves row `executing` forever" — a row hand-seeded at `executing`
    // (simulating exactly that crash) with a stale `executing_at` must be picked up, replayed
    // (idempotently, via the same ActionExecutor.execute every other execution path uses), and
    // marked to a terminal status.
    // R-48 / legacy 287: the reaper's replay is a lookup, never an execution. A row left
    // `executing` whose first `apply` ran on the gate (the kernel lost track of it after) gets the
    // gate's stored result; one whose first `apply` never reached the gate (the kernel stopped
    // between marking it and sending it) finds nothing there and fails `apply_not_received` — and
    // the gate closes the key, so that first `apply` arriving late is refused: nothing runs late,
    // outside `execute`'s checks.
    it('the stale-executing reaper records the result of a first apply that ran, without running it again', async () => {
      const params = { qty: 5150, marker: randomUUID() };
      const actionRequestId = await seedStaleExecutingRow(params);
      const gatekeeperClient = testGatekeeperClient();
      // The first `apply` reached the gate and ran; its answer never made it back to the row.
      await gatekeeperClient.apply(gateTarget, {
        operation: AUTO_OP.name,
        params,
        onBehalfOf: ownerId,
        actionRequestId,
        operationDigest: operationDefinitionDigest(AUTO_OP),
      });
      const before = transport.calls[AUTO_OP.name] ?? 0;

      const reapResult = await reapStaleExecutingActionRequests(
        pool,
        createGatekeeperActionExecutor({
          gatekeeperClient,
          withTransaction: createAdminWithTransaction(pool),
        }),
        { staleAfterMs: 30 * 60 * 1000 },
      );

      expect(reapResult.reaped).toBeGreaterThanOrEqual(1);
      expect(transport.calls[AUTO_OP.name]).toBe(before); // answered from the gate's store
      const row = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        getActionRequest(client, workspaceId, actionRequestId),
      );
      expect(row?.status).toBe('executed');
      const audit = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        queryAudit(client, workspaceId, {
          resourceType: 'action_request',
          resourceId: actionRequestId,
          action: 'action_request.complete',
        }),
      );
      expect(
        (audit[0]?.payload as { resultMetadata?: { replayed?: boolean } } | undefined)
          ?.resultMetadata?.replayed,
      ).toBe(true);
    });

    it('the stale-executing reaper fails a row whose first apply never reached the gate as apply_not_received, runs nothing, and a late first apply is refused', async () => {
      const params = { qty: 5151, marker: randomUUID() };
      const actionRequestId = await seedStaleExecutingRow(params);
      const before = transport.calls[AUTO_OP.name] ?? 0;
      const gatekeeperClient = testGatekeeperClient();

      await reapStaleExecutingActionRequests(
        pool,
        createGatekeeperActionExecutor({
          gatekeeperClient,
          withTransaction: createAdminWithTransaction(pool),
        }),
        { staleAfterMs: 30 * 60 * 1000 },
      );

      expect(transport.calls[AUTO_OP.name]).toBe(before);
      // The first `apply` only arrives now: the gate closed the key when it answered the lookup.
      await expect(
        gatekeeperClient.apply(gateTarget, {
          operation: AUTO_OP.name,
          params,
          onBehalfOf: ownerId,
          actionRequestId,
          operationDigest: operationDefinitionDigest(AUTO_OP),
        }),
      ).rejects.toMatchObject({ code: 'transport_error' });
      expect(transport.calls[AUTO_OP.name]).toBe(before);
      const row = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        getActionRequest(client, workspaceId, actionRequestId),
      );
      expect(row?.status).toBe('failed');
      const audit = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        queryAudit(client, workspaceId, {
          resourceType: 'action_request',
          resourceId: actionRequestId,
          action: 'action_request.fail',
        }),
      );
      expect((audit[0]?.payload as { reason?: string } | undefined)?.reason).toBe(
        'apply_not_received: the gate holds no record of this request having run, so nothing ran. Request it again if it is still wanted.',
      );
    });

    // Real-model regression 2026-10-02: a `gate/apply` timeout is "outcome unknown" — the executor
    // must report it as indeterminate (the drainer then leaves the row `executing`). R-48: a replay
    // that times out too gets no answer either, so the row stays `executing` for the next tick —
    // bounded by the persisted attempt count, after which it is `failed: outcome_unknown` for a
    // person to reconcile, never parked `executing` forever.
    it('an apply timeout is indeterminate for the executor; replays that time out too stay executing until the attempt cap, then fail as outcome_unknown', async () => {
      const timingOutClient = {
        apply: async () => {
          throw new GatekeeperTimeoutError(
            'gatekeeper client: gate/apply timed out after 60000ms',
            'gate/apply',
          );
        },
        lookupApply: async () => {
          throw new GatekeeperTimeoutError(
            'gatekeeper client: gate/apply_lookup timed out after 15000ms',
            'gate/apply_lookup',
          );
        },
      } as unknown as GatekeeperClient;
      const actionExecutor = createGatekeeperActionExecutor({
        gatekeeperClient: timingOutClient,
        withTransaction: createAdminWithTransaction(pool),
      });

      const actionRequestId = await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          const result = await client.query<{ id: string }>(
            `insert into action_requests (
               workspace_id, status, gatekeeper_id, action_kind, blast_radius, policy_decision,
               await_decision, on_behalf_of, actor_runtime, executing_at, params
             ) values ($1, 'executing', $2, $3, 'low', 'allow', false, $4, 'pi',
               now() - interval '1 hour', $5::jsonb)
             returning id`,
            [workspaceId, gatekeeperId, AUTO_OP.name, ownerId, JSON.stringify({ qty: 6160 })],
          );
          return result.rows[0]?.id as string;
        },
      );
      const row = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        getActionRequest(client, workspaceId, actionRequestId),
      );
      if (!row) throw new Error('seeded action request not found');

      const direct = await actionExecutor.execute(row);
      expect(direct).toMatchObject({
        ok: false,
        indeterminate: true,
        reason: expect.stringMatching(/^outcome unknown: /),
      });

      // 30 min, as every reaper test here: the reaper scans every workspace and this executor
      // fails everything, so only the hand-seeded 1-hour-old rows may qualify — never a row
      // another test file running against the same database just left `executing`.
      const reapOptions = { staleAfterMs: 30 * 60 * 1000, maxReplayAttempts: 2 };
      await reapStaleExecutingActionRequests(pool, actionExecutor, reapOptions);
      const afterFirst = await readReplayState(actionRequestId);
      expect(afterFirst).toEqual({ status: 'executing', replayAttempts: 1 });

      await reapStaleExecutingActionRequests(pool, actionExecutor, reapOptions);
      const after = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        getActionRequest(client, workspaceId, actionRequestId),
      );
      expect(after?.status).toBe('failed');
      const audit = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        queryAudit(client, workspaceId, {
          resourceType: 'action_request',
          resourceId: actionRequestId,
          action: 'action_request.fail',
        }),
      );
      expect((audit[0]?.payload as { reason?: string } | undefined)?.reason).toMatch(
        /^outcome_unknown: no answer from the gate after 2 replays \(last: gatekeeper client: gate\/apply_lookup timed out/,
      );
    });

    // R-48: 409 on a replay means the gate is still applying this key — not a failure. The row
    // stays `executing`; once the gate finishes, the next replay gets the stored result. The effect
    // runs exactly once.
    it('a replay answered 409 (the gate is still applying) leaves the row executing; the next replay records the stored result', async () => {
      const params = { slowMs: 1500, marker: randomUUID() };
      const actionRequestId = await seedStaleExecutingRow(params);
      const before = transport.calls[AUTO_OP.name] ?? 0;
      const gatekeeperClient = testGatekeeperClient();
      const actionExecutor = createGatekeeperActionExecutor({
        gatekeeperClient,
        withTransaction: createAdminWithTransaction(pool),
      });

      // The first `apply` for this key is still running on the gate (its kernel caller gave up).
      const firstApply = gatekeeperClient.apply(gateTarget, {
        operation: AUTO_OP.name,
        params,
        onBehalfOf: ownerId,
        actionRequestId,
        operationDigest: operationDefinitionDigest(AUTO_OP),
      });
      await sleep(200);

      const reapOptions = { staleAfterMs: 30 * 60 * 1000 };
      await reapStaleExecutingActionRequests(pool, actionExecutor, reapOptions);
      expect(await readReplayState(actionRequestId)).toEqual({
        status: 'executing',
        replayAttempts: 1,
      });

      await firstApply;
      await reapStaleExecutingActionRequests(pool, actionExecutor, reapOptions);
      const after = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        getActionRequest(client, workspaceId, actionRequestId),
      );
      expect(after?.status).toBe('executed');
      expect(transport.calls[AUTO_OP.name]).toBe(before + 1);
      const audit = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        queryAudit(client, workspaceId, {
          resourceType: 'action_request',
          resourceId: actionRequestId,
          action: 'action_request.complete',
        }),
      );
      expect(
        (audit[0]?.payload as { resultMetadata?: { replayed?: boolean } } | undefined)
          ?.resultMetadata?.replayed,
      ).toBe(true);
    });

    // R-51 / D-11: when the gate itself cannot know (its exec timeout killed the call, or a gate
    // process died mid-call), it answers 409 `apply_outcome_unknown` on every call for the key.
    // The first execution and the reaper's replay both record `failed: outcome_unknown` — never
    // a re-run, never "still applying".
    it('a gate that answers outcome unknown fails the row as outcome_unknown, on the first call and on a replay, without re-running the effect', async () => {
      const params = { gateTimeout: true, marker: randomUUID() };
      const actionRequestId = await seedStaleExecutingRow(params);
      const before = transport.calls[AUTO_OP.name] ?? 0;
      const actionExecutor = createGatekeeperActionExecutor({
        gatekeeperClient: testGatekeeperClient(),
        withTransaction: createAdminWithTransaction(pool),
      });
      const row = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        getActionRequest(client, workspaceId, actionRequestId),
      );
      if (!row) throw new Error('seeded action request not found');

      const direct = await actionExecutor.execute(row);
      expect(direct).toMatchObject({
        ok: false,
        failureKind: 'outcome_unknown',
        reason: expect.stringMatching(/^outcome_unknown: apply for actionRequestId /),
      });
      expect(direct).not.toHaveProperty('indeterminate');

      await reapStaleExecutingActionRequests(pool, actionExecutor, {
        staleAfterMs: 30 * 60 * 1000,
      });
      const after = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        getActionRequest(client, workspaceId, actionRequestId),
      );
      expect(after?.status).toBe('failed');
      const audit = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        queryAudit(client, workspaceId, {
          resourceType: 'action_request',
          resourceId: actionRequestId,
          action: 'action_request.fail',
        }),
      );
      expect((audit[0]?.payload as { reason?: string } | undefined)?.reason).toMatch(
        /^outcome_unknown: apply for actionRequestId .* has an unknown outcome/,
      );
      expect(transport.calls[AUTO_OP.name]).toBe(before + 1); // the gate ran it once, never again
    });

    it('a draft (unpublished) operation never executes, even though its own manifest entry declares auto_approvable', async () => {
      const caller = humanCaller(workspaceId, ownerId);
      const before = transport.calls[DRAFT_OP.name] ?? 0;

      const result = (await dispatchCapability({ pool }, caller, 'request_action', {
        gatekeeperId,
        operation: DRAFT_OP.name,
        params: {},
      })) as { status: string; id: string };

      expect(result.status).toBe('pending_approval');
      expect(transport.calls[DRAFT_OP.name] ?? 0).toBe(before); // never invoked
    });

    // STATUS leftover 105: an auto-approved effect slower than the caller's budget must not hold
    // `request_action` past it (the platform-extension kernel-client gives up at 30 s) — it
    // returns the row's honest non-terminal status, and the effect still completes. Last in this
    // describe on purpose: the slow apply holds this gatekeeper's single-flight drain, and the
    // test waits for it to finish before returning.
    it('an auto-approved apply slower than the request budget returns executing in time and still completes', async () => {
      // Earlier tests in this file leave `pending_approval` rows on this gatekeeper (the
      // unclassified and draft operations); the drain stops at the first one (§8.1 "遇 pending
      // 停"), so this row would never start. Reject them through the governed path first.
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
        const pending = await client.query<{ id: string }>(
          `select id from action_requests
           where workspace_id = $1 and gatekeeper_id = $2 and status = 'pending_approval'`,
          [workspaceId, gatekeeperId],
        );
        for (const row of pending.rows) {
          await rejectActionRequest(client, workspaceId, {
            actionRequestId: row.id,
            approverPrincipalId: ownerId,
            approverRole: 'owner',
          });
        }
      });

      const slowMs = AWAIT_DECISION_TIMEOUT_MS + 1200;
      const caller = humanCaller(workspaceId, ownerId);
      const startedAt = Date.now();
      const result = (await dispatchCapability({ pool }, caller, 'request_action', {
        gatekeeperId,
        operation: AUTO_OP.name,
        params: { slowMs, marker: randomUUID() },
      })) as { status: string; id: string };
      const elapsed = Date.now() - startedAt;

      expect(result.status).toBe('executing');
      expect(elapsed).toBeLessThan(slowMs);

      let finalStatus: string | undefined;
      for (let attempt = 0; attempt < 100 && finalStatus !== 'executed'; attempt += 1) {
        await sleep(50);
        const row = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          getActionRequest(client, workspaceId, result.id),
        );
        finalStatus = row?.status;
      }
      expect(finalStatus).toBe('executed');
    });

    describe('legacy K: a gate runs only the definition that was approved', () => {
      // The workspace published each Operation as below; the gate runs its own manifest, in which
      // `k.drifted` and `k.drifted.read` changed after publishing (another path) and the others
      // did not. Their own gate, so no row on the shared gatekeeper above waits on them.
      const SAME: Operation = {
        ...AUTO_OP,
        name: 'k.same',
        binding: { kind: 'http', method: 'POST', path: '/k/same' },
        params_schema: { type: 'object', properties: { qty: { type: 'number', 'x-in': 'body' } } },
      };
      const APPROVED_DRIFTED: Operation = {
        ...AUTO_OP,
        name: 'k.drifted',
        binding: { kind: 'http', method: 'POST', path: '/k/v1' },
      };
      const APPROVED_READ: Operation = {
        ...OBSERVE_OP,
        name: 'k.drifted.read',
        binding: { kind: 'http', method: 'GET', path: '/k/v1/read' },
      };
      const REVISED: Operation = {
        ...PENDING_OP,
        name: 'k.revised',
        await_decision: false,
        binding: { kind: 'http', method: 'POST', path: '/k/revised' },
      };
      const RUNNING = [
        SAME,
        { ...APPROVED_DRIFTED, binding: { kind: 'http', method: 'POST', path: '/k/v2' } },
        { ...APPROVED_READ, binding: { kind: 'http', method: 'GET', path: '/k/v2/read' } },
        REVISED,
      ] satisfies Operation[];
      const K_SALT = 'f'.repeat(32);

      let kGatekeeperId: string;
      let kTransport: RecordingTransport;
      let kGateApp: FastifyInstance;

      async function readRow(id: string) {
        const row = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          getActionRequest(client, workspaceId, id),
        );
        if (!row) throw new Error(`action request ${id} not found`);
        return row;
      }

      async function failureReason(id: string): Promise<string | undefined> {
        const audit = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          queryAudit(client, workspaceId, {
            resourceType: 'action_request',
            resourceId: id,
            action: 'action_request.fail',
          }),
        );
        return (audit[0]?.payload as { reason?: string } | undefined)?.reason;
      }

      /** An auto-approved row as the previous release wrote it: no `operation_digest`. */
      async function seedApprovedRowWithoutDigest(actionKind: string): Promise<string> {
        return withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
          const result = await client.query<{ id: string }>(
            `insert into action_requests (
               workspace_id, status, gatekeeper_id, action_kind, blast_radius, policy_decision,
               await_decision, on_behalf_of, actor_runtime, params
             ) values ($1, 'auto_approved', $2, $3, 'low', 'allow', false, $4, 'pi', $5::jsonb)
             returning id`,
            [workspaceId, kGatekeeperId, actionKind, ownerId, JSON.stringify({ qty: 1 })],
          );
          return result.rows[0]?.id as string;
        });
      }

      beforeAll(async () => {
        kTransport = new RecordingTransport(pool, workspaceId);
        kGateApp = createGatekeeperServer({
          gate: new GatekeeperBase({
            manifest: RUNNING,
            transport: kTransport,
            credentialResolver: { resolve: async () => ({}) },
            idempotencyStore: new InMemoryIdempotencyStore(),
          }),
          token: deriveConnectionSecret(GATE_TEST_TOKEN, workspaceId, K_SALT),
        });
        await kGateApp.listen({ port: 0, host: '127.0.0.1' });
        const endpoint = `http://127.0.0.1:${(kGateApp.server.address() as AddressInfo).port}`;
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
          const activity = await startActivity(client, workspaceId, {
            kind: 'test.connection',
            principalId: ownerId,
          });
          const registered = await registerGatekeeper(client, workspaceId, {
            name: 'k-gate',
            transportKind: 'http',
            target: 'k-system',
            endpoint,
            connectionSecretSalt: K_SALT,
            activityId: activity.id,
            registeredBy: { id: ownerId, kind: 'human' },
          });
          kGatekeeperId = registered.gatekeeperId;
          const approved = [SAME, APPROVED_DRIFTED, APPROVED_READ, REVISED];
          await importManifest(client, workspaceId, {
            gatekeeperId: kGatekeeperId,
            operations: approved,
            proposedBy: { id: ownerId, kind: 'human' },
            activityId: activity.id,
          });
          for (const op of approved) {
            await publishOperation(client, workspaceId, {
              gatekeeperId: kGatekeeperId,
              name: op.name,
            });
          }
        });
      });

      afterAll(async () => {
        await kGateApp.close();
      });

      it('runs a call made under the definition the gate runs, and records that definition on the row (jsonb round trip)', async () => {
        const result = (await dispatchCapability(
          { pool },
          humanCaller(workspaceId, ownerId),
          'request_action',
          { gatekeeperId: kGatekeeperId, operation: SAME.name, params: { qty: 1 } },
        )) as { status: string; id: string };

        expect(result.status).toBe('executed');
        expect(kTransport.calls[SAME.name]).toBe(1);
        expect((await readRow(result.id)).operationDigest).toBe(operationDefinitionDigest(SAME));
      });

      it('fails an execute call for a definition the gate no longer runs, readably, and runs nothing', async () => {
        const result = (await dispatchCapability(
          { pool },
          humanCaller(workspaceId, ownerId),
          'request_action',
          { gatekeeperId: kGatekeeperId, operation: APPROVED_DRIFTED.name, params: {} },
        )) as { status: string; id: string };

        expect(result.status).toBe('failed');
        expect(await failureReason(result.id)).toMatch(
          /^operation_definition_mismatch: operation "k\.drifted": the definition that was approved \([0-9a-f]{12}\) is not the one this gate runs \([0-9a-f]{12}\) — refused, nothing ran/,
        );
        expect(kTransport.calls[APPROVED_DRIFTED.name]).toBeUndefined();
      });

      it('refuses an observe call for a definition the gate no longer runs: 409 operation_definition_mismatch', async () => {
        await expect(
          dispatchCapability({ pool }, humanCaller(workspaceId, ownerId), 'observe_operation', {
            gatekeeperId: kGatekeeperId,
            operation: APPROVED_READ.name,
            params: {},
          }),
        ).rejects.toMatchObject({ code: 'operation_definition_mismatch', status: 409 });
        expect(kTransport.calls[APPROVED_READ.name]).toBeUndefined();

        // UX acceptance of #538: the refusal is in the audit log, with both definitions and no
        // gate text — the call's own transaction rolled back with it.
        const refused = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          queryAudit(client, workspaceId, {
            action: 'observe_operation',
            resourceType: 'gatekeeper',
            resourceId: kGatekeeperId,
          }),
        );
        const row = refused.find(
          (entry) => (entry.payload as { outcome?: string }).outcome === 'refused',
        );
        expect(row?.actorPrincipalId).toBe(ownerId);
        expect(row?.payload).toMatchObject({
          channel: 'human',
          onBehalfOf: ownerId,
          params: { gatekeeperId: kGatekeeperId, operation: APPROVED_READ.name, params: {} },
          outcome: 'refused',
          refusal: {
            code: 'operation_definition_mismatch',
            status: 409,
            operation: APPROVED_READ.name,
            approvedDigest: operationDefinitionDigest(APPROVED_READ),
            runningDigest: operationDefinitionDigest(RUNNING[2]),
          },
        });
        expect(JSON.stringify(row?.payload)).not.toContain('refused, nothing ran');
      });

      it('legacy 220: refuses a call to an Operation whose stored definition does not parse — 409 operation_definition_unavailable on both ways in, before any request exists, audited, nothing sent', async () => {
        const unreadableRead: Operation = {
          ...OBSERVE_OP,
          name: 'k.unreadable.read',
          binding: { kind: 'http', method: 'GET', path: '/k/unreadable/read' },
        };
        const unreadable: Operation = {
          ...AUTO_OP,
          name: 'k.unreadable',
          binding: { kind: 'http', method: 'POST', path: '/k/unreadable' },
        };
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
          const activity = await startActivity(client, workspaceId, {
            kind: 'test.connection',
            principalId: ownerId,
          });
          await importManifest(client, workspaceId, {
            gatekeeperId: kGatekeeperId,
            operations: [unreadableRead, unreadable],
            proposedBy: { id: ownerId, kind: 'human' },
            activityId: activity.id,
          });
          // A draft is the one version whose definition may still change (core 0047): made one
          // no governed path writes — `reversibility` is not a boolean — then published as is.
          await client.query(
            `update objects
             set properties = jsonb_set(properties, '{reversibility}', '"sometimes"')
             where workspace_id = $1 and object_type = 'Operation'
               and identity_key ->> 'gatekeeperId' = $2
               and identity_key ->> 'name' = any($3::text[])
               and properties ->> 'status' = 'draft'`,
            [workspaceId, kGatekeeperId, [unreadableRead.name, unreadable.name]],
          );
          for (const op of [unreadableRead, unreadable]) {
            await publishOperation(client, workspaceId, {
              gatekeeperId: kGatekeeperId,
              name: op.name,
            });
          }
        });
        const requestsBefore = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerId },
          async (client) =>
            (
              await client.query<{ n: number }>(
                `select count(*)::int as n from action_requests
                 where workspace_id = $1 and gatekeeper_id = $2`,
                [workspaceId, kGatekeeperId],
              )
            ).rows[0]?.n,
        );

        const calls = [
          ['observe_operation', unreadableRead.name],
          ['request_action', unreadableRead.name],
          ['request_action', unreadable.name],
        ] as const;
        for (const [capability, operation] of calls) {
          await expect(
            dispatchCapability({ pool }, humanCaller(workspaceId, ownerId), capability, {
              gatekeeperId: kGatekeeperId,
              operation,
              params: {},
            }),
          ).rejects.toMatchObject({ code: 'operation_definition_unavailable' });
        }
        expect(kTransport.calls[unreadableRead.name]).toBeUndefined();
        expect(kTransport.calls[unreadable.name]).toBeUndefined();
        expect(
          await withWorkspace(
            pool,
            { workspaceId, principalId: ownerId },
            async (client) =>
              (
                await client.query<{ n: number }>(
                  `select count(*)::int as n from action_requests
                   where workspace_id = $1 and gatekeeper_id = $2`,
                  [workspaceId, kGatekeeperId],
                )
              ).rows[0]?.n,
          ),
        ).toBe(requestsBefore);

        // Each refusal is in the audit log, as a gate's would be: the call, its params copy, and
        // the code and status the caller got.
        for (const [capability, operation] of calls) {
          const rows = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            queryAudit(client, workspaceId, {
              action: capability,
              resourceType: 'gatekeeper',
              resourceId: kGatekeeperId,
            }),
          );
          const row = rows.find(
            (entry) =>
              (entry.payload as { refusal?: { code?: string; operation?: string } }).refusal
                ?.operation === operation,
          );
          expect(row?.actorPrincipalId).toBe(ownerId);
          expect(row?.payload).toMatchObject({
            channel: 'human',
            onBehalfOf: ownerId,
            params: { gatekeeperId: kGatekeeperId, operation, params: {} },
            outcome: 'refused',
            refusal: { code: 'operation_definition_unavailable', status: 409, operation },
          });
        }

        // The same 409 from a capability that is not a gate call (review #493 on #1452): no
        // refused row — it is not a call the gate or the platform refused to run.
        await expect(
          dispatchCapability({ pool }, humanCaller(workspaceId, ownerId), 'set_policy', {
            policy: {
              gatekeeperId: kGatekeeperId,
              actionKindTag: unreadable.name,
              autoApprove: true,
              operationVersion: 1,
            },
          }),
        ).rejects.toMatchObject({ code: 'operation_definition_unavailable' });
        const policyRows = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerId },
          (client) => queryAudit(client, workspaceId, { action: 'set_policy', limit: 1000 }),
        );
        expect(
          policyRows.filter((row) => (row.payload as { outcome?: string }).outcome === 'refused'),
        ).toEqual([]);
      });

      it('legacy 700: refuses a call to a gate connected at http:// on the public internet — 424 target_refused with the rule, audited without the address, nothing sent', async () => {
        // A gate connected before legacy 413 refused such an address at connect time. The address
        // is in a documentation range (TEST-NET-3): a public address nothing answers at.
        const plainHost = '203.0.113.10';
        const plainGatekeeperId = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerId },
          async (client) => {
            const activity = await startActivity(client, workspaceId, {
              kind: 'test.connection',
              principalId: ownerId,
            });
            const registered = await registerGatekeeper(client, workspaceId, {
              name: 'k-plain-gate',
              transportKind: 'http',
              target: 'k-plain-system',
              endpoint: `http://${plainHost}:8080`,
              connectionSecretSalt: K_SALT,
              activityId: activity.id,
              registeredBy: { id: ownerId, kind: 'human' },
            });
            await importManifest(client, workspaceId, {
              gatekeeperId: registered.gatekeeperId,
              operations: [APPROVED_READ],
              proposedBy: { id: ownerId, kind: 'human' },
              activityId: activity.id,
            });
            await publishOperation(client, workspaceId, {
              gatekeeperId: registered.gatekeeperId,
              name: APPROVED_READ.name,
            });
            return registered.gatekeeperId;
          },
        );

        await expect(
          dispatchCapability({ pool }, humanCaller(workspaceId, ownerId), 'observe_operation', {
            gatekeeperId: plainGatekeeperId,
            operation: APPROVED_READ.name,
            params: {},
          }),
        ).rejects.toMatchObject({
          code: 'target_refused',
          status: 0,
          targetRefusal: 'plaintext-public',
        });

        const audited = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          queryAudit(client, workspaceId, {
            action: 'observe_operation',
            resourceType: 'gatekeeper',
            resourceId: plainGatekeeperId,
          }),
        );
        const row = audited.find(
          (entry) => (entry.payload as { outcome?: string }).outcome === 'refused',
        );
        expect(row?.payload).toMatchObject({
          outcome: 'refused',
          refusal: { code: 'target_refused', status: 424, reason: 'plaintext-public' },
        });
        expect(JSON.stringify(row?.payload)).not.toContain(plainHost);
      });

      it('runs the definition a request was made against, not a revision published before it was approved', async () => {
        const requested = (await dispatchCapability(
          { pool },
          humanCaller(workspaceId, ownerId),
          'request_action',
          { gatekeeperId: kGatekeeperId, operation: REVISED.name, params: {} },
        )) as { status: string; id: string };
        expect(requested.status).toBe('pending_approval');

        // Published while the request waits: a revision the gate does not run.
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
          const activity = await startActivity(client, workspaceId, {
            kind: 'test.revision',
            principalId: ownerId,
          });
          await proposeOperation(client, workspaceId, {
            gatekeeperId: kGatekeeperId,
            operation: { ...REVISED, binding: { kind: 'http', method: 'POST', path: '/k/other' } },
            proposedBy: { id: ownerId, kind: 'human' },
            activityId: activity.id,
          });
          await publishOperation(client, workspaceId, {
            gatekeeperId: kGatekeeperId,
            name: REVISED.name,
          });
        });

        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          approveActionRequest(client, workspaceId, {
            actionRequestId: requested.id,
            approverPrincipalId: ownerId,
            approverRole: 'owner',
          }),
        );
        await drainer.drainGatekeeper(workspaceId, ownerId, kGatekeeperId);

        expect((await readRow(requested.id)).status).toBe('executed');
        expect(kTransport.calls[REVISED.name]).toBe(1);
      });

      it('a row that names no definition runs the one published now; with none published it is refused without calling the gate', async () => {
        const gatekeeperClient = testGatekeeperClient();
        const apply = vi.spyOn(gatekeeperClient, 'apply');
        const executor = createGatekeeperActionExecutor({
          gatekeeperClient,
          withTransaction: createAdminWithTransaction(pool),
        });

        const before = kTransport.calls[SAME.name] ?? 0;
        const legacy = await executor.execute(
          await readRow(await seedApprovedRowWithoutDigest(SAME.name)),
        );
        expect(legacy.ok).toBe(true);
        expect(kTransport.calls[SAME.name]).toBe(before + 1);
        expect(apply.mock.calls.at(-1)?.[1].operationDigest).toBe(operationDefinitionDigest(SAME));

        apply.mockClear();
        const orphan = await executor.execute(
          await readRow(await seedApprovedRowWithoutDigest('k.never.published')),
        );
        expect(orphan).toMatchObject({
          ok: false,
          failureKind: 'refused',
          reason: expect.stringMatching(/^operation_definition_unavailable: "k\.never\.published"/),
        });
        expect(apply).not.toHaveBeenCalled();
      });

      it('a request made against no definition (unpublished, no draft) is refused even once the Operation is published (review of #538)', async () => {
        // `request_action` refuses such a name at the boundary since legacy 232; a row made before
        // that (still pending on an upgraded deployment) is what the executor has to hold back.
        const name = 'k.published.after.request';
        const requested = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerId },
          async (client) => {
            const result = await client.query<{ id: string }>(
              `insert into action_requests (
                 workspace_id, status, gatekeeper_id, action_kind, blast_radius, policy_decision,
                 await_decision, on_behalf_of, actor_runtime, params, operation_digest
               ) values ($1, 'pending_approval', $2, $3, 'medium', 'require_approval', true, $4,
                 'human', '{}'::jsonb, $5)
               returning id`,
              [workspaceId, kGatekeeperId, name, ownerId, NO_OPERATION_DEFINITION],
            );
            return { id: result.rows[0]?.id as string };
          },
        );
        expect((await readRow(requested.id)).operationDigest).toBe(NO_OPERATION_DEFINITION);

        // Published while the request waits — not what it was approved against.
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
          const activity = await startActivity(client, workspaceId, {
            kind: 'test.revision',
            principalId: ownerId,
          });
          await proposeOperation(client, workspaceId, {
            gatekeeperId: kGatekeeperId,
            operation: { ...SAME, name },
            proposedBy: { id: ownerId, kind: 'human' },
            activityId: activity.id,
          });
          await publishOperation(client, workspaceId, { gatekeeperId: kGatekeeperId, name });
        });
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          approveActionRequest(client, workspaceId, {
            actionRequestId: requested.id,
            approverPrincipalId: ownerId,
            approverRole: 'owner',
          }),
        );

        const gatekeeperClient = testGatekeeperClient();
        const apply = vi.spyOn(gatekeeperClient, 'apply');
        const executor = createGatekeeperActionExecutor({
          gatekeeperClient,
          withTransaction: createAdminWithTransaction(pool),
        });
        const result = await executor.execute(await readRow(requested.id));
        expect(result).toMatchObject({
          ok: false,
          failureKind: 'refused',
          reason: expect.stringMatching(
            /^operation_definition_unavailable: "k\.published\.after\.request" was requested while it was not published and had no draft/,
          ),
        });
        expect(apply).not.toHaveBeenCalled();
      });

      it('the column holds a digest, the no-definition marker, or nothing (review of #538)', async () => {
        await expect(
          withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            client.query(
              `insert into action_requests (
                 workspace_id, status, gatekeeper_id, action_kind, blast_radius, policy_decision,
                 await_decision, on_behalf_of, actor_runtime, params, operation_digest
               ) values ($1, 'pending_approval', $2, 'k.any', 'low', 'require_approval', true, $3,
                 'pi', '{}'::jsonb, 'unreadable')`,
              [workspaceId, kGatekeeperId, ownerId],
            ),
          ),
        ).rejects.toMatchObject({ constraint: 'action_requests_operation_digest_shape' });
      });
    });

    // Legacy 287: a `gate/apply` that failed on the network is one of two things, never one class.
    // Not sent (the connection to the gate could not be set up): nothing ran, the row fails at once
    // and the queue moves on. Lost after it may have been sent: the outcome is unknown — the row
    // stays `executing` (a barrier, R-50), the reason is audited, and the reaper's lookup records
    // whatever the gate did. Real sockets throughout: the kernel's own `HttpGatekeeperClient`
    // reaches the gate directly, through a port nothing listens on, or through a proxy that cuts
    // the kernel's side of the connection the moment the gate answers.
    describe('legacy 287: a gate call that failed on the network — not sent, or in doubt', () => {
      const NET_OP: Operation = {
        ...AUTO_OP,
        name: 'net.op',
        binding: { kind: 'http', method: 'POST', path: '/net' },
      };
      const NET_SALT = 'd'.repeat(32);
      const reapOptions = { staleAfterMs: 30 * 60 * 1000 };

      let netGatekeeperId: string;
      let netTransport: RecordingTransport;
      let netGateApp: FastifyInstance;
      /** Forwards each connection to the gate, and cuts the kernel's side as soon as the gate
       *  answers: the gate ran the call, the kernel never hears back. */
      let losesAnswers: net.Server;
      let losesAnswersPort: number;
      /** A reverse proxy in front of the gate (review of #586, M1): forwards the call and, once the
       *  gate has answered, sends back a 502 page of its own instead. */
      let answers502: http.Server;
      let answers502Port: number;
      /** A gate from before `gate/apply_lookup` (review of #586, P2): Fastify's own 404 for a
       *  route it does not have, or a proxy's 404 page in front of one — or `gate_not_found`, a
       *  gate host that does not serve the instance right now. */
      let oldGate: http.Server;
      let oldGatePort: number;
      let oldGateAnswer: 'route_not_found' | 'html_404' | 'gate_not_found' = 'route_not_found';
      let route: 'direct' | 'refused' | 'loses_answer' | 'proxy_502' | 'old_gate' = 'direct';

      const routedFetch: typeof fetch = (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input.toString());
        if (route === 'refused') url.port = String(REFUSED_PORT);
        if (route === 'loses_answer') url.port = String(losesAnswersPort);
        if (route === 'proxy_502') url.port = String(answers502Port);
        if (route === 'old_gate') url.port = String(oldGatePort);
        return fetch(url, init);
      };

      function routedDrainer(): ApprovalDrainer {
        return new ApprovalDrainer({ executor: routedExecutor(), withTransaction: adminTx() });
      }

      function routedExecutor() {
        return createGatekeeperActionExecutor({
          gatekeeperClient: new HttpGatekeeperClient({
            token: GATE_TEST_TOKEN,
            outboundTargetGuard: ALLOW_LOOPBACK,
            fetchImpl: routedFetch,
          }),
          withTransaction: adminTx(),
        });
      }

      function adminTx() {
        return createAdminWithTransaction(pool);
      }

      async function seedApprovedRow(): Promise<string> {
        return withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
          const result = await client.query<{ id: string }>(
            `insert into action_requests (
               workspace_id, status, gatekeeper_id, action_kind, blast_radius, policy_decision,
               await_decision, on_behalf_of, actor_runtime, params, operation_digest
             ) values ($1, 'auto_approved', $2, $3, 'low', 'allow', false, $4, 'pi', $5::jsonb, $6)
             returning id`,
            [
              workspaceId,
              netGatekeeperId,
              NET_OP.name,
              ownerId,
              JSON.stringify({ marker: randomUUID() }),
              operationDefinitionDigest(NET_OP),
            ],
          );
          return result.rows[0]?.id as string;
        });
      }

      /** The reaper only replays a row that has been `executing` longer than `reapOptions`. */
      async function makeStale(id: string): Promise<void> {
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          client.query(
            `update action_requests set executing_at = now() - interval '1 hour'
             where workspace_id = $1 and id = $2`,
            [workspaceId, id],
          ),
        );
      }

      async function readRow(id: string) {
        const row = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          getActionRequest(client, workspaceId, id),
        );
        if (!row) throw new Error(`action request ${id} not found`);
        return row;
      }

      async function auditReasons(id: string, action: string): Promise<(string | undefined)[]> {
        const audit = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          queryAudit(client, workspaceId, {
            resourceType: 'action_request',
            resourceId: id,
            action,
          }),
        );
        return audit.map((record) => (record.payload as { reason?: string }).reason);
      }

      const ranOnGate = () => netTransport.calls[NET_OP.name] ?? 0;

      /** `list_action_requests` as the console calls it: each row's status and why it waits. */
      async function listedWaitingStates(): Promise<
        Map<string, { status: string; outcomeInDoubt: unknown; queuedBehind: unknown }>
      > {
        const listed = (await dispatchCapability(
          { pool },
          humanCaller(workspaceId, ownerId),
          'list_action_requests',
          { gatekeeperId: netGatekeeperId },
        )) as {
          items: { id: string; status: string; outcomeInDoubt?: unknown; queuedBehind?: unknown }[];
        };
        return new Map(
          listed.items.map((item) => [
            item.id,
            {
              status: item.status,
              outcomeInDoubt: item.outcomeInDoubt,
              queuedBehind: item.queuedBehind,
            },
          ]),
        );
      }

      beforeAll(async () => {
        netTransport = new RecordingTransport(pool, workspaceId);
        netGateApp = createGatekeeperServer({
          gate: new GatekeeperBase({
            manifest: [NET_OP],
            transport: netTransport,
            credentialResolver: { resolve: async () => ({}) },
            idempotencyStore: new InMemoryIdempotencyStore(),
          }),
          token: deriveConnectionSecret(GATE_TEST_TOKEN, workspaceId, NET_SALT),
        });
        await netGateApp.listen({ port: 0, host: '127.0.0.1' });
        const gatePort = (netGateApp.server.address() as AddressInfo).port;

        const listen = (server: net.Server) =>
          new Promise<number>((resolve) => {
            server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
          });
        losesAnswers = net.createServer((kernelSide) => {
          const gateSide = net.connect(gatePort, '127.0.0.1');
          kernelSide.on('error', () => {});
          gateSide.on('error', () => {});
          kernelSide.on('close', () => gateSide.destroy());
          kernelSide.pipe(gateSide);
          gateSide.once('data', () => kernelSide.destroy());
        });
        losesAnswersPort = await listen(losesAnswers);
        answers502 = http.createServer((req, res) => {
          const forwarded = http.request(
            {
              host: '127.0.0.1',
              port: gatePort,
              method: req.method,
              path: req.url,
              headers: req.headers,
            },
            (gateAnswer) => {
              gateAnswer.resume();
              gateAnswer.on('end', () =>
                res
                  .writeHead(502, { 'content-type': 'text/html' })
                  .end('<html><body><h1>502 Bad Gateway</h1></body></html>'),
              );
            },
          );
          forwarded.on('error', () => res.writeHead(502).end());
          req.pipe(forwarded);
        });
        answers502Port = await listen(answers502);
        oldGate = http.createServer((req, res) => {
          req.resume();
          req.on('end', () => {
            if (oldGateAnswer === 'html_404') {
              res.writeHead(404, { 'content-type': 'text/html' }).end('<html>404 Not Found</html>');
              return;
            }
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify(
                oldGateAnswer === 'gate_not_found'
                  ? {
                      ok: false,
                      error: { code: 'gate_not_found', message: 'no such gate instance' },
                    }
                  : {
                      message: `Route ${req.method}:${req.url} not found`,
                      error: 'Not Found',
                      statusCode: 404,
                    },
              ),
            );
          });
        });
        oldGatePort = await listen(oldGate);

        await withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
          const activity = await startActivity(client, workspaceId, {
            kind: 'test.connection',
            principalId: ownerId,
          });
          const registered = await registerGatekeeper(client, workspaceId, {
            name: 'net-gate',
            transportKind: 'http',
            target: 'net-system',
            endpoint: `http://127.0.0.1:${gatePort}`,
            connectionSecretSalt: NET_SALT,
            activityId: activity.id,
            registeredBy: { id: ownerId, kind: 'human' },
          });
          netGatekeeperId = registered.gatekeeperId;
          await importManifest(client, workspaceId, {
            gatekeeperId: netGatekeeperId,
            operations: [NET_OP],
            proposedBy: { id: ownerId, kind: 'human' },
            activityId: activity.id,
          });
          await publishOperation(client, workspaceId, {
            gatekeeperId: netGatekeeperId,
            name: NET_OP.name,
          });
        });
      });

      afterAll(async () => {
        await new Promise<void>((resolve) => losesAnswers.close(() => resolve()));
        answers502.closeAllConnections();
        await new Promise<void>((resolve) => answers502.close(() => resolve()));
        oldGate.closeAllConnections();
        await new Promise<void>((resolve) => oldGate.close(() => resolve()));
        await netGateApp.close();
      });

      it('a gate that could not be reached never had the request: each row fails gate_unreachable and the queue moves on', async () => {
        route = 'refused';
        const before = ranOnGate();
        const first = await seedApprovedRow();
        const second = await seedApprovedRow();

        const drained = await routedDrainer().drainGatekeeper(
          workspaceId,
          ownerId,
          netGatekeeperId,
        );

        expect(drained).toMatchObject({ processed: 2, stoppedAtExecuting: false });
        expect(ranOnGate()).toBe(before);
        for (const id of [first, second]) {
          expect((await readRow(id)).status).toBe('failed');
          expect(await auditReasons(id, 'action_request.fail')).toEqual([
            'gate_unreachable: gatekeeper client: gate/apply not sent — could not connect to the gate (ECONNREFUSED); nothing reached it',
          ]);
          expect(await auditReasons(id, 'action_request.outcome_in_doubt')).toEqual([]);
        }
      });

      it('a connection lost after the gate had the request is in doubt: the row stays executing and blocks the queue, the reason is audited, and the reaper records what the gate did — the effect ran once', async () => {
        route = 'loses_answer';
        const before = ranOnGate();
        const id = await seedApprovedRow();
        const behind = await seedApprovedRow();

        const drained = await routedDrainer().drainGatekeeper(
          workspaceId,
          ownerId,
          netGatekeeperId,
        );

        // The gate ran it; the kernel does not know that, and says so instead of "failed".
        expect(ranOnGate()).toBe(before + 1);
        expect(drained).toMatchObject({ processed: 1, stoppedAtExecuting: true });
        expect((await readRow(id)).status).toBe('executing');
        expect((await readRow(behind)).status).toBe('auto_approved'); // R-50: nothing jumps it
        expect(await auditReasons(id, 'action_request.fail')).toEqual([]);
        const [inDoubt, ...more] = await auditReasons(id, 'action_request.outcome_in_doubt');
        expect(more).toEqual([]);
        expect(inDoubt).toMatch(
          /^outcome unknown: gatekeeper client: gate\/apply: the connection to the gate failed after the request may have been sent \(UND_ERR_SOCKET\) — the gate may have received it/,
        );

        // What the console reads (review of #586): why each row waits.
        const waiting = await listedWaitingStates();
        expect(waiting.get(id)).toEqual({
          status: 'executing',
          outcomeInDoubt: { since: expect.any(String), reason: inDoubt },
          queuedBehind: null,
        });
        expect(waiting.get(behind)).toEqual({
          status: 'auto_approved',
          outcomeInDoubt: null,
          queuedBehind: { status: 'executing', outcomeInDoubt: true, scope: 'gate' },
        });

        // The same connection loss on the reaper's lookup is no answer either.
        await makeStale(id);
        await reapStaleExecutingActionRequests(pool, routedExecutor(), reapOptions);
        expect((await readRow(id)).status).toBe('executing');

        route = 'direct';
        await reapStaleExecutingActionRequests(pool, routedExecutor(), reapOptions);
        expect(await readReplayState(id)).toEqual({ status: 'executed', replayAttempts: 2 });
        expect(ranOnGate()).toBe(before + 1); // answered from the gate's store, never re-run

        // The barrier is gone: the row behind it runs now.
        await routedDrainer().drainGatekeeper(workspaceId, ownerId, netGatekeeperId);
        expect((await readRow(behind)).status).toBe('executed');
        expect(ranOnGate()).toBe(before + 2);
      });

      it('an answer that is not the gate protocol is in doubt: a proxy that answered 502 after the gate ran the call leaves the row executing, and the reaper records what the gate did', async () => {
        route = 'proxy_502';
        const before = ranOnGate();
        const id = await seedApprovedRow();
        const behind = await seedApprovedRow();

        const drained = await routedDrainer().drainGatekeeper(
          workspaceId,
          ownerId,
          netGatekeeperId,
        );

        expect(ranOnGate()).toBe(before + 1);
        expect(drained).toMatchObject({ processed: 1, stoppedAtExecuting: true });
        expect((await readRow(id)).status).toBe('executing');
        expect((await readRow(behind)).status).toBe('auto_approved');
        expect(await auditReasons(id, 'action_request.fail')).toEqual([]);
        expect((await auditReasons(id, 'action_request.outcome_in_doubt'))[0]).toMatch(
          /^outcome unknown: gatekeeper client: gate\/apply returned a non-JSON response/,
        );

        await makeStale(id);
        route = 'direct';
        await reapStaleExecutingActionRequests(pool, routedExecutor(), reapOptions);
        expect((await readRow(id)).status).toBe('executed');
        expect(ranOnGate()).toBe(before + 1);

        await routedDrainer().drainGatekeeper(workspaceId, ownerId, netGatekeeperId);
        expect((await readRow(behind)).status).toBe('executed');
      });

      it('a gate that cannot be asked (no apply_lookup route) ends outcome unknown and is never asked with apply; a gate host that does not serve it right now is no answer', async () => {
        const before = ranOnGate();
        route = 'old_gate';
        for (const answer of ['route_not_found', 'html_404'] as const) {
          oldGateAnswer = answer;
          const id = await seedApprovedRow();
          await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            client.query(
              `update action_requests set status = 'executing', executing_at = now() - interval '1 hour'
               where workspace_id = $1 and id = $2`,
              [workspaceId, id],
            ),
          );
          await reapStaleExecutingActionRequests(pool, routedExecutor(), reapOptions);
          expect((await readRow(id)).status).toBe('failed');
          expect((await auditReasons(id, 'action_request.fail'))[0]).toMatch(
            /^outcome_unknown: this gate cannot be asked whether the request ran — it has no gate\/apply_lookup route/,
          );
        }

        oldGateAnswer = 'gate_not_found';
        const id = await seedApprovedRow();
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          client.query(
            `update action_requests set status = 'executing', executing_at = now() - interval '1 hour'
             where workspace_id = $1 and id = $2`,
            [workspaceId, id],
          ),
        );
        await reapStaleExecutingActionRequests(pool, routedExecutor(), reapOptions);
        expect((await readRow(id)).status).toBe('executing');
        route = 'direct';
        await reapStaleExecutingActionRequests(pool, routedExecutor(), reapOptions);
        expect((await auditReasons(id, 'action_request.fail'))[0]).toMatch(/^apply_not_received: /);
        expect(ranOnGate()).toBe(before);
      });

      it('an approved row behind one awaiting approval says so; the rows ahead say nothing', async () => {
        route = 'direct';
        const before = ranOnGate();
        const ahead = await seedApprovedRow();
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          client.query(
            `update action_requests set status = 'pending_approval' where workspace_id = $1 and id = $2`,
            [workspaceId, ahead],
          ),
        );
        const behind = await seedApprovedRow();

        const waiting = await listedWaitingStates();
        expect(waiting.get(ahead)).toEqual({
          status: 'pending_approval',
          outcomeInDoubt: null,
          queuedBehind: null,
        });
        expect(waiting.get(behind)).toEqual({
          status: 'auto_approved',
          outcomeInDoubt: null,
          queuedBehind: { status: 'pending_approval', outcomeInDoubt: false, scope: 'gate' },
        });

        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          client.query(
            `update action_requests set status = 'expired' where workspace_id = $1 and id = $2`,
            [workspaceId, ahead],
          ),
        );
        await routedDrainer().drainGatekeeper(workspaceId, ownerId, netGatekeeperId);
        expect((await readRow(behind)).status).toBe('executed');
        expect((await listedWaitingStates()).get(behind)?.queuedBehind).toBeNull();
        expect(ranOnGate()).toBe(before + 1);
      });

      it('a lookup that cannot reach the gate is no answer: the row stays executing until the gate can say', async () => {
        const id = await seedApprovedRow();
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          client.query(
            `update action_requests set status = 'executing', executing_at = now() - interval '1 hour'
             where workspace_id = $1 and id = $2`,
            [workspaceId, id],
          ),
        );
        const before = ranOnGate();

        route = 'refused';
        await reapStaleExecutingActionRequests(pool, routedExecutor(), reapOptions);
        expect((await readRow(id)).status).toBe('executing');

        route = 'direct';
        await reapStaleExecutingActionRequests(pool, routedExecutor(), reapOptions);
        expect((await readRow(id)).status).toBe('failed');
        expect((await auditReasons(id, 'action_request.fail'))[0]).toMatch(/^apply_not_received: /);
        expect(ranOnGate()).toBe(before);
      });
    });
  },
);
