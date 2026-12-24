import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TriggerDetailWireSchema } from '@nexttime/shared';
import type { CryptoKey } from 'jose';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from './adapters/db/migrate.js';
import { createPool, withWorkspace } from './adapters/db/pool.js';
import { withAdminClient } from './application/gateway/auth.js';
import { dispatchCapability } from './application/gateway/index.js';
import type { ResolvedCaller } from './application/gateway/resolve-caller.js';
import { FAKE_TRIGGER_PROPOSE_MARKER, withTurnIdMarker } from './application/host-bridge/index.js';
import type { StartTurnInput } from './application/host-bridge/index.js';
import { createUser } from './application/identity/index.js';
import {
  type PlatformSettings,
  readPlatformSettings,
  updatePlatformSettings,
} from './application/platform/index.js';
import { proposeWorkerDefinition, publishWorkerDefinition } from './application/worker/index.js';
import { createWorkspaceWithOwner } from './application/workspace/index.js';
import {
  FAKE_TRIGGER_PROPOSAL_CRON,
  createFakeTriggerProposeHandler,
} from './fake-trigger-propose.js';
import { generateEphemeralHandleKeyPair } from './governance/capability/index.js';

/**
 * fake-trigger-propose.integration (real Postgres; auto-skips without DATABASE_URL): the CI-only
 * glue of C-006 TR3c proposes through the real dispatch with the person's entry Handle — a
 * `proposed` Trigger for them, its `system.trigger_proposal` card in the chat of the Turn that is
 * running, and the `trigger.propose` audit row. It holds nothing the kernel would not refuse the
 * real agent: the switch off, or no read-only Worker, ends in a refusal and nothing written.
 * `FakeAgentRuntime`'s marker routing is unit-tested in application/host-bridge/fake-runtime.test.ts.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');
const ONTOLOGY_DIR = path.resolve(KERNEL_ROOT, '..', '..', 'ontology');

const SENTENCE = '看一下各主机的磁盘使用，超过 80% 的列出来';

describe.runIf(DATABASE_URL !== undefined)(
  'fake-trigger-propose — integration (C-006 TR3c; real Postgres)',
  () => {
    let pool: Pool;
    let privateKey: CryptoKey;
    let publicKey: CryptoKey;
    let kept: PlatformSettings;

    const unique = () => randomUUID().slice(0, 8);
    const setPlatform = (patch: Partial<PlatformSettings>) =>
      withAdminClient(pool, (client) => updatePlatformSettings(client, patch, null));

    interface Person {
      readonly workspaceId: string;
      readonly principalId: string;
    }

    async function newWorkspace(withWorker: boolean): Promise<Person> {
      const suffix = unique();
      const user = await createUser(pool, {
        login: `tr3c-owner-${suffix}`,
        displayName: `TR3c Owner ${suffix}`,
      });
      const created = await createWorkspaceWithOwner(pool, {
        name: `tr3c-${suffix}`,
        owner: { userId: user.id, displayName: user.displayName },
        ontologyDir: ONTOLOGY_DIR,
        purpose: 'standard',
      });
      const person = { workspaceId: created.workspaceId, principalId: created.ownerPrincipalId };
      if (withWorker) {
        const proposed = await withWorkspace(pool, person, (client) =>
          proposeWorkerDefinition(client, person.workspaceId, person.principalId, {
            origin: 'human',
            kind: 'worker',
            definition: { systemPrompt: 'You read and report.' },
          }),
        );
        await withWorkspace(pool, person, (client) =>
          publishWorkerDefinition(client, person.workspaceId, person.principalId, {
            definitionId: proposed.id,
            version: proposed.version,
          }),
        );
      }
      return person;
    }

    /** An entry Turn of `person`'s, running in a chat of theirs, as `sendChatMessage` records it,
     *  with `prompt` handed over as the TurnStarted consumer hands it (the Turn-id marker first). */
    async function runningTurn(person: Person, prompt: string): Promise<StartTurnInput> {
      return withWorkspace(pool, person, async (client) => {
        const chat = await client.query<{ id: string }>(
          `insert into chats (workspace_id, owner_principal_id, visibility)
           values ($1, $2, 'private') returning id`,
          [person.workspaceId, person.principalId],
        );
        const chatId = chat.rows[0]?.id as string;
        // One running Turn per agent (core 0072): the one before it is over.
        await client.query(
          `update activities set status = 'completed', ended_at = now()
           where workspace_id = $1 and started_by = $2 and kind = 'agent_turn' and status = 'running'`,
          [person.workspaceId, person.principalId],
        );
        const turn = await client.query<{ id: string }>(
          `insert into activities (workspace_id, kind, chat_id, sequence, status, started_by)
           values ($1, 'agent_turn', $2, 1, 'running', $3) returning id`,
          [person.workspaceId, chatId, person.principalId],
        );
        const turnId = turn.rows[0]?.id as string;
        return {
          workspaceId: person.workspaceId,
          chatId,
          turnId,
          principalId: person.principalId,
          prompt: withTurnIdMarker(turnId, prompt),
        };
      });
    }

    const handler = () =>
      createFakeTriggerProposeHandler({
        pool,
        privateKey,
        loadHandlePublicKey: async () => publicKey,
      });

    function ownerOf(person: Person): ResolvedCaller {
      return {
        channel: 'human',
        principal: {
          workspaceId: person.workspaceId,
          id: person.principalId,
          kind: 'human',
          role: 'owner',
          displayName: null,
        },
        session: {
          workspaceId: person.workspaceId,
          id: randomUUID(),
          principalId: person.principalId,
          kind: 'web',
          onBehalfOf: person.principalId,
          status: 'active',
          createdAt: new Date(),
          expiresAt: null,
        },
      };
    }

    const triggersOf = (person: Person) =>
      withWorkspace(pool, person, async (client) => {
        const result = await client.query<{ id: string; status: string }>(
          'select id, status from triggers where workspace_id = $1 and created_by = $2',
          [person.workspaceId, person.principalId],
        );
        return result.rows;
      });

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      ({ privateKey, publicKey } = await generateEphemeralHandleKeyPair());
      kept = (await withAdminClient(pool, readPlatformSettings)).settings;
      await setPlatform({ triggersEnabled: true });
    });

    afterAll(async () => {
      // One global row on the shared test database: never leave it changed for the next file.
      await setPlatform({ triggersEnabled: kept.triggersEnabled });
      await pool.end();
    });

    it('proposes, with the person’s entry Handle, a prompt Trigger for them: proposed, its card in the running Turn’s chat, audited as their entry agent’s', async () => {
      const person = await newWorkspace(true);
      const input = await runningTurn(person, `${FAKE_TRIGGER_PROPOSE_MARKER} ${SENTENCE}`);

      const outcome = await handler()(input);

      expect(outcome).toMatchObject({
        status: 'proposed',
        title: expect.stringMatching(/^CI scheduled task /),
      });
      const detail = TriggerDetailWireSchema.parse(
        await dispatchCapability({ pool }, ownerOf(person), 'get_trigger', {
          triggerId: outcome.proposalId,
        }),
      );
      expect(detail).toMatchObject({
        status: 'proposed',
        createdBy: person.principalId,
        revision: null,
        pendingRevision: 1,
        readOnly: true,
        schedule: { kind: 'cron', expression: FAKE_TRIGGER_PROPOSAL_CRON, timezone: 'UTC' },
        // Neither marker is part of what the person asked for.
        action: { kind: 'prompt', text: SENTENCE, workerDefinitionId: expect.any(String) },
      });
      expect(detail.revisions).toEqual([
        expect.objectContaining({ revision: 1, status: 'proposed', author: 'entry_agent' }),
      ]);

      const [card, ...others] = await withWorkspace(pool, person, async (client) => {
        const result = await client.query<{ role: string; content: Record<string, unknown> }>(
          `select role, content from chat_messages
            where workspace_id = $1 and chat_id = $2 order by sequence`,
          [person.workspaceId, input.chatId],
        );
        return result.rows;
      });
      expect(others).toEqual([]);
      expect(card).toMatchObject({
        role: 'system',
        content: {
          kind: 'system.trigger_proposal',
          triggerId: outcome.proposalId,
          revision: 1,
          status: 'proposed',
        },
      });

      const audit = await withWorkspace(pool, person, async (client) => {
        const result = await client.query<{
          actor_principal_id: string;
          acting_through: string;
          acting_session_id: string;
        }>(
          `select actor_principal_id, acting_through, acting_session_id from audit_records
            where workspace_id = $1 and resource_id = $2 and action = 'trigger.propose'`,
          [person.workspaceId, outcome.proposalId],
        );
        return result.rows;
      });
      expect(audit).toEqual([
        expect.objectContaining({
          actor_principal_id: person.principalId,
          acting_through: 'entry_agent',
        }),
      ]);
      // Under the person's entry session — the one a real entry agent's Handle is issued under.
      const sessions = await withWorkspace(pool, person, async (client) => {
        const result = await client.query<{ id: string }>(
          `select id from sessions where workspace_id = $1 and principal_id = $2 and kind = 'entry'`,
          [person.workspaceId, person.principalId],
        );
        return result.rows.map((row) => row.id);
      });
      expect(sessions).toEqual([audit[0]?.acting_session_id]);

      // A second Turn reuses that session and proposes another one.
      const again = await handler()(await runningTurn(person, FAKE_TRIGGER_PROPOSE_MARKER));
      expect(again.proposalId).not.toBe(outcome.proposalId);
      expect(await triggersOf(person)).toHaveLength(2);
    });

    it('refused as the real agent would be, writing nothing: the switch off, or no read-only Worker', async () => {
      const noWorker = await newWorkspace(false);
      await expect(
        handler()(await runningTurn(noWorker, `${FAKE_TRIGGER_PROPOSE_MARKER} ${SENTENCE}`)),
      ).rejects.toMatchObject({ code: 'no_read_only_worker' });
      expect(await triggersOf(noWorker)).toEqual([]);

      const person = await newWorkspace(true);
      await setPlatform({ triggersEnabled: false });
      try {
        await expect(
          handler()(await runningTurn(person, `${FAKE_TRIGGER_PROPOSE_MARKER} ${SENTENCE}`)),
        ).rejects.toMatchObject({ code: 'triggers_disabled' });
      } finally {
        await setPlatform({ triggersEnabled: true });
      }
      expect(await triggersOf(person)).toEqual([]);
    });

    it('an admin agent Turn is refused before anything is issued', async () => {
      const person = await newWorkspace(true);
      const input = await runningTurn(person, FAKE_TRIGGER_PROPOSE_MARKER);
      await expect(
        handler()({ ...input, agentKind: 'admin_agent', sessionId: randomUUID() }),
      ).rejects.toThrow('not an entry Turn');
      expect(await triggersOf(person)).toEqual([]);
    });
  },
);
