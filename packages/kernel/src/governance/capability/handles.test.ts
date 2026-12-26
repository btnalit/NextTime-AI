import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CAPABILITY_REGISTRY,
  HANDLE_MODELS_CLAIM_MAX_BYTES,
  getCapability,
  handleHolderOf,
  modelsClaimBytes,
} from '@nexttime/shared';
import { SignJWT } from 'jose';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import {
  ADMIN_AGENT_CEILING_CAPABILITIES,
  AdminAgentCeilingError,
  AttenuationError,
  type CapabilityScope,
  ENTRY_CEILING_CAPABILITIES,
  HandleExpired,
  HandleInvalid,
  HandleIssuanceError,
  HandleRevoked,
  type IssuanceBasis,
  ScopeValidationError,
  WORKER_CEILING_CAPABILITIES,
  WORKER_INFRASTRUCTURE_CAPABILITY_NAMES,
  adminAgentScope,
  attenuate,
  buildAdminAgentCeiling,
  createDbRevocationCheck,
  entryScope,
  holderForSessionKind,
  isExecuteClassCapability,
  isReadOnlyRunCapability,
  issueHandle,
  revokeEntrySessionHandles,
  revokeHandle,
  revokeSession,
  verifyHandle,
} from './handles.js';
import { HANDLE_SIGNING_ALG, generateEphemeralHandleKeyPair } from './keys.js';
import { roleMayUseCapability } from './roles.js';

/**
 * governance/capability/handles.test: two suites in one file, following the pattern already
 * established by packages/kernel/src/adapters/db/{migrate,pool}.test.ts and
 * packages/kernel/src/substrate/invariants.test.ts:
 *
 *   - Unit tests (docs/development-tasks.md S1.9 "unit (ephemeral keys)"): ephemeral in-memory
 *     Ed25519 keys (never touch the filesystem) and a minimal in-memory fake `PoolClient` (same
 *     "no Postgres involved" pattern as pool.test.ts's `createFakePool`) standing in for
 *     `sessions` and `capability_handles`. Always run.
 *   - Integration tests (S1.9 "Integration (DATABASE_URL, auto-skip otherwise)"), in the
 *     `describe.runIf(DATABASE_URL !== undefined)` block near the end of this file: real
 *     Postgres, real RLS, and the real `on_behalf_of` immutability trigger — none of which the
 *     fake client can exercise.
 */

const DATABASE_URL = process.env.DATABASE_URL;

const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

// -------------------------------------------------------------------------------------------
// Fake PoolClient — a tiny in-memory stand-in for `sessions` + `capability_handles`, matched
// against the exact small set of SQL statements handles.ts issues.
// -------------------------------------------------------------------------------------------

interface FakeSessionRow {
  workspaceId: string;
  onBehalfOf: string;
  /** `sessions.kind` — omitted reads as `mcp_session`, a bearer Handle's kind. */
  kind?: string;
  /** `sessions.status` — omitted reads as `active`. */
  status?: string;
}

interface FakeHandleRow {
  workspace_id: string;
  session_id: string;
  on_behalf_of: string;
  parent_jti: string | null;
  scope: CapabilityScope;
  expires_at: string;
  revoked_at: string | null;
}

