import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Operation, Role } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { type PoolLike, createPool, withWorkspace } from '../../adapters/db/pool.js';
import type {
  GateTarget,
  GatekeeperClient,
  GatekeeperStoreConnectedAccountInput,
} from '../../adapters/gatekeeper-client/index.js';
import {
  GatekeeperClientError,
  GatekeeperTimeoutError,
  createGateConnectionSecrets,
} from '../../adapters/gatekeeper-client/index.js';
import {
  OutboundTargetRefusedError,
  createOutboundTargetGuard,
} from '../../adapters/outbound-target/index.js';
import { getConnectionRequest, requestConnection } from '../../governance/connections/index.js';
import { findGatekeepersByEndpoint, getGatekeeper } from '../../governance/gatekeepers/index.js';
import { mapCapabilityError } from '../../interfaces/http/capability-route.js';
import { queryAudit } from '../../substrate/audit/index.js';
import { GatekeeperLandingRefusedError, findSelfConnection } from '../gates/index.js';
import {
  ConnectionCredentialRequiredError,
  ConnectionEndpointIsPlatformGateError,
  type ConnectionHandlerDeps,
  ConnectionManifestFetchError,
  ConnectionSecretConflictError,
  ConnectionSecretExpiredError,
  ConnectionSecretInUseError,
  ConnectionSecretInvalidError,
  ConnectorNotSelfServeError,
  consumeIssuedConnectionSecret,
  createConnectionHandler,
  credentialLeftOnGateOf,
  requestConnectionHandler,
  setConnectionHandlerDeps,
} from './connection-handlers.js';
import { dispatchCapability } from './dispatch.js';
import { resolveGateTarget } from './gate-target.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * application/gateway/connection-handlers.test: DB-gated (real Postgres; auto-skip without
 * DATABASE_URL) unit-level tests for `create_connection`'s handler logic against a **fake**
 * `GatekeeperClient` (no real HTTP gate server, unlike connection-flow.integration.test.ts's own
 * end-to-end suite) — the `describe_operations` manifest-resolution fallback (no `manifestSource`
 * given), the `credentialKind` default/validation rules, and the redaction contract (docs/
 * development-tasks.md S2.13: "credential ... never persisted in the kernel ... redact before
 * writeAudit"). The real-gate, real-OpenAPI-import, real-ConnectedAccountStore end-to-end path,
 * and the "credential string appears in no kernel table" full-schema proof, live in
 * connection-flow.integration.test.ts — this file only needs a fake client's recorded call
 * arguments to prove the same redaction contract at the handler-orchestration level.
 *
 * R-01 / R-27 (2026-10-02 review): the first `describe` below needs no database (a stub
 * `PoolClient` that answers the connector-mode read with the given mode and every other query with
 * no rows) and always runs — the outbound-target predicate refusing owner-supplied URLs before any
 * fetch, the connection-secret checks, and R-40's connector three-state refusal. The
 * DB-gated suite proves the same through `dispatchCapability`: what credential the fake gate is
 * addressed with, the salt on the Gatekeeper, rotation, and the audit redaction.
 */

const GATE_TOKEN = 'connection-handlers-test-gate-token-0123456789';
const PUBLIC_ADDRESS = '93.184.216.34';

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

function humanCaller(workspaceId: string, principalId: string, role: Role): ResolvedCaller {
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

const FAKE_DESCRIBED_OPERATIONS: Operation[] = [
  {
    name: 'stock.get',
    binding: { kind: 'http', method: 'GET', path: '/stocks' },
    params_schema: {},
    mode: 'observe',
    blast_radius: 'low',
    reversibility: false,
    auto_approvable: true,
    await_decision: false,
    reads: [],
    writes: [],
  },
];

/** Records every call made to it — never performs real network I/O. */
function createFakeGatekeeperClient() {
  const storeConnectedAccountCalls: {
    endpoint: string;
    input: GatekeeperStoreConnectedAccountInput;
  }[] = [];
  const targets: GateTarget[] = [];
  const client: GatekeeperClient = {
    describeOperations: async (target) => {
      targets.push(target);
      return { operations: FAKE_DESCRIBED_OPERATIONS };
    },
    observe: async () => {
      throw new Error('not implemented');
    },
    simulate: async () => {
      throw new Error('not implemented');
    },
    apply: async () => {
      throw new Error('not implemented');
    },
    lookupApply: async () => {
      throw new Error('not implemented');
    },
    revert: async () => {
      throw new Error('not implemented');
    },
    health: async () => ({ status: 'ok' }),
    storeConnectedAccount: async (target, input) => {
      targets.push(target);
      storeConnectedAccountCalls.push({ endpoint: target.endpoint, input });
    },
    deleteConnectedAccount: async () => {},
  };
  return { client, storeConnectedAccountCalls, targets };
}

/** A `PoolClient` stand-in for handler-level tests that never reach a write: the connector-mode
 *  read (R-40) answers `connectorMode`, every other query (the catalog read, the salt-reuse lookup)
 *  answers with no rows. Records every query's SQL. */
function stubClient(connectorMode: string | null): PoolClient & { readonly sql: string[] } {
  const sql: string[] = [];
  return {
    sql,
    query: async (text: string) => {
      sql.push(text);
      if (/from connectors where name/.test(text) && connectorMode !== null) {
        return { rows: [{ mode: connectorMode }], rowCount: 1 };
      }
      // Legacy 711: every secret these cases present is fresh (the ledger's own cases are below,
      // on a real database).
      if (/update connection_secret_issuances/.test(text)) return { rows: [], rowCount: 1 };
      if (/from connection_secret_issuances/.test(text)) {
        return { rows: [{ consumed_by: null, live: true }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {},
  } as unknown as PoolClient & { readonly sql: string[] };
}

const EMPTY_CLIENT = stubClient('self_serve');
/** Where the part after the call's commit (legacy 1074 site 10) takes its connections. */
const EMPTY_POOL: PoolLike = { connect: async () => EMPTY_CLIENT };

describe('create_connection before any fetch (R-27 predicate, R-01 secret) — no database', () => {
  const WORKSPACE = randomUUID();
  const OWNER = randomUUID();
  const secrets = createGateConnectionSecrets(GATE_TOKEN);

  function wire() {
    const fake = createFakeGatekeeperClient();
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}'));
    setConnectionHandlerDeps({
      gatekeeperClient: fake.client,
      connectionSecrets: secrets,
      fetchImpl,
      // The production guard over a public resolver: the review's targets are refused by the rules
      // themselves, not by a stub.
      outboundTargetGuard: createOutboundTargetGuard({
        policy: { platformSubnets: [] },
        resolve: async () => [PUBLIC_ADDRESS],
      }),
    });
    return { fake, fetchImpl };
  }

  /** The handler, then what it does once the call has committed — as dispatch runs them. */
  async function call(params: Record<string, unknown>) {
    const checked = await createConnectionHandler(EMPTY_CLIENT, WORKSPACE, params, {
      channel: 'human',
      principalId: OWNER,
    });
    return checked.afterCommit ? checked.afterCommit(EMPTY_POOL) : checked.result;
  }

  it("refuses the review's scenario — an mcp manifestSource aimed at worker-supervisor — before any fetch", async () => {
    const { fake, fetchImpl } = wire();
    const thrown = await call({
      kind: 'mcp',
      target: 'x',
      endpoint: 'https://gate.owner.example',
      credentialKind: 'shared',
      connectionSecret: secrets.mint(WORKSPACE).secret,
      manifestSource: `http://worker-supervisor:8081/task/${randomUUID()}/terminate`,
    }).catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(OutboundTargetRefusedError);
    expect(thrown).toMatchObject({ code: 'connection_target_refused', reason: 'bare-hostname' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(fake.targets).toEqual([]);
  });

  it.each([
    ['http', 'GET responded 307, a redirect to "/openapi.json/"'],
    ['mcp', 'mcp transport: tools/list responded 307, a redirect to "/openapi.json/"'],
  ])(
    'a %s manifestSource that redirects fails saying where it pointed, without following it (review of #532, item 4)',
    async (kind, expected) => {
      const { fetchImpl } = wire();
      fetchImpl.mockImplementation(
        async () =>
          new Response('moved', {
            status: 307,
            headers: { location: '/openapi.json/?token=t0k3n' },
          }),
      );
      const thrown = await call({
        kind,
        target: 'x',
        endpoint: 'https://gate.owner.example',
        credentialKind: 'shared',
        connectionSecret: secrets.mint(WORKSPACE).secret,
        manifestSource: 'https://api.owner.example/openapi.json',
      }).catch((err: unknown) => err);
      expect(thrown).toBeInstanceOf(ConnectionManifestFetchError);
      const message = (thrown as Error).message;
      expect(message).toContain(expected);
      expect(message).not.toContain('t0k3n');
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(fetchImpl.mock.calls[0]?.[1]?.redirect).toBe('manual');
    },
  );

  it('an OpenAPI manifestSource larger than 16 MiB fails the fetch, saying so, and is not read on (legacy 797)', async () => {
    const { fetchImpl } = wire();
    let pulls = 0;
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    fetchImpl.mockImplementation(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulls += 1;
              controller.enqueue(chunk);
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    );
    const thrown = await call({
      kind: 'http',
      target: 'x',
      endpoint: 'https://gate.owner.example',
      credentialKind: 'shared',
      connectionSecret: secrets.mint(WORKSPACE).secret,
      manifestSource: 'https://api.owner.example/openapi.json',
    }).catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(ConnectionManifestFetchError);
    expect((thrown as Error).message).toBe(
      'create_connection: failed to fetch manifestSource "https://api.owner.example/openapi.json": the OpenAPI document is larger than 16 MiB: serve a document with only the paths this gate needs, or write its manifest by hand',
    );
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(20);
  });

  it('an MCP manifestSource whose tools/list answer passes 16 MiB fails the fetch, saying so (#501 review of #1374)', async () => {
    const { fetchImpl } = wire();
    let pulls = 0;
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    fetchImpl.mockImplementation(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulls += 1;
              controller.enqueue(chunk);
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    );
    const thrown = await call({
      kind: 'mcp',
      target: 'x',
      endpoint: 'https://gate.owner.example',
      credentialKind: 'shared',
      connectionSecret: secrets.mint(WORKSPACE).secret,
      manifestSource: 'https://api.owner.example/mcp',
    }).catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(ConnectionManifestFetchError);
    expect((thrown as Error).message).toBe(
      'create_connection: failed to fetch manifestSource "https://api.owner.example/mcp": mcp transport: tools/list: the target answered (status 200) but its answer is larger than 16 MiB — it had the request and may have run it',
    );
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(20);
  });

  it.each([
    ['http', 'https://api.owner.example/openapi.json'],
    ['mcp', 'https://api.owner.example/mcp'],
  ])(
    'a failed %s manifest fetch names the URL by origin and path only, and scrubs the reason (review of #538, item 2)',
    async (kind, base) => {
      const { fetchImpl } = wire();
      // Synthetic, key-shaped — never a real credential.
      const key = 'sk-ant-abcdefghijklmnopqrstuvwxyz0123';
      fetchImpl.mockImplementation(async () =>
        kind === 'http'
          ? new Response('nope', { status: 401 })
          : new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                error: { code: -1, message: `bad key ${key}` },
              }),
            ),
      );
      const thrown = await call({
        kind,
        target: 'x',
        endpoint: 'https://gate.owner.example',
        credentialKind: 'shared',
        connectionSecret: secrets.mint(WORKSPACE).secret,
        // A user name, a password or a secret query parameter is refused before any fetch
        // (legacy 186); a plain query and a fragment still never reach the message.
        manifestSource: `${base}?ref=k3y#frag`,
      }).catch((err: unknown) => err);
      expect(thrown).toBeInstanceOf(ConnectionManifestFetchError);
      const message = (thrown as Error).message;
      expect(message).toContain(`failed to fetch manifestSource "${base}"`);
      for (const leak of ['k3y', 'frag', key]) {
        expect(message).not.toContain(leak);
      }
    },
  );

  it.each([
    ['http://worker-supervisor:8081', 'bare-hostname'],
    ['http://localhost:8090', 'bare-hostname'],
    ['http://127.0.0.1:8090', 'loopback'],
    ['http://169.254.169.254/', 'link-local'],
    // Legacy 413: the resolver here answers with a public address, so plain http:// is refused.
    ['http://gate.owner.example:8090', 'plaintext-public'],
  ])('refuses endpoint %s (%s) before calling it', async (endpoint, reason) => {
    const { fake, fetchImpl } = wire();
    await expect(
      call({
        kind: 'cli',
        target: 'x',
        endpoint,
        credentialKind: 'shared',
        connectionSecret: secrets.mint(WORKSPACE).secret,
      }),
    ).rejects.toMatchObject({ code: 'connection_target_refused', reason });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(fake.targets).toEqual([]);
  });

  // Legacy 413: a connected account's credential is never posted to a plain http:// public
  // endpoint, and a manifest is never fetched over plain http:// from the public internet.
  it.each([
    [
      'endpoint',
      {
        endpoint: 'http://gate.owner.example:8090',
        credentialKind: 'connected_account',
        credentials: { token: 'synthetic-not-a-secret' },
      },
    ],
    ['manifestSource', { manifestSource: 'http://api.owner.example/openapi.json' }],
  ])('refuses a plain http:// public %s before contacting anything', async (field, override) => {
    const { fake, fetchImpl } = wire();
    const thrown = await call({
      kind: 'http',
      target: 'x',
      endpoint: 'https://gate.owner.example',
      credentialKind: 'shared',
      connectionSecret: secrets.mint(WORKSPACE).secret,
      manifestSource: 'https://api.owner.example/openapi.json',
      ...override,
    }).catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(OutboundTargetRefusedError);
    expect(thrown).toMatchObject({ code: 'connection_target_refused', reason: 'plaintext-public' });
    expect((thrown as Error).message).toMatch(new RegExp(`^${field} "[a-z.]+" is refused: `));
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(fake.targets).toEqual([]);
  });

  it.each([
    ['target', { target: 'https://ops:abcdefghijklmnopqrstuvwxyz0123@grafana.example.invalid' }],
    ['endpoint', { endpoint: 'https://gate.owner.example/?token=abcdefghijklmnopqrstuvwxyz0123' }],
    ['endpoint', { endpoint: 'https://ops:abcdefghijklmnopqrstuvwxyz0123@gate.owner.example' }],
    [
      'manifestSource',
      {
        manifestSource:
          'https://api.owner.example/openapi.json?access_token=abcdefghijklmnopqrstuvwxyz0123',
      },
    ],
    [
      'manifestSource',
      { manifestSource: 'https://ops:abcdefghijklmnopqrstuvwxyz0123@api.owner.example/mcp' },
    ],
  ])(
    'refuses a credential in the %s before contacting anything or writing a row (legacy 186)',
    async (field, override) => {
      const { fake, fetchImpl } = wire();
      const client = stubClient('self_serve');
      const thrown = await createConnectionHandler(
        client,
        WORKSPACE,
        {
          kind: 'http',
          target: 'x',
          endpoint: 'https://gate.owner.example',
          credentialKind: 'shared',
          connectionSecret: secrets.mint(WORKSPACE).secret,
          manifestSource: 'https://api.owner.example/openapi.json',
          ...override,
        },
        { channel: 'human', principalId: OWNER },
      ).catch((err: unknown) => err);
      expect(thrown).toMatchObject({
        code: 'credentials_in_connection_params',
        details: { field },
      });
      expect((thrown as Error).message).not.toContain('abcdefghijklmnopqrstuvwxyz0123');
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(fake.targets).toEqual([]);
      expect(client.sql.filter((sql) => /^\s*insert/i.test(sql))).toEqual([]);
    },
  );

  it('requires a connectionSecret minted for this workspace, before contacting anything', async () => {
    const { fake } = wire();
    const base = {
      kind: 'cli',
      target: 'x',
      endpoint: 'https://gate.owner.example',
      credentialKind: 'shared',
    };
    await expect(call(base)).rejects.toBeInstanceOf(ConnectionSecretInvalidError);
    await expect(
      call({ ...base, connectionSecret: secrets.mint(randomUUID()).secret }),
    ).rejects.toBeInstanceOf(ConnectionSecretInvalidError);
    await expect(call({ ...base, connectionSecret: GATE_TOKEN })).rejects.toBeInstanceOf(
      ConnectionSecretInvalidError,
    );
    expect(fake.targets).toEqual([]);
  });

  it.each([['disabled'], ['platform_preset'], [null]])(
    'R-40: refuses create_connection and request_connection when the connector is %s, before anything else',
    async (mode) => {
      const { fake, fetchImpl } = wire();
      const client = stubClient(mode);
      const thrown = await createConnectionHandler(
        client,
        WORKSPACE,
        {
          kind: 'ssh',
          target: 'x',
          endpoint: 'https://gate.owner.example',
          credentialKind: 'shared',
          connectionSecret: secrets.mint(WORKSPACE).secret,
        },
        { channel: 'human', principalId: OWNER },
      ).catch((err: unknown) => err);
      expect(thrown).toBeInstanceOf(ConnectorNotSelfServeError);
      expect(thrown).toMatchObject({ code: 'connector_not_self_serve', connector: 'ssh', mode });
      // Nothing but the connector read ran: no catalog read, no salt lookup, no fetch, no gate call.
      expect(client.sql).toHaveLength(1);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(fake.targets).toEqual([]);

      await expect(
        requestConnectionHandler(
          stubClient(mode),
          WORKSPACE,
          { kind: 'ssh', target: 'x' },
          { channel: 'handle', principalId: OWNER },
        ),
      ).rejects.toMatchObject({ code: 'connector_not_self_serve' });
    },
  );

  it('legacy 1074 site 10 (review #501): a store whose answer was lost and that cannot be withdrawn — the caller is told the gate may have kept the credential', async () => {
    const fake = createFakeGatekeeperClient();
    const withdrawn: string[] = [];
    setConnectionHandlerDeps({
      gatekeeperClient: {
        ...fake.client,
        storeConnectedAccount: async () => {
          throw new GatekeeperTimeoutError(
            'gatekeeper client: gate/connected-accounts timed out after 1ms',
            'gate/connected-accounts',
          );
        },
        deleteConnectedAccount: async (_target, onBehalfOf) => {
          withdrawn.push(onBehalfOf);
          throw new Error('synthetic delete failure');
        },
      },
      connectionSecrets: secrets,
      outboundTargetGuard: async () => {},
      refusalCodeOf: (err) => mapCapabilityError(err).code,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let thrown: unknown;
    try {
      thrown = await call({
        kind: 'http',
        target: 'x',
        endpoint: 'https://gate.owner.example',
        connectionSecret: secrets.mint(WORKSPACE).secret,
        credentials: { token: 'synthetic-token-answer-lost' },
      }).catch((err: unknown) => err);
    } finally {
      warn.mockRestore();
    }
    expect(thrown).toBeInstanceOf(GatekeeperTimeoutError);
    expect(withdrawn).toEqual([OWNER]);
    expect((thrown as Error).message).toContain(
      'the gate may have stored the credential, and it could not be withdrawn',
    );
    // P2 (UX review of #1769): said in the error's structure too, for the console to show.
    expect(credentialLeftOnGateOf(thrown)).toBe('possibly_stored');
    expect(mapCapabilityError(thrown).details).toEqual({ credentialLeftOnGate: 'possibly_stored' });
  });

  it('legacy 1074 site 10: a connection.not_created row that cannot be written changes nothing else — the credential is still withdrawn and the caller still gets the refusal', async () => {
    const fake = createFakeGatekeeperClient();
    const withdrawn: string[] = [];
    let connectorReads = 0;
    const client = {
      query: async (text: string) => {
        if (/from connectors where name/.test(text)) {
          connectorReads += 1;
          // Self-serve for the call's checks; disabled by the time it lands.
          const mode = connectorReads === 1 ? 'self_serve' : 'disabled';
          return { rows: [{ mode }], rowCount: 1 };
        }
        if (/insert into audit_records/.test(text)) {
          throw new Error('synthetic audit write failure');
        }
        if (/from connection_secret_issuances/.test(text)) {
          return { rows: [{ consumed_by: null, live: true }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => {},
    } as unknown as PoolClient;
    setConnectionHandlerDeps({
      gatekeeperClient: {
        ...fake.client,
        deleteConnectedAccount: async (_target, onBehalfOf) => {
          withdrawn.push(onBehalfOf);
        },
      },
      connectionSecrets: secrets,
      outboundTargetGuard: async () => {},
      refusalCodeOf: (err) => mapCapabilityError(err).code,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let warned: unknown[][] = [];
    let thrown: unknown;
    try {
      const checked = await createConnectionHandler(
        client,
        WORKSPACE,
        {
          kind: 'http',
          target: 'x',
          endpoint: 'https://gate.owner.example',
          connectionSecret: secrets.mint(WORKSPACE).secret,
          credentials: { token: 'synthetic-token-not-logged' },
        },
        { channel: 'human', principalId: OWNER },
      );
      thrown = await checked
        .afterCommit?.({ connect: async () => client })
        .catch((err: unknown) => err);
    } finally {
      warned = [...warn.mock.calls];
      warn.mockRestore();
    }
    expect(thrown).toBeInstanceOf(ConnectorNotSelfServeError);
    expect(fake.storeConnectedAccountCalls).toHaveLength(1);
    expect(withdrawn).toEqual([OWNER]);
    const lines = warned.map((args) => args.map(String).join(' '));
    expect(lines.map((line) => JSON.parse(line))).toContainEqual({
      event: 'create_connection.not_created_unrecorded',
      workspaceId: WORKSPACE,
      stage: 'landing',
      code: 'connector_not_self_serve',
      auditCode: 'internal_error',
    });
    for (const line of lines) expect(line).not.toContain('synthetic-token-not-logged');
  });
});

describe.runIf(DATABASE_URL !== undefined)(
  'create_connection handler (integration, real Postgres + fake GatekeeperClient)',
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

    async function adminInsertPrincipal(role: string, displayName: string): Promise<string> {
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
      workspaceId = await adminInsertWorkspace('connection-handlers-test-workspace');
      ownerId = await adminInsertPrincipal('owner', 'owner');
    });

    afterAll(async () => {
      await pool.end();
    });

    let fake: ReturnType<typeof createFakeGatekeeperClient>;
    const secrets = createGateConnectionSecrets(GATE_TOKEN);
    /** A secret as the owner gets one: `mint_connection_secret`, which records its salt as issued
     *  (legacy 711). */
    const newSecret = async () =>
      (
        (await dispatchCapability(
          { pool },
          humanCaller(workspaceId, ownerId, 'owner'),
          'mint_connection_secret',
          {},
        )) as { connectionSecret: string }
      ).connectionSecret;
    // P0b: one Gatekeeper per address in a workspace — every case below connects its own (the fake
    // client never dials it).
    const unusedEndpoint = () => `http://127.0.0.1:1/unused-${randomUUID()}`;

    /** `fake.client` with some of its calls replaced, wired as the composition root wires the
     *  handler: these cases are about the handler, not the predicate, so the loopback test endpoint
     *  is allowed explicitly (the predicate's own cases run in the suite above). */
    function wire(
      overrides: Partial<GatekeeperClient> = {},
      depOverrides: Partial<ConnectionHandlerDeps> = {},
    ): void {
      const deps: ConnectionHandlerDeps = {
        gatekeeperClient: { ...fake.client, ...overrides },
        connectionSecrets: secrets,
        outboundTargetGuard: createOutboundTargetGuard({
          policy: { platformSubnets: [], allowHosts: ['127.0.0.1'] },
        }),
        refusalCodeOf: (err) => mapCapabilityError(err).code,
        ...depOverrides,
      };
      setConnectionHandlerDeps(deps);
    }

    beforeEach(() => {
      fake = createFakeGatekeeperClient();
      wire();
    });

    /** The audit rows of `action` this workspace has, newest last. */
    async function auditRowsOf(action: string) {
      return withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        queryAudit(client, workspaceId, { action }),
      );
    }

    /** The `create_connection` call row whose params name `target` (the row has no resource: the
     *  call commits before the Gatekeeper exists — legacy 1074 site 10). */
    async function callRowFor(target: string) {
      const rows = (await auditRowsOf('create_connection')).filter(
        (row) => (row.payload as { params?: { target?: unknown } }).params?.target === target,
      );
      expect(rows).toHaveLength(1);
      return rows[0] as NonNullable<(typeof rows)[number]>;
    }

    it('R-40: a connector the platform set to disabled refuses create_connection with 409 connector_not_self_serve', async () => {
      const setSshMode = (mode: string) =>
        withWorkspace(
          pool,
          { workspaceId, principalId: ownerId },
          (client) =>
            client.query('update connectors set mode = $1 where name = $2', [mode, 'ssh']),
          { skipRoleSwitch: true },
        );
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      await setSshMode('disabled');
      try {
        await expect(
          dispatchCapability({ pool }, owner, 'create_connection', {
            kind: 'ssh',
            target: 'example-ssh-system',
            endpoint: unusedEndpoint(),
            connectionSecret: await newSecret(),
            credentialKind: 'shared',
          }),
        ).rejects.toBeInstanceOf(ConnectorNotSelfServeError);
        expect(fake.targets).toEqual([]);
      } finally {
        await setSshMode('self_serve');
      }
    });

    it('falls back to describe_operations when manifestSource is omitted (cli/ssh, or an already-manifest-loaded http/mcp gate)', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const result = (await dispatchCapability({ pool }, owner, 'create_connection', {
        kind: 'cli',
        target: 'example-cli-system',
        endpoint: unusedEndpoint(),
        connectionSecret: await newSecret(),
        credentialKind: 'shared',
      })) as { gatekeeperId: string; importedOperationNames: readonly string[] };

      expect(result.importedOperationNames).toEqual(['stock.get']);
      expect(fake.storeConnectedAccountCalls).toEqual([]);
    });

    it('P0b: lands through the one landing path — a self origin row, attributed to the caller', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const endpoint = unusedEndpoint();
      const result = (await dispatchCapability({ pool }, owner, 'create_connection', {
        kind: 'cli',
        target: 'origin-system',
        endpoint,
        connectionSecret: await newSecret(),
        credentialKind: 'shared',
      })) as { gatekeeperId: string };

      const origin = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (c) =>
        findSelfConnection(c, workspaceId, result.gatekeeperId),
      );
      expect(origin).toMatchObject({
        connector: 'cli',
        target: 'origin-system',
        endpoint,
        connectedBy: ownerId,
        suspendedAt: null,
      });
    });

    it('P0b: a second create_connection to an address this workspace already connected is refused 409 endpoint_already_connected, before the gate is called', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const endpoint = unusedEndpoint();
      const first = (await dispatchCapability({ pool }, owner, 'create_connection', {
        kind: 'cli',
        target: 'twice-system',
        endpoint,
        connectionSecret: await newSecret(),
        credentialKind: 'shared',
      })) as { gatekeeperId: string };
      fake.targets.length = 0;

      const thrown = await dispatchCapability({ pool }, owner, 'create_connection', {
        kind: 'cli',
        target: 'twice-system-again',
        // Same address, trailing slash or not.
        endpoint: `${endpoint}/`,
        connectionSecret: await newSecret(),
        credentialKind: 'shared',
      }).catch((err: unknown) => err);
      expect(thrown).toBeInstanceOf(GatekeeperLandingRefusedError);
      expect(thrown).toMatchObject({
        code: 'endpoint_already_connected',
        gatekeeperId: first.gatekeeperId,
        // The card's name for it, so the console can say which system the address already is.
        gatekeeperName: 'twice-system',
      });
      expect(fake.targets).toEqual([]);
    });

    it("credentialKind: 'shared' never calls storeConnectedAccount, even when credentials happen to be omitted", async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      await dispatchCapability({ pool }, owner, 'create_connection', {
        kind: 'http',
        target: 'example-system',
        endpoint: unusedEndpoint(),
        connectionSecret: await newSecret(),
        credentialKind: 'shared',
      });
      expect(fake.storeConnectedAccountCalls).toEqual([]);
    });

    it('credentials given with no explicit credentialKind defaults to connected_account and posts to the gate, keyed by onBehalfOf', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const memberId = await adminInsertPrincipal('member', `member-${randomUUID()}`);

      await dispatchCapability({ pool }, owner, 'create_connection', {
        kind: 'http',
        target: 'example-system',
        endpoint: unusedEndpoint(),
        connectionSecret: await newSecret(),
        credentials: { token: 'the-credential-value' },
        onBehalfOf: memberId,
      });

      expect(fake.storeConnectedAccountCalls).toHaveLength(1);
      expect(fake.storeConnectedAccountCalls[0]?.input).toEqual({
        onBehalfOf: memberId,
        credential: { token: 'the-credential-value' },
      });
    });

    it('connected_account with no credentials → ConnectionCredentialRequiredError, before any DB write', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      await expect(
        dispatchCapability({ pool }, owner, 'create_connection', {
          kind: 'http',
          target: 'example-system',
          endpoint: unusedEndpoint(),
          connectionSecret: await newSecret(),
          credentialKind: 'connected_account',
        }),
      ).rejects.toBeInstanceOf(ConnectionCredentialRequiredError);
      expect(fake.storeConnectedAccountCalls).toEqual([]);
    });

    it('redacts `credentials` out of the audit payload (never the raw value, never omitted either)', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const result = (await dispatchCapability({ pool }, owner, 'create_connection', {
        kind: 'http',
        target: 'redacted-system',
        endpoint: unusedEndpoint(),
        connectionSecret: await newSecret(),
        credentials: { token: 'must-never-appear-in-audit' },
      })) as { gatekeeperId: string };

      const callRow = await callRowFor('redacted-system');
      expect(callRow.resourceId).toBeNull();
      const params = (callRow.payload as { params?: { credentials?: unknown } }).params;
      expect(params?.credentials).toBe('[redacted]');
      // Legacy 1074 site 10: the landing's own row names the Gatekeeper — and no credential either.
      const landed = (await auditRowsOf('gatekeeper.self_connected')).filter(
        (row) => row.resourceId === result.gatekeeperId,
      );
      expect(landed).toHaveLength(1);
      for (const row of [callRow, ...landed]) {
        expect(JSON.stringify(row.payload)).not.toContain('must-never-appear-in-audit');
      }
    });

    // R-01 / D-01 through the real dispatch path.
    it('addresses a self-connected gate with its own connection secret, never the platform credential', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const minted = (await dispatchCapability({ pool }, owner, 'mint_connection_secret', {})) as {
        connectionSecret: string;
      };
      const salt = secrets.saltOf(workspaceId, minted.connectionSecret);
      expect(salt).not.toBeNull();

      const result = (await dispatchCapability({ pool }, owner, 'create_connection', {
        kind: 'http',
        target: 'byo-system',
        endpoint: unusedEndpoint(),
        connectionSecret: minted.connectionSecret,
        credentials: { token: 'byo-credential' },
      })) as { gatekeeperId: string };

      expect(fake.targets).toHaveLength(2); // describe_operations, then the credential POST
      for (const target of fake.targets) {
        expect(target.credential).toEqual({ kind: 'connection', workspaceId, salt });
      }

      // The salt — not the secret — is on the Gatekeeper, and later calls resolve to the same
      // connection credential (no catalog instance has this endpoint).
      const target = await withWorkspace(pool, { workspaceId, principalId: ownerId }, async (c) => {
        const record = await getGatekeeper(c, workspaceId, result.gatekeeperId);
        expect(record?.connectionSecretSalt).toBe(salt);
        return record ? resolveGateTarget(c, workspaceId, record) : null;
      });
      expect(target?.credential).toEqual({ kind: 'connection', workspaceId, salt });

      // The secret never reaches the audit rows.
      const callRow = await callRowFor('byo-system');
      expect(
        (callRow.payload as { params?: { connectionSecret?: unknown } }).params?.connectionSecret,
      ).toBe('[redacted]');
      const landed = (await auditRowsOf('gatekeeper.self_connected')).filter(
        (row) => row.resourceId === result.gatekeeperId,
      );
      expect(landed).toHaveLength(1);
      for (const row of [callRow, ...landed]) {
        expect(JSON.stringify(row.payload)).not.toContain(minted.connectionSecret);
      }
    });

    it('refuses a connection secret another Gatekeeper already holds (409)', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const secret = await newSecret();
      const params = {
        kind: 'cli',
        target: 'reuse-system',
        endpoint: unusedEndpoint(),
        credentialKind: 'shared',
        connectionSecret: secret,
      };
      await dispatchCapability({ pool }, owner, 'create_connection', params);
      await expect(
        dispatchCapability({ pool }, owner, 'create_connection', {
          ...params,
          endpoint: unusedEndpoint(),
        }),
      ).rejects.toBeInstanceOf(ConnectionSecretInUseError);
    });

    it('rotate_connection_secret replaces the salt; the old secret no longer matches', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const first = await newSecret();
      const created = (await dispatchCapability({ pool }, owner, 'create_connection', {
        kind: 'cli',
        target: 'rotate-system',
        endpoint: unusedEndpoint(),
        credentialKind: 'shared',
        connectionSecret: first,
      })) as { gatekeeperId: string };

      const rotated = (await dispatchCapability({ pool }, owner, 'rotate_connection_secret', {
        gatekeeperId: created.gatekeeperId,
      })) as { gatekeeperId: string; connectionSecret: string };
      expect(rotated.gatekeeperId).toBe(created.gatekeeperId);
      expect(rotated.connectionSecret).not.toBe(first);

      const record = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (c) =>
        getGatekeeper(c, workspaceId, created.gatekeeperId),
      );
      expect(record?.connectionSecretSalt).toBe(
        secrets.saltOf(workspaceId, rotated.connectionSecret),
      );
      expect(record?.connectionSecretSalt).not.toBe(secrets.saltOf(workspaceId, first));
    });

    // Legacy 711: the ledger of issued salts (core 0058).

    /** The rows `salt` has in the ledger, read past RLS. */
    async function issuance(salt: string) {
      const result = await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        (client) =>
          client.query<{ issued_via: string; consumed_by: string | null }>(
            'select issued_via, consumed_by from connection_secret_issuances where workspace_id = $1 and salt = $2',
            [workspaceId, salt],
          ),
        { skipRoleSwitch: true },
      );
      return result.rows;
    }

    /** A promise and the function that settles it. */
    function deferred(): { promise: Promise<void>; resolve: () => void } {
      let resolve!: () => void;
      const promise = new Promise<void>((settle) => {
        resolve = settle;
      });
      return { promise, resolve };
    }

    type Settled = { value: unknown } | 'pending';
    /** What `promise` settled to within `ms`, or `'pending'`. */
    async function settledWithin(promise: Promise<unknown>, ms: number): Promise<Settled> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<'pending'>((resolve) => {
        timer = setTimeout(() => resolve('pending'), ms);
      });
      try {
        return await Promise.race([promise.then((value) => ({ value })), late]);
      } finally {
        clearTimeout(timer);
      }
    }

    async function auditIdsOf(action: string): Promise<Set<string>> {
      return new Set((await auditRowsOf(action)).map((row) => row.id));
    }

    /** The `connection.not_created` rows written since `before` was read. */
    async function notCreatedSince(before: Set<string>) {
      return (await auditRowsOf('connection.not_created')).filter((row) => !before.has(row.id));
    }

    async function gatekeeperIdsAt(endpoint: string): Promise<string[]> {
      const found = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        findGatekeepersByEndpoint(client, workspaceId, endpoint),
      );
      return found.map((entry) => entry.gatekeeperId);
    }

    const cliConnection = (target: string, connectionSecret: string) => ({
      kind: 'cli',
      target,
      endpoint: unusedEndpoint(),
      credentialKind: 'shared',
      connectionSecret,
    });

    it('legacy 711: a secret binds one connection — the one rotated away from a gate connects nothing again', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const first = await newSecret();
      const firstSalt = secrets.saltOf(workspaceId, first) as string;
      expect(await issuance(firstSalt)).toEqual([
        { issued_via: 'mint_connection_secret', consumed_by: null },
      ]);
      const created = (await dispatchCapability(
        { pool },
        owner,
        'create_connection',
        cliConnection('ledger-rotated', first),
      )) as { gatekeeperId: string };
      expect(await issuance(firstSalt)).toEqual([
        { issued_via: 'mint_connection_secret', consumed_by: 'create_connection' },
      ]);
      const rotated = (await dispatchCapability({ pool }, owner, 'rotate_connection_secret', {
        gatekeeperId: created.gatekeeperId,
      })) as { connectionSecret: string };
      expect(
        await issuance(secrets.saltOf(workspaceId, rotated.connectionSecret) as string),
      ).toEqual([
        { issued_via: 'rotate_connection_secret', consumed_by: 'rotate_connection_secret' },
      ]);

      // No Gatekeeper holds `first` any more and no proposal named it: before the ledger, it
      // connected a new gate (the review's case — a secret rotated away because it leaked).
      fake.targets.length = 0;
      const again = await dispatchCapability(
        { pool },
        owner,
        'create_connection',
        cliConnection('ledger-rotated-again', first),
      ).catch((err: unknown) => err);
      expect(again).toBeInstanceOf(ConnectionSecretInUseError);
      expect((again as Error).message).toContain('already used (create_connection)');
      // A rotation's own secret, once rotated away too, is spoken for the same way.
      await dispatchCapability({ pool }, owner, 'rotate_connection_secret', {
        gatekeeperId: created.gatekeeperId,
      });
      await expect(
        dispatchCapability(
          { pool },
          owner,
          'create_connection',
          cliConnection('ledger-rotated-twice', rotated.connectionSecret),
        ),
      ).rejects.toBeInstanceOf(ConnectionSecretInUseError);
      expect(fake.targets).toEqual([]);
    });

    it('legacy 711: a secret with no issued row, or past its 24 hours, is refused 409 connection_secret_expired before the gate is called; the next mint clears the expired row', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      // Minted (the HMAC checks out) but never recorded — one minted before the ledger.
      const unrecorded = secrets.mint(workspaceId);
      const before = await dispatchCapability(
        { pool },
        owner,
        'create_connection',
        cliConnection('ledger-unrecorded', unrecorded.secret),
      ).catch((err: unknown) => err);
      expect(before).toBeInstanceOf(ConnectionSecretExpiredError);
      expect(before).toMatchObject({ code: 'connection_secret_expired' });

      // Issued 25 hours ago, never used.
      const stale = secrets.mint(workspaceId);
      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        (client) =>
          client.query(
            `insert into connection_secret_issuances
               (workspace_id, salt, issued_via, issued_by, issued_at, expires_at)
             values ($1, $2, 'mint_connection_secret', $3,
                     now() - interval '25 hours', now() - interval '1 hour')`,
            [workspaceId, stale.salt, ownerId],
          ),
        { skipRoleSwitch: true },
      );
      await expect(
        dispatchCapability(
          { pool },
          owner,
          'create_connection',
          cliConnection('ledger-stale', stale.secret),
        ),
      ).rejects.toBeInstanceOf(ConnectionSecretExpiredError);
      expect(fake.targets).toEqual([]);
      expect(await issuance(stale.salt)).toHaveLength(1);

      // The next mint deletes it (and only rows like it): the refusal stays the same.
      const consumedBefore = await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        (client) =>
          client.query<{ n: number }>(
            'select count(*)::int as n from connection_secret_issuances where workspace_id = $1 and consumed_at is not null',
            [workspaceId],
          ),
        { skipRoleSwitch: true },
      );
      await newSecret();
      expect(await issuance(stale.salt)).toEqual([]);
      const consumedAfter = await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        (client) =>
          client.query<{ n: number }>(
            'select count(*)::int as n from connection_secret_issuances where workspace_id = $1 and consumed_at is not null',
            [workspaceId],
          ),
        { skipRoleSwitch: true },
      );
      expect(consumedAfter.rows[0]?.n).toBe(consumedBefore.rows[0]?.n);
      await expect(
        dispatchCapability(
          { pool },
          owner,
          'create_connection',
          cliConnection('ledger-stale-again', stale.secret),
        ),
      ).rejects.toBeInstanceOf(ConnectionSecretExpiredError);
    });

    it('legacy 711 / 1074 site 10: two create_connection calls presenting one secret at once — the second is refused at once as in use; one Gatekeeper, one credential sent', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const secret = await newSecret();
      const other = await newSecret();
      const storing = deferred();
      const hold = deferred();
      wire({
        // The first stops while it stores the credential: before 1074 site 10 it held the
        // consumed secret's row there, and the second waited for it.
        storeConnectedAccount: async (target, input) => {
          fake.storeConnectedAccountCalls.push({ endpoint: target.endpoint, input });
          storing.resolve();
          await hold.promise;
        },
      });
      const before = await auditIdsOf('connection.not_created');
      const first = dispatchCapability({ pool }, owner, 'create_connection', {
        kind: 'http',
        target: 'one-secret-a',
        endpoint: unusedEndpoint(),
        connectionSecret: secret,
        credentials: { token: 'one-secret-credential' },
      }).catch((err: unknown) => err);
      await storing.promise;
      let second: Settled;
      try {
        second = await settledWithin(
          dispatchCapability({ pool }, owner, 'create_connection', {
            kind: 'http',
            target: 'one-secret-b',
            endpoint: unusedEndpoint(),
            connectionSecret: secret,
            credentials: { token: 'one-secret-credential' },
          }).catch((err: unknown) => err),
          1000,
        );
      } finally {
        hold.resolve();
      }
      expect(second).not.toBe('pending');
      const refused = (second as { value: unknown }).value;
      expect(refused).toBeInstanceOf(ConnectionSecretInUseError);
      expect(mapCapabilityError(refused).code).toBe('connection_secret_in_use');
      expect(await first).toMatchObject({ gatekeeperId: expect.any(String) });
      expect(fake.storeConnectedAccountCalls).toHaveLength(1);
      expect(await notCreatedSince(before)).toEqual([
        expect.objectContaining({
          payload: expect.objectContaining({ stage: 'secret', code: 'connection_secret_in_use' }),
        }),
      ]);
      // The lock is the secret's alone: another secret goes on meanwhile.
      await expect(
        dispatchCapability(
          { pool },
          owner,
          'create_connection',
          cliConnection('one-secret-c', other),
        ),
      ).resolves.toMatchObject({ gatekeeperId: expect.any(String) });
    });

    it('legacy 711: a create_connection refused after it consumed the secret gives it back — the same secret then connects', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const secret = await newSecret();
      const salt = secrets.saltOf(workspaceId, secret) as string;
      // Consumed first, then refused by the outbound guard (accept_s2's R-27 step, which retries
      // with the same secret): the refusal rolls the consumption back with the rest.
      const refused = await dispatchCapability({ pool }, owner, 'create_connection', {
        ...cliConnection('ledger-refused', secret),
        endpoint: 'http://some-gate:8090',
      }).catch((err: unknown) => err);
      expect(refused).toBeInstanceOf(OutboundTargetRefusedError);
      expect(await issuance(salt)).toEqual([
        { issued_via: 'mint_connection_secret', consumed_by: null },
      ]);
      await expect(
        dispatchCapability(
          { pool },
          owner,
          'create_connection',
          cliConnection('ledger-refused-then-ok', secret),
        ),
      ).resolves.toMatchObject({ gatekeeperId: expect.any(String) });
      expect(await issuance(salt)).toEqual([
        { issued_via: 'mint_connection_secret', consumed_by: 'create_connection' },
      ]);
    });

    // Legacy 1074 site 10 (docs/kernel-transactions.md §3): the member credential is stored on the
    // gate before the connection lands, with no transaction open; a landing refused after it is
    // withdrawn from the gate, and the attempt is audited either way.

    it('legacy 1074 site 10: storing the credential holds no lock — another connection to the same address answers at once; the landing refused after it withdraws the credential', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const endpoint = unusedEndpoint();
      const [secret, other] = [await newSecret(), await newSecret()];
      const storing = deferred();
      const hold = deferred();
      const withdrawn: Array<{ endpoint: string; onBehalfOf: string }> = [];
      wire({
        storeConnectedAccount: async (target, input) => {
          fake.storeConnectedAccountCalls.push({ endpoint: target.endpoint, input });
          storing.resolve();
          await hold.promise;
        },
        deleteConnectedAccount: async (target, onBehalfOf) => {
          withdrawn.push({ endpoint: target.endpoint, onBehalfOf });
        },
      });
      const before = await auditIdsOf('connection.not_created');
      const first = dispatchCapability({ pool }, owner, 'create_connection', {
        kind: 'http',
        target: 'stored-then-withdrawn',
        endpoint,
        connectionSecret: secret,
        credentials: { token: 'stored-then-withdrawn-credential' },
      }).catch((err: unknown) => err);
      await storing.promise;
      let second: Settled;
      try {
        // Another secret at the same address: a fake gate takes any secret (a real one takes only
        // its own — the handler's comment says why that is enough).
        second = await settledWithin(
          dispatchCapability({ pool }, owner, 'create_connection', {
            ...cliConnection('lands-meanwhile', other),
            endpoint,
          }).catch((err: unknown) => err),
          1000,
        );
      } finally {
        hold.resolve();
      }
      expect(second).toEqual({
        value: expect.objectContaining({ gatekeeperId: expect.any(String) }),
      });
      const refused = await first;
      expect(refused).toBeInstanceOf(GatekeeperLandingRefusedError);
      expect(refused).toMatchObject({ code: 'endpoint_already_connected' });
      expect(withdrawn).toEqual([{ endpoint, onBehalfOf: ownerId }]);
      const rows = await notCreatedSince(before);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actorPrincipalId: ownerId,
        resourceId: null,
        payload: {
          connector: 'http',
          credentialKind: 'connected_account',
          stage: 'landing',
          code: 'endpoint_already_connected',
          accountOf: ownerId,
          credentialRemoved: true,
        },
      });
      // Nothing was consumed: the secret still connects (another address).
      await expect(
        dispatchCapability({ pool }, owner, 'create_connection', {
          ...cliConnection('stored-then-withdrawn-again', secret),
        }),
      ).resolves.toMatchObject({ gatekeeperId: expect.any(String) });
    });

    it('legacy 1074 site 10: a credential the gate refuses leaves nothing — no Gatekeeper, the card still open, the secret unused — and the same secret then connects', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const memberId = await adminInsertPrincipal('member', `member-${randomUUID()}`);
      const card = await withWorkspace(pool, { workspaceId, principalId: memberId }, (client) =>
        requestConnection(client, workspaceId, {
          kind: 'http',
          target: 'refused-credential',
          requestedBy: { id: memberId, kind: 'human' },
        }),
      );
      const secret = await newSecret();
      const salt = secrets.saltOf(workspaceId, secret) as string;
      const endpoint = unusedEndpoint();
      wire({
        storeConnectedAccount: async () => {
          throw new GatekeeperClientError('gate/connected-accounts: the credential was refused', {
            code: 'credential_refused',
            status: 400,
          });
        },
      });
      const before = await auditIdsOf('connection.not_created');
      const call = (token: string) =>
        dispatchCapability({ pool }, owner, 'create_connection', {
          connectionRequestId: card.id,
          kind: 'http',
          target: 'refused-credential',
          endpoint,
          connectionSecret: secret,
          credentials: { token },
        });
      const refused = await call('the-wrong-one').catch((err: unknown) => err);
      expect(refused).toBeInstanceOf(GatekeeperClientError);
      expect(await gatekeeperIdsAt(endpoint)).toEqual([]);
      expect(
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          getConnectionRequest(client, workspaceId, card.id),
        ),
      ).toMatchObject({ status: 'requested' });
      expect(await issuance(salt)).toEqual([
        { issued_via: 'mint_connection_secret', consumed_by: null },
      ]);
      const rows = await notCreatedSince(before);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        resourceType: 'connection_request',
        resourceId: card.id,
        payload: { stage: 'credential', code: 'credential_refused', accountOf: memberId },
      });
      // Nothing was stored, so nothing is withdrawn or said to be.
      expect(rows[0]?.payload).not.toHaveProperty('credentialRemoved');
      expect(JSON.stringify(rows[0]?.payload)).not.toContain('the-wrong-one');

      wire();
      await expect(call('the-right-one')).resolves.toMatchObject({
        gatekeeperId: expect.any(String),
        connectionRequestId: card.id,
      });
      // The card's requester is whose account it is, unless the call named another.
      expect(fake.storeConnectedAccountCalls.at(-1)?.input).toEqual({
        onBehalfOf: memberId,
        credential: { token: 'the-right-one' },
      });
    });

    it('legacy 1074 site 10: a withdrawal that fails is audited as such, and neither the log nor the audit row carries the address, the credential or the gate’s words', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const memberId = await adminInsertPrincipal('member', `member-${randomUUID()}`);
      const card = await withWorkspace(pool, { workspaceId, principalId: memberId }, (client) =>
        requestConnection(client, workspaceId, {
          kind: 'http',
          target: 'withdrawal-fails',
          requestedBy: { id: memberId, kind: 'human' },
        }),
      );
      // Synthetic values only. A path segment the credential rules do not recognise, a credential,
      // and the words of a gate whose DELETE failed quoting one.
      const pathPart = 'qx7Rv2opaquePathSegment9Lm4';
      const credential = 'synthetic-credential-never-shown-8Kd2';
      const gateWords = 'synthetic-gate-words-zP31';
      const endpoint = `${unusedEndpoint()}/${pathPart}`;
      const setHttpMode = (mode: string) =>
        withWorkspace(
          pool,
          { workspaceId, principalId: ownerId },
          (client) =>
            client.query('update connectors set mode = $1 where name = $2', [mode, 'http']),
          { skipRoleSwitch: true },
        );
      wire({
        // The platform closes the connector while the credential is being stored: the landing
        // checks it again and refuses.
        storeConnectedAccount: async (target, input) => {
          fake.storeConnectedAccountCalls.push({ endpoint: target.endpoint, input });
          await setHttpMode('disabled');
        },
        deleteConnectedAccount: async () => {
          throw new Error(`gate said: ${gateWords} ${credential}`);
        },
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const before = await auditIdsOf('connection.not_created');
      let refused: unknown;
      let warned: unknown[][] = [];
      try {
        refused = await dispatchCapability({ pool }, owner, 'create_connection', {
          connectionRequestId: card.id,
          kind: 'http',
          target: 'withdrawal-fails',
          endpoint,
          connectionSecret: await newSecret(),
          credentials: { token: credential },
        }).catch((err: unknown) => err);
      } finally {
        warned = [...warn.mock.calls];
        warn.mockRestore();
        await setHttpMode('self_serve');
      }
      // The caller gets the landing's refusal, its code unchanged, told what was left on the gate.
      expect(refused).toBeInstanceOf(ConnectorNotSelfServeError);
      expect(mapCapabilityError(refused).code).toBe('connector_not_self_serve');
      expect((refused as Error).message).toContain('could not be withdrawn');
      expect((refused as Error).message).not.toContain(gateWords);
      // P2 (UX review of #1769): and in the error's structure, which the console reads.
      expect(credentialLeftOnGateOf(refused)).toBe('stored');
      expect(mapCapabilityError(refused).details).toEqual({ credentialLeftOnGate: 'stored' });
      expect(await gatekeeperIdsAt(endpoint)).toEqual([]);

      const rows = await notCreatedSince(before);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        resourceType: 'connection_request',
        resourceId: card.id,
        payload: {
          stage: 'landing',
          code: 'connector_not_self_serve',
          accountOf: memberId,
          credentialRemoved: false,
        },
      });
      const lines = warned.map((args) => args.map(String).join(' '));
      const line = lines.find((text) => text.includes('credential_not_withdrawn'));
      expect(line && JSON.parse(line)).toEqual({
        event: 'create_connection.credential_not_withdrawn',
        workspaceId,
        stage: 'landing',
        code: 'connector_not_self_serve',
        withdrawCode: 'internal_error',
      });
      for (const text of [...lines, JSON.stringify(rows)]) {
        expect(text).not.toContain(pathPart);
        expect(text).not.toContain(credential);
        expect(text).not.toContain(gateWords);
      }
    });

    it('legacy 1074 site 10: the secret stays taken until the withdrawal is done — the same secret meanwhile is refused as in use', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const secret = await newSecret();
      const card = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        requestConnection(client, workspaceId, {
          kind: 'http',
          target: 'withdrawal-holds-the-secret',
          requestedBy: { id: ownerId, kind: 'human' },
        }),
      );
      const storing = deferred();
      const holdStore = deferred();
      const withdrawing = deferred();
      const holdWithdraw = deferred();
      wire({
        storeConnectedAccount: async (target, input) => {
          fake.storeConnectedAccountCalls.push({ endpoint: target.endpoint, input });
          storing.resolve();
          await holdStore.promise;
        },
        deleteConnectedAccount: async () => {
          withdrawing.resolve();
          await holdWithdraw.promise;
        },
      });
      const first = dispatchCapability({ pool }, owner, 'create_connection', {
        connectionRequestId: card.id,
        kind: 'http',
        target: 'withdrawal-holds-the-secret',
        endpoint: unusedEndpoint(),
        connectionSecret: secret,
        credentials: { token: 'withdrawal-holds-the-secret' },
      }).catch((err: unknown) => err);
      await storing.promise;
      let cancelled: Settled;
      let second: Settled = 'pending';
      try {
        // The owner declines the card while the credential is stored: nothing holds it now.
        cancelled = await settledWithin(
          dispatchCapability({ pool }, owner, 'cancel_connection_request', {
            connectionRequestId: card.id,
          }).catch((err: unknown) => err),
          1000,
        );
        holdStore.resolve();
        await withdrawing.promise;
        second = await settledWithin(
          dispatchCapability(
            { pool },
            owner,
            'create_connection',
            cliConnection('withdrawal-holds-the-secret-b', secret),
          ).catch((err: unknown) => err),
          1000,
        );
      } finally {
        holdStore.resolve();
        holdWithdraw.resolve();
      }
      expect(cancelled).toEqual({ value: expect.objectContaining({ status: 'cancelled' }) });
      expect(second).not.toBe('pending');
      expect((second as { value: unknown }).value).toBeInstanceOf(ConnectionSecretInUseError);
      const refused = await first;
      expect(mapCapabilityError(refused).code).toBe('illegal_transition');
      // Done withdrawing, the secret is free again: nothing consumed it.
      await expect(
        dispatchCapability(
          { pool },
          owner,
          'create_connection',
          cliConnection('withdrawal-holds-the-secret-c', secret),
        ),
      ).resolves.toMatchObject({ gatekeeperId: expect.any(String) });
    });

    it.each([
      [
        'a timeout',
        () =>
          new GatekeeperTimeoutError(
            'gatekeeper client: gate/connected-accounts timed out after 1ms',
            'gate/connected-accounts',
          ),
        GatekeeperTimeoutError,
        'gatekeeper_timeout',
      ],
      [
        'a connection lost after the request was sent',
        () =>
          new GatekeeperClientError(
            'gatekeeper client: gate/connected-accounts: the connection to the gate failed after the request may have been sent — the gate may have received it',
            { code: 'gate_connection_lost', status: 0 },
          ),
        GatekeeperClientError,
        'gate_connection_lost',
      ],
    ] as const)(
      'legacy 1074 site 10 (review #501): a store whose answer is lost (%s) may have stored the credential — it is withdrawn from the slot it went to, and the row says the store is unknown',
      async (_label, failure, failureClass, code) => {
        const owner = humanCaller(workspaceId, ownerId, 'owner');
        const memberId = await adminInsertPrincipal('member', `member-${randomUUID()}`);
        const card = await withWorkspace(pool, { workspaceId, principalId: memberId }, (client) =>
          requestConnection(client, workspaceId, {
            kind: 'http',
            target: 'answer-lost',
            requestedBy: { id: memberId, kind: 'human' },
          }),
        );
        const secret = await newSecret();
        const salt = secrets.saltOf(workspaceId, secret) as string;
        const endpoint = unusedEndpoint();
        const withdrawn: Array<{ endpoint: string; onBehalfOf: string }> = [];
        wire({
          // The gate keeps it, and its answer never arrives.
          storeConnectedAccount: async (target, input) => {
            fake.storeConnectedAccountCalls.push({ endpoint: target.endpoint, input });
            throw failure();
          },
          deleteConnectedAccount: async (target, onBehalfOf) => {
            withdrawn.push({ endpoint: target.endpoint, onBehalfOf });
          },
        });
        const before = await auditIdsOf('connection.not_created');
        const refused = await dispatchCapability({ pool }, owner, 'create_connection', {
          connectionRequestId: card.id,
          kind: 'http',
          target: 'answer-lost',
          endpoint,
          connectionSecret: secret,
          credentials: { token: 'answer-lost-credential' },
        }).catch((err: unknown) => err);
        expect(refused).toBeInstanceOf(failureClass);
        // Withdrawn, so nothing to say about it.
        expect((refused as Error).message).not.toContain('could not be withdrawn');
        expect(credentialLeftOnGateOf(refused)).toBeUndefined();
        expect(mapCapabilityError(refused).details).toBeUndefined();
        // From the slot it went to: the card's requester's, not the caller's.
        expect(fake.storeConnectedAccountCalls.map((entry) => entry.input.onBehalfOf)).toEqual([
          memberId,
        ]);
        expect(withdrawn).toEqual([{ endpoint, onBehalfOf: memberId }]);
        expect(await gatekeeperIdsAt(endpoint)).toEqual([]);
        expect(await issuance(salt)).toEqual([
          { issued_via: 'mint_connection_secret', consumed_by: null },
        ]);
        const rows = await notCreatedSince(before);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          resourceType: 'connection_request',
          resourceId: card.id,
          payload: {
            stage: 'credential',
            code,
            accountOf: memberId,
            credentialStored: 'unknown',
            credentialRemoved: true,
          },
        });
        expect(JSON.stringify(rows[0]?.payload)).not.toContain('answer-lost-credential');
      },
    );

    /** `pool`, except that the first transaction to consume a connection secret has its `COMMIT`
     *  fail, as a connection lost at that moment does — after the commit went through, or (with
     *  `committed: false`) before it did, the transaction rolled back. */
    function commitLostAfterConsuming(
      real: Pool,
      { committed = true }: { committed?: boolean } = {},
    ): { pool: PoolLike; lost: () => number } {
      let lost = 0;
      const wrap = (client: PoolClient): PoolClient => {
        let consumed = false;
        const query = async (...args: unknown[]) => {
          const text = typeof args[0] === 'string' ? args[0] : '';
          if (text === 'BEGIN') consumed = false;
          if (/update connection_secret_issuances set consumed_at/.test(text)) consumed = true;
          if (text === 'COMMIT' && consumed && lost === 0) {
            await client.query(committed ? 'COMMIT' : 'ROLLBACK');
            lost += 1;
            throw new Error('Connection terminated unexpectedly');
          }
          return (client.query as (...a: unknown[]) => Promise<unknown>)(...args);
        };
        return new Proxy(client, {
          get(target, prop) {
            if (prop === 'query') return query;
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      };
      return { pool: { connect: async () => wrap(await real.connect()) }, lost: () => lost };
    }

    it('legacy 1074 site 10 (review #493): a landing whose COMMIT failed after it went through is a connection made — its credential stays on the gate, nothing is recorded as not created', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const endpoint = unusedEndpoint();
      const withdrawn: string[] = [];
      wire({
        deleteConnectedAccount: async (_target, onBehalfOf) => {
          withdrawn.push(onBehalfOf);
        },
      });
      const secret = await newSecret();
      const lossy = commitLostAfterConsuming(pool);
      const before = await auditIdsOf('connection.not_created');
      const result = (await dispatchCapability({ pool: lossy.pool }, owner, 'create_connection', {
        kind: 'http',
        target: 'commit-answer-lost',
        endpoint,
        connectionSecret: secret,
        credentials: { token: 'commit-answer-lost-credential' },
      })) as { gatekeeperId: string };
      expect(lossy.lost()).toBe(1);
      expect(await gatekeeperIdsAt(endpoint)).toEqual([result.gatekeeperId]);
      expect(withdrawn).toEqual([]);
      expect(await notCreatedSince(before)).toEqual([]);
      expect(
        (await auditRowsOf('gatekeeper.self_connected')).filter(
          (row) => row.resourceId === result.gatekeeperId,
        ),
      ).toHaveLength(1);
    });

    it('legacy 1074 site 10 (review #493): a landing whose COMMIT failed before it went through is no connection — the credential is withdrawn, the call is recorded as not created and fails with what failed', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const endpoint = unusedEndpoint();
      const withdrawn: string[] = [];
      wire({
        deleteConnectedAccount: async (_target, onBehalfOf) => {
          withdrawn.push(onBehalfOf);
        },
      });
      const secret = await newSecret();
      const lossy = commitLostAfterConsuming(pool, { committed: false });
      const before = await auditIdsOf('connection.not_created');
      const failed = await dispatchCapability({ pool: lossy.pool }, owner, 'create_connection', {
        kind: 'http',
        target: 'commit-lost-rolled-back',
        endpoint,
        connectionSecret: secret,
        credentials: { token: 'commit-lost-rolled-back-credential' },
      }).catch((err: unknown) => err);
      expect(lossy.lost()).toBe(1);
      expect(failed).toBeInstanceOf(Error);
      expect((failed as Error).message).toBe('Connection terminated unexpectedly');
      expect(credentialLeftOnGateOf(failed)).toBeUndefined();
      expect(await gatekeeperIdsAt(endpoint)).toEqual([]);
      expect(withdrawn).toEqual([ownerId]);
      const rows = await notCreatedSince(before);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.payload).toMatchObject({
        stage: 'landing',
        code: 'internal_error',
        accountOf: ownerId,
        credentialStored: true,
        credentialRemoved: true,
      });
      expect(JSON.stringify(rows[0]?.payload)).not.toContain('commit-lost-rolled-back-credential');
    });

    it('legacy 1074 site 10 (review #493, #501): the owner’s addresses are checked again after the call commits — refused then, neither the endpoint nor the manifest source is called', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const allowed = createOutboundTargetGuard({
        policy: { platformSubnets: [], allowHosts: ['127.0.0.1'] },
      });
      const refusing = createOutboundTargetGuard({ policy: { platformSubnets: [] } });
      let checks = 0;
      const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}'));
      wire(
        {},
        {
          fetchImpl,
          // Allowed while the call is checked (the endpoint, then the manifest source); refused
          // from then on, as a changed allow list or a re-resolved name would be.
          outboundTargetGuard: async (url, subject) => {
            checks += 1;
            await (checks <= 2 ? allowed : refusing)(url, subject);
          },
        },
      );
      const endpoint = unusedEndpoint();
      const before = await auditIdsOf('connection.not_created');
      const refused = await dispatchCapability({ pool }, owner, 'create_connection', {
        kind: 'http',
        target: 'addresses-checked-again',
        endpoint,
        manifestSource: `${endpoint}/openapi.json`,
        credentialKind: 'shared',
        connectionSecret: await newSecret(),
      }).catch((err: unknown) => err);
      expect(refused).toBeInstanceOf(OutboundTargetRefusedError);
      expect(checks).toBe(3);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(fake.targets).toEqual([]);
      expect(await gatekeeperIdsAt(endpoint)).toEqual([]);
      const rows = await notCreatedSince(before);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.payload).toMatchObject({
        stage: 'manifest',
        code: mapCapabilityError(refused).code,
      });
    });

    it('legacy 1074 site 10 (review #501): a secret a proposal took after the call committed is refused under the lock, before anything is sent to the endpoint', async () => {
      const secret = await newSecret();
      const salt = secrets.saltOf(workspaceId, secret) as string;
      const checked = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        createConnectionHandler(
          client,
          workspaceId,
          {
            kind: 'http',
            target: 'proposal-took-the-secret',
            endpoint: unusedEndpoint(),
            connectionSecret: secret,
            credentials: { token: 'proposal-took-the-secret-credential' },
          },
          { channel: 'human', principalId: ownerId },
        ),
      );
      // Between the call's commit and its lock, a move of another gate is proposed with the same
      // secret, which binds it (legacy 711).
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        consumeIssuedConnectionSecret(client, workspaceId, salt, 'propose_gate_address_change'),
      );
      const before = await auditIdsOf('connection.not_created');
      const refused = await checked.afterCommit?.(pool).catch((err: unknown) => err);
      expect(refused).toBeInstanceOf(ConnectionSecretInUseError);
      expect(fake.targets).toEqual([]);
      expect(fake.storeConnectedAccountCalls).toEqual([]);
      const rows = await notCreatedSince(before);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.payload).toMatchObject({
        stage: 'secret',
        code: mapCapabilityError(refused).code,
      });
      expect(rows[0]?.payload).not.toHaveProperty('credentialRemoved');
    });

    it('legacy 1074 site 10 (review #501): an address the platform catalogued after the call committed is refused at the landing, and the credential stored there is withdrawn', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      // A host of its own: a catalogue entry matches every connection on its host.
      const name = `catalogued-meanwhile-${randomUUID().slice(0, 8)}`;
      const host = `${name}.example.invalid`;
      const gateId = `${name}-gate`;
      const endpoint = `http://${host}:9/self`;
      const withdrawn: Array<{ endpoint: string; onBehalfOf: string }> = [];
      wire(
        {
          storeConnectedAccount: async (target, input) => {
            fake.storeConnectedAccountCalls.push({ endpoint: target.endpoint, input });
            await pool.query(
              `insert into gate_instances (gate_id, connector, display_name, transport_kind, endpoint, status)
               values ($1, 'http', $1, 'http', $2, 'enabled')`,
              [gateId, `http://${host}:9`],
            );
          },
          deleteConnectedAccount: async (target, onBehalfOf) => {
            withdrawn.push({ endpoint: target.endpoint, onBehalfOf });
          },
        },
        { outboundTargetGuard: async () => {} },
      );
      const before = await auditIdsOf('connection.not_created');
      let refused: unknown;
      try {
        refused = await dispatchCapability({ pool }, owner, 'create_connection', {
          kind: 'http',
          target: 'catalogued-meanwhile',
          endpoint,
          connectionSecret: await newSecret(),
          credentials: { token: 'catalogued-meanwhile-credential' },
        }).catch((err: unknown) => err);
      } finally {
        await pool.query('delete from gate_instances where gate_id = $1', [gateId]);
      }
      expect(refused).toBeInstanceOf(ConnectionEndpointIsPlatformGateError);
      expect(withdrawn).toEqual([{ endpoint, onBehalfOf: ownerId }]);
      expect(await gatekeeperIdsAt(endpoint)).toEqual([]);
      const rows = await notCreatedSince(before);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.payload).toMatchObject({
        stage: 'landing',
        code: mapCapabilityError(refused).code,
        credentialStored: true,
        credentialRemoved: true,
      });
    });

    it('legacy 1074 site 10: a landing records gatekeeper.self_connected — the Gatekeeper, whose account the credential went to, the card — and no credential', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const memberId = await adminInsertPrincipal('member', `member-${randomUUID()}`);
      const card = await withWorkspace(pool, { workspaceId, principalId: memberId }, (client) =>
        requestConnection(client, workspaceId, {
          kind: 'http',
          target: 'self-connected-row',
          requestedBy: { id: memberId, kind: 'human' },
        }),
      );
      const result = (await dispatchCapability({ pool }, owner, 'create_connection', {
        connectionRequestId: card.id,
        kind: 'http',
        target: 'self-connected-row',
        endpoint: unusedEndpoint(),
        connectionSecret: await newSecret(),
        credentials: { token: 'self-connected-credential' },
      })) as { gatekeeperId: string };
      const rows = (await auditRowsOf('gatekeeper.self_connected')).filter(
        (row) => row.resourceId === result.gatekeeperId,
      );
      expect(rows).toEqual([
        expect.objectContaining({
          actorPrincipalId: ownerId,
          resourceType: 'gatekeeper',
          payload: {
            connector: 'http',
            credentialKind: 'connected_account',
            accountOf: memberId,
            connectionRequestId: card.id,
          },
        }),
      ]);
      // A shared credential has no account.
      const shared = (await dispatchCapability(
        { pool },
        owner,
        'create_connection',
        cliConnection('self-connected-shared', await newSecret()),
      )) as { gatekeeperId: string };
      expect(
        (await auditRowsOf('gatekeeper.self_connected')).find(
          (row) => row.resourceId === shared.gatekeeperId,
        )?.payload,
      ).toEqual({ connector: 'cli', credentialKind: 'shared', connectionRequestId: null });
    });
  },
);
