import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type AttachmentParseResult,
  type AttachmentParserCategory,
  type AttachmentReadWire,
  AttachmentReadWireSchema,
  type Role,
  type TurnAttributionWire,
} from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  AttachmentParseAttempt,
  AttachmentParserPort,
} from '../../adapters/attachment-parser/index.js';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { mapCapabilityError } from '../../interfaces/http/capability-route.js';
import { attachmentPromptFor } from '../attachment/index.js';
import { processAttachment } from '../attachment/processing.js';
import { insertAttachment, insertContent } from '../attachment/store.js';
import { newChat } from '../chat/index.js';
import {
  type PlatformSettings,
  readPlatformSettings,
  updatePlatformSettings,
} from '../platform/index.js';
import { withAdminClient } from './auth.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * Integration tests (real Postgres; auto-skip without DATABASE_URL) for C-005 AT4c-2: reading a
 * document, a PDF or a table the parser read (docs/attachment-parser-design-2026-12-11.md 7.3–7.5).
 *
 *   - **Locators**: a PDF by whole pages (a page longer than a read by lines, then on); a table by
 *     the rows of a worksheet, its place or its exact name, empty rows in place; `next` reaches the
 *     end of the file; a locator the category has no parts of is refused.
 *   - **A worksheet's name** (I-P5): the answer and `usedAttachments` name it to its uploader;
 *     a read's record, the call's audit copy (what `audit_query` reads) and every refusal name it by
 *     place or not at all; a name the credential rule finds now is shown by place.
 *   - **Read again under today's rule**: the lines before a part reach back over the page or
 *     worksheet before, a worksheet's name read as a line before its first row.
 *   - **The prompt's list**: pages and how many have no text, worksheets with their rows, each
 *     page or worksheet of a whole text opened by a line of the list's own.
 *
 * Uploads of these categories are refused until AT4c-2b turns them on, so each file is stored and
 * processed here through a fake parser, as attachment-parsed.integration.test.ts does. Every value
 * is fake.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';
const TOKEN = `${FAKE}${FAKE}`;

