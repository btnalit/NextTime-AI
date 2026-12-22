import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NotificationWireSchema } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import type { DomainEvent } from '../../substrate/outbox/index.js';
import { type PrincipalPushEvent, subscribeToPrincipalPushEvents } from '../chat/push.js';
import type { OutboxDeliveryMeta } from '../outbox/index.js';
import { registerBudgetWarningConsumer } from './budget-consumer.js';
import {
  type NotificationInput,
  type NotificationRow,
  countUnreadNotifications,
  decodeNotificationCursor,
  insertNotification,
  listNotifications,
  markDecisionNotificationsRead,
  markNotificationsRead,
  publishNotificationsRead,
  toWireNotification,
} from './notifications.js';

/**
 * application/linkage/notifications.integration (CB7, C-007): the `notifications` store
 * (migrations/linkage/0004) against real Postgres — only the recipient reads or marks a row (I-NT1),
 * one row per recipient per event (I-NT2), a row is written once and marked read once (I-NT4), only
 * an active person is ever a recipient, newest-first keyset paging, and marking by ids or up to
 * one. Plus the one producer with no other test file of its own: a workspace's daily budget
 * warning, for each active human owner. Each test uses its own principals, so tests never see each
 * other's rows.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

type BudgetWarningEvent = Extract<DomainEvent, { type: 'BudgetWarning' }>;

describe.runIf(DATABASE_URL !== undefined)(
  'application/linkage/notifications — store and budget producer (integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let nextOutboxId = 7_000_000_000 + Math.floor(Math.random() * 1_000_000);
    const outboxId = () => {
      nextOutboxId += 1;
      return String(nextOutboxId);
    };

    const admin = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: randomUUID() }, fn, {
        skipRoleSwitch: true,
      });
    const inTx = <T>(principalId: string, fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId }, fn);

    async function newPrincipal(
      options: { kind?: string; role?: string; disabled?: boolean } = {},
    ): Promise<string> {
      const id = randomUUID();
      await admin((client) =>
        client.query(
          `insert into principals (workspace_id, id, kind, role, display_name, disabled_at)
           values ($1, $2, $3, $4, 'p', $5)`,
          [
            workspaceId,
            id,
            options.kind ?? 'human',
            options.role ?? 'member',
            options.disabled ? new Date() : null,
          ],
        ),
      );
      return id;
    }

    function taskFailed(recipientId: string, sourceOutboxId = outboxId()): NotificationInput {
      return {
        recipientId,
        kind: 'task_failed',
        subjectId: randomUUID(),
        data: { failureCategory: 'worker_error' },
        sourceOutboxId,
      };
    }

    const insert = (principalId: string, input: NotificationInput) =>
      inTx(principalId, (client) => insertNotification(client, workspaceId, input));

    /** A row written as the table owner, with a chosen `created_at` — for paging order. */
    async function insertAt(recipientId: string, createdAt: string, id = randomUUID()) {
      await admin((client) =>
        client.query(
          `insert into notifications
             (workspace_id, id, recipient_id, kind, subject_type, subject_id, data,
              source_outbox_id, created_at)
           values ($1, $2, $3, 'goal_failed', 'goal_run', $4, '{}', $5, $6)`,
          [workspaceId, id, recipientId, randomUUID(), outboxId(), createdAt],
        ),
      );
      return id;
    }

    const list = (principalId: string, options: Parameters<typeof listNotifications>[3] = {}) =>
      inTx(principalId, (client) => listNotifications(client, workspaceId, principalId, options));

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      workspaceId = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: randomUUID() },
        (client) =>
          client.query('insert into workspaces (id, name) values ($1, $2)', [
            workspaceId,
            'cb7-notifications-integration-test',
          ]),
        { skipRoleSwitch: true },
      );
    });

    afterAll(async () => {
      await pool.end();
    });

    it('writes a notification the recipient alone reads, in its wire shape', async () => {
      const alice = await newPrincipal();
      const bob = await newPrincipal();
      const row = await insert(alice, taskFailed(alice));
      expect(row).toMatchObject({ recipientId: alice, kind: 'task_failed', readAt: null });
      if (!row) throw new Error('expected a row');
      expect(NotificationWireSchema.parse(toWireNotification(row))).toEqual({
        id: row.id,
        kind: 'task_failed',
        subject: { type: 'task', id: row.subjectId },
        data: { failureCategory: 'worker_error' },
        createdAt: row.createdAt.toISOString(),
        readAt: null,
      });

      expect((await list(alice)).items.map((item) => item.id)).toEqual([row.id]);
      // I-NT1: forced RLS, even naming the row's recipient outright.
      const seenByBob = await inTx(bob, async (client) => {
        const result = await client.query('select id from notifications where id = $1', [row.id]);
        return result.rowCount;
      });
      expect(seenByBob).toBe(0);
      expect(await list(bob)).toEqual({ items: [], unread: 0 });
      expect(
        await inTx(bob, (client) => countUnreadNotifications(client, workspaceId, alice)),
      ).toBe(0);
    });

    it('a transaction scoped to one person cannot write a notification for another', async () => {
      const alice = await newPrincipal();
      const bob = await newPrincipal();
      await expect(insert(bob, taskFailed(alice))).rejects.toThrow(/row-level security/);
      expect((await list(alice)).items).toEqual([]);
    });

    // I-NT1, each policy on its own (#501 on CB7): with `returning`, the select policy would refuse
    // the insert above even without the insert policy; the mark statement names its recipient
    // itself. These two take both away, so only the insert and the update policy stand in the way.
    it('the insert and the update policy each keep a person to their own rows, alone', async () => {
      const alice = await newPrincipal();
      const bob = await newPrincipal();
      await expect(
        inTx(bob, (client) =>
          client.query(
            `insert into notifications
               (workspace_id, recipient_id, kind, subject_type, subject_id, data, source_outbox_id)
             values ($1, $2, 'goal_failed', 'goal_run', $3, '{}', $4)`,
            [workspaceId, alice, randomUUID(), outboxId()],
          ),
        ),
      ).rejects.toThrow(/row-level security/);

      const row = await insert(alice, taskFailed(alice));
      if (!row) throw new Error('expected a row');
      // No where clause: no select policy applies, the update policy alone picks the rows.
      const marked = await inTx(bob, async (client) => {
        const result = await client.query('update notifications set read_at = now()');
        return result.rowCount;
      });
      expect(marked).toBe(0);
      expect((await list(alice)).items.map((item) => item.readAt)).toEqual([null]);
    });

    // I-NT3 by mechanism (#501 on CB7): a producer that got past its types writes nothing, the
    // event's own transaction goes on, and the log names the kind and the field, not the value.
    it('a row whose data is not its kind’s closed shape is not written, and its log holds no value', async () => {
      const alice = await newPrincipal();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const freeText = {
          ...taskFailed(alice),
          data: { failureCategory: 'worker_error', summary: 'synthetic-free-text-7f3a' },
        } as never;
        const wrongValue = {
          ...taskFailed(alice),
          data: { failureCategory: 'synthetic-category-7f3a' },
        } as never;
        const written = await inTx(alice, async (client) => {
          const rows = [
            await insertNotification(client, workspaceId, freeText),
            await insertNotification(client, workspaceId, wrongValue),
          ];
          // The transaction is still usable: nothing was thrown, nothing aborted it.
          await client.query('select 1');
          return rows;
        });
        expect(written).toEqual([null, null]);
        expect((await list(alice)).items).toEqual([]);
        const logged = warn.mock.calls.map(([line]) => String(line));
        expect(logged).toHaveLength(2);
        for (const line of logged) {
          expect(JSON.parse(line)).toMatchObject({
            event: 'notification.data_refused',
            workspaceId,
            kind: 'task_failed',
          });
          expect(line).not.toContain('7f3a');
        }
        expect(JSON.parse(logged[1] as string).problems).toEqual([
          { code: 'invalid_value', path: ['failureCategory'] },
        ]);
      } finally {
        warn.mockRestore();
      }
    });

    it('one row per recipient per event: a redelivered event writes nothing', async () => {
      const alice = await newPrincipal();
      const event = outboxId();
      const first = await insert(alice, taskFailed(alice, event));
      const again = await insert(alice, taskFailed(alice, event));
      expect(first).not.toBeNull();
      expect(again).toBeNull();
      expect((await list(alice)).items).toHaveLength(1);
    });

    it('only an active person is ever a recipient', async () => {
      const agent = await newPrincipal({ kind: 'agent' });
      const service = await newPrincipal({ kind: 'service' });
      const disabled = await newPrincipal({ disabled: true });
      for (const recipient of [agent, service, disabled]) {
        expect(await insert(recipient, taskFailed(recipient))).toBeNull();
      }
      const stored = await admin(async (client) => {
        const result = await client.query(
          'select 1 from notifications where workspace_id = $1 and recipient_id = any($2::uuid[])',
          [workspaceId, [agent, service, disabled]],
        );
        return result.rowCount;
      });
      expect(stored).toBe(0);
    });

    it('holds each kind to its subject type, data to an object and created_at to whole milliseconds', async () => {
      const alice = await newPrincipal();
      const attempt = (kind: string, subjectType: string, data = '{}', createdAt?: string) =>
        admin((client) =>
          client.query(
            `insert into notifications
               (workspace_id, recipient_id, kind, subject_type, subject_id, data, source_outbox_id,
                created_at)
             values ($1, $2, $3, $4, $5, $6::jsonb, $7, coalesce($8::timestamptz,
                     date_trunc('milliseconds', now())))`,
            [workspaceId, alice, kind, subjectType, randomUUID(), data, outboxId(), createdAt],
          ),
        );
      await expect(attempt('task_failed', 'goal_run')).rejects.toThrow(
        /notifications_kind_subject/,
      );
      await expect(attempt('task_digest', 'task')).rejects.toThrow(/notifications_kind_subject/);
      await expect(attempt('goal_failed', 'goal_run', '[]')).rejects.toThrow(
        /notifications_data_object/,
      );
      await expect(
        attempt('goal_failed', 'goal_run', '{}', '2026-12-04T00:00:00.000123Z'),
      ).rejects.toThrow(/notifications_created_ms/);
      await expect(attempt('budget_warning', 'workspace')).resolves.toBeDefined();
      // Legacy 1065 (linkage 0006): a goal waiting for its requester's word is about the goal.
      await expect(attempt('goal_awaiting_confirmation', 'goal_run')).resolves.toBeDefined();
      await expect(attempt('goal_awaiting_confirmation', 'action_request')).rejects.toThrow(
        /notifications_kind_subject/,
      );
      // Legacy 967 stage 3, W3-3c (linkage 0007): a chain that went round is about its last Task.
      await expect(attempt('task_no_progress', 'task')).resolves.toBeDefined();
      await expect(attempt('task_no_progress', 'goal_run')).rejects.toThrow(
        /notifications_kind_subject/,
      );
    });

    // Legacy 1036: a notification asking its recipient to decide something is marked read by the
    // platform once its subject no longer waits for them — as that recipient (I-NT1), only that kind
    // about that subject, once (I-NT4), and the recipient's sessions are told which.
    it('legacy 1036: marks one recipient’s decision notifications about a subject read, as them, once', async () => {
      const alice = await newPrincipal();
      const bob = await newPrincipal();
      const request = randomUUID();
      const pending = (recipientId: string, subjectId = request): NotificationInput => ({
        recipientId,
        kind: 'action_request_pending',
        subjectId,
        data: {},
        sourceOutboxId: outboxId(),
      });
      const mine = await insert(alice, pending(alice));
      const another = await insert(alice, pending(alice, randomUUID()));
      const decided = await insert(alice, {
        recipientId: alice,
        kind: 'action_request_decided',
        subjectId: request,
        data: { status: 'approved' },
        sourceOutboxId: outboxId(),
      });
      const bobs = await insert(bob, pending(bob));
      if (!mine || !another || !decided || !bobs) throw new Error('expected rows');

      const mark = (principalId: string, recipientId: string) =>
        inTx(principalId, (client) =>
          markDecisionNotificationsRead(
            client,
            workspaceId,
            recipientId,
            'action_request_pending',
            request,
          ),
        );
      // Another person's transaction marks nothing of alice's: RLS keeps it to the recipient.
      expect(await mark(bob, alice)).toEqual([]);
      expect(await mark(alice, alice)).toEqual([mine.id]);
      // Once: a second call (a redelivered event) marks nothing, and the first time stays.
      const first = (await list(alice)).items.find((row) => row.id === mine.id)?.readAt;
      expect(first).not.toBeNull();
      expect(await mark(alice, alice)).toEqual([]);
      const items = (await list(alice)).items;
      expect(items.find((row) => row.id === mine.id)?.readAt).toEqual(first);
      // Only that kind about that subject: another request's, and the decision, stay unread.
      expect(items.find((row) => row.id === another.id)?.readAt).toBeNull();
      expect(items.find((row) => row.id === decided.id)?.readAt).toBeNull();
      expect((await list(bob)).items.find((row) => row.id === bobs.id)?.readAt).toBeNull();

      const pushed: PrincipalPushEvent[] = [];
      const unsubscribe = subscribeToPrincipalPushEvents(alice, (event) => pushed.push(event));
      try {
        publishNotificationsRead(alice, []);
        publishNotificationsRead(alice, [mine.id]);
      } finally {
        unsubscribe();
      }
      expect(pushed).toEqual([{ type: 'notification.read', ids: [mine.id] }]);
    });

    it('a notification is only ever marked read, once (I-NT4)', async () => {
      const alice = await newPrincipal();
      const row = await insert(alice, taskFailed(alice));
      if (!row) throw new Error('expected a row');
      // The trigger, as the table owner (no RLS in the way).
      const asOwner = (sql: string) => admin((client) => client.query(sql, [row.id]));
      await expect(
        asOwner(`update notifications set data = '{"failureCategory":"other"}' where id = $1`),
      ).rejects.toThrow(/only ever marked read/);
      await expect(
        asOwner('update notifications set recipient_id = gen_random_uuid() where id = $1'),
      ).rejects.toThrow(/only ever marked read/);
      await expect(
        asOwner('update notifications set read_at = null where id = $1'),
      ).rejects.toThrow(/marks notification .* read/);
      await asOwner('update notifications set read_at = now() where id = $1');
      await expect(
        asOwner('update notifications set read_at = now() where id = $1'),
      ).rejects.toThrow(/stays read/);
      // As the recipient, an already-read row matches no update at all.
      const remarked = await inTx(alice, async (client) => {
        const result = await client.query(
          'update notifications set read_at = now() where id = $1',
          [row.id],
        );
        return result.rowCount;
      });
      expect(remarked).toBe(0);
    });

    it('pages newest first by (createdAt, id), every row once, ties included', async () => {
      const alice = await newPrincipal();
      const tieA = randomUUID();
      const tieB = randomUUID();
      const [hiTie, loTie] = tieA > tieB ? [tieA, tieB] : [tieB, tieA];
      const oldest = await insertAt(alice, '2026-12-01T00:00:00.000Z');
      await insertAt(alice, '2026-12-02T00:00:00.000Z', tieA);
      await insertAt(alice, '2026-12-02T00:00:00.000Z', tieB);
      const newest = await insertAt(alice, '2026-12-03T00:00:00.000Z');

      const first = await list(alice, { limit: 2 });
      expect(first.items.map((item) => item.id)).toEqual([newest, hiTie]);
      expect(first.unread).toBe(4);
      expect(first.nextCursor).toBeDefined();
      expect(decodeNotificationCursor(first.nextCursor)).toEqual({
        createdAt: '2026-12-02T00:00:00.000Z',
        id: hiTie,
      });
      const second = await list(alice, { limit: 2, cursor: first.nextCursor });
      expect(second.items.map((item) => item.id)).toEqual([loTie, oldest]);
      expect(second.nextCursor).toBeUndefined();

      // A cursor that does not parse reads as the first page, never an error.
      expect((await list(alice, { limit: 1, cursor: 'not-a-cursor' })).items[0]?.id).toBe(newest);
      // Over the ceiling: 200 rows at most, and the answer says it was cut.
      const capped = await list(alice, { limit: 500 });
      expect(capped.truncated).toBe(true);
      expect(capped.items).toHaveLength(4);
      expect((await list(alice, { limit: 200 })).truncated).toBeUndefined();
    });

    it('filters by unread and by kind; the unread count ignores the filters', async () => {
      const alice = await newPrincipal();
      const failed = await insert(alice, taskFailed(alice));
      const paused = await insert(alice, {
        recipientId: alice,
        kind: 'goal_paused',
        subjectId: randomUUID(),
        data: { pauseReason: 'budget_exhausted', held: false },
        sourceOutboxId: outboxId(),
      });
      if (!failed || !paused) throw new Error('expected rows');
      await inTx(alice, (client) =>
        markNotificationsRead(client, workspaceId, alice, { ids: [failed.id] }),
      );

      const unreadOnly = await list(alice, { unread: true });
      expect(unreadOnly.items.map((item) => item.id)).toEqual([paused.id]);
      expect(unreadOnly.unread).toBe(1);
      const failures = await list(alice, { kinds: ['task_failed'] });
      expect(failures.items.map((item) => item.id)).toEqual([failed.id]);
      expect(failures.items[0]?.readAt).toBeInstanceOf(Date);
      expect(failures.unread).toBe(1);
    });

    it('marks the named ids that are the caller’s and unread; another person’s or a malformed id matches nothing', async () => {
      const alice = await newPrincipal();
      const bob = await newPrincipal();
      const mine = await insert(alice, taskFailed(alice));
      const other = await insert(alice, taskFailed(alice));
      const bobs = await insert(bob, taskFailed(bob));
      if (!mine || !other || !bobs) throw new Error('expected rows');
      const mark = (principalId: string, ids: string[]) =>
        inTx(principalId, (client) =>
          markNotificationsRead(client, workspaceId, principalId, { ids }),
        );

      expect(await mark(alice, [mine.id, mine.id, bobs.id, 'not-a-uuid', randomUUID()])).toEqual({
        marked: 1,
        unread: 1,
      });
      // Repeating it changes nothing; the first readAt stays.
      const readAt = (await list(alice, { kinds: ['task_failed'] })).items.find(
        (item) => item.id === mine.id,
      )?.readAt;
      expect(await mark(alice, [mine.id])).toEqual({ marked: 0, unread: 1 });
      expect(
        (await list(alice)).items.find((item) => item.id === mine.id)?.readAt?.toISOString(),
      ).toBe(readAt?.toISOString());
      // Bob's own is untouched by Alice's call.
      expect((await list(bob)).unread).toBe(1);
      expect(await mark(alice, ['not-a-uuid'])).toEqual({ marked: 0, unread: 1 });
    });

    it('marks every notification up to and including throughId, and none after it', async () => {
      const alice = await newPrincipal();
      const bob = await newPrincipal();
      const oldest = await insertAt(alice, '2026-12-01T00:00:00.000Z');
      const through = await insertAt(alice, '2026-12-02T00:00:00.000Z');
      const newer = await insertAt(alice, '2026-12-03T00:00:00.000Z');
      const bobs = await insertAt(bob, '2026-11-30T00:00:00.000Z');
      const markThrough = (principalId: string, throughId: string) =>
        inTx(principalId, (client) =>
          markNotificationsRead(client, workspaceId, principalId, { throughId }),
        );

      // Someone else's id, or a malformed one, as the bound marks nothing.
      expect(await markThrough(alice, bobs)).toEqual({ marked: 0, unread: 3 });
      expect(await markThrough(alice, 'nope')).toEqual({ marked: 0, unread: 3 });
      expect(await markThrough(alice, through)).toEqual({ marked: 2, unread: 1 });
      const unread = await list(alice, { unread: true });
      expect(unread.items.map((item) => item.id)).toEqual([newer]);
      expect(await markThrough(alice, through)).toEqual({ marked: 0, unread: 1 });
      expect((await list(bob)).unread).toBe(1);
      expect((await list(alice)).items.find((item) => item.id === oldest)?.readAt).not.toBeNull();
    });

    it('a kind this release does not know (left by a later one) is in no read or count', async () => {
      const alice = await newPrincipal();
      const known = await insert(alice, taskFailed(alice));
      if (!known) throw new Error('expected a row');
      // A later release's kind, in one transaction that is rolled back: its own CHECK is dropped
      // only for the length of this test.
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('alter table notifications drop constraint notifications_kind_subject');
        await client.query(
          `insert into notifications
             (workspace_id, recipient_id, kind, subject_type, subject_id, source_outbox_id)
           values ($1, $2, 'task_digest', 'task', $3, $4)`,
          [workspaceId, alice, randomUUID(), outboxId()],
        );
        await client.query("select set_config('app.workspace_id', $1, true)", [workspaceId]);
        await client.query("select set_config('app.principal_id', $1, true)", [alice]);
        await client.query('set local role nexttime_app');
        const page = await listNotifications(client, workspaceId, alice, {});
        expect(page.items.map((item: NotificationRow) => item.kind)).toEqual(['task_failed']);
        expect(page.unread).toBe(1);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });

    it('a workspace daily budget warning is a notification for each active human owner, pushed once committed', async () => {
      const ownerA = await newPrincipal({ role: 'owner' });
      const ownerB = await newPrincipal({ role: 'owner' });
      const disabledOwner = await newPrincipal({ role: 'owner', disabled: true });
      const member = await newPrincipal();
      // Every other test's principals are members: these are the workspace's only owners.
      const pushed: PrincipalPushEvent[] = [];
      const unsubscribe = subscribeToPrincipalPushEvents(ownerA, (event) => pushed.push(event));

      let consumer: ((event: BudgetWarningEvent, meta: OutboxDeliveryMeta) => unknown) | undefined;
      registerBudgetWarningConsumer(
        {
          subscribe: (_type, registered) => {
            consumer = registered;
            return () => {};
          },
        },
        { pool },
      );
      const event: BudgetWarningEvent = {
        type: 'BudgetWarning',
        workspaceId,
        scope: 'workspace_daily',
        budget: 'workspace_daily_cost',
        percent: 80,
      };
      const id = outboxId();
      await consumer?.(event, { outboxId: id, workspaceId });
      await consumer?.(event, { outboxId: id, workspaceId });
      unsubscribe();

      for (const owner of [ownerA, ownerB]) {
        const page = await list(owner, { kinds: ['budget_warning'] });
        expect(page.items).toHaveLength(1);
        expect(toWireNotification(page.items[0] as NotificationRow)).toMatchObject({
          kind: 'budget_warning',
          subject: { type: 'workspace', id: workspaceId },
          data: { budget: 'workspace_daily_cost', percent: 80 },
        });
      }
      for (const nobody of [disabledOwner, member]) {
        expect((await list(nobody)).items).toEqual([]);
      }
      expect(pushed).toEqual([
        expect.objectContaining({
          type: 'notification.created',
          notification: expect.objectContaining({ kind: 'budget_warning' }),
        }),
      ]);

      // An event written before M2 names no budget: it was the token budget.
      await consumer?.(
        { type: 'BudgetWarning', workspaceId, scope: 'workspace_daily', percent: 90 },
        { outboxId: outboxId(), workspaceId },
      );
      const latest = await list(ownerA, { kinds: ['budget_warning'], limit: 1 });
      expect(latest.items[0]?.data).toEqual({ budget: 'workspace_daily_tokens', percent: 90 });
    });
  },
);
