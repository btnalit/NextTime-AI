import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type FakeMessage,
  FakeSession,
  type Handler,
  addHandler,
} from '../test-support/fake-session.js';
import type { EntryContextResult } from './entry-context.js';
import { REASONING_CUT_TYPE } from './reasoning-cut.js';
import { installSessionContext } from './session-context.js';

/**
 * session-context.test: what the live context writes into the conversation and when (legacy 229,
 * 1191), against a minimal `ExtensionAPI` stub. That the real requests then only ever grow at
 * their end is covered end to end in `append-only.sdk.test.ts`.
 */

const TITLE = 'NextTime entry context';
const TYPE = 'nexttime-entry-context';

const user = (text: string): FakeMessage => ({ role: 'user', content: [{ type: 'text', text }] });
const toolTurn: readonly FakeMessage[] = [
  { role: 'assistant', content: [{ type: 'toolCall', id: 'c', name: 'get_task', arguments: {} }] },
  { role: 'toolResult', content: [{ type: 'text', text: 'result' }] },
];

/** Makes the context longer than an update of it. */
const LONG = 'x'.repeat(2_000);

function textOf(message: FakeMessage | undefined): string {
  return typeof message?.content === 'string' ? message.content : '';
}

describe('installSessionContext', () => {
  let handlers: Map<string, Handler>;
  let session: FakeSession;
  let now: EntryContextResult | undefined;
  let sendMessage: ReturnType<typeof vi.fn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  /** The extension as a container that just started has it: nothing carried over but the session. */
  function install(): void {
    handlers.clear();
    const api = {
      on: (event: string, handler: Handler) => addHandler(handlers, event, handler),
      sendMessage,
      appendEntry: (customType: string, data: unknown) => session.appendEntry(customType, data),
    } as unknown as ExtensionAPI;
    installSessionContext(api, {
      title: TITLE,
      customType: TYPE,
      component: 'entry',
      read: async () => now,
    });
  }

  beforeEach(() => {
    handlers = new Map();
    sendMessage = vi.fn();
    session = new FakeSession(handlers);
    now = { tasks: [{ taskId: 't-1', status: 'running' }] };
    install();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('writes the context after the first prompt, and nothing more while nothing changes', async () => {
    const first = await session.start(user('What runs?'));
    expect(first).toMatchObject({ customType: TYPE, display: false });
    expect(textOf(first)).toBe(
      `## ${TITLE}\n\n### Running tasks\n- {"taskId":"t-1","status":"running"}`,
    );
    expect(await session.toolTurn(toolTurn)).toEqual([]);
    expect(await session.start(user('And now?'))).toBeUndefined();
    expect(session.messages().map(({ role }) => role)).toEqual([
      'user',
      'custom',
      'assistant',
      'toolResult',
      'user',
    ]);
    expect(logSpy).toHaveBeenLastCalledWith(
      'nexttime-entry check=live_context result=unchanged at=run_start',
    );
  });

  it('a change in the middle of a run goes after the tool results, with only what changed', async () => {
    const pendingApprovals = [{ actionRequestId: 'ar-1', why: LONG }];
    now = { pendingApprovals, tasks: [{ taskId: 't-1' }] };
    await session.start(user('Restart it'));
    now = { pendingApprovals, tasks: [{ taskId: 't-2' }] };
    const [update] = await session.toolTurn(toolTurn);
    expect(textOf(update)).toContain(`## ${TITLE} — update`);
    expect(textOf(update)).toContain('t-2');
    expect(textOf(update)).not.toContain('Pending approvals');
    // Told once: the next call repeats it where it stands and adds nothing.
    expect(await session.toolTurn(toolTurn)).toEqual([]);
  });

  it('a change between two runs goes after the new prompt; a finished Task stays where it was reported', async () => {
    await session.start(user('Turn 1'));
    now = { tasks: [{ taskId: 't-1', status: 'completed', summary: 'RESULT' }] };
    expect(textOf(await session.start(user('Turn 2')))).toContain('RESULT');
    now = {};
    const gone = textOf(await session.start(user('Turn 3')));
    expect(gone).toContain('### Running tasks\n(none now)');
    expect(gone).toContain('A result reported above still stands');
    expect(session.messages().map(textOf).join('\n')).toContain('RESULT');
  });

  it('a container started again goes on from the session: nothing is said twice', async () => {
    const key = { visibilityKey: 'k-1' };
    const pendingApprovals = [{ actionRequestId: 'ar-1', why: LONG }];
    now = { ...key, pendingApprovals, tasks: [{ taskId: 't-1', status: 'running' }] };
    await session.start(user('Turn 1'));
    now = { ...key, pendingApprovals, tasks: [{ taskId: 't-1', status: 'completed' }] };
    await session.start(user('Turn 2'));
    install();
    expect(await session.start(user('Turn 3'))).toBeUndefined();
    now = {
      ...key,
      pendingApprovals,
      tasks: [{ taskId: 't-1', status: 'completed' }, { taskId: 't-2' }],
    };
    const update = textOf(await session.start(user('Turn 4')));
    expect(update).toContain('t-2');
    expect(update).not.toContain('ar-1');
  });

  it('is written in full again, saying that it replaces the rest, once the updates outgrow it', async () => {
    const seen: string[] = [];
    for (let turn = 0; turn < 12; turn += 1) {
      now = { tasks: [{ taskId: `t-${turn}`, status: 'running', note: 'x'.repeat(400) }] };
      seen.push(textOf(await session.start(user(`Turn ${turn}`))));
    }
    const full = seen.filter((text) => text.includes('Written in full again'));
    expect(full.length).toBeGreaterThan(1);
    expect(full[0]).toContain(`replaces every ${TITLE} and update earlier`);
    // Between two full ones the updates never add up to more than the context itself.
    let since = 0;
    for (const text of seen.slice(1)) {
      since = text.includes('Written in full again') ? 0 : since + text.length;
      expect(since).toBeLessThanOrEqual((seen[0]?.length ?? 0) + 400);
    }
    // The state is still told exactly: nothing to add when nothing changes.
    expect(await session.start(user('last'))).toBeUndefined();
  });

  it('nothing to report writes nothing', async () => {
    now = {};
    expect(await session.start(user('Hi'))).toBeUndefined();
    now = { tasks: 'not-a-list' as unknown as unknown[] };
    expect(await session.toolTurn(toolTurn)).toEqual([]);
  });

  describe('a read that fails', () => {
    it('before anything was told writes nothing', async () => {
      now = undefined;
      expect(await session.start(user('Hi'))).toBeUndefined();
      now = { tasks: [{ taskId: 't-1' }] };
      const [first] = await session.toolTurn(toolTurn);
      expect(textOf(first)).toMatch(new RegExp(`^## ${TITLE}\n`));
    });

    // #575 review: without it the model takes an older state for the current one.
    it.each([
      ['fails', undefined],
      ['is null', null],
      ['is an array', []],
      ['is a string', 'oops'],
    ])('says once that the context may be out of date (the read %s)', async (_label, value) => {
      await session.start(user('Turn 1'));
      now = value as unknown as EntryContextResult;
      const [notice] = await session.toolTurn(toolTurn);
      expect(textOf(notice)).toContain(`## ${TITLE} — not refreshed`);
      expect(textOf(notice)).toContain('may be out of date');
      expect(errorSpy).toHaveBeenLastCalledWith(
        'nexttime-entry check=live_context result=stale at=tool_results',
      );
      expect(await session.toolTurn(toolTurn)).toEqual([]);
      expect(await session.start(user('Turn 2'))).toBeUndefined();
    });

    it('is over with the next good one: current again, or what changed meanwhile', async () => {
      const before = now;
      await session.start(user('Turn 1'));
      now = undefined;
      await session.toolTurn(toolTurn);
      now = before;
      const [current] = await session.toolTurn(toolTurn);
      expect(textOf(current)).toContain(`## ${TITLE} — current again`);
      expect(await session.toolTurn(toolTurn)).toEqual([]);

      now = undefined;
      await session.toolTurn(toolTurn);
      now = { tasks: [{ taskId: 't-1', status: 'completed' }] };
      const [update] = await session.toolTurn(toolTurn);
      expect(textOf(update)).toContain('completed');
      now = undefined;
      const [again] = await session.toolTurn(toolTurn);
      expect(textOf(again)).toContain('not refreshed');
    });
  });

  it('a call that failed, or the last one of a run, gets nothing after it', async () => {
    await session.start(user('Turn 1'));
    now = { tasks: [{ taskId: 't-2' }] };
    expect(await session.toolTurn(toolTurn, 'error')).toEqual([]);
    expect(await session.toolTurn([{ role: 'assistant', content: 'done' }])).toEqual([]);
  });

  describe('compaction', () => {
    it('between two runs: the next one starts with the context in full', async () => {
      await session.start(user('Turn 1'));
      session.compact();
      await handlers.get('session_compact')?.({ willRetry: false }, session.ctx());
      expect(sendMessage).not.toHaveBeenCalled();
      const full = textOf(await session.start(user('Turn 2')));
      expect(full).toContain('Written in full again');
      expect(full).toContain('t-1');
    });

    it('between two calls of a run: the context is queued for the next call', async () => {
      await session.start(user('Turn 1'));
      await session.toolTurn(toolTurn);
      session.compact();
      await handlers.get('session_compact')?.({ willRetry: false }, session.ctx());
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ customType: TYPE, content: expect.stringContaining('t-1') }),
        { deliverAs: 'steer' },
      );
    });

    /** pi asks the refused call again after compacting; the state goes in once that has started. */
    it('before a refused call is asked again: queued by the run itself, not before', async () => {
      await session.start(user('Turn 1'));
      session.compact();
      await handlers.get('session_compact')?.({ willRetry: true }, session.ctx());
      expect(sendMessage).not.toHaveBeenCalled();
      await handlers.get('agent_start')?.({}, session.ctx());
      expect(sendMessage).toHaveBeenCalledTimes(1);
      await handlers.get('agent_start')?.({}, session.ctx());
      expect(sendMessage).toHaveBeenCalledTimes(1);
    });

    it('stopped before the refused call was asked again: the next run writes its own, once', async () => {
      await session.start(user('Turn 1'));
      session.compact();
      await handlers.get('session_compact')?.({ willRetry: true }, session.ctx());
      expect(textOf(await session.start(user('Turn 2')))).toContain('Written in full again');
      await handlers.get('agent_start')?.({}, session.ctx());
      expect(sendMessage).not.toHaveBeenCalled();
    });

    describe('what the summary is made from', () => {
      const piece: FakeMessage = { role: 'custom', customType: TYPE, content: 'STATE' };
      const other: FakeMessage = { role: 'custom', customType: 'someone-else', content: 'KEPT' };
      const answer: FakeMessage = { role: 'assistant', content: 'answer' };

      function prepare(history: FakeMessage[], turn?: FakeMessage[]) {
        const preparation = {
          firstKeptEntryId: 'e-9',
          tokensBefore: 1_000,
          isSplitTurn: turn !== undefined,
          messagesToSummarize: history,
          turnPrefixMessages: turn ?? [],
          previousSummary: 'EARLIER',
        };
        const event = { preparation, branchEntries: [] };
        const result = handlers.get('session_before_compact')?.(event);
        return {
          result,
          history: preparation.messagesToSummarize,
          turn: preparation.turnPrefixMessages,
        };
      }

      it('has no piece in it, and everything else', async () => {
        const { result, history } = prepare([user('1'), piece, answer, other, user('2'), piece]);
        expect(await result).toBeUndefined();
        expect(history).toEqual([user('1'), answer, other, user('2')]);
      });

      it('has the reasoning in it, once this process knows what the person may read', async () => {
        const reasoned: FakeMessage = {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'WHY', thinkingSignature: 'signed' },
            { type: 'text', text: 'answer' },
          ],
        };
        expect(JSON.stringify(prepare([user('1'), reasoned]).history)).not.toContain('WHY');
        const split = prepare([user('1')], [user('2'), reasoned]);
        expect(JSON.stringify(split.turn)).not.toContain('WHY');
        await session.start(user('1'));
        expect(prepare([user('1'), reasoned]).history).toEqual([user('1'), reasoned]);
      });

      // pi takes any extension message for the start of a turn.
      it('a turn cut in the middle keeps the request it answers', () => {
        const { history, turn } = prepare(
          [user('1'), piece, answer, user('2'), piece, ...toolTurn],
          [piece, ...toolTurn],
        );
        expect(history).toEqual([user('1'), answer]);
        expect(turn).toEqual([user('2'), ...toolTurn, ...toolTurn]);
      });

      it('a turn that begins at its request is left as pi cut it', () => {
        const { history, turn } = prepare([user('1'), answer], [user('2'), piece, ...toolTurn]);
        expect(history).toEqual([user('1'), answer]);
        expect(turn).toEqual([user('2'), ...toolTurn]);
      });

      it('nothing but pieces: the summary stays as it was, and no model is asked', async () => {
        expect(await prepare([piece], [piece]).result).toEqual({
          compaction: { summary: 'EARLIER', firstKeptEntryId: 'e-9', tokensBefore: 1_000 },
        });
      });
    });

    it('after the last call of a run nothing is queued: it would start a call nobody asked for', async () => {
      await session.start(user('Turn 1'));
      await session.toolTurn(toolTurn);
      await session.toolTurn([{ role: 'assistant', content: 'done' }]);
      session.compact();
      await handlers.get('session_compact')?.({ willRetry: false }, session.ctx());
      await handlers.get('agent_end')?.({}, session.ctx());
      await handlers.get('session_compact')?.({ willRetry: false }, session.ctx());
      expect(sendMessage).not.toHaveBeenCalled();
    });
  });

  describe('what the person may read may have become less (visibilityKey)', () => {
    const cuts = () =>
      session
        .ctx()
        .sessionManager.getBranch()
        .filter((entry) => entry.type === 'custom' && entry.customType === REASONING_CUT_TYPE);
    const sent = async () => (await session.request()).map(textOf).join('\n');

    beforeEach(async () => {
      now = { facts: [{ id: 'f-secret' }], visibilityKey: 'k-1' };
      await session.start(user('Turn 1'));
      await session.toolTurn(toolTurn);
    });

    it('the key is kept beside the text, never in it', async () => {
      expect(await sent()).toContain('f-secret');
      expect(await sent()).not.toContain('k-1');
      expect(logSpy.mock.calls.flat().join('\n')).not.toContain('k-1');
    });

    it('takes the earlier pieces and the reasoning about them out of every request, once', async () => {
      install();
      now = { facts: [{ id: 'f-open' }], visibilityKey: 'k-2' };
      const full = textOf(await session.start(user('Turn 2')));
      expect(full).toContain('Written in full again');
      expect(await sent()).toContain('f-open');
      expect(await sent()).not.toContain('f-secret');
      expect(cuts()).toHaveLength(1);
      expect(logSpy).toHaveBeenCalledWith(
        'nexttime-entry check=live_context result=reset at=run_start reason=visibility_changed',
      );

      // From here on it only grows again.
      const before = await session.request();
      expect(await session.toolTurn(toolTurn)).toEqual([]);
      install();
      expect(await session.start(user('Turn 3'))).toBeUndefined();
      expect((await session.request()).slice(0, before.length)).toEqual(before);
      expect(cuts()).toHaveLength(1);
    });

    it('back to the earlier key: the pieces of it are good again, the ones between are not', async () => {
      now = { facts: [{ id: 'f-open' }], visibilityKey: 'k-2' };
      await session.start(user('Turn 2'));
      now = { facts: [{ id: 'f-secret' }], visibilityKey: 'k-1' };
      await session.start(user('Turn 3'));
      expect(await sent()).toContain('f-secret');
      expect(await sent()).not.toContain('f-open');
      expect(cuts()).toHaveLength(2);
    });

    it('a process that has not reached the kernel yet sends none of the state', async () => {
      install();
      now = undefined;
      expect(await session.start(user('Turn 2'))).toBeUndefined();
      expect(await sent()).not.toContain('f-secret');
      expect(cuts()).toHaveLength(0);
      // The same person as before: what was told is good, and nothing has to be told again.
      now = { facts: [{ id: 'f-secret' }], visibilityKey: 'k-1' };
      expect(await session.toolTurn(toolTurn)).toEqual([]);
      expect(await sent()).toContain('f-secret');
    });

    it('a piece without a key counts as written for someone else', async () => {
      session.add({
        role: 'custom',
        customType: TYPE,
        content: 'KEYLESS',
        details: { kind: 'full', sections: [] },
      });
      await session.start(user('Turn 2'));
      expect(await sent()).not.toContain('KEYLESS');
    });
  });

  // The agent's own tools can write the session file.
  it.each([
    ['no details', undefined],
    ['sections that are not a list', { kind: 'full', sections: 'x' }],
    ['a section of no known kind', { kind: 'full', sections: [{ key: 'toString', text: 'x' }] }],
    ['a list without entries', { kind: 'full', sections: [{ key: 'facts', text: 'x', list: {} }] }],
  ])(
    'a record that cannot be read back (%s) is replaced by a full one',
    async (_label, details) => {
      session.add({ role: 'custom', customType: TYPE, content: 'forged', details });
      const full = textOf(await session.start(user('Turn 2')));
      expect(full).toMatch(new RegExp(`^## ${TITLE}\n`));
      expect(full).toContain('t-1');
      expect(await session.start(user('Turn 3'))).toBeUndefined();
    },
  );
});
