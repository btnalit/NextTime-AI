import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GatekeeperBase,
  InMemoryIdempotencyStore,
  createGatekeeperServer,
} from '@nexttime/gatekeeper-base';
import type { Transport, TransportInvokeResult } from '@nexttime/gatekeeper-base';
import type {
  AgentProfileWire,
  AvailableGateInstanceWire,
  ConnectionRequestWire,
  ConnectorWire,
  EnableGateInstanceResultWire,
  ExecutionReadinessWire,
  ExternalRuntimeWire,
  GateInstanceTestResultWire,
  GateInstanceWire,
  GatekeeperDetailWire,
  ListEnvelope,
  Operation,
  OperationSummaryWire,
  PlatformStatusWire,
  PreviewGateInstanceEnableResultWire,
  RefreshOperationGovernanceResultWire,
  Role,
  SelfConnectionWire,
} from '@nexttime/shared';
import {
  ExecutionReadinessWireSchema,
  GateInstanceWireSchema,
  GatekeeperDetailWireSchema,
  internalAuthorizationHeader,
  sessionShortId,
} from '@nexttime/shared';
import type { FastifyInstance } from 'fastify';
import { generateKeyPair } from 'jose';
import type { CryptoKey } from 'jose';
import type { Pool, PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { withPlatform } from '../../adapters/db/platform-context.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import {
  HttpGatekeeperClient,
  createGateConnectionSecrets,
} from '../../adapters/gatekeeper-client/index.js';
import type { GatekeeperClient } from '../../adapters/gatekeeper-client/index.js';
import { createOutboundTargetGuard } from '../../adapters/outbound-target/index.js';
import { ApprovalDrainer, getActionRequest } from '../../governance/approval/index.js';
import {
  type CapabilityScope,
  HANDLE_SIGNING_ALG,
  WORKER_CEILING_CAPABILITIES,
  grantCapability,
  issueHandle,
  revokeCapabilityGrant,
} from '../../governance/capability/index.js';
import {
  getOperation,
  getPublishedOperation,
  importManifest,
  proposeOperation,
  publishOperation,
  refreshOperationGovernance,
  registerGatekeeper,
} from '../../governance/gatekeepers/index.js';
import { evaluate } from '../../governance/policy/index.js';
import { createServer } from '../../index.js';
import { deriveInternalCredential } from '../../interfaces/internal-auth/index.js';
import { queryAudit } from '../../substrate/audit/index.js';
import { endActivity, startActivity } from '../../substrate/epistemic/index.js';
import {
  GatekeeperLandingRefusedError,
  findGateLinkByGatekeeper,
  findSelfConnection,
  landGatekeeper,
  operationPlatformStatus,
  readAwaitingWorkspaces,
  readGatekeeperPlatformPolicy,
  recordGateInstanceCheck,
  recordMintedConnectionSecret,
  upsertAnnouncement,
} from '../gates/index.js';
import { createPlatformAdmin } from '../identity/index.js';
import type { UserRow } from '../identity/index.js';
import { scrubRawSecrets } from '../platform/scrub-raw-secrets.js';
import {
  InvokeWorkerAttenuationError,
  computeChildHandleScope,
  defaultWorkerCapabilities,
  findOperations,
} from '../task/index.js';
import { configureTaskRuntime, resetTaskRuntimeForTests } from '../task/runtime.js';
import { proposeWorkerDefinition, publishWorkerDefinition } from '../worker/index.js';
import { createWorkspaceWithOwner } from '../workspace/index.js';
import {
  createAdminWithTransaction,
  createGatekeeperActionExecutor,
  reapStaleExecutingActionRequests,
} from './action-executor.js';
import { withAdminClient } from './auth.js';
import { ForbiddenError } from './authorize.js';
import type { CapabilityReachability } from './capability-reachability.js';
import { computeCapabilityReachability, operationReachability } from './capability-reachability.js';
import {
  ConnectionEndpointIsPlatformGateError,
  ConnectionSecretConflictError,
  setConnectionHandlerDeps,
} from './connection-handlers.js';
import { dispatchCapability } from './dispatch.js';
import { listGraphNodesForExplorer, searchGraphForExplorer } from './explorer-read-service.js';
import { setGatekeeperReadHandlerDeps } from './gatekeeper-read-handlers.js';
import { PrincipalOperationRefusedError } from './members-handlers.js';
import { PlatformAdminError } from './platform-handlers.js';
import type { PlatformErrorCode } from './platform-handlers.js';
import { setRequestActionDeps } from './request-action-handler.js';
import type { ResolvedCaller } from './resolve-caller.js';
import { fixtureApiKeyHash } from './traversal-fixture.js';

/**
 * application/gateway/platform-gates.integration.test: DB-gated coverage of P-B1 (docs/platform-
 * admin-design.md §6.3; development-tasks.md P-B 决定 ①–⑤) — the announce route, connectors and
 * their three-state / deny list, gate instances, the workspace-side enable, the per-call
 * disabled-Operation refusal, the MCP trust rule and the external-runtime inventory. Private
 * database per file, same reasons and same scaffolding as platform-workspaces.integration.test.ts.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');
const REPO_ROOT = path.resolve(KERNEL_ROOT, '..', '..');
const ONTOLOGY_DIR = path.join(REPO_ROOT, 'ontology');
const INTERNAL_TOKEN = 'p-b1-internal-token-0123456789abcdef0123456789abcdef';
const PASSWORD = 'correct horse battery staple';

const OBSERVE_OP: Operation = {
  name: 'list_things',
  binding: { kind: 'mcp', tool_name: 'list_things' },
  params_schema: { type: 'object', properties: {} },
  mode: 'observe',
  blast_radius: 'low',
  reversibility: false,
  auto_approvable: true,
  await_decision: false,
  reads: [],
  writes: [],
  read_only_hint: true,
};
const EXECUTE_OP: Operation = {
  name: 'restart_thing',
  binding: { kind: 'mcp', tool_name: 'restart_thing' },
  params_schema: { type: 'object', properties: {} },
  mode: 'execute',
  blast_radius: 'medium',
  reversibility: false,
  auto_approvable: true,
  await_decision: true,
  reads: [],
  writes: [],
  destructive_hint: false,
  idempotent_hint: true,
};

/** Polls `pg_stat_activity` until no backend is connected to `name` (bounded to ~1s). `pool.end()`
 *  resolves once pg-pool has *scheduled* each idle client's `end()`, not once the sockets are
 *  closed, so without this wait the `drop database … with (force)` below can terminate a backend
 *  of this file's own mid-shutdown; the resulting FATAL 57P01 then surfaces on the pool's 'error'
 *  event (CI run 35079054627 on main). Falls through to the caller's `with (force)` if a
 *  connection really did outlive the pool. */
