import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { KernelToAgentHostFrame } from '@nexttime/shared';
import type { CryptoKey } from 'jose';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { lockAuthoritiesForChange } from '../../governance/capability/index.js';
import { generateEphemeralHandleKeyPair } from '../../governance/capability/keys.js';
import { createChatEventSink, createTurnQueue, isTurnOnStart } from '../chat/index.js';
import { authenticateUserInWorkspace, withAdminClient } from '../gateway/auth.js';
import { dispatchCapability } from '../gateway/dispatch.js';
import { type ResolvedCaller, resolveCaller } from '../gateway/resolve-caller.js';
import { type HumanCaller, recheckHumanSession } from '../gateway/session-revocation.js';
import { createUser, createUserSession, revokeUserCredentials } from '../identity/index.js';
import { createWorkspaceWithOwner } from '../workspace/index.js';
import { AgentHostRuntime } from './agent-host-runtime.js';

/**
 * Legacy 1180 (real Postgres, auto-skip without DATABASE_URL): what is asked again of a person's
 * waiting message when its place comes. Two Chats of one person's entry agent, a message in each;
 * something changes while the second waits; the first ends and the queue is swept. The runtime is
 * the real `AgentHostRuntime` over a link that takes every frame; `deliver` does what the
 * `TurnStarted` consumer does. What only the admin agent is asked (its switch, its session) is in
 * application/admin-agent/admin-agent-chat.integration.test.ts and
 * agent-host-runtime-admin.integration.test.ts.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ONTOLOGY_DIR = path.resolve(KERNEL_ROOT, '..', '..', 'ontology');

/** Who sends the messages: a person signed in to the console, to their entry agent or (a platform
 *  administrator, in a trial workspace) to their admin agent; or a service account of the
 *  person's, with its API key. */
type Sender = 'person' | 'administrator' | 'service';

interface Sent {
  readonly chatId: string;
  readonly turnId: string;
}

