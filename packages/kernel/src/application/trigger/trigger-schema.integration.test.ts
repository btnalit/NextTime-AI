import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TRIGGER_EDGES,
  TRIGGER_REVISION_EDGES,
  TRIGGER_REVISION_STATUS_VALUES,
  TRIGGER_STATUS_VALUES,
} from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { newChat } from '../chat/index.js';
import {
  type TriggerDefinition,
  decideProposal,
  discardTrigger,
  insertConfirmedRevision,
  insertProposedRevision,
} from './store.js';

/**
 * application/trigger — trigger-schema.integration (C-006 TR2, migrations/goal/0021): what the
 * database refuses, written as `nexttime_app`, the role every kernel write path uses. The two state
 * machines' edge sets equal the shared transition tables pair by pair; a Trigger is created
 * proposed or active and moves along an edge only, its creator never changes, a final one does not
 * change, a pause reason is set by the move into paused, a creator's pause names its creator and a
 * hold someone else; the revision in force only moves forward and is a confirmed revision of the
 * Trigger, and a confirmed revision is adopted in its transaction; a revision is numbered after the
 * last, never written for a final Trigger, and its content never changes; a deleted Trigger stays
 * a row; a scheduled time starts at most one run, and a run is never changed. C-006 TR3c
 * (goal/0024): one proposal waits at a time, and no person's revision is written while it does; a
 * confirmed proposal is the revision in force at commit, exactly; one turned down or expired
 * before its Trigger was ever in force leaves that Trigger discarded.
 *
 * Gated on `DATABASE_URL`.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const DEFINITION: TriggerDefinition = {
  name: 'Nightly report',
  schedule: { kind: 'cron', expression: '0 3 * * *', timezone: 'UTC' },
  action: {
    kind: 'prompt',
    text: 'Did last night’s backup succeed?',
    workerDefinitionId: null,
    workerVersion: null,
  },
  readOnly: true,
  budget: { maxTokens: 10_000, maxSteps: 1, maxRevisions: 0, maxWallClockSeconds: 600 },
  pauseAfterFailures: 3,
};

describe.runIf(DATABASE_URL !== undefined)(
  'application/trigger — triggers, trigger_revisions, trigger_runs (C-006 TR2, integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let ownerId: string;
    let memberId: string;

    /** As `nexttime_app` under the workspace's RLS, as `principalId`. */
    const asApp = <T>(principalId: string, fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId }, fn);
    const sql = (text: string, params: readonly unknown[] = []) =>
      asApp(ownerId, (client) => client.query(text, [...params]));

    /** A Trigger of `createdBy`'s, active at revision 1, with its conversation. */
    async function activeTrigger(createdBy = memberId): Promise<string> {
      return asApp(createdBy, async (client) => {
        const chat = await newChat(client, workspaceId, createdBy, { title: 'Nightly report' });
        const inserted = await client.query<{ id: string }>(
          `insert into triggers (workspace_id, created_by, status, revision, chat_id, next_run_at)
           values ($1, $2, 'active', 1, $3, now() + interval '1 hour') returning id`,
          [workspaceId, createdBy, chat.id],
        );
        const id = inserted.rows[0]?.id as string;
        await insertConfirmedRevision(client, workspaceId, id, 1, DEFINITION);
        return id;
      });
    }

    async function pausedTrigger(createdBy = memberId): Promise<string> {
      const id = await activeTrigger(createdBy);
      await sql(
        `update triggers set status = 'paused', pause_reason = 'requested', paused_by = created_by,
                paused_by_authority = 'creator', next_run_at = null
          where workspace_id = $1 and id = $2`,
        [workspaceId, id],
      );
      return id;
    }

    const triggerRow = async (id: string) =>
      (await sql('select * from triggers where workspace_id = $1 and id = $2', [workspaceId, id]))
        .rows[0];

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      workspaceId = randomUUID();
      ownerId = randomUUID();
      memberId = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2)', [
            workspaceId,
            'tr2-trigger-schema',
          ]);
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'human', 'owner', 'owner'), ($1, $3, 'human', 'builder', 'builder')`,
            [workspaceId, ownerId, memberId],
          );
        },
        { skipRoleSwitch: true },
      );
    });

    afterAll(async () => {
      await pool.end();
    });

    describe('the database edge sets equal the shared transition tables', () => {
      it.each([
        ['trigger_transition_allowed', TRIGGER_STATUS_VALUES, TRIGGER_EDGES],
        [
          'trigger_revision_transition_allowed',
          TRIGGER_REVISION_STATUS_VALUES,
          TRIGGER_REVISION_EDGES,
        ],
      ] as const)('%s, every (from, to) pair', async (fn, statuses, edges) => {
        const result = await sql(
          `select f, t, ${fn}(f, t) as allowed
             from unnest($1::text[]) as f cross join unnest($1::text[]) as t`,
          [[...statuses]],
        );
        const legal = new Set(edges.map((edge) => `${edge.from}->${edge.to}`));
        expect(result.rows).toHaveLength(statuses.length * statuses.length);
        for (const row of result.rows as { f: string; t: string; allowed: boolean }[]) {
          expect(row.allowed, `${row.f}->${row.t}`).toBe(legal.has(`${row.f}->${row.t}`));
        }
      });
    });

    describe('triggers', () => {
      it('is created proposed or active, never in another status', async () => {
        await expect(
          sql(
            `insert into triggers (workspace_id, created_by, status, pause_reason)
             values ($1, $2, 'paused', 'requested')`,
            [workspaceId, memberId],
          ),
        ).rejects.toThrow(/created proposed or active, not paused/);
      });

      it('moves along an edge only, and its creator never changes', async () => {
        const id = await activeTrigger();
        await expect(
          sql(
            `update triggers set status = 'proposed', revision = null, chat_id = null,
                    next_run_at = null where workspace_id = $1 and id = $2`,
            [workspaceId, id],
          ),
        ).rejects.toThrow(/illegal transition active -> proposed|triggers_in_force/);
        await expect(
          sql('update triggers set created_by = $3 where workspace_id = $1 and id = $2', [
            workspaceId,
            id,
            ownerId,
          ]),
        ).rejects.toThrow(/creator and created_at never change/);
      });

      it('a paused one keeps its pause reason; its creator’s pause names its creator, a hold someone else', async () => {
        const id = await pausedTrigger();
        await expect(
          sql(
            `update triggers set pause_reason = 'consecutive_failures'
              where workspace_id = $1 and id = $2`,
            [workspaceId, id],
          ),
        ).rejects.toThrow(/pause reason is set by the transition into paused/);
        // A hold that names the creator, and a creator's pause that names someone else.
        await expect(
          sql(
            `update triggers set paused_by_authority = 'owner'
              where workspace_id = $1 and id = $2`,
            [workspaceId, id],
          ),
        ).rejects.toThrow(/triggers_pause/);
        await expect(
          sql(
            `update triggers set paused_by = $3, paused_by_authority = 'creator'
              where workspace_id = $1 and id = $2`,
            [workspaceId, id, ownerId],
          ),
        ).rejects.toThrow(/triggers_pause|only a workspace owner/);
        // An owner's hold is placed, then lifted.
        await sql(
          `update triggers set paused_by = $3, paused_by_authority = 'owner'
            where workspace_id = $1 and id = $2`,
          [workspaceId, id, ownerId],
        );
        await sql(
          `update triggers set paused_by = null, paused_by_authority = null
            where workspace_id = $1 and id = $2`,
          [workspaceId, id],
        );
        expect(await triggerRow(id)).toMatchObject({
          status: 'paused',
          pause_reason: 'requested',
          paused_by: null,
          paused_by_authority: null,
        });
      });

      it('a deleted one is final, and stays a row', async () => {
        const id = await pausedTrigger();
        await sql(
          `update triggers set status = 'deleted', pause_reason = null, paused_by = null,
                  paused_by_authority = null, ended_at = now()
            where workspace_id = $1 and id = $2`,
          [workspaceId, id],
        );
        await expect(
          sql(
            `update triggers set status = 'active', ended_at = null, next_run_at = now()
              where workspace_id = $1 and id = $2`,
            [workspaceId, id],
          ),
        ).rejects.toThrow(/illegal transition deleted -> active/);
        await expect(
          sql('update triggers set consecutive_failures = 1 where workspace_id = $1 and id = $2', [
            workspaceId,
            id,
          ]),
        ).rejects.toThrow(/a deleted trigger is final/);
        await expect(
          sql('delete from triggers where workspace_id = $1 and id = $2', [workspaceId, id]),
        ).rejects.toThrow(/permission denied/);
      });

      it('its revision in force never goes back, and is a confirmed revision of it', async () => {
        const id = await activeTrigger();
        await expect(
          sql('update triggers set revision = 2 where workspace_id = $1 and id = $2', [
            workspaceId,
            id,
          ]),
        ).rejects.toThrow(/revision 2 is not a confirmed revision of this trigger/);
        await asApp(memberId, async (client) => {
          await insertConfirmedRevision(client, workspaceId, id, 2, DEFINITION);
          await client.query(
            'update triggers set revision = 2 where workspace_id = $1 and id = $2',
            [workspaceId, id],
          );
        });
        await expect(
          sql('update triggers set revision = 1 where workspace_id = $1 and id = $2', [
            workspaceId,
            id,
          ]),
        ).rejects.toThrow(/the revision in force never goes back/);
      });
    });

    describe('trigger_revisions', () => {
      it('a confirmed one is adopted by its Trigger in the same transaction', async () => {
        const id = await activeTrigger();
        await expect(
          asApp(memberId, (client) =>
            insertConfirmedRevision(client, workspaceId, id, 2, DEFINITION),
          ),
        ).rejects.toThrow(/its trigger did not adopt it in the same transaction/);
      });

      it('is numbered after the last one, and never written for a final Trigger', async () => {
        const id = await activeTrigger();
        await expect(
          asApp(memberId, (client) =>
            insertConfirmedRevision(client, workspaceId, id, 3, DEFINITION),
          ),
        ).rejects.toThrow(/revision 3 does not follow the last one \(1\)/);
        await sql(
          `update triggers set status = 'deleted', next_run_at = null, ended_at = now()
            where workspace_id = $1 and id = $2`,
          [workspaceId, id],
        );
        await expect(
          asApp(memberId, (client) =>
            insertConfirmedRevision(client, workspaceId, id, 2, DEFINITION),
          ),
        ).rejects.toThrow(/a deleted trigger takes no new revision/);
      });

      it('its content never changes', async () => {
        const id = await activeTrigger();
        await expect(
          sql(
            `update trigger_revisions set name = 'Renamed'
              where workspace_id = $1 and trigger_id = $2 and revision = 1`,
            [workspaceId, id],
          ),
        ).rejects.toThrow(/a revision's content never changes \(name\)/);
      });

      it('a prompt one is read-only', async () => {
        const id = await activeTrigger();
        await expect(
          asApp(memberId, async (client) => {
            await insertConfirmedRevision(client, workspaceId, id, 2, {
              ...DEFINITION,
              readOnly: false,
            });
            await client.query(
              'update triggers set revision = 2 where workspace_id = $1 and id = $2',
              [workspaceId, id],
            );
          }),
        ).rejects.toThrow(/trigger_revisions_prompt_read_only/);
      });
    });

    describe('proposals (C-006 TR3c, goal/0024)', () => {
      const expiresAt = () => new Date(Date.now() + 24 * 60 * 60 * 1000);

      /** A new Trigger an entry agent proposed for `createdBy`: proposed, revision 1 waiting. */
      async function proposedTrigger(createdBy = memberId): Promise<string> {
        return asApp(createdBy, async (client) => {
          const inserted = await client.query<{ id: string }>(
            `insert into triggers (workspace_id, created_by, status)
             values ($1, $2, 'proposed') returning id`,
            [workspaceId, createdBy],
          );
          const id = inserted.rows[0]?.id as string;
          await insertProposedRevision(client, workspaceId, id, 1, DEFINITION, expiresAt());
          return id;
        });
      }

      const propose = (id: string, revision: number) =>
        asApp(memberId, (client) =>
          insertProposedRevision(client, workspaceId, id, revision, DEFINITION, expiresAt()),
        );

      /** The person's own revision `revision`, adopted in its transaction. */
      const revise = (id: string, revision: number) =>
        asApp(memberId, async (client) => {
          await insertConfirmedRevision(client, workspaceId, id, revision, DEFINITION);
          await client.query(
            'update triggers set revision = $3 where workspace_id = $1 and id = $2',
            [workspaceId, id, revision],
          );
        });

      it('one waits at a time, and no person’s revision is written while it does', async () => {
        const id = await activeTrigger();
        await propose(id, 2);
        await expect(propose(id, 3)).rejects.toThrow(/trigger_revisions_one_waiting/);
        await expect(revise(id, 3)).rejects.toThrow(
          /revision 3 is written while a proposal of this trigger still waits/,
        );
        // Decided, it no longer stands in the way.
        await asApp(memberId, (client) => decideProposal(client, workspaceId, id, 2, 'expired'));
        await revise(id, 3);
        expect(await triggerRow(id)).toMatchObject({ status: 'active', revision: 3 });
      });

      it('a confirmed proposal is the revision in force at commit — exactly, not one before it', async () => {
        const id = await activeTrigger();
        await propose(id, 2);
        await expect(
          asApp(memberId, async (client) => {
            await decideProposal(client, workspaceId, id, 2, 'confirmed');
            // A later revision adopted in the same transaction does not stand in for it.
            await insertConfirmedRevision(client, workspaceId, id, 3, DEFINITION);
            await client.query(
              'update triggers set revision = 3 where workspace_id = $1 and id = $2',
              [workspaceId, id],
            );
          }),
        ).rejects.toThrow(/revision 2 was confirmed, but its trigger did not adopt it/);
        expect(await triggerRow(id)).toMatchObject({ revision: 1 });
      });

      it('turned down or expired before its Trigger was ever in force, that Trigger is discarded in the same transaction', async () => {
        const id = await proposedTrigger();
        for (const status of ['rejected', 'expired'] as const) {
          await expect(
            asApp(memberId, (client) => decideProposal(client, workspaceId, id, 1, status)),
          ).rejects.toThrow(
            /its trigger, never in force, was not discarded in the same transaction/,
          );
        }
        await asApp(memberId, async (client) => {
          await decideProposal(client, workspaceId, id, 1, 'expired');
          await discardTrigger(client, workspaceId, id);
        });
        expect(await triggerRow(id)).toMatchObject({ status: 'discarded', revision: null });
        // Beside a revision in force, a change turned down leaves the Trigger as it is.
        const live = await activeTrigger();
        await propose(live, 2);
        await asApp(memberId, (client) => decideProposal(client, workspaceId, live, 2, 'rejected'));
        expect(await triggerRow(live)).toMatchObject({ status: 'active', revision: 1 });
      });
    });

    describe('trigger_runs', () => {
      it('a scheduled time starts at most one run, and a run is never changed', async () => {
        const id = await activeTrigger();
        const at = new Date('2030-01-01T03:00:00Z');
        const insertRun = () =>
          sql(
            `insert into trigger_runs (workspace_id, trigger_id, revision, cause, scheduled_for,
                                       outcome, skip_reason)
             values ($1, $2, 1, 'schedule', $3, 'skipped', 'paused')`,
            [workspaceId, id, at],
          );
        await insertRun();
        await expect(insertRun()).rejects.toThrow(/trigger_runs_one_per_time/);
        await expect(
          sql(
            `update trigger_runs set skip_reason = 'overlap'
              where workspace_id = $1 and trigger_id = $2`,
            [workspaceId, id],
          ),
        ).rejects.toThrow(/permission denied/);
      });
    });
  },
);
