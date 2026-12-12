import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AttachmentCategory,
  AttachmentParseResult,
  AttachmentParserCategory,
  Role,
} from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type {
  AttachmentParseAttempt,
  AttachmentParserPort,
} from '../../adapters/attachment-parser/index.js';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import {
  ATTACHMENT_PARSER_UNREACHED_FAILS_AFTER_MS,
  type ProcessAttachmentOptions,
  createAttachmentProcessor,
  processAttachment,
} from '../attachment/processing.js';
import { insertAttachment, insertContent } from '../attachment/store.js';
import { newChat } from '../chat/index.js';
import {
  type PlatformSettings,
  readPlatformSettings,
  updatePlatformSettings,
} from '../platform/index.js';
import { withAdminClient } from './auth.js';

/**
 * Integration tests (real Postgres; auto-skip without DATABASE_URL) for C-005 AT4c: a document, a
 * table or a PDF handed to the attachment parser (docs/attachment-parser-design-2026-12-11.md
 * §7.2), through a fake parser port — what the kernel does with each thing a hand-over can come
 * to:
 *
 *   - **parsed**: the units joined, screened, cut into segments that never hold two units; its
 *     units (a PDF's pages, a table's worksheets) written with them, a summary; counted once, its
 *     stage `parsing` while the parser has it;
 *   - **encrypted**: refused (`rejected`, `encrypted`); **unreadable**: failed with the parser's
 *     reason, audited with it;
 *   - **not reached** (no parser, documents turned off, not connected, a status): the count given
 *     back, still processing — until 30 minutes after its upload, then `unavailable`;
 *   - **no answer**: counted; at the second it fails `damaged`, and a file counted twice already is
 *     not handed over again; **a bad answer**: `damaged`, its kind alone to the error log;
 *   - **a suspected credential**: refused with its page, or its worksheet by place and its row —
 *     a worksheet's name never in the row, the audit or what the person is shown.
 *   - **the processor**: two queues — a text is read while a PDF waits on the parser; one file
 *     queued twice is handed over once.
 *
 * Uploads of these categories are refused until AT4c-2 turns them on, so each file is stored here
 * as an upload stores one (`insertContent`, `insertAttachment`). Every value is fake.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';
const noPause = async () => {};

const parsed = (units: AttachmentParseResult['units']): AttachmentParseAttempt => ({
  kind: 'answered',
  result: { protocol: 1, outcome: 'parsed', reason: null, units },
});
const page = (number: number, text: string) => ({ kind: 'page' as const, number, text });
const sheet = (ordinal: number, name: string, text: string) => ({
  kind: 'sheet' as const,
  ordinal,
  name,
  text,
});
const body = (text: string) => ({ kind: 'body' as const, text });

const MEDIA_TYPES: Record<AttachmentParserCategory, [string, string]> = {
  pdf: ['application/pdf', 'file.pdf'],
  table: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'file.xlsx'],
  document: [
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'file.docx',
  ],
};

interface Handed {
  readonly category: AttachmentParserCategory;
  readonly bytes: Buffer;
}

/** A fake parser: each call answers with the next of `answers` (the last one again once they run
 *  out), and records what it was handed. `during` runs while it has the file. */
function fakeParser(
  answers: readonly AttachmentParseAttempt[],
  during?: () => Promise<void>,
): AttachmentParserPort & { readonly handed: Handed[] } {
  const handed: Handed[] = [];
  return {
    handed,
    async parse(category, bytes) {
      handed.push({ category, bytes: Buffer.from(bytes) });
      await during?.();
      return answers[Math.min(handed.length - 1, answers.length - 1)] as AttachmentParseAttempt;
    },
    async healthy() {
      return true;
    },
  };
}

