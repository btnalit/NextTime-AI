import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { _resetChatPushEventsForTests, subscribeToChatPushEvents } from './push.js';
import {
  CHAT_AUTO_TITLE_MAX_CHARS,
  ChatNotFoundError,
  type ChatRow,
  TurnAlreadyRunningError,
  chatMessageKind,
  currentPrincipalId,
  findOpenTurn,
  getChatHistory,
  insertChatMessage,
  listChats,
  newChat,
  normalizeChatTitle,
  renameChat,
  requireChatAccess,
  sendChatMessage,
  setChatArchived,
} from './service.js';

/**
 * Integration tests (real Postgres; auto-skip without DATABASE_URL) for application/chat/
 * service.ts — docs/development-tasks.md S1.4 acceptance criteria: one running Turn per Chat
 * (409-shaped error), history paging, and the isolation guarantee (a private Chat is invisible to
 * a different principal).
 */

const DATABASE_URL = process.env.DATABASE_URL;

// Pure-function unit coverage (no DB) — runs regardless of DATABASE_URL, unlike every other
// describe block below. Review fix (code-review finding "chat.message payload drift"):
// `chatMessageKind` is the one helper every `chat.message` producer now shares to derive the
// top-level `kind` field (see this function's own doc comment in service.ts for the full story).
describe('chatMessageKind (unit, no DB)', () => {
  it('returns content.kind when it is a string, the same way the system-message producers already do', () => {
    expect(chatMessageKind({ kind: 'system.task_update', text: 'Task done' })).toBe(
      'system.task_update',
    );
  });

  it('returns undefined for a plain {text} content blob (user/assistant/tool messages today)', () => {
    expect(chatMessageKind({ text: 'hello' })).toBeUndefined();
  });

  it('returns undefined when content.kind is present but not a string', () => {
    expect(chatMessageKind({ kind: 42 })).toBeUndefined();
  });
});

const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

// S6-A auto-title / rename (docs/console-completion-plan.md §4 "title 在第一条用户消息落库时自动生成
// （截断）", §5.1 "前 40 字"): the pure normalizer both `sendChatMessage`'s auto-title and
// `renameChat` share.
describe('normalizeChatTitle (unit, no DB)', () => {
  it('trims and collapses inner whitespace (newlines included) to one line', () => {
    expect(normalizeChatTitle('  hello \n\t world  ', 40)).toBe('hello world');
  });

  it('returns null when nothing printable is left', () => {
    expect(normalizeChatTitle('   \n\t ', 40)).toBeNull();
    expect(normalizeChatTitle('', 40)).toBeNull();
  });

  it('cuts to maxChars code points, never splitting a surrogate pair or a CJK character', () => {
    const cjk = '这是一个很长的对话标题'.repeat(5); // 55 code points
    const cut = normalizeChatTitle(cjk, CHAT_AUTO_TITLE_MAX_CHARS);
    expect(Array.from(cut ?? '')).toHaveLength(CHAT_AUTO_TITLE_MAX_CHARS);
    const emoji = '😀'.repeat(45);
    const cutEmoji = normalizeChatTitle(emoji, CHAT_AUTO_TITLE_MAX_CHARS);
    expect(Array.from(cutEmoji ?? '')).toHaveLength(CHAT_AUTO_TITLE_MAX_CHARS);
    expect(cutEmoji?.endsWith('😀')).toBe(true);
  });

  it('leaves a title at or under the limit untouched and trims a trailing space left by the cut', () => {
    expect(normalizeChatTitle('short title', 40)).toBe('short title');
    expect(normalizeChatTitle('abcd efgh', 5)).toBe('abcd');
  });
});

