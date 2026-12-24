import type { ContextEvent, SessionEntry } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import { REASONING_CUT_TYPE, afterCut } from './reasoning-cut.js';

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