function createFakeCapabilityClient() {
  const sessions = new Map<string, FakeSessionRow>();
  const handles = new Map<string, FakeHandleRow>();
  /** M1: each workspace's AgentPolicy `allowedModels`; no entry = no policy row (every model). */
  const allowedModels = new Map<string, readonly string[]>();

  const query = vi.fn(async (text: string, params: unknown[] = []) => {
    const sql = text.trim();

    // Legacy 702: issueHandle's unlocked lookup of where the session acts, before its locks.
    if (sql.startsWith('select workspace_id, on_behalf_of from sessions')) {
      const [sessionId] = params as [string];
      const row = sessions.get(sessionId);
      return {
        rows: row ? [{ workspace_id: row.workspaceId, on_behalf_of: row.onBehalfOf }] : [],
        rowCount: row ? 1 : 0,
      };
    }

    // Legacy 702 (governance 0043): the issuance locks, then the authority re-read under them —
    // the Principal has no user here and is an enabled owner.
    if (sql.startsWith('select lock_issuing_authority(')) {
      return { rows: [{ user_id: null }], rowCount: 1 };
    }

    if (sql.startsWith('select p.role, p.user_id,')) {
      return { rows: [{ role: 'owner', user_id: null, disabled: false }], rowCount: 1 };
    }

    if (sql.startsWith('select workspace_id, on_behalf_of, kind, status from sessions')) {
      const [sessionId] = params as [string];
      const row = sessions.get(sessionId);
      return {
        rows: row
          ? [
              {
                workspace_id: row.workspaceId,
                on_behalf_of: row.onBehalfOf,
                kind: row.kind ?? 'mcp_session',
                status: row.status ?? 'active',
              },
            ]
          : [],
        rowCount: row ? 1 : 0,
      };
    }

    if (
      sql.startsWith('select revoked_at is not null as revoked, session_id from capability_handles')
    ) {
      const [, jti] = params as [string, string];
      const row = handles.get(jti);
      return {
        rows: row ? [{ revoked: row.revoked_at !== null, session_id: row.session_id }] : [],
        rowCount: row ? 1 : 0,
      };
    }

    if (
      sql.startsWith(
        'select 1 from sessions where id = any($1::uuid[]) order by id for no key update',
      )
    ) {
      const [sessionIds] = params as [string[]];
      const locked = [...sessionIds].filter((id) => sessions.has(id)).sort();
      return { rows: locked.map(() => ({ '?column?': 1 })), rowCount: locked.length };
    }

    if (sql.startsWith('insert into capability_handles')) {
      const [workspaceId, jti, sessionId, onBehalfOf, parentJti, scopeJson, expiresAt] = params as [
        string,
        string,
        string,
        string,
        string | null,
        string,
        string,
      ];
      handles.set(jti, {
        workspace_id: workspaceId,
        session_id: sessionId,
        on_behalf_of: onBehalfOf,
        parent_jti: parentJti,
        scope: JSON.parse(scopeJson) as CapabilityScope,
        expires_at: expiresAt,
        revoked_at: null,
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith('select revoked_at from capability_handles')) {
      const [jti] = params as [string];
      const row = handles.get(jti);
      return { rows: row ? [{ revoked_at: row.revoked_at }] : [], rowCount: row ? 1 : 0 };
    }

    if (sql.startsWith('update capability_handles set revoked_at = now() where jti')) {
      const [jti] = params as [string];
      const row = handles.get(jti);
      const affected = row && row.revoked_at === null;
      if (affected) row.revoked_at = new Date().toISOString();
      return { rows: [], rowCount: affected ? 1 : 0 };
    }

    if (
      sql.startsWith(
        'update capability_handles set revoked_at = now() where session_id = any($1::uuid[])',
      )
    ) {
      const [sessionIds] = params as [string[]];
      let count = 0;
      for (const row of handles.values()) {
        if (sessionIds.includes(row.session_id) && row.revoked_at === null) {
          row.revoked_at = new Date().toISOString();
          count += 1;
        }
      }
      return { rows: [], rowCount: count };
    }

    // M1: issueHandle reads the workspace's allowed models (`readAgentPolicy`).
    if (
      sql.startsWith('select workspace_id, allowed_models,') &&
      sql.includes('from agent_policies')
    ) {
      const [workspaceId] = params as [string];
      const models = allowedModels.get(workspaceId);
      return models === undefined
        ? { rows: [], rowCount: 0 }
        : {
            rows: [
              {
                workspace_id: workspaceId,
                allowed_models: models,
                default_model: models[0] ?? null,
                member_can_edit_profile: true,
                max_prompt_addendum_chars: 2000,
                allowed_skills: [],
                allowed_gatekeepers: [],
                allow_member_auto_approve_low: true,
                updated_by: null,
                updated_at: new Date(),
              },
            ],
            rowCount: 1,
          };
    }

    throw new Error(`fake capability client: unhandled query: ${sql}`);
  });

  const client = { query } as unknown as PoolClient;

  function addSession(sessionId: string, row: FakeSessionRow): void {
    sessions.set(sessionId, row);
  }

  function setAllowedModels(workspaceId: string, models: readonly string[]): void {
    allowedModels.set(workspaceId, models);
  }

  return { client, addSession, handles, setAllowedModels };
}

/** Legacy 702: what this file's Handles are issued under — the fake reads every Principal back as
 *  an enabled owner; the integration block's fixture has an owner and a member. */
const OWNER_BASIS: IssuanceBasis = { kind: 'role', role: 'owner', credential: null };
const MEMBER_BASIS: IssuanceBasis = { kind: 'role', role: 'member', credential: null };

function neverRevoked(): boolean {
  return false;
}

// -------------------------------------------------------------------------------------------
// issue -> verify round trip
// -------------------------------------------------------------------------------------------

describe('issueHandle / verifyHandle', () => {
  it('round-trips: issued claims match the session row (obo from the session, never a param) and the token verifies', async () => {
    const { client, addSession } = createFakeCapabilityClient();
    const { privateKey, publicKey } = await generateEphemeralHandleKeyPair();

    const sessionId = randomUUID();
    const workspaceId = randomUUID();
    const onBehalfOf = randomUUID();
    addSession(sessionId, { workspaceId, onBehalfOf });

    const scope: CapabilityScope = { capabilities: ['get_object', 'traverse'], resources: {} };

    const issued = await issueHandle(client, {
      sessionId,
      scope,
      ttlSeconds: 300,
      privateKey,
      basis: OWNER_BASIS,
    });

    expect(issued.workspaceId).toBe(workspaceId);
    expect(issued.onBehalfOf).toBe(onBehalfOf);
    expect(issued.sessionId).toBe(sessionId);
    expect(issued.parentJti).toBeUndefined();

    const claims = await verifyHandle(issued.token, { publicKey, isRevoked: neverRevoked });
    expect(claims.ws).toBe(workspaceId);
    expect(claims.sid).toBe(sessionId);
    expect(claims.obo).toBe(onBehalfOf);
    expect(claims.jti).toBe(issued.jti);
    expect(claims.scope).toEqual(scope);
    expect(claims.par).toBeUndefined();
    expect(claims.hld).toBeUndefined();
    expect(claims.mdl).toBeUndefined(); // no policy row: every model allowed, no ceiling
    expect(issued.models).toBeUndefined();
    expect(issued.holder).toBe('bearer');
  });

  it("M1: carries the workspace's allowed models (mdl) when its list is not empty, read on every mint", async () => {
    const { client, addSession, setAllowedModels } = createFakeCapabilityClient();
    const { privateKey, publicKey } = await generateEphemeralHandleKeyPair();
    const workspaceId = randomUUID();
    const sessionId = randomUUID();
    addSession(sessionId, { workspaceId, onBehalfOf: randomUUID(), kind: 'worker_run' });
    const mint = async () => {
      const issued = await issueHandle(client, {
        sessionId,
        scope: { capabilities: ['get_object'], resources: {} },
        ttlSeconds: 60,
        privateKey,
        basis: OWNER_BASIS,
      });
      return {
        issued,
        claims: await verifyHandle(issued.token, { publicKey, isRevoked: neverRevoked }),
      };
    };

    setAllowedModels(workspaceId, ['openai/gpt-a', 'anthropic/b']);
    const narrowed = await mint();
    expect(narrowed.claims.mdl).toEqual(['openai/gpt-a', 'anthropic/b']);
    expect(narrowed.issued.models).toEqual(['openai/gpt-a', 'anthropic/b']);

    // The list as it stands at each mint: a narrowed list reaches the next Handle.
    setAllowedModels(workspaceId, ['anthropic/b']);
    expect((await mint()).claims.mdl).toEqual(['anthropic/b']);

    // `[]` allows every model: no claim, rather than an empty one.
    setAllowedModels(workspaceId, []);
    const open = await mint();
    expect(open.claims.mdl).toBeUndefined();
    expect(open.issued.models).toBeUndefined();
  });

  // Review #493 on #1693: every Handle carries the whole list, so its size has to fit a request
  // header. Measured against Node's own default header limit, which llm-proxy and the kernel run
  // with: past it the request is answered 431 before any handler runs.
  it('M1: a Handle carrying the largest allowed-models list the kernel accepts still fits a request header', async () => {
    const { client, addSession, setAllowedModels } = createFakeCapabilityClient();
    const { privateKey } = await generateEphemeralHandleKeyPair();
    const workspaceId = randomUUID();
    const sessionId = randomUUID();
    addSession(sessionId, { workspaceId, onBehalfOf: randomUUID(), kind: 'mcp_session' });

    // Distinct references, as many as fit under the limit.
    const atLimit: string[] = [];
    for (let index = 0; ; index += 1) {
      const ref = `provider/model-${String(index).padStart(4, '0')}-${'x'.repeat(24)}`;
      if (modelsClaimBytes([...atLimit, ref]) > HANDLE_MODELS_CLAIM_MAX_BYTES) break;
      atLimit.push(ref);
    }
    const tripled = [0, 1, 2].flatMap((copy) => atLimit.map((ref) => `${ref}-${copy}`));
    // A scope as large as an entry agent's, with gates.
    const scope = entryScope({
      resources: { gatekeeper: Array.from({ length: 20 }, () => randomUUID()) },
    });
    const mint = async (models: readonly string[]): Promise<string> => {
      setAllowedModels(workspaceId, models);
      const issued = await issueHandle(client, {
        sessionId,
        scope,
        ttlSeconds: 60,
        privateKey,
        basis: OWNER_BASIS,
      });
      return issued.token;
    };

    const server = createServer((_request, response) => response.end('ok'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const statusWith = async (token: string): Promise<number> =>
      (await fetch(`http://127.0.0.1:${port}/`, { headers: { authorization: `Bearer ${token}` } }))
        .status;
    try {
      const fits = await mint(atLimit);
      expect(fits.length).toBeLessThan(12 * 1024);
      expect(await statusWith(fits)).toBe(200);
      // Control: a list three times the limit is what the bound keeps out.
      expect(await statusWith(await mint(tripled))).toBe(431);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('marks an entry / worker_run / admin_agent Handle container-held (hld claim) and every other kind bearer, from the session row alone', async () => {
    const { client, addSession } = createFakeCapabilityClient();
    const { privateKey, publicKey } = await generateEphemeralHandleKeyPair();
    const scope: CapabilityScope = { capabilities: ['get_object'], resources: {} };

    for (const [kind, holder] of [
      ['entry', 'container'],
      ['worker_run', 'container'],
      ['admin_agent', 'container'],
      ['mcp_session', 'bearer'],
      ['service', 'bearer'],
      ['web', 'bearer'],
    ] as const) {
      const sessionId = randomUUID();
      addSession(sessionId, { workspaceId: randomUUID(), onBehalfOf: randomUUID(), kind });
      const issued = await issueHandle(client, {
        sessionId,
        scope,
        ttlSeconds: 60,
        privateKey,
        basis: OWNER_BASIS,
      });
      const claims = await verifyHandle(issued.token, { publicKey, isRevoked: neverRevoked });
      expect(issued.holder, kind).toBe(holder);
      expect(handleHolderOf(claims), kind).toBe(holder);
      expect(holderForSessionKind(kind), kind).toBe(holder);
    }
    expect(holderForSessionKind(undefined)).toBe('bearer');
  });

  it('rejects issuance for a sessionId with no session row', async () => {
    const { client } = createFakeCapabilityClient();
    const { privateKey } = await generateEphemeralHandleKeyPair();

    await expect(
      issueHandle(client, {
        sessionId: randomUUID(),
        scope: { capabilities: [], resources: {} },
        ttlSeconds: 60,
        privateKey,
        basis: OWNER_BASIS,
      }),
    ).rejects.toThrow(HandleIssuanceError);
  });

  it('rejects a non-positive ttlSeconds', async () => {
    const { client, addSession } = createFakeCapabilityClient();
    const { privateKey } = await generateEphemeralHandleKeyPair();
    const sessionId = randomUUID();
    addSession(sessionId, { workspaceId: randomUUID(), onBehalfOf: randomUUID() });

    await expect(
      issueHandle(client, {
        sessionId,
        scope: { capabilities: [], resources: {} },
        ttlSeconds: 0,
        privateKey,
        basis: OWNER_BASIS,
      }),
    ).rejects.toThrow(HandleIssuanceError);
  });

  it('rejects a scope with an unknown capability name', async () => {
    const { client, addSession } = createFakeCapabilityClient();
    const { privateKey } = await generateEphemeralHandleKeyPair();
    const sessionId = randomUUID();
    addSession(sessionId, { workspaceId: randomUUID(), onBehalfOf: randomUUID() });

    await expect(
      issueHandle(client, {
        sessionId,
        scope: { capabilities: ['not_a_real_capability'], resources: {} },
        ttlSeconds: 60,
        privateKey,
        basis: OWNER_BASIS,
      }),
    ).rejects.toThrow(ScopeValidationError);
  });

  it.each(['approve', 'grant_capability'])(
    'rejects a scope containing the human-channel-only capability "%s"',
    async (name) => {
      const { client, addSession } = createFakeCapabilityClient();
      const { privateKey } = await generateEphemeralHandleKeyPair();
      const sessionId = randomUUID();
      addSession(sessionId, { workspaceId: randomUUID(), onBehalfOf: randomUUID() });

      await expect(
        issueHandle(client, {
          sessionId,
          scope: { capabilities: [name], resources: {} },
          ttlSeconds: 60,
          privateKey,
          basis: OWNER_BASIS,
        }),
      ).rejects.toThrow(ScopeValidationError);
    },
  );
});

// -------------------------------------------------------------------------------------------
// verifyHandle — expired / tampered / revoked
// -------------------------------------------------------------------------------------------

describe('verifyHandle — failure modes', () => {
  it('throws HandleExpired for a token whose exp claim is in the past', async () => {
    const { privateKey, publicKey } = await generateEphemeralHandleKeyPair();
    const nowSeconds = Math.floor(Date.now() / 1000);

    const expiredToken = await new SignJWT({
      ws: randomUUID(),
      sid: randomUUID(),
      obo: randomUUID(),
      scope: { capabilities: [], resources: {} },
      jti: randomUUID(),
      iat: nowSeconds - 120,
      exp: nowSeconds - 60,
    })
      .setProtectedHeader({ alg: HANDLE_SIGNING_ALG })
      .sign(privateKey);

    await expect(
      verifyHandle(expiredToken, { publicKey, isRevoked: neverRevoked }),
    ).rejects.toThrow(HandleExpired);
  });

  it('throws HandleInvalid for a tampered token (signature no longer matches)', async () => {
    const { client, addSession } = createFakeCapabilityClient();
    const { privateKey, publicKey } = await generateEphemeralHandleKeyPair();
    const sessionId = randomUUID();
    addSession(sessionId, { workspaceId: randomUUID(), onBehalfOf: randomUUID() });

    const issued = await issueHandle(client, {
      sessionId,
      scope: { capabilities: [], resources: {} },
      ttlSeconds: 60,
      privateKey,
      basis: OWNER_BASIS,
    });

    // Flip the leading character of the payload segment (middle segment of the compact JWS) —
    // tampering the claims, not the signature, guarantees the signature (computed over the
    // original bytes) no longer matches; flipping a low-order character of the signature itself
    // is not reliable, since a base64url signature's trailing character can carry unused padding
    // bits that don't affect the decoded bytes at all.
    const segments = issued.token.split('.');
    const payload = segments[1] as string;
    const flippedChar = payload[0] === 'A' ? 'B' : 'A';
    segments[1] = `${flippedChar}${payload.slice(1)}`;
    const tampered = segments.join('.');

    await expect(verifyHandle(tampered, { publicKey, isRevoked: neverRevoked })).rejects.toThrow(
      HandleInvalid,
    );
  });

  it('throws HandleInvalid for garbage input', async () => {
    const { publicKey } = await generateEphemeralHandleKeyPair();
    await expect(
      verifyHandle('not-a-jwt-at-all', { publicKey, isRevoked: neverRevoked }),
    ).rejects.toThrow(HandleInvalid);
  });

  it('throws HandleRevoked when isRevoked reports the jti as revoked', async () => {
    const { client, addSession } = createFakeCapabilityClient();
    const { privateKey, publicKey } = await generateEphemeralHandleKeyPair();
    const sessionId = randomUUID();
    addSession(sessionId, { workspaceId: randomUUID(), onBehalfOf: randomUUID() });

    const issued = await issueHandle(client, {
      sessionId,
      scope: { capabilities: [], resources: {} },
      ttlSeconds: 60,
      privateKey,
      basis: OWNER_BASIS,
    });

    await expect(verifyHandle(issued.token, { publicKey, isRevoked: () => true })).rejects.toThrow(
      HandleRevoked,
    );
  });
});

// -------------------------------------------------------------------------------------------
// revocation (fake-DB unit coverage; the real trigger/RLS path is integration-only)
// -------------------------------------------------------------------------------------------

describe('revokeHandle / revokeSession / createDbRevocationCheck', () => {
  async function issueTwoHandlesInOneSession() {
    const { client, addSession } = createFakeCapabilityClient();
    const { privateKey, publicKey } = await generateEphemeralHandleKeyPair();
    const sessionId = randomUUID();
    addSession(sessionId, { workspaceId: randomUUID(), onBehalfOf: randomUUID() });

    const first = await issueHandle(client, {
      sessionId,
      scope: { capabilities: [], resources: {} },
      ttlSeconds: 60,
      privateKey,
      basis: OWNER_BASIS,
    });
    const second = await issueHandle(client, {
      sessionId,
      scope: { capabilities: [], resources: {} },
      ttlSeconds: 60,
      privateKey,
      basis: OWNER_BASIS,
    });

    return { client, publicKey, sessionId, first, second };
  }

  it('revokeHandle revokes only the named jti; verifyHandle then fails via createDbRevocationCheck', async () => {
    const { client, publicKey, first, second } = await issueTwoHandlesInOneSession();
    const isRevoked = createDbRevocationCheck(client);

    await revokeHandle(client, first.jti);

    await expect(verifyHandle(first.token, { publicKey, isRevoked })).rejects.toThrow(
      HandleRevoked,
    );
    await expect(verifyHandle(second.token, { publicKey, isRevoked })).resolves.toMatchObject({
      jti: second.jti,
    });
  });

  it('revokeSession revokes every handle issued under that session', async () => {
    const { client, publicKey, sessionId, first, second } = await issueTwoHandlesInOneSession();
    const isRevoked = createDbRevocationCheck(client);

    await revokeSession(client, sessionId);

    await expect(verifyHandle(first.token, { publicKey, isRevoked })).rejects.toThrow(
      HandleRevoked,
    );
    await expect(verifyHandle(second.token, { publicKey, isRevoked })).rejects.toThrow(
      HandleRevoked,
    );
  });

  it('createDbRevocationCheck fails closed on an unknown jti', async () => {
    const { client } = createFakeCapabilityClient();
    const isRevoked = createDbRevocationCheck(client);
    await expect(isRevoked(randomUUID())).resolves.toBe(true);
  });
});

// -------------------------------------------------------------------------------------------
// attenuate — subset rules (capabilities, resources, ttl)
// -------------------------------------------------------------------------------------------

describe('attenuate', () => {
  async function issueParentHandle(scope: CapabilityScope, ttlSeconds = 3600) {
    const { client, addSession } = createFakeCapabilityClient();
    const { privateKey, publicKey } = await generateEphemeralHandleKeyPair();
    const sessionId = randomUUID();
    addSession(sessionId, { workspaceId: randomUUID(), onBehalfOf: randomUUID() });

    const parent = await issueHandle(client, {
      sessionId,
      scope,
      ttlSeconds,
      privateKey,
      basis: OWNER_BASIS,
    });
    return { client, privateKey, publicKey, sessionId, parent };
  }

  it('issues a child handle for a genuine subset, recording parentJti and inheriting on_behalf_of/session', async () => {
    const parentScope: CapabilityScope = {
      capabilities: ['get_object', 'traverse', 'invoke_worker'],
      resources: { gatekeeper: ['gk-1', 'gk-2'] },
    };
    const { client, privateKey, publicKey, sessionId, parent } =
      await issueParentHandle(parentScope);

    const childScope: CapabilityScope = {
      capabilities: ['get_object'],
      resources: { gatekeeper: ['gk-1'] },
    };

    const child = await attenuate(client, parent.token, childScope, {
      privateKey,
      publicKey,
      isRevoked: neverRevoked,
    });

    expect(child.parentJti).toBe(parent.jti);
    expect(child.sessionId).toBe(sessionId);
    expect(child.onBehalfOf).toBe(parent.onBehalfOf);
    expect(child.scope).toEqual(childScope);

    const childClaims = await verifyHandle(child.token, { publicKey, isRevoked: neverRevoked });
    expect(childClaims.par).toBe(parent.jti);
  });

  it("M1: a child carries the workspace's allowed models as they stand when it is minted, not its parent's", async () => {
    const { client, addSession, setAllowedModels } = createFakeCapabilityClient();
    const { privateKey, publicKey } = await generateEphemeralHandleKeyPair();
    const workspaceId = randomUUID();
    const sessionId = randomUUID();
    addSession(sessionId, { workspaceId, onBehalfOf: randomUUID() });
    setAllowedModels(workspaceId, ['openai/gpt-a', 'anthropic/b']);
    const scope: CapabilityScope = { capabilities: ['get_object'], resources: {} };
    const parent = await issueHandle(client, {
      sessionId,
      scope,
      ttlSeconds: 3600,
      privateKey,
      basis: OWNER_BASIS,
    });
    expect(parent.models).toEqual(['openai/gpt-a', 'anthropic/b']);

    setAllowedModels(workspaceId, ['anthropic/b']);
    const narrowed = await attenuate(client, parent.token, scope, {
      privateKey,
      publicKey,
      isRevoked: neverRevoked,
    });
    expect(
      (await verifyHandle(narrowed.token, { publicKey, isRevoked: neverRevoked })).mdl,
    ).toEqual(['anthropic/b']);

    // Widened since the parent was minted: the child gets the wider list too — the list is the
    // workspace's setting, not authority the parent hands down.
    setAllowedModels(workspaceId, []);
    const open = await attenuate(client, parent.token, scope, {
      privateKey,
      publicKey,
      isRevoked: neverRevoked,
    });
    expect(
      (await verifyHandle(open.token, { publicKey, isRevoked: neverRevoked })).mdl,
    ).toBeUndefined();
  });

  it('rejects a capability not present in the parent scope', async () => {
    const { client, privateKey, publicKey, parent } = await issueParentHandle({
      capabilities: ['get_object'],
      resources: {},
    });

    await expect(
      attenuate(
        client,
        parent.token,
        { capabilities: ['traverse'], resources: {} },
        { privateKey, publicKey, isRevoked: neverRevoked },
      ),
    ).rejects.toThrow(AttenuationError);
  });

  it('rejects a resource id not present in the parent scope', async () => {
    const { client, privateKey, publicKey, parent } = await issueParentHandle({
      capabilities: ['get_object'],
      resources: { gatekeeper: ['gk-1'] },
    });

    await expect(
      attenuate(
        client,
        parent.token,
        { capabilities: ['get_object'], resources: { gatekeeper: ['gk-2'] } },
        { privateKey, publicKey, isRevoked: neverRevoked },
      ),
    ).rejects.toThrow(AttenuationError);
  });

  it('rejects a resource key entirely absent from the parent scope', async () => {
    const { client, privateKey, publicKey, parent } = await issueParentHandle({
      capabilities: ['get_object'],
      resources: {},
    });

    await expect(
      attenuate(
        client,
        parent.token,
        { capabilities: ['get_object'], resources: { gatekeeper: ['gk-1'] } },
        { privateKey, publicKey, isRevoked: neverRevoked },
      ),
    ).rejects.toThrow(AttenuationError);
  });

  it('rejects a requested ttlSeconds greater than the parent handle’s remaining ttl', async () => {
    const { client, privateKey, publicKey, parent } = await issueParentHandle(
      { capabilities: ['get_object'], resources: {} },
      120,
    );

    await expect(
      attenuate(
        client,
        parent.token,
        { capabilities: ['get_object'], resources: {} },
        { privateKey, publicKey, isRevoked: neverRevoked, ttlSeconds: 10_000 },
      ),
    ).rejects.toThrow(AttenuationError);
  });

  it('accepts a requested ttlSeconds within the parent’s remaining ttl', async () => {
    const { client, privateKey, publicKey, parent } = await issueParentHandle(
      { capabilities: ['get_object'], resources: {} },
      3600,
    );

    const child = await attenuate(
      client,
      parent.token,
      { capabilities: ['get_object'], resources: {} },
      { privateKey, publicKey, isRevoked: neverRevoked, ttlSeconds: 60 },
    );

    expect(child.expiresAt.getTime()).toBeLessThan(parent.expiresAt.getTime());
  });

  it('lane-1 P2 fix: a Date.now() step between attenuate’s ttl computation and issueHandle’s own never lets the child’s expires_at exceed the parent’s (rounding race, governance/0008’s trigger)', async () => {
    const { client, addSession, handles } = createFakeCapabilityClient();
    const { privateKey, publicKey } = await generateEphemeralHandleKeyPair();
    const sessionId = randomUUID();
    addSession(sessionId, { workspaceId: randomUUID(), onBehalfOf: randomUUID() });

    const parent = await issueHandle(client, {
      sessionId,
      scope: { capabilities: ['get_object'], resources: {} },
      ttlSeconds: 3600,
      privateKey,
      basis: OWNER_BASIS,
    });

    // Reproduces the real race IssueHandleParams.notAfterSeconds's own doc comment describes:
    // attenuate's own `Date.now()` call (computing parentRemainingSeconds) and issueHandle's
    // later one (after its awaited session lookup) can land on different values — tens of ms
    // apart in production is enough to cross a whole-second Math.floor boundary. A
    // monotonically-advancing fake clock reproduces this deterministically regardless of how
    // many Date.now() calls (if any) happen inside jose's own signature/expiry verification in
    // between: every call here sees strictly more elapsed time than the one before it, so
    // issueHandle's own iatSeconds always lands after whatever moment attenuate's ttl computation
    // used — advancing 1.5s per call guarantees at least one whole-second shift.
    const realNow = Date.now();
    let calls = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      calls += 1;
      return realNow + calls * 1500;
    });

    let child: Awaited<ReturnType<typeof attenuate>>;
    try {
      child = await attenuate(
        client,
        parent.token,
        { capabilities: ['get_object'], resources: {} },
        // ttlSeconds deliberately omitted — defaults to attenuate's own parentRemainingSeconds,
        // the worst case for this race (any smaller explicit ttl leaves slack the clamp doesn't
        // need to close).
        { privateKey, publicKey, isRevoked: neverRevoked },
      );
    } finally {
      nowSpy.mockRestore();
    }

    // The JWT claim never outlives the parent...
    expect(child.expiresAt.getTime()).toBeLessThanOrEqual(parent.expiresAt.getTime());
    const childClaims = await verifyHandle(child.token, { publicKey, isRevoked: neverRevoked });
    expect(childClaims.exp).toBeLessThanOrEqual(Math.floor(parent.expiresAt.getTime() / 1000));

    // ...and neither does the persisted capability_handles row (read from the fake table's own
    // state, independent of the returned IssuedHandle object).
    const dbRow = handles.get(child.jti);
    expect(dbRow).toBeDefined();
    expect(new Date(dbRow?.expires_at ?? 0).getTime()).toBeLessThanOrEqual(
      parent.expiresAt.getTime(),
    );
  });

  it('rejects attenuating an already-revoked parent handle', async () => {
    const { client, privateKey, publicKey, parent } = await issueParentHandle({
      capabilities: ['get_object'],
      resources: {},
    });
    await revokeHandle(client, parent.jti);
    const isRevoked = createDbRevocationCheck(client);

    await expect(
      attenuate(
        client,
        parent.token,
        { capabilities: ['get_object'], resources: {} },
        { privateKey, publicKey, isRevoked },
      ),
    ).rejects.toThrow(HandleRevoked);
  });
});

// -------------------------------------------------------------------------------------------
// entryScope — the fixed entry-agent ceiling
// -------------------------------------------------------------------------------------------

describe('entryScope', () => {
  it('contains no execute-mode capability and never request_action or the gate execute pattern', () => {
    const scope = entryScope();

    expect(scope.capabilities).not.toContain('request_action');
    expect(scope.capabilities).not.toContain('<gate>.<op>:execute');

    for (const name of scope.capabilities) {
      const capability = getCapability(name);
      expect(capability, `expected "${name}" to be a registered capability`).toBeDefined();
      expect(capability?.mode, `expected "${name}" to not be execute-mode`).not.toBe('execute');
      expect(capability?.channel).toBe('handle');
    }
  });

  it('includes the fixed task/connection/epistemic/find_* capabilities named in design doc §5.1.4', () => {
    const scope = entryScope();
    for (const name of [
      'get_task',
      'get_entry_context',
      'report_turn',
      'invoke_worker',
      'request_connection',
      'record_decision',
      'find_operations',
      'find_workers',
      'find_procedures',
      // S2.12 fix: the capability behind every projected `<gate>.<op>` observe tool.
      'observe_operation',
      // S2.6 bug fix: platform-extension's entry mode already registers `explain` as one of its
      // five S1 observe-group tools (design doc §5.1.2/§7.4) and calls it through the entry
      // Handle — it belongs on the ceiling even though its registry `group` is `'epistemic'`, not
      // `'graph'` (see ENTRY_CEILING_EXTRA_CAPABILITY_NAMES's own doc comment in handles.ts).
      'explain',
    ]) {
      expect(scope.capabilities).toContain(name);
    }
  });

  it('passes assertRegistryConsistent-style validation: every scope capability round-trips through issueHandle', async () => {
    const { client, addSession } = createFakeCapabilityClient();
    const { privateKey } = await generateEphemeralHandleKeyPair();
    const sessionId = randomUUID();
    addSession(sessionId, { workspaceId: randomUUID(), onBehalfOf: randomUUID() });

    await expect(
      issueHandle(client, {
        sessionId,
        scope: entryScope(),
        ttlSeconds: 60,
        privateKey,
        basis: OWNER_BASIS,
      }),
    ).resolves.toBeDefined();
  });

  it('merges definition.resources into the returned scope, leaving capabilities unchanged', () => {
    const withResources = entryScope({ resources: { gatekeeper: ['gk-1'] } });
    expect(withResources.resources).toEqual({ gatekeeper: ['gk-1'] });
    expect(withResources.capabilities).toEqual([...ENTRY_CEILING_CAPABILITIES]);
  });

  it('holds no human-channel capability, even one named propose_* (legacy 145)', () => {
    const human = [...ENTRY_CEILING_CAPABILITIES, ...WORKER_CEILING_CAPABILITIES].filter(
      (name) => getCapability(name)?.channel !== 'handle',
    );
    expect(human).toEqual([]);
    expect(getCapability('propose_entry_template_upgrade')?.channel).toBe('human');
  });

  it('with no role, is identical to the full fixed ceiling (unchanged pre-W5.5 behavior)', () => {
    const scope = entryScope();
    expect(scope.capabilities).toEqual([...ENTRY_CEILING_CAPABILITIES]);
  });

  describe('role-aware narrowing (W5.5, STATUS leftover 18)', () => {
    // Derived from the registry rather than hardcoded, so this test tracks CAPABILITY_REGISTRY
    // if a future capability's minRole changes.
    const builderOnlyCeilingNames = ENTRY_CEILING_CAPABILITIES.filter(
      (name) => getCapability(name)?.minRole === 'builder',
    );

    it('has at least the five known builder-gated propose_* capabilities on the ceiling', () => {
      // Sanity check on the derivation itself: every builder-gated ceiling name should be a
      // propose_* capability (design doc §5.1.4 — entry never holds any other builder-only
      // capability), and there should be at least one, or the exclusion assertion below would be
      // vacuous.
      expect(builderOnlyCeilingNames.length).toBeGreaterThan(0);
      for (const name of builderOnlyCeilingNames) {
        expect(name.startsWith('propose_')).toBe(true);
      }
    });

    it("a member role's scope contains none of the registry's builder-minRole ceiling capabilities", () => {
      const scope = entryScope({}, { role: 'member' });

      for (const name of builderOnlyCeilingNames) {
        expect(scope.capabilities).not.toContain(name);
      }
    });

    it("a member role's scope still contains capabilities with minRole member/undefined", () => {
      const scope = entryScope({}, { role: 'member' });

      expect(scope.capabilities).toContain('get_object');
      expect(scope.capabilities).toContain('explain');
      expect(scope.capabilities).toContain('invoke_worker');
      expect(scope.capabilities).toContain('<gate>.<op>');
    });

    it("R-35 / D-07: an auditor's entry scope is its read-only allowlist ∩ the ceiling — no gate, no invoke_worker, no write, and no gate resources", () => {
      const scope = entryScope({ resources: { gatekeeper: ['gk-1'] } }, { role: 'auditor' });
      for (const name of scope.capabilities) {
        expect(roleMayUseCapability('auditor', getCapability(name)), name).toBe(true);
      }
      for (const name of [
        'invoke_worker',
        'observe_operation',
        '<gate>.<op>',
        'list_allowed_operations',
        'record_decision',
        'request_connection',
      ]) {
        expect(scope.capabilities).not.toContain(name);
      }
      expect(scope.capabilities).toContain('explain');
      expect(scope.capabilities).toContain('report_turn');
      expect(scope.resources.gatekeeper).toBeUndefined();

      // Every other role keeps the gate resources it was given.
      expect(
        entryScope({ resources: { gatekeeper: ['gk-1'] } }, { role: 'member' }).resources
          .gatekeeper,
      ).toEqual(['gk-1']);
    });

    it('owner role gets the full ceiling as a set', () => {
      const scope = entryScope({}, { role: 'owner' });
      expect(new Set(scope.capabilities)).toEqual(new Set(ENTRY_CEILING_CAPABILITIES));
    });

    it('builder role gets the full ceiling as a set, since no ceiling capability requires a role other than member or builder', () => {
      // Confirm the registry assumption this test relies on, rather than hardcoding it: if some
      // future ceiling capability ever gains a minRole of 'operator'/'auditor'/'owner', this
      // assertion (not the entryScope behavior) is what should fail first.
      const nonBuilderNonMemberCeilingNames = ENTRY_CEILING_CAPABILITIES.filter((name) => {
        const minRole = getCapability(name)?.minRole;
        return minRole !== undefined && minRole !== 'member' && minRole !== 'builder';
      });
      expect(nonBuilderNonMemberCeilingNames).toEqual([]);

      const scope = entryScope({}, { role: 'builder' });
      expect(new Set(scope.capabilities)).toEqual(new Set(ENTRY_CEILING_CAPABILITIES));
    });
  });
});

// -------------------------------------------------------------------------------------------
// ADMIN_AGENT_CEILING_CAPABILITIES (S11 AA1) — the CI guard on the admin agent's ceiling
// -------------------------------------------------------------------------------------------

describe('isReadOnlyRunCapability (C-006 I-T3, legacy 1032)', () => {
  /** The only state-changing names a read-only run's step keeps: the Worker reporting its own run. */
  const REPORTING = ['report_task_result', 'report_tool_calls'];
  const kept = WORKER_CEILING_CAPABILITIES.filter(isReadOnlyRunCapability);
  const dropped = WORKER_CEILING_CAPABILITIES.filter((name) => !isReadOnlyRunCapability(name));

  it('keeps, of every name a Worker could hold, the reads and the Worker reporting its own run', () => {
    expect(kept).toEqual(
      expect.arrayContaining([
        'get_object',
        'search',
        'list_facts',
        '<gate>.<op>',
        'observe_operation',
        'get_task',
        'list_allowed_operations',
        ...REPORTING,
      ]),
    );
    for (const name of REPORTING) expect(WORKER_INFRASTRUCTURE_CAPABILITY_NAMES).toContain(name);
  });

  it('keeps every Worker infrastructure name, since the mint adds them all after the step is narrowed', () => {
    // step-attempt narrows a read-only run's declared names; handle-mint then unions the Worker
    // infrastructure back in, unnarrowed. A name joining that list that this allow list would drop
    // reaches a read-only run's Handle anyway — so each one must already be one it keeps.
    for (const name of WORKER_INFRASTRUCTURE_CAPABILITY_NAMES) {
      expect(isReadOnlyRunCapability(name), name).toBe(true);
    }
  });

  it('drops every proposal, every execute-class name and every other write the Worker ceiling has', () => {
    // Not vacuous: the ceiling holds each kind.
    expect(dropped.filter((name) => name.startsWith('propose_')).length).toBeGreaterThan(0);
    expect(dropped).toEqual(
      expect.arrayContaining([
        'request_action',
        '<gate>.<op>:execute',
        'assert_fact',
        'supersede_fact',
        'invalidate_fact',
        'invoke_worker',
      ]),
    );
    expect(kept.filter((name) => name.startsWith('propose_'))).toEqual([]);
    expect(kept.filter(isExecuteClassCapability)).toEqual([]);
    expect(kept.filter((name) => getCapability(name)?.mode !== 'observe').sort()).toEqual(
      [...REPORTING].sort(),
    );
  });

  it('is an allow list: no registered name that is not a read, bar the two reports, and no unknown one', () => {
    for (const capability of CAPABILITY_REGISTRY) {
      if (capability.mode === 'observe' || REPORTING.includes(capability.name)) continue;
      expect(isReadOnlyRunCapability(capability.name), capability.name).toBe(false);
    }
    expect(isReadOnlyRunCapability('not_a_capability')).toBe(false);
  });
});

describe('ADMIN_AGENT_CEILING_CAPABILITIES (S11 AA1, AA3a, AA3b, AA4c, AA5a, AA5g)', () => {
  it('is exactly this set — widening it is a reviewed change to this test (I-A2)', () => {
    expect([...ADMIN_AGENT_CEILING_CAPABILITIES].sort()).toEqual(
      [
        '<gate>.<op>',
        // S11 AA3b: its AdminProposals — proposing, reading its administrator's back, withdrawing.
        'agent_get_admin_proposal',
        'agent_list_admin_proposals',
        // S11 AA5g-1: the deployment's packs and its trial workspace's state of each (a read).
        'agent_list_packs',
        // S11 AA4c: the ids of the workspaces its administrator lets it propose to (a read).
        'agent_list_proposal_targets',
        'agent_withdraw_admin_proposal',
        'explain',
        'find_operations',
        'find_procedures',
        'find_workers',
        'get_goal',
        'get_goal_revision',
        'get_object',
        'get_skill',
        'get_skill_draft_verdicts',
        'get_task',
        'get_type',
        'graph_freshness',
        'graph_overview',
        // S11 AA5a-1 (F2): a trial run of a published Worker, in its trial workspace only.
        'invoke_worker',
        'list_allowed_operations',
        'list_facts',
        'list_goal_unresolved_actions',
        'list_goals',
        'list_ontology_versions',
        'list_procedures',
        'list_skills',
        'list_types',
        'list_worker_definitions',
        'observe_operation',
        'platform_state_audit',
        'platform_state_connectors',
        'platform_state_gates',
        'platform_state_invariants',
        'platform_state_runtime',
        'platform_state_updates',
        // S11 AA3a (F3): the five draft proposals, each recording that an agent wrote it.
        'propose_admin_proposal',
        // S11 AA5g-2: asking owners to install a pack (an admin proposal).
        'propose_pack_install',
        'propose_ontology_change',
        'propose_operation',
        'propose_procedure',
        'propose_skill',
        'propose_worker_definition',
        // S11 AA5a-1 (F1): asking to connect a system, in its trial workspace only.
        'request_connection',
        // S11 AA5a-1: only so a Worker it starts can hand its result back (refused for itself).
        'report_task_result',
        // Legacy 155: likewise its tool calls (refused for itself: no WorkerRun is its session's).
        'report_tool_calls',
        'search',
        'state_at',
        'traverse',
        'validate',
      ].sort(),
    );
  });

  it('keeps the proposals that start a person’s standing work off the Worker ceiling (GO5c, C-006)', () => {
    // An unattended run must not set up runs of its own: a goal and a scheduled task are proposed
    // by the entry agent, for its person to confirm — never by a Worker.
    for (const name of ['propose_goal', 'propose_trigger']) {
      expect(ENTRY_CEILING_CAPABILITIES, name).toContain(name);
      expect(WORKER_CEILING_CAPABILITIES, name).not.toContain(name);
    }
  });

  it('lets the entry agent read its person’s scheduled tasks before it proposes one (C-006 TR3c)', () => {
    // On a Handle each read sees only the obo's own (application/trigger views.ts).
    for (const name of ['list_triggers', 'get_trigger', 'list_trigger_runs']) {
      expect(ENTRY_CEILING_CAPABILITIES, name).toContain(name);
      expect(WORKER_CEILING_CAPABILITIES, name).not.toContain(name);
    }
  });

  it('lets the entry agent alone read the files its person sent (C-005 AT2)', () => {
    // Observe-mode names, so a read-only run would keep them (`isReadOnlyRunCapability`) — kept
    // off the Worker ceiling, no Worker or unattended run reads a person's attachment.
    for (const name of ['list_chat_attachments', 'get_attachment', 'read_attachment']) {
      expect(isReadOnlyRunCapability(name), name).toBe(true);
      expect(ENTRY_CEILING_CAPABILITIES, name).toContain(name);
      expect(WORKER_CEILING_CAPABILITIES, name).not.toContain(name);
    }
  });

  it('holds every capability only an admin agent calls, and no other ceiling holds one (S11 AA2)', () => {
    const agentOnly = CAPABILITY_REGISTRY.filter((capability) => capability.adminAgentOnly).map(
      (capability) => capability.name,
    );
    expect(agentOnly.length).toBeGreaterThan(0);
    for (const name of agentOnly) {
      expect(ADMIN_AGENT_CEILING_CAPABILITIES, name).toContain(name);
      expect(ENTRY_CEILING_CAPABILITIES, name).not.toContain(name);
      expect(WORKER_CEILING_CAPABILITIES, name).not.toContain(name);
      expect(WORKER_INFRASTRUCTURE_CAPABILITY_NAMES, name).not.toContain(name);
      expect(entryScope().capabilities, name).not.toContain(name);
    }
  });

  it('holds every Worker infrastructure capability, so a Worker it starts keeps them all (S11 AA5a-1)', () => {
    // A child Handle keeps only what its parent's holds (computeChildHandleScope): a missing name
    // here is a Worker the admin agent starts that cannot read its Task or report its result.
    for (const name of WORKER_INFRASTRUCTURE_CAPABILITY_NAMES) {
      expect(ADMIN_AGENT_CEILING_CAPABILITIES, name).toContain(name);
    }
  });

  it('holds only handle-channel observe reads, the eight proposals, withdrawing an admin proposal, starting a trial Worker and that Worker’s report: no human-channel, platform, execute-class or other writing capability', () => {
    const proposals = [
      'propose_admin_proposal',
      'propose_ontology_change',
      'propose_operation',
      'propose_procedure',
      'propose_skill',
      'propose_worker_definition',
      // S11 AA5g-2: a pack install proposal is an admin proposal (origin agent).
      'propose_pack_install',
      // S11 AA5a-1: the connection request records the admin agent session it came through.
      'request_connection',
    ];
    // S11 AA5a-1: the Task records the admin agent session that started it; and the report of a
    // Worker it starts, which its own session is refused (no WorkerRun is its) — the report of
    // that Worker's tool calls too since legacy 155, refused for itself the same way.
    const writes = [
      'agent_withdraw_admin_proposal',
      'invoke_worker',
      'report_task_result',
      'report_tool_calls',
    ];
    for (const name of ADMIN_AGENT_CEILING_CAPABILITIES) {
      const capability = getCapability(name);
      expect(capability, name).toBeDefined();
      expect(capability?.channel, name).toBe('handle');
      expect(capability?.scope, name).not.toBe('platform');
      expect(capability?.mode, name).toBe(
        proposals.includes(name) ? 'propose' : writes.includes(name) ? 'write' : 'observe',
      );
    }
    for (const name of [
      'request_action',
      '<gate>.<op>:execute',
      'record_decision',
      'report_turn',
      'propose_goal',
      'propose_entry_template_upgrade',
      // The connection group's other capabilities are a person's (human channel) — S11 AA5a-1.
      'create_connection',
      'cancel_connection_request',
      'list_connection_requests',
      'mint_connection_secret',
      'enable_gate_instance',
    ]) {
      expect(ADMIN_AGENT_CEILING_CAPABILITIES, name).not.toContain(name);
    }
  });

  it('refuses, when the ceiling is built, every name that breaks one of its rules', () => {
    for (const [name, rule] of [
      ['no_such_capability', 'not a registered capability'],
      // A person's decisions in the console (I-A1).
      ['approve', 'human-channel'],
      ['publish_skill', 'human-channel'],
      ['install_pack', 'human-channel'],
      ['roll_back_change_segment', 'human-channel'],
      ['decide_plan_revision', 'human-channel'],
      ['confirm_goal', 'human-channel'],
      ['approve_step_trial', 'human-channel'],
      ['refute_goal', 'human-channel'],
      ['withdraw_goal_refutation', 'human-channel'],
      ['list_step_approvals', 'human-channel'],
      ['get_step_approval', 'human-channel'],
      ['decide_step_approval', 'human-channel'],
      ['list_users', 'human-channel'],
      // Outside the groups it admits, or execute-class, or a write.
      ['request_action', 'group "governance"'],
      ['<gate>.<op>:execute', 'execute-class'],
      // Propose-class but not one of the drafts that record who wrote them (S11 AA3a).
      ['propose_goal', 'has mode "propose"'],
      // A write that is not one it names (S11 AA3b, AA5a-1): withdrawing an admin proposal,
      // starting a trial Worker.
      ['assert_fact', 'has mode "write"'],
      ['record_decision', 'has mode'],
      // Observe-class but writes, and not one of the gate observations it names.
      ['get_entry_context', 'has side effects'],
    ] as const) {
      expect(() => buildAdminAgentCeiling([name]), name).toThrow(AdminAgentCeilingError);
      expect(() => buildAdminAgentCeiling([name]), name).toThrow(rule);
    }
  });

  it('adminAgentScope: the full ceiling with no role; narrowed by the role in the workspace', () => {
    expect(adminAgentScope().capabilities).toEqual([...ADMIN_AGENT_CEILING_CAPABILITIES]);
    for (const role of ['owner', 'builder', 'operator', 'member', 'auditor'] as const) {
      const scope = adminAgentScope({}, { role });
      for (const name of scope.capabilities) {
        expect(roleMayUseCapability(role, getCapability(name)), `${role} ${name}`).toBe(true);
      }
      for (const name of ADMIN_AGENT_CEILING_CAPABILITIES) {
        if (roleMayUseCapability(role, getCapability(name))) {
          expect(scope.capabilities, `${role} ${name}`).toContain(name);
        }
      }
    }
    // An auditor reads no gate, so no gate resource travels with its scope (R-35).
    const auditor = adminAgentScope({ gatekeeper: ['gk-1'] }, { role: 'auditor' });
    expect(auditor.capabilities).not.toContain('<gate>.<op>');
    expect(auditor.resources.gatekeeper).toBeUndefined();
    expect(adminAgentScope({ gatekeeper: ['gk-1'] }, { role: 'owner' }).resources).toEqual({
      gatekeeper: ['gk-1'],
    });
  });

  it('issueHandle refuses an admin_agent session a scope beyond the ceiling, and issues the ceiling itself', async () => {
    const { client, addSession } = createFakeCapabilityClient();
    const { privateKey } = await generateEphemeralHandleKeyPair();
    const sessionId = randomUUID();
    addSession(sessionId, {
      workspaceId: randomUUID(),
      onBehalfOf: randomUUID(),
      kind: 'admin_agent',
    });

    for (const extra of ['propose_goal', 'record_decision', 'request_action']) {
      await expect(
        issueHandle(client, {
          sessionId,
          scope: { capabilities: ['get_object', extra], resources: {} },
          ttlSeconds: 60,
          privateKey,
          basis: OWNER_BASIS,
        }),
        extra,
      ).rejects.toThrow(HandleIssuanceError);
    }
    const issued = await issueHandle(client, {
      sessionId,
      scope: adminAgentScope(),
      ttlSeconds: 60,
      privateKey,
      basis: OWNER_BASIS,
    });
    expect(issued.holder).toBe('container');
  });

  it('issueHandle refuses what only an admin agent calls to every other session kind (S11 AA2)', async () => {
    const { client, addSession } = createFakeCapabilityClient();
    const { privateKey } = await generateEphemeralHandleKeyPair();
    for (const kind of ['web', 'entry', 'worker_run', 'mcp_session', 'service'] as const) {
      const sessionId = randomUUID();
      addSession(sessionId, { workspaceId: randomUUID(), onBehalfOf: randomUUID(), kind });
      for (const name of [
        'platform_state_gates',
        'platform_state_connectors',
        'platform_state_audit',
        'platform_state_runtime',
        'platform_state_updates',
        'platform_state_invariants',
        // S11 AA3b
        'propose_admin_proposal',
        'agent_list_admin_proposals',
        'agent_get_admin_proposal',
        'agent_withdraw_admin_proposal',
        // S11 AA5g
        'agent_list_packs',
        'propose_pack_install',
      ]) {
        await expect(
          issueHandle(client, {
            sessionId,
            scope: { capabilities: ['get_object', name], resources: {} },
            ttlSeconds: 60,
            privateKey,
            basis: OWNER_BASIS,
          }),
          `${kind} ${name}`,
        ).rejects.toThrow(/only an admin agent's Handle carries/);
      }
      // The same session still gets a Handle without it.
      await expect(
        issueHandle(client, {
          sessionId,
          scope: { capabilities: ['get_object'], resources: {} },
          ttlSeconds: 60,
          privateKey,
          basis: OWNER_BASIS,
        }),
        kind,
      ).resolves.toBeDefined();
    }
  });
});

// -------------------------------------------------------------------------------------------
// Integration (real Postgres, auto-skip without DATABASE_URL) — docs/development-tasks.md S1.9:
// "row written with obo from the session; revoke → verify fails via isRevoked lookup;
// revokeSession revokes all; attempting to UPDATE on_behalf_of fails (trigger)".
// -------------------------------------------------------------------------------------------

describe.runIf(DATABASE_URL !== undefined)(
  'capability_handles — integration (real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let ownerId: string;
    let otherPrincipalId: string;
    let sessionId: string;
    let onBehalfOf: string;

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
      ws: string,
      opts: { role: string; displayName: string },
    ): Promise<string> {
      const id = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId: ws, principalId: id },
        async (client) => {
          await client.query(
            "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', $3, $4)",
            [ws, id, opts.role, opts.displayName],
          );
        },
        { skipRoleSwitch: true },
      );
      return id;
    }

    async function insertSession(ws: string, principalId: string, obo: string): Promise<string> {
      return withWorkspace(pool, { workspaceId: ws, principalId }, async (client) => {
        const id = randomUUID();
        await client.query(
          `insert into sessions (workspace_id, id, principal_id, kind, on_behalf_of, status)
           values ($1, $2, $3, 'entry', $4, 'ready')`,
          [ws, id, principalId, obo],
        );
        return id;
      });
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);

      workspaceId = await adminInsertWorkspace('capability-handles-test-workspace');
      ownerId = await adminInsertPrincipal(workspaceId, { role: 'owner', displayName: 'owner' });
      otherPrincipalId = await adminInsertPrincipal(workspaceId, {
        role: 'member',
        displayName: 'other',
      });
      onBehalfOf = ownerId;
      sessionId = await insertSession(workspaceId, ownerId, onBehalfOf);
    });

    afterAll(async () => {
      await pool.end();
    });

    it('issueHandle writes a capability_handles row with on_behalf_of copied from the session', async () => {
      const { privateKey, publicKey } = await generateEphemeralHandleKeyPair();
      const scope: CapabilityScope = { capabilities: ['get_object'], resources: {} };

      const issued = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        issueHandle(client, { sessionId, scope, ttlSeconds: 300, privateKey, basis: OWNER_BASIS }),
      );

      expect(issued.onBehalfOf).toBe(onBehalfOf);

      const row = await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          const result = await client.query<{
            on_behalf_of: string;
            session_id: string;
            revoked_at: Date | null;
          }>(
            'select on_behalf_of, session_id, revoked_at from capability_handles where workspace_id = $1 and jti = $2',
            [workspaceId, issued.jti],
          );
          return result.rows[0];
        },
      );

      expect(row?.on_behalf_of).toBe(onBehalfOf);
      expect(row?.session_id).toBe(sessionId);
      expect(row?.revoked_at).toBeNull();

      const claims = await verifyHandle(issued.token, {
        publicKey,
        isRevoked: async (jti) =>
          withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) =>
            createDbRevocationCheck(client)(jti),
          ),
      });
      expect(claims.obo).toBe(onBehalfOf);
    });

    it('revokeHandle revokes the row; verifyHandle then fails via a real isRevoked lookup', async () => {
      const { privateKey, publicKey } = await generateEphemeralHandleKeyPair();
      const scope: CapabilityScope = { capabilities: ['get_object'], resources: {} };

      const issued = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        issueHandle(client, { sessionId, scope, ttlSeconds: 300, privateKey, basis: OWNER_BASIS }),
      );

      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        revokeHandle(client, issued.jti),
      );

      const isRevoked = (jti: string): Promise<boolean> =>
        withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          createDbRevocationCheck(client)(jti),
        );

      await expect(verifyHandle(issued.token, { publicKey, isRevoked })).rejects.toThrow(
        HandleRevoked,
      );
    });

    it('revokeSession revokes every handle issued under that session', async () => {
      const { privateKey, publicKey } = await generateEphemeralHandleKeyPair();
      const scope: CapabilityScope = { capabilities: ['get_object'], resources: {} };

      const localSessionId = await insertSession(workspaceId, ownerId, onBehalfOf);
      const { first, second } = await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          const a = await issueHandle(client, {
            sessionId: localSessionId,
            scope,
            ttlSeconds: 300,
            privateKey,
            basis: OWNER_BASIS,
          });
          const b = await issueHandle(client, {
            sessionId: localSessionId,
            scope,
            ttlSeconds: 300,
            privateKey,
            basis: OWNER_BASIS,
          });
          return { first: a, second: b };
        },
      );

      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        revokeSession(client, localSessionId),
      );

      const isRevoked = (jti: string): Promise<boolean> =>
        withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          createDbRevocationCheck(client)(jti),
        );

      await expect(verifyHandle(first.token, { publicKey, isRevoked })).rejects.toThrow(
        HandleRevoked,
      );
      await expect(verifyHandle(second.token, { publicKey, isRevoked })).rejects.toThrow(
        HandleRevoked,
      );
    });

    // Authority-tightening fix (review job 652a4abc item 4): "Grant changes become visible" —
    // grants.ts's grantCapability/revokeCapabilityGrant call this whenever the changed grant's
    // capability is 'gatekeeper', so a cached entry Handle is forced to reissue on the principal's
    // next Turn.
    it('revokeEntrySessionHandles revokes every handle under the principal’s own kind=entry session(s), and leaves other principals/kinds untouched', async () => {
      const { privateKey, publicKey } = await generateEphemeralHandleKeyPair();
      const scope: CapabilityScope = { capabilities: ['get_object'], resources: {} };

      const entryPrincipalId = otherPrincipalId;
      const entrySessionId = await insertSession(workspaceId, entryPrincipalId, entryPrincipalId);
      // A second entry session for the same principal (e.g. a crashed-and-restarted entry agent
      // that never cleaned up its old row) — both must be revoked.
      const secondEntrySessionId = await insertSession(
        workspaceId,
        entryPrincipalId,
        entryPrincipalId,
      );
      // A non-entry (web) session for the same principal, and an entry session for a *different*
      // principal — neither must be touched.
      const webSessionId = await withWorkspace(
        pool,
        { workspaceId, principalId: entryPrincipalId },
        async (client) => {
          const id = randomUUID();
          await client.query(
            `insert into sessions (workspace_id, id, principal_id, kind, on_behalf_of, status)
             values ($1, $2, $3, 'web', $3, 'active')`,
            [workspaceId, id, entryPrincipalId],
          );
          return id;
        },
      );

      const [entryIssued, secondEntryIssued, webIssued, otherOwnerIssued] = await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          const entry = await issueHandle(client, {
            sessionId: entrySessionId,
            scope,
            ttlSeconds: 300,
            privateKey,
            basis: MEMBER_BASIS,
          });
          const secondEntry = await issueHandle(client, {
            sessionId: secondEntrySessionId,
            scope,
            ttlSeconds: 300,
            privateKey,
            basis: MEMBER_BASIS,
          });
          const web = await issueHandle(client, {
            sessionId: webSessionId,
            scope,
            ttlSeconds: 300,
            privateKey,
            basis: MEMBER_BASIS,
          });
          const otherOwner = await issueHandle(client, {
            sessionId,
            scope,
            ttlSeconds: 300,
            privateKey,
            basis: OWNER_BASIS,
          });
          return [entry, secondEntry, web, otherOwner];
        },
      );

      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        revokeEntrySessionHandles(client, workspaceId, entryPrincipalId),
      );

      const isRevoked = (jti: string): Promise<boolean> =>
        withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          createDbRevocationCheck(client)(jti),
        );

      await expect(verifyHandle(entryIssued.token, { publicKey, isRevoked })).rejects.toThrow(
        HandleRevoked,
      );
      await expect(verifyHandle(secondEntryIssued.token, { publicKey, isRevoked })).rejects.toThrow(
        HandleRevoked,
      );
      // Untouched: not a `kind='entry'` session, or belongs to a different principal.
      await expect(verifyHandle(webIssued.token, { publicKey, isRevoked })).resolves.toBeTruthy();
      await expect(
        verifyHandle(otherOwnerIssued.token, { publicKey, isRevoked }),
      ).resolves.toBeTruthy();
    });

    it('UPDATE of on_behalf_of fails — I13, enforced by the capability_handles trigger', async () => {
      const { privateKey } = await generateEphemeralHandleKeyPair();
      const scope: CapabilityScope = { capabilities: ['get_object'], resources: {} };

      const issued = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        issueHandle(client, { sessionId, scope, ttlSeconds: 300, privateKey, basis: OWNER_BASIS }),
      );

      await expect(
        withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
          await client.query(
            'update capability_handles set on_behalf_of = $1 where workspace_id = $2 and jti = $3',
            [otherPrincipalId, workspaceId, issued.jti],
          );
        }),
      ).rejects.toThrow();

      // Sanity: otherPrincipalId is a real, valid principal in this workspace (so the rejection
      // above is the trigger firing, not an incidental foreign-key violation on a bogus id).
      const stillOwner = await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          const result = await client.query<{ on_behalf_of: string }>(
            'select on_behalf_of from capability_handles where workspace_id = $1 and jti = $2',
            [workspaceId, issued.jti],
          );
          return result.rows[0]?.on_behalf_of;
        },
      );
      expect(stillOwner).toBe(onBehalfOf);
    });

    describe('capability_handles_inheritance — I13 (governance/0008)', () => {
      async function insertHandleRow(
        client: PoolClient,
        row: {
          jti: string;
          sessionId: string;
          onBehalfOf: string;
          parentJti?: string;
          expiresAt: Date;
        },
      ): Promise<void> {
        await client.query(
          `insert into capability_handles
             (workspace_id, jti, session_id, on_behalf_of, parent_jti, scope, expires_at)
           values ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
          [
            workspaceId,
            row.jti,
            row.sessionId,
            row.onBehalfOf,
            row.parentJti ?? null,
            JSON.stringify({ capabilities: [], resources: {} }),
            row.expiresAt.toISOString(),
          ],
        );
      }

      it('rejects on_behalf_of that does not match the row’s own session', async () => {
        await expect(
          withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            insertHandleRow(client, {
              jti: randomUUID(),
              sessionId,
              onBehalfOf: otherPrincipalId, // sessionId's own on_behalf_of is `onBehalfOf` (owner)
              expiresAt: new Date(Date.now() + 300_000),
            }),
          ),
        ).rejects.toThrow();
      });

      it('rejects a child whose on_behalf_of differs from its parent’s, even if it matches its own session', async () => {
        const { privateKey } = await generateEphemeralHandleKeyPair();
        const parent = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          issueHandle(client, {
            sessionId,
            scope: { capabilities: [], resources: {} },
            ttlSeconds: 3600,
            privateKey,
            basis: OWNER_BASIS,
          }),
        );

        const otherSessionId = await insertSession(workspaceId, otherPrincipalId, otherPrincipalId);

        await expect(
          withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            insertHandleRow(client, {
              jti: randomUUID(),
              sessionId: otherSessionId,
              onBehalfOf: otherPrincipalId, // matches otherSessionId's own on_behalf_of
              parentJti: parent.jti, // but parent's on_behalf_of is `onBehalfOf` (owner) — mismatch
              expiresAt: new Date(Date.now() + 60_000),
            }),
          ),
        ).rejects.toThrow();
      });

      it('rejects a child whose expires_at exceeds its parent’s, and accepts one that matches it exactly', async () => {
        const { privateKey } = await generateEphemeralHandleKeyPair();
        const parent = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          issueHandle(client, {
            sessionId,
            scope: { capabilities: [], resources: {} },
            ttlSeconds: 3600,
            privateKey,
            basis: OWNER_BASIS,
          }),
        );

        await expect(
          withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            insertHandleRow(client, {
              jti: randomUUID(),
              sessionId,
              onBehalfOf,
              parentJti: parent.jti,
              expiresAt: new Date(parent.expiresAt.getTime() + 60_000),
            }),
          ),
        ).rejects.toThrow();

        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          insertHandleRow(client, {
            jti: randomUUID(),
            sessionId,
            onBehalfOf,
            parentJti: parent.jti,
            expiresAt: parent.expiresAt,
          }),
        );
      });
    });
  },
);
