import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ATTACHMENT_CATEGORY_VALUES,
  ATTACHMENT_IMAGE_MAX_PIXELS,
  type AttachmentLimitsWire,
  AttachmentLimitsWireSchema,
  AttachmentReadWireSchema,
  AttachmentWireSchema,
  type Role,
} from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { createBackgroundServices } from '../../index.js';
import {
  ATTACHMENT_PROMPT_IMAGE_BUDGET_BYTES,
  type AttachmentPrompt,
  AttachmentUploadError,
  attachmentPromptFor,
  entryAgentModel,
  processAttachment,
  uploadAttachment,
} from '../attachment/index.js';
import { newChat } from '../chat/index.js';
import type { AgentRuntime, StartTurnInput } from '../host-bridge/index.js';
import {
  type PlatformSettings,
  readPlatformSettings,
  updatePlatformSettings,
} from '../platform/index.js';
import { withAdminClient } from './auth.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * Integration tests (real Postgres; auto-skip without DATABASE_URL) for C-005 AT3: images.
 *
 *   - **The switch** (design D1): images are taken only while their own platform switch is on,
 *     and never while attachments are off — `turned_off`, said before anything about the model.
 *   - **The model** (§4.7 item 4): an image goes to the model the uploader's entry agent's next Turn
 *     starts with — their own within the workspace's policy, else the published entry
 *     WorkerDefinition's — so it is taken only when the model catalog says that model sees images
 *     (`vision`); no model, one the catalog does not list, a catalog that cannot be read: 409
 *     `model_no_vision` at the upload, nothing stored. `get_attachment_limits` says the same.
 *   - **Processing**: the header gives the size (`image.ts`); ready with no segments and its
 *     Source; a header that gives no size, or more than `ATTACHMENT_IMAGE_MAX_PIXELS` pixels,
 *     fails it (`parse_failed`).
 *   - **The prompt** (design 4.15): a ready image goes to the model with the message that carries
 *     it — its stored bytes, `image N` in the list, a `whole` read on the Turn — when images are
 *     on and the model the Turn starts with sees them, asked again when the prompt is made; else,
 *     and past `ATTACHMENT_PROMPT_IMAGE_BUDGET_BYTES` of one message's images, the list says it was
 *     not given and why. Through `createBackgroundServices`, the runtime gets them beside the text,
 *     and no row (outbox, audit, Observation, message) holds their bytes.
 * Every value is fake. The platform settings are one global row, and the model catalog is the
 * process's `MODELS_JSON_FILE`: this file sets both for its run and puts them back after.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const MIB = 1024 * 1024;

/** A model the catalog says sees images, and one it says takes text only. */
const SEES = 'fake/eye';
const BLIND = 'fake/text';

/** A PNG chunk: its length, type, data and a CRC (zero: nothing reads it). */
function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  return out;
}

/** A PNG: its signature, `IHDR` (all the platform reads of one), the chunks in `between`, an `IDAT`
 *  of `idatBytes` filler bytes and `IEND` — without the data and the end it is a broken file, not
 *  given to a model (#1737 review). {@link PNG_BYTES} long with nothing between and the default
 *  data. */
