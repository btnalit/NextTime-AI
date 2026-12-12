import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ATTACHMENT_CATEGORY_VALUES,
  ATTACHMENT_LIST_MAX_LIMIT,
  AttachmentLimitsWireSchema,
  type AttachmentWire,
  AttachmentWireSchema,
  type Role,
  SECRET_FIELD_MASK,
  listEnvelope,
} from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { mapCapabilityError } from '../../interfaces/http/capability-route.js';
import {
  ATTACHMENT_RETENTION_PRINCIPAL_DISPLAY_NAME,
  AttachmentError,
  AttachmentUploadError,
  downloadAttachment,
  expireAttachmentsOnce,
  uploadAttachment,
} from '../attachment/index.js';
import { newChat, subscribeToChatPushEvents } from '../chat/index.js';
import type { ChatPushEvent } from '../chat/push.js';
import {
  type PlatformSettings,
  readPlatformSettings,
  updatePlatformSettings,
} from '../platform/index.js';
import { withAdminClient } from './auth.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * Integration tests (real Postgres; auto-skip without DATABASE_URL) for C-005 AT1: a person's
 * files in their own Chat — the upload and the download (the services the HTTP routes call), and
 * the `attachment` capabilities through `dispatchCapability` as the console and an agent call them.
 *
 *   - An upload goes into the uploader's own, unarchived Chat; what it is is judged from its bytes,
 *     and only a text is taken in AT1; it is held to the platform's size limit and the workspace's
 *     quota, and refused while the platform switch is off — each refusal storing nothing. The same
 *     content again into the same Chat is the first upload (I-AT2); into another Chat a new
 *     attachment on the content already held, counted once; another person's copy is their own.
 *   - The metadata: whoever may read the Chat — a workspace owner every one — and an agent its
 *     person's own Chats only. The original: its uploader alone, once it is ready.
 *   - A removal: the uploader's or a workspace owner's, of a ready one; again, nothing changes.
 *   - The retention sweep: a ready attachment of a Chat archived past the retention expires.
 * Every change is audited and pushed to the Chat once committed. What the database holds itself
 * to is attachment-schema.integration.test.ts's; the HTTP surface is attachment-route's.
 *
 * The platform settings are one global row: this file turns attachments on for its run and puts
 * the settings it changes back after.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const SUMMARY = {
  chars: 5,
  lines: 1,
  pages: null,
  sheets: null,
  rows: null,
  width: null,
  height: null,
  ocr: false,
};
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const AttachmentListSchema = listEnvelope(AttachmentWireSchema);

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

/** A Handle acting for `obo` — an agent, which reads only `obo`'s own Chats' attachments. */
function handleCaller(workspaceId: string, obo: string, capabilities: readonly string[]) {
  const now = Math.floor(Date.now() / 1000);
  return {
    channel: 'handle',
    claims: {
      ws: workspaceId,
      sid: randomUUID(),
      obo,
      scope: { capabilities: [...capabilities], resources: {} },
      jti: randomUUID(),
      iat: now,
      exp: now + 600,
    },
  } satisfies ResolvedCaller;
}

/** The refusal thrown by `call`, which must refuse. */
async function refusalOf(call: Promise<unknown>): Promise<unknown> {
  try {
    await call;
  } catch (err) {
    return err;
  }
  throw new Error('expected the call to be refused');
}

