import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TurnAttributionWire } from '@nexttime/shared';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool } from '../../adapters/db/pool.js';
import { mapCapabilityError } from '../../interfaces/http/capability-route.js';
import { WS_ERROR_CODES, mapDispatchError } from '../../interfaces/ws/rpc.js';
import { AttachmentError } from '../attachment/index.js';
import { dispatchCapability } from './dispatch.js';
import { humanCaller, newWorkspace } from './traversal-fixture.js';

/**
 * C-005 AT0 (docs/console-backend-followup-design-2026-12-03.md §4.12): the attachment contract
 * is in, its code is not. Five capabilities answer 501 (dispatch.test.ts); `send_chat_message`
 * takes `attachmentIds`, and until an attachment can be uploaded (AT1) none exists — so a message
 * naming one is refused as naming an unknown one (404 not_found, the answer an attachment the
 * caller cannot read will get), and nothing is sent. A message naming none reads as before, and
 * every Turn has read none (`usedAttachments: []`).
 *
 * The refusals AT1 and AT2 answer go through one class (`application/attachment/errors.ts`), at
 * the status and code the contract gives each, over HTTP and WS alike.
 */

describe('AttachmentError over HTTP and WS (C-005 AT0)', () => {
  it('each refusal keeps its contract code: HTTP as its status and code, WS at the head of the message', () => {
    const cases: readonly [AttachmentError, number, number, string][] = [
      [
        new AttachmentError('not_found', 'attachment a1 not found'),
        404,
        WS_ERROR_CODES.NOT_FOUND,
        'attachment a1 not found',
      ],
      [
        new AttachmentError('forbidden', 'only its uploader reads it'),
        403,
        WS_ERROR_CODES.FORBIDDEN,
        'only its uploader reads it',
      ],
      [
        new AttachmentError('illegal_transition', 'it is processing'),
        409,
        WS_ERROR_CODES.ILLEGAL_TRANSITION,
        'it is processing',
      ],
      [
        new AttachmentError('too_many_files', 'at most 5'),
        400,
        WS_ERROR_CODES.INVALID_PARAMS,
        'too_many_files: at most 5',
      ],
      [
        new AttachmentError('too_large', 'over 40 MiB'),
        400,
        WS_ERROR_CODES.INVALID_PARAMS,
        'too_large: over 40 MiB',
      ],
      [
        new AttachmentError('attachment_not_ready', 'a1 is processing'),
        409,
        WS_ERROR_CODES.ILLEGAL_TRANSITION,
        'attachment_not_ready: a1 is processing',
      ],
      [
        new AttachmentError('attachment_removed', 'a1 was removed'),
        409,
        WS_ERROR_CODES.ILLEGAL_TRANSITION,
        'attachment_removed: a1 was removed',
      ],
      [
        new AttachmentError('attachment_already_sent', 'm1 carries a1'),
        409,
        WS_ERROR_CODES.ILLEGAL_TRANSITION,
        'attachment_already_sent: m1 carries a1',
      ],
    ];
    for (const [error, status, wsCode, wsMessage] of cases) {
      expect(mapCapabilityError(error), error.code).toEqual({
        status,
        code: error.code,
        message: error.message,
      });
      expect(mapDispatchError(error), error.code).toEqual({ code: wsCode, message: wsMessage });
    }
  });

  it('carries what the refusal names', () => {
    const error = new AttachmentError('attachment_removed', 'a1 was removed', {
      attachmentId: 'a1',
    });
    expect(mapCapabilityError(error).details).toEqual({ attachmentId: 'a1' });
  });
});

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

describe.runIf(DATABASE_URL !== undefined)(
  'send_chat_message attachmentIds before AT1 (integration, real Postgres)',
  () => {
    let pool: Pool;

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
    });

    afterAll(async () => {
      await pool?.end();
    });

    async function ownersChat(name: string) {
      const created = await newWorkspace(pool, `attachment-contract-${name}`, ['owner']);
      const ownerId = created.principals.get('owner') as string;
      const owner = humanCaller(created.workspaceId, ownerId, 'owner');
      const chat = (await dispatchCapability({ pool }, owner, 'new_chat', {})) as { id: string };
      return { workspaceId: created.workspaceId, owner, chatId: chat.id };
    }

    async function written(workspaceId: string, chatId: string) {
      const messages = await pool.query(
        `select id from chat_messages where workspace_id = $1 and chat_id = $2 and role = 'user'`,
        [workspaceId, chatId],
      );
      const turns = await pool.query(
        `select id from activities
          where workspace_id = $1 and chat_id = $2 and kind = 'agent_turn'`,
        [workspaceId, chatId],
      );
      return { messages: messages.rowCount, turns: turns.rowCount };
    }

    it('a message naming an attachment names an unknown one: 404 not_found, and nothing is sent', async () => {
      const { workspaceId, owner, chatId } = await ownersChat('named');
      const attachmentId = randomUUID();

      const error = await dispatchCapability({ pool }, owner, 'send_chat_message', {
        chatId,
        text: 'what does the attached log say?',
        attachmentIds: [attachmentId],
        idempotencyKey: randomUUID(),
      }).then(
        () => undefined,
        (err: unknown) => err,
      );

      expect(error).toBeInstanceOf(AttachmentError);
      expect(mapCapabilityError(error)).toEqual({
        status: 404,
        code: 'not_found',
        message: `attachment ${attachmentId} not found`,
      });
      expect(await written(workspaceId, chatId)).toEqual({ messages: 0, turns: 0 });
    });

    it('a message naming none is sent as before, and its Turn has read no attachment', async () => {
      const { workspaceId, owner, chatId } = await ownersChat('none');

      const sent = (await dispatchCapability({ pool }, owner, 'send_chat_message', {
        chatId,
        text: 'hello',
        attachmentIds: [],
      })) as { turnId: string; changed: boolean };

      expect(sent.changed).toBe(true);
      expect(await written(workspaceId, chatId)).toEqual({ messages: 1, turns: 1 });
      const turns = (await dispatchCapability({ pool }, owner, 'list_chat_turns', {
        chatId,
      })) as { items: TurnAttributionWire[] };
      expect(turns.items.map((turn) => [turn.id, turn.usedAttachments])).toEqual([
        [sent.turnId, []],
      ]);
    });
  },
);
