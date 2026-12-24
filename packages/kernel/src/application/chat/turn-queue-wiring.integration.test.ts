import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TurnStatus } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { createBackgroundServices } from '../../index.js';
import { dispatchCapability } from '../gateway/dispatch.js';
import type { ResolvedCaller } from '../gateway/resolve-caller.js';
import type { AgentRuntime, StartTurnInput } from '../host-bridge/index.js';

/**
 * Legacy 1180, integration test (real Postgres; auto-skips without DATABASE_URL): what starts a
 * waiting Turn in the running kernel, each of the three on its own — `createBackgroundServices`
 * calls the queue when a Turn has ended, when the runtime becomes ready, and on a timer. A missing
 * one would not show as a failure: another starts the Turn later. The queue's own rules are in
 * turn-queue.integration.test.ts.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');
/** Never within a test. */
const NO_SWEEP_MS = 60 * 60 * 1000;

describe.runIf(DATABASE_URL !== undefined)(
  'legacy 1180: what starts a waiting Turn in the running kernel (integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let ownerId: string;
    let background: ReturnType<typeof createBackgroundServices> | undefined;
    /** The Turns the runtime was given, in order. */
    let started: string[];
    let ready: boolean;
    let announceReady: () => void;

    function admin<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
      return withWorkspace(pool, { workspaceId, principalId: randomUUID() }, fn, {
        skipRoleSwitch: true,
      });
    }

    async function send(text: string): Promise<{ turnId: string; turnStatus: TurnStatus }> {
      const caller: ResolvedCaller = {
        channel: 'human',
        principal: { workspaceId, id: ownerId, kind: 'human', role: 'member', displayName: null },
        session: {
          workspaceId,
          id: randomUUID(),
          principalId: ownerId,
          kind: 'web',
          onBehalfOf: ownerId,
          status: 'active',
          createdAt: new Date(),
          expiresAt: null,
        },
      };
      const chat = (await dispatchCapability({ pool }, caller, 'new_chat', {})) as { id: string };
      return (await dispatchCapability({ pool }, caller, 'send_chat_message', {
        chatId: chat.id,
        text,
      })) as { turnId: string; turnStatus: TurnStatus };
    }

    async function startKernel(turnQueueSweepIntervalMs: number): Promise<void> {
      const runtime: AgentRuntime = {
        startTurn: async (input: StartTurnInput) => {
          // The queue also starts what other suites left waiting in the shared database.
          if (input.workspaceId === workspaceId) started.push(input.turnId);
        },
        stopTurn: async () => true,
        ownsTurnEnd: () => true,
        ready: () => ready,
        onReady: (listener) => {
          announceReady = listener;
        },
      };
      background = createBackgroundServices({ pool, runtime, turnQueueSweepIntervalMs });
      await background.start();
    }

    const startedAre = (turnIds: string[]) =>
      vi.waitFor(() => expect(started).toEqual(turnIds), { timeout: 10_000, interval: 20 });

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
    });

    beforeEach(async () => {
      // Other suites' undelivered rows are no part of this file (see turn-terminal.integration.test.ts).
      await pool.query('update outbox set dispatched_at = now() where dispatched_at is null');
      workspaceId = randomUUID();
      ownerId = randomUUID();
      await admin(async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          'turn-queue-wiring-test',
        ]);
        await client.query(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, 'human', 'member', 'someone')`,
          [workspaceId, ownerId],
        );
      });
      started = [];
      ready = true;
      announceReady = () => {
        throw new Error('the kernel does not listen for the runtime becoming ready');
      };
    });

    afterEach(() => {
      background?.stop();
      background = undefined;
    });

    afterAll(async () => {
      await pool.end();
    });

    /** Ends a Turn: the rows its end leaves, or without the event that tells the kernel of it. */
    async function endTurn(turnId: string, { told }: { told: boolean }): Promise<void> {
      await admin(async (client) => {
        const ended = await client.query<{ chat_id: string }>(
          `update activities set status = 'completed', ended_at = now()
           where workspace_id = $1 and id = $2 returning chat_id`,
          [workspaceId, turnId],
        );
        if (!told) return;
        await client.query(
          `insert into outbox (workspace_id, event_type, payload) values ($1, 'TurnCompleted', $2)`,
          [
            workspaceId,
            JSON.stringify({
              type: 'TurnCompleted',
              workspaceId,
              chatId: ended.rows[0]?.chat_id,
              turnId,
              status: 'completed',
            }),
          ],
        );
      });
    }

    it('the end of the Turn before it', async () => {
      await startKernel(NO_SWEEP_MS);
      const first = await send('one');
      const second = await send('two');
      expect(second.turnStatus).toBe('queued');
      await startedAre([first.turnId]);
      await endTurn(first.turnId, { told: true });
      await startedAre([first.turnId, second.turnId]);
    });

    it('the runtime becoming ready', async () => {
      await startKernel(NO_SWEEP_MS);
      const first = await send('one');
      const second = await send('two');
      await startedAre([first.turnId]);
      ready = false;
      await endTurn(first.turnId, { told: true });
      await vi.waitFor(
        async () => {
          const open = await pool.query(
            'select 1 from outbox where workspace_id = $1 and dispatched_at is null',
            [workspaceId],
          );
          expect(open.rows).toEqual([]);
        },
        { timeout: 10_000, interval: 20 },
      );
      expect(started).toEqual([first.turnId]);
      ready = true;
      announceReady();
      await startedAre([first.turnId, second.turnId]);
    });

    it('the timer, when nothing else told the queue', async () => {
      await startKernel(100);
      const first = await send('one');
      const second = await send('two');
      await startedAre([first.turnId]);
      await endTurn(first.turnId, { told: false });
      await startedAre([first.turnId, second.turnId]);
    });
  },
);