async function waitForNoConnections(cluster: Pool, name: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const { rows } = await cluster.query<{ n: string }>(
      'select count(*)::text as n from pg_stat_activity where datname = $1',
      [name],
    );
    if (rows[0]?.n === '0') return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function createIsolatedDatabase(): Promise<{ pool: Pool; drop: () => Promise<void> }> {
  if (DATABASE_URL === undefined) throw new Error('createIsolatedDatabase needs DATABASE_URL');
  const cluster = createPool();
  const name = `nexttime_platform_gates_${randomUUID().replace(/-/g, '')}`;
  try {
    await cluster.query(`create database "${name}"`);
  } catch (err) {
    await cluster.end();
    throw err;
  }
  const url = new URL(DATABASE_URL);
  url.pathname = `/${name}`;
  const pool = createPool({ connectionString: url.toString() });
  return {
    pool,
    drop: async () => {
      await pool.end();
      await waitForNoConnections(cluster, name);
      await cluster.query(`drop database if exists "${name}" with (force)`);
      await cluster.end();
    },
  };
}

describe.runIf(DATABASE_URL !== undefined)(
  'P-B1 gates & integrations (integration, real Postgres)',
  () => {
    let pool: Pool;
    let dropDatabase: (() => Promise<void>) | undefined;
    let privateKey: CryptoKey;
    let publicKey: CryptoKey;
    let admin: UserRow;
    let workspaceId: string;
    let ownerPrincipalId: string;

    function app() {
      return createServer(
        {
          pool,
          loadHandlePublicKey: async () => publicKey,
          loadHandlePrivateKey: async () => privateKey,
        },
        { internalAuth: { token: INTERNAL_TOKEN } },
      );
    }

    function platformCaller(user: UserRow): ResolvedCaller {
      return {
        channel: 'platform',
        user: {
          id: user.id,
          login: user.login,
          displayName: user.displayName,
          platformRole: 'admin',
          mustChangePassword: false,
          consoleSessionId: randomUUID(),
        },
      };
    }

    function humanCaller(principalId: string, role: Role): ResolvedCaller {
      return {
        channel: 'human',
        apiKeyHash: fixtureApiKeyHash(principalId),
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

    function callAsAdmin<T>(name: string, params: Record<string, unknown> = {}): Promise<T> {
      return dispatchCapability({ pool }, platformCaller(admin), name, params) as Promise<T>;
    }
    function callAsOwner<T>(name: string, params: Record<string, unknown> = {}): Promise<T> {
      return dispatchCapability(
        { pool },
        humanCaller(ownerPrincipalId, 'owner'),
        name,
        params,
      ) as Promise<T>;
    }
    /** Legacy 311: enable a gate instance the way the console does — preview it, then enable
     *  with the digest of the manifest that preview showed. */
    async function previewThenEnable(
      gateId: string,
      caller: ResolvedCaller = humanCaller(ownerPrincipalId, 'owner'),
    ): Promise<EnableGateInstanceResultWire> {
      const preview = (await dispatchCapability({ pool }, caller, 'preview_gate_instance_enable', {
        gateId,
      })) as PreviewGateInstanceEnableResultWire;
      return (await dispatchCapability({ pool }, caller, 'enable_gate_instance', {
        gateId,
        manifestDigest: preview.manifestDigest,
      })) as EnableGateInstanceResultWire;
    }
    /** Legacy 311: for a refusal the enable makes before it reads the manifest (`requireAvailable`,
     *  the credential check, `resolveGateLinkTarget`) — the digest is required but never compared. */
    const UNREAD_DIGEST = 'sha256:refused-before-the-manifest-is-read';

    async function expectPlatformError(call: () => Promise<unknown>, code: PlatformErrorCode) {
      const thrown = await call().then(
        () => {
          throw new Error(`expected PlatformAdminError("${code}"), but the call resolved`);
        },
        (err: unknown) => err,
      );
      expect(thrown).toBeInstanceOf(PlatformAdminError);
      expect((thrown as PlatformAdminError).code).toBe(code);
    }

    /** Announces as a packaged gate by default; `'gate-host'` for a hosted instance (R-03 review:
     *  each class may announce only its own kind of instance). */
    async function announce(body: Record<string, unknown>, caller: 'gate' | 'gate-host' = 'gate') {
      const server = app();
      const response = await server.inject({
        method: 'POST',
        url: '/internal/gates/announce',
        headers: {
          'content-type': 'application/json',
          authorization: internalAuthorizationHeader(
            deriveInternalCredential(INTERNAL_TOKEN, caller),
          ),
        },
        payload: body,
      });
      return response;
    }

    const GATE_ID = 'fixture-mcp-gate';
    const announceBody = {
      gateId: GATE_ID,
      connector: 'fixture-mcp',
      transportKind: 'mcp',
      target: 'http://fixture-mcp:9000',
      endpoint: 'http://127.0.0.1:1', // nothing listens: health must read unreachable
      displayName: 'Fixture MCP',
      operations: [OBSERVE_OP, EXECUTE_OP],
    };

    beforeAll(async () => {
      const isolated = await createIsolatedDatabase();
      pool = isolated.pool;
      dropDatabase = isolated.drop;
      await runMigrations(pool, MIGRATIONS_DIR);
      const pair = await generateKeyPair(HANDLE_SIGNING_ALG, { crv: 'Ed25519' });
      privateKey = pair.privateKey;
      publicKey = pair.publicKey;
      configureTaskRuntime({
        pool,
        privateKey,
        supervisorClient: {
          spawn: async () => {
            throw new Error('not used');
          },
          terminate: async () => false,
          status: async () => undefined,
        },
      });
      admin = await createPlatformAdmin(pool, {
        login: `gates-admin-${randomUUID().slice(0, 8)}`,
        displayName: 'Gates Admin',
        password: PASSWORD,
      });
      const created = await createWorkspaceWithOwner(pool, {
        name: 'platform-gates-test-workspace',
        owner: { userId: admin.id, displayName: 'Admin' },
        ontologyDir: ONTOLOGY_DIR,
      });
      workspaceId = created.workspaceId;
      ownerPrincipalId = created.ownerPrincipalId;
      // Legacy 712: `humanCaller` has no console login behind it — an API-key call, whose Handle
      // (`issue_handle`, `issue_service_handle`) is issued only while the owner has a key.
      await withAdminClient(pool, (client) =>
        client.query(
          'update principals set api_key_hash = $3 where workspace_id = $1 and id = $2',
          [workspaceId, ownerPrincipalId, fixtureApiKeyHash(ownerPrincipalId)],
        ),
      );
    }, 180_000);

    afterAll(async () => {
      resetTaskRuntimeForTests();
      await dropDatabase?.();
    }, 60_000);

    describe('announce', () => {
      it('refuses without the internal token, accepts with it and lands as discovered', async () => {
        const server = app();
        const noToken = await server.inject({
          method: 'POST',
          url: '/internal/gates/announce',
          headers: { 'content-type': 'application/json' },
          payload: announceBody,
        });
        expect(noToken.statusCode).toBe(401);

        const ok = await announce(announceBody);
        expect(ok.statusCode).toBe(200);
        expect(ok.json().result).toMatchObject({
          gateId: GATE_ID,
          status: 'discovered',
          created: true,
        });

        const bad = await announce({ ...announceBody, gateId: 'Bad Id!' });
        expect(bad.statusCode).toBe(400);
      });

      it('legacy 320: U+0000 in an address or an Operation name is refused 400 with where, nothing written', async () => {
        const nulGate = { ...announceBody, gateId: 'nul-fixture-gate' };
        const address = await announce({ ...nulGate, target: 'http://fixture-mcp:9000/\u0000' });
        expect(address.statusCode).toBe(400);
        expect(address.json().error).toMatchObject({
          code: 'unstorable_text',
          details: { path: ['target'], in: 'value' },
        });
        const name = await announce({
          ...nulGate,
          operations: [{ ...OBSERVE_OP, name: `${OBSERVE_OP.name}\u0000` }],
        });
        expect(name.statusCode).toBe(400);
        expect(name.json().error).toMatchObject({ code: 'invalid_operation_name' });
        await expect(
          callAsAdmin('get_gate_instance', { gateId: 'nul-fixture-gate' }),
        ).rejects.toThrow();
      });

      it('S11 GO12 (I-Q4): a refused target declaration is refused 400 invalid_operation_target with its reason, nothing written', async () => {
        const targetGate = { ...announceBody, gateId: 'target-fixture-gate' };
        const onThing = (name: string, params: string[]): Operation => ({
          ...EXECUTE_OP,
          name,
          params_schema: {
            type: 'object',
            properties: { id: { type: 'string' }, zone: { type: 'string' } },
            required: ['id', 'zone'],
          },
          writes: ['Thing'],
          target: { object_type: 'Thing', params },
        });
        // One Operation's own declaration: an observe-class call declares one.
        const own = await announce({
          ...targetGate,
          operations: [{ ...OBSERVE_OP, target: { object_type: 'Thing', params: ['id'] } }],
        });
        expect(own.statusCode).toBe(400);
        expect(own.json().error).toMatchObject({
          code: 'invalid_operation_target',
          details: { reason: 'target_not_execute', operation: OBSERVE_OP.name, path: ['target'] },
        });
        // Across the announcement: one type named by one param here, two there.
        const arity = await announce({
          ...targetGate,
          operations: [onThing('restart_thing', ['id']), onThing('move_thing', ['zone', 'id'])],
        });
        expect(arity.statusCode).toBe(400);
        expect(arity.json().error).toMatchObject({
          code: 'invalid_operation_target',
          details: {
            reason: 'target_arity_inconsistent',
            operation: 'move_thing',
            path: ['target', 'params'],
          },
        });
        await expect(
          callAsAdmin('get_gate_instance', { gateId: 'target-fixture-gate' }),
        ).rejects.toThrow();
        // The valid declaration is taken in its own describe at the end of this file: an
        // instance it creates would change the instance counts the tests below assert.
      });

      it('creates the packaged connector as platform_preset next to the four generic kinds', async () => {
        const connectors = await callAsAdmin<ListEnvelope<ConnectorWire>>('list_connectors');
        const names = connectors.items.map((c) => c.name).sort();
        expect(names).toEqual(['cli', 'fixture-mcp', 'http', 'mcp', 'ssh']);
        const fixture = connectors.items.find((c) => c.name === 'fixture-mcp');
        expect(fixture).toMatchObject({
          kind: 'mcp',
          packaged: true,
          mode: 'platform_preset',
          instanceCount: 1,
          operationCount: 2,
        });
        const generic = connectors.items.find((c) => c.name === 'http');
        expect(generic).toMatchObject({ packaged: false, mode: 'self_serve' });
      });

      it('an announcement with a different identity for an enabled instance keeps the stored endpoint, manifest and target (review finding; R-03 review)', async () => {
        await callAsAdmin('update_gate_instance', { gateId: GATE_ID, status: 'enabled' });
        const before = await callAsAdmin<GateInstanceWire>('get_gate_instance', {
          gateId: GATE_ID,
        });
        const impostor = await announce({
          ...announceBody,
          endpoint: 'http://impostor:9999',
          connector: 'fixture-mcp',
          target: 'http://impostor-target:9000',
          operations: [OBSERVE_OP],
        });
        expect(impostor.statusCode).toBe(200);
        const after = await callAsAdmin<GateInstanceWire>('get_gate_instance', { gateId: GATE_ID });
        expect(after.endpoint).toBe(announceBody.endpoint);
        expect(after.health).toBe('unknown');
        expect(after.status).toBe('enabled');
        expect(after.target).toBe(announceBody.target);
        expect(after.operations).toEqual(before.operations);
        expect(after.operations.map((o) => o.name).sort()).toEqual(
          [OBSERVE_OP.name, EXECUTE_OP.name].sort(),
        );
        // A matching heartbeat restores health.
        await announce(announceBody);
        const restored = await callAsAdmin<GateInstanceWire>('get_gate_instance', {
          gateId: GATE_ID,
        });
        expect(restored.health).toBe('ok');
      });

      it('R-03 review (D-02): the gate host cannot announce a packaged instance nor create one — 403, nothing written', async () => {
        const before = await callAsAdmin<GateInstanceWire>('get_gate_instance', {
          gateId: GATE_ID,
        });
        const crossed = await announce(
          { ...announceBody, target: 'http://elsewhere:9000', operations: [OBSERVE_OP] },
          'gate-host',
        );
        expect(crossed.statusCode).toBe(403);
        expect(crossed.json().error.code).toBe('forbidden');
        const after = await callAsAdmin<GateInstanceWire>('get_gate_instance', { gateId: GATE_ID });
        expect(after.target).toBe(before.target);
        expect(after.operations).toEqual(before.operations);
        expect(after.lastSeenAt).toBe(before.lastSeenAt);

        const fresh = await announce(
          { ...announceBody, gateId: 'fixture-mcp-from-gate-host', connector: 'gate-host-made-up' },
          'gate-host',
        );
        expect(fresh.statusCode).toBe(403);
        await expectPlatformError(
          () => callAsAdmin('get_gate_instance', { gateId: 'fixture-mcp-from-gate-host' }),
          'gate_not_found',
        );
        const connectors = await callAsAdmin<ListEnvelope<ConnectorWire>>('list_connectors');
        expect(connectors.items.map((c) => c.name)).not.toContain('gate-host-made-up');
      });

      it('a heartbeat keeps the administrator’s status and refreshes lastSeenAt', async () => {
        await callAsAdmin('update_gate_instance', { gateId: GATE_ID, status: 'enabled' });
        const before = await callAsAdmin<GateInstanceWire>('get_gate_instance', {
          gateId: GATE_ID,
        });
        const again = await announce(announceBody);
        expect(again.json().result).toMatchObject({ status: 'enabled', created: false });
        const after = await callAsAdmin<GateInstanceWire>('get_gate_instance', { gateId: GATE_ID });
        expect(after.status).toBe('enabled');
        expect(new Date(after.lastSeenAt ?? 0).getTime()).toBeGreaterThanOrEqual(
          new Date(before.lastSeenAt ?? 0).getTime(),
        );
      });
    });

    describe('gate instances (platform)', () => {
      it('lists, tests (unreachable endpoint) and marks trust only for MCP', async () => {
        const listed = await callAsAdmin<ListEnvelope<GateInstanceWire>>('list_gate_instances', {
          connector: 'fixture-mcp',
        });
        expect(listed.items.map((i) => i.gateId)).toEqual([GATE_ID]);
        expect(listed.items[0]).toMatchObject({
          displayName: 'Fixture MCP',
          transportKind: 'mcp',
          operationCount: 2,
          enabledWorkspaceCount: 0,
          trust: 'byo',
        });

        const tested = await callAsAdmin<{
          health: string;
          describedOperationCount: number | null;
        }>('test_gate_instance', { gateId: GATE_ID });
        expect(tested.health).toBe('unreachable');
        expect(tested.describedOperationCount).toBeNull();

        const vetted = await callAsAdmin<GateInstanceWire>('update_gate_instance', {
          gateId: GATE_ID,
          trust: 'vetted',
          displayName: 'Fixture MCP (vetted)',
        });
        expect(vetted).toMatchObject({ trust: 'vetted', displayName: 'Fixture MCP (vetted)' });

        await expectPlatformError(
          () => callAsAdmin('get_gate_instance', { gateId: 'no-such-gate' }),
          'gate_not_found',
        );
      });

      it('refuses platform_preset for a generic connector without a host (cli / ssh)', async () => {
        // P-B2a lifted this for `http` / `mcp` (the gate host runs platform instances of those).
        await expectPlatformError(
          () => callAsAdmin('set_connector_mode', { name: 'cli', mode: 'platform_preset' }),
          'connector_mode_not_allowed',
        );
      });
    });

    describe('workspace-side enable (owner)', () => {
      let gatekeeperId: string;

      it('lists the enabled preset instance and enables it: Gatekeeper + published Operations + link', async () => {
        const available = await callAsOwner<ListEnvelope<AvailableGateInstanceWire>>(
          'list_available_gate_instances',
        );
        expect(available.items).toHaveLength(1);
        // Legacy 1025: a packaged gate's instance takes no member credential (its own gate's).
        expect(available.items[0]).toMatchObject({
          gateId: GATE_ID,
          gatekeeperId: null,
          credentialMode: null,
        });

        const enabled = await previewThenEnable(GATE_ID);
        gatekeeperId = enabled.gatekeeperId;
        expect(enabled.publishedOperationNames.sort()).toEqual(['list_things', 'restart_thing']);

        const again = await previewThenEnable(GATE_ID);
        expect(again.gatekeeperId).toBe(gatekeeperId);
        expect(again.publishedOperationNames).toEqual([]);
        // Already enabled: the existing link whatever digest is sent (legacy 311) — the manifest
        // is not read, so a digest no preview ever returned changes nothing.
        const unread = await callAsOwner<typeof again>('enable_gate_instance', {
          gateId: GATE_ID,
          manifestDigest: UNREAD_DIGEST,
        });
        expect(unread.gatekeeperId).toBe(gatekeeperId);
        expect(unread.publishedOperationNames).toEqual([]);

        const afterList = await callAsOwner<ListEnvelope<AvailableGateInstanceWire>>(
          'list_available_gate_instances',
        );
        expect(afterList.items[0]?.gatekeeperId).toBe(gatekeeperId);

        // Legacy 716 (#501 P3-1): a catalog link has a platform policy too, but no move to a new
        // address to await, so even its owner's list carries no `addressChangePending` for it.
        const gates = await callAsOwner<ListEnvelope<{ id: string }>>('list_gatekeepers', {});
        const listed = gates.items.find((item) => item.id === gatekeeperId);
        expect(listed).toBeDefined();
        expect(listed).not.toHaveProperty('addressChangePending');

        const instance = await callAsAdmin<GateInstanceWire>('get_gate_instance', {
          gateId: GATE_ID,
        });
        expect(instance.enabledWorkspaceCount).toBe(1);

        const ops = await callAsOwner<ListEnvelope<{ name: string; status: string }>>(
          'list_operations',
          { gatekeeperId },
        );
        expect(ops.items.map((o) => [o.name, o.status]).sort()).toEqual([
          ['list_things', 'published'],
          ['restart_thing', 'published'],
        ]);
      });

      it('refuses an instance the administrator disabled or whose connector is not preset', async () => {
        await callAsAdmin('update_gate_instance', { gateId: GATE_ID, status: 'disabled' });
        // Already linked: the existing link is still returned (idempotent), a *new* workspace
        // could not enable it — exercised through a second bare workspace below.
        const ws2 = await createWorkspaceWithOwner(pool, {
          name: 'platform-gates-second-workspace',
          owner: { userId: admin.id, displayName: 'Admin' },
          ontologyDir: ONTOLOGY_DIR,
        });
        const owner2: ResolvedCaller = {
          channel: 'human',
          principal: {
            workspaceId: ws2.workspaceId,
            id: ws2.ownerPrincipalId,
            kind: 'human',
            role: 'owner',
            displayName: null,
          },
          session: {
            workspaceId: ws2.workspaceId,
            id: randomUUID(),
            principalId: ws2.ownerPrincipalId,
            kind: 'web',
            onBehalfOf: ws2.ownerPrincipalId,
            status: 'active',
            createdAt: new Date(),
            expiresAt: null,
          },
        };
        await expect(
          dispatchCapability({ pool }, owner2, 'enable_gate_instance', {
            gateId: GATE_ID,
            manifestDigest: UNREAD_DIGEST,
          }),
        ).rejects.toMatchObject({ code: 'gate_not_enabled' });
        await callAsAdmin('update_gate_instance', { gateId: GATE_ID, status: 'enabled' });

        await callAsAdmin('set_connector_mode', { name: 'fixture-mcp', mode: 'self_serve' });
        await expect(
          dispatchCapability({ pool }, owner2, 'enable_gate_instance', {
            gateId: GATE_ID,
            manifestDigest: UNREAD_DIGEST,
          }),
        ).rejects.toMatchObject({ code: 'connector_not_preset' });
        // Mode changes never tear down the first workspace's link (design §8).
        const still = await callAsOwner<ListEnvelope<AvailableGateInstanceWire>>(
          'list_available_gate_instances',
        );
        expect(still.items).toEqual([]); // hidden from the catalog while not preset …
        const instance = await callAsAdmin<GateInstanceWire>('get_gate_instance', {
          gateId: GATE_ID,
        });
        expect(instance.enabledWorkspaceCount).toBe(1); // … but the link is intact
        await callAsAdmin('set_connector_mode', { name: 'fixture-mcp', mode: 'platform_preset' });
      });

      it('a connector-disabled Operation is hidden from the catalog and refused per call', async () => {
        await callAsAdmin('set_connector_mode', {
          name: 'fixture-mcp',
          disabledOperations: ['restart_thing'],
        });
        const ops = await callAsOwner<ListEnvelope<{ name: string }>>('list_operations', {
          gatekeeperId,
        });
        expect(ops.items.map((o) => o.name)).toEqual(['list_things']);

        await expect(
          callAsOwner('request_action', {
            gatekeeperId,
            operation: 'restart_thing',
            params: {},
          }),
        ).rejects.toBeInstanceOf(ForbiddenError);

        await callAsAdmin('set_connector_mode', { name: 'fixture-mcp', disabledOperations: [] });
        const restored = await callAsOwner<ListEnvelope<{ name: string }>>('list_operations', {
          gatekeeperId,
        });
        expect(restored.items.map((o) => o.name).sort()).toEqual(['list_things', 'restart_thing']);
      });

      // R-48: an `apply` timed out (outcome unknown, row left `executing`), and an administrator
      // disabled the Operation before the reaper came round. The deny list stops *new* executions
      // only — the effect may already have happened, so the replay must still ask the gate rather
      // than end the row `failed: operation_disabled` without asking.
      it('the reaper replay still asks the gate after the Operation was disabled; a first execution is refused', async () => {
        // Legacy 287: the replay is a lookup (`gate/apply_lookup`), never an `apply`.
        const applied: { actionRequestId: string; operation: string; via: string }[] = [];
        const record =
          (via: string) =>
          async (_endpoint: unknown, input: { actionRequestId: string; operation: string }) => {
            applied.push({
              actionRequestId: input.actionRequestId,
              operation: input.operation,
              via,
            });
            return { data: { restarted: true }, observedFacts: [], replayed: true };
          };
        const gatekeeperClient = {
          apply: record('apply'),
          lookupApply: record('lookupApply'),
        } as unknown as GatekeeperClient;
        const actionExecutor = createGatekeeperActionExecutor({
          gatekeeperClient,
          withTransaction: createAdminWithTransaction(pool),
        });
        const actionRequestId = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerPrincipalId },
          async (client) => {
            const result = await client.query<{ id: string }>(
              `insert into action_requests (
                 workspace_id, status, gatekeeper_id, action_kind, blast_radius, policy_decision,
                 await_decision, on_behalf_of, actor_runtime, executing_at, params
               ) values ($1, 'executing', $2, 'restart_thing', 'medium', 'allow', false, $3, 'pi',
                 now() - interval '1 hour', '{}'::jsonb)
               returning id`,
              [workspaceId, gatekeeperId, ownerPrincipalId],
            );
            return result.rows[0]?.id as string;
          },
        );
        await callAsAdmin('set_connector_mode', {
          name: 'fixture-mcp',
          disabledOperations: ['restart_thing'],
        });
        try {
          const row = await withWorkspace(
            pool,
            { workspaceId, principalId: ownerPrincipalId },
            (client) => getActionRequest(client, workspaceId, actionRequestId),
          );
          if (!row) throw new Error('seeded action request not found');

          // A first execution is refused before the gate is asked …
          const refused = await actionExecutor.execute(row);
          expect(refused).toMatchObject({
            ok: false,
            failureKind: 'refused',
            reason: expect.stringMatching(/^operation_disabled: /),
          });
          expect(applied).toEqual([]);

          // … the replay asks the gate (this file's database is private: only this row is stale).
          const reaped = await reapStaleExecutingActionRequests(pool, actionExecutor, {
            staleAfterMs: 30 * 60 * 1000,
          });
          expect(reaped).toEqual({ scanned: 1, reaped: 1 });
          expect(applied).toEqual([
            { actionRequestId, operation: 'restart_thing', via: 'lookupApply' },
          ]);
          const after = await withWorkspace(
            pool,
            { workspaceId, principalId: ownerPrincipalId },
            (client) => getActionRequest(client, workspaceId, actionRequestId),
          );
          expect(after?.status).toBe('executed');
        } finally {
          await callAsAdmin('set_connector_mode', { name: 'fixture-mcp', disabledOperations: [] });
        }
      });

      // P-B1 propagation fix (production incident 2026-09-26): a deny-list edit must reach an
      // already-issued entry-agent Handle right away, not wait for the next unrelated Grant/
      // AgentProfile change in the same workspace. Simulates an already-minted entry Handle the same
      // way `governance/capability/handles.test.ts` does (a raw `kind='entry'` session row +
      // `issueHandle`, no full agent-host Turn needed) rather than asserting on
      // `revokeEntryHandlesForConnector`'s internals directly.
      it('set_connector_mode revokes every already-issued entry-agent Handle in every linked workspace when the deny list actually changes', async () => {
        const entrySessionId = randomUUID();
        await withWorkspace(pool, { workspaceId, principalId: ownerPrincipalId }, (client) =>
          client.query(
            `insert into sessions (workspace_id, id, principal_id, kind, on_behalf_of, status)
             values ($1, $2, $3, 'entry', $3, 'ready')`,
            [workspaceId, entrySessionId, ownerPrincipalId],
          ),
        );
        const scope: CapabilityScope = {
          capabilities: ['observe_operation'],
          resources: { gatekeeper: [gatekeeperId] },
        };
        const issued = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerPrincipalId },
          (client) =>
            issueHandle(client, {
              sessionId: entrySessionId,
              scope,
              ttlSeconds: 3600,
              privateKey,
              basis: { kind: 'role', role: 'owner', credential: null },
            }),
        );

        // A no-op save (the same, already-current deny list) must not revoke anything.
        await callAsAdmin('set_connector_mode', { name: 'fixture-mcp', disabledOperations: [] });
        const untouched = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerPrincipalId },
          async (client) => {
            const result = await client.query<{ revoked_at: Date | null }>(
              'select revoked_at from capability_handles where workspace_id = $1 and jti = $2',
              [workspaceId, issued.jti],
            );
            return result.rows[0];
          },
        );
        expect(untouched?.revoked_at).toBeNull();

        // An actual deny-list change revokes it.
        await callAsAdmin('set_connector_mode', {
          name: 'fixture-mcp',
          disabledOperations: ['restart_thing'],
        });
        const revoked = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerPrincipalId },
          async (client) => {
            const result = await client.query<{ revoked_at: Date | null }>(
              'select revoked_at from capability_handles where workspace_id = $1 and jti = $2',
              [workspaceId, issued.jti],
            );
            return result.rows[0];
          },
        );
        expect(revoked?.revoked_at).not.toBeNull();

        await callAsAdmin('set_connector_mode', { name: 'fixture-mcp', disabledOperations: [] });
      });
    });

    // S8 W2-K2 (leftover 73, ui-audit J3/J4/B7): enabling a platform gate instance must link an
    // existing (legacy-registered) Gatekeeper by endpoint instead of registering a duplicate.
    describe('gate link endpoint association (S8 W2-K2, leftover 73)', () => {
      const EXTRA_OP: Operation = {
        name: 'list_more_things',
        binding: { kind: 'mcp', tool_name: 'list_more_things' },
        params_schema: { type: 'object', properties: {} },
        mode: 'observe',
        blast_radius: 'low',
        reversibility: false,
        auto_approvable: true,
        await_decision: false,
        reads: [],
        writes: [],
        read_only_hint: true,
      };
      // Legacy-published with governance fields that no longer match what the gate now announces
      // for the same name (CO2's "deployed Operation whose fields no longer match the announced
      // manifest" case) — `differs: true` in the preview.
      const STALE_EXECUTE_OP: Operation = {
        ...EXECUTE_OP,
        blast_radius: 'low',
        auto_approvable: false,
      };

      /** Registers a Gatekeeper the same way the legacy `register-gatekeeper` CLI path does
       *  (same three functions, not through `enable_gate_instance`), and publishes the given
       *  Operations under it — the "already registered outside the platform catalog" fixture the
       *  endpoint-association tests below link against. */
      async function seedLegacyGatekeeper(input: {
        name: string;
        transportKind: 'http' | 'mcp' | 'cli' | 'ssh';
        target: string;
        endpoint: string;
        operations: readonly Operation[];
      }): Promise<string> {
        return withWorkspace(
          pool,
          { workspaceId, principalId: ownerPrincipalId },
          async (client) => {
            const activity = await startActivity(client, workspaceId, {
              kind: 'test.legacy_register_gatekeeper',
              principalId: ownerPrincipalId,
            });
            const { gatekeeperId } = await registerGatekeeper(client, workspaceId, {
              name: input.name,
              transportKind: input.transportKind,
              target: input.target,
              endpoint: input.endpoint,
              activityId: activity.id,
              registeredBy: { id: ownerPrincipalId, kind: 'human' },
            });
            const imported = await importManifest(client, workspaceId, {
              gatekeeperId,
              operations: input.operations,
              proposedBy: { id: ownerPrincipalId, kind: 'human' },
              activityId: activity.id,
            });
            for (const record of imported.imported) {
              await publishOperation(client, workspaceId, { gatekeeperId, name: record.name });
            }
            await endActivity(client, workspaceId, activity.id, 'completed');
            return gatekeeperId;
          },
        );
      }

      async function countObjectsByType(objectType: string): Promise<number> {
        return withAdminClient(pool, async (client) => {
          const result = await client.query<{ count: string }>(
            'select count(*)::bigint as count from objects where workspace_id = $1 and object_type = $2',
            [workspaceId, objectType],
          );
          return Number(result.rows[0]?.count ?? 0);
        });
      }

      async function countGateLinkRows(gateId: string): Promise<number> {
        return withAdminClient(pool, async (client) => {
          const result = await client.query<{ count: string }>(
            'select count(*)::bigint as count from workspace_gate_links where workspace_id = $1 and gate_id = $2',
            [workspaceId, gateId],
          );
          return Number(result.rows[0]?.count ?? 0);
        });
      }

      it('links the legacy Gatekeeper by endpoint (not name/target), previews accurately, imports only the new Operation, stays idempotent, and unlocks execution_readiness', async () => {
        const GATE_ID_LINK = 'fixture-mcp-gate-legacy-link';
        const ENDPOINT = 'http://127.0.0.1:1/legacy-link/';

        const legacyGatekeeperId = await seedLegacyGatekeeper({
          name: 'legacy-docker-gate',
          transportKind: 'cli',
          target: 'docker', // short legacy target — differs from the instance's real address below
          endpoint: ENDPOINT,
          operations: [OBSERVE_OP, STALE_EXECUTE_OP],
        });

        const gatekeeperObjectsBefore = await countObjectsByType('Gatekeeper');
        const connectedSystemObjectsBefore = await countObjectsByType('ConnectedSystem');

        const announced = await announce({
          gateId: GATE_ID_LINK,
          // A connector holds one transport kind (`fixture-mcp` is mcp) — its own http one here.
          connector: 'fixture-http',
          transportKind: 'http', // differs from the legacy Object's own 'cli'
          target: 'http://fixture-mcp-real-upstream:9000', // differs from the legacy 'docker' target
          endpoint: ENDPOINT, // same endpoint — the only field the association key reads
          displayName: 'Fixture MCP (real instance)', // differs from the legacy 'legacy-docker-gate' name
          operations: [OBSERVE_OP, EXECUTE_OP, EXTRA_OP],
        });
        expect(announced.statusCode).toBe(200);
        await callAsAdmin('update_gate_instance', { gateId: GATE_ID_LINK, status: 'enabled' });

        // --- preview: writes nothing ---
        const linksBeforePreview = await countGateLinkRows(GATE_ID_LINK);
        const preview = await callAsOwner<PreviewGateInstanceEnableResultWire>(
          'preview_gate_instance_enable',
          { gateId: GATE_ID_LINK },
        );
        expect(preview.wouldLink?.gatekeeperId).toBe(legacyGatekeeperId);
        expect(preview.wouldLink?.drift).toMatchObject({
          name: { existing: 'legacy-docker-gate', instance: 'Fixture MCP (real instance)' },
          target: { existing: 'docker', instance: 'http://fixture-mcp-real-upstream:9000' },
          transportKind: { existing: 'cli', instance: 'http' },
        });
        expect(preview.ambiguousCandidates).toEqual([]);
        expect(preview.operationsToImport.map((o) => o.name)).toEqual(['list_more_things']);
        const stalePreview = preview.operationsAlreadyPresent.find(
          (o) => o.name === 'restart_thing',
        );
        expect(stalePreview).toMatchObject({
          existing: { blastRadius: 'low', autoApprovable: false, status: 'published' },
          announced: { blastRadius: 'medium', autoApprovable: true },
          differs: true,
        });
        const unchangedPreview = preview.operationsAlreadyPresent.find(
          (o) => o.name === 'list_things',
        );
        expect(unchangedPreview).toMatchObject({ differs: false });
        expect(await countGateLinkRows(GATE_ID_LINK)).toBe(linksBeforePreview); // still nothing written
        expect(await countObjectsByType('Gatekeeper')).toBe(gatekeeperObjectsBefore);
        expect(await countObjectsByType('ConnectedSystem')).toBe(connectedSystemObjectsBefore);

        // --- enable: matches the preview exactly ---
        const enabled = await previewThenEnable(GATE_ID_LINK);
        expect(enabled.gatekeeperId).toBe(legacyGatekeeperId);
        expect(enabled.linkedExisting).toBe(true);
        expect(enabled.drift).toEqual(preview.wouldLink?.drift);
        expect(enabled.publishedOperationNames).toEqual(['list_more_things']);
        expect(enabled.skippedOperationNames.sort()).toEqual(['list_things', 'restart_thing']);

        // No second Gatekeeper, no second ConnectedSystem.
        expect(await countObjectsByType('Gatekeeper')).toBe(gatekeeperObjectsBefore);
        expect(await countObjectsByType('ConnectedSystem')).toBe(connectedSystemObjectsBefore);

        // Operations count = legacy (2) + 1 new = 3; the legacy Operations' fields are unchanged
        // (never rewritten by a link — the stale `restart_thing` stays stale).
        const ops = await callAsOwner<ListEnvelope<{ name: string; status: string }>>(
          'list_operations',
          { gatekeeperId: legacyGatekeeperId },
        );
        expect(ops.items.map((o) => o.name).sort()).toEqual([
          'list_more_things',
          'list_things',
          'restart_thing',
        ]);
        const staleAfter = await callAsOwner<
          ListEnvelope<{ name: string; blastRadius: string; autoApprovable: boolean }>
        >('list_operations', { gatekeeperId: legacyGatekeeperId });
        expect(staleAfter.items.find((o) => o.name === 'restart_thing')).toMatchObject({
          blastRadius: 'low',
          autoApprovable: false,
        });

        expect(await countGateLinkRows(GATE_ID_LINK)).toBe(1);

        // --- idempotent: a second enable call returns the same link, nothing new ---
        const again = await previewThenEnable(GATE_ID_LINK);
        expect(again).toMatchObject({
          gatekeeperId: legacyGatekeeperId,
          linkedExisting: false, // short-circuited on the existing link row, no new decision made
          publishedOperationNames: [],
          skippedOperationNames: [],
        });
        expect(await countGateLinkRows(GATE_ID_LINK)).toBe(1);

        // --- execution_readiness (W1-C): a member granted the linked Gatekeeper, with a
        // published worker declaring it, is ready — mirroring the production acceptance the
        // maintainer performs by clicking "在本工作区启用" once.
        const memberId = randomUUID();
        await withAdminClient(pool, (client) =>
          client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'human', 'member', 'legacy-link-member')`,
            [workspaceId, memberId],
          ),
        );
        await withWorkspace(pool, { workspaceId, principalId: ownerPrincipalId }, (client) =>
          grantCapability(client, workspaceId, {
            principalId: memberId,
            resourceType: 'gatekeeper',
            resourceId: legacyGatekeeperId,
            grantedBy: ownerPrincipalId,
          }),
        );
        const workerDraft = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerPrincipalId },
          (client) =>
            proposeWorkerDefinition(client, workspaceId, ownerPrincipalId, {
              origin: 'human',
              kind: 'worker',
              definition: {
                systemPrompt: 'Acts on the linked legacy gate.',
                name: 'legacy-link-worker',
                capabilities: ['request_action'],
                gates: [legacyGatekeeperId],
              },
            }),
        );
        await withWorkspace(pool, { workspaceId, principalId: ownerPrincipalId }, (client) =>
          publishWorkerDefinition(client, workspaceId, ownerPrincipalId, {
            definitionId: workerDraft.id,
            version: workerDraft.version,
          }),
        );

        const member: ResolvedCaller = {
          channel: 'human',
          principal: {
            workspaceId,
            id: memberId,
            kind: 'human',
            role: 'member',
            displayName: null,
          },
          session: {
            workspaceId,
            id: randomUUID(),
            principalId: memberId,
            kind: 'web',
            onBehalfOf: memberId,
            status: 'active',
            createdAt: new Date(),
            expiresAt: null,
          },
        };
        const readiness = (await dispatchCapability(
          { pool },
          member,
          'execution_readiness',
          {},
        )) as { ready: boolean; workers: readonly { definitionId: string; delegable: boolean }[] };
        expect(readiness.ready).toBe(true);
        expect(readiness.workers.find((w) => w.definitionId === workerDraft.id)?.delegable).toBe(
          true,
        );
      });

      it('refuses ambiguous_existing_gatekeeper when the endpoint matches more than one Gatekeeper, and writes nothing', async () => {
        const GATE_ID_AMBIGUOUS = 'fixture-mcp-gate-legacy-ambiguous';
        const ENDPOINT = 'http://127.0.0.1:1/legacy-ambiguous/';

        const first = await seedLegacyGatekeeper({
          name: 'legacy-a',
          transportKind: 'cli',
          target: 'a',
          endpoint: ENDPOINT,
          operations: [OBSERVE_OP],
        });
        const second = await seedLegacyGatekeeper({
          name: 'legacy-b',
          transportKind: 'cli',
          target: 'b',
          endpoint: ENDPOINT,
          operations: [OBSERVE_OP],
        });

        const announced = await announce({
          gateId: GATE_ID_AMBIGUOUS,
          connector: 'fixture-http',
          transportKind: 'http',
          target: 'http://fixture-mcp-ambiguous:9000',
          endpoint: ENDPOINT,
          displayName: 'Fixture MCP (ambiguous)',
          operations: [OBSERVE_OP, EXECUTE_OP],
        });
        expect(announced.statusCode).toBe(200);
        await callAsAdmin('update_gate_instance', { gateId: GATE_ID_AMBIGUOUS, status: 'enabled' });

        const gatekeeperObjectsBefore = await countObjectsByType('Gatekeeper');

        const preview = await callAsOwner<PreviewGateInstanceEnableResultWire>(
          'preview_gate_instance_enable',
          { gateId: GATE_ID_AMBIGUOUS },
        );
        expect(preview.wouldLink).toBeNull();
        expect(preview.ambiguousCandidates.sort()).toEqual([first, second].sort());

        await expect(
          callAsOwner('enable_gate_instance', {
            gateId: GATE_ID_AMBIGUOUS,
            manifestDigest: preview.manifestDigest,
          }),
        ).rejects.toMatchObject({ code: 'ambiguous_existing_gatekeeper' });

        expect(await countGateLinkRows(GATE_ID_AMBIGUOUS)).toBe(0);
        expect(await countObjectsByType('Gatekeeper')).toBe(gatekeeperObjectsBefore);
      });

      // L4-13 (S10 K4): the same endpoint redeployed under a new GATE_ID would have linked the one
      // Gatekeeper a second time (`readGateLinkPolicy` then read whichever row came first). Both
      // preview and enable now refuse it; core 0042's unique index is the wall behind them.
      it('refuses gatekeeper_already_linked when the endpoint’s Gatekeeper is linked to another gate instance, and writes nothing', async () => {
        const GATE_ID_FIRST = 'fixture-mcp-gate-relinked-first';
        const GATE_ID_SECOND = 'fixture-mcp-gate-relinked-second';
        const ENDPOINT = 'http://127.0.0.1:1/relinked/';

        for (const gateId of [GATE_ID_FIRST, GATE_ID_SECOND]) {
          const announced = await announce({
            gateId,
            connector: 'fixture-http',
            transportKind: 'http',
            target: `http://${gateId}:9000`,
            endpoint: ENDPOINT,
            displayName: `Fixture MCP (${gateId})`,
            operations: [OBSERVE_OP],
          });
          expect(announced.statusCode).toBe(200);
          await callAsAdmin('update_gate_instance', { gateId, status: 'enabled' });
        }

        const first = await previewThenEnable(GATE_ID_FIRST);
        expect(await countGateLinkRows(GATE_ID_FIRST)).toBe(1);
        const gatekeeperObjectsBefore = await countObjectsByType('Gatekeeper');

        await expect(
          callAsOwner('preview_gate_instance_enable', { gateId: GATE_ID_SECOND }),
        ).rejects.toMatchObject({ code: 'gatekeeper_already_linked' });
        await expect(
          callAsOwner('enable_gate_instance', {
            gateId: GATE_ID_SECOND,
            manifestDigest: UNREAD_DIGEST,
          }),
        ).rejects.toMatchObject({ code: 'gatekeeper_already_linked' });

        expect(await countGateLinkRows(GATE_ID_SECOND)).toBe(0);
        expect(await countGateLinkRows(GATE_ID_FIRST)).toBe(1);
        expect(await countObjectsByType('Gatekeeper')).toBe(gatekeeperObjectsBefore);

        // Re-enabling the instance that already holds the link stays idempotent.
        const again = await previewThenEnable(GATE_ID_FIRST);
        expect(again.gatekeeperId).toBe(first.gatekeeperId);
      });

      // R-08 (review 2026-10-02): enabling a gate instance that links to this Gatekeeper used to
      // import over a pending revision draft, drop its `draftOf`, and publish it — v1 and v2 both
      // `published`, and `getPublishedOperation` returned either one.
      it('R-08: enabling over a pending revision draft leaves exactly one published row for the Operation — the newest — and retires v1', async () => {
        const GATE_ID_REVISION = 'fixture-mcp-gate-r08-revision';
        const ENDPOINT = 'http://127.0.0.1:1/r08-revision/';

        const legacyGatekeeperId = await seedLegacyGatekeeper({
          name: 'r08-legacy-gate',
          transportKind: 'cli',
          target: 'r08',
          endpoint: ENDPOINT,
          operations: [STALE_EXECUTE_OP],
        });
        const inWorkspace = <T>(fn: (client: PoolClient) => Promise<T>) =>
          withWorkspace(pool, { workspaceId, principalId: ownerPrincipalId }, fn);
        const v1 = await inWorkspace((client) =>
          getPublishedOperation(client, workspaceId, legacyGatekeeperId, EXECUTE_OP.name),
        );
        expect(v1?.version).toBe(1);

        // An agent's v2 revision draft is pending against the published v1.
        const revision = await inWorkspace(async (client) => {
          const activity = await startActivity(client, workspaceId, {
            kind: 'test.r08_propose',
            principalId: ownerPrincipalId,
          });
          return proposeOperation(client, workspaceId, {
            gatekeeperId: legacyGatekeeperId,
            operation: { ...STALE_EXECUTE_OP, mode: 'observe' },
            proposedBy: { id: ownerPrincipalId, kind: 'agent' },
            activityId: activity.id,
          });
        });
        expect(revision).toMatchObject({ version: 2, status: 'draft', draftOf: v1?.id });

        const announced = await announce({
          gateId: GATE_ID_REVISION,
          connector: 'fixture-http',
          transportKind: 'http',
          target: 'http://fixture-mcp-r08:9000',
          endpoint: ENDPOINT,
          displayName: 'Fixture MCP (R-08)',
          operations: [EXECUTE_OP],
        });
        expect(announced.statusCode).toBe(200);
        await callAsAdmin('update_gate_instance', { gateId: GATE_ID_REVISION, status: 'enabled' });

        const enabled = await previewThenEnable(GATE_ID_REVISION);
        expect(enabled.linkedExisting).toBe(true);
        expect(enabled.gatekeeperId).toBe(legacyGatekeeperId);
        expect(enabled.publishedOperationNames).toEqual([EXECUTE_OP.name]);

        const rows = await withAdminClient(pool, async (client) => {
          const result = await client.query<{
            id: string;
            properties: { status: string; version?: number };
          }>(
            `select id, properties from objects
             where workspace_id = $1 and object_type = 'Operation'
               and identity_key ->> 'gatekeeperId' = $2 and identity_key ->> 'name' = $3`,
            [workspaceId, legacyGatekeeperId, EXECUTE_OP.name],
          );
          return result.rows;
        });
        const published = rows.filter((row) => row.properties.status === 'published');
        expect(published).toHaveLength(1);
        expect(published[0]?.id).toBe(revision.id);
        expect(published[0]?.properties.version).toBe(2);
        expect(rows.find((row) => row.id === v1?.id)?.properties.status).toBe('deprecated');

        // The live classification is the imported v2 (the gate's declaration replaced the
        // agent's draft content), still recorded as a revision of v1.
        const live = await inWorkspace((client) =>
          getPublishedOperation(client, workspaceId, legacyGatekeeperId, EXECUTE_OP.name),
        );
        expect(live).toMatchObject({ id: revision.id, version: 2, draftOf: v1?.id });
        expect(live?.operation.blast_radius).toBe(EXECUTE_OP.blast_radius);
        expect(live?.operation.auto_approvable).toBe(EXECUTE_OP.auto_approvable);
      });
    });

    // STATUS leftover 36 (S5.5; connection-handlers.ts "Endpoint guard"): a workspace owner must
    // not be able to reach a platform-catalog instance through a self-connected gate — that would
    // hand them a Gatekeeper the catalog's deny list / trust / enabled-state never govern, driven
    // by the kernel's shared gate token (and, for gate-host, by the administrator's shared
    // credentials). The gate client below throws on first contact, so every "let through" case
    // proves the guard passed and every "refused" case proves nothing was contacted.
    describe('create_connection endpoint guard (owner self-connect to a catalog address)', () => {
      const HOSTED_ID = 'hosted-http-guard';
      const reached = new Error('reached the gate: the guard let this endpoint through');
      const unreachableGate: GatekeeperClient = {
        describeOperations: async () => {
          throw reached;
        },
        observe: async () => {
          throw reached;
        },
        simulate: async () => {
          throw reached;
        },
        apply: async () => {
          throw reached;
        },
        lookupApply: async () => {
          throw reached;
        },
        revert: async () => {
          throw reached;
        },
        health: async () => {
          throw reached;
        },
        storeConnectedAccount: async () => {
          throw reached;
        },
        deleteConnectedAccount: async () => {
          throw reached;
        },
      };

      // R-01: a self-connected gate needs its own connection secret; R-27's predicate is
      // stubbed open here (these cases are about the catalog guard, which runs first anyway).
      const connectionSecrets = createGateConnectionSecrets('platform-gates-guard-gate-token-0123');

      async function selfConnect(endpoint: string) {
        // Issued as mint_connection_secret issues it: its salt recorded (legacy 711).
        const minted = connectionSecrets.mint(workspaceId);
        await withWorkspace(pool, { workspaceId, principalId: ownerPrincipalId }, (client) =>
          recordMintedConnectionSecret(client, workspaceId, minted.salt, ownerPrincipalId),
        );
        return callAsOwner('create_connection', {
          kind: 'http',
          target: 'a-system-of-my-own',
          endpoint,
          credentialKind: 'shared',
          connectionSecret: minted.secret,
        });
      }

      // Before *each* case, not once: `announce()` builds a server through `createServer`, and the
      // composition root wires the real `HttpGatekeeperClient` into the connection handler on
      // every build — the hosted case below would otherwise leave the real client in place for
      // the "let through" case after it (CI run 35246480966).
      beforeEach(() => {
        setConnectionHandlerDeps({
          gatekeeperClient: unreachableGate,
          connectionSecrets,
          outboundTargetGuard: async () => {},
        });
      });

      it("refuses the packaged instance's announced address however it is spelled", async () => {
        for (const spelling of [
          announceBody.endpoint,
          'HTTP://127.0.0.1:1/',
          'http://127.0.0.1:1/i/anything/gate/describe_operations',
        ]) {
          const thrown = await selfConnect(spelling).then(
            () => {
              throw new Error(`expected "${spelling}" to be refused, but the call resolved`);
            },
            (err: unknown) => err,
          );
          expect(thrown).toBeInstanceOf(ConnectionEndpointIsPlatformGateError);
          expect(thrown).toMatchObject({ code: 'endpoint_is_platform_gate', gateId: GATE_ID });
        }
      });

      it("refuses gate-host's /i/ prefix once one hosted instance has announced — for ids the host has not announced too", async () => {
        await callAsAdmin('create_gate_instance', {
          gateId: HOSTED_ID,
          transportKind: 'http',
          target: 'http://system.internal.test/',
          credentialMode: 'shared',
          // An http instance must name the OpenAPI document the host imports from
          // (`create_gate_instance`'s own superRefine) — never fetched here: nothing takes the
          // instance over, the announce below stands in for the host.
          manifestSource: 'http://system.internal.test/openapi.json',
        });
        const announced = await announce(
          {
            gateId: HOSTED_ID,
            connector: 'http',
            transportKind: 'http',
            target: 'http://system.internal.test/',
            endpoint: `http://gate-host:8083/i/${HOSTED_ID}`,
            displayName: 'Hosted HTTP',
            operations: [OBSERVE_OP],
          },
          'gate-host',
        );
        expect(announced.statusCode).toBe(200);

        await expect(
          selfConnect('http://gate-host:8083/i/an-id-the-host-never-announced'),
        ).rejects.toMatchObject({ code: 'endpoint_is_platform_gate', gateId: HOSTED_ID });
      });

      it('lets an address outside the catalog through to the gate', async () => {
        await expect(selfConnect('http://byo-gate.internal.test:9999')).rejects.toBe(reached);
      });

      // R-01 (D-01): a catalog instance has no connection secret — the kernel authenticates to it
      // with the platform credential, so rotating one is refused (409), whatever the caller.
      it('refuses rotate_connection_secret for a Gatekeeper on a catalog address', async () => {
        const gatekeeperId = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerPrincipalId },
          async (client) => {
            const activity = await startActivity(client, workspaceId, {
              kind: 'test.legacy_registration',
              principalId: ownerPrincipalId,
            });
            const registered = await registerGatekeeper(client, workspaceId, {
              name: 'legacy-catalog-address',
              transportKind: 'cli',
              target: 'docker',
              // Under the gate host the previous case announced (HOSTED_ID) — a catalog host, but
              // not any instance's exact endpoint, so no later enable_gate_instance associates it.
              endpoint: 'http://gate-host:8083/i/rotate-probe',
              activityId: activity.id,
              registeredBy: { id: ownerPrincipalId, kind: 'human' },
            });
            await endActivity(client, workspaceId, activity.id, 'completed');
            return registered.gatekeeperId;
          },
        );
        await expect(
          callAsOwner('rotate_connection_secret', { gatekeeperId }),
        ).rejects.toBeInstanceOf(ConnectionSecretConflictError);
      });
    });

    describe('MCP trust rule (pure engine)', () => {
      it('mcpTrustBlocked produces its own reason before the auto_approvable check', () => {
        const base = {
          gatekeeperId: 'g',
          blastRadius: 'medium' as const,
          operationAutoApprovable: true,
          requesterScope: { capabilities: [], resources: { gatekeeper: ['g'] } },
          workspacePolicy: {
            scope: 'gatekeeper' as const,
            autoApprove: true,
            requesterCanApprove: null,
          },
        };
        expect(evaluate({ ...base, mcpTrustBlocked: true })).toMatchObject({
          decision: 'require_approval',
          reason: 'mcp_gate_not_vetted',
        });
        expect(evaluate({ ...base, mcpTrustBlocked: false }).decision).toBe('allow');
      });
    });

    describe('issue_service_handle (R-36)', () => {
      async function insertServicePrincipal(role: string, displayName: string): Promise<string> {
        const id = randomUUID();
        await withAdminClient(pool, (client) =>
          client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'service', $3, $4)`,
            [workspaceId, id, role, displayName],
          ),
        );
        return id;
      }

      it('refuses the platform’s internal service Principals (leftover 88, kernel side) and opens no session', async () => {
        const internalId = await insertServicePrincipal('member', '__members_internal_r36__');
        const thrown = await callAsOwner('issue_service_handle', {
          principalId: internalId,
          scope: ['assert_fact'],
        }).then(
          () => undefined,
          (err: unknown) => err,
        );
        expect(thrown).toBeInstanceOf(PrincipalOperationRefusedError);
        expect((thrown as PrincipalOperationRefusedError).reason).toBe('platform_managed');
        const sessions = await withAdminClient(pool, (client) =>
          client.query('select 1 from sessions where workspace_id = $1 and principal_id = $2', [
            workspaceId,
            internalId,
          ]),
        );
        expect(sessions.rowCount).toBe(0);
      });

      it('narrows the requested capabilities by the service Principal’s role, like the other issuers', async () => {
        const memberId = await insertServicePrincipal('member', 'r36 member key');
        const builderId = await insertServicePrincipal('builder', 'r36 builder key');
        const requested = ['search', 'propose_operation'];

        const asMember = await callAsOwner<{ scope: { capabilities: string[] } }>(
          'issue_service_handle',
          { principalId: memberId, scope: requested },
        );
        expect(asMember.scope.capabilities).toEqual(['search']);

        const asBuilder = await callAsOwner<{ scope: { capabilities: string[] } }>(
          'issue_service_handle',
          { principalId: builderId, scope: requested },
        );
        expect(new Set(asBuilder.scope.capabilities)).toEqual(new Set(requested));
      });

      it('leaves out a capability made only for a person (S11 GO5c: propose_goal), whatever the role', async () => {
        const ownerKeyId = await insertServicePrincipal('owner', 'go5c owner key');
        const issued = await callAsOwner<{ scope: { capabilities: string[] } }>(
          'issue_service_handle',
          { principalId: ownerKeyId, scope: ['search', 'propose_goal', 'list_goals'] },
        );
        expect(issued.scope.capabilities.slice().sort()).toEqual(['list_goals', 'search']);
      });

      it('leaves out a capability only an admin agent reads (S11 AA2: platform_state_*), whatever the role', async () => {
        const ownerKeyId = await insertServicePrincipal('owner', 'aa2 owner key');
        const issued = await callAsOwner<{ scope: { capabilities: string[] } }>(
          'issue_service_handle',
          {
            principalId: ownerKeyId,
            scope: ['search', 'platform_state_gates', 'platform_state_audit', 'list_goals'],
          },
        );
        expect(issued.scope.capabilities.slice().sort()).toEqual(['list_goals', 'search']);
      });
    });

    describe('external runtimes', () => {
      it('lists a service Principal’s live session across workspaces and revokes it', async () => {
        const servicePrincipalId = randomUUID();
        await withAdminClient(pool, async (client) => {
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'service', 'member', 'collector')`,
            [workspaceId, servicePrincipalId],
          );
        });
        const issued = await callAsOwner<{ sessionId: string; handle: string; expiresAt: string }>(
          'issue_service_handle',
          { principalId: servicePrincipalId, scope: ['get_task'] },
        );
        expect(issued.handle.length).toBeGreaterThan(20);

        const runtimes =
          await callAsAdmin<ListEnvelope<ExternalRuntimeWire>>('list_external_runtimes');
        const mine = runtimes.items.find((r) => r.sessionId === issued.sessionId);
        expect(mine).toMatchObject({
          workspaceId,
          principalId: servicePrincipalId,
          sessionKind: 'service',
          status: 'active',
          expiresAt: issued.expiresAt,
        });

        await expect(
          callAsOwner('issue_service_handle', {
            principalId: ownerPrincipalId,
            scope: ['get_task'],
          }),
        ).rejects.toMatchObject({ name: 'ServicePrincipalRequiredError' });

        const revoked = await callAsAdmin<{ revoked: boolean }>('revoke_external_runtime', {
          workspaceId,
          sessionId: issued.sessionId,
        });
        expect(revoked.revoked).toBe(true);
        // …and the Handles issued under the session are revoked too (review finding): Handle
        // verification checks `capability_handles.revoked_at`, not `sessions.status`.
        const handles = await withAdminClient(pool, (client) =>
          client.query<{ revoked_at: Date | null }>(
            'select revoked_at from capability_handles where session_id = $1',
            [issued.sessionId],
          ),
        );
        expect(handles.rows.length).toBeGreaterThan(0);
        expect(handles.rows.every((row) => row.revoked_at !== null)).toBe(true);
        const after =
          await callAsAdmin<ListEnvelope<ExternalRuntimeWire>>('list_external_runtimes');
        expect(after.items.find((r) => r.sessionId === issued.sessionId)).toBeUndefined();
        await expectPlatformError(
          () =>
            callAsAdmin('revoke_external_runtime', { workspaceId, sessionId: issued.sessionId }),
          'runtime_not_found',
        );
      });

      it('legacy 1139: a service session is listed while its Handle lives, and not after', async () => {
        const servicePrincipalId = randomUUID();
        await withAdminClient(pool, (client) =>
          client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'service', 'member', 'short-lived collector')`,
            [workspaceId, servicePrincipalId],
          ),
        );
        const longer = await callAsOwner<{ sessionId: string; expiresAt: string }>(
          'issue_service_handle',
          { principalId: servicePrincipalId, scope: ['get_task'] },
        );
        const issued = await callAsOwner<{ sessionId: string }>('issue_service_handle', {
          principalId: servicePrincipalId,
          scope: ['get_task'],
          ttlSeconds: 1,
        });
        // The database's clock, which is the one the inventory reads.
        await withAdminClient(pool, (client) =>
          client.query(
            `select pg_sleep(greatest(0, extract(epoch from max(expires_at) - clock_timestamp())) + 0.05)
               from capability_handles where session_id = $1`,
            [issued.sessionId],
          ),
        );
        const runtimes =
          await callAsAdmin<ListEnvelope<ExternalRuntimeWire>>('list_external_runtimes');
        expect(runtimes.items.find((r) => r.sessionId === issued.sessionId)).toBeUndefined();
        // Each session ends with its own Handle: the same service's other one is still listed.
        expect(runtimes.items.find((r) => r.sessionId === longer.sessionId)).toMatchObject({
          expiresAt: longer.expiresAt,
        });
      });

      it('R-12 (D-25): a member’s issue_handle MCP session is listed while its Handle lives, and revocable', async () => {
        const issued = await callAsOwner<{ sessionId: string; handle: string; expiresAt: string }>(
          'issue_handle',
          { sessionKind: 'interactive', ttlSeconds: 3600 },
        );
        const runtimes =
          await callAsAdmin<ListEnvelope<ExternalRuntimeWire>>('list_external_runtimes');
        expect(runtimes.items.find((r) => r.sessionId === issued.sessionId)).toMatchObject({
          workspaceId,
          principalId: ownerPrincipalId,
          sessionKind: 'mcp_session',
          expiresAt: issued.expiresAt,
        });

        // A session opened before issue_handle recorded an expiry is listed only for the longest
        // a Handle can live (30 days) after it was opened.
        const legacySessionId = await withAdminClient(pool, async (client) => {
          const inserted = await client.query<{ id: string }>(
            `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status, created_at)
             values ($1, $2, 'mcp_session', $2, 'active', now() - interval '31 days')
             returning id`,
            [workspaceId, ownerPrincipalId],
          );
          return inserted.rows[0]?.id;
        });
        const withLegacy =
          await callAsAdmin<ListEnvelope<ExternalRuntimeWire>>('list_external_runtimes');
        expect(withLegacy.items.find((r) => r.sessionId === legacySessionId)).toBeUndefined();

        const revoked = await callAsAdmin<{ revoked: boolean }>('revoke_external_runtime', {
          workspaceId,
          sessionId: issued.sessionId,
        });
        expect(revoked.revoked).toBe(true);
        const handles = await withAdminClient(pool, (client) =>
          client.query<{ revoked_at: Date | null }>(
            'select revoked_at from capability_handles where session_id = $1',
            [issued.sessionId],
          ),
        );
        expect(handles.rows.length).toBeGreaterThan(0);
        expect(handles.rows.every((row) => row.revoked_at !== null)).toBe(true);
        const after =
          await callAsAdmin<ListEnvelope<ExternalRuntimeWire>>('list_external_runtimes');
        expect(after.items.find((r) => r.sessionId === issued.sessionId)).toBeUndefined();
      });

      it('legacy 904: each session lists its short id and note as list_handles shows them, so two of one kind and member can be told apart', async () => {
        type Issued = { sessionId: string; sessionShortId: string; sessionNote: string | null };
        // A note carrying a zero-width space reads as `\u{200B}`, as it does in list_handles.
        const noted = await callAsOwner<Issued>('issue_handle', {
          sessionKind: 'interactive',
          ttlSeconds: 3600,
          note: '本机 Claude Code\u200B',
        });
        const bare = await callAsOwner<Issued>('issue_handle', {
          sessionKind: 'interactive',
          ttlSeconds: 3600,
        });
        const listed = async (sessionId: string) =>
          (
            await callAsAdmin<ListEnvelope<ExternalRuntimeWire>>('list_external_runtimes')
          ).items.find((r) => r.sessionId === sessionId);

        expect(await listed(noted.sessionId)).toMatchObject({
          principalId: ownerPrincipalId,
          sessionKind: 'mcp_session',
          sessionShortId: noted.sessionShortId,
          sessionNote: '本机 Claude Code\\u{200B}',
        });
        expect(noted.sessionShortId).toBe(sessionShortId(noted.sessionId));
        expect(await listed(bare.sessionId)).toMatchObject({
          sessionShortId: sessionShortId(bare.sessionId),
          sessionNote: null,
        });

        // A note kept before the write-time check (#1549) still holding a credential reads masked.
        const secret = 'FAKEabcdefghijklmnopqrstuvwxyz';
        await withAdminClient(pool, (client) =>
          client.query('update sessions set note = $1 where id = $2', [
            `采集器 password: ${secret}`,
            bare.sessionId,
          ]),
        );
        const masked = (await listed(bare.sessionId))?.sessionNote;
        expect(masked).toContain('[redacted]');
        expect(masked).not.toContain(secret.slice(0, 12));
      });
    });

    describe('liveness', () => {
      it('marks a silent enabled instance lost; a new announce restores it to enabled (has links)', async () => {
        await withWorkspace(
          pool,
          {
            workspaceId: '00000000-0000-0000-0000-000000000000',
            principalId: '00000000-0000-0000-0000-000000000000',
          },
          (client) =>
            client.query(
              `update gate_instances set last_seen_at = now() - interval '1 hour' where gate_id = $1`,
              [GATE_ID],
            ),
          { skipRoleSwitch: true },
        );
        const { markLostGateInstances } = await import('../gates/index.js');
        const lost = await withWorkspace(
          pool,
          {
            workspaceId: '00000000-0000-0000-0000-000000000000',
            principalId: '00000000-0000-0000-0000-000000000000',
          },
          (client) => markLostGateInstances(client, 180),
          { skipRoleSwitch: true },
        );
        expect(lost).toEqual([GATE_ID]);
        const instance = await callAsAdmin<GateInstanceWire>('get_gate_instance', {
          gateId: GATE_ID,
        });
        expect(instance.status).toBe('lost');
        const back = await announce(announceBody);
        expect(back.json().result.status).toBe('enabled');
      });

      it('a lost instance with no links returns to the status it had (enabled), not to discovered (review finding)', async () => {
        const LONER = 'fixture-loner-gate';
        await announce({ ...announceBody, gateId: LONER, endpoint: 'http://127.0.0.1:2' });
        await callAsAdmin('update_gate_instance', { gateId: LONER, status: 'enabled' });
        const admin0 = {
          workspaceId: '00000000-0000-0000-0000-000000000000',
          principalId: '00000000-0000-0000-0000-000000000000',
        };
        await withWorkspace(
          pool,
          admin0,
          (client) =>
            client.query(
              `update gate_instances set last_seen_at = now() - interval '1 hour' where gate_id = $1`,
              [LONER],
            ),
          { skipRoleSwitch: true },
        );
        const { markLostGateInstances } = await import('../gates/index.js');
        await withWorkspace(pool, admin0, (client) => markLostGateInstances(client, 180), {
          skipRoleSwitch: true,
        });
        expect(
          (await callAsAdmin<GateInstanceWire>('get_gate_instance', { gateId: LONER })).status,
        ).toBe('lost');
        const back = await announce({
          ...announceBody,
          gateId: LONER,
          endpoint: 'http://127.0.0.1:2',
        });
        expect(back.json().result.status).toBe('enabled');
      });
    });

    // -----------------------------------------------------------------------------------------
    // Production incident 2026-09-26 consistency check: capability-reachability.ts's own
    // `computeCapabilityReachability`/`operationReachability` must never disagree with real
    // enforcement about whether this member's entry agent can call a given Operation — the root
    // cause of the incident was exactly this file's reachability read model never consulting the
    // connector deny list at all. One platform-linked gate with two published observe Operations
    // (`consistency.op_a`/`consistency.op_b`), a member with a grant on it, and a real fake gate
    // server behind it (so the "nothing blocks it" case gets a genuine successful call, not a
    // network-layer guess) — every blocking layer in turn, then restored before the next.
    // -----------------------------------------------------------------------------------------
    describe('capability-reachability / enforcement consistency across every blocking layer', () => {
      const CONSISTENCY_CONNECTOR = 'consistency-fixture';
      const CONSISTENCY_GATE_ID = 'consistency-fixture-gate';
      const CONSISTENCY_TOKEN = 'consistency-fixture-gate-token-0123456789abcdef';
      const OP_A: Operation = {
        name: 'consistency.op_a',
        binding: { kind: 'http', method: 'GET', path: '/op-a' },
        params_schema: {},
        mode: 'observe',
        blast_radius: 'low',
        reversibility: false,
        auto_approvable: true,
        await_decision: false,
        reads: [],
        writes: [],
      };
      const OP_B: Operation = {
        name: 'consistency.op_b',
        binding: { kind: 'http', method: 'GET', path: '/op-b' },
        params_schema: {},
        mode: 'observe',
        blast_radius: 'low',
        reversibility: false,
        auto_approvable: true,
        await_decision: false,
        reads: [],
        writes: [],
      };

      class ConsistencyTransport implements Transport {
        readonly kind = 'http' as const;
        async invoke(operation: Operation): Promise<TransportInvokeResult> {
          return { data: { ok: true, operation: operation.name } };
        }
      }

      let fakeGateApp: FastifyInstance;
      let cWorkspaceId: string;
      let cOwnerId: string;
      let cMemberId: string;
      let cGatekeeperId: string;
      let cGrantId: string;
      let cEndpoint: string;

      function humanCallerFor(
        inWorkspaceId: string,
        principalId: string,
        role: Role,
      ): ResolvedCaller {
        return {
          channel: 'human',
          principal: {
            workspaceId: inWorkspaceId,
            id: principalId,
            kind: 'human',
            role,
            displayName: null,
          },
          session: {
            workspaceId: inWorkspaceId,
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

      async function reachForMember() {
        return withWorkspace(
          pool,
          { workspaceId: cWorkspaceId, principalId: cMemberId },
          (client) => computeCapabilityReachability(client, cWorkspaceId, cMemberId),
        );
      }

      function observeAsMember(operationName: string): Promise<unknown> {
        return dispatchCapability(
          { pool },
          humanCallerFor(cWorkspaceId, cMemberId, 'member'),
          'observe_operation',
          {
            gatekeeperId: cGatekeeperId,
            operation: operationName,
            params: {},
          },
        );
      }

      beforeAll(async () => {
        const gate = new GatekeeperBase({
          manifest: [OP_A, OP_B],
          transport: new ConsistencyTransport(),
          credentialResolver: { resolve: async () => ({}) },
          idempotencyStore: new InMemoryIdempotencyStore(),
        });
        fakeGateApp = createGatekeeperServer({ gate, token: CONSISTENCY_TOKEN });
        await fakeGateApp.listen({ port: 0, host: '127.0.0.1' });
        const address = fakeGateApp.server.address() as AddressInfo;
        const endpoint = `http://127.0.0.1:${address.port}`;
        cEndpoint = endpoint;

        // Announce + enable directly through `application/gates/store.ts` — same effect as a real
        // packaged gate's heartbeat plus an administrator's `update_gate_instance`, without needing the
        // `/internal/gates/announce` HTTP route this file's own `announce()` helper exercises
        // elsewhere (already covered by the `announce` describe block above).
        await withPlatform(pool, { userId: admin.id }, (client) =>
          upsertAnnouncement(
            client,
            {
              gateId: CONSISTENCY_GATE_ID,
              connector: CONSISTENCY_CONNECTOR,
              transportKind: 'http',
              endpoint,
              operations: [OP_A, OP_B],
            },
            'gate',
          ),
        );
        await callAsAdmin('update_gate_instance', {
          gateId: CONSISTENCY_GATE_ID,
          status: 'enabled',
        });

        const created = await createWorkspaceWithOwner(pool, {
          name: 'consistency-fixture-workspace',
          owner: { userId: admin.id, displayName: 'Consistency Owner' },
          ontologyDir: ONTOLOGY_DIR,
        });
        cWorkspaceId = created.workspaceId;
        cOwnerId = created.ownerPrincipalId;
        cMemberId = randomUUID();
        await withWorkspace(
          pool,
          { workspaceId: cWorkspaceId, principalId: cMemberId },
          async (client) => {
            await client.query(
              `insert into principals (workspace_id, id, kind, role, display_name)
               values ($1, $2, 'human', 'member', 'consistency-member')`,
              [cWorkspaceId, cMemberId],
            );
          },
          { skipRoleSwitch: true },
        );

        const enabled = await previewThenEnable(
          CONSISTENCY_GATE_ID,
          humanCallerFor(cWorkspaceId, cOwnerId, 'owner'),
        );
        cGatekeeperId = enabled.gatekeeperId;

        const grant = await withWorkspace(
          pool,
          { workspaceId: cWorkspaceId, principalId: cOwnerId },
          (client) =>
            grantCapability(client, cWorkspaceId, {
              principalId: cMemberId,
              resourceType: 'gatekeeper',
              resourceId: cGatekeeperId,
              grantedBy: cOwnerId,
            }),
        );
        cGrantId = grant.id;

        // Module-level singleton (`request-action-handler.ts`) — harmless for every earlier test in
        // this file: each of them is refused by `assertOperationEnabled` (the connector deny-list
        // check) before ever reaching `requireDeps()`, so none of them depend on it being unwired.
        const gatekeeperClient = new HttpGatekeeperClient({ token: CONSISTENCY_TOKEN });
        const adminWithTransaction = createAdminWithTransaction(pool);
        setRequestActionDeps({
          gatekeeperClient,
          drainer: new ApprovalDrainer({
            executor: createGatekeeperActionExecutor({
              gatekeeperClient,
              withTransaction: adminWithTransaction,
            }),
            withTransaction: adminWithTransaction,
          }),
        });
      }, 60_000);

      afterAll(async () => {
        await fakeGateApp?.close();
      });

      it('no blocking layer: reachability says direct for both Operations, and a real call to each succeeds', async () => {
        const reach = await reachForMember();
        expect(operationReachability(reach, cGatekeeperId, 'observe', OP_A.name)).toEqual({
          status: 'direct',
        });
        expect(operationReachability(reach, cGatekeeperId, 'observe', OP_B.name)).toEqual({
          status: 'direct',
        });

        await expect(observeAsMember(OP_A.name)).resolves.toBeDefined();
        await expect(observeAsMember(OP_B.name)).resolves.toBeDefined();
      });

      it('connector deny list disables one Operation: reachability flags exactly that one as disabled_by_platform (the gate itself stays direct); enforcement refuses only that one', async () => {
        await callAsAdmin('set_connector_mode', {
          name: CONSISTENCY_CONNECTOR,
          disabledOperations: [OP_B.name],
        });
        try {
          const reach = await reachForMember();
          const gate = reach.gates.find((g) => g.gateId === cGatekeeperId);
          expect(gate?.status).toBe('direct');
          expect(gate?.disabledOperations).toEqual([OP_B.name]);
          expect(operationReachability(reach, cGatekeeperId, 'observe', OP_A.name)).toEqual({
            status: 'direct',
          });
          expect(operationReachability(reach, cGatekeeperId, 'observe', OP_B.name)).toEqual({
            status: 'unreachable',
            reason: 'disabled_by_platform',
          });

          await expect(observeAsMember(OP_A.name)).resolves.toBeDefined();
          await expect(observeAsMember(OP_B.name)).rejects.toMatchObject({
            message: expect.stringContaining('operation_disabled'),
          });
          // `request_action` checks the same cut-off for every mode (`assertOperationEnabled`).
          const viaRequest = { gatekeeperId: cGatekeeperId, operation: OP_B.name, params: {} };
          await expect(
            dispatchCapability(
              { pool },
              humanCallerFor(cWorkspaceId, cMemberId, 'member'),
              'request_action',
              viaRequest,
            ),
          ).rejects.toMatchObject({ message: expect.stringContaining('operation_disabled') });

          // Legacy 220: each refusal is in the audit log as a gate's would be — the call, its
          // params copy, the code and status the member got, and which platform cut-off applied.
          for (const capability of ['observe_operation', 'request_action']) {
            const rows = await withWorkspace(
              pool,
              { workspaceId: cWorkspaceId, principalId: cOwnerId },
              (client) =>
                queryAudit(client, cWorkspaceId, {
                  actorPrincipalId: cMemberId,
                  action: capability,
                  resourceType: 'gatekeeper',
                  resourceId: cGatekeeperId,
                }),
            );
            const refused = rows.filter(
              (row) => (row.payload as { outcome?: string }).outcome === 'refused',
            );
            expect(refused).toHaveLength(1);
            expect(refused[0]?.payload).toMatchObject({
              channel: 'human',
              onBehalfOf: cMemberId,
              params: viaRequest,
              outcome: 'refused',
              refusal: {
                code: 'operation_disabled',
                status: 403,
                operation: OP_B.name,
                cutoff: 'connector_deny_list',
              },
            });
          }

          // The owner's gate view leaves the denied one out and counts what it lists; a deny list
          // is not a suspension, so there is no platformSuspension (legacy 674, review #493).
          const shown = (await dispatchCapability(
            { pool },
            humanCallerFor(cWorkspaceId, cOwnerId, 'owner'),
            'get_gatekeeper',
            { gatekeeperId: cGatekeeperId },
          )) as { operations: { name: string }[]; operationCount: number };
          const shownNames = shown.operations.map((op) => op.name);
          expect(shownNames).toContain(OP_A.name);
          expect(shownNames).not.toContain(OP_B.name);
          expect(shown.operationCount).toBe(shown.operations.length);
          expect(shown).not.toHaveProperty('platformSuspension');
        } finally {
          await callAsAdmin('set_connector_mode', {
            name: CONSISTENCY_CONNECTOR,
            disabledOperations: [],
          });
        }
      });

      it('connector deny list disables every published Operation: the gate itself is disabled_by_platform; enforcement refuses both', async () => {
        await callAsAdmin('set_connector_mode', {
          name: CONSISTENCY_CONNECTOR,
          disabledOperations: [OP_A.name, OP_B.name],
        });
        try {
          const reach = await reachForMember();
          const gate = reach.gates.find((g) => g.gateId === cGatekeeperId);
          expect(gate?.status).toBe('unreachable');
          expect(gate?.reason).toBe('disabled_by_platform');
          expect(operationReachability(reach, cGatekeeperId, 'observe', OP_A.name)).toEqual({
            status: 'unreachable',
            reason: 'disabled_by_platform',
          });
          expect(operationReachability(reach, cGatekeeperId, 'observe', OP_B.name)).toEqual({
            status: 'unreachable',
            reason: 'disabled_by_platform',
          });

          await expect(observeAsMember(OP_A.name)).rejects.toMatchObject({
            message: expect.stringContaining('operation_disabled'),
          });
          await expect(observeAsMember(OP_B.name)).rejects.toMatchObject({
            message: expect.stringContaining('operation_disabled'),
          });
        } finally {
          await callAsAdmin('set_connector_mode', {
            name: CONSISTENCY_CONNECTOR,
            disabledOperations: [],
          });
        }
      });

      // -------------------------------------------------------------------------------------
      // Design doc §11 "门上的观察" (decision D4 revoked 2026-09-27 — "只读调用不需要授权"): the
      // entry agent's reachability and Handle-channel enforcement must agree for a member with no
      // Grant at all. Enforcement is exercised through the member's own entry Handle — its scope is
      // exactly `reach.parentAuthority`, the scope `ensureEntryHandle` would mint right now — and a
      // Worker-shaped Handle (`request_action`, gate scope naming some other gate). Since leftover
      // 97 the human channel (the member reading from the console) needs no Grant either, and is
      // pinned alongside; leftover 98 adds a Worker delegated from that same entry scope.
      // -------------------------------------------------------------------------------------

      function handleCaller(scope: CapabilityScope): ResolvedCaller {
        const now = Math.floor(Date.now() / 1000);
        return {
          channel: 'handle',
          claims: {
            ws: cWorkspaceId,
            sid: randomUUID(),
            obo: cMemberId,
            scope,
            jti: randomUUID(),
            iat: now,
            exp: now + 600,
          },
        };
      }

      const workerShapedScope = (): CapabilityScope => ({
        capabilities: ['request_action', 'list_allowed_operations'],
        resources: { gatekeeper: [randomUUID()] },
      });

      function observeViaEntryHandle(
        reach: CapabilityReachability,
        operationName: string,
      ): Promise<unknown> {
        return dispatchCapability(
          { pool },
          handleCaller(reach.parentAuthority),
          'observe_operation',
          {
            gatekeeperId: cGatekeeperId,
            operation: operationName,
            params: {},
          },
        );
      }

      function observeViaWorkerHandle(operationName: string): Promise<unknown> {
        return dispatchCapability({ pool }, handleCaller(workerShapedScope()), 'request_action', {
          gatekeeperId: cGatekeeperId,
          operation: operationName,
          params: {},
        });
      }

      async function projectedOperationNames(reach: CapabilityReachability): Promise<string[]> {
        const result = (await dispatchCapability(
          { pool },
          handleCaller(reach.parentAuthority),
          'list_allowed_operations',
          {},
        )) as { items: { gatekeeperId: string; name: string }[] };
        return result.items
          .filter((item) => item.gatekeeperId === cGatekeeperId)
          .map((item) => item.name)
          .sort();
      }

      async function memberObserveAuditCount(): Promise<number> {
        const rows = await withWorkspace(
          pool,
          { workspaceId: cWorkspaceId, principalId: cOwnerId },
          (client) =>
            queryAudit(client, cWorkspaceId, {
              actorPrincipalId: cMemberId,
              action: 'observe_operation',
              resourceType: 'gatekeeper',
              resourceId: cGatekeeperId,
              limit: 1000,
            }),
        );
        return rows.length;
      }

      async function withGrantRevoked(fn: () => Promise<void>): Promise<void> {
        await withWorkspace(pool, { workspaceId: cWorkspaceId, principalId: cOwnerId }, (client) =>
          revokeCapabilityGrant(client, cWorkspaceId, cGrantId),
        );
        try {
          await fn();
        } finally {
          const restored = await withWorkspace(
            pool,
            { workspaceId: cWorkspaceId, principalId: cOwnerId },
            (client) =>
              grantCapability(client, cWorkspaceId, {
                principalId: cMemberId,
                resourceType: 'gatekeeper',
                resourceId: cGatekeeperId,
                grantedBy: cOwnerId,
              }),
          );
          cGrantId = restored.id;
        }
      }

      async function withProfileExclusion(fn: () => Promise<void>): Promise<void> {
        await dispatchCapability(
          { pool },
          humanCallerFor(cWorkspaceId, cMemberId, 'member'),
          'set_agent_profile',
          { excludedGatekeepers: [cGatekeeperId] },
        );
        try {
          await fn();
        } finally {
          await dispatchCapability(
            { pool },
            humanCallerFor(cWorkspaceId, cMemberId, 'member'),
            'set_agent_profile',
            { excludedGatekeepers: [] },
          );
        }
      }

      async function withPolicyCap(fn: () => Promise<void>): Promise<void> {
        await dispatchCapability(
          { pool },
          humanCallerFor(cWorkspaceId, cOwnerId, 'owner'),
          'set_agent_policy',
          { allowedGatekeepers: [randomUUID()] },
        );
        try {
          await fn();
        } finally {
          await dispatchCapability(
            { pool },
            humanCallerFor(cWorkspaceId, cOwnerId, 'owner'),
            'set_agent_policy',
            { allowedGatekeepers: [] },
          );
        }
      }

      it('no Grant: reachability says direct, and the member’s entry Handle, a Worker-shaped Handle and the member on the human channel all observe (audited)', async () => {
        await withGrantRevoked(async () => {
          const reach = await reachForMember();
          const gate = reach.gates.find((g) => g.gateId === cGatekeeperId);
          expect(gate?.granted).toBe(false);
          expect(gate?.inEntryScope).toBe(false);
          expect(gate?.status).toBe('direct');
          expect(gate?.reason).toBeUndefined();
          expect(reach.parentAuthority.resources.gatekeeper ?? []).not.toContain(cGatekeeperId);
          for (const op of [OP_A.name, OP_B.name]) {
            expect(operationReachability(reach, cGatekeeperId, 'observe', op)).toEqual({
              status: 'direct',
            });
          }

          const before = await memberObserveAuditCount();
          await expect(observeViaEntryHandle(reach, OP_A.name)).resolves.toMatchObject({
            status: 'ok',
          });
          expect(await memberObserveAuditCount()).toBe(before + 1);
          await expect(observeViaWorkerHandle(OP_B.name)).resolves.toMatchObject({
            status: 'ok',
          });
          expect(await projectedOperationNames(reach)).toEqual([OP_A.name, OP_B.name].sort());

          // Human channel (the member reading from the console, a non-owner with no Grant) —
          // leftover 97: allowed, and audited exactly like the Handle-channel call above.
          const beforeHuman = await memberObserveAuditCount();
          await expect(observeAsMember(OP_A.name)).resolves.toMatchObject({ status: 'ok' });
          expect(await memberObserveAuditCount()).toBe(beforeHuman + 1);
        });
      });

      // Leftover 98 (b): a Worker the ungranted member's entry agent delegates to. Its Handle scope
      // is what `invoke_worker` would mint from that entry scope (`computeChildHandleScope`, the
      // WorkerDefinition default capabilities, declaring this gate): it reads the gate through
      // `observe_operation` — the capability worker mode now routes observe-class tools to —
      // audited; it carries no execute authority for the gate, so its execute path is refused
      // exactly as before (no `request_action` in scope; declaring it rejects the delegation).
      it('no Grant: a Worker delegated by the member’s entry agent observes the gate (audited), and its execute path stays refused', async () => {
        await withGrantRevoked(async () => {
          const reach = await reachForMember();
          const childScope = computeChildHandleScope({
            parentAuthority: reach.parentAuthority,
            declaredCapabilities: defaultWorkerCapabilities(WORKER_CEILING_CAPABILITIES),
            declaredGates: [cGatekeeperId],
          });
          expect(childScope.capabilities).toContain('observe_operation');
          expect(childScope.capabilities).not.toContain('request_action');
          expect(childScope.resources.gatekeeper ?? []).not.toContain(cGatekeeperId);

          const before = await memberObserveAuditCount();
          await expect(
            dispatchCapability({ pool }, handleCaller(childScope), 'observe_operation', {
              gatekeeperId: cGatekeeperId,
              operation: OP_B.name,
              params: {},
            }),
          ).resolves.toMatchObject({ status: 'ok' });
          expect(await memberObserveAuditCount()).toBe(before + 1);

          await expect(
            dispatchCapability({ pool }, handleCaller(childScope), 'request_action', {
              gatekeeperId: cGatekeeperId,
              operation: OP_B.name,
              params: {},
            }),
          ).rejects.toBeInstanceOf(ForbiddenError);
          expect(() =>
            computeChildHandleScope({
              parentAuthority: reach.parentAuthority,
              declaredCapabilities: [
                ...defaultWorkerCapabilities(WORKER_CEILING_CAPABILITIES),
                'request_action',
              ],
              declaredGates: [cGatekeeperId],
            }),
          ).toThrow(InvokeWorkerAttenuationError);
        });
      });

      // Leftover 98 (a): My Agent now offers a gate the member may read without a Grant
      // (`availableGatekeepers`, granted:false) so they can exclude it; the execute set
      // (`effective.enabledGatekeepers`) never gains it either way.
      it('no Grant: My Agent offers the readable gate as granted:false / in use, never in the execute set', async () => {
        await withGrantRevoked(async () => {
          const profile = (await dispatchCapability(
            { pool },
            humanCallerFor(cWorkspaceId, cMemberId, 'member'),
            'get_agent_profile',
            {},
          )) as AgentProfileWire;
          expect(
            profile.availableGatekeepers.find((g) => g.gatekeeperId === cGatekeeperId),
          ).toEqual({ gatekeeperId: cGatekeeperId, granted: false, inUse: true });
          expect(profile.effective.enabledGatekeepers).not.toContain(cGatekeeperId);
        });
        // With the Grant back in place the same gate is offered as granted, and is in the
        // execute set.
        const granted = (await dispatchCapability(
          { pool },
          humanCallerFor(cWorkspaceId, cMemberId, 'member'),
          'get_agent_profile',
          {},
        )) as AgentProfileWire;
        expect(granted.availableGatekeepers.find((g) => g.gatekeeperId === cGatekeeperId)).toEqual({
          gatekeeperId: cGatekeeperId,
          granted: true,
          inUse: true,
        });
        expect(granted.effective.enabledGatekeepers).toContain(cGatekeeperId);
      });

      // Legacy 200 (kernel half): a gate the workspace enabled from the catalog shows its
      // instance's stored health (kept by the gate's announcements, the value
      // `list_available_gate_instances` shows) — My Agent never probes it.
      it('legacy 200: with includeGateHealth a catalog gate on My Agent carries its instance’s stored health, never a probe', async () => {
        let probes = 0;
        setGatekeeperReadHandlerDeps({
          gatekeeperClient: {
            health: async () => {
              probes += 1;
              return { status: 'ok' };
            },
          } as unknown as GatekeeperClient,
        });
        await withPlatform(pool, { userId: admin.id }, (client) =>
          recordGateInstanceCheck(client, CONSISTENCY_GATE_ID, 'unauthorized'),
        );
        try {
          const profile = (await dispatchCapability(
            { pool },
            humanCallerFor(cWorkspaceId, cMemberId, 'member'),
            'get_agent_profile',
            { includeGateHealth: true },
          )) as AgentProfileWire;
          expect(
            profile.availableGatekeepers.find((g) => g.gatekeeperId === cGatekeeperId)?.health,
          ).toBe('unauthorized');

          await withPlatform(pool, { userId: admin.id }, (client) =>
            recordGateInstanceCheck(client, CONSISTENCY_GATE_ID, 'unknown'),
          );
          const unseen = (await dispatchCapability(
            { pool },
            humanCallerFor(cWorkspaceId, cMemberId, 'member'),
            'get_agent_profile',
            { includeGateHealth: true },
          )) as AgentProfileWire;
          expect(
            unseen.availableGatekeepers.find((g) => g.gatekeeperId === cGatekeeperId)?.health,
          ).toBe('unknown');
          expect(probes).toBe(0);
        } finally {
          setGatekeeperReadHandlerDeps({});
          await withPlatform(pool, { userId: admin.id }, (client) =>
            recordGateInstanceCheck(client, CONSISTENCY_GATE_ID, 'ok'),
          );
        }
      });

      it('no Grant + excluded on My Agent: My Agent still offers it (not in use), reachability says excluded_by_profile, and every Handle path — entry, Worker-shaped, delegated Worker — refuses and projects nothing', async () => {
        await withGrantRevoked(() =>
          withProfileExclusion(async () => {
            const profile = (await dispatchCapability(
              { pool },
              humanCallerFor(cWorkspaceId, cMemberId, 'member'),
              'get_agent_profile',
              {},
            )) as AgentProfileWire;
            expect(profile.excludedGatekeepers).toEqual([cGatekeeperId]);
            expect(
              profile.availableGatekeepers.find((g) => g.gatekeeperId === cGatekeeperId),
            ).toEqual({ gatekeeperId: cGatekeeperId, granted: false, inUse: false });
            expect(profile.effective.enabledGatekeepers).not.toContain(cGatekeeperId);

            const reach = await reachForMember();
            const gate = reach.gates.find((g) => g.gateId === cGatekeeperId);
            expect(gate?.granted).toBe(false);
            expect(gate?.excludedByProfile).toBe(true);
            expect(gate?.status).toBe('unreachable');
            expect(gate?.reason).toBe('excluded_by_profile');
            expect(operationReachability(reach, cGatekeeperId, 'observe', OP_A.name)).toEqual({
              status: 'unreachable',
              reason: 'excluded_by_profile',
            });

            await expect(observeViaEntryHandle(reach, OP_A.name)).rejects.toThrow(
              /excluded_by_profile/,
            );
            await expect(observeViaWorkerHandle(OP_A.name)).rejects.toThrow(/excluded_by_profile/);
            const delegatedWorkerScope = computeChildHandleScope({
              parentAuthority: reach.parentAuthority,
              declaredCapabilities: defaultWorkerCapabilities(WORKER_CEILING_CAPABILITIES),
              declaredGates: [cGatekeeperId],
            });
            await expect(
              dispatchCapability(
                { pool },
                handleCaller(delegatedWorkerScope),
                'observe_operation',
                {
                  gatekeeperId: cGatekeeperId,
                  operation: OP_A.name,
                  params: {},
                },
              ),
            ).rejects.toThrow(/excluded_by_profile/);
            expect(await projectedOperationNames(reach)).toEqual([]);

            // The person's own console read is not their agent's setting (leftover 97).
            await expect(observeAsMember(OP_A.name)).resolves.toMatchObject({ status: 'ok' });
          }),
        );
      });

      it('no Grant + outside the AgentPolicy cap: reachability says excluded_by_policy, and both Handle paths refuse and project nothing', async () => {
        await withGrantRevoked(() =>
          withPolicyCap(async () => {
            const reach = await reachForMember();
            const gate = reach.gates.find((g) => g.gateId === cGatekeeperId);
            expect(gate?.granted).toBe(false);
            expect(gate?.excludedByPolicy).toBe(true);
            expect(gate?.status).toBe('unreachable');
            expect(gate?.reason).toBe('excluded_by_policy');
            expect(operationReachability(reach, cGatekeeperId, 'observe', OP_B.name)).toEqual({
              status: 'unreachable',
              reason: 'excluded_by_policy',
            });

            await expect(observeViaEntryHandle(reach, OP_B.name)).rejects.toThrow(
              /excluded_by_policy/,
            );
            await expect(observeViaWorkerHandle(OP_B.name)).rejects.toThrow(/excluded_by_policy/);
            expect(await projectedOperationNames(reach)).toEqual([]);
          }),
        );
      });

      // With the Grant in place: the same two exclusion layers also drop the gate from the entry
      // scope this member's next Handle would carry (execute authority), and are now refused per
      // call on the Handle channel too (the observe predicate reads them on every call).
      it('AgentPolicy cap excludes a granted gate: reachability says excluded_by_policy, the entry scope drops it, and a Handle observe is refused', async () => {
        await withPolicyCap(async () => {
          const reach = await reachForMember();
          const gate = reach.gates.find((g) => g.gateId === cGatekeeperId);
          expect(gate?.granted).toBe(true);
          expect(gate?.excludedByPolicy).toBe(true);
          expect(gate?.status).toBe('unreachable');
          expect(gate?.reason).toBe('excluded_by_policy');
          expect(reach.entryGatekeeperIds).not.toContain(cGatekeeperId);
          await expect(
            dispatchCapability(
              { pool },
              handleCaller({
                capabilities: ['observe_operation'],
                resources: { gatekeeper: [cGatekeeperId] },
              }),
              'observe_operation',
              { gatekeeperId: cGatekeeperId, operation: OP_A.name, params: {} },
            ),
          ).rejects.toThrow(/excluded_by_policy/);
        });
      });

      it('AgentProfile exclusion of a granted gate: reachability says excluded_by_profile, the entry scope drops it, and a Handle observe is refused', async () => {
        await withProfileExclusion(async () => {
          const reach = await reachForMember();
          const gate = reach.gates.find((g) => g.gateId === cGatekeeperId);
          expect(gate?.granted).toBe(true);
          expect(gate?.excludedByProfile).toBe(true);
          expect(gate?.status).toBe('unreachable');
          expect(gate?.reason).toBe('excluded_by_profile');
          expect(reach.entryGatekeeperIds).not.toContain(cGatekeeperId);
          await expect(
            dispatchCapability(
              { pool },
              handleCaller({
                capabilities: ['observe_operation'],
                resources: { gatekeeper: [cGatekeeperId] },
              }),
              'observe_operation',
              { gatekeeperId: cGatekeeperId, operation: OP_A.name, params: {} },
            ),
          ).rejects.toThrow(/excluded_by_profile/);
        });
      });

      // -------------------------------------------------------------------------------------
      // P0b (S10 W2; STATUS leftover 118 remainder ①): a gate a workspace connected itself has an
      // origin record the platform reads — and suspends. The suspension goes through the same
      // `operationPlatformStatus` predicate as the connector deny list above, so reachability and
      // enforcement agree on it the same way.
      // -------------------------------------------------------------------------------------
      describe('P0b: the platform suspends a gate a workspace connected itself', () => {
        const SELF_OP: Operation = {
          ...OP_A,
          name: 'selfconn.op',
          binding: { kind: 'http', method: 'GET', path: '/self' },
        };
        const selfSecrets = createGateConnectionSecrets(CONSISTENCY_TOKEN);
        let selfGateApp: FastifyInstance;
        let selfGatekeeperId: string;
        let selfEndpoint: string;

        /** The landing exactly as `create_connection` runs it, minus the network fetch. */
        async function landSelf(
          inWorkspaceId: string,
          ownerId: string,
          endpoint: string,
          salt: string,
        ): Promise<string> {
          const landed = await withWorkspace(
            pool,
            { workspaceId: inWorkspaceId, principalId: ownerId },
            (client) =>
              landGatekeeper(
                client,
                inWorkspaceId,
                { id: ownerId, kind: 'human' },
                {
                  kind: 'self',
                  connector: 'http',
                  target: 'self-connected-system',
                  endpoint,
                  connectionSecretSalt: salt,
                  operations: [SELF_OP],
                },
              ),
          );
          return landed.gatekeeperId;
        }

        function observeSelf(): Promise<unknown> {
          return dispatchCapability(
            { pool },
            humanCallerFor(cWorkspaceId, cMemberId, 'member'),
            'observe_operation',
            { gatekeeperId: selfGatekeeperId, operation: SELF_OP.name, params: {} },
          );
        }

        beforeAll(async () => {
          const { secret, salt } = selfSecrets.mint(cWorkspaceId);
          const gate = new GatekeeperBase({
            manifest: [SELF_OP],
            transport: new ConsistencyTransport(),
            credentialResolver: { resolve: async () => ({}) },
            idempotencyStore: new InMemoryIdempotencyStore(),
          });
          selfGateApp = createGatekeeperServer({ gate, token: secret });
          await selfGateApp.listen({ port: 0, host: '127.0.0.1' });
          selfEndpoint = `http://127.0.0.1:${(selfGateApp.server.address() as AddressInfo).port}`;
          selfGatekeeperId = await landSelf(cWorkspaceId, cOwnerId, selfEndpoint, salt);
          // A self-connected gate is an owner-supplied address: the outbound guard (R-27) applies
          // to it, unlike to the catalog gate above — this loopback one is allowed explicitly.
          const gatekeeperClient = new HttpGatekeeperClient({
            token: CONSISTENCY_TOKEN,
            outboundTargetGuard: createOutboundTargetGuard({
              policy: { platformSubnets: [], allowHosts: ['127.0.0.1'] },
            }),
          });
          const adminWithTransaction = createAdminWithTransaction(pool);
          setRequestActionDeps({
            gatekeeperClient,
            drainer: new ApprovalDrainer({
              executor: createGatekeeperActionExecutor({
                gatekeeperClient,
                withTransaction: adminWithTransaction,
              }),
              withTransaction: adminWithTransaction,
            }),
          });
          await withWorkspace(pool, { workspaceId: cWorkspaceId, principalId: cOwnerId }, (c) =>
            publishOperation(c, cWorkspaceId, {
              gatekeeperId: selfGatekeeperId,
              name: SELF_OP.name,
            }),
          );
        });

        afterAll(async () => {
          await selfGateApp?.close();
        });

        it('the platform lists it with its origin, and its connector counts it', async () => {
          const listed = await callAsAdmin<ListEnvelope<SelfConnectionWire>>(
            'list_self_connections',
            { workspaceId: cWorkspaceId },
          );
          expect(listed.items).toEqual([
            {
              workspaceId: cWorkspaceId,
              workspaceName: 'consistency-fixture-workspace',
              gatekeeperId: selfGatekeeperId,
              connector: 'http',
              target: 'self-connected-system',
              endpoint: selfEndpoint,
              connectedByName: 'Consistency Owner',
              connectedAt: expect.any(String),
              suspendedAt: null,
              suspendedByLogin: null,
              suspensionReason: null,
              catalogGateId: null,
            },
          ]);
          const connectors = await callAsAdmin<ListEnvelope<ConnectorWire>>('list_connectors');
          const http = connectors.items.find((c) => c.name === 'http');
          expect(http?.selfConnectionCount).toBeGreaterThanOrEqual(1);
          expect(http?.suspendedSelfConnectionCount).toBe(0);
        });

        // Legacy 813: My Agent offering both kinds of gate at once — the catalog gate (granted)
        // keeps its instance's stored health and is never called; the self-connected one (an
        // Operation anyone may observe) carries its probe, made once, with its own connection
        // credential.
        it('legacy 813: with includeGateHealth the catalog gate keeps its stored health and only the self-connected gate is probed, once', async () => {
          const probed: Parameters<GatekeeperClient['health']>[0][] = [];
          setGatekeeperReadHandlerDeps({
            gatekeeperClient: {
              health: async (target: Parameters<GatekeeperClient['health']>[0]) => {
                probed.push(target);
                return { status: 'ok' };
              },
            } as unknown as GatekeeperClient,
          });
          await withPlatform(pool, { userId: admin.id }, (client) =>
            recordGateInstanceCheck(client, CONSISTENCY_GATE_ID, 'unauthorized'),
          );
          try {
            const profile = (await dispatchCapability(
              { pool },
              humanCallerFor(cWorkspaceId, cMemberId, 'member'),
              'get_agent_profile',
              { includeGateHealth: true },
            )) as AgentProfileWire;
            const healthOf = (gatekeeperId: string) =>
              profile.availableGatekeepers.find((g) => g.gatekeeperId === gatekeeperId)?.health;
            expect(healthOf(cGatekeeperId)).toBe('unauthorized');
            expect(healthOf(selfGatekeeperId)).toBe('ok');
            expect(probed).toEqual([
              {
                endpoint: selfEndpoint,
                endpointKey: expect.any(String),
                credential: {
                  kind: 'connection',
                  workspaceId: cWorkspaceId,
                  salt: expect.any(String),
                },
              },
            ]);
          } finally {
            setGatekeeperReadHandlerDeps({});
            await withPlatform(pool, { userId: admin.id }, (client) =>
              recordGateInstanceCheck(client, CONSISTENCY_GATE_ID, 'ok'),
            );
          }
        });

        // Legacy 253: the readiness read gives every gate the health My Agent gives it — the same
        // two sources, the same single probe of the self-connected gate — only when asked, and
        // changes no reachability for it.
        it('legacy 253: execution_readiness with includeGateHealth carries the catalog gate’s stored health and probes only the self-connected gate, once; without it nothing is probed', async () => {
          const probed: Parameters<GatekeeperClient['health']>[0][] = [];
          let answer: 'ok' | 'down' = 'down';
          setGatekeeperReadHandlerDeps({
            gatekeeperClient: {
              health: async (target: Parameters<GatekeeperClient['health']>[0]) => {
                probed.push(target);
                return { status: answer };
              },
            } as unknown as GatekeeperClient,
          });
          await withPlatform(pool, { userId: admin.id }, (client) =>
            recordGateInstanceCheck(client, CONSISTENCY_GATE_ID, 'unauthorized'),
          );
          const readiness = (params: Record<string, unknown>) =>
            dispatchCapability(
              { pool },
              humanCallerFor(cWorkspaceId, cMemberId, 'member'),
              'execution_readiness',
              params,
            ) as Promise<ExecutionReadinessWire>;
          try {
            const plain = await readiness({});
            expect(plain.gates.some((g) => 'health' in g)).toBe(false);
            expect(probed).toEqual([]);

            const withHealth = await readiness({ includeGateHealth: true });
            const gateOf = (gatekeeperId: string) =>
              withHealth.gates.find((g) => g.gateId === gatekeeperId);
            expect(gateOf(cGatekeeperId)?.health).toBe('unauthorized');
            // A gate that answers "down" reads unreachable, and its reachability is unchanged:
            // health is reported beside it, never folded into it.
            expect(gateOf(selfGatekeeperId)).toMatchObject({
              health: 'unreachable',
              status: plain.gates.find((g) => g.gateId === selfGatekeeperId)?.status,
            });
            // Only a gate the agent can reach is asked about; any other's reason says it all.
            for (const g of withHealth.gates) {
              expect('health' in g, g.name).toBe(g.status !== 'unreachable');
            }
            expect(withHealth.ready).toBe(plain.ready);
            expect(withHealth.missing).toEqual(plain.missing);
            expect(withHealth.gates.map(({ health: _health, ...rest }) => rest)).toEqual(
              plain.gates,
            );
            expect(probed).toEqual([
              {
                endpoint: selfEndpoint,
                endpointKey: expect.any(String),
                credential: {
                  kind: 'connection',
                  workspaceId: cWorkspaceId,
                  salt: expect.any(String),
                },
              },
            ]);
            expect(ExecutionReadinessWireSchema.parse(withHealth)).toEqual(withHealth);

            answer = 'ok';
            const up = await readiness({ includeGateHealth: true });
            expect(up.gates.find((g) => g.gateId === selfGatekeeperId)?.health).toBe('ok');
            expect(probed).toHaveLength(2);

            // Review of #1510 (#501 O2, #493 optional 2): a gate the agent cannot reach is not
            // asked about — neither the catalog gate's stored health nor a probe of the
            // self-connected one — while it is out of reach for a reason other than a suspension.
            await dispatchCapability(
              { pool },
              humanCallerFor(cWorkspaceId, cMemberId, 'member'),
              'set_agent_profile',
              { excludedGatekeepers: [cGatekeeperId, selfGatekeeperId] },
            );
            try {
              const excluded = await readiness({ includeGateHealth: true });
              for (const gatekeeperId of [cGatekeeperId, selfGatekeeperId]) {
                const shown = excluded.gates.find((g) => g.gateId === gatekeeperId);
                expect(shown, gatekeeperId).toMatchObject({
                  status: 'unreachable',
                  reason: 'excluded_by_profile',
                });
                expect(shown, gatekeeperId).not.toHaveProperty('health');
              }
              expect(probed).toHaveLength(2);
            } finally {
              await dispatchCapability(
                { pool },
                humanCallerFor(cWorkspaceId, cMemberId, 'member'),
                'set_agent_profile',
                { excludedGatekeepers: [] },
              );
            }
          } finally {
            setGatekeeperReadHandlerDeps({});
            await withPlatform(pool, { userId: admin.id }, (client) =>
              recordGateInstanceCheck(client, CONSISTENCY_GATE_ID, 'ok'),
            );
          }
        });

        it('suspended: every path refuses it as disabled by the platform, the workspace cannot lift it, and resuming restores it', async () => {
          await expect(observeSelf()).resolves.toBeDefined();
          const before = await reachForMember();
          expect(operationReachability(before, selfGatekeeperId, 'observe', SELF_OP.name)).toEqual({
            status: 'direct',
          });
          // An entry-agent Handle already issued in this workspace, minted the way the
          // set_connector_mode propagation test above does it: the suspension must reach it now,
          // not at its next natural re-issue.
          const entrySessionId = randomUUID();
          await withWorkspace(pool, { workspaceId: cWorkspaceId, principalId: cOwnerId }, (c) =>
            c.query(
              `insert into sessions (workspace_id, id, principal_id, kind, on_behalf_of, status)
               values ($1, $2, $3, 'entry', $3, 'ready')`,
              [cWorkspaceId, entrySessionId, cOwnerId],
            ),
          );
          const entryHandle = await withWorkspace(
            pool,
            { workspaceId: cWorkspaceId, principalId: cOwnerId },
            (c) =>
              issueHandle(c, {
                sessionId: entrySessionId,
                scope: {
                  capabilities: ['observe_operation'],
                  resources: { gatekeeper: [selfGatekeeperId] },
                },
                ttlSeconds: 3600,
                privateKey,
                basis: { kind: 'role', role: 'owner', credential: null },
              }),
          );
          const entryHandleRevokedAt = (): Promise<Date | null> =>
            withWorkspace(pool, { workspaceId: cWorkspaceId, principalId: cOwnerId }, async (c) => {
              const result = await c.query<{ revoked_at: Date | null }>(
                'select revoked_at from capability_handles where workspace_id = $1 and jti = $2',
                [cWorkspaceId, entryHandle.jti],
              );
              return result.rows[0]?.revoked_at ?? null;
            });
          expect(await entryHandleRevokedAt()).toBeNull();

          const suspended = await callAsAdmin<SelfConnectionWire>('suspend_self_connection', {
            workspaceId: cWorkspaceId,
            gatekeeperId: selfGatekeeperId,
            reason: 'under review',
          });
          try {
            expect(suspended).toMatchObject({
              gatekeeperId: selfGatekeeperId,
              suspendedAt: expect.any(String),
              suspendedByLogin: admin.login,
              suspensionReason: 'under review',
            });

            // The workspace's entry Handles are re-issued, with a platform audit row saying why.
            expect(await entryHandleRevokedAt()).not.toBeNull();
            const revocations = await withAdminClient(pool, (c) =>
              c.query<{ payload: Record<string, unknown> }>(
                `select payload from audit_records
                  where action = 'self_connection.entry_handles_revoked' and workspace_id is null
                    and resource_id = $1 order by created_at`,
                [selfGatekeeperId],
              ),
            );
            expect(revocations.rows.at(-1)?.payload).toMatchObject({
              workspaceId: cWorkspaceId,
              suspended: true,
            });

            // Enforcement and reachability: the shared predicate, so they agree — on
            // `observe_operation` and on `request_action`, whose check also guards the execute path.
            await expect(observeSelf()).rejects.toMatchObject({
              message: expect.stringMatching(/operation_disabled: .*connection to it is suspended/),
            });
            await expect(
              dispatchCapability(
                { pool },
                humanCallerFor(cWorkspaceId, cMemberId, 'member'),
                'request_action',
                { gatekeeperId: selfGatekeeperId, operation: SELF_OP.name, params: {} },
              ),
            ).rejects.toMatchObject({
              message: expect.stringMatching(/operation_disabled: .*connection to it is suspended/),
            });
            const reach = await reachForMember();
            const gate = reach.gates.find((g) => g.gateId === selfGatekeeperId);
            expect(gate?.status).toBe('unreachable');
            // Legacy 675: said as the platform's suspension, not as the connector deny list.
            expect(gate?.reason).toBe('suspended_by_platform');
            expect(gate?.platformSuspended).toBe(true);
            expect(operationReachability(reach, selfGatekeeperId, 'observe', SELF_OP.name)).toEqual(
              { status: 'unreachable', reason: 'suspended_by_platform' },
            );
            // The readiness read says it too, and never probes a suspended gate for its health.
            const probedWhileSuspended: unknown[] = [];
            setGatekeeperReadHandlerDeps({
              gatekeeperClient: {
                health: async (target: unknown) => {
                  probedWhileSuspended.push(target);
                  return { status: 'ok' };
                },
              } as unknown as GatekeeperClient,
            });
            try {
              const readiness = (await dispatchCapability(
                { pool },
                humanCallerFor(cWorkspaceId, cMemberId, 'member'),
                'execution_readiness',
                { includeGateHealth: true },
              )) as ExecutionReadinessWire;
              const shown = readiness.gates.find((g) => g.gateId === selfGatekeeperId);
              expect(shown).toMatchObject({
                status: 'unreachable',
                reason: 'suspended_by_platform',
              });
              expect(shown).not.toHaveProperty('health');
              expect(readiness.missing).toContainEqual({
                code: 'suspended_by_platform',
                gateId: selfGatekeeperId,
              });
              expect(readiness.missing).not.toContainEqual({
                code: 'disabled_by_platform',
                gateId: selfGatekeeperId,
              });
              // Legacy 872 (review of #1510, #501 O1): My Agent does not probe it either — here
              // granted, so it is still offered — nor does its details read: no old "ok" stands
              // next to the suspension.
              const selfGrant = await withWorkspace(
                pool,
                { workspaceId: cWorkspaceId, principalId: cOwnerId },
                (client) =>
                  grantCapability(client, cWorkspaceId, {
                    principalId: cMemberId,
                    resourceType: 'gatekeeper',
                    resourceId: selfGatekeeperId,
                    grantedBy: cOwnerId,
                  }),
              );
              try {
                const profile = (await dispatchCapability(
                  { pool },
                  humanCallerFor(cWorkspaceId, cMemberId, 'member'),
                  'get_agent_profile',
                  { includeGateHealth: true },
                )) as AgentProfileWire;
                const offered = profile.availableGatekeepers.find(
                  (g) => g.gatekeeperId === selfGatekeeperId,
                );
                expect(offered).toMatchObject({ granted: true });
                expect(offered).not.toHaveProperty('health');
              } finally {
                await withWorkspace(
                  pool,
                  { workspaceId: cWorkspaceId, principalId: cOwnerId },
                  (client) => revokeCapabilityGrant(client, cWorkspaceId, selfGrant.id),
                );
              }
              const detail = await dispatchCapability(
                { pool },
                humanCallerFor(cWorkspaceId, cOwnerId, 'owner'),
                'get_gatekeeper',
                { gatekeeperId: selfGatekeeperId },
              );
              expect(detail).not.toHaveProperty('health');
              expect(detail).not.toHaveProperty('operationDigestCheck');
              expect(GatekeeperDetailWireSchema.parse(detail)).toEqual(detail);
              expect(probedWhileSuspended).toEqual([]);
            } finally {
              setGatekeeperReadHandlerDeps({});
            }
            // Legacy 674: the owner's own read says it is the platform's suspension, when and why
            // — never who — and still lists what is kept.
            const shownSuspended = await dispatchCapability(
              { pool },
              humanCallerFor(cWorkspaceId, cOwnerId, 'owner'),
              'get_gatekeeper',
              { gatekeeperId: selfGatekeeperId },
            );
            expect(shownSuspended).toMatchObject({
              platformSuspension: { suspendedAt: suspended.suspendedAt, reason: 'under review' },
              operations: expect.arrayContaining([expect.objectContaining({ name: SELF_OP.name })]),
            });
            const { operations: keptOperations, operationCount: keptCount } = shownSuspended as {
              operations: unknown[];
              operationCount: number;
            };
            expect(keptCount).toBe(keptOperations.length);
            expect(JSON.stringify(shownSuspended)).not.toContain(admin.login);
            const connectors = await callAsAdmin<ListEnvelope<ConnectorWire>>('list_connectors');
            expect(
              connectors.items.find((c) => c.name === 'http')?.suspendedSelfConnectionCount,
            ).toBe(1);

            // Nothing re-syncs it, and the kernel does not contact it on the workspace's behalf.
            const resync = await dispatchCapability(
              { pool },
              humanCallerFor(cWorkspaceId, cOwnerId, 'owner'),
              'preview_gatekeeper_resync',
              { gatekeeperId: selfGatekeeperId },
            ).catch((err: unknown) => err);
            expect(resync).toBeInstanceOf(GatekeeperLandingRefusedError);
            expect(resync).toMatchObject({ code: 'self_connection_suspended' });

            // RLS (core 0045): a workspace transaction can neither lift nor delete it.
            const lifted = await withWorkspace(
              pool,
              { workspaceId: cWorkspaceId, principalId: cOwnerId },
              async (c) => {
                const update = await c.query(
                  `update workspace_self_connections
                      set suspended_at = null, suspended_by_user_id = null, suspension_reason = null
                    where workspace_id = $1 and gatekeeper_object_id = $2`,
                  [cWorkspaceId, selfGatekeeperId],
                );
                const removed = await c.query(
                  'delete from workspace_self_connections where workspace_id = $1 and gatekeeper_object_id = $2',
                  [cWorkspaceId, selfGatekeeperId],
                );
                return {
                  updated: update.rowCount,
                  deleted: removed.rowCount,
                  row: await findSelfConnection(c, cWorkspaceId, selfGatekeeperId),
                };
              },
            );
            expect(lifted.updated).toBe(0);
            expect(lifted.deleted).toBe(0);
            expect(lifted.row?.suspendedAt).not.toBeNull();

            // Suspending again changes nothing.
            const again = await callAsAdmin<SelfConnectionWire>('suspend_self_connection', {
              workspaceId: cWorkspaceId,
              gatekeeperId: selfGatekeeperId,
              reason: 'another reason',
            });
            expect(again.suspendedAt).toBe(suspended.suspendedAt);
            expect(again.suspensionReason).toBe('under review');

            // Legacy 420: a reason is never refused (it stops a connection); it reads masked.
            await withAdminClient(pool, (c) =>
              c.query(
                `update workspace_self_connections set suspension_reason = $3
                  where workspace_id = $1 and gatekeeper_object_id = $2`,
                [
                  cWorkspaceId,
                  selfGatekeeperId,
                  'leaked PGPASSWORD=abcdefghijklmnopqrstuvwxyz0123',
                ],
              ),
            );
            const maskedList = await callAsAdmin<ListEnvelope<SelfConnectionWire>>(
              'list_self_connections',
              { workspaceId: cWorkspaceId },
            );
            expect(
              maskedList.items.find((item) => item.gatekeeperId === selfGatekeeperId)
                ?.suspensionReason,
            ).toBe('leaked PGPASSWORD=[redacted]');

            // The platform's own audit row carries what it was told.
            const audited = await withAdminClient(pool, (c) =>
              c.query<{ payload: { params?: Record<string, unknown> } }>(
                `select payload from audit_records
                  where action = 'suspend_self_connection' and workspace_id is null
                    and resource_id = $1 order by created_at`,
                [selfGatekeeperId],
              ),
            );
            expect(audited.rows[0]?.payload.params).toEqual({
              workspaceId: cWorkspaceId,
              gatekeeperId: selfGatekeeperId,
              reason: 'under review',
            });
          } finally {
            const resumed = await callAsAdmin<SelfConnectionWire>('resume_self_connection', {
              workspaceId: cWorkspaceId,
              gatekeeperId: selfGatekeeperId,
            });
            expect(resumed).toMatchObject({
              suspendedAt: null,
              suspendedByLogin: null,
              suspensionReason: null,
            });
          }
          await expect(observeSelf()).resolves.toBeDefined();
          const shownResumed = await dispatchCapability(
            { pool },
            humanCallerFor(cWorkspaceId, cOwnerId, 'owner'),
            'get_gatekeeper',
            { gatekeeperId: selfGatekeeperId },
          );
          expect(shownResumed).not.toHaveProperty('platformSuspension');
          const after = await reachForMember();
          expect(operationReachability(after, selfGatekeeperId, 'observe', SELF_OP.name)).toEqual({
            status: 'direct',
          });
        });

        it('a Gatekeeper with no self connection (a catalog link, or none at all) is self_connection_not_found', async () => {
          for (const gatekeeperId of [cGatekeeperId, randomUUID()]) {
            await expectPlatformError(
              () =>
                callAsAdmin('suspend_self_connection', { workspaceId: cWorkspaceId, gatekeeperId }),
              'self_connection_not_found',
            );
          }
        });

        it("one at a platform instance's address (connected before that was refused): flagged, never linked while suspended, converted to a catalog link once resumed", async () => {
          const other = await createWorkspaceWithOwner(pool, {
            name: 'p0b-legacy-self-connection',
            owner: { userId: admin.id, displayName: 'Legacy Owner' },
            ontologyDir: ONTOLOGY_DIR,
          });
          const ownerCaller = humanCallerFor(other.workspaceId, other.ownerPrincipalId, 'owner');
          // `create_connection` refuses this address now (leftover 36); the landing itself does
          // not, which is how a Gatekeeper from before that check looks after core 0045's backfill.
          const legacyId = await landSelf(
            other.workspaceId,
            other.ownerPrincipalId,
            cEndpoint,
            selfSecrets.mint(other.workspaceId).salt,
          );
          const listed = await callAsAdmin<ListEnvelope<SelfConnectionWire>>(
            'list_self_connections',
            { workspaceId: other.workspaceId },
          );
          expect(listed.items).toEqual([
            expect.objectContaining({
              gatekeeperId: legacyId,
              catalogGateId: CONSISTENCY_GATE_ID,
            }),
          ]);

          // Legacy 311: the digest the enables below name, previewed while nothing is suspended.
          const { manifestDigest } = (await dispatchCapability(
            { pool },
            ownerCaller,
            'preview_gate_instance_enable',
            { gateId: CONSISTENCY_GATE_ID },
          )) as PreviewGateInstanceEnableResultWire;
          await callAsAdmin('suspend_self_connection', {
            workspaceId: other.workspaceId,
            gatekeeperId: legacyId,
          });
          for (const capability of ['preview_gate_instance_enable', 'enable_gate_instance']) {
            const refused = await dispatchCapability({ pool }, ownerCaller, capability, {
              gateId: CONSISTENCY_GATE_ID,
              ...(capability === 'enable_gate_instance' ? { manifestDigest } : {}),
            }).catch((err: unknown) => err);
            expect(refused).toBeInstanceOf(GatekeeperLandingRefusedError);
            expect(refused).toMatchObject({
              code: 'self_connection_suspended',
              gatekeeperId: legacyId,
            });
          }

          await callAsAdmin('resume_self_connection', {
            workspaceId: other.workspaceId,
            gatekeeperId: legacyId,
          });
          const enabled = (await dispatchCapability({ pool }, ownerCaller, 'enable_gate_instance', {
            gateId: CONSISTENCY_GATE_ID,
            manifestDigest,
          })) as EnableGateInstanceResultWire;
          expect(enabled).toMatchObject({ gatekeeperId: legacyId, linkedExisting: true });
          const afterEnable = await callAsAdmin<ListEnvelope<SelfConnectionWire>>(
            'list_self_connections',
            { workspaceId: other.workspaceId },
          );
          expect(afterEnable.items).toEqual([]);
          const converted = await withWorkspace(
            pool,
            { workspaceId: other.workspaceId, principalId: other.ownerPrincipalId },
            (c) =>
              queryAudit(c, other.workspaceId, { action: 'gatekeeper.self_connection_linked' }),
          );
          expect(converted).toEqual([
            expect.objectContaining({
              resourceId: legacyId,
              payload: expect.objectContaining({
                gateId: CONSISTENCY_GATE_ID,
                connector: CONSISTENCY_CONNECTOR,
                selfConnection: expect.objectContaining({ connector: 'http', endpoint: cEndpoint }),
              }),
            }),
          ]);
        });

        it('a suspension committed while the enable is converting it: the enable is refused and rolls back, and a catalog link next to a suspended row still cuts the gate off (#620 review M1)', async () => {
          const other = await createWorkspaceWithOwner(pool, {
            name: 'p0b-suspend-during-enable',
            owner: { userId: admin.id, displayName: 'Racing Owner' },
            ontologyDir: ONTOLOGY_DIR,
          });
          const ownerCaller = humanCallerFor(other.workspaceId, other.ownerPrincipalId, 'owner');
          const legacyId = await landSelf(
            other.workspaceId,
            other.ownerPrincipalId,
            cEndpoint,
            selfSecrets.mint(other.workspaceId).salt,
          );

          // Legacy 311: the digest the enable names, previewed before the suspension starts.
          const { manifestDigest } = (await dispatchCapability(
            { pool },
            ownerCaller,
            'preview_gate_instance_enable',
            { gateId: CONSISTENCY_GATE_ID },
          )) as PreviewGateInstanceEnableResultWire;
          // The administrator's suspension, held open: its row lock makes the enable's delete wait
          // until it commits — after the enable's own "not suspended" check has already passed.
          const suspender = await pool.connect();
          let enable: Promise<unknown> | undefined;
          try {
            await suspender.query('begin');
            await suspender.query(
              `update workspace_self_connections set suspended_at = now(), suspended_by_user_id = $3
                where workspace_id = $1 and gatekeeper_object_id = $2`,
              [other.workspaceId, legacyId, admin.id],
            );
            enable = dispatchCapability({ pool }, ownerCaller, 'enable_gate_instance', {
              gateId: CONSISTENCY_GATE_ID,
              manifestDigest,
            }).catch((err: unknown) => err);
            const deadline = Date.now() + 15_000;
            for (;;) {
              const waiting = await pool.query<{ count: number }>(
                `select count(*)::int as count from pg_stat_activity
                  where wait_event_type = 'Lock' and query ilike '%delete from workspace_self_connections%'`,
              );
              if ((waiting.rows[0]?.count ?? 0) > 0) break;
              if (Date.now() > deadline) throw new Error('the enable never reached the delete');
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
            await suspender.query('commit');
          } finally {
            suspender.release();
          }

          const refused = await enable;
          expect(refused).toBeInstanceOf(GatekeeperLandingRefusedError);
          expect(refused).toMatchObject({
            code: 'self_connection_suspended',
            gatekeeperId: legacyId,
          });
          const asOwner = <T>(fn: (c: PoolClient) => Promise<T>) =>
            withWorkspace(
              pool,
              { workspaceId: other.workspaceId, principalId: other.ownerPrincipalId },
              fn,
            );
          // Rolled back whole: no link, the suspended row is still there, nothing published.
          expect(
            await asOwner((c) => findGateLinkByGatekeeper(c, other.workspaceId, legacyId)),
          ).toBeNull();
          expect(
            await asOwner((c) => findSelfConnection(c, other.workspaceId, legacyId)),
          ).toMatchObject({ suspendedByUserId: admin.id });
          expect(
            await asOwner((c) =>
              queryAudit(c, other.workspaceId, { action: 'gatekeeper.self_connection_linked' }),
            ),
          ).toEqual([]);

          // The fail-closed read: were a catalog link ever written next to the suspended row, the
          // suspension still decides — not the row order.
          await pool.query(
            `insert into workspace_gate_links (workspace_id, gate_id, gatekeeper_object_id, enabled_by)
             values ($1, $2, $3, $4)`,
            [other.workspaceId, CONSISTENCY_GATE_ID, legacyId, other.ownerPrincipalId],
          );
          const policy = await asOwner((c) =>
            readGatekeeperPlatformPolicy(c, other.workspaceId, legacyId),
          );
          expect(policy).toMatchObject({ origin: 'self', suspended: true });
          expect(operationPlatformStatus(policy, SELF_OP.name)).toMatchObject({
            disabled: true,
            reason: 'self_connection_suspended',
          });
        });

        /** Waits until some other session is blocked on an advisory lock. */
        async function untilWaitingOnAdvisoryLock(what: string): Promise<void> {
          const deadline = Date.now() + 15_000;
          for (;;) {
            const waiting = await pool.query<{ count: number }>(
              `select count(*)::int as count from pg_stat_activity
                where wait_event_type = 'Lock' and wait_event = 'advisory'`,
            );
            if ((waiting.rows[0]?.count ?? 0) > 0) return;
            if (Date.now() > deadline) throw new Error(`${what} never waited on the lock`);
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        }

        it('a suspension and a check of it are serialized: a re-sync waits for a suspension in progress and is refused; a suspension waits for a check in progress (#620 review M1 class)', async () => {
          const other = await createWorkspaceWithOwner(pool, {
            name: 'p0b-suspend-vs-resync',
            owner: { userId: admin.id, displayName: 'Resync Owner' },
            ontologyDir: ONTOLOGY_DIR,
          });
          const ownerCaller = humanCallerFor(other.workspaceId, other.ownerPrincipalId, 'owner');
          const gatekeeperId = await landSelf(
            other.workspaceId,
            other.ownerPrincipalId,
            `http://127.0.0.1:9/resync-${randomUUID().slice(0, 8)}`,
            selfSecrets.mint(other.workspaceId).salt,
          );
          const lockKey = `self_connection:${other.workspaceId}:${gatekeeperId}`;

          // A suspension in progress (its lock held, its row written, not committed yet).
          const suspender = await pool.connect();
          let resync: Promise<unknown> | undefined;
          try {
            await suspender.query('begin');
            await suspender.query('select pg_advisory_xact_lock(hashtext($1::text))', [lockKey]);
            await suspender.query(
              `update workspace_self_connections set suspended_at = now(), suspended_by_user_id = $3
                where workspace_id = $1 and gatekeeper_object_id = $2`,
              [other.workspaceId, gatekeeperId, admin.id],
            );
            resync = dispatchCapability({ pool }, ownerCaller, 'preview_gatekeeper_resync', {
              gatekeeperId,
            }).catch((err: unknown) => err);
            await untilWaitingOnAdvisoryLock('the re-sync');
            await suspender.query('commit');
          } finally {
            suspender.release();
          }
          // Refused on the committed suspension — never sent to the gate.
          expect(await resync).toMatchObject({ code: 'self_connection_suspended', gatekeeperId });

          // A check in progress (a workspace path holding the shared lock): resuming waits for it.
          const checker = await pool.connect();
          let resumed = false;
          let resume: Promise<SelfConnectionWire> | undefined;
          try {
            await checker.query('begin');
            await checker.query('select pg_advisory_xact_lock_shared(hashtext($1::text))', [
              lockKey,
            ]);
            resume = callAsAdmin<SelfConnectionWire>('resume_self_connection', {
              workspaceId: other.workspaceId,
              gatekeeperId,
            }).then((wire) => {
              resumed = true;
              return wire;
            });
            await untilWaitingOnAdvisoryLock('the resume');
            expect(resumed).toBe(false);
            await checker.query('commit');
          } finally {
            checker.release();
          }
          expect(await resume).toMatchObject({ gatekeeperId, suspendedAt: null });
        });

        it('a copy backfilled with a credential in its address never shows it, and scrub-raw-secrets rewrites it (#620 review M2)', async () => {
          const other = await createWorkspaceWithOwner(pool, {
            name: 'p0b-credential-copy',
            owner: { userId: admin.id, displayName: 'Copy Owner' },
            ontologyDir: ONTOLOGY_DIR,
          });
          const host = `legacy-${randomUUID().slice(0, 8)}.example.invalid`;
          const gatekeeperId = await landSelf(
            other.workspaceId,
            other.ownerPrincipalId,
            `https://${host}/gate`,
            selfSecrets.mint(other.workspaceId).salt,
          );
          // As core 0045 copies an address written before legacy 186 on a database that never ran
          // the scrub (the backfill cuts what its patterns find; this one is past them).
          const fake = 'abcdefghijklmnopqrstuvwxyz0123';
          await pool.query(
            `update workspace_self_connections set target = $3, endpoint = $4
              where workspace_id = $1 and gatekeeper_object_id = $2`,
            [
              other.workspaceId,
              gatekeeperId,
              `https://${host}/d?key=${fake}`,
              `https://ops:${fake}@${host}/gate?api_key=${fake}`,
            ],
          );

          const listed = await callAsAdmin<ListEnvelope<SelfConnectionWire>>(
            'list_self_connections',
            { workspaceId: other.workspaceId },
          );
          expect(listed.items).toEqual([
            expect.objectContaining({
              gatekeeperId,
              target: `https://${host}`,
              endpoint: `https://${host}`,
            }),
          ]);
          expect(JSON.stringify(listed)).not.toContain(fake);

          await scrubRawSecrets(pool, { confirm: true });
          const stored = await pool.query<{ target: string; endpoint: string }>(
            `select target, endpoint from workspace_self_connections
              where workspace_id = $1 and gatekeeper_object_id = $2`,
            [other.workspaceId, gatekeeperId],
          );
          expect(stored.rows).toEqual([
            { target: `https://${host}/d`, endpoint: `https://${host}/gate` },
          ]);
        }, 120_000);

        it('the platform sees a self connection by scheme, host and port only — never a token in its path or query (#620 review)', async () => {
          const other = await createWorkspaceWithOwner(pool, {
            name: 'p0b-platform-origin',
            owner: { userId: admin.id, displayName: 'Origin Owner' },
            ontologyDir: ONTOLOGY_DIR,
          });
          const ownerCaller = humanCallerFor(other.workspaceId, other.ownerPrincipalId, 'owner');
          const fake = 'abcdefghijklmnopqrstuvwxyz0123';
          const host = `path-${randomUUID().slice(0, 8)}.example.invalid`;
          // A token in the path is not something the credential rule looks for: it lands.
          const endpoint = `https://${host}:8443/t/${fake}/gate`;
          const gatekeeperId = await landSelf(
            other.workspaceId,
            other.ownerPrincipalId,
            endpoint,
            selfSecrets.mint(other.workspaceId).salt,
          );
          await pool.query(
            `update workspace_self_connections set target = $3
              where workspace_id = $1 and gatekeeper_object_id = $2`,
            [other.workspaceId, gatekeeperId, `https://${host}/api/${fake}?q=${fake}#${fake}`],
          );

          const listed = await callAsAdmin<ListEnvelope<SelfConnectionWire>>(
            'list_self_connections',
            { workspaceId: other.workspaceId },
          );
          expect(listed.items).toEqual([
            expect.objectContaining({
              gatekeeperId,
              target: `https://${host}`,
              endpoint: `https://${host}:8443`,
            }),
          ]);
          const suspended = await callAsAdmin<SelfConnectionWire>('suspend_self_connection', {
            workspaceId: other.workspaceId,
            gatekeeperId,
          });
          const resumed = await callAsAdmin<SelfConnectionWire>('resume_self_connection', {
            workspaceId: other.workspaceId,
            gatekeeperId,
          });
          for (const result of [listed, suspended, resumed]) {
            expect(JSON.stringify(result)).not.toContain(fake);
          }
          expect(suspended).toMatchObject({ endpoint: `https://${host}:8443` });

          // The workspace's own view keeps the whole address (the credential rule's redaction only).
          const gatekeeper = (await dispatchCapability({ pool }, ownerCaller, 'get_object', {
            objectId: gatekeeperId,
          })) as { properties: Record<string, unknown> };
          expect(gatekeeper.properties.endpoint).toBe(endpoint);
        });

        it('every capability that shows a gate address shows it through the same redaction (#620 review M2)', async () => {
          const other = await createWorkspaceWithOwner(pool, {
            name: 'p0b-address-displays',
            owner: { userId: admin.id, displayName: 'Display Owner' },
            ontologyDir: ONTOLOGY_DIR,
          });
          const ownerCaller = humanCallerFor(other.workspaceId, other.ownerPrincipalId, 'owner');
          const fake = 'abcdefghijklmnopqrstuvwxyz0123';
          const host = `old-${randomUUID().slice(0, 8)}.example.invalid`;
          const carrying = `https://ops:${fake}@${host}/api?token=${fake}`;
          const shown = `https://${host}/api`;

          // Rows written before legacy 186 / #549, as an upgraded database can still hold them.
          const gatekeeperId = await landSelf(
            other.workspaceId,
            other.ownerPrincipalId,
            `https://${host}/gate`,
            selfSecrets.mint(other.workspaceId).salt,
          );
          await pool.query(
            `update objects set properties = properties || jsonb_build_object('target', $3::text, 'endpoint', $3::text)
              where workspace_id = $1 and id = $2`,
            [other.workspaceId, gatekeeperId, carrying],
          );
          const carryingRequest = await pool.query<{ id: string }>(
            `insert into connection_requests (workspace_id, kind, target, requested_by)
             values ($1, 'http', $2, $3) returning id`,
            [other.workspaceId, carrying, other.ownerPrincipalId],
          );
          // Legacy 247: one that carries nothing is shown as stored and not marked.
          const clean = `https://${host}/clean`;
          await pool.query(
            `insert into connection_requests (workspace_id, kind, target, requested_by)
             values ($1, 'http', $2, $3)`,
            [other.workspaceId, clean, other.ownerPrincipalId],
          );
          const gateId = `p0b-old-${randomUUID().slice(0, 8)}`;
          expect(
            (await announce({ ...announceBody, gateId, displayName: 'Old Gate' })).statusCode,
          ).toBe(200);
          await pool.query(
            `update gate_instances
                set target = $2, endpoint = $2, status = 'enabled', hosted = true,
                    definition = jsonb_build_object('transportKind', 'http', 'target', $2::text,
                      'credentialMode', 'shared', 'manifestSource', $2::text)
              where gate_id = $1`,
            [gateId, carrying],
          );

          try {
            const gatekeeper = (await dispatchCapability({ pool }, ownerCaller, 'get_object', {
              objectId: gatekeeperId,
            })) as { properties: Record<string, unknown> };
            expect(gatekeeper.properties).toMatchObject({ target: shown, endpoint: shown });

            const requests = (await dispatchCapability(
              { pool },
              ownerCaller,
              'list_connection_requests',
              {},
            )) as ListEnvelope<ConnectionRequestWire>;
            // Legacy 247: the cut address carries no `[redacted]`, so it is marked.
            expect(shown).not.toContain('[redacted]');
            expect(
              requests.items
                .map(({ target, targetRedacted }) => ({
                  target: target ?? '',
                  marked: targetRedacted ?? null,
                }))
                .sort((a, b) => a.target.localeCompare(b.target)),
            ).toEqual([
              { target: shown, marked: true },
              { target: clean, marked: null },
            ]);
            expect(requests.items.find((request) => request.target === clean)).not.toHaveProperty(
              'targetRedacted',
            );
            const cancelled = (await dispatchCapability(
              { pool },
              ownerCaller,
              'cancel_connection_request',
              { connectionRequestId: carryingRequest.rows[0]?.id },
            )) as ConnectionRequestWire;
            expect(cancelled).toMatchObject({
              status: 'cancelled',
              target: shown,
              targetRedacted: true,
            });

            const available = (await dispatchCapability(
              { pool },
              ownerCaller,
              'list_available_gate_instances',
              {},
            )) as ListEnvelope<AvailableGateInstanceWire>;
            expect(available.items.find((item) => item.gateId === gateId)?.target).toBe(shown);

            const instance = await callAsAdmin<GateInstanceWire>('get_gate_instance', { gateId });
            expect(instance).toMatchObject({
              target: shown,
              endpoint: shown,
              definition: { target: shown, manifestSource: shown },
            });
            const listed = await callAsAdmin<ListEnvelope<GateInstanceWire>>('list_gate_instances');
            expect(listed.items.find((item) => item.gateId === gateId)).toMatchObject({
              target: shown,
              endpoint: shown,
            });

            for (const result of [gatekeeper, requests, cancelled, available, instance, listed]) {
              expect(JSON.stringify(result)).not.toContain(fake);
            }
            // Shown redacted, kept as stored: the gate is called at the stored value.
            const stored = await pool.query<{ endpoint: string }>(
              'select endpoint from gate_instances where gate_id = $1',
              [gateId],
            );
            expect(stored.rows[0]?.endpoint).toBe(carrying);
          } finally {
            await pool.query('delete from gate_instances where gate_id = $1', [gateId]);
          }
        });

        it('a self-connected gate named after an address written before legacy 186 shows that name redacted on every read (#620, review #493 P2)', async () => {
          const other = await createWorkspaceWithOwner(pool, {
            name: 'p0b-name-displays',
            owner: { userId: admin.id, displayName: 'Name Owner' },
            ontologyDir: ONTOLOGY_DIR,
          });
          const ownerCaller = humanCallerFor(other.workspaceId, other.ownerPrincipalId, 'owner');
          const call = <T>(capability: string, params: Record<string, unknown>) =>
            dispatchCapability({ pool }, ownerCaller, capability, params) as Promise<T>;
          const fake = 'abcdefghijklmnopqrstuvwxyz0123';
          const host = `named-${randomUUID().slice(0, 8)}.example.invalid`;
          const carrying = `https://ops:${fake}@${host}/inventory?token=${fake}`;
          const shown = `https://${host}/inventory`;

          // The landing names the Gatekeeper and its ConnectedSystem after the target the owner
          // typed; before legacy 186 that target could carry a credential.
          const gatekeeperId = await landSelf(
            other.workspaceId,
            other.ownerPrincipalId,
            `https://${host}/gate`,
            selfSecrets.mint(other.workspaceId).salt,
          );
          await pool.query(
            `update objects set properties = properties || jsonb_build_object('name', $3::text, 'target', $3::text)
              where workspace_id = $1 and id = $2`,
            [other.workspaceId, gatekeeperId, carrying],
          );
          const system = await pool.query<{ id: string }>(
            `update objects
                set identity_key = jsonb_build_object('name', $2::text),
                    properties = properties || jsonb_build_object('target', $2::text)
              where workspace_id = $1 and object_type = 'ConnectedSystem'
              returning id`,
            [other.workspaceId, carrying],
          );
          expect(system.rows).toHaveLength(1);
          const systemId = system.rows[0]?.id as string;

          type Shown = { id: string; name?: string };
          const listed = await call<ListEnvelope<Shown>>('list_gatekeepers', {});
          expect(listed.items.find((item) => item.id === gatekeeperId)?.name).toBe(shown);
          const gatekeeper = await call<Shown>('get_gatekeeper', { gatekeeperId });
          expect(gatekeeper.name).toBe(shown);
          const readiness = await call<ExecutionReadinessWire>('execution_readiness', {});
          expect(readiness.gates.find((gate) => gate.gateId === gatekeeperId)?.name).toBe(shown);

          type WireObject = {
            id: string;
            identityKey: Record<string, unknown> | null;
            properties: Record<string, unknown>;
          };
          const gateObject = await call<WireObject>('get_object', { objectId: gatekeeperId });
          expect(gateObject.properties).toMatchObject({ name: shown, target: shown });
          const systemObject = await call<WireObject>('get_object', { objectId: systemId });
          expect(systemObject.identityKey).toEqual({ name: shown });
          expect(systemObject.properties).toMatchObject({ target: shown });
          const searched = await call<ListEnvelope<WireObject>>('search', {
            query: '',
            objectType: 'ConnectedSystem',
          });
          expect(searched.items.map((item) => item.identityKey)).toEqual([{ name: shown }]);

          const walked = await call<{ nodeDetails: readonly Shown[] }>('traverse', {
            fromId: gatekeeperId,
            depth: 1,
          });
          const facts = await call<{ nodeDetails: readonly Shown[] }>('list_facts', {
            linkType: 'connects_to',
          });
          const refs = await call<{ items: readonly Shown[] }>('resolve_refs', {
            ids: [gatekeeperId, systemId],
          });
          // `traverse` details the nodes it reached, not the one it started from.
          expect(walked.nodeDetails.find((node) => node.id === systemId)?.name).toBe(shown);
          for (const named of [facts.nodeDetails, refs.items]) {
            expect(named.find((node) => node.id === gatekeeperId)?.name).toBe(shown);
            expect(named.find((node) => node.id === systemId)?.name).toBe(shown);
          }

          const explorer = await listGraphNodesForExplorer(
            pool,
            other.workspaceId,
            other.ownerPrincipalId,
            { type: 'ConnectedSystem' },
          );
          expect(explorer.items.map((node) => node.properties.target)).toEqual([shown]);

          for (const result of [
            listed,
            gatekeeper,
            readiness,
            gateObject,
            systemObject,
            searched,
            walked,
            facts,
            refs,
            explorer,
          ]) {
            expect(JSON.stringify(result)).not.toContain(fake);
          }
          // A label only: the stored name stays until the scrub rewrites it.
          const stored = await pool.query<{ name: string }>(
            `select properties ->> 'name' as name from objects where id = $1`,
            [gatekeeperId],
          );
          expect(stored.rows[0]?.name).toBe(carrying);
        });

        it('a substring of a credential stored before legacy 186 finds no connection Object in search, the Explorer or find_operations, while what they show still does; the scrub then stores what they show (legacy 387, 384)', async () => {
          const other = await createWorkspaceWithOwner(pool, {
            name: 'p0b-probe',
            owner: { userId: admin.id, displayName: 'Probe Owner' },
            ontologyDir: ONTOLOGY_DIR,
          });
          const ownerCaller = humanCallerFor(other.workspaceId, other.ownerPrincipalId, 'owner');
          const fake = 'abcdefghijklmnopqrstuvwxyz0123';
          const host = `probed-${randomUUID().slice(0, 8)}.example.invalid`;
          const carrying = `https://ops:${fake}@${host}/inventory?token=${fake}`;
          const shown = `https://${host}/inventory`;
          const gatekeeperId = await landSelf(
            other.workspaceId,
            other.ownerPrincipalId,
            `https://${host}/gate`,
            selfSecrets.mint(other.workspaceId).salt,
          );
          // As #620's own test above: the names and addresses written before legacy 186.
          await pool.query(
            `update objects set properties = properties || jsonb_build_object('name', $3::text, 'target', $3::text)
              where workspace_id = $1 and id = $2`,
            [other.workspaceId, gatekeeperId, carrying],
          );
          const system = await pool.query<{ id: string }>(
            `update objects
                set identity_key = jsonb_build_object('name', $2::text),
                    properties = properties || jsonb_build_object('target', $2::text)
              where workspace_id = $1 and object_type = 'ConnectedSystem'
              returning id`,
            [other.workspaceId, carrying],
          );
          const systemId = system.rows[0]?.id as string;
          // Published, so find_operations lists it at all.
          const operation = await pool.query<{ id: string }>(
            `update objects set properties = properties || '{"status":"published"}'::jsonb
              where workspace_id = $1 and object_type = 'Operation'
                and identity_key ->> 'gatekeeperId' = $2::text
              returning id`,
            [other.workspaceId, gatekeeperId],
          );
          expect(operation.rows).toHaveLength(1);
          const operationId = operation.rows[0]?.id as string;

          const searched = async (query: string) =>
            (
              (await dispatchCapability({ pool }, ownerCaller, 'search', {
                query,
              })) as ListEnvelope<{ id: string }>
            ).items.map((item) => item.id);
          const explored = async (query: string) => [
            ...(
              await listGraphNodesForExplorer(pool, other.workspaceId, other.ownerPrincipalId, {
                search: query,
              })
            ).items.map((node) => node.id),
            ...(
              await searchGraphForExplorer(pool, other.workspaceId, other.ownerPrincipalId, {
                query,
              })
            ).results.map((result) => result.node.id),
          ];
          const found = (need: string) =>
            withWorkspace(
              pool,
              { workspaceId: other.workspaceId, principalId: other.ownerPrincipalId },
              (client) =>
                findOperations(
                  client,
                  other.workspaceId,
                  { parentAuthority: 'unconstrained' },
                  need,
                ),
            ).then((rows) => rows.map((row) => row.id));

          for (const probe of [fake, `ops:${fake}`, `token=${fake}`]) {
            expect(await searched(probe)).toEqual([]);
            expect(await explored(probe)).toEqual([]);
          }
          expect(await found(fake)).not.toContain(operationId);
          expect(await searched(shown)).toEqual(expect.arrayContaining([gatekeeperId, systemId]));
          expect(await explored(shown)).toEqual([systemId, systemId]);
          // `inventory` is in the name as shown, not in the Operation's own fields.
          expect(await found('inventory')).toContain(operationId);

          await scrubRawSecrets(pool, { confirm: true });
          const stored = await pool.query<{
            id: string;
            identity_key: Record<string, unknown> | null;
            properties: Record<string, unknown>;
          }>(
            'select id, identity_key, properties from objects where workspace_id = $1 and id = any($2::uuid[])',
            [other.workspaceId, [gatekeeperId, systemId]],
          );
          const byId = new Map(stored.rows.map((row) => [row.id, row]));
          expect(byId.get(gatekeeperId)?.properties).toMatchObject({
            name: shown,
            target: carrying,
          });
          expect(byId.get(systemId)?.identity_key).toEqual({ name: shown });
          expect(byId.get(systemId)?.properties).toMatchObject({ target: shown });
          // Nothing a search finds changed with the rewrite.
          expect(await searched(shown)).toEqual(expect.arrayContaining([gatekeeperId, systemId]));
          expect(await searched(fake)).toEqual([]);
        }, 120_000);
      });
    });

    // -----------------------------------------------------------------------------------------
    // R-18 (decision D-18): an enabled gate's re-announced manifest takes effect only once a
    // platform administrator confirms exactly the version shown; a restart's unchanged re-announce
    // creates nothing. Own connector / gate id / endpoint, so the shared fixture above is untouched.
    // -----------------------------------------------------------------------------------------
    describe('R-18 announced manifest confirmation', () => {
      const PENDING_GATE = 'pending-fixture-gate';
      const pendingBody = {
        ...announceBody,
        gateId: PENDING_GATE,
        connector: 'pending-fixture',
        endpoint: 'http://127.0.0.1:3',
        displayName: 'Pending fixture',
      };
      const loosenedExecute: Operation = { ...EXECUTE_OP, blast_radius: 'low' };
      const ADDED_OP: Operation = {
        ...EXECUTE_OP,
        name: 'wipe_thing',
        binding: { kind: 'mcp', tool_name: 'wipe_thing' },
      };

      async function instance(): Promise<GateInstanceWire> {
        return callAsAdmin<GateInstanceWire>('get_gate_instance', { gateId: PENDING_GATE });
      }

      async function confirmedAuditRows(): Promise<Record<string, unknown>[]> {
        return withAdminClient(pool, async (client) => {
          const result = await client.query<{ payload: Record<string, unknown> }>(
            `select payload from audit_records
              where action = 'gate_instance.manifest_confirmed' and payload->>'resourceRef' = $1
              order by created_at`,
            [PENDING_GATE],
          );
          return result.rows.map((row) => row.payload);
        });
      }

      it('an undecided instance takes every announce at once; nothing is held', async () => {
        expect((await announce({ ...pendingBody, operations: [OBSERVE_OP] })).statusCode).toBe(200);
        expect((await announce(pendingBody)).statusCode).toBe(200);
        const discovered = await instance();
        expect(discovered.status).toBe('discovered');
        expect(discovered.operations.map((o) => o.name).sort()).toEqual(
          [OBSERVE_OP.name, EXECUTE_OP.name].sort(),
        );
        expect(discovered.pendingManifest).toBeNull();
      });

      it('once enabled, an unchanged re-announce (reordered, reworded) creates no pending item', async () => {
        await callAsAdmin('update_gate_instance', { gateId: PENDING_GATE, status: 'enabled' });
        const restart = await announce({
          ...pendingBody,
          operations: [{ ...EXECUTE_OP, description: 'Restart the thing.' }, OBSERVE_OP],
        });
        expect(restart.statusCode).toBe(200);
        const after = await instance();
        expect(after.pendingManifest).toBeNull();
        expect(after.status).toBe('enabled');
        expect(after.health).toBe('ok');
      });

      it('a changed re-announce is held: the manifest in effect stays and the diff carries the kernel direction', async () => {
        const before = await instance();
        const changed = await announce({
          ...pendingBody,
          operations: [OBSERVE_OP, loosenedExecute, ADDED_OP],
        });
        expect(changed.statusCode).toBe(200);
        const after = await instance();
        expect(after.operations).toEqual(before.operations);
        expect(after.operationCount).toBe(2);
        expect(after.pendingManifest).toMatchObject({
          operationCount: 3,
          added: [{ name: ADDED_OP.name }],
          removed: [],
          changed: [
            {
              name: EXECUTE_OP.name,
              before: { mode: 'execute', blastRadius: 'medium', autoApprovable: true },
              after: { mode: 'execute', blastRadius: 'low', autoApprovable: true },
              direction: 'loosened',
              otherChangedFields: [],
            },
          ],
          // A governance-only change (an mcp blast_radius) leaves what the gate runs alone: no call
          // is refused while it waits.
          refusedOperations: [],
        });
        expect(after.pendingManifest?.digest).toMatch(/^[0-9a-f]{64}$/);

        // The same pending manifest announced again keeps its digest and announcedAt.
        await announce({ ...pendingBody, operations: [OBSERVE_OP, loosenedExecute, ADDED_OP] });
        const again = await instance();
        expect(again.pendingManifest?.digest).toBe(after.pendingManifest?.digest);
        expect(again.pendingManifest?.announcedAt).toBe(after.pendingManifest?.announcedAt);
      });

      it('a workspace enable imports the manifest in effect, never the held one', async () => {
        const preview = await callAsOwner<PreviewGateInstanceEnableResultWire>(
          'preview_gate_instance_enable',
          { gateId: PENDING_GATE },
        );
        expect(preview.operationsToImport.map((o) => o.name).sort()).toEqual(
          [OBSERVE_OP.name, EXECUTE_OP.name].sort(),
        );
        // Legacy 311: an enable names the manifest it previewed — without a digest it is refused
        // before anything runs, and a digest of any other manifest refuses manifest_changed.
        // Neither writes anything: the instance is still not enabled here.
        await expect(
          callAsOwner('enable_gate_instance', { gateId: PENDING_GATE }),
        ).rejects.toMatchObject({ name: 'InvalidCapabilityParamsError' });
        await expect(
          callAsOwner('enable_gate_instance', {
            gateId: PENDING_GATE,
            manifestDigest: 'f'.repeat(64),
          }),
        ).rejects.toMatchObject({ code: 'manifest_changed' });
        const notYet = await callAsOwner<ListEnvelope<AvailableGateInstanceWire>>(
          'list_available_gate_instances',
        );
        expect(notYet.items.find((item) => item.gateId === PENDING_GATE)?.gatekeeperId).toBeNull();

        const enabled = await callAsOwner<EnableGateInstanceResultWire>('enable_gate_instance', {
          gateId: PENDING_GATE,
          manifestDigest: preview.manifestDigest,
        });
        expect(enabled.publishedOperationNames.sort()).toEqual(
          [OBSERVE_OP.name, EXECUTE_OP.name].sort(),
        );
      });

      it('a stale digest is refused (a newer announce replaced what was shown); nothing changes', async () => {
        const shown = (await instance()).pendingManifest;
        expect(shown).not.toBeNull();
        // The gate announces yet another manifest after the administrator loaded the page.
        await announce({
          ...pendingBody,
          operations: [OBSERVE_OP, { ...EXECUTE_OP, mode: 'observe' }],
        });
        const replaced = (await instance()).pendingManifest;
        expect(replaced?.digest).not.toBe(shown?.digest);
        expect(replaced?.changed.map((c) => c.direction)).toEqual(['loosened']);

        await expectPlatformError(
          () =>
            callAsAdmin('confirm_gate_manifest', { gateId: PENDING_GATE, digest: shown?.digest }),
          'manifest_changed',
        );
        const after = await instance();
        expect(after.operations.find((o) => o.name === EXECUTE_OP.name)?.mode).toBe('execute');
        expect(after.pendingManifest?.digest).toBe(replaced?.digest);
        expect(await confirmedAuditRows()).toEqual([]);
      });

      it('confirm adopts exactly the reviewed version and audits it; a second confirm finds nothing pending', async () => {
        // Back to the version with the added Operation, and confirm that one.
        await announce({ ...pendingBody, operations: [OBSERVE_OP, loosenedExecute, ADDED_OP] });
        const reviewed = (await instance()).pendingManifest;
        if (!reviewed) throw new Error('expected a pending manifest');
        const confirmed = await callAsAdmin<GateInstanceWire>('confirm_gate_manifest', {
          gateId: PENDING_GATE,
          digest: reviewed.digest,
        });
        expect(confirmed.pendingManifest).toBeNull();
        expect(confirmed.operations.map((o) => [o.name, o.blastRadius]).sort()).toEqual(
          [
            [OBSERVE_OP.name, 'low'],
            [EXECUTE_OP.name, 'low'],
            [ADDED_OP.name, 'medium'],
          ].sort(),
        );
        const audit = await confirmedAuditRows();
        expect(audit).toHaveLength(1);
        expect(audit[0]).toMatchObject({
          resourceRef: PENDING_GATE,
          digest: reviewed.digest,
          added: [ADDED_OP.name],
          removed: [],
        });

        await expectPlatformError(
          () =>
            callAsAdmin('confirm_gate_manifest', {
              gateId: PENDING_GATE,
              digest: reviewed.digest,
            }),
          'no_pending_manifest',
        );
        await expectPlatformError(
          () => callAsAdmin('confirm_gate_manifest', { gateId: 'no-such-gate', digest: 'x' }),
          'gate_not_found',
        );
      });

      it('a restart after the confirm creates nothing; a held change is dropped when the gate goes back', async () => {
        await announce({ ...pendingBody, operations: [ADDED_OP, OBSERVE_OP, loosenedExecute] });
        expect((await instance()).pendingManifest).toBeNull();

        await announce({ ...pendingBody, operations: [OBSERVE_OP] });
        expect((await instance()).pendingManifest).not.toBeNull();
        await announce({ ...pendingBody, operations: [OBSERVE_OP, loosenedExecute, ADDED_OP] });
        expect((await instance()).pendingManifest).toBeNull();
      });

      it('the workspace refresh aligns to the confirmed manifest only with the digest previewed after the confirm', async () => {
        const available = await callAsOwner<ListEnvelope<AvailableGateInstanceWire>>(
          'list_available_gate_instances',
        );
        const gatekeeperId = available.items.find(
          (item) => item.gateId === PENDING_GATE,
        )?.gatekeeperId;
        if (!gatekeeperId) throw new Error('expected the pending fixture to be enabled here');
        const preview = await callAsOwner<PreviewGateInstanceEnableResultWire>(
          'preview_gate_instance_enable',
          { gateId: PENDING_GATE },
        );
        const drifting = preview.operationsAlreadyPresent.find((o) => o.name === EXECUTE_OP.name);
        // A loosened mcp blast_radius is governance only: the gate never sees it (legacy K).
        expect(drifting).toMatchObject({
          differs: true,
          direction: 'loosened',
          definitionDiffers: false,
        });
        expect(
          preview.operationsAlreadyPresent.find((o) => o.name === OBSERVE_OP.name)?.direction,
        ).toBe('neutral');

        await expect(
          callAsOwner('refresh_operation_governance', {
            gatekeeperId,
            operationNames: [EXECUTE_OP.name],
            manifestDigest: 'f'.repeat(64),
          }),
        ).rejects.toMatchObject({ code: 'manifest_changed' });
        const refreshed = await callAsOwner<RefreshOperationGovernanceResultWire>(
          'refresh_operation_governance',
          {
            gatekeeperId,
            operationNames: [EXECUTE_OP.name],
            manifestDigest: preview.manifestDigest,
          },
        );
        expect(refreshed.refreshed).toEqual([
          expect.objectContaining({ name: EXECUTE_OP.name, direction: 'loosened' }),
        ]);
        expect(refreshed.revisionDrafts).toEqual([]);
      });

      it('legacy K: a confirmed change to what the gate runs opens a revision the owner publishes; calls match again only after that', async () => {
        const available = await callAsOwner<ListEnvelope<AvailableGateInstanceWire>>(
          'list_available_gate_instances',
        );
        const gatekeeperId = available.items.find(
          (item) => item.gateId === PENDING_GATE,
        )?.gatekeeperId;
        if (!gatekeeperId) throw new Error('expected the pending fixture to be enabled here');
        // Same name, same governance, a different request: the gate now sends a `filter` param.
        const filteredObserve: Operation = {
          ...OBSERVE_OP,
          params_schema: { type: 'object', properties: { filter: { type: 'string' } } },
        };
        await announce({
          ...pendingBody,
          operations: [filteredObserve, loosenedExecute, ADDED_OP],
        });
        const held = (await instance()).pendingManifest;
        if (!held) throw new Error('expected the binding change to be held for review');
        expect(held.changed).toEqual([
          expect.objectContaining({
            name: OBSERVE_OP.name,
            direction: 'neutral',
            otherChangedFields: ['params_schema'],
          }),
        ]);
        // UX acceptance of #538: the gate already runs the held manifest, so every surface says
        // that the call is refused and that adopting it comes first — aligning cannot help yet.
        const mismatchOf = async () =>
          (await callAsOwner<ExecutionReadinessWire>('execution_readiness', {})).gates.find(
            (gate) => gate.gateId === gatekeeperId,
          )?.definitionMismatch;
        const present = (name: string, wire: PreviewGateInstanceEnableResultWire) =>
          wire.operationsAlreadyPresent.find((o) => o.name === name);
        expect(held.refusedOperations).toEqual([OBSERVE_OP.name]);
        const beforeAdoption = await callAsOwner<PreviewGateInstanceEnableResultWire>(
          'preview_gate_instance_enable',
          { gateId: PENDING_GATE },
        );
        expect(beforeAdoption.awaitingPlatformAdoption).toEqual({
          announcedAt: held.announcedAt,
          operations: [OBSERVE_OP.name],
        });
        expect(present(OBSERVE_OP.name, beforeAdoption)).toMatchObject({
          definitionDiffers: false,
        });
        expect(await mismatchOf()).toEqual([
          { operation: OBSERVE_OP.name, awaiting: 'platform_adoption' },
        ]);
        // Legacy 223: nothing awaits the workspace yet — adopting comes first.
        expect(await instance()).toMatchObject({
          awaitingWorkspaces: [],
          awaitingWorkspaceCount: 0,
        });

        const adopted = await callAsAdmin<GateInstanceWire>('confirm_gate_manifest', {
          gateId: PENDING_GATE,
          digest: held.digest,
        });
        // Legacy 223: now the workspace's revision is what the gate waits for, and the platform
        // sees which workspace and which Operation by name — nothing of the definition.
        const awaitingHere = [
          { id: workspaceId, name: expect.any(String), operations: [OBSERVE_OP.name] },
        ];
        expect(adopted.awaitingWorkspaces).toEqual(awaitingHere);
        expect(adopted.awaitingWorkspaceCount).toBe(1);
        expect(Object.keys(adopted.awaitingWorkspaces?.[0] ?? {}).sort()).toEqual([
          'id',
          'name',
          'operations',
        ]);
        expect((await instance()).awaitingWorkspaces).toEqual(awaitingHere);
        // The read enters the workspace and comes back (#501 T1): after it, the same platform
        // transaction is on the platform plane again and reads none of the workspace's objects.
        const afterRead = await withPlatform(pool, { userId: admin.id }, async (client) => {
          const read = await readAwaitingWorkspaces(client, [PENDING_GATE]);
          const context = await client.query<{
            workspace: string;
            principal: string;
            platform: string;
          }>(
            `select current_setting('app.workspace_id', true) as workspace,
                    current_setting('app.principal_id', true) as principal,
                    current_setting('app.platform', true) as platform`,
          );
          const objects = await client.query<{ n: string }>(
            'select count(*)::text as n from objects',
          );
          return {
            count: read.get(PENDING_GATE)?.count,
            context: context.rows[0],
            objects: objects.rows[0]?.n,
          };
        });
        expect(afterRead.count).toBe(1); // it did read inside the workspace
        expect(afterRead.context).toEqual({ workspace: '', principal: '', platform: 'on' });
        expect(afterRead.objects).toBe('0');
        const listedInstances = await callAsAdmin<ListEnvelope<GateInstanceWire>>(
          'list_gate_instances',
          {},
        );
        expect(
          listedInstances.items.find((item) => item.gateId === PENDING_GATE)?.awaitingWorkspaces,
        ).toEqual(awaitingHere);
        // An Operation the connector's deny list cuts off awaits no one: no publish brings it back.
        await callAsAdmin('set_connector_mode', {
          name: pendingBody.connector,
          disabledOperations: [OBSERVE_OP.name],
        });
        expect(await instance()).toMatchObject({
          awaitingWorkspaces: [],
          awaitingWorkspaceCount: 0,
        });
        await callAsAdmin('set_connector_mode', {
          name: pendingBody.connector,
          disabledOperations: [],
        });

        const preview = await callAsOwner<PreviewGateInstanceEnableResultWire>(
          'preview_gate_instance_enable',
          { gateId: PENDING_GATE },
        );
        expect(preview.awaitingPlatformAdoption).toBeNull();
        expect(await mismatchOf()).toEqual([
          { operation: OBSERVE_OP.name, awaiting: 'workspace_revision' },
        ]);
        expect(present(OBSERVE_OP.name, preview)).toMatchObject({
          differs: false,
          definitionDiffers: true,
        });
        expect(present(EXECUTE_OP.name, preview)).toMatchObject({ definitionDiffers: false });

        const refreshed = await callAsOwner<RefreshOperationGovernanceResultWire>(
          'refresh_operation_governance',
          {
            gatekeeperId,
            operationNames: [OBSERVE_OP.name, EXECUTE_OP.name],
            manifestDigest: preview.manifestDigest,
          },
        );
        expect(refreshed.refreshed).toEqual([]);
        expect(refreshed.revisionDrafts).toEqual([{ name: OBSERVE_OP.name, version: 2 }]);
        expect(refreshed.unchanged).toEqual([EXECUTE_OP.name]);
        const drafted = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerPrincipalId },
          (client) => queryAudit(client, workspaceId, { action: 'operation.revision_drafted' }),
        );
        expect(drafted.map((row) => row.payload)).toEqual([
          expect.objectContaining({
            gatekeeperId,
            name: OBSERVE_OP.name,
            version: 2,
            reason: 'definition_changed',
          }),
        ]);

        // Until the revision is published the workspace still approves the old definition.
        const stillOld = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerPrincipalId },
          (client) => getPublishedOperation(client, workspaceId, gatekeeperId, OBSERVE_OP.name),
        );
        expect(stillOld?.version).toBe(1);
        // A second refresh opens nothing more: the revision is already pending.
        const again = await callAsOwner<RefreshOperationGovernanceResultWire>(
          'refresh_operation_governance',
          {
            gatekeeperId,
            operationNames: [OBSERVE_OP.name],
            manifestDigest: preview.manifestDigest,
          },
        );
        expect(again.revisionDrafts).toEqual([]);
        // Aligned is not done: the workspace still awaits until it publishes the revision.
        expect((await instance()).awaitingWorkspaces).toEqual(awaitingHere);

        // The catalog shows what the revision changes before it is published.
        const listed = await callAsOwner<ListEnvelope<OperationSummaryWire>>('list_operations', {
          gatekeeperId,
        });
        expect(
          listed.items.find((op) => op.name === OBSERVE_OP.name && op.status === 'draft')
            ?.definitionChange,
        ).toEqual({
          changedFields: ['params_schema'],
          paramsAdded: [{ name: 'filter', required: false, type: 'string' }],
          paramsRemoved: [],
          paramsChanged: [],
        });
        expect(
          listed.items.find((op) => op.name === OBSERVE_OP.name && op.status === 'published')
            ?.definitionChange,
        ).toBeUndefined();

        await callAsOwner('publish_operation', {
          gatekeeperId,
          name: OBSERVE_OP.name,
          draftDigest: listed.items.find(
            (op) => op.name === OBSERVE_OP.name && op.status === 'draft',
          )?.draftDigest,
        });
        expect(await mismatchOf()).toEqual([]);
        expect(await instance()).toMatchObject({
          awaitingWorkspaces: [],
          awaitingWorkspaceCount: 0,
        });
        const published = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerPrincipalId },
          (client) => getPublishedOperation(client, workspaceId, gatekeeperId, OBSERVE_OP.name),
        );
        expect(published?.version).toBe(2);
        expect(published?.operation.params_schema).toEqual(filteredObserve.params_schema);
        const after = await callAsOwner<PreviewGateInstanceEnableResultWire>(
          'preview_gate_instance_enable',
          { gateId: PENDING_GATE },
        );
        expect(present(OBSERVE_OP.name, after)).toMatchObject({ definitionDiffers: false });
      });

      it('UX acceptance of #579 (legacy 297): a held manifest that drops a published Operation is flagged as dropped — adopting removes it rather than restoring its calls', async () => {
        const available = await callAsOwner<ListEnvelope<AvailableGateInstanceWire>>(
          'list_available_gate_instances',
        );
        const gatekeeperId = available.items.find(
          (item) => item.gateId === PENDING_GATE,
        )?.gatekeeperId;
        if (!gatekeeperId) throw new Error('expected the pending fixture to be enabled here');
        // What the case above adopted; the gate now stops offering the execute Operation.
        const filteredObserve: Operation = {
          ...OBSERVE_OP,
          params_schema: { type: 'object', properties: { filter: { type: 'string' } } },
        };
        expect((await instance()).operations.map((op) => op.name).sort()).toEqual(
          [OBSERVE_OP.name, EXECUTE_OP.name, ADDED_OP.name].sort(),
        );
        await announce({ ...pendingBody, operations: [filteredObserve, ADDED_OP] });
        const held = (await instance()).pendingManifest;
        if (!held) throw new Error('expected the removal to be held for review');
        expect(held.removed.map((op) => op.name)).toEqual([EXECUTE_OP.name]);

        const mismatchOf = async () =>
          (await callAsOwner<ExecutionReadinessWire>('execution_readiness', {})).gates.find(
            (gate) => gate.gateId === gatekeeperId,
          )?.definitionMismatch;
        expect(await mismatchOf()).toEqual([
          { operation: EXECUTE_OP.name, awaiting: 'platform_adoption', droppedByGate: true },
        ]);
        const beforeAdoption = await callAsOwner<PreviewGateInstanceEnableResultWire>(
          'preview_gate_instance_enable',
          { gateId: PENDING_GATE },
        );
        expect(beforeAdoption.awaitingPlatformAdoption).toEqual({
          announcedAt: held.announcedAt,
          operations: [EXECUTE_OP.name],
          dropped: [EXECUTE_OP.name],
        });

        // UX acceptance of #583 (P3-2): a pending draft of the gate's own for the dropped Operation
        // (here a revision an earlier align opened) is not rewritten by the align — publishing it
        // would bring no call back once the platform adopts.
        const earlierExecute: Operation = {
          ...EXECUTE_OP,
          params_schema: { type: 'object', properties: { force: { type: 'boolean' } } },
        };
        const opened = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerPrincipalId },
          async (client) => {
            const activity = await startActivity(client, workspaceId, {
              kind: 'test.legacy_297_revision',
              principalId: ownerPrincipalId,
            });
            return refreshOperationGovernance(client, workspaceId, {
              gatekeeperId,
              announcedOperations: [earlierExecute],
              operationNames: [EXECUTE_OP.name],
              proposedBy: { id: ownerPrincipalId, kind: 'human' },
              activityId: activity.id,
            });
          },
        );
        expect(opened.revisionDrafts).toEqual([
          expect.objectContaining({ name: EXECUTE_OP.name, replaced: false }),
        ]);
        const withDraft = await callAsOwner<PreviewGateInstanceEnableResultWire>(
          'preview_gate_instance_enable',
          { gateId: PENDING_GATE },
        );
        expect(
          withDraft.operationsToImport.find((op) => op.name === EXECUTE_OP.name)?.pendingDraft,
        ).toEqual({ rewritable: false, fromGate: true });
        expect(withDraft.awaitingPlatformAdoption?.dropped).toEqual([EXECUTE_OP.name]);
        const aligned = await callAsOwner<RefreshOperationGovernanceResultWire>(
          'refresh_operation_governance',
          {
            gatekeeperId,
            operationNames: [EXECUTE_OP.name],
            manifestDigest: withDraft.manifestDigest,
          },
        );
        expect(aligned.revisionDrafts).toEqual([]);
        const stillEarlier = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerPrincipalId },
          (client) => getOperation(client, workspaceId, gatekeeperId, EXECUTE_OP.name),
        );
        expect(stillEarlier).toMatchObject({ status: 'draft' });
        expect(stillEarlier?.operation.params_schema).toEqual(earlierExecute.params_schema);

        // Adopting ends the mismatch, not the refusal: the gate no longer lists it at all.
        await callAsAdmin('confirm_gate_manifest', { gateId: PENDING_GATE, digest: held.digest });
        expect(await mismatchOf()).toEqual([]);
        expect((await instance()).operations.map((op) => op.name)).not.toContain(EXECUTE_OP.name);
      });

      it('P0b (#612 P2): the align imports a name the adopted manifest gained as a draft — never published here, audited new_in_adopted_manifest', async () => {
        const available = await callAsOwner<ListEnvelope<AvailableGateInstanceWire>>(
          'list_available_gate_instances',
        );
        const gatekeeperId = available.items.find(
          (item) => item.gateId === PENDING_GATE,
        )?.gatekeeperId;
        if (!gatekeeperId) throw new Error('expected the pending fixture to be enabled here');
        // Adopted by the cases above after this workspace enabled the instance.
        expect((await instance()).operations.map((op) => op.name)).toContain(ADDED_OP.name);
        const preview = await callAsOwner<PreviewGateInstanceEnableResultWire>(
          'preview_gate_instance_enable',
          { gateId: PENDING_GATE },
        );
        const fresh = preview.operationsToImport.find((op) => op.name === ADDED_OP.name);
        expect(fresh).toBeDefined();
        expect(fresh?.pendingDraft).toBeUndefined();

        const aligned = await callAsOwner<RefreshOperationGovernanceResultWire>(
          'refresh_operation_governance',
          {
            gatekeeperId,
            operationNames: [ADDED_OP.name],
            manifestDigest: preview.manifestDigest,
          },
        );
        expect(aligned.revisionDrafts).toEqual([{ name: ADDED_OP.name, version: 1 }]);
        const imported = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerPrincipalId },
          (client) => getOperation(client, workspaceId, gatekeeperId, ADDED_OP.name),
        );
        expect(imported).toMatchObject({ status: 'draft', origin: 'import' });
        const audited = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerPrincipalId },
          (client) => queryAudit(client, workspaceId, { action: 'operation.revision_drafted' }),
        );
        expect(
          audited
            .map((row) => row.payload as { name?: string; reason?: string })
            .filter((payload) => payload.name === ADDED_OP.name),
        ).toEqual([expect.objectContaining({ reason: 'new_in_adopted_manifest' })]);

        // The draft now stands for it: aligning again writes nothing more.
        const again = await callAsOwner<RefreshOperationGovernanceResultWire>(
          'refresh_operation_governance',
          {
            gatekeeperId,
            operationNames: [ADDED_OP.name],
            manifestDigest: preview.manifestDigest,
          },
        );
        expect(again.revisionDrafts).toEqual([]);
        expect(again.unchanged).toEqual([ADDED_OP.name]);
      });
    });

    // UX acceptance of #1490: the answers an Operation reads as "does not exist" are a set. An
    // enabled gate that announces them in another order is not held (the gate's digest, which
    // hashes them in ascending order, is unchanged, so no call is refused either); changing the
    // set still is. Own gate id / connector / endpoint.
    describe('absent answers only reordered (UX acceptance of #1490)', () => {
      const ORDER_GATE = 'absent-order-gate';
      const lookup = (absent_statuses: (404 | 410)[]): Operation => ({
        ...OBSERVE_OP,
        name: 'record_lookup',
        binding: { kind: 'http', method: 'GET', path: '/records/{id}', absent_statuses },
        params_schema: {
          type: 'object',
          properties: { id: { type: 'string', 'x-in': 'path' } },
          required: ['id'],
        },
      });
      const orderBody = (operations: Operation[]) => ({
        ...announceBody,
        gateId: ORDER_GATE,
        connector: 'absent-order-fixture',
        transportKind: 'http',
        target: 'http://records.example.invalid',
        endpoint: 'http://127.0.0.1:4',
        displayName: 'Absent order fixture',
        operations,
      });
      const instance = () =>
        callAsAdmin<GateInstanceWire>('get_gate_instance', { gateId: ORDER_GATE });

      it('is neither held nor a change; a new set is held with both sides as declared', async () => {
        expect((await announce(orderBody([lookup([404, 410])]))).statusCode).toBe(200);
        await callAsAdmin('update_gate_instance', { gateId: ORDER_GATE, status: 'enabled' });

        expect((await announce(orderBody([lookup([410, 404])]))).statusCode).toBe(200);
        const reordered = await instance();
        expect(reordered.pendingManifest).toBeNull();
        // The manifest in effect is what the gate announced last, in its own order.
        expect(reordered.operations.map((o) => o.absentAnswers)).toEqual([
          { statuses: [410, 404] },
        ]);

        expect((await announce(orderBody([lookup([404])]))).statusCode).toBe(200);
        const narrowed = await instance();
        expect(narrowed.pendingManifest).toMatchObject({
          changed: [
            {
              name: 'record_lookup',
              otherChangedFields: ['binding'],
              bindingChangedFields: ['absent_statuses'],
              absentAnswers: { before: { statuses: [410, 404] }, after: { statuses: [404] } },
            },
          ],
          refusedOperations: ['record_lookup'],
        });
      });
    });

    // Legacy 1153: which targets a gate's change Operations may act on — announced by the gate, set by
    // a platform administrator, read by the gate before every change. Own gate id / connector.
    describe('legacy 1153 change scope', () => {
      const SCOPED_GATE = 'scoped-fixture-gate';
      const announcedScope = {
        kind: 'compose_project',
        platform: 'nexttime-ai',
        available: ['app', 'media'],
      };
      const scopedBody = {
        ...announceBody,
        gateId: SCOPED_GATE,
        connector: 'scoped-fixture',
        endpoint: 'http://127.0.0.1:5',
        displayName: 'Scoped fixture',
      };

      const instance = () =>
        callAsAdmin<GateInstanceWire>('get_gate_instance', { gateId: SCOPED_GATE });
      const allow = (changeScopeAllowed: readonly string[], gateId = SCOPED_GATE) =>
        callAsAdmin<GateInstanceWire>('update_gate_instance', { gateId, changeScopeAllowed });

      /** The list as the gate reads it, `caller` being the credential it presents. */
      function readAsGate(gateId: string, caller: 'gate' | 'gate-host' | 'llm-proxy' = 'gate') {
        return app().inject({
          method: 'GET',
          url: `/internal/gates/${gateId}/change-scope`,
          headers: {
            authorization: internalAuthorizationHeader(
              deriveInternalCredential(INTERNAL_TOKEN, caller),
            ),
          },
        });
      }

      async function scopeAudits(): Promise<unknown[]> {
        return withAdminClient(pool, async (client) => {
          const result = await client.query<{ scope: unknown }>(
            `select payload->'changeScope' as scope from audit_records
              where action = 'update_gate_instance'
                and payload->>'resourceRef' = $1 and payload ? 'changeScope'
              order by created_at`,
            [SCOPED_GATE],
          );
          return result.rows.map((row) => row.scope);
        });
      }

      it('a gate that announces none has none, and a list for it is refused', async () => {
        expect((await announce(scopedBody)).statusCode).toBe(200);
        expect((await instance()).changeScope).toBeNull();
        await expectPlatformError(() => allow(['app']), 'change_scope_not_applicable');
        expect((await readAsGate(SCOPED_GATE)).json()).toEqual({
          ok: true,
          result: { gateId: SCOPED_GATE, allowed: null },
        });
      });

      it('a gate no administrator has decided on yet: its first announcement and the next ones are kept', async () => {
        const gateId = 'scoped-undecided';
        const first = { ...announcedScope, available: ['app'] };
        const read = () => callAsAdmin<GateInstanceWire>('get_gate_instance', { gateId });
        await announce({ ...scopedBody, gateId, changeScope: first });
        expect((await read()).changeScope).toEqual({ ...first, allowed: null });
        await announce({ ...scopedBody, gateId, changeScope: announcedScope });
        expect((await read()).changeScope).toEqual({ ...announcedScope, allowed: null });
      });

      it('an announced scope is stored as not set, and follows every heartbeat of a decided gate', async () => {
        await callAsAdmin('update_gate_instance', { gateId: SCOPED_GATE, status: 'enabled' });
        await announce({ ...scopedBody, changeScope: { ...announcedScope, available: ['app'] } });
        await announce({ ...scopedBody, changeScope: announcedScope });
        const seen = await instance();
        expect(seen.changeScope).toEqual({ ...announcedScope, allowed: null });
        // Reporting what is on the host is not a change of what the gate can do: nothing to adopt.
        expect(seen.pendingManifest).toBeNull();
      });

      it('an announcement under another identity changes neither half', async () => {
        await announce({
          ...scopedBody,
          endpoint: 'http://127.0.0.1:6',
          changeScope: { ...announcedScope, platform: 'media', available: ['nexttime-ai'] },
        });
        expect((await instance()).changeScope).toEqual({ ...announcedScope, allowed: null });
        await announce({ ...scopedBody, changeScope: announcedScope });
      });

      it('the administrator sets the list; the gate reads it at once; the audit has before and after', async () => {
        // A project that is not up right now may be listed; each name is kept once, in order.
        const set = await allow(['media', 'app', 'later', 'app']);
        expect(set.changeScope?.allowed).toEqual(['app', 'later', 'media']);
        expect((await readAsGate(SCOPED_GATE)).json().result.allowed).toEqual([
          'app',
          'later',
          'media',
        ]);
        // A heartbeat never touches the list, and an update of something else leaves it.
        await announce({ ...scopedBody, changeScope: announcedScope });
        await callAsAdmin('update_gate_instance', { gateId: SCOPED_GATE, displayName: 'Renamed' });
        expect((await instance()).changeScope?.allowed).toEqual(['app', 'later', 'media']);

        await allow([]);
        expect((await readAsGate(SCOPED_GATE)).json().result.allowed).toEqual([]);
        expect(await scopeAudits()).toEqual([
          { before: null, after: ['app', 'later', 'media'] },
          { before: ['app', 'later', 'media'], after: [] },
        ]);
      });

      it('the platform’s own project is refused, nothing written', async () => {
        await expectPlatformError(
          () => allow(['app', 'nexttime-ai']),
          'change_scope_platform_project',
        );
        expect((await instance()).changeScope?.allowed).toEqual([]);
      });

      it('a list or an announcement with anything but plain project names is refused', async () => {
        for (const name of ['*', 'app*', '', 'a b', '-app', 'x'.repeat(129)]) {
          await expect(allow([name]), JSON.stringify(name)).rejects.toThrow();
        }
        const refused = await announce({
          ...scopedBody,
          changeScope: { ...announcedScope, available: ['app\u0000'] },
        });
        expect(refused.statusCode).toBe(400);
        expect((await instance()).changeScope).toEqual({ ...announcedScope, allowed: [] });
      });

      it('a gate that stops announcing one (an older image) shows none: it holds to no list; the list is kept', async () => {
        await allow(['app']);
        await announce(scopedBody);
        expect((await instance()).changeScope).toBeNull();
        await announce({ ...scopedBody, changeScope: announcedScope });
        expect((await instance()).changeScope).toEqual({ ...announcedScope, allowed: ['app'] });
      });

      it('only a packaged gate reads it, and only of a packaged instance', async () => {
        expect((await readAsGate(SCOPED_GATE, 'gate-host')).statusCode).toBe(401);
        expect((await readAsGate(SCOPED_GATE, 'llm-proxy')).statusCode).toBe(401);
        expect((await app().inject(`/internal/gates/${SCOPED_GATE}/change-scope`)).statusCode).toBe(
          401,
        );
        for (const unknown of ['no-such-gate', 'Bad%00Id']) {
          const answer = await readAsGate(unknown);
          expect(answer.statusCode, unknown).toBe(404);
          expect(answer.json().error.code).toBe('gate_not_found');
        }
        await callAsAdmin('create_gate_instance', {
          gateId: 'scoped-hosted',
          transportKind: 'mcp',
          target: 'http://hosted.example.invalid/mcp',
          credentialMode: 'shared',
        });
        expect((await readAsGate('scoped-hosted')).statusCode).toBe(404);
      });
    });

    // Legacy 1164: which of the platform's own services a gate may read the log of — announced by the
    // gate, set by a platform administrator, read by the gate before every such log. Kept next to the
    // change scope and apart from it (I-DG8). Own gate id / connector.
    describe('legacy 1164 log scope', () => {
      const LOGGED_GATE = 'logged-fixture-gate';
      const changeScope = { kind: 'compose_project', platform: 'nexttime-ai', available: ['app'] };
      const logScope = { kind: 'compose_service', available: ['kernel', 'postgres'] };
      const loggedBody = {
        ...announceBody,
        gateId: LOGGED_GATE,
        connector: 'logged-fixture',
        endpoint: 'http://127.0.0.1:5',
        displayName: 'Logged fixture',
        changeScope,
      };

      const instance = (gateId = LOGGED_GATE) =>
        callAsAdmin<GateInstanceWire>('get_gate_instance', { gateId });
      const name = (logScopeAllowed: readonly string[]) =>
        callAsAdmin<GateInstanceWire>('update_gate_instance', {
          gateId: LOGGED_GATE,
          logScopeAllowed,
        });

      /** One of the two lists as the gate reads it, `caller` being the credential it presents. */
      function readAsGate(
        gateId: string,
        caller: 'gate' | 'gate-host' | 'llm-proxy' = 'gate',
        list: 'log-scope' | 'change-scope' = 'log-scope',
      ) {
        return app().inject({
          method: 'GET',
          url: `/internal/gates/${gateId}/${list}`,
          headers: {
            authorization: internalAuthorizationHeader(
              deriveInternalCredential(INTERNAL_TOKEN, caller),
            ),
          },
        });
      }

      it('a gate that announces none holds to none: no list can be set for it', async () => {
        expect((await announce(loggedBody)).statusCode).toBe(200);
        expect((await instance()).logScope).toBeNull();
        await expectPlatformError(() => name(['kernel']), 'log_scope_not_applicable');
        expect((await readAsGate(LOGGED_GATE)).json()).toEqual({
          ok: true,
          result: { gateId: LOGGED_GATE, allowed: null },
        });
      });

      it('an announced scope is stored as not set, and follows every heartbeat of a decided gate', async () => {
        const first = { ...logScope, available: null };
        await announce({ ...loggedBody, logScope: first });
        expect((await instance()).logScope).toEqual({ announced: first, allowed: null });
        await callAsAdmin('update_gate_instance', { gateId: LOGGED_GATE, status: 'enabled' });
        await announce({ ...loggedBody, logScope });
        const seen = await instance();
        expect(seen.logScope).toEqual({ announced: logScope, allowed: null });
        expect(seen.pendingManifest).toBeNull();
        // Created with one from its first announcement on, as a gate newer than the kernel is.
        await announce({ ...loggedBody, gateId: 'logged-at-once', logScope });
        expect((await instance('logged-at-once')).logScope).toEqual({
          announced: logScope,
          allowed: null,
        });
      });

      it('an announcement under another identity changes neither half', async () => {
        await announce({
          ...loggedBody,
          endpoint: 'http://127.0.0.1:6',
          logScope: { ...logScope, available: ['other'] },
        });
        expect((await instance()).logScope).toEqual({ announced: logScope, allowed: null });
        await announce({ ...loggedBody, logScope });
      });

      it('the administrator names services; the gate reads them at once; the audit has before and after', async () => {
        // A service the gate does not report right now may be named; each is kept once, in order.
        const set = await name(['postgres', 'later', 'kernel', 'kernel']);
        expect(set.logScope?.allowed).toEqual(['kernel', 'later', 'postgres']);
        expect((await readAsGate(LOGGED_GATE)).json().result.allowed).toEqual([
          'kernel',
          'later',
          'postgres',
        ]);
        // A heartbeat never touches the list, and an update of something else leaves it.
        await announce({ ...loggedBody, logScope });
        await callAsAdmin('update_gate_instance', { gateId: LOGGED_GATE, displayName: 'Renamed' });
        expect((await instance()).logScope?.allowed).toEqual(['kernel', 'later', 'postgres']);

        await name([]);
        expect((await readAsGate(LOGGED_GATE)).json().result.allowed).toEqual([]);
        const audits = await withAdminClient(pool, async (client) => {
          const result = await client.query<{ payload: Record<string, unknown>; who: string }>(
            `select payload, actor_user_id as who from audit_records
              where action = 'update_gate_instance' and workspace_id is null
                and payload->>'resourceRef' = $1 and payload ? 'logScope'
              order by created_at`,
            [LOGGED_GATE],
          );
          return result.rows;
        });
        expect(audits.map((row) => row.payload.logScope)).toEqual([
          { before: null, after: ['kernel', 'later', 'postgres'] },
          { before: ['kernel', 'later', 'postgres'], after: [] },
        ]);
        expect(audits.map((row) => row.who)).toEqual([admin.id, admin.id]);
        expect(audits.some((row) => 'changeScope' in row.payload)).toBe(false);
      });

      it('the two lists do not touch: setting either leaves the other as it was', async () => {
        const both = async () => {
          const { changeScope: change, logScope: log } = await instance();
          const asRead = await Promise.all(
            (['change-scope', 'log-scope'] as const).map(
              async (list) =>
                (await readAsGate(LOGGED_GATE, 'gate', list)).json().result.allowed as unknown,
            ),
          );
          expect([change?.allowed, log?.allowed]).toEqual(asRead);
          return asRead;
        };
        await name(['kernel']);
        expect(await both()).toEqual([null, ['kernel']]);
        await callAsAdmin('update_gate_instance', {
          gateId: LOGGED_GATE,
          changeScopeAllowed: ['app'],
        });
        expect(await both()).toEqual([['app'], ['kernel']]);
        await name([]);
        expect(await both()).toEqual([['app'], []]);
      });

      it('a list or an announcement with anything but plain service names is refused', async () => {
        for (const bad of ['*', 'kern*', '', 'a b', '-x', 'x'.repeat(129)]) {
          await expect(name([bad]), JSON.stringify(bad)).rejects.toThrow();
        }
        const refused = await announce({ ...loggedBody, logScope: { ...logScope, extra: 1 } });
        expect(refused.statusCode).toBe(400);
        expect((await instance()).logScope).toEqual({ announced: logScope, allowed: [] });
      });

      it('a gate that stops announcing one (an older image) checks no list: names come off it, none go on', async () => {
        await name(['kernel', 'postgres']);
        await announce(loggedBody);
        const older = await instance();
        // The list is kept and shown, with nobody keeping to it; the change scope is as it was.
        expect(older.logScope).toEqual({ announced: null, allowed: ['kernel', 'postgres'] });
        expect(older.changeScope).toEqual({ ...changeScope, allowed: ['app'] });
        await expectPlatformError(() => name(['kernel', 'caddy']), 'log_scope_not_applicable');
        expect((await instance()).logScope?.allowed).toEqual(['kernel', 'postgres']);
        expect((await name(['kernel'])).logScope).toEqual({ announced: null, allowed: ['kernel'] });
        await expectPlatformError(() => name(['kernel', 'postgres']), 'log_scope_not_applicable');
        expect((await name([])).logScope).toEqual({ announced: null, allowed: [] });
        await announce({ ...loggedBody, logScope });
        await name(['kernel']);
        expect((await instance()).logScope).toEqual({ announced: logScope, allowed: ['kernel'] });
        // One nobody has enabled yet, with no list set, has nothing left of it.
        expect((await instance('logged-at-once')).logScope?.announced).toEqual(logScope);
        await announce({ ...loggedBody, gateId: 'logged-at-once' });
        expect((await instance('logged-at-once')).logScope).toBeNull();
      });

      it('only a packaged gate reads it, and only of a packaged instance', async () => {
        expect((await readAsGate(LOGGED_GATE, 'gate-host')).statusCode).toBe(401);
        expect((await readAsGate(LOGGED_GATE, 'llm-proxy')).statusCode).toBe(401);
        expect((await app().inject(`/internal/gates/${LOGGED_GATE}/log-scope`)).statusCode).toBe(
          401,
        );
        await callAsAdmin('create_gate_instance', {
          gateId: 'logged-hosted',
          transportKind: 'mcp',
          target: 'http://hosted.example.invalid/mcp',
          credentialMode: 'shared',
        });
        for (const unknown of ['no-such-gate', 'Bad%00Id', 'logged-hosted']) {
          const answer = await readAsGate(unknown);
          expect(answer.statusCode, unknown).toBe(404);
          expect(answer.json().error.code).toBe('gate_not_found');
        }
      });

      it('a workspace neither sets it nor sees it, its owner included', async () => {
        await expect(
          callAsOwner('update_gate_instance', { gateId: LOGGED_GATE, logScopeAllowed: ['kernel'] }),
        ).rejects.toThrow();
        await expect(callAsOwner('get_gate_instance', { gateId: LOGGED_GATE })).rejects.toThrow();
        const listed = await callAsOwner<{ items: { gateId: string }[] }>(
          'list_available_gate_instances',
        );
        const shown = listed.items.find((item) => item.gateId === LOGGED_GATE);
        expect(shown).toBeDefined();
        expect(JSON.stringify(shown)).not.toMatch(/logScope|log_scope|postgres/);
        expect((await instance()).logScope?.allowed).toEqual(['kernel']);
      });
    });

    describe('legacy 1185 a gate whose own configuration refuses some of its Operations', () => {
      const PARTIAL_GATE = 'partial-fixture-gate';
      const partialBody = {
        ...announceBody,
        gateId: PARTIAL_GATE,
        connector: 'partial-fixture',
        endpoint: 'http://127.0.0.1:7',
        displayName: 'Partial fixture',
      };
      const refusing = { ...partialBody, unusableOperations: [OBSERVE_OP.name] };
      const misconfigured = {
        health: 'misconfigured',
        unusableOperations: [OBSERVE_OP.name],
      };
      const NIL = {
        workspaceId: '00000000-0000-0000-0000-000000000000',
        principalId: '00000000-0000-0000-0000-000000000000',
      };

      async function shown() {
        const instance = await callAsAdmin<GateInstanceWire>('get_gate_instance', {
          gateId: PARTIAL_GATE,
        });
        expect(GateInstanceWireSchema.parse(instance)).toEqual(instance);
        const { health, unusableOperations } = instance;
        return unusableOperations === undefined ? { health } : { health, unusableOperations };
      }
      const answerHealth = (answer: Record<string, unknown>) =>
        setGatekeeperReadHandlerDeps({
          gatekeeperClient: {
            health: async () => answer,
            describeOperations: async () => ({ operations: [OBSERVE_OP, EXECUTE_OP] }),
          } as unknown as GatekeeperClient,
        });
      afterEach(() => setGatekeeperReadHandlerDeps({}));

      it('its heartbeats say so, before and after an administrator decides on it, until it is put right', async () => {
        expect((await announce(refusing)).statusCode).toBe(200);
        expect(await shown()).toEqual(misconfigured);
        await announce(partialBody);
        expect(await shown()).toEqual({ health: 'ok' });
        await announce(refusing);
        expect(await shown()).toEqual(misconfigured);

        // The administrator may still enable it: its other Operations work.
        await callAsAdmin('update_gate_instance', { gateId: PARTIAL_GATE, status: 'enabled' });
        await announce(partialBody);
        expect(await shown()).toEqual({ health: 'ok' });
        await announce(refusing);
        expect(await shown()).toEqual(misconfigured);
        // Its policy was changed and now refuses another one: the names are the latest it said.
        await announce({ ...partialBody, unusableOperations: [EXECUTE_OP.name] });
        expect(await shown()).toEqual({ ...misconfigured, unusableOperations: [EXECUTE_OP.name] });
        await announce(refusing);
        expect(await shown()).toEqual(misconfigured);
        const instance = await callAsAdmin<GateInstanceWire>('get_gate_instance', {
          gateId: PARTIAL_GATE,
        });
        expect(instance).toMatchObject({ status: 'enabled', pendingManifest: null });
      });

      it('a name it does not list does not count', async () => {
        await announce({ ...partialBody, unusableOperations: ['not.listed'] });
        expect(await shown()).toEqual({ health: 'ok' });
        await announce({ ...partialBody, unusableOperations: ['not.listed', OBSERVE_OP.name] });
        expect(await shown()).toEqual(misconfigured);
      });

      it('an announcement under another identity changes no name; the health is unknown as for any gate', async () => {
        await announce({ ...partialBody, endpoint: 'http://127.0.0.1:8' });
        expect(await shown()).toEqual({ health: 'unknown' });
        await announce(refusing);
        expect(await shown()).toEqual(misconfigured);
      });

      it('platform_status counts it as degraded, not as up', async () => {
        const status = await callAsAdmin<PlatformStatusWire>('platform_status');
        expect(status.health.filter((entry) => entry.service === 'gate:Partial fixture')).toEqual([
          expect.objectContaining({
            status: 'degraded',
            // Why, as far as a status line says it: the instance names the Operations.
            detail: expect.stringMatching(/^health=misconfigured; refusedOperations=1\/2; trust=/),
          }),
        ]);
      });

      it('test_gate_instance records what the gate says now, and still counts what it describes', async () => {
        const test = () =>
          callAsAdmin<GateInstanceTestResultWire>('test_gate_instance', { gateId: PARTIAL_GATE });
        answerHealth({ status: 'ok' });
        expect(await test()).toMatchObject({ health: 'ok', describedOperationCount: 2 });
        expect(await shown()).toEqual({ health: 'ok' });

        answerHealth({ status: 'degraded', unusableOperations: [EXECUTE_OP.name] });
        expect(await test()).toMatchObject({
          health: 'misconfigured',
          unusableOperations: [EXECUTE_OP.name],
          describedOperationCount: 2,
        });
        expect(await shown()).toEqual({
          health: 'misconfigured',
          unusableOperations: [EXECUTE_OP.name],
        });

        // As in a heartbeat, a name it does not list does not count.
        answerHealth({
          status: 'degraded',
          unusableOperations: ['not.listed', EXECUTE_OP.name],
        });
        expect(await test()).toMatchObject({ unusableOperations: [EXECUTE_OP.name] });
        // None left: it still said it is not well, as when it names none.
        answerHealth({ status: 'degraded', unusableOperations: ['not.listed'] });
        expect(await test()).toMatchObject({ health: 'unreachable' });
        expect(await shown()).toEqual({ health: 'unreachable' });

        answerHealth({ status: 'degraded', detail: 'slow' });
        expect(await test()).toMatchObject({
          health: 'unreachable',
          describedOperationCount: null,
        });
        expect(await shown()).toEqual({ health: 'unreachable' });
        await announce(refusing);
      });

      it('get_gatekeeper gives a workspace the same, naming the Operations it shows', async () => {
        const { gatekeeperId } = await previewThenEnable(PARTIAL_GATE);
        answerHealth({
          status: 'degraded',
          unusableOperations: [OBSERVE_OP.name, 'not.in.this.workspace'],
        });
        const read = async () => {
          const got = await callAsOwner<GatekeeperDetailWire>('get_gatekeeper', { gatekeeperId });
          expect(GatekeeperDetailWireSchema.parse(got)).toEqual(got);
          return got;
        };
        expect(await read()).toMatchObject(misconfigured);
        const listed = await callAsOwner<ListEnvelope<AvailableGateInstanceWire>>(
          'list_available_gate_instances',
        );
        expect(listed.items.find((i) => i.gateId === PARTIAL_GATE)?.health).toBe('misconfigured');

        answerHealth({ status: 'ok' });
        expect(await read()).not.toHaveProperty('unusableOperations');
      });

      it('the database refuses misconfigured without a name, and takes what the previous release writes', async () => {
        const write = (set: string) =>
          withWorkspace(
            pool,
            NIL,
            (client) =>
              client.query(`update gate_instances set ${set} where gate_id = $1`, [PARTIAL_GATE]),
            { skipRoleSwitch: true },
          );
        await expect(
          write(`health = 'misconfigured', unusable_operations = '{}'`),
        ).rejects.toMatchObject({ constraint: 'gate_instances_misconfigured_names_operations' });
        await expect(write(`health = 'broken'`)).rejects.toMatchObject({
          constraint: 'gate_instances_health_check',
        });
        await write(`health = 'ok'`);
        expect(await shown()).toEqual({ health: 'ok' });
      });
    });

    // Last in the file: the instance it creates is one more under the packaged connector.
    describe('S11 GO12 (I-Q4) a valid target declaration', () => {
      it('is announced; the instance lists the declaring Operation', async () => {
        const restartThing: Operation = {
          ...EXECUTE_OP,
          name: 'restart_thing',
          params_schema: {
            type: 'object',
            properties: { id: { type: 'string' } },
            required: ['id'],
          },
          writes: ['Thing'],
          target: { object_type: 'Thing', params: ['id'] },
        };
        const valid = await announce({
          ...announceBody,
          gateId: 'target-fixture-gate',
          operations: [OBSERVE_OP, restartThing],
        });
        expect(valid.statusCode).toBe(200);
        expect(valid.json().result).toMatchObject({ gateId: 'target-fixture-gate', created: true });
        const instance = await callAsAdmin<GateInstanceWire>('get_gate_instance', {
          gateId: 'target-fixture-gate',
        });
        expect(instance.operations.map((o) => o.name).sort()).toEqual(
          [OBSERVE_OP.name, 'restart_thing'].sort(),
        );
      });
    });
  },
);
