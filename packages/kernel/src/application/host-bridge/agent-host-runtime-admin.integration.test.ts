import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { KernelToAgentHostFrame } from '@nexttime/shared';
import type { CryptoKey } from 'jose';
import { decodeJwt } from 'jose';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { type PoolLike, createPool, withWorkspace } from '../../adapters/db/pool.js';
import { setAgentPolicy, setAgentProfile } from '../../governance/agent-profile/index.js';
import { grantCapability, revokeCapabilityGrant } from '../../governance/capability/grants.js';
import { generateEphemeralHandleKeyPair } from '../../governance/capability/keys.js';
import { openAdminAgentSession } from '../admin-agent/index.js';
import { withAdminClient } from '../gateway/auth.js';
import { createUser } from '../identity/index.js';
import { createWorkspaceWithOwner } from '../workspace/index.js';
import { AgentHostRuntime } from './agent-host-runtime.js';
import type { AgentRuntimeEvent } from './agent-runtime.js';

/**
 * Integration test (real Postgres; auto-skips without DATABASE_URL) for an admin agent's Turn in
 * `AgentHostRuntime` (S11 AA4c-2; the AA4c plan's D8): the `startTurn` frame names the kind and
 * carries the admin agent's own prompt and a Handle issued under the session the Turn was recorded
 * under — no Skills, no egress list; the Handle is reused while that session lives; and the Turn
 * fails, sending nothing, when the authority is gone (I-A3), the session ended (`stop_admin_agent`)
 * or the prompt (or, legacy 434, any other read it is prepared from) cannot be read — issuing no
 * Handle then (legacy 751: the Handle is issued last). S11 AA5a-1: the Handle carries the person's gate Grants in the
 * trial workspace (never one from another workspace), narrowed as the entry Handle's are (AgentPolicy
 * cap, My Agent exclusions), and a Grant, policy or exclusion changed since is picked up on the next
 * Turn under the same session. Real database because the authority, the session and
 * the Grants are read inside the trial workspace's transaction.
 */

const DATABASE_URL = process.env.DATABASE_URL;

const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');
const ONTOLOGY_DIR = path.resolve(KERNEL_ROOT, '..', '..', 'ontology');
const ADMIN_PROMPT = 'You are the admin agent (test prompt).';

