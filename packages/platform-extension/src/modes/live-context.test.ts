import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type FakeMessage,
  FakeSession,
  type Handler,
  addHandler,
} from '../test-support/fake-session.js';
import type { EntryContextResult } from './entry-context.js';
import { installLiveContext } from './live-context.js';
import { REASONING_CUT_TYPE } from './reasoning-cut.js';

/**
 * live-context.test: where the live context kept in the process goes in each request (legacy 229,
 * 1194), against a minimal `ExtensionAPI` stub. What a piece says and when one is due is
 * `session-context.test.ts`; that the real requests only ever grow at their end is
 * `append-only.sdk.test.ts`.
 */

const TITLE = 'NextTime interactive-session context';

let clock = 0;
const user = (text: string): FakeMessage => {
  clock += 1;
  return { role: 'user', content: [{ type: 'text', text }], timestamp: clock };
};
const answer = (...content: readonly unknown[]): FakeMessage => {
  clock += 1;
  return { role: 'assistant', content, timestamp: clock };
};
const REASONING = { type: 'thinking', thinking: 'about it', thinkingSignature: 'signature' };

function textOf(message: FakeMessage | undefined): string {
  return typeof message?.content === 'string' ? message.content : '';
}

function roles(messages: readonly FakeMessage[]): string[] {
  return messages.map(({ role }) => role);
}

