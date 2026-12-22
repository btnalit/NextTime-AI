import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { newChat } from '../chat/index.js';

/**
 * application/attachment — attachment-units-schema.integration (C-005 AT4c, migrations/core/0069):
 * what the database holds a document's, table's or PDF's reading to, written as `nexttime_app`.
 * Why a file could not be read is kept only with `parse_failed`; how often it was handed to the
 * parser starts at 0, is counted only for the three categories the parser reads, changes only
 * while the attachment stays processing, and both are final once it ended. A PDF's pages and a
 * table's worksheets (`attachment_units`) are written by the uploader alone, to their own
 * attachment while it is processing, of the kind its category has; read by the uploader alone — a
 * worksheet's name is content (I-AP5); and released with the segments when it ends (I-AT7).
 *
 * Gated on `DATABASE_URL`.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const SUMMARY = {
  chars: 6,
  lines: 2,
  pages: 2,
  sheets: null,
  rows: null,
  width: null,
  height: null,
  ocr: false,
};

type Category = 'text' | 'pdf' | 'table' | 'document';

describe.runIf(DATABASE_URL !== undefined)(
  'application/attachment — attachment_units, error_reason, parse_attempts (C-005 AT4c, integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID() };

    const asApp = <T>(principalId: string, fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId }, fn);
    const sqlAs = (principalId: string, text: string, params: readonly unknown[] = []) =>
      asApp(principalId, (client) => client.query(text, [...params]));
    const raw = (text: string, params: readonly unknown[] = []) => pool.query(text, [...params]);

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

    /** A `processing` attachment of `uploader`'s in `chatId`, as the upload writes one. */
    async function attachment(uploader: string, chatId: string, category: Category = 'pdf') {
      const bytes = Buffer.from(`file ${randomUUID()}`, 'utf8');
      const fingerprint = createHash('sha256').update(bytes).digest('hex');
      return asApp(uploader, async (client) => {
        await client.query(
          `insert into attachment_contents (workspace_id, owner_id, fingerprint, size_bytes, bytes)
           values ($1, $2, $3, $4, $5)`,
          [workspaceId, uploader, fingerprint, bytes.length, bytes],
        );
        const inserted = await client.query<{ id: string }>(
          `insert into attachments (workspace_id, chat_id, uploaded_by, filename, category,
             media_type, size_bytes, fingerprint, status, stage)
           values ($1, $2, $3, 'f', $4, 'application/octet-stream', $5, $6, 'processing',
                   'screening')
           returning id`,
          [workspaceId, chatId, uploader, category, bytes.length, fingerprint],
        );
        return inserted.rows[0]?.id as string;
      });
    }

    const update = (principalId: string, id: string, set: string, params: unknown[] = []) =>
      sqlAs(principalId, `update attachments set ${set} where workspace_id = $1 and id = $2`, [
        workspaceId,
        id,
        ...params,
      ]);

    const unit = (
      principalId: string,
      attachmentId: string,
      values: {
        ordinal?: number;
        owner?: string;
        kind?: string;
        name?: string | null;
        firstLine?: number;
        lineCount?: number;
      } = {},
    ) =>
      sqlAs(
        principalId,
        `insert into attachment_units
           (workspace_id, attachment_id, ordinal, owner_id, kind, name, first_line, line_count)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          workspaceId,
          attachmentId,
          values.ordinal ?? 1,
          values.owner ?? principalId,
          values.kind ?? 'page',
          values.name === undefined ? null : values.name,
          values.firstLine ?? 1,
          values.lineCount ?? 1,
        ],
      );

    const unitRows = async (attachmentId: string) =>
      (
        await raw(
          `select ordinal, kind, name from attachment_units
            where workspace_id = $1 and attachment_id = $2 order by ordinal`,
          [workspaceId, attachmentId],
        )
      ).rows;

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      workspaceId = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: ids.owner },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2)', [
            workspaceId,
            'at4c-attachment-units',
          ]);
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'human', 'owner', 'owner'), ($1, $3, 'human', 'member', 'alice'),
                    ($1, $4, 'human', 'member', 'bob')`,
            [workspaceId, ids.owner, ids.alice, ids.bob],
          );
        },
        { skipRoleSwitch: true },
      );
    });

    afterAll(async () => {
      await pool.end();
    });

    describe('why a file could not be read (error_reason)', () => {
      it('is kept only with parse_failed, and only as one of the four reasons', async () => {
        const chatId = await chatOf(ids.alice);
        const failed = await attachment(ids.alice, chatId);
        await update(
          ids.alice,
          failed,
          "status = 'failed', stage = null, error_code = 'parse_failed', error_reason = 'over_limit'",
        );
        expect(
          (
            await raw('select error_reason from attachments where workspace_id = $1 and id = $2', [
              workspaceId,
              failed,
            ])
          ).rows,
        ).toEqual([{ error_reason: 'over_limit' }]);

        const rejected = await attachment(ids.alice, chatId);
        await expect(
          update(
            ids.alice,
            rejected,
            "status = 'rejected', stage = null, error_code = 'encrypted', error_reason = 'damaged'",
          ),
        ).rejects.toThrow(/attachments_reason_when_parse_failed/);
        await expect(
          update(
            ids.alice,
            rejected,
            "status = 'failed', stage = null, error_code = 'parse_failed', error_reason = 'broken'",
          ),
        ).rejects.toThrow(/attachments_error_reason_values/);
        // A failure with no reason the platform knows keeps none.
        await update(
          ids.alice,
          rejected,
          "status = 'failed', stage = null, error_code = 'parse_failed'",
        );
      });

      it('is final once the attachment ended', async () => {
        const chatId = await chatOf(ids.alice);
        const id = await attachment(ids.alice, chatId);
        await update(
          ids.alice,
          id,
          "status = 'failed', stage = null, error_code = 'parse_failed', error_reason = 'timed_out'",
        );
        for (const set of ["error_reason = 'damaged'", 'error_reason = null']) {
          await expect(update(ids.alice, id, set), set).rejects.toThrow(/is failed and final/);
        }
      });
    });

    describe('how often a file was handed to the parser (parse_attempts)', () => {
      it('starts at 0', async () => {
        const chatId = await chatOf(ids.alice);
        await expect(
          sqlAs(
            ids.alice,
            `insert into attachments (workspace_id, chat_id, uploaded_by, filename, category,
               media_type, size_bytes, fingerprint, status, stage, parse_attempts)
             values ($1, $2, $3, 'f.pdf', 'pdf', 'application/pdf', 1, $4, 'processing',
                     'screening', 1)`,
            [workspaceId, chatId, ids.alice, 'a'.repeat(64)],
          ),
        ).rejects.toThrow(/handed to the parser 0 times, not 1/);
      });

      it('goes up and back down while the attachment stays processing, never below 0', async () => {
        const chatId = await chatOf(ids.alice);
        const id = await attachment(ids.alice, chatId);
        await update(ids.alice, id, "stage = 'parsing', parse_attempts = parse_attempts + 1");
        await update(ids.alice, id, 'parse_attempts = parse_attempts + 1');
        await update(ids.alice, id, 'parse_attempts = parse_attempts - 1');
        await update(ids.alice, id, 'parse_attempts = parse_attempts - 1');
        await expect(update(ids.alice, id, 'parse_attempts = -1')).rejects.toThrow(
          /attachments_parse_attempts_counted/,
        );
      });

      it('is counted only for a document, a table or a PDF', async () => {
        const chatId = await chatOf(ids.alice);
        for (const category of ['document', 'table', 'pdf'] as const) {
          const id = await attachment(ids.alice, chatId, category);
          await update(ids.alice, id, 'parse_attempts = 1');
        }
        const text = await attachment(ids.alice, chatId, 'text');
        await expect(update(ids.alice, text, 'parse_attempts = 1')).rejects.toThrow(
          /attachments_parse_attempts_for_parsed_categories/,
        );
      });

      it('is kept as it is by the move that ends the attachment, and final after it', async () => {
        const chatId = await chatOf(ids.alice);
        const ending = await attachment(ids.alice, chatId);
        await update(ids.alice, ending, 'parse_attempts = 2');
        await expect(
          update(
            ids.alice,
            ending,
            "status = 'failed', stage = null, error_code = 'parse_failed', parse_attempts = 3",
          ),
        ).rejects.toThrow(/counts its hand-offs to the parser only while processing/);
        await update(
          ids.alice,
          ending,
          "status = 'failed', stage = null, error_code = 'parse_failed', error_reason = 'damaged'",
        );
        await expect(update(ids.alice, ending, 'parse_attempts = 0')).rejects.toThrow(
          /is failed and final/,
        );

        const ready = await attachment(ids.alice, chatId);
        await update(ids.alice, ready, 'parse_attempts = 1');
        await update(ids.alice, ready, "status = 'ready', stage = null, summary = $3", [SUMMARY]);
        await expect(update(ids.alice, ready, 'parse_attempts = 2')).rejects.toThrow(
          /counts its hand-offs to the parser only while processing/,
        );
      });
    });

    describe('attachment_units', () => {
      it('a page only of a PDF and a sheet only of a table, a name exactly for a sheet', async () => {
        const chatId = await chatOf(ids.alice);
        const pdf = await attachment(ids.alice, chatId, 'pdf');
        const table = await attachment(ids.alice, chatId, 'table');
        const document = await attachment(ids.alice, chatId, 'document');
        await unit(ids.alice, pdf, { kind: 'page' });
        await unit(ids.alice, table, { kind: 'sheet', name: 'Q4' });
        for (const [attachmentId, kind, name] of [
          [pdf, 'sheet', 'Q4'],
          [table, 'page', null],
          [document, 'page', null],
          [document, 'sheet', 'Q4'],
        ] as const) {
          await expect(
            unit(ids.alice, attachmentId, { ordinal: 2, kind, name }),
            `${kind} of ${attachmentId === pdf ? 'pdf' : attachmentId === table ? 'table' : 'document'}`,
          ).rejects.toThrow(/row-level security/);
        }
        await expect(unit(ids.alice, pdf, { ordinal: 2, name: 'x' })).rejects.toThrow(
          /attachment_units_name_for_sheets/,
        );
        await expect(unit(ids.alice, table, { ordinal: 2, kind: 'sheet' })).rejects.toThrow(
          /attachment_units_name_for_sheets/,
        );
        // A kind that is neither is no kind any category has: the policy refuses it, and the
        // check holds the table to the two below the policy.
        for (const attachmentId of [pdf, table]) {
          await expect(
            unit(ids.alice, attachmentId, { ordinal: 2, kind: 'chapter' }),
          ).rejects.toThrow(/row-level security/);
        }
        const kindCheck = await raw(
          `select pg_get_constraintdef(oid) as def from pg_constraint
            where conrelid = 'attachment_units'::regclass and conname = 'attachment_units_kind_check'`,
        );
        expect(kindCheck.rows[0]?.def).toMatch(/'page'.*'sheet'/);
      });

      it('takes a worksheet name of 1 to 255 characters with no control character', async () => {
        const chatId = await chatOf(ids.alice);
        const table = await attachment(ids.alice, chatId, 'table');
        await unit(ids.alice, table, { kind: 'sheet', name: 'x'.repeat(255) });
        await unit(ids.alice, table, { ordinal: 2, kind: 'sheet', name: '预算 a‍b' });
        for (const name of ['', 'x'.repeat(256), 'a\nb', 'a\tb', 'a\u0001b']) {
          await expect(
            unit(ids.alice, table, { ordinal: 3, kind: 'sheet', name }),
            JSON.stringify(name),
          ).rejects.toThrow(/attachment_units_name_check/);
        }
      });

      it('holds its place and lines to whole numbers: from 1, from line 1, 0 lines or more', async () => {
        const chatId = await chatOf(ids.alice);
        const pdf = await attachment(ids.alice, chatId, 'pdf');
        await unit(ids.alice, pdf, { ordinal: 1, firstLine: 1, lineCount: 0 });
        await expect(unit(ids.alice, pdf, { ordinal: 0 })).rejects.toThrow(
          /attachment_units_ordinal_check/,
        );
        await expect(unit(ids.alice, pdf, { ordinal: 2, firstLine: 0 })).rejects.toThrow(
          /attachment_units_first_line_check/,
        );
        await expect(unit(ids.alice, pdf, { ordinal: 2, lineCount: -1 })).rejects.toThrow(
          /attachment_units_line_count_check/,
        );
        await expect(unit(ids.alice, pdf, { ordinal: 1 })).rejects.toThrow(/duplicate key/);
      });

      it('is written only by the uploader, to their own attachment, while it is processing', async () => {
        const chatId = await chatOf(ids.alice, 'workspace');
        const pdf = await attachment(ids.alice, chatId, 'pdf');
        // Bob as himself, Bob naming Alice, the workspace owner naming Alice.
        await expect(unit(ids.bob, pdf)).rejects.toThrow(/row-level security/);
        await expect(unit(ids.bob, pdf, { owner: ids.alice })).rejects.toThrow(
          /row-level security/,
        );
        await expect(unit(ids.owner, pdf, { owner: ids.alice })).rejects.toThrow(
          /row-level security/,
        );
        await unit(ids.alice, pdf);
        await update(ids.alice, pdf, "status = 'ready', stage = null, summary = $3", [SUMMARY]);
        // Ready: what reading it found is written, and nothing is added to it.
        await expect(unit(ids.alice, pdf, { ordinal: 2 })).rejects.toThrow(/row-level security/);
        await expect(
          sqlAs(
            ids.alice,
            "update attachment_units set name = 'x' where workspace_id = $1 and attachment_id = $2",
            [workspaceId, pdf],
          ),
        ).rejects.toThrow(/permission denied/);
        await expect(
          sqlAs(
            ids.alice,
            'delete from attachment_units where workspace_id = $1 and attachment_id = $2',
            [workspaceId, pdf],
          ),
        ).rejects.toThrow(/permission denied/);
      });

      it('is read by the uploader alone: a worksheet name is content (I-AP5)', async () => {
        const chatId = await chatOf(ids.alice, 'workspace');
        const table = await attachment(ids.alice, chatId, 'table');
        await unit(ids.alice, table, { kind: 'sheet', name: 'Q4 plans' });
        const read = (principalId: string) =>
          sqlAs(
            principalId,
            'select name from attachment_units where workspace_id = $1 and attachment_id = $2',
            [workspaceId, table],
          );
        expect((await read(ids.alice)).rows).toEqual([{ name: 'Q4 plans' }]);
        // Bob reads the workspace-visible Chat and its attachments' metadata; the owner reads
        // every attachment's metadata. Neither reads a worksheet's name.
        expect((await read(ids.bob)).rows).toEqual([]);
        expect((await read(ids.owner)).rows).toEqual([]);
        expect(
          (
            await sqlAs(
              ids.owner,
              'select id from attachments where workspace_id = $1 and id = $2',
              [workspaceId, table],
            )
          ).rows,
        ).toEqual([{ id: table }]);
      });

      it('is released with the segments when the attachment ends (I-AT7)', async () => {
        const chatId = await chatOf(ids.alice);
        const ended = new Map<string, string>();
        for (const set of [
          "status = 'failed', stage = null, error_code = 'parse_failed'",
          "status = 'rejected', stage = null, error_code = 'credential_suspected'",
          'ready, then removed',
          'ready, then expired',
        ]) {
          const table = await attachment(ids.alice, chatId, 'table');
          await unit(ids.alice, table, { kind: 'sheet', name: 'one' });
          await unit(ids.alice, table, { ordinal: 2, kind: 'sheet', name: 'two', firstLine: 2 });
          expect(await unitRows(table)).toHaveLength(2);
          if (set.startsWith('ready')) {
            await update(ids.alice, table, "status = 'ready', stage = null, summary = $3", [
              { ...SUMMARY, lines: null, pages: null, sheets: 2, rows: 2 },
            ]);
            expect(await unitRows(table)).toHaveLength(2);
            await update(
              ids.alice,
              table,
              set.endsWith('removed')
                ? "status = 'removed', removed_at = now(), removed_by = uploaded_by"
                : "status = 'expired', removed_at = now()",
            );
          } else {
            await update(ids.alice, table, set);
          }
          ended.set(set, table);
        }
        for (const [set, table] of ended) {
          expect(await unitRows(table), set).toEqual([]);
        }
      });
    });
  },
);