function png(
  width: number,
  height: number,
  options: { readonly between?: readonly Buffer[]; readonly idatBytes?: number } = {},
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    ...(options.between ?? []),
    pngChunk('IDAT', Buffer.alloc(options.idatBytes ?? 3, 1)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
/** {@link png}'s length with nothing between and the default data: 8 + 25 + 15 + 12. */
const PNG_BYTES = 60;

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
  'chat attachments — C-005 AT3 images: the switch, the model, the header (integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let catalogDir: string;
    let keptCatalog: string | undefined;
    let keptSettings: PlatformSettings;
    const ids = { owner: randomUUID(), alice: randomUUID() };
    const roles: Record<keyof typeof ids, Role> = { owner: 'owner', alice: 'member' };
    /** Each upload a new image: the same bytes again would be the first upload. */
    let nextWidth = 100;
    const freshPng = () => png(nextWidth++, 50);

    const call = <T = unknown>(who: keyof typeof ids, name: string, params: object) =>
      dispatchCapability(
        { pool },
        humanCaller(workspaceId, ids[who], roles[who]),
        name,
        params as Record<string, unknown>,
      ) as Promise<T>;
    const admin = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: ids.owner }, fn, { skipRoleSwitch: true });
    const rows = <T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
      admin(async (client) => (await client.query(sql, [...params])).rows as T[]);
    const setPlatform = (patch: Partial<PlatformSettings>) =>
      withAdminClient(pool, (client) => updatePlatformSettings(client, patch, null));

    /** What decides alice's entry agent's model: her own, the workspace's policy, the published
     *  entry WorkerDefinition's. `undefined` leaves none. */
    async function setModels(models: {
      own?: string;
      policyDefault?: string;
      allowed?: readonly string[];
      entry?: string;
    }) {
      await admin(async (client) => {
        await client.query('delete from agent_profiles where workspace_id = $1', [workspaceId]);
        await client.query('delete from agent_policies where workspace_id = $1', [workspaceId]);
        await client.query(
          `update worker_definitions set status = 'deprecated'
            where workspace_id = $1 and kind = 'entry' and status = 'published'`,
          [workspaceId],
        );
        if (models.own !== undefined) {
          await client.query(
            `insert into agent_profiles (workspace_id, principal_id, model, updated_by)
             values ($1, $2, $3, $2)`,
            [workspaceId, ids.alice, models.own],
          );
        }
        if (models.policyDefault !== undefined || models.allowed !== undefined) {
          await client.query(
            `insert into agent_policies (workspace_id, allowed_models, default_model, updated_by)
             values ($1, $2::jsonb, $3, $4)`,
            [
              workspaceId,
              JSON.stringify(models.allowed ?? []),
              models.policyDefault ?? null,
              ids.owner,
            ],
          );
        }
        if (models.entry !== undefined) {
          await client.query(
            `insert into worker_definitions (workspace_id, id, version, kind, status, definition,
               proposed_by, published_at)
             values ($1, $2, 1, 'entry', 'published', $3::jsonb, $4, now())`,
            [workspaceId, randomUUID(), JSON.stringify({ model: models.entry }), ids.owner],
          );
        }
      });
    }

    const chat = () =>
      withWorkspace(pool, { workspaceId, principalId: ids.alice }, async (client) => {
        return (await newChat(client, workspaceId, ids.alice, { title: 'pictures' })).id;
      });
    const upload = (chatId: string, bytes: Buffer, filename = 'photo.png') =>
      withWorkspace(pool, { workspaceId, principalId: ids.alice }, (client) =>
        uploadAttachment(
          client,
          workspaceId,
          ids.alice,
          { chatId, filename, bytes },
          { parserConfigured: false },
        ),
      );
    const uploadRefusal = async (chatId: string, bytes: Buffer) => {
      const err = await refusalOf(upload(chatId, bytes));
      expect(err).toBeInstanceOf(AttachmentUploadError);
      const { code, status, details } = err as AttachmentUploadError;
      return { code, status, details };
    };
    const processed = (attachmentId: string) =>
      processAttachment(
        pool,
        { workspaceId, attachmentId, uploadedBy: ids.alice },
        { pause: async () => {} },
      );
    const limits = async () =>
      AttachmentLimitsWireSchema.parse(await call('alice', 'get_attachment_limits', {}));
    const imageAvailability = (wire: AttachmentLimitsWire) =>
      wire.categories.find((entry) => entry.category === 'image');
    const held = async () => {
      const [counts] = await rows<{ attachments: number; contents: number }>(
        `select (select count(*)::int from attachments where workspace_id = $1) as attachments,
                (select count(*)::int from attachment_contents where workspace_id = $1) as contents`,
        [workspaceId],
      );
      return counts;
    };
    const writeCatalog = (models: Record<string, readonly string[]>) => {
      const providers: Record<string, { models: { id: string; input: readonly string[] }[] }> = {};
      for (const [ref, input] of Object.entries(models)) {
        const [provider, model] = ref.split('/') as [string, string];
        providers[provider] ??= { models: [] };
        providers[provider].models.push({ id: model, input });
      }
      return writeFile(path.join(catalogDir, 'models.json'), JSON.stringify({ providers }));
    };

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
            'at3-images',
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
      catalogDir = await mkdtemp(path.join(os.tmpdir(), 'at3-models-'));
      keptCatalog = process.env.MODELS_JSON_FILE;
      process.env.MODELS_JSON_FILE = path.join(catalogDir, 'models.json');
      keptSettings = (await withAdminClient(pool, readPlatformSettings)).settings;
    });

    beforeEach(async () => {
      await writeCatalog({ [SEES]: ['text', 'image'], [BLIND]: ['text'] });
      // Documents, tables and PDFs off: what this file lists of them is their own switch (AT4c).
      await setPlatform({
        attachmentsEnabled: true,
        attachmentImagesEnabled: true,
        attachmentDocumentsEnabled: false,
      });
      await setModels({ own: SEES });
    });

    afterAll(async () => {
      // One global row on the shared test database: never leave it changed for the next file.
      await setPlatform({
        attachmentsEnabled: keptSettings.attachmentsEnabled,
        attachmentImagesEnabled: keptSettings.attachmentImagesEnabled,
        attachmentDocumentsEnabled: keptSettings.attachmentDocumentsEnabled,
        attachmentLimits: keptSettings.attachmentLimits,
      });
      if (keptCatalog === undefined) Reflect.deleteProperty(process.env, 'MODELS_JSON_FILE');
      else process.env.MODELS_JSON_FILE = keptCatalog;
      await rm(catalogDir, { recursive: true, force: true });
      await pool.end();
    });

    describe('the switch (D1)', () => {
      it('images off: an image is refused turned_off, the model never asked; text still taken', async () => {
        await setPlatform({ attachmentImagesEnabled: false });
        // A model that cannot see images: the switch is said first.
        await setModels({ own: BLIND });
        const chatId = await chat();
        const before = await held();
        expect(await uploadRefusal(chatId, freshPng())).toEqual({
          code: 'unsupported_type',
          status: 415,
          details: { category: 'image', reason: 'turned_off' },
        });
        expect(await held()).toEqual(before);
        expect((await limits()).categories).toEqual(
          ATTACHMENT_CATEGORY_VALUES.map((category) =>
            category === 'text'
              ? { category, available: true, unavailableReason: null }
              : // An image by its own switch; a document, table or PDF by theirs (beforeEach).
                { category, available: false, unavailableReason: 'turned_off' },
          ),
        );
        const text = await upload(chatId, Buffer.from('notes\n'), 'notes.txt');
        expect(text.created).toBe(true);
      });

      it('attachments off: images too, whatever their own switch says', async () => {
        await setPlatform({ attachmentsEnabled: false, attachmentImagesEnabled: true });
        const chatId = await chat();
        expect(await uploadRefusal(chatId, freshPng())).toEqual({
          code: 'unsupported_type',
          status: 415,
          details: { reason: 'turned_off' },
        });
        expect((await limits()).categories).toEqual(
          ATTACHMENT_CATEGORY_VALUES.map((category) => ({
            category,
            available: false,
            unavailableReason: 'turned_off',
          })),
        );
      });
    });

    describe('the model (§4.7 item 4)', () => {
      it('one that sees images: taken, read from its header, ready with no segments and its Source', async () => {
        const chatId = await chat();
        expect(imageAvailability(await limits())).toEqual({
          category: 'image',
          available: true,
          unavailableReason: null,
        });
        const outcome = await upload(chatId, png(640, 480));
        expect(outcome).toMatchObject({
          created: true,
          attachment: { status: 'processing', category: 'image', mediaType: 'image/png' },
        });
        const id = outcome.attachment.id;
        const wire = AttachmentWireSchema.parse(await processed(id));
        expect(wire).toMatchObject({
          id,
          status: 'ready',
          error: null,
          summary: { chars: null, lines: null, width: 640, height: 480, ocr: false },
        });
        expect(
          await rows(
            'select seq from attachment_segments where workspace_id = $1 and attachment_id = $2',
            [workspaceId, id],
          ),
        ).toEqual([]);
        expect(
          await rows(
            `select kind, owner_principal_id from sources
              where workspace_id = $1 and kind = 'attachment' and name = $2`,
            [workspaceId, id],
          ),
        ).toEqual([{ kind: 'attachment', owner_principal_id: ids.alice }]);
        // Nothing of it to read as text until it is recognized (AT5).
        expect(
          AttachmentReadWireSchema.parse(
            await call('alice', 'read_attachment', { attachmentId: id }),
          ),
        ).toMatchObject({ locator: { kind: 'whole' }, text: '', next: null });
      });

      it('one the catalog says takes text only: 409 model_no_vision, nothing stored', async () => {
        await setModels({ own: BLIND });
        const chatId = await chat();
        const before = await held();
        expect(await uploadRefusal(chatId, freshPng())).toEqual({
          code: 'model_no_vision',
          status: 409,
          details: { category: 'image' },
        });
        expect(await held()).toEqual(before);
        expect(imageAvailability(await limits())).toEqual({
          category: 'image',
          available: false,
          unavailableReason: 'model_no_vision',
        });
        // Text is not the model's question.
        expect((await upload(chatId, Buffer.from('more notes\n'), 'more.txt')).created).toBe(true);
      });

      it('no model anywhere, one the catalog does not list, a catalog that cannot be read: model_no_vision', async () => {
        const chatId = await chat();
        const refused = async () => (await uploadRefusal(chatId, freshPng())).code;

        await setModels({});
        expect(await refused()).toBe('model_no_vision');

        await setModels({ own: 'fake/unlisted' });
        expect(await refused()).toBe('model_no_vision');

        await setModels({ own: SEES });
        await rm(path.join(catalogDir, 'models.json'));
        expect(await refused()).toBe('model_no_vision');
        expect(imageAvailability(await limits())?.unavailableReason).toBe('model_no_vision');

        await writeFile(path.join(catalogDir, 'models.json'), '{ not json');
        expect(await refused()).toBe('model_no_vision');
      });

      it('the model is the one the next Turn starts with: her own within the policy, else the policy default, else the entry definition', async () => {
        const modelOf = () =>
          withWorkspace(pool, { workspaceId, principalId: ids.alice }, (client) =>
            entryAgentModel(client, workspaceId, ids.alice),
          );
        const takes = async () => imageAvailability(await limits())?.available;

        // Her own, allowed.
        await setModels({ own: SEES, policyDefault: BLIND, allowed: [SEES, BLIND] });
        expect(await modelOf()).toBe(SEES);
        expect(await takes()).toBe(true);
        // Her own, no longer allowed: the policy default.
        await setModels({ own: SEES, policyDefault: BLIND, allowed: [BLIND] });
        expect(await modelOf()).toBe(BLIND);
        expect(await takes()).toBe(false);
        // None of her own: the policy default.
        await setModels({ policyDefault: SEES });
        expect(await modelOf()).toBe(SEES);
        expect(await takes()).toBe(true);
        // Neither: the published entry WorkerDefinition's.
        await setModels({ entry: SEES });
        expect(await modelOf()).toBe(SEES);
        expect(await takes()).toBe(true);
        await setModels({ entry: BLIND });
        expect(await takes()).toBe(false);
        // Her own before the entry definition's.
        await setModels({ own: BLIND, entry: SEES });
        expect(await modelOf()).toBe(BLIND);
        expect(await takes()).toBe(false);
        // Nothing anywhere: no model, which counts as one that cannot see.
        await setModels({});
        expect(await modelOf()).toBeUndefined();
        expect(await takes()).toBe(false);
      });
    });

    describe('processing (the header)', () => {
      it('a header that gives no size, or too many pixels: failed parse_failed and audited, the cause to the operator only', async () => {
        const chatId = await chat();
        const cut = await upload(
          chatId,
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]),
        );
        const side = Math.ceil(Math.sqrt(ATTACHMENT_IMAGE_MAX_PIXELS)) + 1;
        const huge = await upload(chatId, png(side, side));
        // Exactly the cap is taken.
        const atCap = await upload(chatId, png(ATTACHMENT_IMAGE_MAX_PIXELS / 5_000, 5_000));
        const reasons: string[] = [];
        // What the person is told (AT4c): a broken file is `damaged`, a picture too large
        // `over_limit`.
        for (const [id, said] of [
          [cut.attachment.id, 'damaged'],
          [huge.attachment.id, 'over_limit'],
        ] as const) {
          const wire = await processAttachment(
            pool,
            { workspaceId, attachmentId: id, uploadedBy: ids.alice },
            { pause: async () => {}, onFailure: (_candidate, reason) => reasons.push(reason) },
          );
          expect(wire).toMatchObject({
            id,
            status: 'failed',
            error: { code: 'parse_failed', location: null, reason: said },
            summary: null,
          });
          const audit = await rows<{ action: string; payload: Record<string, unknown> }>(
            `select action, payload from audit_records
              where workspace_id = $1 and resource_id = $2 order by created_at, id`,
            [workspaceId, id],
          );
          expect(audit.map((row) => row.action)).toEqual(['attachment.upload', 'attachment.fail']);
          expect(audit[1]?.payload).toMatchObject({ code: 'parse_failed', reason: said });
        }
        expect(reasons).toEqual([
          'its header does not give its size',
          `it has more than ${ATTACHMENT_IMAGE_MAX_PIXELS} pixels (${side}×${side})`,
        ]);
        expect(await processed(atCap.attachment.id)).toMatchObject({
          status: 'ready',
          summary: { width: ATTACHMENT_IMAGE_MAX_PIXELS / 5_000, height: 5_000 },
        });
      });
    });

    describe('given to the model with the prompt (design 4.15)', () => {
      const send = (chatId: string, attachmentIds: readonly string[]) =>
        call<{ messageId: string; turnId: string }>('alice', 'send_chat_message', {
          chatId,
          text: 'look at these',
          attachmentIds: [...attachmentIds],
        });
      const finish = (turnId: string) => call('alice', 'report_turn', { turnId, summary: 'Done.' });
      const ready = async (chatId: string, bytes: Buffer, filename = 'photo.png') => {
        const { attachment } = await upload(chatId, bytes, filename);
        expect((await processed(attachment.id))?.status).toBe('ready');
        return attachment.id;
      };
      const promptOf = (sent: { messageId: string; turnId: string }) =>
        withWorkspace(pool, { workspaceId, principalId: ids.alice }, (client) =>
          attachmentPromptFor(client, workspaceId, {
            chatMessageId: sent.messageId,
            turnId: sent.turnId,
            principalId: ids.alice,
          }),
        );
      /** The prompt's list without its first two and last lines (the fence and the rule). */
      const entries = (prompt: AttachmentPrompt) => prompt.text.split('\n').slice(2, -1);
      /** The reads recorded of an attachment: (Turn, what was read), oldest first. */
      const recorded = (attachmentId: string) =>
        rows<{ activity_id: string; content: { attachmentId: string; locator: unknown } }>(
          `select o.activity_id, o.content from observations o
             join sources s on s.workspace_id = o.workspace_id and s.id = o.source_id
            where o.workspace_id = $1 and s.kind = 'attachment' and s.name = $2
            order by o.created_at, o.id`,
          [workspaceId, attachmentId],
        );
      const given = (bytes: Buffer) => ({
        type: 'image',
        data: bytes.toString('base64'),
        mimeType: 'image/png',
      });

      it('given: its stored bytes, named in the list in order, read whole once on the Turn', async () => {
        const chatId = await chat();
        const first = png(640, 480);
        const second = png(320, 200);
        const a = await ready(chatId, first, 'a.png');
        const notes = (await upload(chatId, Buffer.from('notes\n'), 'notes.txt')).attachment.id;
        expect((await processed(notes))?.status).toBe('ready');
        const b = await ready(chatId, second, 'b.png');
        const sent = await send(chatId, [a, notes, b]);

        const prompt = await promptOf(sent);
        expect(prompt.images).toEqual([given(first), given(second)]);
        const lines = entries(prompt);
        expect(lines[0]).toBe(
          `1. "a.png" — attachment ${a}, image, ${PNG_BYTES} bytes, 640×480 pixels: given to you with this message, image 1.`,
        );
        expect(lines[1]).toMatch(
          /^2\. "notes\.txt" — attachment [0-9a-f-]+, text, 6 bytes, 1 line/,
        );
        expect(lines.at(-1)).toBe(
          `3. "b.png" — attachment ${b}, image, ${PNG_BYTES} bytes, 320×200 pixels: given to you with this message, image 2.`,
        );
        // Made again (a TurnStarted delivered twice): the same images, each read recorded once.
        expect((await promptOf(sent)).images).toEqual(prompt.images);
        for (const id of [a, b]) {
          expect((await recorded(id)).map((r) => [r.activity_id, r.content])).toEqual([
            [sent.turnId, { attachmentId: id, locator: { kind: 'whole' } }],
          ]);
        }
        const turns = await call<{
          items: { id: string; usedAttachments: { attachmentId: string }[] }[];
        }>('alice', 'list_chat_turns', { chatId });
        expect(
          turns.items
            .find((turn) => turn.id === sent.turnId)
            ?.usedAttachments.map((u) => u.attachmentId)
            .sort(),
        ).toEqual([a, notes, b].sort());
        await finish(sent.turnId);
      });

      it('asked again when the prompt is made: images turned off since, or a model that takes none — listed as not given and why, nothing read', async () => {
        const chatId = await chat();
        const bytes = png(640, 480);
        const id = await ready(chatId, bytes);
        const sent = await send(chatId, [id]);
        const line = (why: string) =>
          `1. "photo.png" — attachment ${id}, image, ${PNG_BYTES} bytes, 640×480 pixels: not given to you — ${why}.`;

        await setPlatform({ attachmentImagesEnabled: false });
        let prompt = await promptOf(sent);
        expect([prompt.images, entries(prompt)]).toEqual([
          [],
          [line('images are turned off on this platform')],
        ]);
        await setPlatform({ attachmentsEnabled: false, attachmentImagesEnabled: true });
        prompt = await promptOf(sent);
        expect([prompt.images, entries(prompt)]).toEqual([
          [],
          [line('images are turned off on this platform')],
        ]);
        // Turned off is said first, whatever the model.
        await setModels({ own: BLIND });
        prompt = await promptOf(sent);
        expect(entries(prompt)).toEqual([line('images are turned off on this platform')]);

        await setPlatform({ attachmentsEnabled: true });
        prompt = await promptOf(sent);
        expect([prompt.images, entries(prompt)]).toEqual([
          [],
          [line('the model this Turn runs on does not take images')],
        ]);
        // A catalog that cannot be read counts as a model that takes none.
        await setModels({ own: SEES });
        await rm(path.join(catalogDir, 'models.json'));
        prompt = await promptOf(sent);
        expect(entries(prompt)).toEqual([line('the model this Turn runs on does not take images')]);
        expect(await recorded(id)).toEqual([]);

        // Back on, with a model that sees: given.
        await writeCatalog({ [SEES]: ['text', 'image'], [BLIND]: ['text'] });
        prompt = await promptOf(sent);
        expect(prompt.images).toEqual([given(bytes)]);
        expect(await recorded(id)).toHaveLength(1);
        await finish(sent.turnId);
      });

      it('only the picture is given: the text its file carries beside it (comments, Exif) is not; a file whose parts cannot be told apart, or with nothing that draws, is not given', async () => {
        const chatId = await chat();
        // Every text is fake.
        const text = 'FAKE-TEXT a place and a person';
        const picture = png(640, 480);
        const withText = png(640, 480, {
          between: [
            pngChunk('tEXt', Buffer.from(`Comment\0${text}`, 'latin1')),
            pngChunk('eXIf', Buffer.from(`MM\0*${text}`, 'latin1')),
          ],
        });
        const unknown = png(320, 200, {
          between: [pngChunk('ABCD', Buffer.from(text, 'latin1'))],
        });
        // Its header only: nothing draws a picture.
        const broken = png(320, 200).subarray(0, 33);
        const a = await ready(chatId, withText, 'a.png');
        const b = await ready(chatId, unknown, 'b.png');
        const c = await ready(chatId, broken, 'c.png');
        const sent = await send(chatId, [a, b, c]);
        const prompt = await promptOf(sent);
        expect(prompt.images).toEqual([given(picture)]);
        expect(
          Buffer.from(prompt.images[0]?.data ?? '', 'base64').toString('latin1'),
        ).not.toContain(text);
        expect(entries(prompt)).toEqual([
          `1. "a.png" — attachment ${a}, image, ${withText.length} bytes, 640×480 pixels: given to you with this message, image 1.`,
          `2. "b.png" — attachment ${b}, image, ${unknown.length} bytes, 320×200 pixels: not given to you — its file holds parts the platform cannot tell apart from the picture, or nothing that draws one.`,
          `3. "c.png" — attachment ${c}, image, 33 bytes, 320×200 pixels: not given to you — its file holds parts the platform cannot tell apart from the picture, or nothing that draws one.`,
        ]);
        expect(await recorded(b)).toEqual([]);
        expect(await recorded(c)).toEqual([]);
        await finish(sent.turnId);
      });

      it(`past ${ATTACHMENT_PROMPT_IMAGE_BUDGET_BYTES / MIB} MiB of one message's images: the next listed as not given, a smaller one after it still given`, async () => {
        const kept = (await withAdminClient(pool, readPlatformSettings)).settings.attachmentLimits;
        await setPlatform({
          attachmentLimits: {
            ...kept,
            maxFileBytes: 20 * MIB,
            maxImageBytes: 17 * MIB,
            maxBytesPerMessage: 40 * MIB,
          },
        });
        try {
          const chatId = await chat();
          // A PNG whose IDAT makes it just over half of the budget.
          const big = (width: number) =>
            png(width, 10, {
              idatBytes: ATTACHMENT_PROMPT_IMAGE_BUDGET_BYTES / 2 + 1024 - (PNG_BYTES - 3),
            });
          const first = big(1);
          const second = big(2);
          const small = png(3, 10);
          const ids3 = [
            await ready(chatId, first, 'first.png'),
            await ready(chatId, second, 'second.png'),
            await ready(chatId, small, 'small.png'),
          ];
          const sent = await send(chatId, ids3);
          const prompt = await promptOf(sent);
          expect(prompt.images.map((image) => image.data.length)).toEqual([
            first.toString('base64').length,
            small.toString('base64').length,
          ]);
          expect(prompt.images[0]?.data === first.toString('base64')).toBe(true);
          const lines = entries(prompt);
          expect(lines[0]).toMatch(/: given to you with this message, image 1\.$/);
          expect(lines[1]).toBe(
            `2. "second.png" — attachment ${ids3[1]}, image, ${second.length.toLocaleString('en-US')} bytes, 2×10 pixels: not given to you — this message's images already reach the 32 MiB one message gives the model.`,
          );
          expect(lines[2]).toMatch(
            /^3\. "small\.png" .*: given to you with this message, image 2\.$/,
          );
          expect(await recorded(ids3[1] as string)).toEqual([]);
          await finish(sent.turnId);
        } finally {
          await setPlatform({ attachmentLimits: kept });
        }
      });

      it('the whole way: the runtime gets the images beside the text; the outbox, audit, Observations and the message hold none of their bytes', async () => {
        const started: StartTurnInput[] = [];
        const runtime: AgentRuntime = {
          startTurn: async (input) => {
            started.push(input);
          },
          stopTurn: async () => false,
        };
        // Rows other files left undelivered would use up `deliver`'s polls first.
        await pool.query('update outbox set dispatched_at = now() where dispatched_at is null');
        const background = createBackgroundServices({ pool, runtime });
        const deliver = async (turnId: string) => {
          for (let attempt = 0; attempt < 50; attempt += 1) {
            await background.dispatcher.pollOnce().catch(() => 0);
            const startedHere = started.find((input) => input.turnId === turnId);
            if (startedHere !== undefined) return startedHere;
          }
          throw new Error(`TurnStarted for ${turnId} never reached the runtime`);
        };
        try {
          const chatId = await chat();
          const bytes = png(800, 600);
          const id = await ready(chatId, bytes);
          const sent = await send(chatId, [id]);
          const input = await deliver(sent.turnId);
          expect(input.images).toEqual([given(bytes)]);
          expect(input.prompt).toContain(
            'look at these\n\n[Attachments to this message — platform list ',
          );
          expect(input.prompt).toContain(
            `1. "photo.png" — attachment ${id}, image, ${PNG_BYTES} bytes, 800×600 pixels: given to you with this message, image 1.`,
          );
          const base64 = bytes.toString('base64');
          expect(input.prompt).not.toContain(base64);
          const [found] = await rows<{
            outbox: number;
            audit: number;
            observations: number;
            messages: number;
          }>(
            `select (select count(*)::int from outbox where workspace_id = $1 and strpos(payload::text, $2) > 0) as outbox,
                    (select count(*)::int from audit_records where workspace_id = $1 and strpos(payload::text, $2) > 0) as audit,
                    (select count(*)::int from observations where workspace_id = $1 and strpos(content::text, $2) > 0) as observations,
                    (select count(*)::int from chat_messages where workspace_id = $1 and strpos(content::text, $2) > 0) as messages`,
            [workspaceId, base64],
          );
          expect(found).toEqual({ outbox: 0, audit: 0, observations: 0, messages: 0 });
          await finish(sent.turnId);

          // A message with no image: no `images` at all.
          const plain = await call<{ turnId: string }>('alice', 'send_chat_message', {
            chatId,
            text: 'just words',
          });
          const plainInput = await deliver(plain.turnId);
          expect(plainInput).not.toHaveProperty('images');
          await finish(plain.turnId);
        } finally {
          background.stop();
        }
      });
    });
  },
);
