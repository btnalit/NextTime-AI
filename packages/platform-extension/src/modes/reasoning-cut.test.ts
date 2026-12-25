import type { ContextEvent, ExtensionAPI, SessionEntry } from '@earendil-works/pi-coding-agent';
import { describe, expect, it, vi } from 'vitest';
import { REASONING_CUT_TYPE, afterCut, installReasoningCut } from './reasoning-cut.js';

type Message = ContextEvent['messages'][number];

/** An answer with a tool call, its reasoning in a plain field and, from an earlier pi, encrypted
 *  on the call as well. */
function answer(timestamp: number): Message {
  return {
    role: 'assistant',
    model: 'some-model',
    timestamp,
    content: [
      { type: 'thinking', thinking: `WHY ${timestamp}`, thinkingSignature: 'reasoning_content' },
      {
        type: 'toolCall',
        id: 'call_1',
        name: 'get_object',
        arguments: {},
        thoughtSignature: `ENCRYPTED ${timestamp}`,
      },
    ],
  } as unknown as Message;
}

// What pi makes of it for each API is in `append-only.sdk.test.ts`.
describe('afterCut', () => {
  it('leaves nothing of the reasoning before the cut, wherever pi kept it, and all of it after', () => {
    const [before, after] = [answer(1), answer(2)];
    const entries = [
      { type: 'message', message: before },
      { type: 'custom', customType: REASONING_CUT_TYPE },
      { type: 'message', message: after },
    ] as unknown as SessionEntry[];
    const [cut, kept] = afterCut([before, after], entries);
    expect(JSON.stringify(cut)).not.toMatch(/WHY|ENCRYPTED/);
    expect(cut).toMatchObject({ model: 'some-model', content: [{}, { id: 'call_1' }] });
    expect(kept).toBe(after);
  });
});

describe('a refused call', () => {
  const refusal = {
    role: 'assistant',
    stopReason: 'error',
    errorMessage: '400 The block is bound to a different conversation. Remove the block.',
    content: [],
    timestamp: 9,
  } as unknown as Message;

  /** What the run is told when its last call was refused, in a session of these entries. */
  function settle(entries: unknown[], sent: Message[]): { continue?: boolean } | undefined {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => never>();
    installReasoningCut({ on: handlers.set.bind(handlers) } as unknown as ExtensionAPI, {
      component: 'entry',
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const last = { type: 'message', message: refusal };
    const context = {
      contextMessages: [...sent, refusal],
      contextEntries: [{ messages: [refusal], sourceEntry: { id: 'e-9' } }],
    };
    const result = handlers.get('agent_before_settle')?.(
      { outcome: 'error', entries: [], context },
      { sessionManager: { getBranch: () => [...entries, last] } },
    );
    log.mockRestore();
    return result;
  }

  const cut = { type: 'custom', customType: REASONING_CUT_TYPE };
  const said = (timestamp: number) => ({ type: 'message', message: answer(timestamp) });

  it('is asked again once, and once more only after an answer', () => {
    expect(settle([said(1)], [answer(1)])).toMatchObject({ continue: true });
    expect(settle([said(1), cut, said(2)], [answer(1), answer(2)])).toMatchObject({
      continue: true,
    });
    // Reasoning is still in what was sent, whatever put it there: another call would not end it.
    expect(settle([said(1), cut], [answer(1), answer(2)])).toBeUndefined();
  });
});