describe.runIf(DATABASE_URL !== undefined)(
  'chat attachments — C-005 AT1 upload, reads, download, removal, retention (integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID() };
    const roles: Record<keyof typeof ids, Role> = {
      owner: 'owner',
      alice: 'member',
      bob: 'member',
    };
    let keptSettings: PlatformSettings;

    const as = (who: keyof typeof ids) => humanCaller(workspaceId, ids[who], roles[who]);
    const call = (who: keyof typeof ids, name: string, params: Record<string, unknown>) =>
      dispatchCapability({ pool }, as(who), name, params);
    const refused = async (who: keyof typeof ids, name: string, params: Record<string, unknown>) =>
      mapCapabilityError(await refusalOf(call(who, name, params)));

    const admin = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: ids.owner }, fn, { skipRoleSwitch: true });
    const rows = <T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
      admin(async (client) => (await client.query(sql, [...params])).rows as T[]);
    const setPlatform = (patch: Partial<PlatformSettings>) =>
      withAdminClient(pool, (client) => updatePlatformSettings(client, patch, null));
    const setQuota = (bytes: number | null) =>
      admin(async (client) => {
        await client.query(
          "delete from quotas where workspace_id = $1 and key = 'attachment.storage_bytes'",
          [workspaceId],
        );
        if (bytes !== null) {
          await client.query(
            `insert into quotas (workspace_id, key, value, updated_by)
             values ($1, 'attachment.storage_bytes', $2::jsonb, $3)`,
            [workspaceId, JSON.stringify(bytes), ids.owner],
          );
        }
      });

    async function chatOf(
      who: keyof typeof ids,
      visibility: 'private' | 'workspace' = 'private',
    ): Promise<string> {
      return withWorkspace(pool, { workspaceId, principalId: ids[who] }, async (client) => {
        const chat = await newChat(client, workspaceId, ids[who], { title: 'files' });
        if (visibility === 'workspace') {
          await client.query(
            "update chats set visibility = 'workspace' where workspace_id = $1 and id = $2",
            [workspaceId, chat.id],
          );
        }
        return chat.id;
      });
    }

    const upload = (who: keyof typeof ids, chatId: string, filename: string, bytes: Buffer) =>
      withWorkspace(pool, { workspaceId, principalId: ids[who] }, (client) =>
        uploadAttachment(
          client,
          workspaceId,
          ids[who],
          { chatId, filename, bytes },
          { parserConfigured: false },
        ),
      );
    const uploadRefusal = async (
      who: keyof typeof ids,
      chatId: string,
      filename: string,
      bytes: Buffer,
    ): Promise<AttachmentUploadError> => {
      const err = await refusalOf(upload(who, chatId, filename, bytes));
      expect(err).toBeInstanceOf(AttachmentUploadError);
      return err as AttachmentUploadError;
    };

    /** Marked ready directly, with a fixed summary: what this file tests is what a ready file
     *  lists, downloads and removes as. Reading one to make it ready (`processAttachment`) is
     *  attachment-reads.integration.test.ts's. Done as its uploader, the only one who moves it
     *  out of processing. */
    const makeReady = async (attachmentId: string) => {
      const [row] = await rows<{ uploaded_by: string }>(
        'select uploaded_by from attachments where workspace_id = $1 and id = $2',
        [workspaceId, attachmentId],
      );
      await withWorkspace(
        pool,
        { workspaceId, principalId: row?.uploaded_by as string },
        (client) =>
          client.query(
            `update attachments set status = 'ready', stage = null, summary = $3
              where workspace_id = $1 and id = $2`,
            [workspaceId, attachmentId, SUMMARY],
          ),
        { skipRoleSwitch: true },
      );
    };
    async function readyAttachment(
      who: keyof typeof ids,
      chatId: string,
      text = `notes ${randomUUID()}`,
    ): Promise<AttachmentWire> {
      const { attachment } = await upload(who, chatId, 'notes.txt', Buffer.from(text));
      await makeReady(attachment.id);
      return AttachmentWireSchema.parse(
        await call(who, 'get_attachment', { attachmentId: attachment.id }),
      );
    }

    const counts = async () =>
      (
        await rows<{ attachments: number; contents: number; bytes: number; audit: number }>(
          `select (select count(*)::int from attachments where workspace_id = $1) as attachments,
                  (select count(*)::int from attachment_contents where workspace_id = $1) as contents,
                  (select coalesce(sum(size_bytes), 0)::int from attachment_contents
                    where workspace_id = $1) as bytes,
                  (select count(*)::int from audit_records
                    where workspace_id = $1 and action like 'attachment.%') as audit`,
          [workspaceId],
        )
      )[0];
    const auditOf = (attachmentId: string) =>
      rows<{ action: string; actor_principal_id: string; payload: Record<string, unknown> }>(
        `select action, actor_principal_id, payload from audit_records
          where workspace_id = $1 and resource_id = $2 and action like 'attachment.%'
          order by created_at, id`,
        [workspaceId, attachmentId],
      );

    /** Every `chat.attachment` pushed to `chatId` while `fn` runs. */
    async function pushedTo<T>(
      chatId: string,
      fn: () => Promise<T>,
    ): Promise<{ result: T; pushed: AttachmentWire[] }> {
      const pushed: AttachmentWire[] = [];
      const unsubscribe = subscribeToChatPushEvents(chatId, (event: ChatPushEvent) => {
        if (event.type === 'chat.attachment') pushed.push(event.attachment);
      });
      try {
        return { result: await fn(), pushed };
      } finally {
        unsubscribe();
      }
    }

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
            'at1-attachments',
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
      await setPlatform({ attachmentsEnabled: true });
    });

    afterAll(async () => {
      // One global row on the shared test database: never leave it changed for the next file.
      await setPlatform({
        attachmentsEnabled: keptSettings.attachmentsEnabled,
        attachmentImagesEnabled: keptSettings.attachmentImagesEnabled,
        attachmentDocumentsEnabled: keptSettings.attachmentDocumentsEnabled,
        attachmentLimits: keptSettings.attachmentLimits,
        attachmentRetentionDaysAfterArchive: keptSettings.attachmentRetentionDaysAfterArchive,
      });
      await pool.end();
    });

    describe('the upload', () => {
      it('a text into its own Chat: processing while it is screened, its content stored once, audited', async () => {
        const chatId = await chatOf('alice');
        const before = await counts();
        const outcome = await upload('alice', chatId, 'notes.md', Buffer.from('# hello\n'));
        expect(outcome).toMatchObject({ duplicate: false, created: true });
        expect(AttachmentWireSchema.parse(outcome.attachment)).toMatchObject({
          chatId,
          uploadedBy: ids.alice,
          filename: 'notes.md',
          category: 'text',
          mediaType: 'text/plain; charset=utf-8',
          sizeBytes: 8,
          status: 'processing',
          stage: 'screening',
          messageId: null,
          summary: null,
          error: null,
        });
        expect(outcome.attachment).not.toHaveProperty('fingerprint');
        expect(await counts()).toEqual({
          attachments: (before?.attachments ?? 0) + 1,
          contents: (before?.contents ?? 0) + 1,
          bytes: (before?.bytes ?? 0) + 8,
          audit: (before?.audit ?? 0) + 1,
        });
        expect(await auditOf(outcome.attachment.id)).toEqual([
          {
            action: 'attachment.upload',
            actor_principal_id: ids.alice,
            payload: {
              chatId,
              filename: 'notes.md',
              category: 'text',
              mediaType: 'text/plain; charset=utf-8',
              sizeBytes: 8,
              contentStored: true,
            },
          },
        ]);
      });

      it('the same content again into the same Chat is the first upload — nothing added (I-AT2)', async () => {
        const chatId = await chatOf('alice');
        const first = await upload('alice', chatId, 'a.txt', Buffer.from('same bytes'));
        const before = await counts();
        const again = await upload('alice', chatId, 'renamed.txt', Buffer.from('same bytes'));
        expect(again).toMatchObject({ duplicate: true, created: false });
        expect(again.attachment).toEqual(first.attachment);
        expect(await counts()).toEqual(before);
      });

      it('into another Chat: a new attachment on the content already held, counted once; another person holds their own copy', async () => {
        const text = `shared ${randomUUID()}`;
        const first = await upload('alice', await chatOf('alice'), 'a.txt', Buffer.from(text));
        const before = await counts();
        const second = await upload('alice', await chatOf('alice'), 'a.txt', Buffer.from(text));
        expect(second).toMatchObject({ duplicate: false, created: true });
        expect(second.attachment.id).not.toBe(first.attachment.id);
        const afterSecond = await counts();
        expect(afterSecond).toMatchObject({
          attachments: (before?.attachments ?? 0) + 1,
          contents: before?.contents,
          bytes: before?.bytes,
        });
        expect((await auditOf(second.attachment.id))[0]?.payload).toMatchObject({
          contentStored: false,
        });
        await upload('bob', await chatOf('bob'), 'a.txt', Buffer.from(text));
        expect(await counts()).toMatchObject({
          contents: (afterSecond?.contents ?? 0) + 1,
          bytes: (afterSecond?.bytes ?? 0) + Buffer.byteLength(text),
        });
      });

      it("refuses, storing nothing: switched off, someone else's or an archived Chat, a file it does not take, too large", async () => {
        const own = await chatOf('alice');
        const bobsShared = await chatOf('bob', 'workspace');
        const archived = await chatOf('alice');
        await call('alice', 'archive_chat', { chatId: archived });
        const before = await counts();

        await setPlatform({ attachmentsEnabled: false });
        try {
          const off = await uploadRefusal('alice', own, 'a.txt', Buffer.from('x'));
          expect(off).toMatchObject({
            code: 'unsupported_type',
            status: 415,
            details: { reason: 'turned_off' },
          });
        } finally {
          await setPlatform({ attachmentsEnabled: true });
        }
        expect(await uploadRefusal('alice', bobsShared, 'a.txt', Buffer.from('x'))).toMatchObject({
          code: 'not_found',
          status: 404,
        });
        expect(await uploadRefusal('alice', randomUUID(), 'a.txt', Buffer.from('x'))).toMatchObject(
          { code: 'not_found', status: 404 },
        );
        expect(await uploadRefusal('alice', archived, 'a.txt', Buffer.from('x'))).toMatchObject({
          code: 'chat_archived',
          status: 409,
        });
        for (const [filename, bytes] of [
          ['a.bin', Buffer.from([0x00, 0x01, 0x02])],
          ['page.html', Buffer.from('<p>hi</p>')],
          ['a.txt', Buffer.from([0xff, 0xfe, 0x00])],
        ] as const) {
          const refusal = await uploadRefusal('alice', own, filename, bytes);
          expect(refusal, filename).toMatchObject({ code: 'unsupported_type', status: 415 });
          expect(refusal.details, filename).toBeUndefined();
        }
        // An image while the image switch is off (AT3; the image upload itself is
        // attachment-images.integration.test.ts's).
        expect(await uploadRefusal('alice', own, 'photo.png', PNG)).toMatchObject({
          code: 'unsupported_type',
          status: 415,
          details: { category: 'image', reason: 'turned_off' },
        });

        const limits = keptSettings.attachmentLimits;
        await setPlatform({ attachmentLimits: { ...limits, maxFileBytes: 4 } });
        try {
          expect(await uploadRefusal('alice', own, 'a.txt', Buffer.from('12345'))).toMatchObject({
            code: 'too_large',
            status: 413,
            details: { limitBytes: 4 },
          });
          // At the limit is taken.
          await upload('alice', own, 'a.txt', Buffer.from('1234'));
        } finally {
          await setPlatform({ attachmentLimits: limits });
        }
        const after = await counts();
        expect(after?.attachments).toBe((before?.attachments ?? 0) + 1);
      });

      it('its name is free text: a suspected credential, or the mark a read put there, is refused storing nothing; names are shown as such text is', async () => {
        const chatId = await chatOf('alice');
        const fake = 'abcdefghijklmnopqrstuvwxyz0123';
        const before = await counts();
        const credential = mapCapabilityError(
          await refusalOf(upload('alice', chatId, `token=ghp_${fake}.txt`, Buffer.from('x'))),
        );
        expect(credential).toMatchObject({
          status: 400,
          code: 'credentials_in_text',
          details: { field: 'filename' },
        });
        expect(JSON.stringify(credential)).not.toContain(fake);
        expect(
          mapCapabilityError(
            await refusalOf(
              upload('alice', chatId, `notes ${SECRET_FIELD_MASK}.txt`, Buffer.from('x')),
            ),
          ),
        ).toMatchObject({
          status: 400,
          code: 'redacted_text_submitted',
          details: { field: 'filename' },
        });
        expect(await counts()).toEqual(before);

        // A name that only speaks of a secret is taken as it is.
        for (const filename of [
          'password-policy.md',
          'api_key_rotation.txt',
          'AWS_SECRET_KEY.txt',
        ]) {
          const { attachment } = await upload('alice', chatId, filename, Buffer.from(filename));
          expect(attachment.filename).toBe(filename);
        }
        // A character nobody sees — a bidi override turning the name around — is spelled out on
        // every read: the upload's answer and a read.
        const { attachment } = await upload(
          'alice',
          chatId,
          'invoice\u202efdp.txt',
          Buffer.from('y'),
        );
        const shown = 'invoice\\u{202E}fdp.txt';
        expect(attachment.filename).toBe(shown);
        expect(
          AttachmentWireSchema.parse(
            await call('alice', 'get_attachment', { attachmentId: attachment.id }),
          ).filename,
        ).toBe(shown);
      });

      it("past the workspace's quota: refused with what is held and the quota — content already held is not counted again", async () => {
        const chatId = await chatOf('alice');
        const held = await upload('alice', chatId, 'held.txt', Buffer.from(`held ${randomUUID()}`));
        const used = (await counts())?.bytes ?? 0;
        await setQuota(used + 5);
        try {
          const refusal = await uploadRefusal('alice', chatId, 'big.txt', Buffer.from('123456'));
          expect(refusal).toMatchObject({
            code: 'quota_exceeded',
            status: 409,
            details: { usedBytes: used, limitBytes: used + 5 },
          });
          // Up to the quota is taken; past it, even a byte is not.
          await upload('alice', chatId, 'fits.txt', Buffer.from('12345'));
          expect(
            await uploadRefusal('alice', await chatOf('alice'), 'x.txt', Buffer.from('x')),
          ).toMatchObject({ code: 'quota_exceeded' });
          // The same content as one already held takes no more: taken at the quota.
          const heldBytes = await admin(async (client) => {
            const result = await client.query<{ bytes: Buffer }>(
              `select c.bytes from attachment_contents c join attachments a
                  on a.workspace_id = c.workspace_id and a.fingerprint = c.fingerprint
                 and a.uploaded_by = c.owner_id
                where a.workspace_id = $1 and a.id = $2`,
              [workspaceId, held.attachment.id],
            );
            return result.rows[0]?.bytes as Buffer;
          });
          const reuse = await upload('alice', await chatOf('alice'), 'held.txt', heldBytes);
          expect(reuse).toMatchObject({ created: true, duplicate: false });
        } finally {
          await setQuota(null);
        }
      });
    });

    describe('the metadata reads', () => {
      it("list_chat_attachments: the Chat's attachments oldest first, every status, keyset-paged", async () => {
        const chatId = await chatOf('alice');
        const uploaded: string[] = [];
        for (let i = 0; i < 3; i += 1) {
          uploaded.push(
            (await upload('alice', chatId, `n${i}.txt`, Buffer.from(`n${i} ${randomUUID()}`)))
              .attachment.id,
          );
        }
        await makeReady(uploaded[1] as string);
        await call('alice', 'remove_attachment', { attachmentId: uploaded[1] });

        const all = AttachmentListSchema.parse(
          await call('alice', 'list_chat_attachments', { chatId }),
        );
        expect(all.items.map((item) => item.id)).toEqual(uploaded);
        expect(all.items.map((item) => item.status)).toEqual([
          'processing',
          'removed',
          'processing',
        ]);
        expect(all.nextCursor).toBeUndefined();

        const page1 = AttachmentListSchema.parse(
          await call('alice', 'list_chat_attachments', { chatId, limit: 2 }),
        );
        expect(page1.items.map((item) => item.id)).toEqual(uploaded.slice(0, 2));
        const page2 = AttachmentListSchema.parse(
          await call('alice', 'list_chat_attachments', {
            chatId,
            limit: 2,
            cursor: page1.nextCursor,
          }),
        );
        expect(page2.items.map((item) => item.id)).toEqual(uploaded.slice(2));
        expect(page2.nextCursor).toBeUndefined();

        const capped = AttachmentListSchema.parse(
          await call('alice', 'list_chat_attachments', {
            chatId,
            limit: ATTACHMENT_LIST_MAX_LIMIT + 1,
          }),
        );
        expect(capped.truncated).toBe(true);
        // A cursor this did not return starts from the beginning.
        const unknown = AttachmentListSchema.parse(
          await call('alice', 'list_chat_attachments', { chatId, cursor: 'not-a-cursor' }),
        );
        expect(unknown.items.map((item) => item.id)).toEqual(uploaded);
      });

      it('a person reads any Chat they may read — a workspace owner every one; anything else is 404, as an unknown id', async () => {
        const privateChat = await chatOf('alice');
        const sharedChat = await chatOf('alice', 'workspace');
        const inPrivate = await upload('alice', privateChat, 'p.txt', Buffer.from(randomUUID()));
        const inShared = await upload('alice', sharedChat, 's.txt', Buffer.from(randomUUID()));

        for (const who of ['alice', 'owner'] as const) {
          expect(
            AttachmentWireSchema.parse(
              await call(who, 'get_attachment', { attachmentId: inPrivate.attachment.id }),
            ).id,
          ).toBe(inPrivate.attachment.id);
          expect(
            AttachmentListSchema.parse(
              await call(who, 'list_chat_attachments', { chatId: privateChat }),
            ).items,
          ).toHaveLength(1);
        }
        expect(
          AttachmentWireSchema.parse(
            await call('bob', 'get_attachment', { attachmentId: inShared.attachment.id }),
          ).id,
        ).toBe(inShared.attachment.id);
        const unknownId = randomUUID();
        for (const [name, params] of [
          ['get_attachment', { attachmentId: inPrivate.attachment.id }],
          ['list_chat_attachments', { chatId: privateChat }],
          ['get_attachment', { attachmentId: unknownId }],
          ['list_chat_attachments', { chatId: unknownId }],
        ] as const) {
          expect(await refused('bob', name, params), name).toMatchObject({
            status: 404,
            code: 'not_found',
          });
        }
      });

      it("an agent reads its person's own Chats only — not one its person could read as a workspace owner", async () => {
        const alicesShared = await chatOf('alice', 'workspace');
        const ownersChat = await chatOf('owner');
        const inAlices = await upload('alice', alicesShared, 'a.txt', Buffer.from(randomUUID()));
        const inOwners = await upload('owner', ownersChat, 'o.txt', Buffer.from(randomUUID()));
        const reads = ['list_chat_attachments', 'get_attachment'];
        const agentOf = (who: keyof typeof ids, name: string, params: Record<string, unknown>) =>
          dispatchCapability({ pool }, handleCaller(workspaceId, ids[who], reads), name, params);

        expect(
          AttachmentWireSchema.parse(
            await agentOf('owner', 'get_attachment', { attachmentId: inOwners.attachment.id }),
          ).id,
        ).toBe(inOwners.attachment.id);
        for (const [name, params] of [
          ['get_attachment', { attachmentId: inAlices.attachment.id }],
          ['list_chat_attachments', { chatId: alicesShared }],
        ] as const) {
          const err = await refusalOf(agentOf('owner', name, params));
          expect(mapCapabilityError(err), name).toMatchObject({ status: 404, code: 'not_found' });
        }
        // The removal and the limits are a person's.
        const removal = await refusalOf(
          dispatchCapability(
            { pool },
            handleCaller(workspaceId, ids.alice, ['remove_attachment']),
            'remove_attachment',
            { attachmentId: inAlices.attachment.id },
          ),
        );
        expect(mapCapabilityError(removal).status).toBe(403);
      });

      it("get_attachment_limits: the platform's limits, what may be uploaded now, and the workspace's quota with what it holds", async () => {
        await setQuota(123_456_789);
        await setPlatform({ attachmentImagesEnabled: false, attachmentDocumentsEnabled: false });
        try {
          const limits = AttachmentLimitsWireSchema.parse(
            await call('bob', 'get_attachment_limits', {}),
          );
          const held = (await counts())?.bytes;
          expect(limits.storage).toEqual({ usedBytes: held, limitBytes: 123_456_789 });
          expect(limits.limits).toEqual(keptSettings.attachmentLimits);
          expect(limits.retentionDaysAfterArchive).toBe(
            keptSettings.attachmentRetentionDaysAfterArchive,
          );
          // Images off, and documents, tables and PDFs off (their own switch, AT4a design D-P5;
          // the order is design §7.1's, AT4c): each says it is turned off.
          expect(limits.categories).toEqual(
            ATTACHMENT_CATEGORY_VALUES.map((category) =>
              category === 'text'
                ? { category, available: true, unavailableReason: null }
                : { category, available: false, unavailableReason: 'turned_off' },
            ),
          );
          // Documents turned on: this file starts no background services, so this kernel has no
          // parser to hand them to — not supported, said only once the switch is on (an
          // available parser is attachment-parsed.integration.test.ts's).
          await setPlatform({ attachmentDocumentsEnabled: true });
          try {
            const documents = AttachmentLimitsWireSchema.parse(
              await call('bob', 'get_attachment_limits', {}),
            );
            expect(documents.categories).toEqual(
              ATTACHMENT_CATEGORY_VALUES.map((category) =>
                category === 'text'
                  ? { category, available: true, unavailableReason: null }
                  : category === 'image'
                    ? { category, available: false, unavailableReason: 'turned_off' }
                    : { category, available: false, unavailableReason: 'not_supported_yet' },
              ),
            );
          } finally {
            await setPlatform({ attachmentDocumentsEnabled: false });
          }
          await setPlatform({ attachmentsEnabled: false, attachmentDocumentsEnabled: true });
          try {
            const off = AttachmentLimitsWireSchema.parse(
              await call('bob', 'get_attachment_limits', {}),
            );
            expect(off.categories.map((entry) => entry.unavailableReason)).toEqual(
              ATTACHMENT_CATEGORY_VALUES.map(() => 'turned_off'),
            );
          } finally {
            await setPlatform({ attachmentsEnabled: true, attachmentDocumentsEnabled: false });
          }
        } finally {
          await setQuota(null);
        }
      });
    });

    describe('the original', () => {
      it('to its uploader alone, once ready: 409 before, 403 for anyone else who sees it, 404 for anyone who does not; audited', async () => {
        const chatId = await chatOf('alice', 'workspace');
        const text = `the original ${randomUUID()}`;
        const { attachment } = await upload('alice', chatId, 'o.txt', Buffer.from(text));
        const download = (who: keyof typeof ids, attachmentId = attachment.id) =>
          withWorkspace(pool, { workspaceId, principalId: ids[who] }, (client) =>
            downloadAttachment(client, workspaceId, ids[who], attachmentId),
          );

        expect(await refusalOf(download('alice'))).toMatchObject({
          code: 'attachment_not_ready',
        });
        await makeReady(attachment.id);
        const content = await download('alice');
        expect(content.bytes.toString('utf8')).toBe(text);
        expect(content.attachment).toMatchObject({ id: attachment.id, status: 'ready' });

        for (const who of ['owner', 'bob'] as const) {
          const err = await refusalOf(download(who));
          expect(err).toBeInstanceOf(AttachmentError);
          expect(mapCapabilityError(err), who).toMatchObject({ status: 403, code: 'forbidden' });
        }
        const privateChat = await chatOf('alice');
        const hidden = await readyAttachment('alice', privateChat);
        expect(mapCapabilityError(await refusalOf(download('bob', hidden.id)))).toMatchObject({
          status: 404,
          code: 'not_found',
        });

        await call('alice', 'remove_attachment', { attachmentId: attachment.id });
        expect(mapCapabilityError(await refusalOf(download('alice')))).toMatchObject({
          status: 409,
          code: 'attachment_removed',
        });
        expect((await auditOf(attachment.id)).map((row) => row.action)).toEqual([
          'attachment.upload',
          'attachment.download',
          'attachment.remove',
        ]);
      });
    });

    describe('remove_attachment', () => {
      it('by its uploader: removed, its content released in the same transaction, audited and pushed once committed', async () => {
        const chatId = await chatOf('alice');
        const ready = await readyAttachment('alice', chatId);
        const { result, pushed } = await pushedTo(chatId, () =>
          call('alice', 'remove_attachment', { attachmentId: ready.id }),
        );
        const removed = AttachmentWireSchema.parse(result);
        expect(removed).toMatchObject({
          status: 'removed',
          removedBy: ids.alice,
          summary: SUMMARY,
        });
        expect(removed.removedAt).not.toBeNull();
        expect(pushed).toEqual([removed]);
        const left = await rows(
          `select 1 from attachment_contents c join attachments a
              on a.workspace_id = c.workspace_id and a.fingerprint = c.fingerprint
             and a.uploaded_by = c.owner_id
            where a.workspace_id = $1 and a.id = $2`,
          [workspaceId, ready.id],
        );
        expect(left).toEqual([]);
        const audit = await auditOf(ready.id);
        expect(audit.at(-1)).toMatchObject({
          action: 'attachment.remove',
          actor_principal_id: ids.alice,
          payload: { chatId, filename: 'notes.txt', uploadedBy: ids.alice },
        });

        // Again: unchanged, neither audited nor pushed.
        const again = await pushedTo(chatId, () =>
          call('alice', 'remove_attachment', { attachmentId: ready.id }),
        );
        expect(again.result).toEqual(removed);
        expect(again.pushed).toEqual([]);
        expect(await auditOf(ready.id)).toEqual(audit);
      });

      it('by a workspace owner: removed by them; by another member who sees it: 403; while processing: 409', async () => {
        const chatId = await chatOf('alice', 'workspace');
        const ready = await readyAttachment('alice', chatId);
        expect(await refused('bob', 'remove_attachment', { attachmentId: ready.id })).toMatchObject(
          {
            status: 403,
            code: 'forbidden',
          },
        );
        expect(
          AttachmentWireSchema.parse(
            await call('alice', 'get_attachment', { attachmentId: ready.id }),
          ).status,
        ).toBe('ready');
        expect(
          AttachmentWireSchema.parse(
            await call('owner', 'remove_attachment', { attachmentId: ready.id }),
          ),
        ).toMatchObject({ status: 'removed', removedBy: ids.owner });

        const { attachment } = await upload('alice', chatId, 'p.txt', Buffer.from(randomUUID()));
        expect(
          await refused('alice', 'remove_attachment', { attachmentId: attachment.id }),
        ).toMatchObject({ status: 409, code: 'illegal_transition' });
        expect(
          await refused('bob', 'remove_attachment', { attachmentId: randomUUID() }),
        ).toMatchObject({ status: 404, code: 'not_found' });
      });
    });

    describe('the retention sweep', () => {
      it('expires a ready attachment of a Chat archived past the retention, and nothing else; audited by the platform', async () => {
        const days = keptSettings.attachmentRetentionDaysAfterArchive;
        const archiveAgo = async (chatId: string, ageDays: number) =>
          admin((client) =>
            client.query(
              `update chats set archived_at = now() - make_interval(days => $3)
                where workspace_id = $1 and id = $2`,
              [workspaceId, chatId, ageDays],
            ),
          );
        const old = await chatOf('alice');
        const recent = await chatOf('alice');
        const active = await chatOf('alice');
        const expiring = await readyAttachment('alice', old);
        const stillProcessing = await upload('alice', old, 'p.txt', Buffer.from(randomUUID()));
        const keptRecent = await readyAttachment('alice', recent);
        const keptActive = await readyAttachment('alice', active);
        await archiveAgo(old, days + 1);
        await archiveAgo(recent, days - 1);

        const { result, pushed } = await pushedTo(old, () => expireAttachmentsOnce(pool));
        expect(result.expired).toBeGreaterThanOrEqual(1);
        expect(pushed.map((attachment) => [attachment.id, attachment.status])).toEqual([
          [expiring.id, 'expired'],
        ]);
        const status = async (id: string) =>
          AttachmentWireSchema.parse(await call('alice', 'get_attachment', { attachmentId: id }));
        expect(await status(expiring.id)).toMatchObject({
          status: 'expired',
          removedBy: null,
          summary: SUMMARY,
        });
        expect((await status(stillProcessing.attachment.id)).status).toBe('processing');
        expect((await status(keptRecent.id)).status).toBe('ready');
        expect((await status(keptActive.id)).status).toBe('ready');

        const retention = await rows<{ id: string }>(
          `select id from principals
            where workspace_id = $1 and kind = 'service' and display_name = $2`,
          [workspaceId, ATTACHMENT_RETENTION_PRINCIPAL_DISPLAY_NAME],
        );
        expect(retention).toHaveLength(1);
        expect((await auditOf(expiring.id)).at(-1)).toEqual({
          action: 'attachment.expire',
          actor_principal_id: retention[0]?.id,
          payload: {
            chatId: old,
            filename: 'notes.txt',
            uploadedBy: ids.alice,
            reason: 'retention',
          },
        });

        // Archived past the retention once, unarchived since: kept.
        await archiveAgo(recent, days + 1);
        await call('alice', 'unarchive_chat', { chatId: recent });
        const second = await pushedTo(recent, () => expireAttachmentsOnce(pool));
        expect(second.pushed).toEqual([]);
        expect((await status(keptRecent.id)).status).toBe('ready');
      });
    });
  },
);
