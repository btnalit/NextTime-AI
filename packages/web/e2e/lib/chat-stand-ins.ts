import { SystemMessageContentSchema, ToolCallMessageContentSchema } from '@nexttime/shared';
import { type Page, expect } from '@playwright/test';
import { newChatButton } from './nav.js';

/**
 * e2e/lib/chat-stand-ins.ts: messages the CI stack cannot produce (its agent runtime only echoes),
 * appended to a real chat's history as the socket carries it — the rest of the page is the real
 * stack. Shared by chat-goal.spec.ts (a goal's proposal and milestones, S11 GO5e-2),
 * chat-model-refused.spec.ts (a Turn the platform refused, legacy 589) and
 * chat-turn-not-started.spec.ts (a Turn the evaluation seal kept from starting, legacy 515) and
 * chat-reply.spec.ts (the stages of a reply, batch 13a).
 */

/** A chat message as `get_chat_history` returns it. */
export interface StandInMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant' | 'system' | 'tool';
  readonly text: string;
  readonly createdAt: string;
  readonly sequence: number;
  readonly kind?: string;
  readonly content: Record<string, unknown>;
  readonly turnId: string | null;
}

/** A system message whose content the shared schema accepts (a typo fails the test, not the page). */
export function systemMessage(
  sequence: number,
  at: string,
  content: Record<string, unknown>,
): StandInMessage {
  const parsed = SystemMessageContentSchema.parse(content);
  return {
    id: `stand-in-${sequence}`,
    role: 'system',
    text: parsed.text,
    createdAt: at,
    sequence,
    kind: parsed.kind,
    content: parsed,
    turnId: null,
  };
}

/** A message the person sent. */
export function userMessage(
  sequence: number,
  at: string,
  text: string,
  turnId: string | null = null,
): StandInMessage {
  return {
    id: `stand-in-${sequence}`,
    role: 'user',
    text,
    createdAt: at,
    sequence,
    content: { text },
    turnId,
  };
}

/** What the agent answered. */
export function replyMessage(
  sequence: number,
  at: string,
  text: string,
  turnId: string,
): StandInMessage {
  return { ...userMessage(sequence, at, text, turnId), role: 'assistant' };
}

/** One tool call of a Turn, as the kernel stores it when it ends. */
export function toolMessage(
  sequence: number,
  turnId: string,
  call: {
    /** The id its live row had. */
    readonly id?: string;
    readonly name: string;
    readonly args: Record<string, unknown>;
    readonly result: string;
    readonly startedAt: string;
    readonly endedAt: string;
    readonly outcome?: 'done' | 'failed' | 'not_finished';
  },
): StandInMessage {
  const preview = (text: string) => ({ text, totalChars: text.length, truncated: false });
  const content = ToolCallMessageContentSchema.parse({
    kind: 'tool_call',
    text: call.name,
    toolCallId: call.id ?? `stand-in-call-${sequence}`,
    name: call.name,
    outcome: call.outcome ?? 'done',
    args: preview(JSON.stringify(call.args)),
    result: preview(call.result),
    redactedValues: 0,
    startedAt: call.startedAt,
    endedAt: call.endedAt,
  });
  return {
    id: `stand-in-${sequence}`,
    role: 'tool',
    text: call.name,
    createdAt: call.endedAt,
    sequence,
    content,
    turnId,
  };
}

/** Neither a status line nor the page scrolls sideways: a long statement is cut with its whole
 *  text as the title, the line itself wraps. */
export async function expectNoSidewaysScroll(page: Page): Promise<void> {
  const lines = page.getByTestId('system-status-line');
  for (const line of await lines.all()) {
    expect(await line.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
}

/** Appends `extra(lastSequence)` to the last page of every chat history the page reads over the
 *  socket; every other frame passes through unchanged, both ways. The returned `push` sends the open
 *  chat a push of its own (`chat.stream`, `chat.metadata`, `chat.message`), which the page reads
 *  as the kernel's — for the stages of a reply a real agent passes through too fast to look at. */
export async function appendToChatHistory(
  page: Page,
  extra: (lastSequence: number) => readonly StandInMessage[],
): Promise<{ push: (method: string, params: Record<string, unknown>) => void }> {
  let toPage: ((frame: string) => void) | undefined;
  let chatId: unknown;
  await page.routeWebSocket(/\/ws(\?.*)?$/, (ws) => {
    toPage = (frame) => ws.send(frame);
    const server = ws.connectToServer();
    const historyCalls = new Set<unknown>();
    ws.onMessage((message) => {
      try {
        const frame = JSON.parse(String(message)) as {
          id?: unknown;
          method?: string;
          params?: { chatId?: unknown };
        };
        if (frame.method === 'get_chat_history') {
          historyCalls.add(frame.id);
          chatId = frame.params?.chatId;
        }
      } catch {
        // Not JSON: forwarded as it is.
      }
      server.send(message);
    });
    server.onMessage((message) => {
      let frame: {
        id?: unknown;
        result?: { items: { sequence: number }[]; nextCursor?: string };
      };
      try {
        frame = JSON.parse(String(message));
      } catch {
        ws.send(message);
        return;
      }
      if (!historyCalls.has(frame.id) || !frame.result) {
        ws.send(message);
        return;
      }
      historyCalls.delete(frame.id);
      if (frame.result.nextCursor === undefined) {
        const last = frame.result.items.at(-1)?.sequence ?? 0;
        frame.result.items = [...frame.result.items, ...extra(last)];
      }
      ws.send(JSON.stringify(frame));
    });
  });
  return {
    push: (method, params) => {
      if (toPage === undefined) throw new Error('the page has not opened its socket yet');
      toPage(JSON.stringify({ jsonrpc: '2.0', method, params: { chatId, ...params } }));
    },
  };
}

/** A fresh chat, opened from the chat list. */
export async function openNewChat(page: Page): Promise<void> {
  await page.goto('/#/work/chats');
  await newChatButton(page).click();
  await expect(page.getByRole('button', { name: '返回对话列表' })).toBeVisible();
}
