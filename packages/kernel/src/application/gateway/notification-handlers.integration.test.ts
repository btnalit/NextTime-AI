import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type NotificationWire, type Role, getCapability } from '@nexttime/shared';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { insertNotification } from '../linkage/index.js';
import { dispatchCapability } from './dispatch.js';
import { InvalidCapabilityParamsError } from './invalid-params.js';
import type { ResolvedCaller } from './resolve-caller.js';
import { fixtureApiKeyHash } from './traversal-fixture.js';

/**
 * application/gateway/notification-handlers.integration (CB7, C-007): `list_notifications` and
 * `mark_notifications_read` through `dispatchCapability`, as a person in the console calls them —
 * each person reads and marks only their own, the answer holds to the registry's result schema,
 * and a call that names someone else's notification learns nothing about it. The store's own rules
 * (paging, the trigger, dedupe) are `application/linkage/notifications.integration.test.ts`.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

interface Page {
  readonly items: NotificationWire[];
  readonly nextCursor?: string;
  readonly unread: number;
}

describe.runIf(DATABASE_URL !== undefined)(
  'list_notifications / mark_notifications_read (integration)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let ownerId: string;
    let memberId: string;
    let nextOutboxId = 8_000_000_000 + Math.floor(Math.random() * 1_000_000);

    function humanCaller(principalId: string, role: Role): ResolvedCaller {
      return {
        channel: 'human',
        apiKeyHash: fixtureApiKeyHash(principalId),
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

    async function insertPrincipal(role: Role): Promise<string> {
      const id = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: id },
        (client) =>
          client.query(
            `insert into principals (workspace_id, id, kind, role, display_name, api_key_hash)
             values ($1, $2, 'human', $3, 'p', $4)`,
            [workspaceId, id, role, fixtureApiKeyHash(id)],
          ),
        { skipRoleSwitch: true },
      );
      return id;
    }

    async function notify(recipientId: string): Promise<string> {
      nextOutboxId += 1;
      const row = await withWorkspace(pool, { workspaceId, principalId: recipientId }, (client) =>
        insertNotification(client, workspaceId, {
          recipientId,
          kind: 'goal_paused',
          subjectId: randomUUID(),
          data: { pauseReason: 'no_progress', held: false },
          sourceOutboxId: String(nextOutboxId),
        }),
      );
      if (!row) throw new Error('expected a notification');
      return row.id;
    }

    const list = async (principalId: string, role: Role, params: Record<string, unknown> = {}) =>
      (await dispatchCapability(
        { pool },
        humanCaller(principalId, role),
        'list_notifications',
        params,
      )) as Page;

    const mark = (principalId: string, role: Role, params: Record<string, unknown>) =>
      dispatchCapability(
        { pool },
        humanCaller(principalId, role),
        'mark_notifications_read',
        params,
      );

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
            'cb7-notification-handlers',
          ]),
        { skipRoleSwitch: true },
      );
      ownerId = await insertPrincipal('owner');
      memberId = await insertPrincipal('member');
    });

    afterAll(async () => {
      await pool.end();
    });

    it('lists the caller’s own notifications, newest first, in the registry’s result shape', async () => {
      const first = await notify(memberId);
      const second = await notify(memberId);
      const ownersOwn = await notify(ownerId);

      const page = await list(memberId, 'member');
      expect(getCapability('list_notifications')?.resultSchema?.parse(page)).toEqual(page);
      expect(page.items.map((item) => item.id).sort()).toEqual([first, second].sort());
      expect(page.unread).toBe(2);
      expect(page.items[0]).toMatchObject({
        kind: 'goal_paused',
        subject: { type: 'goal_run' },
        data: { pauseReason: 'no_progress', held: false },
        readAt: null,
      });
      // An owner reads no one's notifications but their own either.
      expect((await list(ownerId, 'owner')).items.map((item) => item.id)).toEqual([ownersOwn]);

      // One kind, as a single value; a kind the caller has none of.
      expect((await list(memberId, 'member', { kind: 'goal_paused' })).items).toHaveLength(2);
      expect((await list(memberId, 'member', { kind: ['task_failed'] })).items).toEqual([]);
      // Paging: a cursor carries on where the page ended.
      const firstPage = await list(memberId, 'member', { limit: 1 });
      const nextPage = await list(memberId, 'member', { limit: 1, cursor: firstPage.nextCursor });
      expect([...firstPage.items, ...nextPage.items].map((item) => item.id).sort()).toEqual(
        [first, second].sort(),
      );
    });

    it('marks only the caller’s own; someone else’s id is ignored, not refused', async () => {
      const mine = await notify(memberId);
      const theirs = await notify(ownerId);
      const before = (await list(memberId, 'member')).unread;

      const marked = await mark(memberId, 'member', { ids: [mine, theirs] });
      expect(getCapability('mark_notifications_read')?.resultSchema?.parse(marked)).toEqual(marked);
      expect(marked).toEqual({ marked: 1, unread: before - 1 });
      expect(
        (await list(ownerId, 'owner')).items.find((item) => item.id === theirs)?.readAt,
      ).toBeNull();
      expect(
        (await list(memberId, 'member')).items.find((item) => item.id === mine)?.readAt,
      ).toEqual(expect.any(String));

      // "Mark all read" up to the newest the caller has seen.
      const newest = (await list(memberId, 'member', { limit: 1 })).items[0]?.id;
      expect(await mark(memberId, 'member', { throughId: newest })).toEqual({
        marked: before - 1,
        unread: 0,
      });
      expect((await list(memberId, 'member', { unread: true })).items).toEqual([]);
    });

    it('refuses params that name both ids and throughId, or neither', async () => {
      await expect(mark(memberId, 'member', {})).rejects.toBeInstanceOf(
        InvalidCapabilityParamsError,
      );
      await expect(
        mark(memberId, 'member', { ids: [randomUUID()], throughId: randomUUID() }),
      ).rejects.toBeInstanceOf(InvalidCapabilityParamsError);
    });
  },
);