describe('installLiveContext', () => {
  let handlers: Map<string, Handler>;
  let session: FakeSession;
  let now: EntryContextResult | undefined;
  let cuts: unknown[];
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  /** The extension as a pi that just started has it: nothing carried over but the session. */
  function install(): void {
    handlers.clear();
    const api = {
      on: (event: string, handler: Handler) => addHandler(handlers, event, handler),
      appendEntry: (customType: string, data: unknown) => {
        expect(customType).toBe(REASONING_CUT_TYPE);
        cuts.push(data);
        session.appendEntry(customType, data);
      },
    } as unknown as ExtensionAPI;
    installLiveContext(api, {
      title: TITLE,
      customType: 'nexttime-interactive-context',
      component: 'interactive',
      read: async () => now,
    });
  }

  beforeEach(() => {
    handlers = new Map();
    session = new FakeSession(handlers);
    cuts = [];
    now = { tasks: [{ taskId: 't-1', status: 'running' }] };
    install();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    // Whatever happened, the session holds none of it.
    expect(JSON.stringify(session.messages())).not.toContain(TITLE);
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  async function answered(message: FakeMessage): Promise<void> {
    session.add(message);
    await handlers.get('message_end')?.({ message });
  }

  /** The model called tools, as many as `results`, and these are in. */
  async function toolTurn(...results: string[]): Promise<void> {
    await answered(
      answer(...results.map((_, id) => ({ type: 'toolCall', id: `c-${id}`, name: 'get_task' }))),
    );
    clock += 1;
    session.add(
      ...results.map((text, id) => ({
        role: 'toolResult',
        toolCallId: `c-${id}`,
        content: [{ type: 'text', text }],
        timestamp: clock,
      })),
    );
  }

  it('every piece stays after the message it was first sent after, to the byte', async () => {
    session.add(user('What runs?'));
    const first = await session.request();
    expect(roles(first)).toEqual(['user', 'custom']);
    expect(first[1]).toMatchObject({ display: false });
    expect(textOf(first[1])).toBe(
      `## ${TITLE}\n\n### Running tasks\n- {"taskId":"t-1","status":"running"}`,
    );

    await toolTurn('result');
    now = { tasks: [{ taskId: 't-1', status: 'completed' }] };
    const second = await session.request();
    expect(roles(second)).toEqual(['user', 'custom', 'assistant', 'toolResult', 'custom']);
    expect(second.slice(0, 2)).toEqual(first);

    await answered(answer({ type: 'text', text: 'Done.' }));
    session.add(user('And now?'));
    const third = await session.request();
    expect(third.slice(0, 5)).toEqual(second);
    expect(roles(third.slice(5))).toEqual(['assistant', 'user']);
    expect(logSpy).toHaveBeenLastCalledWith(
      'nexttime-interactive check=live_context result=unchanged at=run_start',
    );
  });

  it('after several results that came at the same moment with the same text: behind the last', async () => {
    session.add(user('Check all three'));
    await session.request();
    await toolTurn('ok', 'ok', 'ok');
    now = {};
    await session.request();
    await answered(answer({ type: 'text', text: 'Done.' }));
    expect(roles(await session.request())).toEqual([
      'user',
      'custom',
      'assistant',
      'toolResult',
      'toolResult',
      'toolResult',
      'custom',
      'assistant',
    ]);
  });

  it('two messages that cannot be told apart: behind the later one, once', async () => {
    const twice = user('again');
    session.add(twice, twice);
    await session.request();
    expect(roles(await session.request())).toEqual(['user', 'user', 'custom']);
  });

  it('a call that was not answered is made again: what changed meanwhile comes after what it had', async () => {
    session.add(user('What runs?'));
    const refused = await session.request();
    now = {};
    const again = await session.request();
    expect(again.slice(0, 2)).toEqual(refused);
    expect(roles(again)).toEqual(['user', 'custom', 'custom']);
    expect(textOf(again[2])).toContain('(none now)');
    expect(await session.request()).toEqual(again);
  });

  it('a read that fails says once that the state may be out of date, and not before there is one', async () => {
    now = undefined;
    session.add(user('Hi'));
    expect(roles(await session.request())).toEqual(['user']);
    now = { tasks: [{ taskId: 't-1' }] };
    await session.request();
    now = undefined;
    const stale = await session.request();
    expect(textOf(stale.at(-1))).toContain('not refreshed');
    expect(await session.request()).toEqual(stale);
  });

  it('the message a piece followed is summarized: the context is written in full again', async () => {
    session.add(user('Old question'));
    await session.request();
    session.compact();
    session.add(user('New question'));
    const messages = await session.request();
    expect(roles(messages)).toEqual(['user', 'custom']);
    expect(textOf(messages[1])).toContain('Written in full again');
    expect(textOf(messages[1])).toContain('t-1');
  });

  describe('the reasoning written over a state that is no longer sent', () => {
    beforeEach(async () => {
      now = { ...now, visibilityKey: 'k-1' };
      session.add(user('What runs?'));
      await session.request();
      await answered(answer(REASONING, { type: 'text', text: 't-1 does.' }));
      session.add(user('And now?'));
      await session.request();
      expect(cuts).toEqual([]);
    });

    it('is left out once pi has started again, and the context is written in full', async () => {
      install();
      const messages = await session.request();
      expect(cuts).toEqual([{ reason: 'resumed' }]);
      expect(roles(messages)).toEqual(['user', 'assistant', 'user', 'custom']);
      expect(textOf(messages[3])).toContain('Written in full again');
      await answered(answer(REASONING, { type: 'text', text: 'Still.' }));
      session.add(user('Sure?'));
      await session.request();
      expect(cuts).toHaveLength(1);
    });

    it('is left out once the person may read something else', async () => {
      now = { tasks: [{ taskId: 't-2' }], visibilityKey: 'k-2' };
      const messages = await session.request();
      expect(cuts).toEqual([{ reason: 'visibility' }]);
      expect(messages.map(textOf).join()).not.toContain('t-1');
      expect(textOf(messages.at(-1))).toContain('t-2');
      expect(logSpy).toHaveBeenCalledWith(
        'nexttime-interactive check=live_context result=reset at=run_start reason=visibility',
      );
      await session.request();
      expect(cuts).toHaveLength(1);
    });

    it('is left out of a summary made before the kernel has been read', async () => {
      install();
      const preparation = {
        isSplitTurn: false,
        messagesToSummarize: session.messages(),
        turnPrefixMessages: [],
      };
      await handlers.get('session_before_compact')?.({ preparation, branchEntries: [] });
      expect(preparation.messagesToSummarize).toHaveLength(3);
      expect(JSON.stringify(preparation.messagesToSummarize)).not.toContain('about it');
    });
  });

  it('an earlier answer without reasoning leaves no mark in the session file', async () => {
    session.add(user('What runs?'), answer({ type: 'text', text: 'Nothing.' }), user('And now?'));
    await session.request();
    expect(cuts).toEqual([]);
  });
});
