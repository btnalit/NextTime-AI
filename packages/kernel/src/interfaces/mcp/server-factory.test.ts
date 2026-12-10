import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { UnstorableTextError } from '@nexttime/shared';
import type { HandleClaims } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { describe, expect, it } from 'vitest';
import type { PoolLike } from '../../adapters/db/pool.js';
import {
  GatekeeperClientError,
  HttpGatekeeperClient,
  platformGateTarget,
} from '../../adapters/gatekeeper-client/index.js';
import { DecisionReferenceError, UnknownOperationError } from '../../application/gateway/index.js';
import { HandleRevoked } from '../../governance/capability/index.js';
import { ConnectionParamsCarryCredentialsError } from '../../governance/connections/index.js';
import {
  OperationDefinitionUnreadableError,
  OperationNameInvalidError,
} from '../../governance/gatekeepers/index.js';
import { ObserveParamsCarryCredentialsError } from '../../governance/redaction/index.js';
import { buildMcpServer, mapCapabilityErrorToToolResult } from './server-factory.js';
import { buildToolCatalog } from './tool-projection.js';

/**
 * interfaces/mcp/server-factory.test: exercises the real MCP `Server` this module builds against
 * the SDK's own `InMemoryTransport` + `Client` — the actual JSON-RPC request/response framing,
 * schema validation, and `tools/list`/`tools/call` wiring, entirely in-process. No Fastify, no
 * HTTP, no database (this module's own doc comment: "which matters on a host with no local
 * Postgres"). The two `dispatchCapability` outcomes reachable without a DB — an unknown tool name,
 * and a real capability rejected by its own params validation (`InvalidCapabilityParamsError`,
 * thrown by `dispatchCapability` *before* it ever opens a transaction — see dispatch.ts's own
 * ordering) — are both exercised for real, over the wire; the DB-gated `index.test.ts` covers a
 * genuinely successful capability dispatch end-to-end once Postgres is available.
 */

const neverConnectPool: PoolLike = {
  connect(): Promise<PoolClient> {
    throw new Error('should not touch the database for this scope');
  },
};

function fakeClaims(capabilities: readonly string[]): HandleClaims {
  return {
    ws: randomUUID(),
    sid: randomUUID(),
    obo: randomUUID(),
    scope: { capabilities: [...capabilities], resources: {} },
    jti: randomUUID(),
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
}

async function connectedClient(claims: HandleClaims): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const catalog = await buildToolCatalog({ pool: neverConnectPool }, claims);
  const server = buildMcpServer(neverConnectPool, claims, catalog);
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'nexttime-mcp-server-factory-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe('buildMcpServer — tools/list over a real MCP transport', () => {
  it('returns exactly the catalog’s tools, with JSON-Schema inputSchemas', async () => {
    const { client, close } = await connectedClient(fakeClaims(['get_object', 'traverse']));
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(['get_object', 'traverse']);
      const getObjectTool = tools.find((t) => t.name === 'get_object');
      expect(getObjectTool?.inputSchema.type).toBe('object');
      expect(Object.keys(getObjectTool?.inputSchema.properties ?? {})).toContain('objectId');
    } finally {
      await close();
    }
  });

  it('an empty scope lists zero tools', async () => {
    const { client, close } = await connectedClient(fakeClaims([]));
    try {
      const { tools } = await client.listTools();
      expect(tools).toEqual([]);
    } finally {
      await close();
    }
  });
});

describe('buildMcpServer — tools/call over a real MCP transport', () => {
  it('an unknown tool name → isError result, not a thrown protocol error', async () => {
    const { client, close } = await connectedClient(fakeClaims(['get_object']));
    try {
      const result = await client.callTool({ name: 'no_such_tool', arguments: {} });
      expect(result.isError).toBe(true);
      expect((result.content as Array<{ text?: string }>)[0]?.text).toContain('unknown tool');
    } finally {
      await close();
    }
  });

  it('a real capability rejected by its own params validation → isError, invalid_params prefix (never touches the DB — dispatchCapability validates before opening a transaction)', async () => {
    const { client, close } = await connectedClient(fakeClaims(['get_object']));
    try {
      // get_object requires `objectId` — omitting it fails InvalidCapabilityParamsError before
      // dispatchCapability ever calls withWorkspace(pool, ...), so neverConnectPool never throws.
      const result = await client.callTool({ name: 'get_object', arguments: {} });
      expect(result.isError).toBe(true);
      const text = (result.content as Array<{ text?: string }>)[0]?.text ?? '';
      expect(text.startsWith('invalid_params:')).toBe(true);
    } finally {
      await close();
    }
  });
});

