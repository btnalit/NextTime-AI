import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ATTACHMENT_EDGES, ATTACHMENT_STATUS_VALUES } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { newChat } from '../chat/index.js';

/**
 * application/attachment — attachment-schema.integration (C-005 AT1, migrations/core/0067): what
 * the database holds an attachment to, written as `nexttime_app`, the role every kernel path uses.
 * The edge set equals the shared Attachment machine pair by pair; an attachment is created
 * processing (screening), moves along an edge only, keeps its Chat, uploader and file, is final
 * once ended, is screened before it is parsed, and keeps what reading it found. The content and
 * the text read from it are their uploader's alone (I-AT1): nobody else reads, writes or deletes
 * them — a workspace owner sees the metadata, never the content. Ending an attachment releases its
 * text, and its content unless another live attachment of the same uploader names it (I-AT7). The
 * bytes held are counted for the transaction's own workspace only (I-AT10).
 *
 * Gated on `DATABASE_URL`.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const SUMMARY = {
  chars: 6,
  lines: 1,
  pages: null,
  sheets: null,
  rows: null,
  width: null,
  height: null,
  ocr: false,
};

describe.runIf(DATABASE_URL !== undefined)(
  'application/attachment — attachments, attachment_contents, attachment_segments (C-005 AT1, integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let otherWorkspaceId: string;
    const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID() };
    const otherOwnerId = randomUUID();

    /** As `nexttime_app` under the workspace's RLS, as `principalId`. */
    const asApp = <T>(principalId: string, fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId }, fn);
    const sqlAs = (principalId: string, text: string, params: readonly unknown[] = []) =>
      asApp(principalId, (client) => client.query(text, [...params]));
    /** As the pool's own login, outside RLS — what the test reads back. */
    const raw = (text: string, params: readonly unknown[] = []) => pool.query(text, [...params]);

    const fingerprintOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

    async function chatOf(principalId: string, visibility: 'private' | 'workspace' = 'private') {
      return asApp(principalId, async (client) => {
        const chat = await newChat(client, workspaceId, principalId, { title: 'files' });
        if (visibility === 'workspace') {
          await client.query(
            "update chats set visibility = 'workspace' where workspace_id = $1 and id = $2",
            [workspaceId, chat.id],
          );
        }
        return chat.id;
      });
    }

    /** An attachment of `uploader`'s in `chatId`, written as the upload writes one (its content
     *  stored unless the uploader holds it already), then moved to `status`. */
    async function attachment(
      uploader: string,
      chatId: string,
      options: { readonly text?: string; readonly status?: 'processing' | 'ready' } = {},
    ): Promise<{ id: string; fingerprint: string }> {
      const bytes = Buffer.from(options.text ?? `hello ${randomUUID()}`, 'utf8');
      const fingerprint = fingerprintOf(bytes);
      return asApp(uploader, async (client) => {
        await client.query(
          `insert into attachment_contents (workspace_id, owner_id, fingerprint, size_bytes, bytes)
           values ($1, $2, $3, $4, $5) on conflict do nothing`,
          [workspaceId, uploader, fingerprint, bytes.length, bytes],
        );
        const inserted = await client.query<{ id: string }>(
          `insert into attachments (workspace_id, chat_id, uploaded_by, filename, category,
             media_type, size_bytes, fingerprint, status, stage)
           values ($1, $2, $3, 'notes.txt', 'text', 'text/plain', $4, $5, 'processing', 'screening')
           returning id`,
          [workspaceId, chatId, uploader, bytes.length, fingerprint],
        );
        const id = inserted.rows[0]?.id as string;
        if ((options.status ?? 'ready') === 'ready') {
          await client.query(
            `update attachments set status = 'ready', stage = null, summary = $3
              where workspace_id = $1 and id = $2`,
            [workspaceId, id, SUMMARY],
          );
        }
        return { id, fingerprint };
      });
    }

    const contentRows = async (owner: string, fingerprint: string) =>
      (
        await raw(
          `select count(*)::int as n from attachment_contents
            where workspace_id = $1 and owner_id = $2 and fingerprint = $3`,
          [workspaceId, owner, fingerprint],
        )
      ).rows[0]?.n as number;

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      workspaceId = randomUUID();
      otherWorkspaceId = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: ids.owner },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2), ($3, $4)', [
            workspaceId,
            'at1-attachment-schema',
            otherWorkspaceId,
            'at1-attachment-schema-other',
          ]);
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'human', 'owner', 'owner'), ($1, $3, 'human', 'member', 'alice'),
                    ($1, $4, 'human', 'member', 'bob'), ($5, $6, 'human', 'owner', 'other')`,
            [workspaceId, ids.owner, ids.alice, ids.bob, otherWorkspaceId, otherOwnerId],
          );
        },
        { skipRoleSwitch: true },
      );
    });

    afterAll(async () => {
      await pool.end();
    });

    it('the edge set equals the shared Attachment machine, every (from, to) pair', async () => {
      const result = await sqlAs(
        ids.owner,
        `select f, t, attachment_transition_allowed(f, t) as allowed
           from unnest($1::text[]) as f cross join unnest($1::text[]) as t`,
        [[...ATTACHMENT_STATUS_VALUES]],
      );
      const legal = new Set(ATTACHMENT_EDGES.map((edge) => `${edge.from}->${edge.to}`));
      expect(result.rows).toHaveLength(ATTACHMENT_STATUS_VALUES.length ** 2);
      for (const row of result.rows as { f: string; t: string; allowed: boolean }[]) {
        expect(row.allowed, `${row.f}->${row.t}`).toBe(legal.has(`${row.f}->${row.t}`));
      }
    });

    describe('attachments', () => {
      it('is created processing (screening), never in another status', async () => {
        const chatId = await chatOf(ids.alice);
        const fingerprint = fingerprintOf(Buffer.from('x'));
        await expect(
          sqlAs(
            ids.alice,
            `insert into attachments (workspace_id, chat_id, uploaded_by, filename, category,
               media_type, size_bytes, fingerprint, status, summary)
             values ($1, $2, $3, 'a.txt', 'text', 'text/plain', 1, $4, 'ready', $5)`,
            [workspaceId, chatId, ids.alice, fingerprint, SUMMARY],
          ),
        ).rejects.toThrow(/created processing \(screening\), not ready/);
        await expect(
          sqlAs(
            ids.alice,
            `insert into attachments (workspace_id, chat_id, uploaded_by, filename, category,
               media_type, size_bytes, fingerprint, status, stage)
             values ($1, $2, $3, 'a.txt', 'text', 'text/plain', 1, $4, 'processing', 'parsing')`,
            [workspaceId, chatId, ids.alice, fingerprint],
          ),
        ).rejects.toThrow(/created processing \(screening\), not processing \(parsing\)/);
      });

      it('takes only a file name with no control character and no path separator', async () => {
        const chatId = await chatOf(ids.alice);
        for (const filename of ['', 'a/b.txt', 'a\\b.txt', 'a\nb.txt', 'x'.repeat(256)]) {
          await expect(
            sqlAs(
              ids.alice,
              `insert into attachments (workspace_id, chat_id, uploaded_by, filename, category,
                 media_type, size_bytes, fingerprint, status, stage)
               values ($1, $2, $3, $4, 'text', 'text/plain', 1, $5, 'processing', 'screening')`,
              [workspaceId, chatId, ids.alice, filename, fingerprintOf(Buffer.from('x'))],
            ),
            JSON.stringify(filename),
          ).rejects.toThrow(/attachments_filename_check/);
        }
      });

      it('moves along an edge only, and keeps its Chat, uploader, file and creation time', async () => {
        const chatId = await chatOf(ids.alice);
        const { id } = await attachment(ids.alice, chatId);
        await expect(
          sqlAs(
            ids.alice,
            `update attachments set status = 'processing', stage = 'screening'
              where workspace_id = $1 and id = $2`,
            [workspaceId, id],
          ),
        ).rejects.toThrow(/illegal transition ready -> processing/);
        await expect(
          sqlAs(
            ids.alice,
            `update attachments set status = 'failed', error_code = 'parse_failed'
              where workspace_id = $1 and id = $2`,
            [workspaceId, id],
          ),
        ).rejects.toThrow(/illegal transition ready -> failed/);
        for (const change of [
          "filename = 'other.txt'",
          'size_bytes = size_bytes + 1',
          `fingerprint = '${'0'.repeat(64)}'`,
          "created_at = created_at - interval '1 day'",
        ]) {
          await expect(
            sqlAs(
              ids.alice,
              `update attachments set ${change} where workspace_id = $1 and id = $2`,
              [workspaceId, id],
            ),
            change,
          ).rejects.toThrow(/keeps its Chat, uploader, file and creation time/);
        }
        const processing = await attachment(ids.alice, chatId, { status: 'processing' });
        await expect(
          sqlAs(
            ids.alice,
            `update attachments set status = 'removed', stage = null, removed_at = now(),
                    removed_by = uploaded_by
              where workspace_id = $1 and id = $2`,
            [workspaceId, processing.id],
          ),
        ).rejects.toThrow(/illegal transition processing -> removed/);
      });

      it('is screened before it is parsed, and keeps what reading it found', async () => {
        const chatId = await chatOf(ids.alice);
        const { id } = await attachment(ids.alice, chatId, { status: 'processing' });
        await sqlAs(
          ids.alice,
          "update attachments set stage = 'parsing' where workspace_id = $1 and id = $2",
          [workspaceId, id],
        );
        await expect(
          sqlAs(
            ids.alice,
            "update attachments set stage = 'screening' where workspace_id = $1 and id = $2",
            [workspaceId, id],
          ),
        ).rejects.toThrow(/was screened already/);
        await sqlAs(
          ids.alice,
          `update attachments set status = 'ready', stage = null, summary = $3
            where workspace_id = $1 and id = $2`,
          [workspaceId, id, SUMMARY],
        );
        await expect(
          sqlAs(
            ids.alice,
            'update attachments set summary = $3 where workspace_id = $1 and id = $2',
            [workspaceId, id, { ...SUMMARY, chars: 7 }],
          ),
        ).rejects.toThrow(/is written once/);
      });

      it('is final once ended: nothing changes but its update time', async () => {
        const chatId = await chatOf(ids.alice);
        const { id } = await attachment(ids.alice, chatId);
        await sqlAs(
          ids.alice,
          `update attachments set status = 'removed', removed_at = now(), removed_by = uploaded_by
            where workspace_id = $1 and id = $2`,
          [workspaceId, id],
        );
        await expect(
          sqlAs(
            ids.alice,
            "update attachments set status = 'ready', removed_at = null, removed_by = null where workspace_id = $1 and id = $2",
            [workspaceId, id],
          ),
        ).rejects.toThrow(/is removed and final/);
        await expect(
          sqlAs(
            ids.alice,
            'update attachments set removed_at = now() where workspace_id = $1 and id = $2',
            [workspaceId, id],
          ),
        ).rejects.toThrow(/is removed and final/);
      });

      // #1731 (credentials seat): the change policy lets a workspace owner update a member's
      // attachment — for removing it. The guard keeps it to that: a ready one, removed as
      // themselves, nothing else changed with it; leaving processing (I-AT5) stays the uploader's.
      it('anyone but its uploader only removes it while it is ready, as themselves, and changes nothing else', async () => {
        const chatId = await chatOf(ids.alice);
        const processing = await attachment(ids.alice, chatId, { status: 'processing' });
        for (const set of [
          `status = 'ready', stage = null, summary = '${JSON.stringify(SUMMARY)}'`,
          "stage = 'parsing'",
          "status = 'rejected', stage = null, error_code = 'encrypted'",
        ]) {
          await expect(
            sqlAs(ids.owner, `update attachments set ${set} where workspace_id = $1 and id = $2`, [
              workspaceId,
              processing.id,
            ]),
            set,
          ).rejects.toThrow(/only its uploader changes attachment/);
        }
        const ready = await attachment(ids.alice, chatId);
        for (const set of [
          // As someone else.
          `status = 'removed', removed_at = now(), removed_by = '${ids.alice}'`,
          // With a message carrying it.
          `status = 'removed', removed_at = now(), removed_by = '${ids.owner}', message_id = '${randomUUID()}'`,
          "status = 'expired', removed_at = now()",
        ]) {
          await expect(
            sqlAs(ids.owner, `update attachments set ${set} where workspace_id = $1 and id = $2`, [
              workspaceId,
              ready.id,
            ]),
            set,
          ).rejects.toThrow(/only its uploader changes attachment/);
        }
        const removed = await sqlAs(
          ids.owner,
          `update attachments set status = 'removed', removed_at = now(), removed_by = $3
            where workspace_id = $1 and id = $2 returning status, removed_by`,
          [workspaceId, ready.id, ids.owner],
        );
        expect(removed.rows).toEqual([{ status: 'removed', removed_by: ids.owner }]);
        // Its uploader still moves it along every edge (the processing runs as them).
        await sqlAs(
          ids.alice,
          `update attachments set status = 'ready', stage = null, summary = $3
            where workspace_id = $1 and id = $2`,
          [workspaceId, processing.id, SUMMARY],
        );
      });

      it('keeps its creation time to whole milliseconds', async () => {
        const chatId = await chatOf(ids.alice);
        await expect(
          sqlAs(
            ids.alice,
            `insert into attachments (workspace_id, chat_id, uploaded_by, filename, category,
               media_type, size_bytes, fingerprint, status, stage, created_at)
             values ($1, $2, $3, 'a.txt', 'text', 'text/plain', 1, $4, 'processing', 'screening',
                     '2026-12-05T00:00:00.000123Z')`,
            [workspaceId, chatId, ids.alice, fingerprintOf(Buffer.from('x'))],
          ),
        ).rejects.toThrow(/attachments_created_at_check/);
      });
    });

    describe('who reads and writes what (I-AT1)', () => {
      it("an upload is its own, into a Chat of its own — not into someone else's", async () => {
        const bobsChat = await chatOf(ids.bob, 'workspace');
        await expect(
          sqlAs(
            ids.alice,
            `insert into attachments (workspace_id, chat_id, uploaded_by, filename, category,
               media_type, size_bytes, fingerprint, status, stage)
             values ($1, $2, $3, 'a.txt', 'text', 'text/plain', 1, $4, 'processing', 'screening')`,
            [workspaceId, bobsChat, ids.alice, fingerprintOf(Buffer.from('x'))],
          ),
        ).rejects.toThrow(/row-level security/);
        const alicesChat = await chatOf(ids.alice);
        await expect(
          sqlAs(
            ids.alice,
            `insert into attachments (workspace_id, chat_id, uploaded_by, filename, category,
               media_type, size_bytes, fingerprint, status, stage)
             values ($1, $2, $3, 'a.txt', 'text', 'text/plain', 1, $4, 'processing', 'screening')`,
            [workspaceId, alicesChat, ids.bob, fingerprintOf(Buffer.from('x'))],
          ),
        ).rejects.toThrow(/row-level security/);
      });

      it("content is stored under its own uploader only, and never changed or deleted by the app's role", async () => {
        const bytes = Buffer.from('mine');
        await expect(
          sqlAs(
            ids.alice,
            `insert into attachment_contents (workspace_id, owner_id, fingerprint, size_bytes, bytes)
             values ($1, $2, $3, $4, $5)`,
            [workspaceId, ids.bob, fingerprintOf(bytes), bytes.length, bytes],
          ),
        ).rejects.toThrow(/row-level security/);
        const chatId = await chatOf(ids.alice);
        const { fingerprint } = await attachment(ids.alice, chatId, { text: 'kept' });
        await expect(
          sqlAs(
            ids.alice,
            'delete from attachment_contents where workspace_id = $1 and fingerprint = $2',
            [workspaceId, fingerprint],
          ),
        ).rejects.toThrow(/permission denied/);
        await expect(
          sqlAs(
            ids.alice,
            "update attachment_contents set bytes = 'x' where workspace_id = $1 and fingerprint = $2",
            [workspaceId, fingerprint],
          ),
        ).rejects.toThrow(/permission denied/);
        await expect(
          sqlAs(ids.owner, 'delete from attachments where workspace_id = $1', [workspaceId]),
        ).rejects.toThrow(/permission denied/);
      });

      it("the metadata: its uploader, whoever may read its Chat and a workspace owner; the content and text: its uploader's alone", async () => {
        const privateChat = await chatOf(ids.alice);
        const sharedChat = await chatOf(ids.alice, 'workspace');
        const inPrivate = await attachment(ids.alice, privateChat);
        const inShared = await attachment(ids.alice, sharedChat);
        await asApp(ids.alice, (client) =>
          client.query(
            `insert into attachment_segments (workspace_id, attachment_id, seq, owner_id, locator, text)
             values ($1, $2, 0, $3, $4, 'hello')`,
            [workspaceId, inShared.id, ids.alice, { kind: 'lines', from: 1, to: 1 }],
          ),
        );

        const seen = async (who: string) =>
          (
            await sqlAs(
              who,
              'select id from attachments where workspace_id = $1 and id = any($2::uuid[])',
              [workspaceId, [inPrivate.id, inShared.id]],
            )
          ).rows
            .map((row) => row.id as string)
            .sort();
        const contents = async (who: string) =>
          (
            await sqlAs(
              who,
              'select fingerprint from attachment_contents where workspace_id = $1 and fingerprint = any($2::text[])',
              [workspaceId, [inPrivate.fingerprint, inShared.fingerprint]],
            )
          ).rowCount;
        const segments = async (who: string) =>
          (
            await sqlAs(
              who,
              'select 1 from attachment_segments where workspace_id = $1 and attachment_id = $2',
              [workspaceId, inShared.id],
            )
          ).rowCount;

        expect(await seen(ids.alice)).toEqual([inPrivate.id, inShared.id].sort());
        expect(await seen(ids.owner)).toEqual([inPrivate.id, inShared.id].sort());
        expect(await seen(ids.bob)).toEqual([inShared.id]);
        expect(await contents(ids.alice)).toBe(2);
        expect(await contents(ids.owner)).toBe(0);
        expect(await contents(ids.bob)).toBe(0);
        expect(await segments(ids.alice)).toBe(1);
        expect(await segments(ids.owner)).toBe(0);
        expect(await segments(ids.bob)).toBe(0);

        // Another workspace, its own owner: nothing of this one.
        const other = await withWorkspace(
          pool,
          { workspaceId: otherWorkspaceId, principalId: otherOwnerId },
          async (client) => ({
            attachments: (
              await client.query('select 1 from attachments where id = any($1::uuid[])', [
                [inPrivate.id, inShared.id],
              ])
            ).rowCount,
            contents: (await client.query('select 1 from attachment_contents')).rowCount,
            readable: (
              await client.query('select attachment_chat_readable($1, $2) as readable', [
                workspaceId,
                sharedChat,
              ])
            ).rows[0]?.readable,
          }),
        );
        expect(other).toEqual({ attachments: 0, contents: 0, readable: false });
      });

      it('a text read from an attachment is written under its uploader only', async () => {
        const chatId = await chatOf(ids.alice);
        const { id } = await attachment(ids.alice, chatId);
        await expect(
          sqlAs(
            ids.owner,
            `insert into attachment_segments (workspace_id, attachment_id, seq, owner_id, locator, text)
             values ($1, $2, 0, $3, '{}', 'x')`,
            [workspaceId, id, ids.owner],
          ),
        ).rejects.toThrow(/row-level security/);
        await expect(
          sqlAs(
            ids.owner,
            `insert into attachment_segments (workspace_id, attachment_id, seq, owner_id, locator, text)
             values ($1, $2, 0, $3, '{}', 'x')`,
            [workspaceId, id, ids.alice],
          ),
        ).rejects.toThrow(/row-level security/);
      });

      it("a change is its uploader's or a workspace owner's — not another member's", async () => {
        const chatId = await chatOf(ids.alice, 'workspace');
        const { id } = await attachment(ids.alice, chatId);
        const changed = await sqlAs(
          ids.bob,
          `update attachments set status = 'removed', removed_at = now(), removed_by = $3
            where workspace_id = $1 and id = $2`,
          [workspaceId, id, ids.bob],
        );
        expect(changed.rowCount).toBe(0);
        const byOwner = await sqlAs(
          ids.owner,
          `update attachments set status = 'removed', removed_at = now(), removed_by = $3
            where workspace_id = $1 and id = $2`,
          [workspaceId, id, ids.owner],
        );
        expect(byOwner.rowCount).toBe(1);
      });
    });

    describe('ending an attachment releases what it holds (I-AT7)', () => {
      it.each(['removed', 'expired', 'rejected', 'failed'] as const)(
        '→ %s: its text and its content go in the same transaction',
        async (status) => {
          const chatId = await chatOf(ids.alice);
          const { id, fingerprint } = await attachment(ids.alice, chatId, {
            status: status === 'removed' || status === 'expired' ? 'ready' : 'processing',
          });
          await asApp(ids.alice, (client) =>
            client.query(
              `insert into attachment_segments (workspace_id, attachment_id, seq, owner_id, locator, text)
               values ($1, $2, 0, $3, '{}', 'hello')`,
              [workspaceId, id, ids.alice],
            ),
          );
          const set = {
            removed: `status = 'removed', removed_at = now(), removed_by = '${ids.owner}'`,
            expired: "status = 'expired', removed_at = now()",
            rejected: "status = 'rejected', stage = null, error_code = 'encrypted'",
            failed: "status = 'failed', stage = null, error_code = 'parse_failed'",
          }[status];
          // Removed by a workspace owner, who can see neither row it deletes.
          await sqlAs(
            status === 'removed' ? ids.owner : ids.alice,
            `update attachments set ${set} where workspace_id = $1 and id = $2`,
            [workspaceId, id],
          );
          expect(await contentRows(ids.alice, fingerprint)).toBe(0);
          const left = await raw(
            'select count(*)::int as n from attachment_segments where workspace_id = $1 and attachment_id = $2',
            [workspaceId, id],
          );
          expect(left.rows[0]?.n).toBe(0);
        },
      );

      it('the content stays while another live attachment of the same uploader names it — and goes with the last', async () => {
        const first = await attachment(ids.alice, await chatOf(ids.alice), { text: 'twice' });
        const second = await attachment(ids.alice, await chatOf(ids.alice), { text: 'twice' });
        expect(second.fingerprint).toBe(first.fingerprint);
        await sqlAs(
          ids.alice,
          `update attachments set status = 'removed', removed_at = now(), removed_by = uploaded_by
            where workspace_id = $1 and id = $2`,
          [workspaceId, first.id],
        );
        expect(await contentRows(ids.alice, first.fingerprint)).toBe(1);
        await sqlAs(
          ids.alice,
          `update attachments set status = 'removed', removed_at = now(), removed_by = uploaded_by
            where workspace_id = $1 and id = $2`,
          [workspaceId, second.id],
        );
        expect(await contentRows(ids.alice, first.fingerprint)).toBe(0);
      });

      it('a sibling still being checked holds the content too: removing the ready one keeps it for that one', async () => {
        // The same file, ready in one chat and still being checked in another (AT2 makes the
        // second ready later — and then it needs its bytes).
        const readyOne = await attachment(ids.alice, await chatOf(ids.alice), { text: 'checked' });
        const checking = await attachment(ids.alice, await chatOf(ids.alice), {
          text: 'checked',
          status: 'processing',
        });
        expect(checking.fingerprint).toBe(readyOne.fingerprint);
        await sqlAs(
          ids.alice,
          `update attachments set status = 'removed', removed_at = now(), removed_by = uploaded_by
            where workspace_id = $1 and id = $2`,
          [workspaceId, readyOne.id],
        );
        expect(await contentRows(ids.alice, readyOne.fingerprint)).toBe(1);
        // Refused once checked, it lets go of the content.
        await sqlAs(
          ids.alice,
          `update attachments set status = 'rejected', stage = null, error_code = 'encrypted'
            where workspace_id = $1 and id = $2`,
          [workspaceId, checking.id],
        );
        expect(await contentRows(ids.alice, readyOne.fingerprint)).toBe(0);
      });

      it("one person's copy of the same content is not another's: each is released on its own", async () => {
        const alices = await attachment(ids.alice, await chatOf(ids.alice), { text: 'shared' });
        const bobs = await attachment(ids.bob, await chatOf(ids.bob), { text: 'shared' });
        expect(bobs.fingerprint).toBe(alices.fingerprint);
        await sqlAs(
          ids.alice,
          `update attachments set status = 'removed', removed_at = now(), removed_by = uploaded_by
            where workspace_id = $1 and id = $2`,
          [workspaceId, alices.id],
        );
        expect(await contentRows(ids.alice, alices.fingerprint)).toBe(0);
        expect(await contentRows(ids.bob, bobs.fingerprint)).toBe(1);
      });
    });

    describe('the bytes held (I-AT10)', () => {
      it("counts every stored content of the workspace once, whoever's — for its own workspace only", async () => {
        const total = async () =>
          Number(
            (
              await raw(
                'select coalesce(sum(size_bytes), 0)::bigint as n from attachment_contents where workspace_id = $1',
                [workspaceId],
              )
            ).rows[0]?.n,
          );
        await attachment(ids.bob, await chatOf(ids.bob), { text: 'bob holds this' });
        const asBob = await sqlAs(ids.bob, 'select attachment_workspace_bytes($1) as n', [
          workspaceId,
        ]);
        const asAlice = await sqlAs(ids.alice, 'select attachment_workspace_bytes($1) as n', [
          workspaceId,
        ]);
        expect(Number(asBob.rows[0]?.n)).toBe(await total());
        expect(Number(asAlice.rows[0]?.n)).toBe(await total());
        await expect(
          withWorkspace(
            pool,
            { workspaceId: otherWorkspaceId, principalId: otherOwnerId },
            (client) => client.query('select attachment_workspace_bytes($1)', [workspaceId]),
          ),
        ).rejects.toMatchObject({ code: '42501' });
      });
    });
  },
);