describe.runIf(DATABASE_URL !== undefined)(
  'application/chat/service (integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let ownerId: string;
    const sentWith = { webSessionId: randomUUID() };
    let otherId: string;

    async function adminInsertWorkspace(name: string): Promise<string> {
      const id = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId: id, principalId: randomUUID() },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2)', [id, name]);
        },
        { skipRoleSwitch: true },
      );
      return id;
    }

    async function adminInsertPrincipal(displayName: string): Promise<string> {
      const id = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: id },
        async (client) => {
          await client.query(
            "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', 'member', $3)",
            [workspaceId, id, displayName],
          );
        },
        { skipRoleSwitch: true },
      );
      return id;
    }

    async function inTxAs<T>(
      principalId: string,
      fn: (client: PoolClient) => Promise<T>,
    ): Promise<T> {
      return withWorkspace(pool, { workspaceId, principalId }, fn);
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      workspaceId = await adminInsertWorkspace('chat-service-test-workspace');
      ownerId = await adminInsertPrincipal('owner');
      otherId = await adminInsertPrincipal('other');
    });

    afterAll(async () => {
      await pool.end();
    });

    it('currentPrincipalId reads back the app.principal_id RLS session variable', async () => {
      const read = await inTxAs(ownerId, (client) => currentPrincipalId(client));
      expect(read).toBe(ownerId);
    });

    it('newChat + listChats: a chat is listed for its owner', async () => {
      const chat = await inTxAs(ownerId, (client) =>
        newChat(client, workspaceId, ownerId, { title: 'first' }),
      );
      expect(chat.ownerPrincipalId).toBe(ownerId);
      expect(chat.visibility).toBe('private');

      const chats = await inTxAs(ownerId, (client) => listChats(client, workspaceId, ownerId));
      expect(chats.some((c) => c.id === chat.id)).toBe(true);
    });

    it('requireChatAccess throws ChatNotFoundError for a chat owned by a different principal (isolation, G4)', async () => {
      const chat = await inTxAs(ownerId, (client) => newChat(client, workspaceId, ownerId, {}));

      await expect(
        inTxAs(otherId, (client) => requireChatAccess(client, workspaceId, chat.id)),
      ).rejects.toThrow(ChatNotFoundError);

      // The owner themself can still see it.
      await expect(
        inTxAs(ownerId, (client) => requireChatAccess(client, workspaceId, chat.id)),
      ).resolves.toMatchObject({ id: chat.id });
    });

    it('requireChatAccess throws ChatNotFoundError for a genuinely nonexistent chat', async () => {
      await expect(
        inTxAs(ownerId, (client) => requireChatAccess(client, workspaceId, randomUUID())),
      ).rejects.toThrow(ChatNotFoundError);
    });

    it('sendChatMessage inserts the user message (sequence 1, its own turn_id) and starts a running Turn', async () => {
      const chat = await inTxAs(ownerId, (client) => newChat(client, workspaceId, ownerId, {}));

      const { message, turnId } = await inTxAs(ownerId, (client) =>
        sendChatMessage(client, workspaceId, ownerId, { chatId: chat.id, text: 'hello', sentWith }),
      );

      expect(message.role).toBe('user');
      expect(message.sequence).toBe(1);
      expect(message.turnId).toBe(turnId);

      const running = await inTxAs(ownerId, (client) => findOpenTurn(client, workspaceId, chat.id));
      expect(running?.id).toBe(turnId);

      const outboxRow = await inTxAs(ownerId, async (client) => {
        const result = await client.query<{
          event_type: string;
          payload: { chatMessageId: string };
        }>(
          `select event_type, payload from outbox
         where workspace_id = $1 and event_type = 'TurnStarted'
         order by id desc limit 1`,
          [workspaceId],
        );
        return result.rows[0];
      });
      expect(outboxRow?.event_type).toBe('TurnStarted');
      expect(outboxRow?.payload.chatMessageId).toBe(message.id);
    });

    it('a second send_chat_message while a Turn is running throws TurnAlreadyRunningError and writes nothing (§9.4)', async () => {
      const chat = await inTxAs(ownerId, (client) => newChat(client, workspaceId, ownerId, {}));
      await inTxAs(ownerId, (client) =>
        sendChatMessage(client, workspaceId, ownerId, { chatId: chat.id, text: 'first', sentWith }),
      );

      await expect(
        inTxAs(ownerId, (client) =>
          sendChatMessage(client, workspaceId, ownerId, {
            chatId: chat.id,
            text: 'second',
            sentWith,
          }),
        ),
      ).rejects.toThrow(TurnAlreadyRunningError);

      // Rolled back cleanly: still exactly one message (the first), still exactly one running Turn.
      const history = await inTxAs(ownerId, (client) =>
        getChatHistory(client, workspaceId, { chatId: chat.id }),
      );
      expect(history.messages).toHaveLength(1);
      expect(history.messages[0]?.content).toEqual({ text: 'first' });
    });

    it('after the running Turn ends, send_chat_message can start a new one', async () => {
      const chat = await inTxAs(ownerId, (client) => newChat(client, workspaceId, ownerId, {}));
      const { turnId } = await inTxAs(ownerId, (client) =>
        sendChatMessage(client, workspaceId, ownerId, { chatId: chat.id, text: 'first', sentWith }),
      );

      await inTxAs(ownerId, async (client) => {
        await client.query(
          "update activities set status = 'completed', ended_at = now() where workspace_id = $1 and id = $2",
          [workspaceId, turnId],
        );
      });

      const second = await inTxAs(ownerId, (client) =>
        sendChatMessage(client, workspaceId, ownerId, {
          chatId: chat.id,
          text: 'second',
          sentWith,
        }),
      );
      expect(second.turnId).not.toBe(turnId);
      expect(second.message.sequence).toBe(2);
    });

    it('getChatHistory pages by cursor=sequence, newest-last, and reports nextCursor only on a full page', async () => {
      const chat = await inTxAs(ownerId, (client) => newChat(client, workspaceId, ownerId, {}));
      const { turnId } = await inTxAs(ownerId, (client) =>
        sendChatMessage(client, workspaceId, ownerId, { chatId: chat.id, text: 'm1', sentWith }),
      );
      // Simulate the agent's own persisted replies directly via insertChatMessage (event-sink.ts's
      // own write path, exercised indirectly by the WS end-to-end test) so this test does not need
      // a running AgentRuntime.
      await inTxAs(ownerId, (client) =>
        insertChatMessage(client, workspaceId, {
          chatId: chat.id,
          turnId,
          role: 'assistant',
          content: { text: 'm2' },
        }),
      );
      await inTxAs(ownerId, (client) =>
        insertChatMessage(client, workspaceId, {
          chatId: chat.id,
          turnId,
          role: 'assistant',
          content: { text: 'm3' },
        }),
      );

      const firstPage = await inTxAs(ownerId, (client) =>
        getChatHistory(client, workspaceId, { chatId: chat.id, limit: 2 }),
      );
      expect(firstPage.messages.map((m) => m.sequence)).toEqual([1, 2]);
      expect(firstPage.nextCursor).toBe('2');

      const secondPage = await inTxAs(ownerId, (client) =>
        getChatHistory(client, workspaceId, {
          chatId: chat.id,
          cursor: firstPage.nextCursor,
          limit: 2,
        }),
      );
      expect(secondPage.messages.map((m) => m.sequence)).toEqual([3]);
      expect(secondPage.nextCursor).toBeUndefined();
    });

    it('getChatHistory on a chat with no messages returns an empty page and no nextCursor', async () => {
      const chat = await inTxAs(ownerId, (client) => newChat(client, workspaceId, ownerId, {}));
      const page = await inTxAs(ownerId, (client) =>
        getChatHistory(client, workspaceId, { chatId: chat.id }),
      );
      expect(page.messages).toEqual([]);
      expect(page.nextCursor).toBeUndefined();
    });

    it('findOpenTurn returns null when no Turn is running', async () => {
      const chat = await inTxAs(ownerId, (client) => newChat(client, workspaceId, ownerId, {}));
      const running = await inTxAs(ownerId, (client) => findOpenTurn(client, workspaceId, chat.id));
      expect(running).toBeNull();
    });

    // ---------------------------------------------------------------------------------------
    // S6-A chat lifecycle (docs/console-completion-plan.md §4, §5.1): auto-title on the first user
    // message, rename wins forever, archive/unarchive is a list-visibility change only.
    // ---------------------------------------------------------------------------------------

    it('auto-title: the first user message sets a null title (40 code points, one line) and pushes chat.metadata {title}; later messages never overwrite it', async () => {
      _resetChatPushEventsForTests();
      const chat = await inTxAs(ownerId, (client) => newChat(client, workspaceId, ownerId, {}));
      expect(chat.title).toBeNull();
      const pushed: unknown[] = [];
      subscribeToChatPushEvents(chat.id, (event) => pushed.push(event));

      const longText = `  first\nline ${'x'.repeat(60)}`;
      await inTxAs(ownerId, (client) =>
        sendChatMessage(client, workspaceId, ownerId, {
          chatId: chat.id,
          text: longText,
          sentWith,
        }),
      );
      const afterFirst = await inTxAs(ownerId, (client) =>
        requireChatAccess(client, workspaceId, chat.id),
      );
      expect(afterFirst.title).toBe(normalizeChatTitle(longText, CHAT_AUTO_TITLE_MAX_CHARS));
      expect(Array.from(afterFirst.title ?? '')).toHaveLength(CHAT_AUTO_TITLE_MAX_CHARS);
      expect(afterFirst.title).not.toContain('\n');
      expect(pushed).toContainEqual({
        type: 'chat.metadata',
        chatId: chat.id,
        metadata: { title: afterFirst.title },
      });

      // End its Turn so a second message can be sent, then prove the title is stable.
      await inTxAs(ownerId, (client) =>
        client.query(
          `update activities set status = 'completed', ended_at = now()
           where workspace_id = $1 and chat_id = $2 and kind = 'agent_turn'`,
          [workspaceId, chat.id],
        ),
      );
      await inTxAs(ownerId, (client) =>
        sendChatMessage(client, workspaceId, ownerId, {
          chatId: chat.id,
          text: 'second message',
          sentWith,
        }),
      );
      const afterSecond = await inTxAs(ownerId, (client) =>
        requireChatAccess(client, workspaceId, chat.id),
      );
      expect(afterSecond.title).toBe(afterFirst.title);
    });

    it('auto-title: an explicit new_chat title is kept, and a whitespace-only first message leaves a null title alone', async () => {
      const titled = await inTxAs(ownerId, (client) =>
        newChat(client, workspaceId, ownerId, { title: 'given up front' }),
      );
      await inTxAs(ownerId, (client) =>
        sendChatMessage(client, workspaceId, ownerId, {
          chatId: titled.id,
          text: 'hello there',
          sentWith,
        }),
      );
      const titledAfter = await inTxAs(ownerId, (client) =>
        requireChatAccess(client, workspaceId, titled.id),
      );
      expect(titledAfter.title).toBe('given up front');

      const blank = await inTxAs(ownerId, (client) => newChat(client, workspaceId, ownerId, {}));
      await inTxAs(ownerId, (client) =>
        sendChatMessage(client, workspaceId, ownerId, {
          chatId: blank.id,
          text: '   \n  ',
          sentWith,
        }),
      );
      const blankAfter = await inTxAs(ownerId, (client) =>
        requireChatAccess(client, workspaceId, blank.id),
      );
      expect(blankAfter.title).toBeNull();
    });

    it('renameChat: normalizes the title, wins over a later auto-title, and audits chat.rename with the before/after pair', async () => {
      const chat = await inTxAs(ownerId, (client) => newChat(client, workspaceId, ownerId, {}));
      const renamed = await inTxAs(ownerId, (client) =>
        renameChat(client, workspaceId, {
          chatId: chat.id,
          title: '  my\n  renamed   chat ',
          actorPrincipalId: ownerId,
        }),
      );
      expect(renamed.title).toBe('my renamed chat');

      await inTxAs(ownerId, (client) =>
        sendChatMessage(client, workspaceId, ownerId, {
          chatId: chat.id,
          text: 'this would have been the auto-title',
          sentWith,
        }),
      );
      const after = await inTxAs(ownerId, (client) =>
        requireChatAccess(client, workspaceId, chat.id),
      );
      expect(after.title).toBe('my renamed chat');

      const audit = await inTxAs(ownerId, (client) =>
        client.query<{ action: string; payload: Record<string, unknown> }>(
          `select action, payload from audit_records
           where workspace_id = $1 and resource_type = 'chat' and resource_id = $2 and action = 'chat.rename'`,
          [workspaceId, chat.id],
        ),
      );
      expect(audit.rows).toHaveLength(1);
      expect(audit.rows[0]?.payload).toMatchObject({ from: null, to: 'my renamed chat' });
    });

    it('renameChat: the chat.rename audit copy has a credential-looking title redacted; the Chat keeps it as written', async () => {
      // Synthetic — `.gitleaks.toml` allows fixtures spelled out from the alphabet.
      const title = 'deploy key ghp_abcdefghijklmnopqrstuvwxyz0123';
      const chat = await inTxAs(ownerId, (client) => newChat(client, workspaceId, ownerId, {}));
      const renamed = await inTxAs(ownerId, (client) =>
        renameChat(client, workspaceId, { chatId: chat.id, title, actorPrincipalId: ownerId }),
      );
      expect(renamed.title).toBe(title);
      const audit = await inTxAs(ownerId, (client) =>
        client.query<{ payload: Record<string, unknown> }>(
          `select payload from audit_records
           where workspace_id = $1 and resource_type = 'chat' and resource_id = $2 and action = 'chat.rename'`,
          [workspaceId, chat.id],
        ),
      );
      expect(audit.rows[0]?.payload).toEqual({ from: null, to: 'deploy key [redacted]' });
    });

    it('setChatArchived: archive hides the chat from listChats by default (includeArchived shows it), is idempotent, unarchive restores; each change audited once', async () => {
      const chat = await inTxAs(ownerId, (client) =>
        newChat(client, workspaceId, ownerId, { title: 'to archive' }),
      );
      const archived = await inTxAs(ownerId, (client) =>
        setChatArchived(client, workspaceId, {
          chatId: chat.id,
          archived: true,
          actorPrincipalId: ownerId,
        }),
      );
      expect(archived.archivedAt).toBeInstanceOf(Date);

      const defaultList = await inTxAs(ownerId, (client) =>
        listChats(client, workspaceId, ownerId),
      );
      expect(defaultList.some((c) => c.id === chat.id)).toBe(false);
      const withArchived = await inTxAs(ownerId, (client) =>
        listChats(client, workspaceId, ownerId, { includeArchived: true }),
      );
      const listed = withArchived.find((c) => c.id === chat.id);
      expect(listed?.archivedAt?.toISOString()).toBe(archived.archivedAt?.toISOString());

      // Idempotent: a second archive keeps the original timestamp.
      const again = await inTxAs(ownerId, (client) =>
        setChatArchived(client, workspaceId, {
          chatId: chat.id,
          archived: true,
          actorPrincipalId: ownerId,
        }),
      );
      expect(again.archivedAt?.toISOString()).toBe(archived.archivedAt?.toISOString());

      // History and access are untouched by archiving.
      const history = await inTxAs(ownerId, (client) =>
        getChatHistory(client, workspaceId, { chatId: chat.id }),
      );
      expect(history.messages).toEqual([]);

      const restored = await inTxAs(ownerId, (client) =>
        setChatArchived(client, workspaceId, {
          chatId: chat.id,
          archived: false,
          actorPrincipalId: ownerId,
        }),
      );
      expect(restored.archivedAt).toBeNull();
      const afterRestore = await inTxAs(ownerId, (client) =>
        listChats(client, workspaceId, ownerId),
      );
      expect(afterRestore.some((c) => c.id === chat.id)).toBe(true);

      const audit = await inTxAs(ownerId, (client) =>
        client.query<{ action: string }>(
          `select action from audit_records
           where workspace_id = $1 and resource_type = 'chat' and resource_id = $2
             and action in ('chat.archive', 'chat.unarchive')
           order by created_at asc, id asc`,
          [workspaceId, chat.id],
        ),
      );
      // Legacy 665: the second archive changed nothing, so it records no transition.
      expect(audit.rows.map((r) => r.action)).toEqual(['chat.archive', 'chat.unarchive']);
    });

    /** Legacy 665: the Chat's own domain rows (`chat.*`), oldest first. */
    async function chatDomainRows(
      chatId: string,
    ): Promise<{ action: string; payload: Record<string, unknown> }[]> {
      const result = await pool.query<{ action: string; payload: Record<string, unknown> }>(
        `select action, payload from audit_records
         where workspace_id = $1 and resource_type = 'chat' and resource_id = $2
           and action in ('chat.rename', 'chat.archive', 'chat.unarchive')
         order by created_at asc, id asc`,
        [workspaceId, chatId],
      );
      return result.rows;
    }

    it('renameChat / setChatArchived that change nothing write no domain row and push nothing (legacy 665)', async () => {
      _resetChatPushEventsForTests();
      const chat = await inTxAs(ownerId, (client) =>
        newChat(client, workspaceId, ownerId, { title: 'kept' }),
      );
      const pushed: unknown[] = [];
      subscribeToChatPushEvents(chat.id, (event) => pushed.push(event));

      // The same title again, as normalization reads it; unarchiving a Chat that is active.
      const renamed = await inTxAs(ownerId, (client) =>
        renameChat(client, workspaceId, {
          chatId: chat.id,
          title: '  kept ',
          actorPrincipalId: ownerId,
        }),
      );
      expect(renamed.title).toBe('kept');
      const active = await inTxAs(ownerId, (client) =>
        setChatArchived(client, workspaceId, {
          chatId: chat.id,
          archived: false,
          actorPrincipalId: ownerId,
        }),
      );
      expect(active.archivedAt).toBeNull();
      expect(await chatDomainRows(chat.id)).toEqual([]);
      expect(pushed).toEqual([]);

      // A change is still recorded and pushed, once; the same change again is not.
      for (let round = 0; round < 2; round += 1) {
        await inTxAs(ownerId, (client) =>
          setChatArchived(client, workspaceId, {
            chatId: chat.id,
            archived: true,
            actorPrincipalId: ownerId,
          }),
        );
        await inTxAs(ownerId, (client) =>
          renameChat(client, workspaceId, {
            chatId: chat.id,
            title: 'renamed',
            actorPrincipalId: ownerId,
          }),
        );
      }
      expect((await chatDomainRows(chat.id)).map((row) => row.action)).toEqual([
        'chat.archive',
        'chat.rename',
      ]);
      expect(pushed).toEqual([
        { type: 'chat.metadata', chatId: chat.id, metadata: { archivedAt: expect.any(String) } },
        { type: 'chat.metadata', chatId: chat.id, metadata: { title: 'renamed' } },
      ]);
    });

    it('renameChat compares against the title its own update replaces, not one a concurrent rename has since changed (legacy 665)', async () => {
      const chat = await inTxAs(ownerId, (client) =>
        newChat(client, workspaceId, ownerId, { title: 'A' }),
      );
      // The first rename holds its transaction open; the second starts while it does.
      let releaseFirst: () => void = () => {};
      const firstHeld = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let firstPid: number | undefined;
      let firstRenamed = false;
      const first = inTxAs(ownerId, async (client) => {
        const pid = await client.query<{ pid: number }>('select pg_backend_pid() as pid');
        firstPid = pid.rows[0]?.pid;
        await renameChat(client, workspaceId, {
          chatId: chat.id,
          title: 'B',
          actorPrincipalId: ownerId,
        });
        firstRenamed = true;
        await firstHeld;
      });
      let second: Promise<ChatRow> | undefined;
      try {
        // Its update has run, so it holds the row until it commits.
        await vi.waitFor(() => expect(firstRenamed).toBe(true), { timeout: 5000 });
        // Back to `A`, which is what the second call would read without the row lock.
        second = inTxAs(ownerId, (client) =>
          renameChat(client, workspaceId, {
            chatId: chat.id,
            title: 'A',
            actorPrincipalId: ownerId,
          }),
        );
        // The second is waiting on the first's row lock.
        await vi.waitFor(
          async () => {
            const { rows } = await pool.query<{ n: number }>(
              'select count(*)::int as n from pg_stat_activity where $1 = any(pg_blocking_pids(pid))',
              [firstPid],
            );
            expect(rows[0]?.n).toBe(1);
          },
          { timeout: 5000 },
        );
      } finally {
        releaseFirst();
      }
      await first;
      const final = await second;

      expect(final.title).toBe('A');
      expect((await chatDomainRows(chat.id)).map((row) => row.payload)).toEqual([
        { from: 'A', to: 'B' },
        { from: 'B', to: 'A' },
      ]);
    });

    it("setChatArchived / renameChat on another principal's private chat throw ChatNotFoundError (RLS, existence never leaked)", async () => {
      const chat = await inTxAs(ownerId, (client) => newChat(client, workspaceId, ownerId, {}));
      await expect(
        inTxAs(otherId, (client) =>
          setChatArchived(client, workspaceId, {
            chatId: chat.id,
            archived: true,
            actorPrincipalId: otherId,
          }),
        ),
      ).rejects.toBeInstanceOf(ChatNotFoundError);
      await expect(
        inTxAs(otherId, (client) =>
          renameChat(client, workspaceId, {
            chatId: chat.id,
            title: 'hijack',
            actorPrincipalId: otherId,
          }),
        ),
      ).rejects.toBeInstanceOf(ChatNotFoundError);
    });
  },
);