describe('mapCapabilityErrorToToolResult', () => {
  it('falls through to a plain .message for an unmapped error class', () => {
    const result = mapCapabilityErrorToToolResult(new Error('some domain-specific failure'));
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'some domain-specific failure' }]);
  });

  it('prefixes a refused observe’s credential-looking params with its code, keeping the message that says what to do', () => {
    const result = mapCapabilityErrorToToolResult(
      new ObserveParamsCarryCredentialsError('inventory', 'list_items', { count: 1, paths: ['q'] }),
    );
    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toMatch(/^credentials_in_observe_params: inventory\.list_items: /);
    expect(text).toMatch(/Do not pass credentials/);
  });

  it('prefixes an Operation whose stored definition does not parse with its code (legacy 220)', () => {
    const result = mapCapabilityErrorToToolResult(
      new OperationDefinitionUnreadableError('gk-1', 'list_items', new Error('bad')),
    );
    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toMatch(
      /^operation_definition_unavailable: Operation "list_items" on gatekeeper gk-1: /,
    );
    expect(text).toMatch(/Publish a corrected revision/);
  });

  it('prefixes a call whose Handle was revoked while it ran with the code /mcp answers a revoked Handle with (#1746 review)', () => {
    const result = mapCapabilityErrorToToolResult(
      new HandleRevoked('the Handle this call was made with was revoked while it ran'),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        type: 'text',
        text: 'unauthorized: the Handle this call was made with was revoked while it ran',
      },
    ]);
  });

  it('prefixes a request_action naming nothing the gate runs with its code (legacy 232)', () => {
    const result = mapCapabilityErrorToToolResult(new UnknownOperationError('gk-1', 'none'));
    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toMatch(/^unknown_operation: request_action: gatekeeper gk-1 /);
    expect(text).toMatch(/list_allowed_operations/);
  });

  it('prefixes params holding U+0000 with its code (legacy 320)', () => {
    const result = mapCapabilityErrorToToolResult(
      new UnstorableTextError('capability "x"', { path: ['name'], in: 'value', character: 'nul' }),
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toMatch(
      /^unstorable_text: capability "x": the text at params "name" holds U\+0000/,
    );
  });

  it('prefixes record_decision relating Facts that are not there with its code (legacy 308)', () => {
    const result = mapCapabilityErrorToToolResult(
      new DecisionReferenceError('record_decision', {
        relatedFactIds: ['00000000-0000-4000-8000-000000000001'],
      }),
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toMatch(
      /^unresolved_references: record_decision: relatedFactIds names 1 Fact that is not there/,
    );
  });

  it('prefixes a refused new Operation name with its code (legacy 232)', () => {
    const result = mapCapabilityErrorToToolResult(new OperationNameInvalidError('', 'empty'));
    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toMatch(/^invalid_operation_name: Operation name "" is empty/);
  });

  it('prefixes a refused connection’s credential-carrying field with its code (legacy 186)', () => {
    const result = mapCapabilityErrorToToolResult(
      new ConnectionParamsCarryCredentialsError(
        'request_connection',
        'target',
        'carries what looks like a credential',
      ),
    );
    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toMatch(/^credentials_in_connection_params: request_connection: target /);
    expect(text).toMatch(/never into the target/);
  });

  it('puts a gate answer’s code in front, so a refusal reads as one (review of #532)', () => {
    const result = mapCapabilityErrorToToolResult(
      new GatekeeperClientError('param "X-Scope-OrgID" is set by the gate', {
        code: 'operation_refused',
        status: 403,
      }),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: 'text', text: 'operation_refused: param "X-Scope-OrgID" is set by the gate' },
    ]);
  });

  it('hides a credential in a gate’s answer before it reaches the agent’s model (review of #538)', async () => {
    // Synthetic, key-shaped — never a real credential.
    const key = 'sk-ant-abcdefghijklmnopqrstuvwxyz0123';
    const client = new HttpGatekeeperClient({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error: { code: 'operation_refused', message: `bad key ${key}` },
          }),
          { status: 403 },
        ),
    });
    const err = await client
      .observe(platformGateTarget('https://gate.example.test'), {
        operation: 'list',
        operationDigest: undefined,
      })
      .catch((thrown: unknown) => thrown);
    expect(mapCapabilityErrorToToolResult(err).content).toEqual([
      { type: 'text', text: 'operation_refused: bad key [redacted]' },
    ]);
  });

  it('stringifies a non-Error throw rather than crashing', () => {
    const result = mapCapabilityErrorToToolResult('a plain string throw');
    expect(result.content).toEqual([{ type: 'text', text: 'a plain string throw' }]);
  });
});