describe.runIf(DATABASE_URL !== undefined)(
  'legacy 1180: what a waiting message is checked for when its place comes (integration, real Postgres)',
  () => {
    let pool: Pool;
    let privateKey: CryptoKey;
    let adminUserId: string;
    let previousSwitch: string | undefined;

    beforeAll(async () => {
      previousSwitch = process.env.ADMIN_AGENT_ENABLED;
      process.env.ADMIN_AGENT_ENABLED = '1';
      pool = createPool();
      await runMigrations(pool, path.join(KERNEL_ROOT, 'migrations'));
      privateKey = (await generateEphemeralHandleKeyPair()).privateKey;
      adminUserId = (
        await createUser(pool, {
          login: `recheck-root-${randomUUID().slice(0, 8)}`,
          displayName: 'root',
          platformRole: 'admin',
        })
      ).id;
    });

    afterAll(async () => {
      if (previousSwitch === undefined) Reflect.deleteProperty(process.env, 'ADMIN_AGENT_ENABLED');
      else process.env.ADMIN_AGENT_ENABLED = previousSwitch;
      await pool.end();
    });

    function asPlatform(name: string, params: unknown): Promise<unknown> {
      return dispatchCapability(
        { pool },
        {
          channel: 'platform',
          user: {
            id: adminUserId,
            login: 'root',
            displayName: 'root',
            platformRole: 'admin',
            mustChangePassword: false,
            consoleSessionId: randomUUID(),
          },
        },
        name,
        params,
      );
    }

    /** A sender, their agent and the platform around it. */
    async function setup(sender: Sender = 'person') {
      const isAdmin = sender === 'administrator';
      const user = await createUser(pool, {
        login: `recheck-${randomUUID().slice(0, 8)}`,
        displayName: 'person',
        platformRole: isAdmin ? 'admin' : 'user',
      });
      const { workspaceId, ownerPrincipalId } = await createWorkspaceWithOwner(pool, {
        name: `recheck-${randomUUID().slice(0, 8)}`,
        owner: { userId: user.id, displayName: 'person' },
        ontologyDir: ONTOLOGY_DIR,
        ...(isAdmin ? { purpose: 'admin_trial' as const } : {}),
      });
      // Another owner, so the person's own membership can be taken away or lowered.
      await asPlatform('add_membership', { userId: adminUserId, workspaceId, role: 'owner' });

      /** The person signs in to the console, and the gateway resolves a request of theirs. */
      async function signIn(): Promise<HumanCaller & Required<Pick<HumanCaller, 'user'>>> {
        const { id: consoleSessionId } = await createUserSession(pool, user.id);
        const human = await authenticateUserInWorkspace(pool, {
          userId: user.id,
          consoleSessionId,
          workspaceId,
        });
        if (!human?.session) throw new Error('not signed in');
        const { id, login, displayName, platformRole } = user;
        return {
          channel: 'human',
          principal: human.principal,
          session: human.session,
          user: {
            id,
            login,
            displayName,
            platformRole,
            mustChangePassword: false,
            consoleSessionId,
          },
        };
      }
      const byOwner = async <T>(name: string, params: unknown) =>
        dispatchCapability({ pool }, await signIn(), name, params) as Promise<T>;

      let principalId = ownerPrincipalId;
      let rotateKey = async (): Promise<void> => {
        throw new Error('a person has no API key');
      };
      let authenticate: () => Promise<ResolvedCaller> = signIn;
      if (sender === 'service') {
        const account = await byOwner<{ principal: { id: string }; apiKey: string }>(
          'create_principal',
          { role: 'member', displayName: 'script' },
        );
        principalId = account.principal.id;
        let { apiKey } = account;
        authenticate = () => resolveCaller(`Bearer ${apiKey}`, { pool });
        rotateKey = async () => {
          ({ apiKey } = await byOwner<{ apiKey: string }>('rotate_api_key', { principalId }));
        };
      }
      const sent: KernelToAgentHostFrame[] = [];
      const sink = createChatEventSink({ pool });
      const runtime = new AgentHostRuntime({
        pool,
        sink,
        privateKey,
        kernelLlmUrl: 'http://llm-proxy:8082',
        adminAgentSystemPrompt: async () => 'You are the admin agent (test prompt).',
        log: () => {},
      });
      runtime.connect({ send: (frame) => sent.push(frame) });
      const queue = createTurnQueue({
        pool,
        runtimeReady: () => true,
        ownsTurnEnd: (turnId) => runtime.ownsTurnEnd(turnId),
        log: () => {},
      });

      const admin = <T>(fn: (client: PoolClient) => Promise<T>) =>
        withWorkspace(pool, { workspaceId, principalId: randomUUID() }, fn, {
          skipRoleSwitch: true,
        });

      async function send(text: string, caller?: ResolvedCaller): Promise<Sent> {
        const as = caller ?? (await authenticate());
        const call = <T>(name: string, params: unknown) =>
          dispatchCapability({ pool }, as, name, params) as Promise<T>;
        const { id: chatId } = await call<{ id: string }>(
          'new_chat',
          isAdmin ? { agentKind: 'admin_agent' } : {},
        );
        const { turnId } = await call<{ turnId: string }>('send_chat_message', { chatId, text });
        return { chatId, turnId };
      }

      const delivered = new Set<string>();
      async function deliver(): Promise<void> {
        const events = await admin((client) =>
          client.query<{
            id: string;
            text: string;
            payload: { chatId: string; turnId: string; principalId: string; startAttempt: number };
          }>(
            `select o.id, o.payload, m.content ->> 'text' as text
               from outbox o
               join chat_messages m on m.workspace_id = o.workspace_id
                and m.id = (o.payload ->> 'chatMessageId')::uuid
              where o.workspace_id = $1 and o.event_type = 'TurnStarted' order by o.id`,
            [workspaceId],
          ),
        );
        for (const { id, payload, text } of events.rows) {
          if (delivered.has(id)) continue;
          delivered.add(id);
          const current = await withWorkspace(pool, { workspaceId, principalId }, (client) =>
            isTurnOnStart(client, workspaceId, payload.turnId, payload.startAttempt),
          );
          if (!current) continue;
          await runtime.startTurn({ ...payload, workspaceId, prompt: text });
          if (started().includes(payload.turnId)) {
            runtime.handleFrame({ type: 'turnAccepted', turnId: payload.turnId });
          }
        }
      }

      const started = () =>
        sent.flatMap((frame) => (frame.type === 'startTurn' ? [frame.turnId] : []));

      /** The first Turn is with the agent and the second waits for it. */
      async function oneRunsOneWaits(second = 'two'): Promise<[Sent, Sent]> {
        const running = await send('one');
        const waiting = await send(second);
        await deliver();
        expect(started()).toEqual([running.turnId]);
        expect((await turn(waiting)).status).toBe('queued');
        return [running, waiting];
      }

      async function finish(ended: Sent): Promise<void> {
        await sink.handle({
          type: 'turnEnded',
          status: 'completed',
          workspaceId,
          principalId,
          ...ended,
        });
        await queue.sweep();
        await deliver();
      }

      async function turn(of: Sent) {
        const result = await admin((client) =>
          client.query<{ status: string; reason: string | null; told: string | null }>(
            `select a.status, a.metadata ->> 'notStarted' as reason,
                    (select m.content ->> 'reason' from chat_messages m
                      where m.workspace_id = a.workspace_id and m.chat_id = a.chat_id
                        and m.content ->> 'kind' = 'system.turn_not_started'
                        and m.content ->> 'turnId' = a.id::text) as told
               from activities a where a.workspace_id = $1 and a.id = $2`,
            [workspaceId, of.turnId],
          ),
        );
        const row = result.rows[0];
        if (!row) throw new Error('no such Turn');
        return row;
      }

      const handles = async () =>
        (
          await admin((client) =>
            client.query<{ jti: string; scope: { capabilities: string[] } }>(
              'select jti, scope from capability_handles where workspace_id = $1 order by created_at',
              [workspaceId],
            ),
          )
        ).rows;

      return {
        user,
        workspaceId,
        principalId,
        admin,
        signIn,
        authenticate,
        rotateKey,
        send,
        deliver,
        finish,
        oneRunsOneWaits,
        turn,
        started,
        handles,
      };
    }

    type Person = Awaited<ReturnType<typeof setup>>;

    it.each(['person', 'administrator'] as const)(
      'starts it when nothing changed (%s)',
      async (sender) => {
        const person = await setup(sender);
        const [running, waiting] = await person.oneRunsOneWaits();
        await person.finish(running);
        expect(person.started()).toEqual([running.turnId, waiting.turnId]);
      },
    );

    it('starts it with the role the person has now', async () => {
      const person = await setup();
      const [running, waiting] = await person.oneRunsOneWaits();
      await asPlatform('set_membership_role', {
        userId: person.user.id,
        workspaceId: person.workspaceId,
        role: 'member',
      });
      await person.finish(running);

      expect(person.started()).toEqual([running.turnId, waiting.turnId]);
      const [before, now] = await person.handles();
      expect(before?.scope.capabilities.length).toBeGreaterThan(
        now?.scope.capabilities.length ?? 0,
      );
    });

    const accessTakenBack: readonly (readonly [string, (person: Person) => Promise<unknown>])[] = [
      [
        'an administrator reset the password',
        ({ user }) => asPlatform('reset_user_password', { userId: user.id }),
      ],
      [
        'the person changed their own password',
        ({ user }) =>
          withAdminClient(pool, (client) =>
            revokeUserCredentials(client, user.id, { keepWorkerRuns: true }),
          ),
      ],
      [
        'the account was disabled, and enabled again',
        async ({ user }) => {
          await asPlatform('set_user_status', { userId: user.id, status: 'disabled' });
          await asPlatform('set_user_status', { userId: user.id, status: 'active' });
        },
      ],
      [
        'the account was disabled',
        ({ user }) => asPlatform('set_user_status', { userId: user.id, status: 'disabled' }),
      ],
      [
        'the membership was removed, and given back',
        async ({ user, workspaceId }) => {
          await asPlatform('remove_membership', { userId: user.id, workspaceId });
          await asPlatform('add_membership', { userId: user.id, workspaceId, role: 'owner' });
        },
      ],
    ];

    it.each(
      accessTakenBack.flatMap(([name, change]) =>
        (['person', 'administrator'] as const).map((sender) => [sender, name, change] as const),
      ),
    )(
      'the %s’s message does not start after %s: no Handle, and its chat says why',
      async (sender, _name, change) => {
        const person = await setup(sender);
        const [running, waiting] = await person.oneRunsOneWaits();
        await change(person);
        const before = await person.handles();
        await person.finish(running);

        expect(person.started()).toEqual([running.turnId]);
        expect(await person.handles()).toEqual(before);
        expect(await person.turn(waiting)).toEqual({
          status: 'failed',
          reason: 'access_revoked',
          told: 'access_revoked',
        });
      },
    );

    it('starts a message sent after a password reset, and still not the one from before it', async () => {
      const person = await setup();
      const [running, waiting] = await person.oneRunsOneWaits();
      await asPlatform('reset_user_password', { userId: person.user.id });
      const after = await person.send('three');
      expect((await person.turn(after)).status).toBe('queued');

      await person.finish(running);
      expect((await person.turn(waiting)).reason).toBe('access_revoked');
      await person.finish(waiting); // nothing left to end; the sweep starts the next
      expect(person.started()).toEqual([running.turnId, after.turnId]);
    });

    it.each(['person', 'administrator'] as const)(
      'does not start a message whose sender was signed in before a password reset, and which was stored after it (%s)',
      async (sender) => {
        const person = await setup(sender);
        const running = await person.send('one');
        await person.deliver();
        const beforeReset = await person.authenticate();
        await asPlatform('reset_user_password', { userId: person.user.id });
        const late = await person.send('two', beforeReset);

        await person.finish(running);
        expect(person.started()).toEqual([running.turnId]);
        expect((await person.turn(late)).reason).toBe('access_revoked');
      },
    );

    // A `/ws` connection authenticates once and outlives these two: each call it makes afterwards
    // is made as the recheck says (interfaces/ws/server.ts).
    it.each<[string, (person: Person, consoleSessionId: string) => Promise<unknown>]>([
      [
        'its person changed their password on it',
        ({ user }, keepConsoleSessionId) =>
          withAdminClient(pool, (client) =>
            revokeUserCredentials(client, user.id, { keepWorkerRuns: true, keepConsoleSessionId }),
          ),
      ],
      [
        'the workspace was disabled, and enabled again',
        async ({ workspaceId }) => {
          await asPlatform('set_workspace_status', { workspaceId, status: 'disabled' });
          await asPlatform('set_workspace_status', { workspaceId, status: 'active' });
        },
      ],
    ])(
      'starts what is sent on a connection that stayed open after %s, not what was sent before',
      async (_name, change) => {
        const person = await setup();
        const connected = await person.signIn();
        const before = await person.send('before', connected);
        await change(person, connected.user.consoleSessionId);
        await person.deliver();
        expect((await person.turn(before)).reason).toBe('access_revoked');

        const recheck = await recheckHumanSession(pool, connected);
        if (recheck.verdict !== 'live') throw new Error(recheck.verdict);
        const after = await person.send('after', recheck.caller);
        await person.deliver();
        expect(person.started()).toEqual([after.turnId]);
        // The next call of the connection keeps that session.
        expect(await recheckHumanSession(pool, recheck.caller)).toEqual(recheck);
      },
    );

    it('a service account: starts what waits, and nothing sent with an API key replaced since', async () => {
      const account = await setup('service');
      const [first, second] = await account.oneRunsOneWaits();
      const third = await account.send('three');
      await account.finish(first);
      expect(account.started()).toEqual([first.turnId, second.turnId]);

      const withOldKey = await account.authenticate();
      await account.rotateKey();
      // Authenticated before the change: refused, and nothing is stored.
      await expect(account.send('late', withOldKey)).rejects.toMatchObject({
        code: 'credential_revoked',
      });
      const fourth = await account.send('four');
      const before = await account.handles();
      await account.finish(second);
      expect((await account.turn(third)).reason).toBe('access_revoked');
      expect(await account.handles()).toEqual(before);
      await account.finish(third); // nothing left to end; the sweep starts the next
      expect(account.started()).toEqual([first.turnId, second.turnId, fourth.turnId]);
    });

    it.each([
      ['the session it was sent in', ['web']],
      ['all the person’s sessions', ['web', 'entry']],
    ])(
      'issues no Handle for a reset that commits while it is being prepared, and revokes %s',
      async (_name, kinds) => {
        const person = await setup();
        const [running, waiting] = await person.oneRunsOneWaits();
        // The start reads the person first, opens an entry session (theirs was revoked, so it is a
        // new one) and issues its Handle last: the reset lands as that session opens.
        await person.admin((client) =>
          client.query(
            `update sessions set status = 'revoked', expires_at = now()
            where workspace_id = $1 and on_behalf_of = $2 and kind = 'entry'`,
            [person.workspaceId, person.principalId],
          ),
        );
        const before = await person.handles();
        await withResetOnEntrySession(person, kinds, () => person.finish(running));

        expect(person.started()).toEqual([running.turnId]);
        expect(await person.handles()).toEqual(before);
        expect((await person.turn(waiting)).reason).toBe('access_revoked');
      },
    );

    it.each([
      ['the session it was sent in', ['web']],
      ['all the person’s sessions', ['web', 'admin_agent']],
    ])(
      'issues the admin agent no Handle for a reset that commits while it is being prepared, and revokes %s',
      async (_name, kinds) => {
        const person = await setup('administrator');
        const only = await person.send('one');
        let delivery = Promise.resolve();
        // The start reads the person first and issues the Handle last, under the authority locks:
        // the reset holds them until the start waits there.
        await withAdminClient(pool, async (client) => {
          await lockAuthoritiesForChange(client, { principalIds: [person.principalId] });
          await client.query(
            `update sessions set status = 'revoked', expires_at = now()
              where workspace_id = $1 and on_behalf_of = $2 and kind = any($3)`,
            [person.workspaceId, person.principalId, kinds],
          );
          const { rows } = await client.query<{ pid: number }>('select pg_backend_pid() as pid');
          delivery = person.deliver();
          await vi.waitFor(async () => {
            const waiting = await pool.query(
              'select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))',
              [rows[0]?.pid],
            );
            expect(waiting.rows).toHaveLength(1);
          }, 5000);
        });
        await delivery;

        expect(person.started()).toEqual([]);
        expect(await person.handles()).toEqual([]);
        expect((await person.turn(only)).reason).toBe('access_revoked');
      },
    );

    /** While `during` runs, opening an entry session of the person's also revokes their sessions of
     *  `kinds`, as a reset committed right then would have. */
    async function withResetOnEntrySession(
      person: Person,
      kinds: readonly string[],
      during: () => Promise<void>,
    ): Promise<void> {
      const name = `recheck_${randomUUID().replaceAll('-', '')}`;
      await withAdminClient(pool, async (client) => {
        await client.query(
          `create function ${name}() returns trigger language plpgsql security definer as $$
           begin
             update sessions set status = 'revoked', expires_at = now()
              where workspace_id = new.workspace_id and on_behalf_of = new.on_behalf_of
                and kind in (${kinds.map((kind) => `'${kind}'`).join(', ')});
             return null;
           end $$`,
        );
        await client.query(
          `create trigger ${name} after insert on sessions for each row
             when (new.kind = 'entry' and new.on_behalf_of = '${person.principalId}')
             execute function ${name}()`,
        );
      });
      try {
        await during();
      } finally {
        await withAdminClient(pool, async (client) => {
          await client.query(`drop trigger ${name} on sessions`);
          await client.query(`drop function ${name}()`);
        });
      }
    }

    it('does not start a message that became reserved for evaluation while it waited', async () => {
      const person = await setup();
      const canary = `NTEVAL-${randomUUID().replaceAll('-', '')}`;
      const [running, waiting] = await person.oneRunsOneWaits(`please look at ${canary}`);
      await person.admin(async (client) => {
        await client.query('set local session_replication_role = replica');
        await client.query(
          `insert into eval_suites
             (workspace_id, name, worker_definition_id, worker_definition_version, canary, created_by)
           values ($1, 'suite', gen_random_uuid(), 1, $2, $3)`,
          [person.workspaceId, canary, person.principalId],
        );
      });
      await person.finish(running);

      expect(person.started()).toEqual([running.turnId]);
      expect(await person.turn(waiting)).toEqual({
        status: 'failed',
        reason: 'evaluation_withheld',
        told: 'evaluation_withheld',
      });
    });
  },
);