describe.runIf(DATABASE_URL !== undefined)(
  'chat attachments — C-005 AT4c documents, tables and PDFs through the parser (integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let chatId: string;
    let keptSettings: PlatformSettings;
    const ids = { owner: randomUUID(), alice: randomUUID() };
    const roles: Record<keyof typeof ids, Role> = { owner: 'owner', alice: 'member' };
    let nextFile = 0;

    const admin = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: ids.owner }, fn, { skipRoleSwitch: true });
    const rows = <T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
      admin(async (client) => (await client.query(sql, [...params])).rows as T[]);
    const setPlatform = (patch: Partial<PlatformSettings>) =>
      withAdminClient(pool, (client) => updatePlatformSettings(client, patch, null));
    const asAlice = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: ids.alice }, fn);

    /** A file of `category` stored as an upload stores one: processing (screening), never handed
     *  over. Its bytes are new each time. */
    const stored = (category: AttachmentCategory = 'pdf') =>
      asAlice(async (client) => {
        const bytes = Buffer.from(`%fake ${category} ${nextFile++} ${randomUUID()}\n`);
        const fingerprint = createHash('sha256').update(bytes).digest('hex');
        await insertContent(client, workspaceId, ids.alice, fingerprint, bytes);
        const [mediaType, filename] =
          category === 'text'
            ? ['text/plain', 'notes.txt']
            : MEDIA_TYPES[category as AttachmentParserCategory];
        const row = await insertAttachment(client, workspaceId, {
          chatId,
          uploadedBy: ids.alice,
          filename,
          category,
          mediaType,
          sizeBytes: bytes.length,
          fingerprint,
        });
        return { id: row.id, bytes, createdAt: row.createdAt };
      });
    const processed = (attachmentId: string, options: ProcessAttachmentOptions = {}) =>
      processAttachment(
        pool,
        { workspaceId, attachmentId, uploadedBy: ids.alice },
        { pause: noPause, ...options },
      );
    const stateOf = async (id: string) =>
      (
        await rows<{
          status: string;
          stage: string | null;
          error_code: string | null;
          error_location: unknown;
          error_reason: string | null;
          parse_attempts: number;
        }>(
          `select status, stage, error_code, error_location, error_reason, parse_attempts
             from attachments where workspace_id = $1 and id = $2`,
          [workspaceId, id],
        )
      )[0];
    const unitsOf = (id: string) =>
      rows(
        `select ordinal, kind, name, first_line, line_count from attachment_units
          where workspace_id = $1 and attachment_id = $2 order by ordinal`,
        [workspaceId, id],
      );
    const segmentsOf = (id: string) =>
      rows<{ locator: unknown; text: string }>(
        `select locator, text from attachment_segments
          where workspace_id = $1 and attachment_id = $2 order by seq`,
        [workspaceId, id],
      );
    const auditOf = (id: string) =>
      rows<{ action: string; payload: Record<string, unknown> }>(
        `select action, payload from audit_records
          where workspace_id = $1 and resource_id = $2 order by created_at, id`,
        [workspaceId, id],
      );
    const contentHeld = async (bytes: Buffer) =>
      (
        await rows<{ held: number }>(
          `select count(*)::int as held from attachment_contents
            where workspace_id = $1 and fingerprint = $2`,
          [workspaceId, createHash('sha256').update(bytes).digest('hex')],
        )
      )[0]?.held;
    /** A clock `ms` after the upload. */
    const clockAt = (createdAt: Date, ms: number) => () => new Date(createdAt.getTime() + ms);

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
            'at4c-parsed',
          ]);
          for (const who of Object.keys(ids) as (keyof typeof ids)[]) {
            await client.query(
              `insert into principals (workspace_id, id, kind, role, display_name)
               values ($1, $2, 'human', $3, $4)`,
              [workspaceId, ids[who], roles[who], who],
            );
          }
        },
        { skipRoleSwitch: true },
      );
      chatId = await asAlice(
        async (client) => (await newChat(client, workspaceId, ids.alice, { title: 'files' })).id,
      );
      keptSettings = (await withAdminClient(pool, readPlatformSettings)).settings;
    });

    beforeEach(async () => {
      await setPlatform({ attachmentsEnabled: true, attachmentDocumentsEnabled: true });
    });

    afterAll(async () => {
      // One global row on the shared test database: never leave it changed for the next file.
      await setPlatform({
        attachmentsEnabled: keptSettings.attachmentsEnabled,
        attachmentDocumentsEnabled: keptSettings.attachmentDocumentsEnabled,
      });
      await pool.end();
    });

    describe('parsed (design 7.2 item 5)', () => {
      it('a PDF: its pages written as units, segments that never hold two, a summary; handed over once, parsing while the parser has it', async () => {
        const file = await stored('pdf');
        const whileHanded: unknown[] = [];
        const parser = fakeParser(
          [parsed([page(1, 'first page\n'), page(2, ''), page(3, 'third\npage')])],
          async () => {
            whileHanded.push(await stateOf(file.id));
          },
        );
        const wire = await processed(file.id, { parser });
        expect(parser.handed).toEqual([{ category: 'pdf', bytes: file.bytes }]);
        expect(whileHanded).toMatchObject([
          { status: 'processing', stage: 'parsing', parse_attempts: 1 },
        ]);
        expect(wire).toMatchObject({
          status: 'ready',
          stage: null,
          error: null,
          summary: { chars: 22, lines: 3, pages: 3, sheets: null, rows: null },
        });
        expect(await stateOf(file.id)).toMatchObject({ status: 'ready', parse_attempts: 1 });
        expect(await unitsOf(file.id)).toEqual([
          { ordinal: 1, kind: 'page', name: null, first_line: 1, line_count: 1 },
          { ordinal: 2, kind: 'page', name: null, first_line: 2, line_count: 0 },
          { ordinal: 3, kind: 'page', name: null, first_line: 2, line_count: 2 },
        ]);
        expect(await segmentsOf(file.id)).toEqual([
          { locator: { kind: 'lines', from: 1, to: 1 }, text: 'first page\n' },
          { locator: { kind: 'lines', from: 2, to: 3 }, text: 'third\npage\n' },
        ]);
        expect((await auditOf(file.id)).map((row) => row.action)).toEqual([]);
      });

      it('a table: its worksheets with their names; a document: one body, no units of its own', async () => {
        const table = await stored('table');
        const tableWire = await processed(table.id, {
          parser: fakeParser([
            parsed([sheet(1, 'Q4', 'a\tb\n1\t2\n'), sheet(2, 'Notes', 'x'), sheet(3, 'Empty', '')]),
          ]),
        });
        expect(tableWire).toMatchObject({
          status: 'ready',
          summary: { lines: null, pages: null, sheets: 3, rows: 3 },
        });
        expect(await unitsOf(table.id)).toEqual([
          { ordinal: 1, kind: 'sheet', name: 'Q4', first_line: 1, line_count: 2 },
          { ordinal: 2, kind: 'sheet', name: 'Notes', first_line: 3, line_count: 1 },
          { ordinal: 3, kind: 'sheet', name: 'Empty', first_line: 4, line_count: 0 },
        ]);
        expect((await segmentsOf(table.id)).map((segment) => segment.text)).toEqual([
          'a\tb\n1\t2\n',
          'x\n',
        ]);

        const document = await stored('document');
        const documentWire = await processed(document.id, {
          parser: fakeParser([parsed([body('one paragraph\r\nanother')])]),
        });
        expect(documentWire).toMatchObject({
          status: 'ready',
          summary: { lines: 2, pages: null, sheets: null, rows: null },
        });
        expect(await unitsOf(document.id)).toEqual([]);
        expect((await segmentsOf(document.id)).map((segment) => segment.text)).toEqual([
          'one paragraph\nanother\n',
        ]);
      });
    });

    describe('encrypted, unreadable (items 3, 4)', () => {
      it('encrypted: rejected encrypted, its content released, audited without a reason', async () => {
        const file = await stored('document');
        const wire = await processed(file.id, {
          parser: fakeParser([
            {
              kind: 'answered',
              result: { protocol: 1, outcome: 'encrypted', reason: null, units: [] },
            },
          ]),
        });
        expect(wire).toMatchObject({
          status: 'rejected',
          error: { code: 'encrypted', location: null, reason: null },
        });
        expect(await contentHeld(file.bytes)).toBe(0);
        const audit = await auditOf(file.id);
        expect(audit.map((row) => row.action)).toEqual(['attachment.reject']);
        expect(audit[0]?.payload).toMatchObject({ code: 'encrypted' });
        expect(audit[0]?.payload).not.toHaveProperty('reason');
      });

      it("unreadable: failed with the parser's reason, audited with it; the cause to the operator only", async () => {
        for (const reason of ['over_limit', 'timed_out', 'damaged'] as const) {
          const file = await stored('table');
          const causes: string[] = [];
          const wire = await processed(file.id, {
            parser: fakeParser([
              {
                kind: 'answered',
                result: { protocol: 1, outcome: 'unreadable', reason, units: [] },
              },
            ]),
            onFailure: (_candidate, cause) => causes.push(cause),
          });
          expect(wire).toMatchObject({
            status: 'failed',
            error: { code: 'parse_failed', location: null, reason },
          });
          expect(causes).toEqual([`the parser could not read it (${reason})`]);
          expect(await stateOf(file.id)).toMatchObject({ error_reason: reason, parse_attempts: 1 });
          expect(await contentHeld(file.bytes)).toBe(0);
          expect((await auditOf(file.id))[0]?.payload).toMatchObject({
            code: 'parse_failed',
            reason,
          });
        }
      });
    });

    describe('not reached (item 6)', () => {
      it('not connected, or a status: the count given back, still processing; from 30 minutes after its upload, unavailable', async () => {
        for (const attempt of [
          { kind: 'not_reached', why: 'not_connected' },
          { kind: 'not_reached', why: 'status', status: 503 },
        ] as const) {
          const file = await stored('pdf');
          const parser = fakeParser([attempt]);
          const justBefore = clockAt(
            file.createdAt,
            ATTACHMENT_PARSER_UNREACHED_FAILS_AFTER_MS - 1,
          );
          expect(await processed(file.id, { parser, now: justBefore })).toBeNull();
          expect(await stateOf(file.id)).toMatchObject({
            status: 'processing',
            stage: 'parsing',
            parse_attempts: 0,
          });
          expect(await contentHeld(file.bytes)).toBe(1);
          const causes: string[] = [];
          const wire = await processed(file.id, {
            parser,
            now: clockAt(file.createdAt, ATTACHMENT_PARSER_UNREACHED_FAILS_AFTER_MS),
            onFailure: (_candidate, cause) => causes.push(cause),
          });
          expect(parser.handed).toHaveLength(2);
          expect(wire).toMatchObject({
            status: 'failed',
            error: { code: 'parse_failed', reason: 'unavailable' },
          });
          expect(await stateOf(file.id)).toMatchObject({ parse_attempts: 0 });
          expect(causes).toEqual([
            `the parser could not be reached for 30 minutes (${attempt.why === 'status' ? 'it answered 503' : 'not connected'})`,
          ]);
        }
      });

      it('documents turned off, or no parser configured: never handed over, still processing; then unavailable', async () => {
        await setPlatform({ attachmentDocumentsEnabled: false });
        const off = await stored('document');
        const parser = fakeParser([parsed([body('never read')])]);
        expect(await processed(off.id, { parser })).toBeNull();
        expect(await stateOf(off.id)).toMatchObject({
          status: 'processing',
          stage: 'screening',
          parse_attempts: 0,
        });
        // Attachments turned off as a whole: the same.
        await setPlatform({ attachmentsEnabled: false, attachmentDocumentsEnabled: true });
        expect(await processed(off.id, { parser })).toBeNull();
        expect(parser.handed).toEqual([]);
        expect(
          await processed(off.id, {
            parser,
            now: clockAt(off.createdAt, ATTACHMENT_PARSER_UNREACHED_FAILS_AFTER_MS),
          }),
        ).toMatchObject({ status: 'failed', error: { reason: 'unavailable' } });
        expect(parser.handed).toEqual([]);

        await setPlatform({ attachmentsEnabled: true });
        const none = await stored('table');
        expect(await processed(none.id)).toBeNull();
        expect(await processed(none.id, { parser: null })).toBeNull();
        expect(await stateOf(none.id)).toMatchObject({ status: 'processing', parse_attempts: 0 });
        expect(
          await processed(none.id, {
            now: clockAt(none.createdAt, ATTACHMENT_PARSER_UNREACHED_FAILS_AFTER_MS),
          }),
        ).toMatchObject({ status: 'failed', error: { reason: 'unavailable' } });
      });
    });

    describe('no answer, a bad answer (items 7, 8)', () => {
      it('no answer: counted; the second time damaged; a file counted twice already is not handed over again', async () => {
        const file = await stored('pdf');
        const parser = fakeParser([{ kind: 'no_answer', why: 'lost' }]);
        // Long past 30 minutes: no answer is not "not reached" — the parser had the file.
        const late = clockAt(file.createdAt, 2 * ATTACHMENT_PARSER_UNREACHED_FAILS_AFTER_MS);
        expect(await processed(file.id, { parser, now: late })).toBeNull();
        expect(await stateOf(file.id)).toMatchObject({ status: 'processing', parse_attempts: 1 });
        const causes: string[] = [];
        expect(
          await processed(file.id, {
            parser: fakeParser([{ kind: 'no_answer', why: 'timed_out' }]),
            onFailure: (_candidate, cause) => causes.push(cause),
          }),
        ).toMatchObject({ status: 'failed', error: { code: 'parse_failed', reason: 'damaged' } });
        expect(await stateOf(file.id)).toMatchObject({ parse_attempts: 2 });
        expect(causes).toEqual([
          'the parser gave no answer the 2 times it was handed over (timed_out)',
        ]);

        // The kernel stopped twice while the parser had it (counted, never settled).
        const crashed = await stored('pdf');
        await asAlice((client) =>
          client.query(
            `update attachments set parse_attempts = 2, stage = 'parsing'
              where workspace_id = $1 and id = $2`,
            [workspaceId, crashed.id],
          ),
        );
        const untouched = fakeParser([parsed([page(1, 'never read')])]);
        expect(await processed(crashed.id, { parser: untouched })).toMatchObject({
          status: 'failed',
          error: { reason: 'damaged' },
        });
        expect(untouched.handed).toEqual([]);
      });

      it('a bad answer: damaged at once, its kind alone to the error log', async () => {
        for (const why of ['too_large', 'not_json', 'not_the_protocol'] as const) {
          const file = await stored('document');
          const bad: unknown[] = [];
          const wire = await processed(file.id, {
            parser: fakeParser([{ kind: 'bad_answer', why }]),
            onBadAnswer: (candidate, kind) => bad.push([candidate.attachmentId, kind]),
          });
          expect(wire).toMatchObject({ status: 'failed', error: { reason: 'damaged' } });
          expect(bad).toEqual([[file.id, why]]);
          expect(await stateOf(file.id)).toMatchObject({ parse_attempts: 1 });
        }
      });
    });

    describe('a suspected credential (I-AT5, I-P5)', () => {
      it('refused with its page, or its worksheet by place and row; a worksheet named like one by place alone — no name anywhere', async () => {
        const cases = [
          {
            category: 'pdf' as const,
            units: [page(1, 'intro'), page(2, `a\nghp_${FAKE}`), page(3, 'end')],
            location: { kind: 'pages', from: 2, to: 2 },
          },
          {
            category: 'table' as const,
            units: [sheet(1, 'Plan', 'a\tb'), sheet(2, 'Q4 layoffs', `h\tv\nr\t1\nx\tghp_${FAKE}`)],
            location: { kind: 'rows', sheet: '#2', from: 3, to: 3 },
          },
          {
            category: 'table' as const,
            units: [sheet(1, 'Plan', 'a\tb'), sheet(2, `ghp_${FAKE}`, 'c\td')],
            location: { kind: 'rows', sheet: '#2', from: 1, to: 1 },
          },
        ];
        for (const { category, units, location } of cases) {
          const file = await stored(category);
          const wire = await processed(file.id, { parser: fakeParser([parsed(units)]) });
          expect(wire).toMatchObject({
            status: 'rejected',
            error: { code: 'credential_suspected', location, reason: null },
          });
          expect(await stateOf(file.id)).toMatchObject({ error_location: location });
          expect(await unitsOf(file.id)).toEqual([]);
          expect(await segmentsOf(file.id)).toEqual([]);
          expect(await contentHeld(file.bytes)).toBe(0);
          const audit = await auditOf(file.id);
          expect(audit[0]?.payload).toMatchObject({ code: 'credential_suspected', location });
          for (const said of [JSON.stringify(wire), JSON.stringify(audit)]) {
            expect(said).not.toContain(FAKE);
            expect(said).not.toMatch(/Plan|Q4 layoffs/);
          }
        }
      });
    });

    describe('the processor (item 1)', () => {
      it('two queues: a text is read while a PDF waits on the parser; one file queued twice is handed over once', async () => {
        let release: () => void = () => {};
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const parser = fakeParser([parsed([page(1, 'slow')])], () => held);
        const errors: unknown[] = [];
        const processor = createAttachmentProcessor(pool, {
          pause: noPause,
          parser,
          onError: (_candidate, err) => errors.push(err),
        });
        const pdf = await stored('pdf');
        const text = await asAlice(async (client) => {
          const bytes = Buffer.from(`plain ${randomUUID()}\n`);
          const fingerprint = createHash('sha256').update(bytes).digest('hex');
          await insertContent(client, workspaceId, ids.alice, fingerprint, bytes);
          return (
            await insertAttachment(client, workspaceId, {
              chatId,
              uploadedBy: ids.alice,
              filename: 'notes.txt',
              category: 'text',
              mediaType: 'text/plain',
              sizeBytes: bytes.length,
              fingerprint,
            })
          ).id;
        });
        const queued = { workspaceId, uploadedBy: ids.alice };
        processor.kick({ ...queued, attachmentId: pdf.id, category: 'pdf' });
        processor.kick({ ...queued, attachmentId: pdf.id, category: 'pdf' });
        processor.kick({ ...queued, attachmentId: text, category: 'text' });
        // The text is ready while the parser still holds the PDF.
        const deadline = Date.now() + 10_000;
        while ((await stateOf(text))?.status !== 'ready' && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(await stateOf(text)).toMatchObject({ status: 'ready' });
        expect(await stateOf(pdf.id)).toMatchObject({ status: 'processing', stage: 'parsing' });
        // In hand on its queue: kicked again, it is not queued again.
        processor.kick({ ...queued, attachmentId: pdf.id, category: 'pdf' });
        release();
        await processor.idle();
        expect(await stateOf(pdf.id)).toMatchObject({ status: 'ready', parse_attempts: 1 });
        expect(parser.handed).toHaveLength(1);
        expect(errors).toEqual([]);
      });

      it('a file with no answer stays for the next sweep; the files after it are still read', async () => {
        const first = await stored('pdf');
        const second = await stored('pdf');
        const parser = fakeParser([{ kind: 'no_answer', why: 'lost' }, parsed([page(1, 'ok')])]);
        const processor = createAttachmentProcessor(pool, { pause: noPause, parser });
        const queued = { workspaceId, uploadedBy: ids.alice, category: 'pdf' as const };
        processor.kick({ ...queued, attachmentId: first.id });
        processor.kick({ ...queued, attachmentId: second.id });
        await processor.idle();
        expect(await stateOf(first.id)).toMatchObject({ status: 'processing', parse_attempts: 1 });
        expect(await stateOf(second.id)).toMatchObject({ status: 'ready' });
      });
    });
  },
);
