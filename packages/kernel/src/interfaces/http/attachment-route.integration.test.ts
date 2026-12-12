import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ATTACHMENT_FILE_BYTES_CEILING, AttachmentUploadResultWireSchema } from '@nexttime/shared';
import type { AttachmentWire } from '@nexttime/shared';
import { generateKeyPair } from 'jose';
import type { CryptoKey } from 'jose';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import {
  createAttachmentProcessor,
  setAttachmentProcessor,
  unsetAttachmentProcessor,
} from '../../application/attachment/index.js';
import { subscribeToChatPushEvents } from '../../application/chat/index.js';
import { withAdminClient } from '../../application/gateway/auth.js';
import {
  CONSOLE_SESSION_COOKIE,
  findUserByLogin,
  setUserPassword,
} from '../../application/identity/index.js';
import {
  type PlatformSettings,
  readPlatformSettings,
  updatePlatformSettings,
} from '../../application/platform/index.js';
import { addPrincipal, createWorkspace } from '../../cli/bootstrap.js';
import { HANDLE_SIGNING_ALG, issueHandle } from '../../governance/capability/index.js';
import { createServer } from '../../index.js';
import { attachmentContentDisposition } from './attachment-route.js';

/**
 * interfaces/http/attachment-route (C-005 AT1) over real HTTP (`app.inject`) and real Postgres:
 * the upload takes the raw bytes of one file whatever its content type, from a person — an API
 * key, or the console session with the CSRF header — and never from a Handle; who is asking is
 * settled before the body is read, so an unauthenticated request past the size ceiling is a 401,
 * not a 413. The query is checked (400), the service's refusals come back at the contract's
 * statuses, and an upload that added an attachment is pushed to its Chat. The download answers
 * the original to its uploader as a file the browser neither sniffs nor renders. What the service
 * decides is attachment-service.integration.test.ts's.
 *
 * DB-gated. The platform settings are one global row: this file turns attachments on for its run
 * and puts the switch back after.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const CSRF = { 'x-requested-with': 'nexttime' };
const SUMMARY = {
  chars: 1,
  lines: 1,
  pages: null,
  sheets: null,
  rows: null,
  width: null,
  height: null,
  ocr: false,
};

describe('attachmentContentDisposition', () => {
  it('names the file as uploaded in filename*, and gives an ASCII stand-in that cannot end the header', () => {
    expect(attachmentContentDisposition('notes.txt')).toBe(
      `attachment; filename="notes.txt"; filename*=UTF-8''notes.txt`,
    );
    expect(attachmentContentDisposition('报告 "v1" (final)*\\.txt')).toBe(
      `attachment; filename="__ _v1_ (final)*_.txt"; filename*=UTF-8''%E6%8A%A5%E5%91%8A%20%22v1%22%20%28final%29%2A%5C.txt`,
    );
    expect(attachmentContentDisposition("it's;a=b.md")).toBe(
      `attachment; filename="it's;a=b.md"; filename*=UTF-8''it%27s%3Ba%3Db.md`,
    );
  });
});

describe.runIf(DATABASE_URL !== undefined)(
  'attachment routes — C-005 AT1 (integration, real Postgres, HTTP via app.inject)',
  () => {
    let pool: Pool;
    let privateKey: CryptoKey;
    let publicKey: CryptoKey;
    let workspaceId: string;
    let ownerKey: string;
    let alice: { principalId: string; apiKey: string; login: string };
    let keptSettings: PlatformSettings;
    let app: ReturnType<typeof createServer>;

    const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
    const setPlatform = (patch: Partial<PlatformSettings>) =>
      withAdminClient(pool, (client) => updatePlatformSettings(client, patch, null));

    async function newChatOf(key: string): Promise<string> {
      const response = await app.inject({
        method: 'POST',
        url: '/api/cap/new_chat',
        headers: { ...bearer(key), 'content-type': 'application/json' },
        payload: {},
      });
      expect(response.statusCode).toBe(200);
      return response.json().result.id as string;
    }

    const uploadUrl = (chatId: string, filename: string) =>
      `/api/attachments?chatId=${chatId}&filename=${encodeURIComponent(filename)}`;

    const upload = (
      headers: Record<string, string>,
      chatId: string,
      filename: string,
      body: string | Buffer,
      contentType = 'application/octet-stream',
    ) =>
      app.inject({
        method: 'POST',
        url: uploadUrl(chatId, filename),
        headers: { ...headers, 'content-type': contentType },
        payload: body,
      });

    const makeReady = (attachmentId: string) =>
      withWorkspace(
        pool,
        { workspaceId, principalId: alice.principalId },
        (client) =>
          client.query(
            `update attachments set status = 'ready', stage = null, summary = $3
              where workspace_id = $1 and id = $2`,
            [workspaceId, attachmentId, SUMMARY],
          ),
        { skipRoleSwitch: true },
      );

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      const pair = await generateKeyPair(HANDLE_SIGNING_ALG, { crv: 'Ed25519' });
      privateKey = pair.privateKey;
      publicKey = pair.publicKey;
      const created = await createWorkspace(
        pool,
        `at1-routes-${randomUUID().slice(0, 8)}`,
        'Owner',
      );
      workspaceId = created.workspaceId;
      ownerKey = created.apiKey;
      alice = await addPrincipal(pool, workspaceId, `Alice ${randomUUID().slice(0, 8)}`);
      keptSettings = (await withAdminClient(pool, readPlatformSettings)).settings;
      await setPlatform({ attachmentsEnabled: true });
      app = createServer({
        pool,
        loadHandlePublicKey: async () => publicKey,
        loadHandlePrivateKey: async () => privateKey,
      });
    });

    afterAll(async () => {
      await setPlatform({
        attachmentsEnabled: keptSettings.attachmentsEnabled,
        attachmentDocumentsEnabled: keptSettings.attachmentDocumentsEnabled,
      });
      await app?.close();
      await pool.end();
    });

    describe('POST /api/attachments', () => {
      it('takes the raw bytes whatever the content type says, and pushes the new attachment to its Chat', async () => {
        const chatId = await newChatOf(alice.apiKey);
        const pushed: AttachmentWire[] = [];
        const unsubscribe = subscribeToChatPushEvents(chatId, (event) => {
          if (event.type === 'chat.attachment') pushed.push(event.attachment);
        });
        try {
          // Bodies a JSON or form parser would have decoded: kept byte for byte.
          for (const [filename, body, contentType] of [
            ['a.json', '{"a": 1}', 'application/json'],
            ['b.txt', 'a=1&b=%20', 'application/x-www-form-urlencoded'],
            ['c.md', '# 标题\n', 'text/plain'],
          ] as const) {
            const response = await upload(
              bearer(alice.apiKey),
              chatId,
              filename,
              body,
              contentType,
            );
            expect(response.statusCode, filename).toBe(200);
            const result = AttachmentUploadResultWireSchema.parse(response.json().result);
            expect(result).toMatchObject({
              duplicate: false,
              attachment: {
                chatId,
                filename,
                category: 'text',
                sizeBytes: Buffer.byteLength(body),
                status: 'processing',
              },
            });
            const stored = await pool.query<{ bytes: Buffer }>(
              `select c.bytes from attachment_contents c join attachments a
                  on a.workspace_id = c.workspace_id and a.fingerprint = c.fingerprint
                 and a.uploaded_by = c.owner_id
                where a.id = $1`,
              [result.attachment.id],
            );
            expect(stored.rows[0]?.bytes.toString('utf8'), filename).toBe(body);
          }
          expect(pushed.map((attachment) => attachment.filename)).toEqual([
            'a.json',
            'b.txt',
            'c.md',
          ]);
          // The same file again: the first upload, not pushed again.
          const again = await upload(bearer(alice.apiKey), chatId, 'a.json', '{"a": 1}');
          expect(again.statusCode).toBe(200);
          expect(again.json().result.duplicate).toBe(true);
          expect(pushed).toHaveLength(3);
        } finally {
          unsubscribe();
        }
      });

      it("refuses a caller who is not a person's: no credentials 401, a bearer Handle 403", async () => {
        const chatId = await newChatOf(alice.apiKey);
        const none = await upload({}, chatId, 'a.txt', 'x');
        expect(none.statusCode).toBe(401);
        const token = await withWorkspace(
          pool,
          { workspaceId, principalId: alice.principalId },
          async (client) => {
            const session = await client.query<{ id: string }>(
              `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
               values ($1, $2, 'mcp_session', $2, 'active') returning id`,
              [workspaceId, alice.principalId],
            );
            const issued = await issueHandle(client, {
              sessionId: session.rows[0]?.id as string,
              scope: { capabilities: ['list_chat_attachments'], resources: {} },
              ttlSeconds: 3600,
              privateKey,
              basis: { kind: 'role', role: 'member', credential: null },
            });
            return issued.token;
          },
        );
        const handle = await upload(bearer(token), chatId, 'a.txt', 'x');
        expect(handle.statusCode).toBe(403);
        expect(handle.json()).toMatchObject({ ok: false, error: { code: 'forbidden' } });
        const stored = await pool.query('select 1 from attachments where chat_id = $1', [chatId]);
        expect(stored.rowCount).toBe(0);
      });

      it('settles who is asking before reading the body: past the size ceiling, unauthenticated is 401 and a person 413', async () => {
        const chatId = await newChatOf(alice.apiKey);
        const tooBig = Buffer.alloc(ATTACHMENT_FILE_BYTES_CEILING + 1, 0x61);
        const anonymous = await upload({}, chatId, 'a.txt', tooBig);
        expect(anonymous.statusCode).toBe(401);
        const person = await upload(bearer(alice.apiKey), chatId, 'a.txt', tooBig);
        expect(person.statusCode).toBe(413);
        expect(person.json()).toEqual({
          ok: false,
          error: {
            code: 'too_large',
            message: `the file is larger than ${ATTACHMENT_FILE_BYTES_CEILING} bytes`,
            details: { limitBytes: ATTACHMENT_FILE_BYTES_CEILING },
          },
        });
      });

      it('the console session needs the CSRF header to upload, and the download does not', async () => {
        const password = 'correct horse battery staple';
        const user = await findUserByLogin(pool, alice.login);
        if (!user) throw new Error('fixture: no user for alice');
        await setUserPassword(pool, user.id, password, { mustChangePassword: false });
        const login = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: { ...CSRF, 'content-type': 'application/json' },
          payload: { login: alice.login, password },
        });
        expect(login.statusCode).toBe(200);
        const setCookie = [login.headers['set-cookie']].flat()[0] as string;
        const cookie = setCookie.split(';')[0] as string;
        expect(cookie.startsWith(`${CONSOLE_SESSION_COOKIE}=`)).toBe(true);
        const session = { cookie, 'x-workspace-id': workspaceId };

        const chatId = await newChatOf(alice.apiKey);
        const noHeader = await upload(session, chatId, 'a.txt', 'hello');
        expect(noHeader.statusCode).toBe(403);
        expect(noHeader.json()).toMatchObject({ error: { code: 'csrf_header_required' } });
        const withHeader = await upload({ ...session, ...CSRF }, chatId, 'a.txt', 'hello');
        expect(withHeader.statusCode).toBe(200);
        const attachmentId = withHeader.json().result.attachment.id as string;
        await makeReady(attachmentId);
        const download = await app.inject({
          method: 'GET',
          url: `/api/attachments/${attachmentId}/content`,
          headers: session,
        });
        expect(download.statusCode).toBe(200);
        expect(download.body).toBe('hello');
      });

      it('checks the query (400) and answers the service refusals at the contract statuses', async () => {
        const chatId = await newChatOf(alice.apiKey);
        for (const url of [
          '/api/attachments?filename=a.txt',
          '/api/attachments?chatId=not-a-uuid&filename=a.txt',
          `/api/attachments?chatId=${chatId}`,
          uploadUrl(chatId, 'a/b.txt'),
          uploadUrl(chatId, 'x'.repeat(256)),
        ]) {
          const response = await app.inject({
            method: 'POST',
            url,
            headers: bearer(alice.apiKey),
            payload: 'x',
          });
          expect(response.statusCode, url).toBe(400);
          expect(response.json(), url).toMatchObject({ error: { code: 'invalid_params' } });
        }
        const ownersChat = await newChatOf(ownerKey);
        const notOwn = await upload(bearer(alice.apiKey), ownersChat, 'a.txt', 'x');
        expect(notOwn.statusCode).toBe(404);
        expect(notOwn.json()).toMatchObject({ error: { code: 'not_found' } });
        const binary = await upload(bearer(alice.apiKey), chatId, 'a.bin', Buffer.from([0, 1, 2]));
        expect(binary.statusCode).toBe(415);
        expect(binary.json()).toMatchObject({ error: { code: 'unsupported_type' } });
        // A file name is free text, written under the rule every such text is.
        const named = await upload(
          bearer(alice.apiKey),
          chatId,
          'password=abcdefghijklmnop.txt',
          'x',
        );
        expect(named.statusCode).toBe(400);
        expect(named.json()).toMatchObject({
          error: { code: 'credentials_in_text', details: { field: 'filename' } },
        });
        expect(named.body).not.toContain('abcdefghijklmnop');

        await setPlatform({ attachmentsEnabled: false });
        try {
          const off = await upload(bearer(alice.apiKey), chatId, 'a.txt', 'x');
          expect(off.statusCode).toBe(415);
          expect(off.json()).toMatchObject({
            error: { code: 'unsupported_type', details: { reason: 'turned_off' } },
          });
        } finally {
          await setPlatform({ attachmentsEnabled: true });
        }
      });
      // C-005 AT4c (docs/attachment-parser-design-2026-12-11.md §7.1): a document, table or PDF is
      // taken only by a kernel that hands them to a parser — the one its background services run.
      it('a PDF: refused not_supported_yet by a kernel with no parser, taken by one with a parser', async () => {
        const chatId = await newChatOf(alice.apiKey);
        const pdf = Buffer.from(`%PDF-1.7 fake ${randomUUID()}\n`);
        await setPlatform({ attachmentDocumentsEnabled: true });
        try {
          const none = await upload(bearer(alice.apiKey), chatId, 'paper.pdf', pdf);
          expect(none.statusCode).toBe(415);
          expect(none.json()).toMatchObject({
            error: {
              code: 'unsupported_type',
              details: { category: 'pdf', reason: 'not_supported_yet' },
            },
          });
          const processor = createAttachmentProcessor(pool, {
            parser: {
              parse: async () => ({ kind: 'not_reached', why: 'not_connected' }),
              healthy: async () => true,
            },
          });
          setAttachmentProcessor(processor);
          try {
            const taken = await upload(bearer(alice.apiKey), chatId, 'paper.pdf', pdf);
            expect(taken.statusCode).toBe(200);
            expect(AttachmentUploadResultWireSchema.parse(taken.json().result)).toMatchObject({
              duplicate: false,
              attachment: { category: 'pdf', status: 'processing' },
            });
            await processor.idle();
          } finally {
            unsetAttachmentProcessor(processor);
          }
        } finally {
          await setPlatform({
            attachmentDocumentsEnabled: keptSettings.attachmentDocumentsEnabled,
          });
        }
      });
    });

    // #1731 (credentials seat, P1): the file name travels in the query, which Fastify logs before
    // anything checks it — a name refused as a credential must not be kept by the log either
    // (index.test.ts covers the request no one is signed in for, and the 404).
    it('a file name refused as a credential stays out of the access log', async () => {
      const secret = 'zqxjwvkpmbtrhd';
      const lines: string[] = [];
      const logged = createServer(
        {
          pool,
          loadHandlePublicKey: async () => publicKey,
          loadHandlePrivateKey: async () => privateKey,
        },
        { logger: { level: 'info', stream: { write: (line: string) => lines.push(line) } } },
      );
      try {
        const chatId = await newChatOf(alice.apiKey);
        const response = await logged.inject({
          method: 'POST',
          url: uploadUrl(chatId, `password=${secret}.txt`),
          headers: { ...bearer(alice.apiKey), 'content-type': 'application/octet-stream' },
          payload: 'x',
        });
        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({ error: { code: 'credentials_in_text' } });
        const incoming = lines
          .map((line) => JSON.parse(line) as { msg?: string; req?: { url?: string } })
          .filter((entry) => entry.msg === 'incoming request');
        expect(incoming.map((entry) => entry.req?.url)).toEqual([
          '/api/attachments?chatId=REDACTED&filename=REDACTED',
        ]);
        expect(lines.join('')).not.toContain(secret);
      } finally {
        await logged.close();
      }
    });

    describe('GET /api/attachments/:id/content', () => {
      it('the original to its uploader, as a download the browser neither sniffs nor renders', async () => {
        const chatId = await newChatOf(alice.apiKey);
        const body = '<script>alert(1)</script>\n';
        const uploaded = await upload(bearer(alice.apiKey), chatId, '页面 "x".txt', body);
        expect(uploaded.statusCode).toBe(200);
        const attachmentId = uploaded.json().result.attachment.id as string;

        const notReady = await app.inject({
          method: 'GET',
          url: `/api/attachments/${attachmentId}/content`,
          headers: bearer(alice.apiKey),
        });
        expect(notReady.statusCode).toBe(409);
        expect(notReady.json()).toMatchObject({ error: { code: 'attachment_not_ready' } });

        await makeReady(attachmentId);
        const response = await app.inject({
          method: 'GET',
          url: `/api/attachments/${attachmentId}/content`,
          headers: bearer(alice.apiKey),
        });
        expect(response.statusCode).toBe(200);
        expect(response.body).toBe(body);
        expect(response.headers).toMatchObject({
          'content-type': 'text/plain; charset=utf-8',
          'content-length': String(Buffer.byteLength(body)),
          'content-disposition': attachmentContentDisposition('页面 "x".txt'),
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-store',
        });

        const owner = await app.inject({
          method: 'GET',
          url: `/api/attachments/${attachmentId}/content`,
          headers: bearer(ownerKey),
        });
        expect(owner.statusCode).toBe(403);
        expect(owner.json()).toMatchObject({ error: { code: 'forbidden' } });
        for (const [url, status] of [
          [`/api/attachments/${randomUUID()}/content`, 404],
          ['/api/attachments/not-a-uuid/content', 400],
        ] as const) {
          const refused = await app.inject({ method: 'GET', url, headers: bearer(alice.apiKey) });
          expect(refused.statusCode, url).toBe(status);
        }
        const anonymous = await app.inject({
          method: 'GET',
          url: `/api/attachments/${attachmentId}/content`,
        });
        expect(anonymous.statusCode).toBe(401);
      });
    });
  },
);
