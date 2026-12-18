import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ListEnvelope,
  PlatformOverviewWire,
  PlatformWorkspaceWire,
  ProviderHealthWire,
  Role,
  UserMembershipWire,
  UserWire,
} from '@nexttime/shared';
import { generateKeyPair } from 'jose';
import type { CryptoKey } from 'jose';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { addPrincipal } from '../../cli/bootstrap.js';
import {
  readAgentPolicy,
  readEffectiveAgentProfile,
} from '../../governance/agent-profile/index.js';
import { HANDLE_SIGNING_ALG, issueHandle } from '../../governance/capability/index.js';
import { createServer } from '../../index.js';
import {
  CONSOLE_SESSION_COOKIE,
  createPlatformAdmin,
  createUser,
  listMemberships,
} from '../identity/index.js';
import type { UserRow } from '../identity/index.js';
import { updatePlatformSettings } from '../platform/index.js';
import { getPublishedEntryDefinition } from '../worker/index.js';
import { createWorkspaceWithOwner } from '../workspace/index.js';
import { AgentProfileValidationError } from './agent-profile-handlers.js';
import { withAdminClient } from './auth.js';
import { ForbiddenError } from './authorize.js';
import { dispatchCapability } from './dispatch.js';
import { PlatformAdminError } from './platform-handlers.js';
import type { PlatformErrorCode } from './platform-handlers.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * application/gateway/platform-workspaces.integration.test: DB-gated (real Postgres; auto-skip
 * without DATABASE_URL, the same `describe.runIf` pattern every other integration suite in this
 * package uses) coverage of the P-A2 `scope: 'platform'` workspace capabilities —
 * `list_workspaces` / `list_platform_models` / `create_workspace` / `update_workspace` /
 * `set_workspace_status` / `set_allowed_models` (application/gateway/platform-handlers.ts;
 * docs/platform-admin-design.md §2 "工作区配置归管理面", §5 "工作区配置").
 *
 * Structured exactly like its P-A1 sibling `platform-capabilities.integration.test.ts` — a private
 * database per file (`createIsolatedDatabase`, same reasoning: `list_workspaces` and the platform
 * audit read the whole database, so a shared one would see other files' workspaces), the bulk
 * driven through `dispatchCapability` with a `channel: 'platform'` caller, and real HTTP
 * (`createServer` + `app.inject`) only where the point of the case is *who* may reach the
 * capability or which credential still authenticates.
 *
 * Two things this file goes further on than its sibling, because they are what P-A2 actually
 * changed below the capability seam:
 *   - the *runtime* effect of a model change: `update_workspace(entryModel)` and
 *     `set_allowed_models` are asserted through `readEffectiveAgentProfile` (governance/
 *     agent-profile/resolve.ts's `resolveModel` cap), not only through the returned wire — the
 *     wire could be right while the container still resolved the old model.
 *   - the *credential* effect of disabling a workspace: the revoked `sessions` rows, the API key
 *     that stops authenticating (auth.ts's `lookupPrincipalByApiKeyHash` joins `workspaces.status`)
 *     and the membership that disappears from the console login.
 *
 * Cost note: only the two cases that need a real entry WorkerDefinition or a real owner API key
 * pay for `createWorkspaceWithOwner`'s meta-ontology seeding; every pure-configuration case runs
 * against a bare `insert into workspaces` row (`insertBareWorkspace`), the same shortcut
 * agent-profile-flow.integration.test.ts uses.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');
const REPO_ROOT = path.resolve(KERNEL_ROOT, '..', '..');
const ONTOLOGY_DIR = path.join(REPO_ROOT, 'ontology');

const PASSWORD = 'correct horse battery staple';
const CSRF_HEADERS = { 'x-requested-with': 'nexttime', 'content-type': 'application/json' };

/** The two catalog models every case picks from, and one that is deliberately absent. */
const MODEL_A = 'anthropic/claude-sonnet-5';
const MODEL_B = 'anthropic/claude-haiku-5';
const MODEL_UNKNOWN = 'anthropic/claude-not-in-the-catalog';
/** M1: a hundred references (the schema's own cap) of 70 characters each — over the 6 KiB the
 *  Handle's `mdl` claim may take. Not in the catalog either: the size is checked first. */
const OVERSIZED_MODEL_LIST: readonly string[] = Array.from(
  { length: 100 },
  (_, index) => `provider/${'m'.repeat(57)}-${String(index).padStart(3, '0')}`,
);

/** `list_platform_models`'s item shape — `packages/shared`'s `ModelCatalogEntryWireSchema` is
 *  exported as a schema only, so the projection is spelled out here rather than `z.infer`red. */
interface WireModelCatalogEntry {
  readonly id: string;
  readonly provider: string;
  readonly model: string;
  readonly vision: boolean;
  readonly health?: ProviderHealthWire;
}

/** Creates and migrates a database of this file's own (see the module doc comment), plus the
 *  `drop` that ends the pool and removes it again. */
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

async function createIsolatedDatabase(): Promise<{
  readonly pool: Pool;
  readonly drop: () => Promise<void>;
}> {
  if (DATABASE_URL === undefined) throw new Error('createIsolatedDatabase needs DATABASE_URL');
  const cluster = createPool();
  // Hex only — nothing here can be quoted-identifier trickery, and it stays under Postgres's
  // 63-byte identifier limit.
  const name = `nexttime_platform_ws_${randomUUID().replace(/-/g, '')}`;
  try {
    await cluster.query(`create database "${name}"`);
  } catch (err) {
    // Never leave the cluster pool open behind a failure (an open pool keeps the worker alive).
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
      // `with (force)` (Postgres 13+): never leave the database behind because a connection of
      // this file's own outlived the pool.
      await cluster.query(`drop database if exists "${name}" with (force)`);
      await cluster.end();
    },
  };
}

describe.runIf(DATABASE_URL !== undefined)(
  'P-A2 platform workspace capabilities (integration, real Postgres)',
  () => {
    let pool: Pool;
    let dropDatabase: (() => Promise<void>) | undefined;
    let privateKey: CryptoKey;
    let publicKey: CryptoKey;
    /** The acting administrator, and the owner of the seeded (platform-default) workspace. */
    let admin: UserRow;
    let adminLogin: string;
    /** The platform default workspace — fully bootstrapped (owner Principal, meta-ontology, entry
     *  WorkerDefinition), because `list_workspaces` and the `default_workspace` guard both read it. */
    let seededWorkspaceId: string;
    /** An ordinary workspace Principal's API key — a credential that must never reach the platform
     *  plane. It lives in a bare workspace of its own so it never skews `memberCount` above. */
    let workspaceApiKey: string;
    let modelsJsonDir: string | undefined;
    const originalModelsJsonFile = process.env.MODELS_JSON_FILE;

    function appWithKeys() {
      return createServer({
        pool,
        loadHandlePublicKey: async () => publicKey,
        loadHandlePrivateKey: async () => privateKey,
      });
    }

    function setCookieHeader(headers: Record<string, unknown>): string {
      const raw = headers['set-cookie'];
      const first = Array.isArray(raw) ? raw[0] : raw;
      if (typeof first !== 'string') throw new Error('no Set-Cookie header');
      return first;
    }

    function cookieValue(setCookie: string): string {
      const match = new RegExp(`^${CONSOLE_SESSION_COOKIE}=([^;]*)`).exec(setCookie);
      if (!match?.[1]) throw new Error(`unexpected Set-Cookie: ${setCookie}`);
      return match[1];
    }

    async function loginAs(
      app: ReturnType<typeof createServer>,
      login: string,
      password: string,
    ): Promise<string> {
      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: CSRF_HEADERS,
        payload: { login, password },
      });
      if (response.statusCode !== 200) {
        throw new Error(`loginAs("${login}") failed: ${response.statusCode} ${response.body}`);
      }
      return cookieValue(setCookieHeader(response.headers));
    }

    /** The caller `resolvePlatformCaller` builds for an administrator's console session — no
     *  workspace, no Principal (application/gateway/caller.ts). */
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

    /** The caller `resolve-caller.ts` builds for a workspace member's console session — the shape
     *  agent-profile-flow.integration.test.ts already drives `set_agent_profile` with. */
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

    function callAs<T>(
      caller: ResolvedCaller,
      name: string,
      params: Record<string, unknown> = {},
    ): Promise<T> {
      return dispatchCapability({ pool }, caller, name, params) as Promise<T>;
    }

    function callAsAdmin<T>(name: string, params: Record<string, unknown> = {}): Promise<T> {
      return callAs<T>(platformCaller(admin), name, params);
    }

    /** Legacy 735: the platform audit rows of one `create_workspace` call, found by the name it
     *  asked for — its own row, the hand-written `workspace.created`, any
     *  `workspace.create_failed`, and (legacy 1089) the call's second row when it failed after its
     *  commit, read as `create_workspace (after commit)` — in that order, with each row's
     *  `details`. */
    async function attemptRows(
      name: string,
    ): Promise<{ action: string; details: Record<string, unknown> | null }[]> {
      const order = [
        'create_workspace',
        'workspace.created',
        'workspace.create_failed',
        'create_workspace (after commit)',
      ];
      const { rows } = await withAdminClient(pool, (client) =>
        client.query<{ action: string; details: Record<string, unknown> | null }>(
          `select a.action || case when a.payload ? 'afterCommit' then ' (after commit)' else '' end
                    as action,
                  a.payload->'details' as details
             from audit_records a
            where a.workspace_id is null and a.action = any($2::text[])
              and a.resource_id = (
                select c.resource_id from audit_records c
                 where c.action = 'create_workspace' and c.payload->'params'->>'name' = $1
                   and not c.payload ? 'afterCommit')`,
          [name, order.slice(0, 3)],
        ),
      );
      return rows.sort((a, b) => order.indexOf(a.action) - order.indexOf(b.action));
    }

    /** `PlatformAdminError` carries the code interfaces/http maps to 404/409 — assert the code,
     *  not the message. */
    async function expectPlatformError(
      call: () => Promise<unknown>,
      code: PlatformErrorCode,
    ): Promise<void> {
      const thrown = await call().then(
        () => {
          throw new Error(`expected PlatformAdminError("${code}"), but the call resolved`);
        },
        (err: unknown) => err,
      );
      expect(thrown).toBeInstanceOf(PlatformAdminError);
      expect((thrown as PlatformAdminError).code).toBe(code);
    }

    /** A workspace row with nothing else — no owner Principal, no ontology, no entry definition.
     *  Everything the configuration capabilities touch (`workspaces`, `agent_policies`) exists
     *  already, and skipping the meta-ontology seed keeps these cases to milliseconds. */
    async function insertBareWorkspace(name: string): Promise<string> {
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

    async function insertHumanPrincipal(
      workspaceId: string,
      role: Role,
      displayName: string,
    ): Promise<string> {
      const id = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: id },
        async (client) => {
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'human', $3, $4)`,
            [workspaceId, id, role, displayName],
          );
        },
        { skipRoleSwitch: true },
      );
      return id;
    }

    function inWorkspace<T>(
      workspaceId: string,
      principalId: string,
      fn: (client: PoolClient) => Promise<T>,
    ): Promise<T> {
      return withWorkspace(pool, { workspaceId, principalId }, fn);
    }

    /** The model the runtime would actually give this principal's container — the AgentProfile
     *  resolved through `AgentPolicy.defaultModel` / `allowedModels`
     *  (governance/agent-profile/resolve.ts's `resolveModel`). */
    function effectiveModelOf(workspaceId: string, principalId: string): Promise<string> {
      return inWorkspace(workspaceId, principalId, async (client) => {
        const effective = await readEffectiveAgentProfile(client, workspaceId, principalId);
        return effective.model;
      });
    }

    async function readWorkspace(workspaceId: string): Promise<PlatformWorkspaceWire> {
      const listed = await callAsAdmin<ListEnvelope<PlatformWorkspaceWire>>('list_workspaces');
      const found = listed.items.find((item) => item.id === workspaceId);
      if (!found) throw new Error(`list_workspaces did not return workspace ${workspaceId}`);
      return found;
    }

    beforeAll(async () => {
      const isolated = await createIsolatedDatabase();
      pool = isolated.pool;
      dropDatabase = isolated.drop;
      await runMigrations(pool, MIGRATIONS_DIR);

      const pair = await generateKeyPair(HANDLE_SIGNING_ALG, { crv: 'Ed25519' });
      privateKey = pair.privateKey;
      publicKey = pair.publicKey;

      // `assertModelsInCatalog` (platform-handlers.ts) and `set_agent_profile`'s own model check
      // both read models.json through `readModelCatalog` — the same temp-catalog convention
      // agent-profile-flow.integration.test.ts uses, with two models so an allow-list can
      // meaningfully narrow.
      modelsJsonDir = await mkdtemp(path.join(tmpdir(), 'platform-workspaces-models-json-'));
      const modelsFile = path.join(modelsJsonDir, 'models.json');
      await writeFile(
        modelsFile,
        JSON.stringify({
          providers: {
            anthropic: {
              baseUrl: 'http://llm-proxy:8082/anthropic',
              apiKey: '$CAPABILITY_HANDLE',
              api: 'anthropic-messages',
              models: [{ id: 'claude-sonnet-5' }, { id: 'claude-haiku-5' }],
            },
          },
        }),
      );
      process.env.MODELS_JSON_FILE = modelsFile;

      adminLogin = `ws-admin-${randomUUID().slice(0, 8)}`;
      admin = await createPlatformAdmin(pool, {
        login: adminLogin,
        displayName: 'Workspace Admin',
        password: PASSWORD,
      });

      const created = await createWorkspaceWithOwner(pool, {
        name: 'platform-workspaces-test-workspace',
        owner: { userId: admin.id, displayName: 'Admin' },
        ontologyDir: ONTOLOGY_DIR,
      });
      seededWorkspaceId = created.workspaceId;

      const apiKeyWorkspaceId = await insertBareWorkspace('platform-workspaces-api-key-fixture');
      const fixture = await addPrincipal(pool, apiKeyWorkspaceId, 'API Key Fixture');
      workspaceApiKey = fixture.apiKey;
      // A fresh database plus the meta-ontology seeding of one workspace is well past Vitest's
      // 10s default hook timeout.
    }, 180_000);

    afterAll(async () => {
      if (modelsJsonDir) await rm(modelsJsonDir, { recursive: true, force: true });
      if (originalModelsJsonFile === undefined) {
        // biome-ignore lint/performance/noDelete: process.env coerces `= undefined` to the string "undefined" instead of unsetting the var; delete is the only way to make it actually absent.
        delete process.env.MODELS_JSON_FILE;
      } else {
        process.env.MODELS_JSON_FILE = originalModelsJsonFile;
      }
      await dropDatabase?.();
    }, 60_000);

    // ---- authorization -----------------------------------------------------------------------

    describe('authorization', () => {
      it('a workspace API key never reaches list_workspaces — 403', async () => {
        const app = appWithKeys();
        const response = await app.inject({
          method: 'POST',
          url: '/api/cap/list_workspaces',
          headers: { ...CSRF_HEADERS, authorization: `Bearer ${workspaceApiKey}` },
          payload: {},
        });
        expect(response.statusCode).toBe(403);
        expect(response.json()).toMatchObject({ ok: false, error: { code: 'forbidden' } });
      });
    });

    // ---- the read side -----------------------------------------------------------------------

    describe('list_workspaces', () => {
      it('lists the seeded workspace with its owner and active member count', async () => {
        const listed = await callAsAdmin<ListEnvelope<PlatformWorkspaceWire>>('list_workspaces');
        const seeded = listed.items.find((item) => item.id === seededWorkspaceId);

        expect(seeded).toBeDefined();
        expect(seeded?.name).toBe('platform-workspaces-test-workspace');
        expect(seeded?.status).toBe('active');
        expect(seeded?.owners.map((owner) => owner.login)).toContain(adminLogin);
        expect(seeded?.owners.map((owner) => owner.userId)).toContain(admin.id);
        // The bootstrapped owner is the one human membership so far.
        expect(seeded?.memberCount).toBe(1);
      });

      it('memberCount follows the human memberships add_membership creates', async () => {
        const before = await readWorkspace(seededWorkspaceId);
        const user = await createUser(pool, {
          login: `ws-counted-${randomUUID().slice(0, 8)}`,
          displayName: 'Counted Member',
        });
        await callAsAdmin<UserMembershipWire>('add_membership', {
          userId: user.id,
          workspaceId: seededWorkspaceId,
          role: 'member',
        });

        const after = await readWorkspace(seededWorkspaceId);
        expect(after.memberCount).toBe(before.memberCount + 1);
      });

      it('isDefault marks the workspace updatePlatformSettings points at, and only that one', async () => {
        const other = await insertBareWorkspace('platform-workspaces-not-default');

        // Before any default is configured, nothing is the default.
        expect((await readWorkspace(seededWorkspaceId)).isDefault).toBe(false);
        expect((await readWorkspace(other)).isDefault).toBe(false);

        await withAdminClient(pool, (client) =>
          updatePlatformSettings(client, { defaultWorkspaceId: seededWorkspaceId }, null),
        );

        expect((await readWorkspace(seededWorkspaceId)).isDefault).toBe(true);
        expect((await readWorkspace(other)).isDefault).toBe(false);
      });

      it('filters by status', async () => {
        const active = await callAsAdmin<ListEnvelope<PlatformWorkspaceWire>>('list_workspaces', {
          status: 'active',
        });
        expect(active.items.every((item) => item.status === 'active')).toBe(true);
        expect(active.items.map((item) => item.id)).toContain(seededWorkspaceId);
      });
    });

    describe('list_platform_models', () => {
      it('returns the llm-proxy catalog the administrator configures workspaces from', async () => {
        const listed =
          await callAsAdmin<ListEnvelope<WireModelCatalogEntry>>('list_platform_models');

        expect(listed.items.map((entry) => entry.id).sort()).toEqual([MODEL_B, MODEL_A].sort());
        expect(listed.items.every((entry) => entry.provider === 'anthropic')).toBe(true);
        expect(listed.items.find((entry) => entry.id === MODEL_A)?.model).toBe('claude-sonnet-5');
      });

      // Console audit P0-2: llm-proxy's provider-health.json next to models.json reaches every
      // model of the provider, and the overview counts only models whose provider passed a test.
      it('carries the provider health llm-proxy wrote; platform_overview counts only tested models and reports a missing or corrupt file as unknown', async () => {
        const healthFile = path.join(modelsJsonDir as string, 'provider-health.json');
        const before = await callAsAdmin<PlatformOverviewWire>('platform_overview');
        // Review M1: no health file means unknown, and unknown is never available — only an
        // explicit successful test counts. The checklist says why.
        expect(before.providerHealthFile).toBe('missing');
        expect(before.modelsCatalog).toBe('ok');
        expect(before.counts.modelsAvailable).toBe(0);
        expect(before.counts.modelsConfigured).toBe(2);
        expect(before.modelProviders).toEqual([{ id: 'anthropic', health: null, models: 2 }]);
        // Legacy 909: the files say nothing about whether llm-proxy runs — no llm-proxy row is
        // read from them; its health is `platform_status`'s probe.
        expect(before.health.map((row) => row.service)).toEqual(['kernel', 'postgres']);
        const unknownStep = before.checklist.find((item) => item.key === 'providers');
        expect(unknownStep?.done).toBe(false);
        expect(unknownStep?.detail).toContain('provider health unknown');

        await writeFile(healthFile, '{ not json');
        try {
          const corrupt = await callAsAdmin<PlatformOverviewWire>('platform_overview');
          expect(corrupt.providerHealthFile).toBe('invalid');
          expect(corrupt.counts.modelsAvailable).toBe(0);
          expect(corrupt.health.map((row) => row.service)).toEqual(['kernel', 'postgres']);
        } finally {
          await rm(healthFile, { force: true });
        }

        await writeFile(
          healthFile,
          JSON.stringify({
            version: 1,
            writtenAt: '2026-10-09T00:00:00.000Z',
            providers: {
              anthropic: { status: 'key_rejected', testedAt: '2026-10-09T00:00:00.000Z' },
            },
          }),
        );
        try {
          const listed =
            await callAsAdmin<ListEnvelope<WireModelCatalogEntry>>('list_platform_models');
          expect(listed.items.map((entry) => entry.health?.status)).toEqual([
            'key_rejected',
            'key_rejected',
          ]);

          const overview = await callAsAdmin<PlatformOverviewWire>('platform_overview');
          expect(overview.counts.modelsAvailable).toBe(0);
          expect(overview.counts.modelsConfigured).toBe(2);
          expect(overview.modelProviders).toEqual([
            {
              id: 'anthropic',
              health: { status: 'key_rejected', testedAt: '2026-10-09T00:00:00.000Z' },
              models: 2,
            },
          ]);
          const providers = overview.checklist.find((item) => item.key === 'providers');
          expect(providers?.done).toBe(false);
          expect(providers?.detail).toContain('2 model(s) configured, none whose provider passed');
          expect(overview.providerHealthFile).toBe('ok');
          expect(overview.health.map((row) => row.service)).toEqual(['kernel', 'postgres']);

          await writeFile(
            healthFile,
            JSON.stringify({
              version: 1,
              writtenAt: '2026-10-09T00:00:00.000Z',
              providers: { anthropic: { status: 'ok', testedAt: '2026-10-09T00:00:00.000Z' } },
            }),
          );
          const tested = await callAsAdmin<PlatformOverviewWire>('platform_overview');
          expect(tested.counts.modelsAvailable).toBe(2);
          expect(tested.checklist.find((item) => item.key === 'providers')?.done).toBe(true);
        } finally {
          await rm(healthFile, { force: true });
        }
      });

      // Audit acceptance-537: an unreadable models.json is a broken file, not "no provider yet";
      // the `{}` placeholder host-env-init.sh seeds is the empty case (P1-3).
      it('platform_overview tells an unreadable models.json from an empty one', async () => {
        const modelsFile = path.join(modelsJsonDir as string, 'models.json');
        const original = await readFile(modelsFile, 'utf8');
        try {
          await writeFile(modelsFile, '{ not json');
          const broken = await callAsAdmin<PlatformOverviewWire>('platform_overview');
          expect(broken.modelsCatalog).toBe('unreadable');
          expect(broken.counts.modelsConfigured).toBe(0);
          expect(broken.checklist.find((item) => item.key === 'providers')?.detail).toContain(
            'models.json unreadable',
          );
          // Legacy 909: a broken file is not a broken llm-proxy — no row says so.
          expect(broken.health.map((row) => row.service)).toEqual(['kernel', 'postgres']);

          await writeFile(modelsFile, '{}');
          const empty = await callAsAdmin<PlatformOverviewWire>('platform_overview');
          expect(empty.modelsCatalog).toBe('ok');
          expect(empty.counts.modelsConfigured).toBe(0);
          expect(empty.checklist.find((item) => item.key === 'providers')?.detail).toBe(
            'no model provider yet — add one in the console',
          );
        } finally {
          await writeFile(modelsFile, original);
        }
      });
    });

    // ---- create_workspace --------------------------------------------------------------------

    describe('create_workspace', () => {
      let ownerLogin: string;
      let owner: UserRow;

      beforeAll(async () => {
        ownerLogin = `ws-owner-${randomUUID().slice(0, 8)}`;
        owner = await createUser(pool, { login: ownerLogin, displayName: 'New Owner' });
      });

      it('bootstraps the workspace, its owner, its AgentPolicy and its entry WorkerDefinition', async () => {
        const name = `created-${randomUUID().slice(0, 8)}`;
        const created = await callAsAdmin<PlatformWorkspaceWire>('create_workspace', {
          name,
          ownerUserId: owner.id,
          entryModel: MODEL_A,
          allowedModels: [MODEL_A, MODEL_B],
        });

        // Phase 2's value is what the caller sees (dispatch.ts uses `afterCommit`'s result) — the
        // full `PlatformWorkspaceWire`, not the phase-1 `{workspaceId}` placeholder.
        expect(created.name).toBe(name);
        expect(created.status).toBe('active');
        expect(created.isDefault).toBe(false);
        expect(created.entryModel).toBe(MODEL_A);
        expect(created.allowedModels).toEqual([MODEL_A, MODEL_B]);
        expect(created.memberCount).toBe(1);
        expect(created.owners.map((entry) => entry.login)).toEqual([ownerLogin]);
        // Legacy 735: an attempt that made its workspace has no `workspace.create_failed` row.
        expect((await attemptRows(name)).map((row) => row.action)).toEqual([
          'create_workspace',
          'workspace.created',
        ]);

        const ownerPrincipal = created.owners[0];
        if (!ownerPrincipal) throw new Error('create_workspace returned no owner');
        expect(ownerPrincipal.userId).toBe(owner.id);
        const principalRow = await withAdminClient(pool, (client) =>
          client.query<{ kind: string; role: string; user_id: string | null }>(
            'select kind, role, user_id from principals where workspace_id = $1 and id = $2',
            [created.id, ownerPrincipal.principalId],
          ),
        );
        expect(principalRow.rows[0]).toMatchObject({
          kind: 'human',
          role: 'owner',
          user_id: owner.id,
        });

        // The AgentPolicy is what the runtime reads (resolve.ts), so it must carry both values —
        // `workspaces.entry_model` alone would leave the container on pi's default.
        const policy = await inWorkspace(created.id, ownerPrincipal.principalId, (client) =>
          readAgentPolicy(client, created.id),
        );
        expect(policy.defaultModel).toBe(MODEL_A);
        expect(policy.allowedModels).toEqual([MODEL_A, MODEL_B]);

        const entryDefinition = await inWorkspace(
          created.id,
          ownerPrincipal.principalId,
          (client) => getPublishedEntryDefinition(client, created.id),
        );
        expect(entryDefinition).not.toBeNull();
        expect(entryDefinition?.status).toBe('published');
        expect(entryDefinition?.kind).toBe('entry');
        expect((entryDefinition?.definition as { model?: string } | undefined)?.model).toBe(
          MODEL_A,
        );

        // The audit row is written in phase 1, against the id fixed before the bootstrap ran.
        const audit = await withAdminClient(pool, (client) =>
          client.query<{ workspace_id: string | null; actor_user_id: string; resource_id: string }>(
            `select workspace_id, actor_user_id, resource_id from audit_records
              where action = 'create_workspace' and resource_id = $1`,
            [created.id],
          ),
        );
        expect(audit.rows).toHaveLength(1);
        expect(audit.rows[0]?.workspace_id).toBeNull();
        expect(audit.rows[0]?.actor_user_id).toBe(admin.id);
        // The meta-ontology seed plus an entry WorkerDefinition publish is past Vitest's default.
      }, 120_000);

      // S7-E E5: `create_workspace` falls back to the platform's own default entry model
      // (`set_platform_default_model`) when its caller omits `entryModel` — an explicit value
      // still always wins. `platform_settings` is a global singleton, so each case resets
      // `defaultEntryModel` back to `null` in a `finally` rather than depending on test order.
      it('falls back to the platform default entry model when none is given', async () => {
        await withAdminClient(pool, (client) =>
          updatePlatformSettings(client, { defaultEntryModel: MODEL_B }, null),
        );
        try {
          const name = `default-model-fallback-${randomUUID().slice(0, 8)}`;
          const created = await callAsAdmin<PlatformWorkspaceWire>('create_workspace', {
            name,
            ownerUserId: owner.id,
          });
          expect(created.entryModel).toBe(MODEL_B);

          const ownerPrincipal = created.owners[0];
          if (!ownerPrincipal) throw new Error('create_workspace returned no owner');
          const policy = await inWorkspace(created.id, ownerPrincipal.principalId, (client) =>
            readAgentPolicy(client, created.id),
          );
          expect(policy.defaultModel).toBe(MODEL_B);
        } finally {
          await withAdminClient(pool, (client) =>
            updatePlatformSettings(client, { defaultEntryModel: null }, null),
          );
        }
      }, 60_000);

      it('an explicit entryModel still wins over the platform default', async () => {
        await withAdminClient(pool, (client) =>
          updatePlatformSettings(client, { defaultEntryModel: MODEL_B }, null),
        );
        try {
          const name = `default-model-override-${randomUUID().slice(0, 8)}`;
          const created = await callAsAdmin<PlatformWorkspaceWire>('create_workspace', {
            name,
            ownerUserId: owner.id,
            entryModel: MODEL_A,
          });
          expect(created.entryModel).toBe(MODEL_A);
        } finally {
          await withAdminClient(pool, (client) =>
            updatePlatformSettings(client, { defaultEntryModel: null }, null),
          );
        }
      }, 60_000);

      it('rejects a model that is not in the llm-proxy catalog', async () => {
        await expectPlatformError(
          () =>
            callAsAdmin('create_workspace', {
              name: `unknown-model-${randomUUID().slice(0, 8)}`,
              ownerUserId: owner.id,
              entryModel: MODEL_UNKNOWN,
            }),
          'unknown_model',
        );
      });

      it('M1: rejects an allowed list too large for every Handle the workspace mints to carry', async () => {
        await expectPlatformError(
          () =>
            callAsAdmin('create_workspace', {
              name: `oversized-list-${randomUUID().slice(0, 8)}`,
              ownerUserId: owner.id,
              entryModel: OVERSIZED_MODEL_LIST[0],
              allowedModels: [...OVERSIZED_MODEL_LIST],
            }),
          'allowed_models_too_large',
        );
      });

      it('rejects an allowed list that excludes the entry model', async () => {
        await expectPlatformError(
          () =>
            callAsAdmin('create_workspace', {
              name: `bad-list-${randomUUID().slice(0, 8)}`,
              ownerUserId: owner.id,
              entryModel: MODEL_A,
              allowedModels: [MODEL_B],
            }),
          'entry_model_not_allowed',
        );
      });

      it('rejects a disabled owner', async () => {
        const disabled = await createUser(pool, {
          login: `ws-disabled-owner-${randomUUID().slice(0, 8)}`,
          displayName: 'Disabled Owner',
        });
        await callAsAdmin<UserWire>('set_user_status', {
          userId: disabled.id,
          status: 'disabled',
        });

        await expectPlatformError(
          () =>
            callAsAdmin('create_workspace', {
              name: `disabled-owner-${randomUUID().slice(0, 8)}`,
              ownerUserId: disabled.id,
            }),
          'user_disabled',
        );
      });

      it('rejects an owner that does not exist', async () => {
        await expectPlatformError(
          () =>
            callAsAdmin('create_workspace', {
              name: `no-owner-${randomUUID().slice(0, 8)}`,
              ownerUserId: randomUUID(),
            }),
          'user_not_found',
        );
      });

      // Legacy 726: the owner membership is made under the user's authority lock, and the user read
      // again under it — a deletion (binding an API key to another account, `purge_user`) or a
      // disable that held the lock first is a refusal, not the owner insert's foreign-key 500.
      it('waits for the owner user’s lock: an owner deleted or disabled meanwhile is refused, and no workspace is made', async () => {
        for (const change of ['deleted', 'disabled'] as const) {
          const owner = await createUser(pool, {
            login: `ws-owner-meanwhile-${randomUUID().slice(0, 8)}`,
            displayName: 'Owner Meanwhile',
          });
          const name = `owner-meanwhile-${randomUUID().slice(0, 8)}`;
          let go!: () => void;
          const going = new Promise<void>((resolve) => {
            go = resolve;
          });
          let locked!: () => void;
          const holding = new Promise<void>((resolve) => {
            locked = resolve;
          });
          const writer = withAdminClient(pool, async (client) => {
            await client.query('select lock_authorities($1::uuid[], $2::uuid[], $3::uuid[])', [
              [],
              [owner.id],
              [],
            ]);
            locked();
            await going;
            await client.query(
              change === 'deleted'
                ? 'delete from users where id = $1'
                : `update users set status = 'disabled' where id = $1`,
              [owner.id],
            );
          });
          await holding;
          const outcome = callAsAdmin('create_workspace', { name, ownerUserId: owner.id }).then(
            () => undefined,
            (err: unknown) => err,
          );
          for (let attempt = 0; ; attempt += 1) {
            const { rows } = await pool.query<{ waiting: number }>(
              `select count(*)::int as waiting from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'
                  and position('lock_authorities' in query) > 0`,
            );
            if ((rows[0]?.waiting ?? 0) > 0) break;
            if (attempt > 200) throw new Error('create_workspace never waited on the owner’s lock');
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          go();
          await writer;
          await expectPlatformError(
            async () => {
              const err = await outcome;
              if (err !== undefined) throw err;
            },
            change === 'deleted' ? 'user_not_found' : 'user_disabled',
          );
          const made = await withAdminClient(pool, (client) =>
            client.query('select 1 from workspaces where name = $1', [name]),
          );
          expect(made.rowCount).toBe(0);
          // Legacy 735: phase 1's two rows name the id the workspace would have had; a third says
          // the attempt ended there, with the code the caller got.
          expect(await attemptRows(name)).toEqual([
            { action: 'create_workspace', details: null },
            {
              action: 'workspace.created',
              details: expect.objectContaining({ purpose: 'standard' }),
            },
            {
              action: 'workspace.create_failed',
              details: {
                code: change === 'deleted' ? 'user_not_found' : 'user_disabled',
                error: 'PlatformAdminError',
                sqlState: null,
              },
            },
            // Legacy 1089: and the call's own second row, as every call that fails after its commit.
            { action: 'create_workspace (after commit)', details: null },
          ]);
        }
      });

      // Legacy 735: any other bootstrap failure is recorded too, with no platform code (the caller
      // gets an internal error) and the error's kind, never its message.
      it('a bootstrap that fails for any other reason leaves a workspace.create_failed row with no code', async () => {
        const name = `bootstrap-fails-${randomUUID().slice(0, 8)}`;
        const saved = process.env.ONTOLOGY_DIR;
        // The bootstrap reads the meta-ontology and the entry template from here: an empty
        // directory fails it after phase 1 committed.
        const empty = await mkdtemp(path.join(tmpdir(), 'create-fails-'));
        process.env.ONTOLOGY_DIR = empty;
        let thrown: unknown;
        try {
          await callAsAdmin('create_workspace', { name, ownerUserId: owner.id });
        } catch (err) {
          thrown = err;
        } finally {
          if (saved === undefined) Reflect.deleteProperty(process.env, 'ONTOLOGY_DIR');
          else process.env.ONTOLOGY_DIR = saved;
          await rm(empty, { recursive: true, force: true });
        }
        expect(thrown).toBeInstanceOf(Error);
        expect(thrown).not.toBeInstanceOf(PlatformAdminError);
        const made = await withAdminClient(pool, (client) =>
          client.query('select 1 from workspaces where name = $1', [name]),
        );
        expect(made.rowCount).toBe(0);
        const rows = await attemptRows(name);
        expect(rows.map((row) => row.action)).toEqual([
          'create_workspace',
          'workspace.created',
          'workspace.create_failed',
          'create_workspace (after commit)',
        ]);
        expect(rows[2]?.details).toEqual({
          code: null,
          error: (thrown as Error).constructor.name,
          sqlState: null,
        });
      });

      // #1206 review (#501 P3-1): a database failure records the error's class and its SQLSTATE —
      // a pg error's own `name` is just `error`, and its message may carry data values.
      it('a bootstrap the database refuses records DatabaseError and the SQLSTATE, never the message', async () => {
        const name = `bootstrap-db-fails-${randomUUID().slice(0, 8)}`;
        const guard = `create_fails_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
        // A refusal for this one name only: the bootstrap's insert of the workspace row fails with
        // a check_violation after phase 1 committed.
        await withAdminClient(pool, async (client) => {
          await client.query(
            `create function ${guard}() returns trigger language plpgsql as $$
             begin
               raise exception 'refused for this test' using errcode = '23514';
             end;
             $$`,
          );
          await client.query(
            `create trigger ${guard} before insert on workspaces for each row
               when (new.name = '${name}') execute function ${guard}()`,
          );
        });
        let thrown: unknown;
        try {
          await callAsAdmin('create_workspace', { name, ownerUserId: owner.id });
        } catch (err) {
          thrown = err;
        } finally {
          await withAdminClient(pool, async (client) => {
            await client.query(`drop trigger if exists ${guard} on workspaces`);
            await client.query(`drop function if exists ${guard}()`);
          });
        }
        expect((thrown as { code?: unknown }).code).toBe('23514');
        const rows = await attemptRows(name);
        expect(rows.map((row) => row.action)).toEqual([
          'create_workspace',
          'workspace.created',
          'workspace.create_failed',
          'create_workspace (after commit)',
        ]);
        expect(rows[2]?.details).toEqual({
          code: null,
          error: 'DatabaseError',
          sqlState: '23514',
        });
      });

      // S11 AA3a (plan §3.1 "试验工作区", I-A6; migration core 0050): `purpose: 'admin_trial'`
      // makes a trial workspace — the only kind an admin agent acts in — for good, and never the
      // platform default.
      it('S11 AA3a: purpose admin_trial creates a trial workspace that stays one and is never the default', async () => {
        const name = `trial-${randomUUID().slice(0, 8)}`;
        const created = await callAsAdmin<PlatformWorkspaceWire>('create_workspace', {
          name,
          ownerUserId: owner.id,
          purpose: 'admin_trial',
        });
        expect(created.purpose).toBe('admin_trial');
        expect(created.isDefault).toBe(false);
        expect((await readWorkspace(created.id)).purpose).toBe('admin_trial');
        // A trial workspace is an ordinary workspace otherwise: it is bootstrapped like any other.
        const ownerPrincipal = created.owners[0];
        if (!ownerPrincipal) throw new Error('create_workspace returned no owner');
        const entryDefinition = await inWorkspace(
          created.id,
          ownerPrincipal.principalId,
          (client) => getPublishedEntryDefinition(client, created.id),
        );
        expect(entryDefinition?.status).toBe('published');

        const audit = await withAdminClient(pool, (client) =>
          client.query<{ payload: { details?: { purpose?: string } } }>(
            `select payload from audit_records
              where action = 'workspace.created' and resource_id = $1`,
            [created.id],
          ),
        );
        expect(audit.rows).toHaveLength(1);
        expect(audit.rows[0]?.payload.details?.purpose).toBe('admin_trial');

        // The database refuses turning it back into a production workspace, for every role.
        await expect(
          withAdminClient(pool, (client) =>
            client.query(`update workspaces set purpose = 'standard' where id = $1`, [created.id]),
          ),
        ).rejects.toThrow(/never becomes a trial workspace or stops being one/);
        // Renaming it (an update that leaves `purpose` alone) is unaffected.
        await callAsAdmin<PlatformWorkspaceWire>('update_workspace', {
          workspaceId: created.id,
          name: `${name}-renamed`,
        });
        expect((await readWorkspace(created.id)).purpose).toBe('admin_trial');

        // Every new user joins the default workspace — never the place an admin agent explores.
        await expectPlatformError(
          () => callAsAdmin('update_platform_settings', { defaultWorkspaceId: created.id }),
          'trial_workspace',
        );
        const settings = await callAsAdmin<{ defaultWorkspaceId: string | null }>(
          'get_platform_settings',
        );
        expect(settings.defaultWorkspaceId).not.toBe(created.id);
      }, 120_000);

      // Legacy 596: every membership read carries the workspace's purpose, so the console can mark
      // a trial workspace wherever it lists one (the switcher reads `/api/auth/me`, the users page
      // `list_users`, the memberships panel `list_user_memberships`).
      it('legacy 596: memberships of a trial workspace carry workspacePurpose admin_trial on every read', async () => {
        const created = await callAsAdmin<PlatformWorkspaceWire>('create_workspace', {
          name: `trial-membership-${randomUUID().slice(0, 8)}`,
          ownerUserId: owner.id,
          purpose: 'admin_trial',
        });
        const joiner = await createUser(pool, {
          login: `trial-joiner-${randomUUID().slice(0, 8)}`,
          displayName: 'Trial Joiner',
        });

        const added = await callAsAdmin<UserMembershipWire>('add_membership', {
          userId: joiner.id,
          workspaceId: created.id,
          role: 'member',
        });
        expect(added.workspacePurpose).toBe('admin_trial');
        const raised = await callAsAdmin<UserMembershipWire>('set_membership_role', {
          userId: joiner.id,
          workspaceId: created.id,
          role: 'operator',
        });
        expect(raised.workspacePurpose).toBe('admin_trial');

        const listed = await callAsAdmin<{ items: UserMembershipWire[] }>('list_user_memberships', {
          userId: owner.id,
        });
        expect(listed.items.find((m) => m.workspaceId === created.id)?.workspacePurpose).toBe(
          'admin_trial',
        );
        // Each of the owner's memberships carries its own workspace's purpose.
        for (const membership of listed.items) {
          expect(membership.workspacePurpose).toBe(
            (await readWorkspace(membership.workspaceId)).purpose,
          );
        }

        const users = await callAsAdmin<ListEnvelope<UserWire>>('list_users', {
          query: joiner.login,
        });
        const listedJoiner = users.items.find((u) => u.id === joiner.id);
        expect(listedJoiner?.memberships.map((m) => m.workspacePurpose)).toEqual(['admin_trial']);

        // What `/api/auth/me`, login and the session answer from (`toWireMembership`).
        const own = await listMemberships(pool, joiner.id);
        expect(own.map((m) => [m.workspaceId, m.workspacePurpose])).toEqual([
          [created.id, 'admin_trial'],
        ]);
      }, 120_000);

      it('S11 AA3a: a production workspace never becomes a trial workspace; standard ↔ ephemeral is left as it was', async () => {
        const workspaceId = await insertBareWorkspace('platform-workspaces-never-trial');
        await expect(
          withAdminClient(pool, (client) =>
            client.query(`update workspaces set purpose = 'admin_trial' where id = $1`, [
              workspaceId,
            ]),
          ),
        ).rejects.toThrow(/never becomes a trial workspace or stops being one/);
        expect((await readWorkspace(workspaceId)).purpose).toBe('standard');

        await withAdminClient(pool, (client) =>
          client.query(`update workspaces set purpose = 'ephemeral' where id = $1`, [workspaceId]),
        );
        expect((await readWorkspace(workspaceId)).purpose).toBe('ephemeral');
      });

      it('S11 AA3a: ephemeral stays the CLI’s — create_workspace admits only standard and admin_trial', async () => {
        await expect(
          callAsAdmin('create_workspace', {
            name: `ephemeral-${randomUUID().slice(0, 8)}`,
            ownerUserId: owner.id,
            purpose: 'ephemeral',
          }),
        ).rejects.toMatchObject({ name: 'InvalidCapabilityParamsError' });
      });
    });

    // ---- update_workspace --------------------------------------------------------------------

    describe('update_workspace', () => {
      let workspaceId: string;
      let memberPrincipalId: string;

      beforeAll(async () => {
        workspaceId = await insertBareWorkspace('platform-workspaces-update');
        memberPrincipalId = await insertHumanPrincipal(workspaceId, 'member', 'update member');
      });

      it('renames a workspace', async () => {
        const renamed = await callAsAdmin<PlatformWorkspaceWire>('update_workspace', {
          workspaceId,
          name: 'renamed-by-the-administrator',
        });
        expect(renamed.name).toBe('renamed-by-the-administrator');
        expect((await readWorkspace(workspaceId)).name).toBe('renamed-by-the-administrator');
      });

      it('sets the entry model on workspaces, on the AgentPolicy, and in what a member resolves', async () => {
        // A member who never picked a model resolves to nothing before an entry model exists.
        expect(await effectiveModelOf(workspaceId, memberPrincipalId)).toBe('');

        const updated = await callAsAdmin<PlatformWorkspaceWire>('update_workspace', {
          workspaceId,
          entryModel: MODEL_A,
        });
        expect(updated.entryModel).toBe(MODEL_A);

        const row = await withAdminClient(pool, (client) =>
          client.query<{ entry_model: string | null }>(
            'select entry_model from workspaces where id = $1',
            [workspaceId],
          ),
        );
        expect(row.rows[0]?.entry_model).toBe(MODEL_A);

        const policy = await inWorkspace(workspaceId, memberPrincipalId, (client) =>
          readAgentPolicy(client, workspaceId),
        );
        expect(policy.defaultModel).toBe(MODEL_A);

        // The point of mirroring into the AgentPolicy: the member's container now gets MODEL_A.
        expect(await effectiveModelOf(workspaceId, memberPrincipalId)).toBe(MODEL_A);
      });

      it('refuses an entry model outside a non-empty allowed list', async () => {
        await callAsAdmin<PlatformWorkspaceWire>('set_allowed_models', {
          workspaceId,
          allowedModels: [MODEL_A],
        });

        await expectPlatformError(
          () => callAsAdmin('update_workspace', { workspaceId, entryModel: MODEL_B }),
          'entry_model_not_allowed',
        );
        // The refused write left both stores untouched.
        expect((await readWorkspace(workspaceId)).entryModel).toBe(MODEL_A);
      });

      it('404s on a workspace that does not exist', async () => {
        await expectPlatformError(
          () => callAsAdmin('update_workspace', { workspaceId: randomUUID(), name: 'nope' }),
          'workspace_not_found',
        );
      });
    });

    // ---- set_allowed_models ------------------------------------------------------------------

    describe('set_allowed_models', () => {
      let workspaceId: string;
      let memberPrincipalId: string;

      function setOwnProfileModel(model: string | null): Promise<unknown> {
        return callAs(
          humanCaller(workspaceId, memberPrincipalId, 'member'),
          'set_agent_profile',
          model === null ? { model: null } : { model },
        );
      }

      beforeAll(async () => {
        workspaceId = await insertBareWorkspace('platform-workspaces-allowed-models');
        memberPrincipalId = await insertHumanPrincipal(workspaceId, 'member', 'models member');
      });

      it('refuses to restrict a workspace that has no entry model yet', async () => {
        // Without an entry model the cap would resolve every member to `''` — i.e. straight back
        // to pi's own default, a model the administrator just said the workspace may not use.
        await expectPlatformError(
          () => callAsAdmin('set_allowed_models', { workspaceId, allowedModels: [MODEL_A] }),
          'entry_model_not_allowed',
        );
      });

      it('narrows the list and pulls a member already on an excluded model back to the entry model', async () => {
        await callAsAdmin<PlatformWorkspaceWire>('update_workspace', {
          workspaceId,
          entryModel: MODEL_A,
        });
        // While the list is unrestricted the member may pick the other catalog model.
        await setOwnProfileModel(MODEL_B);
        expect(await effectiveModelOf(workspaceId, memberPrincipalId)).toBe(MODEL_B);

        const narrowed = await callAsAdmin<PlatformWorkspaceWire>('set_allowed_models', {
          workspaceId,
          allowedModels: [MODEL_A],
        });
        expect(narrowed.allowedModels).toEqual([MODEL_A]);
        expect(narrowed.entryModel).toBe(MODEL_A);

        // The profile row still says MODEL_B; the *cap* is what the runtime resolves through.
        expect(await effectiveModelOf(workspaceId, memberPrincipalId)).toBe(MODEL_A);
      });

      it('makes set_agent_profile reject a model outside the list', async () => {
        const thrown = await setOwnProfileModel(MODEL_B).then(
          () => {
            throw new Error('expected set_agent_profile to reject a model outside allowedModels');
          },
          (err: unknown) => err,
        );
        expect(thrown).toBeInstanceOf(AgentProfileValidationError);
        expect((thrown as Error).message).toMatch(/allowedModels/);
      });

      it('an empty list is unrestricted again', async () => {
        const cleared = await callAsAdmin<PlatformWorkspaceWire>('set_allowed_models', {
          workspaceId,
          allowedModels: [],
        });
        expect(cleared.allowedModels).toEqual([]);

        await setOwnProfileModel(MODEL_B);
        expect(await effectiveModelOf(workspaceId, memberPrincipalId)).toBe(MODEL_B);
      });

      it('rejects a model that is not in the llm-proxy catalog', async () => {
        await expectPlatformError(
          () => callAsAdmin('set_allowed_models', { workspaceId, allowedModels: [MODEL_UNKNOWN] }),
          'unknown_model',
        );
      });

      it('M1: rejects a list too large for every Handle the workspace mints to carry, and writes nothing', async () => {
        const before = await readWorkspace(workspaceId);
        await expectPlatformError(
          () =>
            callAsAdmin('set_allowed_models', {
              workspaceId,
              allowedModels: [...OVERSIZED_MODEL_LIST],
            }),
          'allowed_models_too_large',
        );
        const after = await readWorkspace(workspaceId);
        expect(after.allowedModels).toEqual(before.allowedModels);
      });
    });

    // ---- set_workspace_status ----------------------------------------------------------------

    describe('set_workspace_status', () => {
      let workspaceId: string;
      let ownerApiKey: string;
      let ownerPrincipalId: string;
      let memberLogin: string;
      let member: UserRow;
      let sessionId: string;

      beforeAll(async () => {
        const ownerUser = await createUser(pool, {
          login: `ws-status-owner-${randomUUID().slice(0, 8)}`,
          displayName: 'Status Owner',
        });
        // The one case that needs a real owner API key, so it pays for the full bootstrap.
        const created = await createWorkspaceWithOwner(pool, {
          name: `status-${randomUUID().slice(0, 8)}`,
          owner: { userId: ownerUser.id, displayName: 'Status Owner', issueApiKey: true },
          ontologyDir: ONTOLOGY_DIR,
        });
        workspaceId = created.workspaceId;
        ownerPrincipalId = created.ownerPrincipalId;
        if (!created.apiKey) throw new Error('issueApiKey: true did not return an API key');
        ownerApiKey = created.apiKey;

        memberLogin = `ws-status-member-${randomUUID().slice(0, 8)}`;
        member = await createUser(pool, {
          login: memberLogin,
          displayName: 'Status Member',
          password: PASSWORD,
        });
        await callAsAdmin<UserMembershipWire>('add_membership', {
          userId: member.id,
          workspaceId,
          role: 'member',
        });

        // An active session of the kind disabling must revoke (design §5: "entry, Worker, MCP,
        // service" — the column set is the same for all of them).
        sessionId = await inWorkspace(workspaceId, ownerPrincipalId, async (client) => {
          const result = await client.query<{ id: string }>(
            `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
             values ($1, $2, 'entry', $2, 'active') returning id`,
            [workspaceId, ownerPrincipalId],
          );
          const id = result.rows[0]?.id;
          if (!id) throw new Error('failed to insert the fixture session');
          return id;
        });
      }, 120_000);

      function callWithOwnerApiKey(app: ReturnType<typeof createServer>) {
        return app.inject({
          method: 'POST',
          url: '/api/cap/get_workspace',
          headers: { ...CSRF_HEADERS, authorization: `Bearer ${ownerApiKey}` },
          payload: {},
        });
      }

      it('refuses to disable the platform default workspace', async () => {
        await expectPlatformError(
          () =>
            callAsAdmin('set_workspace_status', {
              workspaceId: seededWorkspaceId,
              status: 'disabled',
            }),
          'default_workspace',
        );
        expect((await readWorkspace(seededWorkspaceId)).status).toBe('active');
      });

      it('disabling closes every channel into the workspace and re-enabling reopens them', async () => {
        const app = appWithKeys();

        // Before: the owner's API key works and the member's login sees the membership.
        expect((await callWithOwnerApiKey(app)).statusCode).toBe(200);
        const cookie = await loginAs(app, memberLogin, PASSWORD);
        const meBefore = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          headers: { cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
        });
        expect(meBefore.statusCode).toBe(200);
        expect(
          (meBefore.json().result.memberships as { workspaceId: string }[]).map(
            (m) => m.workspaceId,
          ),
        ).toContain(workspaceId);

        // The `afterCommit` container stop is best-effort and a no-op with no task runtime
        // configured (`getConfiguredTaskRuntime` throws and `stopResidentContainers` returns) — the
        // capability must still resolve.
        const disabled = await callAsAdmin<PlatformWorkspaceWire>('set_workspace_status', {
          workspaceId,
          status: 'disabled',
        });
        expect(disabled.status).toBe('disabled');

        const sessions = await withAdminClient(pool, (client) =>
          client.query<{ status: string }>('select status from sessions where id = $1', [
            sessionId,
          ]),
        );
        expect(sessions.rows[0]?.status).toBe('revoked');

        // auth.ts's `lookupPrincipalByApiKeyHash` now joins `workspaces.status`.
        expect((await callWithOwnerApiKey(app)).statusCode).toBe(401);

        // dispatch.ts refuses every workspace-scoped call per call, so a caller resolved *before*
        // the disable (an already-authenticated WebSocket) cannot keep dispatching either.
        await expect(
          dispatchCapability(
            { pool },
            humanCaller(workspaceId, ownerPrincipalId, 'owner'),
            'get_workspace',
            {},
          ),
        ).rejects.toThrow(ForbiddenError);

        const meAfter = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          headers: { cookie: `${CONSOLE_SESSION_COOKIE}=${cookie}` },
        });
        expect(meAfter.statusCode).toBe(200);
        expect(
          (meAfter.json().result.memberships as { workspaceId: string }[]).map(
            (m) => m.workspaceId,
          ),
        ).not.toContain(workspaceId);

        // The administrator's own directory still shows the membership, marked disabled.
        const users = await callAsAdmin<ListEnvelope<UserWire>>('list_users', {
          query: memberLogin,
        });
        const listedMember = users.items.find((user) => user.id === member.id);
        expect(
          listedMember?.memberships.find((m) => m.workspaceId === workspaceId)?.workspaceStatus,
        ).toBe('disabled');

        const reEnabled = await callAsAdmin<PlatformWorkspaceWire>('set_workspace_status', {
          workspaceId,
          status: 'active',
        });
        expect(reEnabled.status).toBe('active');
        expect((await callWithOwnerApiKey(app)).statusCode).toBe(200);
        // Two password verifies (scrypt) plus the HTTP round-trips above.
      }, 60_000);

      it('legacy 707: disabling revokes every valid Handle in the workspace — a Worker’s too — though the kernel runs it on the platform plane', async () => {
        // llm-proxy honours only the revocation table, so a Handle the disable left valid kept
        // reaching the model until its ttl. governance 0042's trigger revokes a session's Handles
        // when the session is marked revoked; it is `security definer`, because this caller's
        // `app.workspace_id` is the platform's and row level security would hide every row.
        const issued = await inWorkspace(workspaceId, ownerPrincipalId, async (client) => {
          const handles: string[] = [];
          for (const kind of ['entry', 'worker_run', 'mcp_session'] as const) {
            const session = await client.query<{ id: string }>(
              `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
               values ($1, $2, $3, $2, 'active') returning id`,
              [workspaceId, ownerPrincipalId, kind],
            );
            const id = session.rows[0]?.id;
            if (!id) throw new Error('failed to insert the fixture session');
            const handle = await issueHandle(client, {
              sessionId: id,
              scope: { capabilities: ['search'], resources: {} },
              ttlSeconds: 3600,
              privateKey,
              basis: { kind: 'role', role: 'owner', credential: null },
            });
            handles.push(handle.jti);
          }
          return handles;
        });
        const validHandles = () =>
          withAdminClient(pool, async (client) => {
            const result = await client.query<{ jti: string }>(
              `select jti from capability_handles
                where jti = any($1::uuid[]) and revoked_at is null and expires_at > now()`,
              [issued],
            );
            return result.rows.map((row) => row.jti);
          });
        expect(await validHandles()).toHaveLength(3);

        await callAsAdmin('set_workspace_status', { workspaceId, status: 'disabled' });
        expect(await validHandles()).toEqual([]);

        // Re-enabling restores the channels, never a revoked Handle: each is issued again.
        await callAsAdmin('set_workspace_status', { workspaceId, status: 'active' });
        expect(await validHandles()).toEqual([]);
      }, 30_000);
    });
  },
);
