import { GOAL_STEP_STATEMENT_MAX_CHARS } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { statementLine } from './statement-line.js';

/**
 * application/goal/statement-line (legacy 1052, #1755 credentials-seat note): the one line of a
 * goal's statement an approval read shows is masked before it is cut. Cut first, the stub of a
 * credential that straddles the limit no longer reads as one and would be shown; masked first,
 * none of it is. Fake values only.
 */

const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';
const LIMIT = GOAL_STEP_STATEMENT_MAX_CHARS;
/** Built from parts: no whole key id sits in the source. */
const CLOUD_KEY_ID = `AKIA${FAKE.toUpperCase().slice(0, 16)}`;
const TAIL = ' and then tell the team'.repeat(10);

/** Every 8-code-point stretch of a credential's value — none may be shown. */
function fragments(value: string): string[] {
  const points = [...value];
  return points.slice(0, points.length - 7).map((_, i) => points.slice(i, i + 8).join(''));
}

const CREDENTIALS: readonly {
  readonly name: string;
  readonly text: string;
  readonly value: string;
}[] = [
  { name: 'a code-host token', text: `ghp_${FAKE}AB`, value: `ghp_${FAKE}AB` },
  { name: 'a cloud access key id', text: CLOUD_KEY_ID, value: CLOUD_KEY_ID },
  { name: 'a chat bot token', text: `xoxb-1234567890-${FAKE}`, value: `xoxb-1234567890-${FAKE}` },
  { name: 'a key assignment', text: `API_KEY=${FAKE}`, value: FAKE },
  { name: 'a password in a URL', text: `https://ops:${FAKE}@example.test/`, value: FAKE },
];

describe('statementLine: masked before it is cut (legacy 1052)', () => {
  for (const credential of CREDENTIALS) {
    it(`shows none of ${credential.name} that straddles the limit, wherever it starts`, () => {
      // Whole, it is masked: the case below tests the cut, not whether it is recognized.
      expect(statementLine(`rotate ${credential.text} now`).text).not.toContain(
        credential.value.slice(0, 8),
      );
      const length = [...credential.text].length;
      for (let start = LIMIT - length + 1; start < LIMIT; start += 1) {
        const lead = 'x'.repeat(start - 1);
        // A long tail: masked or not, the line runs past the limit and is cut.
        const { text, truncated } = statementLine(`${lead} ${credential.text}${TAIL}`);
        expect(truncated).toBe(true);
        for (const piece of fragments(credential.value)) expect(text).not.toContain(piece);
      }
    });
  }
});