describe.runIf(DATABASE_URL !== undefined)(
  'AgentHostRuntime admin agent Turn (S11 AA4c-2; integration, real Postgres)',
  () => {
    let pool: Pool;
    let privateKey: CryptoKey;
    let previousSwitch: string | undefined;

    interface Member {
      readonly workspaceId: string;
      readonly principalId: string;
      readonly userId: string;
    }

    async function newTrialMember(): Promise<Member> {
      const user = await createUser(pool, {
        login: `aa4c2-runtime-${randomUUID().slice(0, 8)}`,
        displayName: 'AA4c-2 Runtime Admin',
        platformRole: 'admin',
      });
      const created = await createWorkspaceWithOwner(pool, {
        name: `aa4c2-trial-${randomUUID().slice(0, 8)}`,
        owner: { userId: user.id, displayName: user.displayName },
        ontologyDir: ONTOLOGY_DIR,
        purpose: 'admin_trial',
      });
      return {
        workspaceId: created.workspaceId,
        principalId: created.ownerPrincipalId,
        userId: user.id,
      };
    }

    /** The session a Turn of `member`'s admin agent is recorded under (`sendChatMessage`). */
    function sessionOf(member: Member): Promise<string> {
      return withWorkspace(pool, member, (client) =>
        openAdminAgentSession(client, member.workspaceId, member.principalId),
      );
    }

    function newRuntime(
      adminAgentSystemPrompt: () => Promise<string> = async () => ADMIN_PROMPT,
      runtimePool: PoolLike = pool,
    ) {
      const events: AgentRuntimeEvent[] = [];
      const sent: KernelToAgentHostFrame[] = [];
      const runtime = new AgentHostRuntime({
        pool: runtimePool,
        sink: {
          handle(event) {
            events.push(event);
          },
        },
        privateKey,
        kernelLlmUrl: 'http://llm-proxy:8082',
        adminAgentSystemPrompt,
        log: () => {},
      });
      runtime.connect({ send: (frame) => sent.push(frame) });
      return { runtime, events, sent };
    }

    async function startAdminTurn(
      harness: ReturnType<typeof newRuntime>,
      member: Member,
      sessionId: string,
    ): Promise<string> {
      const turnId = randomUUID();
      const before = harness.sent.length;
      await harness.runtime.startTurn({
        workspaceId: member.workspaceId,
        chatId: randomUUID(),
        turnId,
        principalId: member.principalId,
        prompt: 'look at the platform',
        agentKind: 'admin_agent',
        sessionId,
      });
      // Settle the accept wait so no timer outlives the test.
      if (harness.sent.length > before)
        harness.runtime.handleFrame({ type: 'turnAccepted', turnId });
      return turnId;
    }

    function startFrames(sent: readonly KernelToAgentHostFrame[]) {
      return sent.filter(
        (frame): frame is Extract<KernelToAgentHostFrame, { type: 'startTurn' }> =>
          frame.type === 'startTurn',
      );
    }

    /** Legacy 434 / 751: `pool`, except that one query starting with `sqlPrefix` fails — the
     *  first such query of the Turn, or the one after `skip` more — so what fails is one read the
     *  Turn is prepared from. `fired()` says whether it did (the read was made). */
    function poolFailingOnce(sqlPrefix: string, skip = 0): { pool: PoolLike; fired(): boolean } {
      let toSkip = skip;
      let failed = false;
      return {
        fired: () => failed,
        pool: {
          async connect() {
            const client = await pool.connect();
            const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
            const wrapped = Object.create(client) as PoolClient;
            wrapped.query = (async (text: unknown, ...rest: unknown[]) => {
              const sql = typeof text === 'string' ? text.trim() : '';
              if (!failed && sql.startsWith(sqlPrefix)) {
                if (toSkip > 0) toSkip -= 1;
                else {
                  failed = true;
                  throw new Error('canceling statement due to statement timeout');
                }
              }
              return query(text, ...rest);
            }) as PoolClient['query'];
            return wrapped;
          },
        },
      };
    }

    async function handleCount(member: Member): Promise<number> {
      const result = await withAdminClient(pool, (client) =>
        client.query<{ n: string }>(
          `select count(*)::text as n from capability_handles
            where workspace_id = $1 and on_behalf_of = $2`,
          [member.workspaceId, member.principalId],
        ),
      );
      return Number(result.rows[0]?.n ?? '0');
    }

    function expectFailedWithoutFrame(
      harness: ReturnType<typeof newRuntime>,
      turnId: string,
      notStarted: 'not_allowed' | 'agent_start_failed' = 'agent_start_failed',
    ): void {
      expect(startFrames(harness.sent)).toEqual([]);
      expect(harness.events).toContainEqual(
        expect.objectContaining({ type: 'turnEnded', status: 'failed', turnId, notStarted }),
      );
    }

    beforeAll(async () => {
      previousSwitch = process.env.ADMIN_AGENT_ENABLED;
      process.env.ADMIN_AGENT_ENABLED = '1';
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      privateKey = (await generateEphemeralHandleKeyPair()).privateKey;
    });

    afterAll(async () => {
      if (previousSwitch === undefined) Reflect.deleteProperty(process.env, 'ADMIN_AGENT_ENABLED');
      else process.env.ADMIN_AGENT_ENABLED = previousSwitch;
      await pool.end();
    });

    it('starts with its own prompt and a Handle under the Turn’s session — no Skills, no egress list — and reuses that Handle while the session lives', async () => {
      const member = await newTrialMember();
      const sessionId = await sessionOf(member);
      const harness = newRuntime();

      await startAdminTurn(harness, member, sessionId);
      const [first] = startFrames(harness.sent);
      expect(first).toMatchObject({
        type: 'startTurn',
        principalId: member.principalId,
        agentKind: 'admin_agent',
        systemPrompt: ADMIN_PROMPT,
      });
      expect(first).not.toHaveProperty('skillsInline');
      expect(first).not.toHaveProperty('egressDeny');
      const claims = decodeJwt(first?.handle as string);
      expect(claims.sid).toBe(sessionId);
      expect((claims.exp as number) - (claims.iat as number)).toBeLessThanOrEqual(3600);

      await startAdminTurn(harness, member, sessionId);
      const [, second] = startFrames(harness.sent);
      expect(second?.handle).toBe(first?.handle);
      expect(await handleCount(member)).toBe(1);

      // Stopping it names the kind, so agent-host finds the admin container's Turn.
      const turnId = await startAdminTurn(harness, member, sessionId);
      expect(await harness.runtime.stopTurn(turnId)).toBe(true);
      expect(harness.sent.at(-1)).toEqual({
        type: 'stopTurn',
        turnId,
        principalId: member.principalId,
        agentKind: 'admin_agent',
      });
    });

    /** The jti of the one Handle `startFrames(sent)[index]` carried. */
    function jtiOf(sent: readonly KernelToAgentHostFrame[], index: number): string {
      return decodeJwt(startFrames(sent)[index]?.handle as string).jti as string;
    }

    it('#941 review R04: a Turn under a new session gets a Handle of that session, even while the old session’s Handle is unrevoked and cached', async () => {
      const member = await newTrialMember();
      const first = await sessionOf(member);
      const harness = newRuntime();
      await startAdminTurn(harness, member, first);
      // The first session ends without its Handle being revoked (a session can end while its
      // Handles stay valid): the next one opens and its Turn names it.
      await withAdminClient(pool, (client) =>
        client.query(`update sessions set status = 'revoked' where id = $1`, [first]),
      );
      const second = await sessionOf(member);
      expect(second).not.toBe(first);
      await startAdminTurn(harness, member, second);
      const frames = startFrames(harness.sent);
      expect(frames).toHaveLength(2);
      expect(decodeJwt(frames[1]?.handle as string).sid).toBe(second);
      expect(jtiOf(harness.sent, 1)).not.toBe(jtiOf(harness.sent, 0));
      expect(await handleCount(member)).toBe(2);
    });

    it('#941 review R05: a cached Handle revoked since is never sent again — the same session gets a new one', async () => {
      const member = await newTrialMember();
      const sessionId = await sessionOf(member);
      const harness = newRuntime();
      await startAdminTurn(harness, member, sessionId);
      const revoked = jtiOf(harness.sent, 0);
      await withAdminClient(pool, (client) =>
        client.query('update capability_handles set revoked_at = now() where jti = $1', [revoked]),
      );
      await startAdminTurn(harness, member, sessionId);
      expect(startFrames(harness.sent)).toHaveLength(2);
      expect(jtiOf(harness.sent, 1)).not.toBe(revoked);
      expect(decodeJwt(startFrames(harness.sent)[1]?.handle as string).sid).toBe(sessionId);
      expect(await handleCount(member)).toBe(2);
    });

    it('#941 review R06: once the person’s role in the trial workspace changes, the cached Handle (narrowed for the old role) is not reused', async () => {
      const member = await newTrialMember();
      const sessionId = await sessionOf(member);
      const harness = newRuntime();
      await startAdminTurn(harness, member, sessionId);
      await withAdminClient(pool, (client) =>
        client.query(`update principals set role = 'auditor' where id = $1`, [member.principalId]),
      );
      await startAdminTurn(harness, member, sessionId);
      expect(startFrames(harness.sent)).toHaveLength(2);
      expect(jtiOf(harness.sent, 1)).not.toBe(jtiOf(harness.sent, 0));
      expect(await handleCount(member)).toBe(2);
    });

    it("M1: once the trial workspace's allowed models change, the cached Handle (minted under the old list) is not reused — the new one carries the new list", async () => {
      const member = await newTrialMember();
      const sessionId = await sessionOf(member);
      const harness = newRuntime();
      const setAllowed = (models: readonly string[]) =>
        withAdminClient(pool, (client) =>
          client.query(
            `insert into agent_policies (workspace_id, allowed_models, default_model)
             values ($1, $2::jsonb, $3)
             on conflict (workspace_id) do update
               set allowed_models = excluded.allowed_models,
                   default_model = excluded.default_model, updated_at = now()`,
            [member.workspaceId, JSON.stringify(models), models[0] ?? null],
          ),
        );
      const mdlOf = (index: number) =>
        decodeJwt(startFrames(harness.sent)[index]?.handle as string).mdl;

      await setAllowed(['example-provider/a', 'example-provider/b']);
      await startAdminTurn(harness, member, sessionId);
      expect(mdlOf(0)).toEqual(['example-provider/a', 'example-provider/b']);

      // The same list, written again in another order: the Handle is reused.
      await setAllowed(['example-provider/a', 'example-provider/b'].reverse());
      await startAdminTurn(harness, member, sessionId);
      expect(jtiOf(harness.sent, 1)).toBe(jtiOf(harness.sent, 0));

      // Changed: the next Turn's model is resolved from the new list, and so is its Handle's.
      await setAllowed(['example-provider/c']);
      await startAdminTurn(harness, member, sessionId);
      expect(jtiOf(harness.sent, 2)).not.toBe(jtiOf(harness.sent, 0));
      expect(mdlOf(2)).toEqual(['example-provider/c']);

      // Every model allowed again: a Handle without the claim.
      await setAllowed([]);
      await startAdminTurn(harness, member, sessionId);
      expect(jtiOf(harness.sent, 3)).not.toBe(jtiOf(harness.sent, 2));
      expect(mdlOf(3)).toBeUndefined();
      expect(await handleCount(member)).toBe(3);
    });

    it('#941 review (#493 P3): a Turn queued under a session that ended while its Handle stayed live fails rather than reusing the cached Handle', async () => {
      const member = await newTrialMember();
      const sessionId = await sessionOf(member);
      const harness = newRuntime();
      await startAdminTurn(harness, member, sessionId);
      expect(startFrames(harness.sent)).toHaveLength(1);
      harness.sent.length = 0;
      // The session ends and its Handles are left alone (a session that expires, say:
      // `verifyHandle` reads only a Handle's own `revoked_at`).
      await withAdminClient(pool, (client) =>
        client.query(
          `update sessions set status = 'revoked', expires_at = least(expires_at, now()) where id = $1`,
          [sessionId],
        ),
      );
      expectFailedWithoutFrame(
        harness,
        await startAdminTurn(harness, member, sessionId),
        'not_allowed',
      );
      expect(await handleCount(member)).toBe(1);
    });

    it('fails, sending nothing, once the session the Turn was recorded under has ended — no new session under the old Turn', async () => {
      const member = await newTrialMember();
      const sessionId = await sessionOf(member);
      await withAdminClient(pool, (client) =>
        client.query(`update sessions set status = 'revoked' where id = $1`, [sessionId]),
      );
      const harness = newRuntime();
      const turnId = await startAdminTurn(harness, member, sessionId);
      expectFailedWithoutFrame(harness, turnId, 'not_allowed');
      expect(await handleCount(member)).toBe(0);
      const live = await withAdminClient(pool, (client) =>
        client.query(
          `select 1 from sessions
            where workspace_id = $1 and principal_id = $2 and kind = 'admin_agent'
              and status = 'active'`,
          [member.workspaceId, member.principalId],
        ),
      );
      expect(live.rows).toEqual([]);
    });

    /** `resources.gatekeeper` of the Handle `startFrames(sent)[index]` carried; `[]` when none. */
    function gatesOf(sent: readonly KernelToAgentHostFrame[], index: number): readonly string[] {
      const claims = decodeJwt(startFrames(sent)[index]?.handle as string) as {
        scope?: { capabilities?: readonly string[]; resources?: Record<string, readonly string[]> };
      };
      expect(claims.scope?.capabilities ?? []).not.toContain('request_action');
      return [...(claims.scope?.resources?.gatekeeper ?? [])].sort();
    }

    async function handleRevoked(jti: string): Promise<boolean> {
      const result = await withAdminClient(pool, (client) =>
        client.query<{ revoked: boolean }>(
          'select revoked_at is not null as revoked from capability_handles where jti = $1',
          [jti],
        ),
      );
      return result.rows[0]?.revoked === true;
    }

    async function sessionStatus(sessionId: string): Promise<string | undefined> {
      const result = await withAdminClient(pool, (client) =>
        client.query<{ status: string }>('select status from sessions where id = $1', [sessionId]),
      );
      return result.rows[0]?.status;
    }

    it('S11 AA5a-1: carries the person’s gate Grants in the trial workspace only, narrowed as the entry Handle’s are — never a Grant they hold in another workspace — and picks up a Grant, policy or exclusion changed since under the same session', async () => {
      const member = await newTrialMember();
      // The same person owns a production workspace and holds a gate Grant there.
      const production = await createWorkspaceWithOwner(pool, {
        name: `aa5a1-production-${randomUUID().slice(0, 8)}`,
        owner: { userId: member.userId, displayName: 'AA4c-2 Runtime Admin' },
        ontologyDir: ONTOLOGY_DIR,
      });
      const productionGate = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId: production.workspaceId, principalId: production.ownerPrincipalId },
        (client) =>
          grantCapability(client, production.workspaceId, {
            principalId: production.ownerPrincipalId,
            resourceType: 'gatekeeper',
            resourceId: productionGate,
            grantedBy: production.ownerPrincipalId,
          }),
      );
      const sessionId = await sessionOf(member);
      const harness = newRuntime();

      // 0: no Grant in the trial workspace — no gate, the production Grant not either.
      await startAdminTurn(harness, member, sessionId);
      expect(gatesOf(harness.sent, 0)).toEqual([]);

      // 1: a Grant in the trial workspace revokes the cached Handle (not the session); the next
      // Turn carries the gate under the same session.
      const trialGate = randomUUID();
      const grant = await withWorkspace(pool, member, (client) =>
        grantCapability(client, member.workspaceId, {
          principalId: member.principalId,
          resourceType: 'gatekeeper',
          resourceId: trialGate,
          grantedBy: member.principalId,
        }),
      );
      expect(await handleRevoked(jtiOf(harness.sent, 0))).toBe(true);
      expect(await sessionStatus(sessionId)).toBe('active');
      await startAdminTurn(harness, member, sessionId);
      expect(gatesOf(harness.sent, 1)).toEqual([trialGate]);
      expect(decodeJwt(startFrames(harness.sent)[1]?.handle as string).sid).toBe(sessionId);

      // 2: a Grant written without that revocation is still picked up — the cache is keyed on the
      // gate set, not only on revocation.
      const secondGate = randomUUID();
      await withAdminClient(pool, (client) =>
        client.query(
          `insert into capability_grants (workspace_id, principal_id, resource_type, resource_id, granted_by)
           values ($1, $2, 'gatekeeper', $3, $2)`,
          [member.workspaceId, member.principalId, secondGate],
        ),
      );
      expect(await handleRevoked(jtiOf(harness.sent, 1))).toBe(false);
      await startAdminTurn(harness, member, sessionId);
      expect(gatesOf(harness.sent, 2)).toEqual([trialGate, secondGate].sort());
      expect(jtiOf(harness.sent, 2)).not.toBe(jtiOf(harness.sent, 1));

      // 3: unchanged Grants reuse the Handle.
      await startAdminTurn(harness, member, sessionId);
      expect(jtiOf(harness.sent, 3)).toBe(jtiOf(harness.sent, 2));

      // 4: revoking a Grant revokes the cached Handle; the next Turn drops the gate.
      await withWorkspace(pool, member, (client) =>
        revokeCapabilityGrant(client, member.workspaceId, grant.id),
      );
      expect(await handleRevoked(jtiOf(harness.sent, 3))).toBe(true);
      expect(await sessionStatus(sessionId)).toBe('active');
      await startAdminTurn(harness, member, sessionId);
      expect(gatesOf(harness.sent, 4)).toEqual([secondGate]);
      expect(decodeJwt(startFrames(harness.sent)[4]?.handle as string).sid).toBe(sessionId);

      // 5: the gate set is the entry Handle's (R-37 / D-20, #493 and #501 on 9514bb1c) — capped by
      // the workspace AgentPolicy: a policy that allows only another gate drops the granted one on
      // the next Turn, with no revocation in between.
      const thirdGate = randomUUID();
      await withWorkspace(pool, member, (client) =>
        grantCapability(client, member.workspaceId, {
          principalId: member.principalId,
          resourceType: 'gatekeeper',
          resourceId: thirdGate,
          grantedBy: member.principalId,
        }),
      );
      await withWorkspace(pool, member, (client) =>
        setAgentPolicy(client, member.workspaceId, member.principalId, {
          allowedGatekeepers: [thirdGate],
        }),
      );
      await startAdminTurn(harness, member, sessionId);
      expect(gatesOf(harness.sent, 5)).toEqual([thirdGate]);

      // 6: … and minus the person's own My Agent exclusions.
      await withWorkspace(pool, member, (client) =>
        setAgentPolicy(client, member.workspaceId, member.principalId, { allowedGatekeepers: [] }),
      );
      await withWorkspace(pool, member, (client) =>
        setAgentProfile(client, member.workspaceId, member.principalId, member.principalId, {
          excludedGatekeepers: [thirdGate],
        }),
      );
      await startAdminTurn(harness, member, sessionId);
      expect(gatesOf(harness.sent, 6)).toEqual([secondGate]);
      expect(decodeJwt(startFrames(harness.sent)[6]?.handle as string).sid).toBe(sessionId);

      for (let index = 0; index < startFrames(harness.sent).length; index++) {
        expect(gatesOf(harness.sent, index)).not.toContain(productionGate);
      }
    });

    it('fails, sending nothing, when its person may no longer run it (switch off, demoted), even with a Handle cached', async () => {
      const member = await newTrialMember();
      const sessionId = await sessionOf(member);
      const harness = newRuntime();
      await startAdminTurn(harness, member, sessionId);
      expect(startFrames(harness.sent)).toHaveLength(1);
      harness.sent.length = 0;

      process.env.ADMIN_AGENT_ENABLED = '0';
      try {
        // Legacy 1180: it may have waited in the queue since; the chat is told it may not.
        expectFailedWithoutFrame(
          harness,
          await startAdminTurn(harness, member, sessionId),
          'not_allowed',
        );
      } finally {
        process.env.ADMIN_AGENT_ENABLED = '1';
      }

      await withAdminClient(pool, (client) =>
        client.query(`update users set platform_role = 'user' where id = $1`, [member.userId]),
      );
      expectFailedWithoutFrame(
        harness,
        await startAdminTurn(harness, member, sessionId),
        'not_allowed',
      );
    });

    it('fails, issuing nothing, when the admin agent’s prompt cannot be read — never another agent’s prompt', async () => {
      const member = await newTrialMember();
      const sessionId = await sessionOf(member);
      const harness = newRuntime(async () => {
        throw new Error('admin-agent.yaml: missing');
      });
      expectFailedWithoutFrame(harness, await startAdminTurn(harness, member, sessionId));
      expect(await handleCount(member)).toBe(0);
    });

    it('legacy 434 / 751: fails, sending nothing and issuing no Handle, when a read it is prepared from fails — never without the platform instructions or on another model', async () => {
      const PLATFORM_SETTINGS = 'select settings, version, updated_at from platform_settings';
      for (const [sqlPrefix, skip] of [
        // the person's AgentProfile, whose model the admin agent uses
        ['select workspace_id, principal_id, model, excluded_skills', 0],
        // the published entry WorkerDefinition, whose model it uses when the profile sets none
        ['select workspace_id, id, version, kind, status, definition', 0],
        // the platform instructions, then the active runtime image
        [PLATFORM_SETTINGS, 0],
        [PLATFORM_SETTINGS, 1],
      ] as const) {
        const member = await newTrialMember();
        const sessionId = await sessionOf(member);
        const failing = poolFailingOnce(sqlPrefix, skip);
        const harness = newRuntime(undefined, failing.pool);
        expectFailedWithoutFrame(harness, await startAdminTurn(harness, member, sessionId));
        expect(failing.fired()).toBe(true);
        // Legacy 751: the Handle is issued last, so a Turn that ended on a read issued none —
        // and cached none: the next Turn, whose reads answer, issues its own.
        expect(await handleCount(member)).toBe(0);
        harness.sent.length = 0;
        await startAdminTurn(harness, member, sessionId);
        expect(startFrames(harness.sent)).toHaveLength(1);
        expect(await handleCount(member)).toBe(1);
      }
    });
  },
);
