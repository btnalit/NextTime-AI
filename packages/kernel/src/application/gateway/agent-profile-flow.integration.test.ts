import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type AgentProfileWire,
  HANDLE_MODELS_CLAIM_MAX_BYTES,
  type Role,
  modelsClaimBytes,
} from '@nexttime/shared';
import { generateKeyPair } from 'jose';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { newConnectionSecretSalt } from '../../adapters/gatekeeper-client/connection-secret.js';
import {
  type GateTarget,
  type GatekeeperClient,
  GatekeeperClientError,
} from '../../adapters/gatekeeper-client/index.js';
import { entryScope, grantCapability, issueHandle } from '../../governance/capability/index.js';
import { HANDLE_SIGNING_ALG } from '../../governance/capability/keys.js';
import { registerGatekeeper } from '../../governance/gatekeepers/index.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import { proposeSkill, publishSkill } from '../worker/index.js';
import { AgentProfileValidationError } from './agent-profile-handlers.js';
import { hashApiKey } from './auth.js';
import { ForbiddenError } from './authorize.js';
import { dispatchCapability } from './dispatch.js';
import { setGatekeeperReadHandlerDeps } from './gatekeeper-read-handlers.js';
import { authenticateHandle } from './handle-auth.js';
import { PrincipalNotFoundError } from './members-handlers.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * application/gateway/agent-profile-flow.integration.test: DB-gated (real Postgres; auto-skip
 * without DATABASE_URL, same `describe.runIf` pattern `members-flow.integration.test.ts`/
 * `connection-flow.integration.test.ts` already use) end-to-end coverage for the S3.13
 * capabilities (docs/development-tasks.md "每用户智能体配置"): `get_agent_profile`/
 * `set_agent_profile`/`get_agent_policy`/`set_agent_policy` — defaults, the write-side validation
 * matrix, authorization (self vs. another principal, `memberCanEditProfile`), effective
 * resolution (policy defaults/caps applied), and revoke-on-change (the target's entry Handle is
 * revoked in the same transaction as the write).
 */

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

interface WireAgentProfile {
  readonly principalId: string;
  readonly model: string | null;
  /** Exclusion lists (governance 0012, console redesign D1): `[]` excludes nothing. */
  readonly excludedSkills: readonly string[];
  readonly excludedGatekeepers: readonly string[];
  readonly excludedWorkerDefinitions: readonly string[];
  readonly promptAddendum: string | null;
  readonly autoApproveLow: boolean | null;
  readonly updatedAt: string | null;
  readonly updatedBy: string | null;
  /** Always concrete (never `null`) — every currently available resource minus the exclusions
   *  above (`governance/agent-profile/resolve.ts`'s own doc comment). */
  readonly effective: {
    readonly model: string;
    readonly enabledSkills: readonly string[];
    readonly enabledGatekeepers: readonly string[];
    readonly enabledWorkerDefinitions: readonly string[];
    readonly promptAddendum: string;
    readonly autoApproveLow: boolean;
  };
}

interface WireAgentPolicy {
  readonly workspaceId: string;
  readonly allowedModels: readonly string[];
  readonly defaultModel: string | null;
  readonly memberCanEditProfile: boolean;
  readonly maxPromptAddendumChars: number;
  readonly allowedSkills: readonly string[];
  readonly allowedGatekeepers: readonly string[];
  readonly allowMemberAutoApproveLow: boolean;
  readonly updatedAt: string | null;
  readonly updatedBy: string | null;
}