const page = (number: number, text: string) => ({ kind: 'page' as const, number, text });
const sheet = (ordinal: number, name: string, text: string) => ({
  kind: 'sheet' as const,
  ordinal,
  name,
  text,
});
const body = (text: string) => ({ kind: 'body' as const, text });
const numbered = (prefix: string, count: number, width = 0) =>
  Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}${'.'.repeat(width)}\n`).join('');

const MEDIA_TYPES: Record<AttachmentParserCategory, [string, string]> = {
  pdf: ['application/pdf', 'file.pdf'],
  table: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'file.xlsx'],
  document: [
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'file.docx',
  ],
};

function parserOf(units: AttachmentParseResult['units']): AttachmentParserPort {
  const answer: AttachmentParseAttempt = {
    kind: 'answered',
    result: { protocol: 1, outcome: 'parsed', reason: null, units },
  };
  return {
    async parse() {
      return answer;
    },
    async healthy() {
      return true;
    },
  };
}

function humanCaller(workspaceId: string, principalId: string, role: Role): ResolvedCaller {
  return {
    channel: 'human',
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

async function refusalOf(call: Promise<unknown>): Promise<unknown> {
  try {
    await call;
  } catch (err) {
    return err;
  }
  throw new Error('expected the call to be refused');
}

describe.runIf(DATABASE_URL !== undefined)(
  'chat attachments — C-005 AT4c-2 reading documents, PDFs and tables (integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let keptSettings: PlatformSettings;
    const ids = { owner: randomUUID(), alice: randomUUID() };
    const roles: Record<keyof typeof ids, Role> = { owner: 'owner', alice: 'member' };
    let nextFile = 0;

    const as = (who: keyof typeof ids) => humanCaller(workspaceId, ids[who], roles[who]);
    const call = <T = unknown>(
      who: keyof typeof ids | ResolvedCaller,
      name: string,
      params: Record<string, unknown>,
    ) =>
      dispatchCapability(
        { pool },
        typeof who === 'string' ? as(who) : who,
        name,
        params,
      ) as Promise<T>;
    const refused = async (
      who: keyof typeof ids | ResolvedCaller,
      name: string,
      params: Record<string, unknown>,
    ) => mapCapabilityError(await refusalOf(call(who, name, params)));
    const admin = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: ids.owner }, fn, { skipRoleSwitch: true });
    const rows = <T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
      admin(async (client) => (await client.query(sql, [...params])).rows as T[]);
    const setPlatform = (patch: Partial<PlatformSettings>) =>
      withAdminClient(pool, (client) => updatePlatformSettings(client, patch, null));
    const asAlice = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: ids.alice }, fn);

    const newChatOfAlice = () =>
      asAlice(
        async (client) => (await newChat(client, workspaceId, ids.alice, { title: 'files' })).id,
      );

    /** A file of `category` stored as an upload stores one, read by a fake parser as `units`:
     *  it must end ready. */
    const ready = async (
      chatId: string,
      category: AttachmentParserCategory,
      units: AttachmentParseResult['units'],
    ): Promise<string> => {
      const id = await asAlice(async (client) => {
        const bytes = Buffer.from(`%fake ${category} ${nextFile++} ${randomUUID()}\n`);
        const fingerprint = createHash('sha256').update(bytes).digest('hex');
        await insertContent(client, workspaceId, ids.alice, fingerprint, bytes);
        const [mediaType, filename] = MEDIA_TYPES[category];
        const row = await insertAttachment(client, workspaceId, {
          chatId,
          uploadedBy: ids.alice,
          filename,
          category,
          mediaType,
          sizeBytes: bytes.length,
          fingerprint,
        });
        return row.id;
      });
      const wire = await processAttachment(
        pool,
        { workspaceId, attachmentId: id, uploadedBy: ids.alice },
        { pause: async () => {}, parser: parserOf(units) },
      );
      expect(wire?.status).toBe('ready');
      return id;
    };

    const readAs = async (
      who: keyof typeof ids | ResolvedCaller,
      attachmentId: string,
      locator?: Record<string, unknown>,
    ): Promise<AttachmentReadWire> =>
      AttachmentReadWireSchema.parse(
        await call(who, 'read_attachment', {
          attachmentId,
          ...(locator === undefined ? {} : { locator }),
        }),
      );
    /** Every part `next` leads to from `locator`, and the text they hold. */
    const walk = async (attachmentId: string, locator: Record<string, unknown> | undefined) => {
      const parts: unknown[] = [];
      let text = '';
      let at: Record<string, unknown> | null | undefined = locator;
      for (let guard = 0; at !== null && guard < 100; guard++) {
        const read = await readAs('alice', attachmentId, at);
        parts.push(read.locator);
        text += read.text;
        at = read.next as Record<string, unknown> | null;
      }
      return { parts, text };
    };

    async function agentOf(who: keyof typeof ids): Promise<ResolvedCaller> {
      const [session] = await rows<{ id: string }>(
        `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
         values ($1, $2, 'entry', $2, 'active') returning id`,
        [workspaceId, ids[who]],
      );
      const now = Math.floor(Date.now() / 1000);
      return {
        channel: 'handle',
        claims: {
          ws: workspaceId,
          sid: session?.id ?? '',
          obo: ids[who],
          scope: { capabilities: ['read_attachment', 'get_attachment'], resources: {} },
          jti: randomUUID(),
          iat: now,
          exp: now + 600,
        },
      };
    }
    const send = (chatId: string, attachmentIds: readonly string[]) =>
      call<{ messageId: string; turnId: string }>('alice', 'send_chat_message', {
        chatId,
        text: 'see the files',
        attachmentIds: [...attachmentIds],
      });
    const finish = (turnId: string) => call('alice', 'report_turn', { turnId, summary: 'Done.' });
    const turnsOf = async (chatId: string) =>
      (await call<{ items: TurnAttributionWire[] }>('alice', 'list_chat_turns', { chatId })).items;
    const promptFor = (chatMessageId: string, turnId: string) =>
      asAlice(async (client) => {
        const prompt = await attachmentPromptFor(client, workspaceId, {
          chatMessageId,
          turnId,
          principalId: ids.alice,
        });
        return prompt.text;
      });
    const nonceOf = (prompt: string) =>
      /platform list ([0-9a-f]{16})\]/.exec(prompt)?.[1] as string;
    /** The reads recorded of an attachment, oldest first. */
    const recorded = (attachmentId: string) =>
      rows<{ content: { locator: unknown } }>(
        `select o.content from observations o
           join sources s on s.workspace_id = o.workspace_id and s.id = o.source_id
          where o.workspace_id = $1 and s.kind = 'attachment' and s.name = $2
          order by o.created_at, o.id`,
        [workspaceId, attachmentId],
      );
    /** Every audit row of the workspace, as text. */
    const allAudit = async () =>
      JSON.stringify(
        await rows('select action, payload from audit_records where workspace_id = $1', [
          workspaceId,
        ]),
      );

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
            'at4c-reads',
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
      keptSettings = (await withAdminClient(pool, readPlatformSettings)).settings;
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

    describe('locators (design 7.3)', () => {
      it('a PDF: whole pages; a page longer than a read by lines, then on; next reaches its end; rows and past its end refused', async () => {
        const chatId = await newChatOfAlice();
        const long = numbered('long', 400, 90);
        const id = await ready(chatId, 'pdf', [
          page(1, 'one\n'),
          page(2, ''),
          page(3, long),
          page(4, 'four\n'),
        ]);
        expect(await readAs('alice', id, { kind: 'pages', from: 1, to: 2 })).toMatchObject({
          category: 'pdf',
          locator: { kind: 'pages', from: 1, to: 2 },
          text: 'one\n',
          next: { kind: 'pages', from: 3, to: 4 },
        });
        const third = await readAs('alice', id, { kind: 'pages', from: 3, to: 4 });
        expect(third.locator).toMatchObject({ kind: 'lines', from: 2 });
        expect(third.next).toEqual({
          kind: 'lines',
          from: (third.locator as { to: number }).to + 1,
          to: 401,
        });
        expect(await readAs('alice', id, { kind: 'pages', from: 4, to: 4 })).toMatchObject({
          locator: { kind: 'pages', from: 4, to: 4 },
          text: 'four\n',
          next: null,
        });
        expect((await walk(id, { kind: 'pages', from: 1, to: 4 })).text).toBe(`one\n${long}four\n`);
        expect((await walk(id, undefined)).text).toBe(`one\n${long}four\n`);
        expect(
          await refused('alice', 'read_attachment', {
            attachmentId: id,
            locator: { kind: 'rows', sheet: '#1', from: 1, to: 1 },
          }),
        ).toMatchObject({ status: 400, code: 'invalid_params' });
        const past = await refused('alice', 'read_attachment', {
          attachmentId: id,
          locator: { kind: 'pages', from: 5, to: 5 },
        });
        expect(past).toMatchObject({ status: 400, code: 'invalid_params' });
        expect(past.message).toContain('the file has 4 pages: page 5 is past its end');
      });

      it('a table: rows of a worksheet by place or exact name, empty rows in place; next goes on to the next worksheet; lines and pages refused', async () => {
        const chatId = await newChatOfAlice();
        const id = await ready(chatId, 'table', [
          sheet(1, 'Plan', 'h\tv\n\nrow 3\n'),
          sheet(2, 'Empty', ''),
          sheet(3, 'Q4', 'q1\nq2\n'),
        ]);
        expect(await readAs('alice', id, { kind: 'rows', sheet: 'Plan', from: 2, to: 3 })).toEqual(
          expect.objectContaining({
            category: 'table',
            locator: { kind: 'rows', sheet: 'Plan', from: 2, to: 3 },
            text: '\nrow 3\n',
            next: { kind: 'rows', sheet: 'Q4', from: 1, to: 2 },
          }),
        );
        expect(await readAs('alice', id, { kind: 'rows', sheet: '#3', from: 1, to: 9 })).toEqual(
          expect.objectContaining({
            locator: { kind: 'rows', sheet: 'Q4', from: 1, to: 2 },
            text: 'q1\nq2\n',
            next: null,
          }),
        );
        // A table that fits in a read is whole.
        expect(await readAs('alice', id)).toMatchObject({
          locator: { kind: 'whole' },
          text: 'h\tv\n\nrow 3\nq1\nq2\n',
          next: null,
        });
        for (const locator of [
          { kind: 'lines', from: 1, to: 1 },
          { kind: 'pages', from: 1, to: 1 },
        ]) {
          expect(
            await refused('alice', 'read_attachment', { attachmentId: id, locator }),
          ).toMatchObject({ status: 400, code: 'invalid_params' });
        }
        // A worksheet longer than a read: parts of rows to its end, and on.
        const big = await ready(chatId, 'table', [
          sheet(1, 'A', numbered('a', 300, 90)),
          sheet(2, 'B', 'b\n'),
        ]);
        const walked = await walk(big, undefined);
        expect(walked.text).toBe(`${numbered('a', 300, 90)}b\n`);
        expect(walked.parts.every((part) => (part as { kind: string }).kind === 'rows')).toBe(true);
      });

      it('a document: by lines, as a text; pages and rows refused', async () => {
        const chatId = await newChatOfAlice();
        const id = await ready(chatId, 'document', [body('one\ntwo\nthree')]);
        expect(await readAs('alice', id, { kind: 'lines', from: 2, to: 3 })).toMatchObject({
          category: 'document',
          locator: { kind: 'lines', from: 2, to: 3 },
          text: 'two\nthree\n',
          next: null,
        });
        for (const locator of [
          { kind: 'pages', from: 1, to: 1 },
          { kind: 'rows', sheet: '#1', from: 1, to: 1 },
        ]) {
          expect(
            await refused('alice', 'read_attachment', { attachmentId: id, locator }),
          ).toMatchObject({ status: 400, code: 'invalid_params' });
        }
      });
    });

    describe('a worksheet’s name (design 7.4)', () => {
      it('an agent reading by name: the answer names it; the record, the audit copy audit_query reads and a refusal do not', async () => {
        const chatId = await newChatOfAlice();
        const name = 'Q4 layoffs';
        const id = await ready(chatId, 'table', [
          sheet(1, 'Plan', 'a\tb\n'),
          sheet(2, name, 'h\tv\nr\t1\n'),
        ]);
        const sent = await send(chatId, [id]);
        const agent = await agentOf('alice');
        const read = await readAs(agent, id, { kind: 'rows', sheet: name, from: 1, to: 2 });
        expect(read).toMatchObject({
          locator: { kind: 'rows', sheet: name, from: 1, to: 2 },
          text: 'h\tv\nr\t1\n',
          next: null,
        });
        // The record names it by place; usedAttachments shows the name to its uploader again.
        expect(await recorded(id)).toContainEqual({
          content: expect.objectContaining({
            locator: { kind: 'rows', sheet: '#2', from: 1, to: 2 },
          }),
        });
        const turn = (await turnsOf(chatId)).find((t) => t.id === sent.turnId);
        expect(turn?.usedAttachments).toContainEqual(
          expect.objectContaining({
            attachmentId: id,
            locators: expect.arrayContaining([{ kind: 'rows', sheet: name, from: 1, to: 2 }]),
          }),
        );

        // The call's own audit row, as the workspace's owner reads it.
        const audit = await call<{ items: { action: string; payload: Record<string, unknown> }[] }>(
          'owner',
          'audit_query',
          { filter: { action: 'read_attachment', resourceId: id } },
        );
        expect(audit.items.length).toBeGreaterThan(0);
        expect(audit.items[0]?.payload).toMatchObject({
          params: { attachmentId: id, locator: { kind: 'rows', sheet: '#2', from: 1, to: 2 } },
        });

        // A name it does not have: refused without the name, and no audit row holds it.
        const missing = 'Board minutes draft';
        const refusal = await refused(agent, 'read_attachment', {
          attachmentId: id,
          locator: { kind: 'rows', sheet: missing, from: 1, to: 1 },
        });
        expect(refusal).toMatchObject({ status: 400, code: 'invalid_params' });
        expect(JSON.stringify(refusal)).not.toContain(missing);
        expect(refusal.message).toContain('no such worksheet');
        const said = await allAudit();
        expect(said).not.toContain(name);
        expect(said).not.toContain(missing);
        await finish(sent.turnId);
      });

      it('a name today’s credential rule finds: shown by place in the answer, next, the list and usedAttachments', async () => {
        const chatId = await newChatOfAlice();
        const id = await ready(chatId, 'table', [
          sheet(1, 'Plan', 'a\tb\n'),
          sheet(2, 'Later', 'c\td\n'),
        ]);
        // The rule takes this name now; one processed under an earlier rule can hold it.
        const leaked = `ghp_${FAKE}`;
        await rows(
          `update attachment_units set name = $3
            where workspace_id = $1 and attachment_id = $2 and ordinal = 2`,
          [workspaceId, id, leaked],
        );
        const sent = await send(chatId, [id]);
        const agent = await agentOf('alice');
        expect(
          await readAs(agent, id, { kind: 'rows', sheet: 'Plan', from: 1, to: 1 }),
        ).toMatchObject({ next: { kind: 'rows', sheet: '#2', from: 1, to: 1 } });
        const second = await readAs(agent, id, { kind: 'rows', sheet: '#2', from: 1, to: 1 });
        expect(second.locator).toEqual({ kind: 'rows', sheet: '#2', from: 1, to: 1 });
        // Read before the prompt's list is (whose whole read would take in these rows).
        const turn = (await turnsOf(chatId)).find((t) => t.id === sent.turnId);
        expect(turn?.usedAttachments).toContainEqual(
          expect.objectContaining({
            attachmentId: id,
            locators: [
              { kind: 'rows', sheet: 'Plan', from: 1, to: 1 },
              { kind: 'rows', sheet: '#2', from: 1, to: 1 },
            ],
          }),
        );
        const prompt = await promptFor(sent.messageId, sent.turnId);
        expect(prompt).toContain('2 worksheets: #1 "Plan" (1 row), #2 (1 row)');
        for (const said of [JSON.stringify(second), prompt, JSON.stringify(turn)]) {
          expect(said).not.toContain(FAKE);
        }
        await finish(sent.turnId);
      });
    });

    describe('read again under today’s rule (design 7.3 读出时再查, 7.4 item 1)', () => {
      it('a PDF: the name at the end of one page, the value at the start of the next — a read of the next page withheld', async () => {
        const chatId = await newChatOfAlice();
        const id = await ready(chatId, 'pdf', [page(1, 'intro\nnote\n'), page(2, 'x\nend\n')]);
        await rows(
          `update attachment_segments set text = replace(text, $3, $4)
            where workspace_id = $1 and attachment_id = $2`,
          [workspaceId, id, 'note\n', 'Authorization: Bearer\n'],
        );
        await rows(
          `update attachment_segments set text = replace(text, $3, $4)
            where workspace_id = $1 and attachment_id = $2`,
          [workspaceId, id, 'x\n', `${TOKEN}\n`],
        );
        const read = await readAs('alice', id, { kind: 'pages', from: 2, to: 2 });
        expect(read).toMatchObject({
          locator: { kind: 'pages', from: 2, to: 2 },
          text: '[redacted]\n[redacted]\n',
        });
        expect(read.text).not.toContain(TOKEN);
      });

      it('a table: the worksheet’s name a key and its first row the value — the read withheld; the name never handed out', async () => {
        const chatId = await newChatOfAlice();
        const id = await ready(chatId, 'table', [
          sheet(1, 'Plan', 'a\tb\n'),
          sheet(2, 'Later', 'x\nmore\n'),
        ]);
        await rows(
          `update attachment_units set name = 'Authorization: Bearer'
            where workspace_id = $1 and attachment_id = $2 and ordinal = 2`,
          [workspaceId, id],
        );
        await rows(
          `update attachment_segments set text = replace(text, $3, $4)
            where workspace_id = $1 and attachment_id = $2`,
          [workspaceId, id, 'x\n', `${TOKEN}\n`],
        );
        const read = await readAs('alice', id, { kind: 'rows', sheet: '#2', from: 1, to: 2 });
        expect(read.text).toBe('[redacted]\n[redacted]\n');
        expect(read.text).not.toContain(TOKEN);
        // The worksheet before it, read on its own, is as stored.
        expect(
          (await readAs('alice', id, { kind: 'rows', sheet: '#1', from: 1, to: 1 })).text,
        ).toBe('a\tb\n');
      });
    });

    describe('the prompt’s list (design 7.5)', () => {
      it('a PDF’s pages and how many have no text; a table’s worksheets and rows; each page or worksheet of a whole text opened by a line of the list’s own', async () => {
        const chatId = await newChatOfAlice();
        const pdf = await ready(chatId, 'pdf', [
          page(1, 'alpha\n'),
          page(2, ''),
          page(3, 'gamma\n'),
        ]);
        const table = await ready(chatId, 'table', [
          sheet(1, 'Plan', 'h\tv\n1\t2\n'),
          sheet(2, 'Empty', ''),
        ]);
        const scanned = await ready(chatId, 'pdf', [page(1, ''), page(2, '')]);
        const document = await ready(chatId, 'document', [body('one\ntwo')]);
        const sent = await send(chatId, [pdf, table, scanned, document]);
        const prompt = await promptFor(sent.messageId, sent.turnId);
        const nonce = nonceOf(prompt);
        expect(prompt).toContain(
          `3 pages (1 page with no text: scanned pages are not read yet). Its whole text:\n<<<file ${nonce} begin>>>\n<<<file ${nonce} page 1>>>\nalpha\n<<<file ${nonce} page 2>>>\n<<<file ${nonce} page 3>>>\ngamma\n<<<file ${nonce} end>>>`,
        );
        expect(prompt).toContain(
          `2 worksheets: #1 "Plan" (2 rows), #2 "Empty" (0 rows). Its whole text:\n<<<file ${nonce} begin>>>\n<<<file ${nonce} worksheet #1 "Plan", rows 1–2>>>\nh\tv\n1\t2\n<<<file ${nonce} worksheet #2 "Empty", no rows>>>\n<<<file ${nonce} end>>>`,
        );
        expect(prompt).toContain(
          '2 pages. It has no text layer: the platform does not read scanned files yet (it reads as empty).',
        );
        expect(prompt).toContain(
          `2 lines. Its whole text:\n<<<file ${nonce} begin>>>\none\ntwo\n<<<file ${nonce} end>>>`,
        );
        // The no-text PDF was not read; the others were, whole.
        expect(await recorded(scanned)).toEqual([]);
        expect(await recorded(table)).toEqual([
          { content: expect.objectContaining({ locator: { kind: 'whole' } }) },
        ]);
        await finish(sent.turnId);
      });

      it('a large table: its first rows, the worksheet they are of, and how to read on by rows', async () => {
        const chatId = await newChatOfAlice();
        const sheets = Array.from({ length: 22 }, (_, i) =>
          sheet(i + 1, `S${i + 1}`, i === 0 ? numbered('r', 300, 90) : 'x\n'),
        );
        const id = await ready(chatId, 'table', sheets);
        const sent = await send(chatId, [id]);
        const prompt = await promptFor(sent.messageId, sent.turnId);
        expect(prompt).toContain('22 worksheets: #1 "S1" (300 rows), #2 "S2" (1 row)');
        expect(prompt).toContain('#20 "S20" (1 row), and 2 more.');
        expect(prompt).not.toContain('#21 "S21"');
        expect(prompt).toMatch(
          /Its first \d+ lines \(worksheet #1 "S1"\); read on with read_attachment/,
        );
        expect(prompt).toContain('locator {"kind": "rows", "sheet": "S1", "from": ');
        expect((await recorded(id))[0]?.content).toMatchObject({
          locator: { kind: 'rows', sheet: '#1', from: 1 },
        });
        await finish(sent.turnId);
      });

      it('a worksheet’s name holding evaluation content, past the list’s twenty: the table’s text is not shown, and no name is', async () => {
        const chatId = await newChatOfAlice();
        const worker = await call<{ id: string }>('owner', 'propose_worker_definition', {
          kind: 'worker',
          definition: { systemPrompt: 'A worker for the worksheet seal.' },
        });
        await call('owner', 'publish_worker_definition', { definitionId: worker.id, version: 1 });
        const suite = await call<{ id: string; version: number }>('owner', 'create_eval_suite', {
          name: `sheets-${randomUUID().slice(0, 8)}`,
          workerDefinitionId: worker.id,
          workerDefinitionVersion: 1,
        });
        const held = 'the held back question asks which of three switches loses frames first today';
        // A small table, whole in the list: its 22nd worksheet's name a line the list does not
        // name but its whole text would.
        const id = await ready(
          chatId,
          'table',
          Array.from({ length: 22 }, (_, i) => sheet(i + 1, i === 21 ? held : `S${i + 1}`, 'x\n')),
        );
        // Added to the suite after the file was screened and read.
        await call('owner', 'add_eval_case', {
          suiteId: suite.id,
          suiteVersion: suite.version,
          partition: 'regression',
          split: 'holdout',
          title: 'Which switch loses frames first',
          input: held,
          fixtures: [],
          assertions: [{ expect: { path: 'result.summary', op: 'contains', value: 'switch' } }],
        });
        const sent = await send(chatId, [id]);
        const prompt = await promptFor(sent.messageId, sent.turnId);
        expect(prompt).toMatch(
          /, 22 worksheets\. Its text is not shown: it holds content reserved for evaluation\./,
        );
        expect(prompt).not.toContain(held);
        expect(prompt).not.toContain('"S1"');
        expect(await recorded(id)).toEqual([]);
        await finish(sent.turnId);
      });
    });
  },
);