describe.runIf(DATABASE_URL !== undefined)(
  'S3.13 AgentProfile/AgentPolicy capabilities (integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let ownerId: string;
    let modelsJsonDir: string | undefined;
    const originalModelsJsonFile = process.env.MODELS_JSON_FILE;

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
      role: string,
      displayName: string,
      kind: 'human' | 'agent' | 'service' = 'human',
      apiKey?: string,
    ): Promise<string> {
      const id = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId: ws, principalId: id },
        async (client) => {
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name, api_key_hash)
             values ($1, $2, $3, $4, $5, $6)`,
            [ws, id, kind, role, displayName, apiKey ? hashApiKey(apiKey) : null],
          );
        },
        { skipRoleSwitch: true },
      );
      return id;
    }

    /** Publishes one Skill (workspace-wide) — for `excludedSkills` / effective fixtures. */
    async function publishTestSkill(
      ws: string,
      byPrincipalId: string,
      name: string,
    ): Promise<string> {
      return withWorkspace(
        pool,
        { workspaceId: ws, principalId: byPrincipalId },
        async (client) => {
          const proposed = await proposeSkill(client, ws, byPrincipalId, {
            origin: 'human',
            name,
            description: `${name} description`,
            markdown: `# ${name}\n\nbody`,
          });
          const published = await publishSkill(client, ws, byPrincipalId, proposed.id);
          return published.id;
        },
      );
    }

    /** Registers one Gatekeeper — for `excludedGatekeepers` / effective fixtures. */
    async function registerTestGatekeeper(
      ws: string,
      byPrincipalId: string,
      name: string,
      connectionSecretSalt?: string,
    ): Promise<string> {
      return withWorkspace(
        pool,
        { workspaceId: ws, principalId: byPrincipalId },
        async (client) => {
          const activity = await startActivity(client, ws, {
            kind: 'test.register_gatekeeper',
            principalId: byPrincipalId,
          });
          const { gatekeeperId } = await registerGatekeeper(client, ws, {
            name,
            transportKind: 'http',
            target: `agent-profile-test-${name}`,
            endpoint: `https://gate.agent-profile-test.invalid/${name}`,
            activityId: activity.id,
            registeredBy: { id: byPrincipalId, kind: 'human' },
            ...(connectionSecretSalt !== undefined ? { connectionSecretSalt } : {}),
          });
          return gatekeeperId;
        },
      );
    }

    /** Grants `principalId` a `'gatekeeper'`-resource-type Grant for `gatekeeperId`. */
    async function grantGatekeeper(
      ws: string,
      grantedBy: string,
      principalId: string,
      gatekeeperId: string,
    ): Promise<void> {
      await withWorkspace(pool, { workspaceId: ws, principalId: grantedBy }, (client) =>
        grantCapability(client, ws, {
          principalId,
          resourceType: 'gatekeeper',
          resourceId: gatekeeperId,
          grantedBy,
        }),
      );
    }

    /** Sets up an `entry` session + a real, verifiable Handle for `principalId` — same shape
     *  `members-flow.integration.test.ts`'s own `issueEntryHandle` uses for `disable_principal`'s
     *  Handle-revocation assertion; `set_agent_profile`'s own revoke-on-change needs the identical
     *  observation. */
    async function issueEntryHandle(
      ws: string,
      principalId: string,
      role: Role,
      keyPair: Awaited<ReturnType<typeof generateKeyPair>>,
    ): Promise<{ token: string; jti: string }> {
      return withWorkspace(
        pool,
        { workspaceId: ws, principalId },
        async (client) => {
          const sessionResult = await client.query<{ id: string }>(
            `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
             values ($1, $2, 'entry', $2, 'active') returning id`,
            [ws, principalId],
          );
          const sessionId = sessionResult.rows[0]?.id;
          if (!sessionId) throw new Error('issueEntryHandle: failed to insert entry session');
          const issued = await issueHandle(client, {
            sessionId,
            scope: entryScope(),
            ttlSeconds: 3600,
            privateKey: keyPair.privateKey,
            basis: { kind: 'role', role, credential: null },
          });
          return { token: issued.token, jti: issued.jti };
        },
        { skipRoleSwitch: true },
      );
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      workspaceId = await adminInsertWorkspace('agent-profile-flow-test-workspace');
      ownerId = await adminInsertPrincipal(workspaceId, 'owner', 'owner');

      // list_models / set_agent_profile's model validation both read models.json — seed a fixture
      // for the whole describe block (same convention members-flow.integration.test.ts's own
      // list_models describe block uses, just hoisted to beforeAll since every model-validation
      // test in this file needs the identical fixture).
      modelsJsonDir = await mkdtemp(join(tmpdir(), 'agent-profile-models-json-'));
      const file = join(modelsJsonDir, 'models.json');
      await writeFile(
        file,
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
      process.env.MODELS_JSON_FILE = file;
    });

    afterAll(async () => {
      if (modelsJsonDir) await rm(modelsJsonDir, { recursive: true, force: true });
      if (originalModelsJsonFile === undefined) {
        // biome-ignore lint/performance/noDelete: process.env coerces `= undefined` to the string "undefined" instead of unsetting the var; delete is the only way to make it actually absent.
        delete process.env.MODELS_JSON_FILE;
      } else {
        process.env.MODELS_JSON_FILE = originalModelsJsonFile;
      }
      await pool.end();
    });

    describe('get_agent_profile', () => {
      it('defaults: no row for a fresh principal in a fresh workspace — scalars null, no exclusions, effective resolves to concrete "nothing configured" values', async () => {
        // Isolated workspace (not the shared top-level one) so "nothing currently available" is
        // actually true — the shared workspace accumulates published Skills/Gatekeepers from
        // other tests in this file.
        const freshWs = await adminInsertWorkspace('agent-profile-flow-defaults-workspace');
        const memberId = await adminInsertPrincipal(freshWs, 'member', 'Alice');
        const member = humanCaller(freshWs, memberId, 'member');

        const profile = (await dispatchCapability(
          { pool },
          member,
          'get_agent_profile',
          {},
        )) as WireAgentProfile;

        expect(profile.principalId).toBe(memberId);
        expect(profile.model).toBeNull();
        expect(profile.excludedSkills).toEqual([]);
        expect(profile.excludedGatekeepers).toEqual([]);
        expect(profile.excludedWorkerDefinitions).toEqual([]);
        expect(profile.promptAddendum).toBeNull();
        expect(profile.autoApproveLow).toBeNull();
        expect(profile.updatedAt).toBeNull();
        expect(profile.updatedBy).toBeNull();
        // Always concrete — never null — see WireAgentProfile's own doc comment.
        expect(profile.effective).toEqual({
          model: '',
          enabledSkills: [],
          enabledGatekeepers: [],
          enabledWorkerDefinitions: [],
          promptAddendum: '',
          autoApproveLow: true, // R-21 / D-16: the compiled-in AgentPolicy default is true
        });
      });

      it('effective.enabledSkills/enabledGatekeepers resolve to "everything currently available" when the profile sets none — not to an empty list', async () => {
        const availWs = await adminInsertWorkspace('agent-profile-flow-available-workspace');
        const availOwnerId = await adminInsertPrincipal(availWs, 'owner', 'AvailOwner');
        const memberId = await adminInsertPrincipal(availWs, 'member', 'AvailMember');
        const member = humanCaller(availWs, memberId, 'member');

        const skillId = await publishTestSkill(
          availWs,
          availOwnerId,
          `avail-skill-${randomUUID()}`,
        );
        const gatekeeperId = await registerTestGatekeeper(
          availWs,
          availOwnerId,
          `avail-gate-${randomUUID()}`,
        );
        await grantGatekeeper(availWs, availOwnerId, memberId, gatekeeperId);

        const profile = (await dispatchCapability(
          { pool },
          member,
          'get_agent_profile',
          {},
        )) as WireAgentProfile;

        // Nothing excluded (never touched) — `effective` is everything on offer.
        expect(profile.excludedSkills).toEqual([]);
        expect(profile.excludedGatekeepers).toEqual([]);
        expect(profile.effective.enabledSkills).toEqual([skillId]);
        expect(profile.effective.enabledGatekeepers).toEqual([gatekeeperId]);
      });

      it('a member may read their own profile with no principalId given', async () => {
        const memberId = await adminInsertPrincipal(workspaceId, 'member', 'Bob');
        const member = humanCaller(workspaceId, memberId, 'member');

        const profile = (await dispatchCapability(
          { pool },
          member,
          'get_agent_profile',
          {},
        )) as WireAgentProfile;
        expect(profile.principalId).toBe(memberId);
      });

      it('a member may not read another principal’s profile (403)', async () => {
        const memberId = await adminInsertPrincipal(workspaceId, 'member', 'Carol');
        const otherId = await adminInsertPrincipal(workspaceId, 'member', 'Dan');
        const member = humanCaller(workspaceId, memberId, 'member');

        await expect(
          dispatchCapability({ pool }, member, 'get_agent_profile', { principalId: otherId }),
        ).rejects.toThrow(ForbiddenError);
      });

      it('an owner may read any principal’s profile', async () => {
        const memberId = await adminInsertPrincipal(workspaceId, 'member', 'Eve');
        const owner = humanCaller(workspaceId, ownerId, 'owner');

        const profile = (await dispatchCapability({ pool }, owner, 'get_agent_profile', {
          principalId: memberId,
        })) as WireAgentProfile;
        expect(profile.principalId).toBe(memberId);
      });

      it('a nonexistent principalId → PrincipalNotFoundError (404 family)', async () => {
        const owner = humanCaller(workspaceId, ownerId, 'owner');
        await expect(
          dispatchCapability({ pool }, owner, 'get_agent_profile', { principalId: randomUUID() }),
        ).rejects.toThrow(PrincipalNotFoundError);
      });
    });

    // Legacy 200 (kernel half): every gate My Agent offers says how it stands, when the read asks
    // (`includeGateHealth`). A gate the workspace connected itself is probed live (as
    // `get_gatekeeper` probes it), after the read's transaction; the catalog-gate half (stored
    // instance health, no probe) is in platform-gates.integration.test.ts.
    describe('get_agent_profile — gate health (legacy 200)', () => {
      type Answer = 'ok' | 'degraded' | 'unauthorized' | 'refused';
      let probed: string[] = [];
      let credentials = new Map<string, GateTarget['credential']>();
      let checkedOutDuringProbes: number[] = [];
      let inFlight = 0;
      let mostInFlight = 0;

      /** A gate client that answers each endpoint as `answers` says — and, like the real client,
       *  refuses a gate with no connection secret before any request (`connection_secret_missing`,
       *  401). Records the credential each probe went out with, and how many pooled connections
       *  were checked out meanwhile. */
      function fakeHealthClient(answers: ReadonlyMap<string, Answer>): GatekeeperClient {
        return {
          health: async (target: GateTarget) => {
            probed.push(target.endpoint);
            credentials.set(target.endpoint, target.credential);
            checkedOutDuringProbes.push(pool.totalCount - pool.idleCount);
            inFlight += 1;
            mostInFlight = Math.max(mostInFlight, inFlight);
            try {
              await new Promise((resolve) => setTimeout(resolve, 20));
              const answer =
                target.credential.kind === 'none' ? 'unauthorized' : answers.get(target.endpoint);
              if (answer === 'ok') return { status: 'ok' };
              if (answer === 'degraded') return { status: 'degraded' };
              if (answer === 'unauthorized') {
                throw new GatekeeperClientError('gate refused the kernel', {
                  code: 'unauthorized',
                  status: 401,
                });
              }
              throw new Error('connection refused');
            } finally {
              inFlight -= 1;
            }
          },
        } as unknown as GatekeeperClient;
      }

      afterEach(() => {
        setGatekeeperReadHandlerDeps({});
        probed = [];
        credentials = new Map();
        checkedOutDuringProbes = [];
        inFlight = 0;
        mostInFlight = 0;
      });

      /** Four self-connected gates, each with its own connection-secret salt (`create_connection`),
       *  plus one connected before connection secrets existed (no salt), all granted to a member. */
      async function selfConnectedGates() {
        const ws = await adminInsertWorkspace('agent-profile-flow-gate-health-workspace');
        const owner = await adminInsertPrincipal(ws, 'owner', 'HealthOwner');
        const memberId = await adminInsertPrincipal(ws, 'member', 'HealthMember');
        const gate = async (role: Answer | 'legacy') => {
          const name = `health-${role}-${randomUUID()}`;
          const salt = role === 'legacy' ? undefined : newConnectionSecretSalt();
          const gatekeeperId = await registerTestGatekeeper(ws, owner, name, salt);
          await grantGatekeeper(ws, owner, memberId, gatekeeperId);
          return {
            gatekeeperId,
            salt,
            endpoint: `https://gate.agent-profile-test.invalid/${name}`,
          };
        };
        const gates = {
          up: await gate('ok'),
          degraded: await gate('degraded'),
          locked: await gate('unauthorized'),
          down: await gate('refused'),
          legacy: await gate('legacy'),
        };
        setGatekeeperReadHandlerDeps({
          gatekeeperClient: fakeHealthClient(
            new Map<string, Answer>([
              [gates.up.endpoint, 'ok'],
              [gates.degraded.endpoint, 'degraded'],
              [gates.locked.endpoint, 'unauthorized'],
              [gates.down.endpoint, 'refused'],
              [gates.legacy.endpoint, 'ok'],
            ]),
          ),
        });
        return { ws, memberId, gates };
      }

      it('includeGateHealth: a self-connected gate carries its live /gate/health — ok, unreachable (degraded or no answer) or unauthorized — every gate probed once, all at once, after the transaction', async () => {
        const { ws, memberId, gates } = await selfConnectedGates();

        const profile = (await dispatchCapability(
          { pool },
          humanCaller(ws, memberId, 'member'),
          'get_agent_profile',
          { includeGateHealth: true },
        )) as AgentProfileWire;

        expect(
          new Map(profile.availableGatekeepers.map((g) => [g.gatekeeperId, g.health])),
        ).toEqual(
          new Map([
            [gates.up.gatekeeperId, 'ok'],
            [gates.degraded.gatekeeperId, 'unreachable'],
            [gates.locked.gatekeeperId, 'unauthorized'],
            [gates.down.gatekeeperId, 'unreachable'],
            [gates.legacy.gatekeeperId, 'unauthorized'],
          ]),
        );
        const all = [gates.up, gates.degraded, gates.locked, gates.down, gates.legacy];
        expect([...probed].sort()).toEqual(all.map((g) => g.endpoint).sort());
        expect(mostInFlight).toBe(5);
        // Review of #1389: no probe holds a pooled connection (and so the read's transaction).
        expect(checkedOutDuringProbes).toEqual([0, 0, 0, 0, 0]);
      });

      it('includeGateHealth: each self-connected gate is probed with its own connection secret — never the platform gate token', async () => {
        const { ws, memberId, gates } = await selfConnectedGates();

        await dispatchCapability(
          { pool },
          humanCaller(ws, memberId, 'member'),
          'get_agent_profile',
          { includeGateHealth: true },
        );

        // Review of #1389 (D-01 / R-01): the platform gate token goes to catalog gates only.
        for (const gate of [gates.up, gates.degraded, gates.locked, gates.down]) {
          expect(credentials.get(gate.endpoint)).toEqual({
            kind: 'connection',
            workspaceId: ws,
            salt: gate.salt,
          });
        }
        expect(credentials.get(gates.legacy.endpoint)).toEqual({ kind: 'none' });
        expect([...credentials.values()].map((c) => c.kind)).not.toContain('platform');
      });

      it('without includeGateHealth (the chat header’s model switcher) no gate is probed and no row carries health', async () => {
        const { ws, memberId } = await selfConnectedGates();

        const profile = (await dispatchCapability(
          { pool },
          humanCaller(ws, memberId, 'member'),
          'get_agent_profile',
          {},
        )) as AgentProfileWire;

        expect(profile.availableGatekeepers).toHaveLength(5);
        for (const row of profile.availableGatekeepers) expect(row).not.toHaveProperty('health');
        expect(probed).toEqual([]);
      });

      it('set_agent_profile probes nothing and its rows carry no health; the next get_agent_profile with includeGateHealth does', async () => {
        const { ws, memberId, gates } = await selfConnectedGates();
        const member = humanCaller(ws, memberId, 'member');

        const written = (await dispatchCapability({ pool }, member, 'set_agent_profile', {
          excludedGatekeepers: [gates.down.gatekeeperId],
        })) as AgentProfileWire;
        expect(written.availableGatekeepers).toHaveLength(5);
        for (const row of written.availableGatekeepers) expect(row).not.toHaveProperty('health');
        expect(probed).toEqual([]);

        const read = (await dispatchCapability({ pool }, member, 'get_agent_profile', {
          includeGateHealth: true,
        })) as AgentProfileWire;
        expect(
          read.availableGatekeepers.find((g) => g.gatekeeperId === gates.down.gatekeeperId),
        ).toEqual({
          gatekeeperId: gates.down.gatekeeperId,
          granted: true,
          inUse: false,
          health: 'unreachable',
        });
        expect(probed).toHaveLength(5);
      });
    });

    describe('set_agent_profile — write + get roundtrip', () => {
      it('a member may set their own promptAddendum; get reflects it and effective passes it through', async () => {
        const memberId = await adminInsertPrincipal(workspaceId, 'member', 'Frank');
        const member = humanCaller(workspaceId, memberId, 'member');

        const updated = (await dispatchCapability({ pool }, member, 'set_agent_profile', {
          promptAddendum: 'Prefer concise answers.',
        })) as WireAgentProfile;
        expect(updated.promptAddendum).toBe('Prefer concise answers.');
        expect(updated.updatedBy).toBe(memberId);
        expect(updated.updatedAt).not.toBeNull();
        expect(updated.effective.promptAddendum).toBe('Prefer concise answers.');

        const fetched = (await dispatchCapability(
          { pool },
          member,
          'get_agent_profile',
          {},
        )) as WireAgentProfile;
        expect(fetched.promptAddendum).toBe('Prefer concise answers.');
      });

      it('an explicit null resets a field back to inherit', async () => {
        const memberId = await adminInsertPrincipal(workspaceId, 'member', 'Grace');
        const member = humanCaller(workspaceId, memberId, 'member');

        await dispatchCapability({ pool }, member, 'set_agent_profile', {
          promptAddendum: 'first value',
        });
        const reset = (await dispatchCapability({ pool }, member, 'set_agent_profile', {
          promptAddendum: null,
        })) as WireAgentProfile;
        expect(reset.promptAddendum).toBeNull();
      });

      it('an omitted field leaves the existing value untouched (partial update)', async () => {
        const memberId = await adminInsertPrincipal(workspaceId, 'member', 'Heidi');
        const member = humanCaller(workspaceId, memberId, 'member');

        await dispatchCapability({ pool }, member, 'set_agent_profile', {
          promptAddendum: 'keep me',
          autoApproveLow: false,
        });
        const updated = (await dispatchCapability({ pool }, member, 'set_agent_profile', {
          autoApproveLow: null,
        })) as WireAgentProfile;
        expect(updated.promptAddendum).toBe('keep me'); // untouched by the second call
        expect(updated.autoApproveLow).toBeNull(); // reset
      });

      it('model: accepts a model in the llm-proxy whitelist', async () => {
        const memberId = await adminInsertPrincipal(workspaceId, 'member', 'Ivan');
        const member = humanCaller(workspaceId, memberId, 'member');

        const updated = (await dispatchCapability({ pool }, member, 'set_agent_profile', {
          model: 'anthropic/claude-sonnet-5',
        })) as WireAgentProfile;
        expect(updated.model).toBe('anthropic/claude-sonnet-5');
        expect(updated.effective.model).toBe('anthropic/claude-sonnet-5');
      });

      it('model: 400 invalid_params for a model not in the llm-proxy whitelist', async () => {
        const memberId = await adminInsertPrincipal(workspaceId, 'member', 'Judy');
        const member = humanCaller(workspaceId, memberId, 'member');

        await expect(
          dispatchCapability({ pool }, member, 'set_agent_profile', {
            model: 'nonexistent-provider/nonexistent-model',
          }),
        ).rejects.toThrow(AgentProfileValidationError);
      });

      it('excludedSkills: an excluded published Skill leaves effective; the stored list is deduplicated; an unknown id is accepted as a no-op', async () => {
        const skillWs = await adminInsertWorkspace('agent-profile-flow-exclude-skills');
        const skillOwnerId = await adminInsertPrincipal(skillWs, 'owner', 'SkillOwner');
        const memberId = await adminInsertPrincipal(skillWs, 'member', 'Kevin');
        const member = humanCaller(skillWs, memberId, 'member');
        const keep = await publishTestSkill(skillWs, skillOwnerId, `keep-${randomUUID()}`);
        const drop = await publishTestSkill(skillWs, skillOwnerId, `drop-${randomUUID()}`);

        const updated = (await dispatchCapability({ pool }, member, 'set_agent_profile', {
          excludedSkills: [drop, drop, randomUUID()],
        })) as WireAgentProfile;
        expect(updated.excludedSkills).toHaveLength(2);
        expect(updated.excludedSkills).toContain(drop);
        expect(updated.effective.enabledSkills).toEqual([keep]);
      });

      it('excludedGatekeepers (console redesign D1): excluding a granted Gatekeeper narrows effective, and a Gatekeeper granted afterwards is picked up without touching the profile', async () => {
        const gateWs = await adminInsertWorkspace('agent-profile-flow-exclude-gates');
        const gateOwnerId = await adminInsertPrincipal(gateWs, 'owner', 'GateOwner');
        const memberId = await adminInsertPrincipal(gateWs, 'member', 'Laura');
        const member = humanCaller(gateWs, memberId, 'member');
        const first = await registerTestGatekeeper(gateWs, gateOwnerId, `first-${randomUUID()}`);
        const other = await registerTestGatekeeper(gateWs, gateOwnerId, `other-${randomUUID()}`);
        await grantGatekeeper(gateWs, gateOwnerId, memberId, first);
        await grantGatekeeper(gateWs, gateOwnerId, memberId, other);

        const saved = (await dispatchCapability({ pool }, member, 'set_agent_profile', {
          excludedGatekeepers: [other],
        })) as WireAgentProfile;
        expect(saved.effective.enabledGatekeepers).toEqual([first]);

        // The production incident: a system connected and granted after the profile was saved.
        const later = await registerTestGatekeeper(gateWs, gateOwnerId, `later-${randomUUID()}`);
        await grantGatekeeper(gateWs, gateOwnerId, memberId, later);
        const after = (await dispatchCapability(
          { pool },
          member,
          'get_agent_profile',
          {},
        )) as WireAgentProfile;
        expect([...after.effective.enabledGatekeepers].sort()).toEqual([first, later].sort());
        expect(after.excludedGatekeepers).toEqual([other]);
      });

      it('excludedGatekeepers: excluding a Gatekeeper the principal holds no Grant for is accepted and never widens effective', async () => {
        const memberId = await adminInsertPrincipal(workspaceId, 'member', 'Mallory');
        const member = humanCaller(workspaceId, memberId, 'member');
        const ungranted = await registerTestGatekeeper(
          workspaceId,
          ownerId,
          `ungranted-${randomUUID()}`,
        );

        const updated = (await dispatchCapability({ pool }, member, 'set_agent_profile', {
          excludedGatekeepers: [ungranted],
        })) as WireAgentProfile;
        expect(updated.excludedGatekeepers).toEqual([ungranted]);
        expect(updated.effective.enabledGatekeepers).not.toContain(ungranted);
      });

      it('authorization: a member editing another principal → 403', async () => {
        const memberId = await adminInsertPrincipal(workspaceId, 'member', 'Mallory');
        const otherId = await adminInsertPrincipal(workspaceId, 'member', 'Nathan');
        const member = humanCaller(workspaceId, memberId, 'member');

        await expect(
          dispatchCapability({ pool }, member, 'set_agent_profile', {
            principalId: otherId,
            promptAddendum: 'hijack attempt',
          }),
        ).rejects.toThrow(ForbiddenError);
      });

      it('authorization: an owner may edit any principal’s profile', async () => {
        const memberId = await adminInsertPrincipal(workspaceId, 'member', 'Oscar');
        const owner = humanCaller(workspaceId, ownerId, 'owner');

        const updated = (await dispatchCapability({ pool }, owner, 'set_agent_profile', {
          principalId: memberId,
          promptAddendum: 'set by owner',
        })) as WireAgentProfile;
        expect(updated.promptAddendum).toBe('set by owner');
      });

      it('a nonexistent principalId → PrincipalNotFoundError', async () => {
        const owner = humanCaller(workspaceId, ownerId, 'owner');
        await expect(
          dispatchCapability({ pool }, owner, 'set_agent_profile', {
            principalId: randomUUID(),
            promptAddendum: 'x',
          }),
        ).rejects.toThrow(PrincipalNotFoundError);
      });
    });

    describe('set_agent_profile — AgentPolicy-gated validation', () => {
      it('memberCanEditProfile=false: a member editing their own profile → 403; an owner still may', async () => {
        const policyWs = await adminInsertWorkspace('agent-profile-policy-workspace-1');
        const policyOwnerId = await adminInsertPrincipal(policyWs, 'owner', 'PolicyOwner1');
        const memberId = await adminInsertPrincipal(policyWs, 'member', 'Peggy');
        const owner = humanCaller(policyWs, policyOwnerId, 'owner');
        const member = humanCaller(policyWs, memberId, 'member');

        await dispatchCapability({ pool }, owner, 'set_agent_policy', {
          memberCanEditProfile: false,
        });

        await expect(
          dispatchCapability({ pool }, member, 'set_agent_profile', { promptAddendum: 'x' }),
        ).rejects.toThrow(ForbiddenError);

        const byOwner = (await dispatchCapability({ pool }, owner, 'set_agent_profile', {
          principalId: memberId,
          promptAddendum: 'set by owner despite the policy',
        })) as WireAgentProfile;
        expect(byOwner.promptAddendum).toBe('set by owner despite the policy');
      });

      it('maxPromptAddendumChars: rejects an addendum over the workspace cap', async () => {
        const policyWs = await adminInsertWorkspace('agent-profile-policy-workspace-2');
        const policyOwnerId = await adminInsertPrincipal(policyWs, 'owner', 'PolicyOwner2');
        const memberId = await adminInsertPrincipal(policyWs, 'member', 'Quentin');
        const owner = humanCaller(policyWs, policyOwnerId, 'owner');
        const member = humanCaller(policyWs, memberId, 'member');

        await dispatchCapability({ pool }, owner, 'set_agent_policy', {
          maxPromptAddendumChars: 10,
        });

        await expect(
          dispatchCapability({ pool }, member, 'set_agent_profile', {
            promptAddendum: 'this is definitely over ten characters',
          }),
        ).rejects.toThrow(AgentProfileValidationError);

        const ok = (await dispatchCapability({ pool }, member, 'set_agent_profile', {
          promptAddendum: 'short',
        })) as WireAgentProfile;
        expect(ok.promptAddendum).toBe('short');
      });

      it('allowMemberAutoApproveLow=false: rejects autoApproveLow:true', async () => {
        const policyWs = await adminInsertWorkspace('agent-profile-policy-workspace-3');
        const policyOwnerId = await adminInsertPrincipal(policyWs, 'owner', 'PolicyOwner3');
        const memberId = await adminInsertPrincipal(policyWs, 'member', 'Rupert');
        const owner = humanCaller(policyWs, policyOwnerId, 'owner');
        const member = humanCaller(policyWs, memberId, 'member');

        // R-21 / D-16: the compiled-in default is true — no policy row allows it, and the
        // effective value follows.
        const byDefault = (await dispatchCapability({ pool }, member, 'set_agent_profile', {
          autoApproveLow: true,
        })) as WireAgentProfile;
        expect(byDefault.autoApproveLow).toBe(true);
        expect(byDefault.effective.autoApproveLow).toBe(true);

        const policy = (await dispatchCapability({ pool }, owner, 'set_agent_policy', {
          allowMemberAutoApproveLow: false,
        })) as WireAgentPolicy;
        expect(policy.allowMemberAutoApproveLow).toBe(false);
        await expect(
          dispatchCapability({ pool }, member, 'set_agent_profile', { autoApproveLow: true }),
        ).rejects.toThrow(AgentProfileValidationError);

        // D-16: the policy is enforced — the stored `true` from before no longer takes effect.
        const forced = (await dispatchCapability(
          { pool },
          member,
          'get_agent_profile',
          {},
        )) as WireAgentProfile;
        expect(forced.autoApproveLow).toBe(true);
        expect(forced.effective.autoApproveLow).toBe(false);

        // Saving anything else does not touch the field — no lock-out (the console form omits it
        // unless the checkbox was changed).
        const unrelated = (await dispatchCapability({ pool }, member, 'set_agent_profile', {
          promptAddendum: 'still saveable',
        })) as WireAgentProfile;
        expect(unrelated.promptAddendum).toBe('still saveable');

        // autoApproveLow:false always allowed, regardless of the policy; null resets to inherit.
        const narrowed = (await dispatchCapability({ pool }, member, 'set_agent_profile', {
          autoApproveLow: false,
        })) as WireAgentProfile;
        expect(narrowed.autoApproveLow).toBe(false);
        const inherit = (await dispatchCapability({ pool }, member, 'set_agent_profile', {
          autoApproveLow: null,
        })) as WireAgentProfile;
        expect(inherit.autoApproveLow).toBeNull();
        expect(inherit.effective.autoApproveLow).toBe(false);
      });

      it('allowedModels: narrows the effective model whitelist beyond the raw llm-proxy list', async () => {
        const policyWs = await adminInsertWorkspace('agent-profile-policy-workspace-4');
        const policyOwnerId = await adminInsertPrincipal(policyWs, 'owner', 'PolicyOwner4');
        const memberId = await adminInsertPrincipal(policyWs, 'member', 'Sybil');
        const owner = humanCaller(policyWs, policyOwnerId, 'owner');
        const member = humanCaller(policyWs, memberId, 'member');

        // P-A2: a non-empty allow-list must come with a defaultModel that is in it — the same
        // rule the platform plane's `set_allowed_models` enforces (`modelPolicyViolation`).
        await expect(
          dispatchCapability({ pool }, owner, 'set_agent_policy', {
            allowedModels: ['anthropic/claude-haiku-5'],
          }),
        ).rejects.toThrow(AgentProfileValidationError);
        await expect(
          dispatchCapability({ pool }, owner, 'set_agent_policy', {
            allowedModels: ['anthropic/claude-haiku-5'],
            defaultModel: 'anthropic/claude-sonnet-5',
          }),
        ).rejects.toThrow(AgentProfileValidationError);
        await expect(
          dispatchCapability({ pool }, owner, 'set_agent_policy', {
            allowedModels: ['anthropic/not-in-catalog'],
            defaultModel: 'anthropic/not-in-catalog',
          }),
        ).rejects.toThrow(AgentProfileValidationError);
        await dispatchCapability({ pool }, owner, 'set_agent_policy', {
          allowedModels: ['anthropic/claude-haiku-5'],
          defaultModel: 'anthropic/claude-haiku-5',
        });
        // …and once restricted, the owner cannot move the defaultModel outside the list either.
        await expect(
          dispatchCapability({ pool }, owner, 'set_agent_policy', {
            defaultModel: 'anthropic/claude-sonnet-5',
          }),
        ).rejects.toThrow(AgentProfileValidationError);

        // Listed by llm-proxy, but not in this workspace's own AgentPolicy.allowedModels.
        await expect(
          dispatchCapability({ pool }, member, 'set_agent_profile', {
            model: 'anthropic/claude-sonnet-5',
          }),
        ).rejects.toThrow(AgentProfileValidationError);

        const ok = (await dispatchCapability({ pool }, member, 'set_agent_profile', {
          model: 'anthropic/claude-haiku-5',
        })) as WireAgentProfile;
        expect(ok.model).toBe('anthropic/claude-haiku-5');
      });

      it('allowedModels: a list too large for every Handle to carry is refused when it is written, and only then (M1)', async () => {
        const policyWs = await adminInsertWorkspace('agent-profile-policy-workspace-m1-size');
        const policyOwnerId = await adminInsertPrincipal(policyWs, 'owner', 'PolicyOwnerM1');
        const owner = humanCaller(policyWs, policyOwnerId, 'owner');
        // One catalog model repeated: every entry passes the catalog check, so only the size rule
        // stands between the owner and a list each Handle the workspace mints would carry whole.
        const model = 'anthropic/claude-haiku-5';
        const fits = Array.from({ length: 227 }, () => model);
        const over = [...fits, model];
        expect(modelsClaimBytes(fits)).toBeLessThanOrEqual(HANDLE_MODELS_CLAIM_MAX_BYTES);
        expect(modelsClaimBytes(over)).toBeGreaterThan(HANDLE_MODELS_CLAIM_MAX_BYTES);

        const refused = await dispatchCapability({ pool }, owner, 'set_agent_policy', {
          allowedModels: over,
          defaultModel: model,
        }).then(
          () => {
            throw new Error('expected set_agent_policy to refuse a list over the Handle limit');
          },
          (err: unknown) => err,
        );
        expect(refused).toBeInstanceOf(AgentProfileValidationError);
        expect((refused as Error).message).toMatch(
          /allowedModels takes \d+ bytes in every Handle the workspace mints/,
        );

        const written = (await dispatchCapability({ pool }, owner, 'set_agent_policy', {
          allowedModels: fits,
          defaultModel: model,
        })) as WireAgentPolicy;
        expect(written.allowedModels).toHaveLength(fits.length);

        // A list stored over the limit (written before it existed) does not block a call that
        // leaves the list alone.
        await withWorkspace(
          pool,
          { workspaceId: policyWs, principalId: randomUUID() },
          async (client) => {
            await client.query(
              'update agent_policies set allowed_models = $2::jsonb where workspace_id = $1',
              [policyWs, JSON.stringify(over)],
            );
          },
          { skipRoleSwitch: true },
        );
        const kept = (await dispatchCapability({ pool }, owner, 'set_agent_policy', {
          memberCanEditProfile: false,
        })) as WireAgentPolicy;
        expect(kept.memberCanEditProfile).toBe(false);
        expect(kept.allowedModels).toHaveLength(over.length);
      });

      it('allowedSkills/allowedGatekeepers cap the effective set without rejecting the write itself', async () => {
        const policyWs = await adminInsertWorkspace('agent-profile-policy-workspace-5');
        const policyOwnerId = await adminInsertPrincipal(policyWs, 'owner', 'PolicyOwner5');
        const memberId = await adminInsertPrincipal(policyWs, 'member', 'Trent');
        const owner = humanCaller(policyWs, policyOwnerId, 'owner');
        const member = humanCaller(policyWs, memberId, 'member');

        const skillA = await publishTestSkill(policyWs, policyOwnerId, `skill-a-${randomUUID()}`);
        const skillB = await publishTestSkill(policyWs, policyOwnerId, `skill-b-${randomUUID()}`);

        await dispatchCapability({ pool }, owner, 'set_agent_policy', {
          allowedSkills: [skillA],
        });

        // The profile excludes nothing, but the resolved effective value is capped to what the
        // policy allows (the cap only narrows the *effective* resolution).
        const updated = (await dispatchCapability({ pool }, member, 'set_agent_profile', {
          excludedSkills: [],
        })) as WireAgentProfile;
        expect(updated.excludedSkills).toEqual([]);
        expect(updated.effective.enabledSkills).toEqual([skillA]);
        expect(updated.effective.enabledSkills).not.toContain(skillB);
      });
    });

    describe('get_agent_policy / set_agent_policy', () => {
      it('get_agent_policy: compiled-in defaults when no row has ever been written', async () => {
        const policyWs = await adminInsertWorkspace('agent-profile-policy-workspace-defaults');
        const policyOwnerId = await adminInsertPrincipal(policyWs, 'owner', 'PolicyOwnerDefaults');
        const memberId = await adminInsertPrincipal(policyWs, 'member', 'MemberReader');
        const member = humanCaller(policyWs, memberId, 'member');

        const policy = (await dispatchCapability(
          { pool },
          humanCaller(policyWs, policyOwnerId, 'owner'),
          'get_agent_policy',
          {},
        )) as WireAgentPolicy;
        expect(policy).toMatchObject({
          workspaceId: policyWs,
          allowedModels: [],
          defaultModel: null,
          memberCanEditProfile: true,
          maxPromptAddendumChars: 2000,
          allowedSkills: [],
          allowedGatekeepers: [],
          allowMemberAutoApproveLow: true, // R-21 / D-16 flipped the compiled-in default
          updatedAt: null,
          updatedBy: null,
        });
        // Any authenticated role (member included, per registry minRole) may read it.
        const memberRead = (await dispatchCapability(
          { pool },
          member,
          'get_agent_policy',
          {},
        )) as WireAgentPolicy;
        expect(memberRead.workspaceId).toBe(policyWs);
      });

      it('set_agent_policy: a partial update leaves other fields unchanged; records updatedBy/updatedAt', async () => {
        const policyWs = await adminInsertWorkspace('agent-profile-policy-workspace-partial');
        const policyOwnerId = await adminInsertPrincipal(policyWs, 'owner', 'PolicyOwnerPartial');
        const owner = humanCaller(policyWs, policyOwnerId, 'owner');

        const first = (await dispatchCapability({ pool }, owner, 'set_agent_policy', {
          maxPromptAddendumChars: 500,
        })) as WireAgentPolicy;
        expect(first.maxPromptAddendumChars).toBe(500);
        expect(first.memberCanEditProfile).toBe(true); // untouched default
        expect(first.updatedBy).toBe(policyOwnerId);
        expect(first.updatedAt).not.toBeNull();

        const second = (await dispatchCapability({ pool }, owner, 'set_agent_policy', {
          memberCanEditProfile: false,
        })) as WireAgentPolicy;
        expect(second.maxPromptAddendumChars).toBe(500); // still 500 — untouched by this call
        expect(second.memberCanEditProfile).toBe(false);
      });

      // Review of #1214 (legacy 679): with no row yet, the compiled-in defaults given as they are
      // still write one — the owner set the policy, so it records who and when.
      it('set_agent_policy: the defaults as they are, with no row yet, still write a row', async () => {
        const policyWs = await adminInsertWorkspace('agent-profile-policy-workspace-first-default');
        const policyOwnerId = await adminInsertPrincipal(policyWs, 'owner', 'PolicyOwnerFirst');
        const owner = humanCaller(policyWs, policyOwnerId, 'owner');

        const first = (await dispatchCapability({ pool }, owner, 'set_agent_policy', {
          memberCanEditProfile: true,
        })) as WireAgentPolicy;
        expect(first.memberCanEditProfile).toBe(true);
        expect(first.updatedBy).toBe(policyOwnerId);
        expect(first.updatedAt).not.toBeNull();
        const read = (await dispatchCapability(
          { pool },
          owner,
          'get_agent_policy',
          {},
        )) as WireAgentPolicy;
        expect(read.updatedAt).toBe(first.updatedAt);
        // The same again: nothing written, so the row keeps its time.
        const again = (await dispatchCapability({ pool }, owner, 'set_agent_policy', {
          memberCanEditProfile: true,
        })) as WireAgentPolicy;
        expect(again.updatedAt).toBe(first.updatedAt);
      });

      it('set_agent_policy: a non-owner is refused at the registry level (403, minRole: owner)', async () => {
        const policyWs = await adminInsertWorkspace('agent-profile-policy-workspace-nonowner');
        const memberId = await adminInsertPrincipal(policyWs, 'member', 'NonOwner');
        const member = humanCaller(policyWs, memberId, 'member');

        await expect(
          dispatchCapability({ pool }, member, 'set_agent_policy', { maxPromptAddendumChars: 1 }),
        ).rejects.toThrow(ForbiddenError);
      });
    });

    describe('set_agent_profile — change propagation (revoke-on-change)', () => {
      it('revokes the target principal’s entry-session Handle in the same call', async () => {
        const memberId = await adminInsertPrincipal(workspaceId, 'member', 'Uma');
        const keyPair = await generateKeyPair(HANDLE_SIGNING_ALG, {
          crv: 'Ed25519',
          extractable: true,
        });
        const { token, jti } = await issueEntryHandle(workspaceId, memberId, 'member', keyPair);

        // Sanity: the Handle verifies before the profile change.
        await expect(
          authenticateHandle(pool, token, { publicKey: keyPair.publicKey }, 'source'),
        ).resolves.toMatchObject({ obo: memberId });

        const member = humanCaller(workspaceId, memberId, 'member');
        await dispatchCapability({ pool }, member, 'set_agent_profile', {
          promptAddendum: 'trigger a revoke',
        });

        const revokedRow = await pool.query<{ revoked_at: Date | null }>(
          'select revoked_at from capability_handles where jti = $1',
          [jti],
        );
        expect(revokedRow.rows[0]?.revoked_at).not.toBeNull();
      });

      it('an owner changing another principal’s profile revokes that principal’s Handle, not the owner’s own', async () => {
        const memberId = await adminInsertPrincipal(workspaceId, 'member', 'Victor');
        const keyPair = await generateKeyPair(HANDLE_SIGNING_ALG, {
          crv: 'Ed25519',
          extractable: true,
        });
        const memberHandle = await issueEntryHandle(workspaceId, memberId, 'member', keyPair);
        const ownerHandle = await issueEntryHandle(workspaceId, ownerId, 'owner', keyPair);

        const owner = humanCaller(workspaceId, ownerId, 'owner');
        await dispatchCapability({ pool }, owner, 'set_agent_profile', {
          principalId: memberId,
          promptAddendum: 'owner-driven change',
        });

        const memberRow = await pool.query<{ revoked_at: Date | null }>(
          'select revoked_at from capability_handles where jti = $1',
          [memberHandle.jti],
        );
        expect(memberRow.rows[0]?.revoked_at).not.toBeNull();

        const ownerRow = await pool.query<{ revoked_at: Date | null }>(
          'select revoked_at from capability_handles where jti = $1',
          [ownerHandle.jti],
        );
        expect(ownerRow.rows[0]?.revoked_at).toBeNull(); // the owner's own Handle is untouched
      });
    });

    // Review of #1214 (legacy 679): a save that changes any one stored field is a change — it
    // writes and revokes; the same save again writes nothing and revokes nothing.
    describe('set_agent_profile — each excluded list on its own is a change (legacy 679)', () => {
      for (const field of [
        'excludedSkills',
        'excludedGatekeepers',
        'excludedWorkerDefinitions',
      ] as const) {
        it(`${field} alone: written and the entry Handle revoked; the same again revokes nothing`, async () => {
          const memberId = await adminInsertPrincipal(workspaceId, 'member', `Only-${field}`);
          const member = humanCaller(workspaceId, memberId, 'member');
          await dispatchCapability({ pool }, member, 'set_agent_profile', {
            promptAddendum: 'base',
          });
          const keyPair = await generateKeyPair(HANDLE_SIGNING_ALG, {
            crv: 'Ed25519',
            extractable: true,
          });
          const revokedAt = async (jti: string) =>
            (
              await pool.query<{ revoked_at: Date | null }>(
                'select revoked_at from capability_handles where jti = $1',
                [jti],
              )
            ).rows[0]?.revoked_at;
          const values = [randomUUID()];

          const first = await issueEntryHandle(workspaceId, memberId, 'member', keyPair);
          await dispatchCapability({ pool }, member, 'set_agent_profile', { [field]: values });
          expect(await revokedAt(first.jti)).not.toBeNull();
          const stored = (await dispatchCapability(
            { pool },
            member,
            'get_agent_profile',
            {},
          )) as WireAgentProfile;
          expect(stored[field]).toEqual(values);

          const second = await issueEntryHandle(workspaceId, memberId, 'member', keyPair);
          await dispatchCapability({ pool }, member, 'set_agent_profile', { [field]: values });
          expect(await revokedAt(second.jti)).toBeNull();
        });
      }
    });

    describe('set_agent_policy — change propagation (R-37 / D-20)', () => {
      it('a gate-cap change revokes every member’s entry-session Handle; a change that leaves the cap alone revokes none', async () => {
        const policyWs = await adminInsertWorkspace('agent-profile-policy-revoke-workspace');
        const policyOwnerId = await adminInsertPrincipal(policyWs, 'owner', 'PolicyOwnerRevoke');
        const memberId = await adminInsertPrincipal(policyWs, 'member', 'Wendy');
        const owner = humanCaller(policyWs, policyOwnerId, 'owner');
        const keyPair = await generateKeyPair(HANDLE_SIGNING_ALG, {
          crv: 'Ed25519',
          extractable: true,
        });
        const revokedAt = async (jti: string) =>
          (
            await pool.query<{ revoked_at: Date | null }>(
              'select revoked_at from capability_handles where jti = $1',
              [jti],
            )
          ).rows[0]?.revoked_at ?? null;

        const before = {
          member: await issueEntryHandle(policyWs, memberId, 'member', keyPair),
          owner: await issueEntryHandle(policyWs, policyOwnerId, 'owner', keyPair),
        };
        await dispatchCapability({ pool }, owner, 'set_agent_policy', {
          maxPromptAddendumChars: 1500,
        });
        expect(await revokedAt(before.member.jti)).toBeNull();
        expect(await revokedAt(before.owner.jti)).toBeNull();

        await dispatchCapability({ pool }, owner, 'set_agent_policy', {
          allowedGatekeepers: [randomUUID()],
        });
        expect(await revokedAt(before.member.jti)).not.toBeNull();
        expect(await revokedAt(before.owner.jti)).not.toBeNull();

        // Re-sending the same cap is not a change.
        const after = await issueEntryHandle(policyWs, memberId, 'member', keyPair);
        const unchanged = (await dispatchCapability({ pool }, owner, 'get_agent_policy', {})) as {
          allowedGatekeepers: string[];
        };
        await dispatchCapability({ pool }, owner, 'set_agent_policy', {
          allowedGatekeepers: [...unchanged.allowedGatekeepers],
        });
        expect(await revokedAt(after.jti)).toBeNull();
      });
    });
  },
);
