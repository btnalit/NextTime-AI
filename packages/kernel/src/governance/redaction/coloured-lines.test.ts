import { describe, expect, it } from 'vitest';
import { codesIn, codesSoFar, withoutCodes } from '../../substrate/redaction/terminal-codes.js';
import {
  HIGH_CONFIDENCE_SECRET_PATTERNS,
  PLATFORM_KEY_SHAPE_PATTERNS,
  REDACTED,
  STORED_REWRITE_SECRET_PATTERNS,
  STREAM_HOLD_MAX_CHARS,
  createSecretStreamScrubber,
  platformApiKeys,
  platformKeyShapes,
  redactSecrets,
  scrubSecretValues,
  tailCheckedPastCodes,
} from './index.js';

/**
 * governance/redaction/coloured-lines.test (pure, no DB) — legacy 1273: a text with a terminal's
 * style codes in it hides what the same text hides without them, and never less than it hides as it
 * came (substrate/redaction/terminal-codes.ts). The rows are lines times the ways of colouring one;
 * every line is also read plain, so a line no reader hides proves nothing here. FAKE values only.
 */
const K = 'FAKEq7Lm2Xv9Kp4Rt8Wn3Yb';
const JWT = `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.${K}${K}`;
const GREEN = '\u001b[32m';
const RESET = '\u001b[0m';

/** Lines whose value a value rule hides. */
const RULE_LINES = [
  `Bearer ${K}`,
  `--password ${K}`,
  `--api-key='${K}'`,
  `API_TOKEN=${K}`,
  `export PGPASSWORD="${K}"`,
  `Authorization: token ${K}`,
  `Cookie: theme=dark; sid=${K}`,
  `ghp_${K}`,
  `sk-ant-${K}`,
  `ntk_${K}${K}`,
  `postgres://app:${K}@db.example.invalid/orders`,
  `"api_key": "${K}", "n": 1`,
  JWT,
];
/** Lines whose value the tail check hides. */
const TAIL_LINES = [
  `password: ${K}`,
  `token = ${K}`,
  `handle: ${K}`,
  `--password 'a'b:'x =${K} y'`,
];
const LINES = [...RULE_LINES, ...TAIL_LINES];

/** Before the first word of `line` and after it. */
const firstWord = (line: string, before: string, after: string): string =>
  line.replace(/["'-]*[A-Za-z_-]+/, (word) => `${before}${word}${after}`);
const COLOURED: readonly (readonly [name: string, colour: (line: string) => string])[] = [
  ['the whole line', (line) => `${GREEN}${line}${RESET}`],
  ['its first word', (line) => firstWord(line, '\u001b[1;36m', RESET)],
  ['the value', (line) => line.replace(K, `\u001b[38;5;214m${K}\u001b[m`)],
  [
    'a part of the value',
    (line) => line.replace('Lm2X', '\u001b[01;31m\u001b[KLm2X\u001b[m\u001b[K'),
  ],
  [
    'a part of its first word',
    (line) => line.replace(/(?<=[A-Za-z]{2})[A-Za-z]/, `${GREEN}$&${RESET}`),
  ],
  ['the whole line, by tput', (line) => `\u001b[1m${line}\u001b(B\u001b[m`],
  ['written in a JSON string', (line) => JSON.stringify(`${GREEN}${line}${RESET}`).slice(1, -1)],
  ['written in a script', (line) => `printf "\\033[32m${line}\\e[0m\\x1b[K"`],
  ['in 24-bit colours', (line) => `\u001b[1;38;2;255;255;255;48;2;255;255;255m${line}${RESET}`],
  ['after a column set by the cursor', (line) => `deploy\u001b[20G${line}`],
  ['whose ESC was dropped', (line) => `[1;32m${line}[0m`],
  ['as grep marks it, whose ESC was dropped', (line) => firstWord(line, '[01;31m[K', '[m[K')],
  ['as syslog writes it', (line) => `#033[32m${line}#033[0m`],
  ['as cat -v shows it', (line) => `^[[32m${line}^[(B^[[m`],
  ['as less shows it', (line) => `ESC[32m${line}ESC[0m`],
  ['as a page shows it', (line) => `\u241b[32m${line}\ufffd[0m`],
];

const whole = (text: string) => scrubSecretValues(text).value;
function streamed(pieces: Iterable<string>): string {
  const scrubber = createSecretStreamScrubber();
  let out = '';
  for (const piece of pieces) out += scrubber.push(piece).value;
  return out + scrubber.flush().value;
}
const uncoloured = (text: string): string => withoutCodes(text, codesIn(text));

/** The coloured rows of `lines` that show some of the secret `read` hides in the plain line. */
function shownInColour(lines: readonly string[], read: (text: string) => string): string[] {
  const shown: string[] = [];
  for (const line of lines) {
    if (read(`ok\n${line}\ndone`).includes(K)) continue;
    for (const [name, colour] of COLOURED) {
      const out = uncoloured(read(`ok\n${colour(line)}\ndone`));
      if (/FAKEq7|Kp4Rt8|Wn3Yb/.test(out)) shown.push(`${name}: ${line}`);
    }
  }
  return shown;
}

describe('a coloured line is read as the line without colour is (legacy 1273)', () => {
  it('every line here is hidden when plain, so each row below says something', () => {
    for (const line of LINES) expect(whole(`ok\n${line}\ndone`)).not.toContain(K);
  });

  it('the whole text', () => {
    expect(shownInColour(LINES, whole)).toEqual([]);
  });

  it('the stored rewrite, which has no tail check: the lines a value rule reads', () => {
    const stored = (text: string) =>
      scrubSecretValues(text, { patterns: STORED_REWRITE_SECRET_PATTERNS }).value;
    expect(shownInColour(RULE_LINES, stored)).toEqual([]);
  });

  it('the patterns that refuse: as many lines as they read plain', () => {
    const refusing = (text: string) =>
      scrubSecretValues(text, { patterns: HIGH_CONFIDENCE_SECRET_PATTERNS }).value;
    expect(LINES.filter((line) => !refusing(line).includes(K)).length).toBeGreaterThan(5);
    expect(shownInColour(LINES, refusing)).toEqual([]);
  });

  it(
    'streamed: the whole text at every cut, and a character at a time',
    { timeout: 60_000 },
    () => {
      const wrong: string[] = [];
      for (const line of LINES) {
        for (const [, colour] of COLOURED) {
          const text = `ok\n${colour(line)}\ndone`;
          const expected = whole(text);
          for (let at = 1; at < text.length; at += 1) {
            if (streamed([text.slice(0, at), text.slice(at)]) !== expected)
              wrong.push(`${JSON.stringify(text)} at ${at}`);
          }
          if (streamed(text) !== expected) wrong.push(`${JSON.stringify(text)} by character`);
        }
      }
      expect(wrong.slice(0, 5)).toEqual([]);
    },
  );

  it('streamed: a long log, its counts too', () => {
    const log = Array.from(
      { length: 1_500 },
      (_, at) =>
        `\u001b[90m12:00\u001b[0m ${GREEN}INFO${RESET} ${at} ${GREEN}token=${RESET}${K}${at} ok`,
    ).join('\n');
    const expected = scrubSecretValues(log);
    expect(expected.value).not.toContain('FAKE');
    expect(expected.redactedValues).toBe(1_500);
    const scrubber = createSecretStreamScrubber();
    let value = '';
    let redactedValues = 0;
    for (let at = 0; at < log.length; at += 97) {
      const piece = scrubber.push(log.slice(at, at + 97));
      value += piece.value;
      redactedValues += piece.redactedValues;
    }
    const last = scrubber.flush();
    expect(value + last.value).toBe(expected.value);
    expect(redactedValues + last.redactedValues).toBe(1_500);
  });

  it('read again unchanged where a code follows a value read whole only without it', () => {
    for (const text of [
      `${RESET}export ACCESS_TOKEN=${K} ${K}${RESET}`,
      `password: ${K} ${K}${RESET}`,
    ]) {
      const once = whole(text);
      expect(once).not.toContain(K);
      expect(scrubSecretValues(once)).toEqual({ value: once, redactedValues: 0 });
      expect(streamed(text)).toBe(once);
    }
  });

  it('read again unchanged', () => {
    for (const line of LINES) {
      for (const [, colour] of COLOURED) {
        const once = whole(`ok\n${colour(line)}\ndone`);
        expect(scrubSecretValues(once)).toEqual({ value: once, redactedValues: 0 });
      }
    }
  });
});

describe('what a coloured text shows and hides', () => {
  it('keeps the codes around a hidden value and hides those in it', () => {
    const text = `${GREEN}API_TOKEN${RESET}="${GREEN}abc${RESET}def${RESET}" next ${GREEN}ok${RESET}`;
    const { value, redactedValues } = scrubSecretValues(text);
    expect(value).toBe(
      `${GREEN}API_TOKEN${RESET}="${GREEN}${REDACTED}${RESET}" next ${GREEN}ok${RESET}`,
    );
    expect(redactedValues).toBe(1);
  });

  it('leaves a coloured text with no secret as it is, and counts none', () => {
    const text = `${GREEN}PASS${RESET} src/token.test.ts ${GREEN}(12 tests)${RESET}\npath: ${GREEN}/v1${RESET}`;
    expect(scrubSecretValues(text)).toEqual({ value: text, redactedValues: 0 });
    expect(streamed(text)).toBe(text);
  });

  it('never hides less than the text as it came: a key only a code keeps apart from a word', () => {
    const key = `${'aB3'.repeat(14)}x`;
    const shape = { patterns: PLATFORM_KEY_SHAPE_PATTERNS };
    expect(scrubSecretValues(`${key}word`, shape).redactedValues).toBe(0);
    expect(scrubSecretValues(`${key}${RESET}word`, shape).value).toBe(`${REDACTED}${RESET}word`);
  });

  it('a known value written with codes in it is hidden as a literal', () => {
    const literal = 'plain-words-here';
    const out = redactSecrets([`say pla${GREEN}in-words${RESET}-here now`], {
      literals: [literal],
    });
    expect(out.value).toEqual([`say ${REDACTED} now`]);
    expect(out.redactedValues).toBe(1);
  });

  it('finds the platform keys a coloured copy holds, each once', () => {
    const key = `ntk_${'aB3'.repeat(14)}x`;
    const bare = `${'aB3'.repeat(14)}x`;
    expect(platformApiKeys(`${GREEN}${key}${RESET}`)).toEqual([key]);
    expect(platformApiKeys(`see ${key}${RESET}`)).toEqual([key]);
    const text = `${GREEN}${bare}${RESET} ${bare}`;
    expect(platformKeyShapes(text)).toEqual([bare, bare]);
    expect(scrubSecretValues(text, { patterns: PLATFORM_KEY_SHAPE_PATTERNS }).redactedValues).toBe(
      2,
    );
  });

  it('the tail check alone reads past them too', () => {
    const text = `${GREEN}handle: ${K}${RESET}`;
    expect(tailCheckedPastCodes(text).value).toBe(`${GREEN}handle: ${REDACTED}${RESET}`);
    expect(tailCheckedPastCodes('no secret')).toMatchObject({ value: 'no secret', tails: 0 });
  });

  it('pauses past the bound, as a text without codes does', () => {
    const scrubber = createSecretStreamScrubber();
    const piece = scrubber.push(
      `${GREEN}x${RESET} password="${'a '.repeat(STREAM_HOLD_MAX_CHARS)}`,
    );
    expect(piece.paused).toBe(true);
    expect(piece.value).toBe(`${GREEN}x${RESET} ${REDACTED}`);
    expect(scrubber.push('more').value).toBe('');
    expect(scrubber.flush().value).toBe('');
    expect(scrubber.push('on again ').value).toBe('on again ');
  });
});

describe('what is a code', () => {
  const STYLES = [
    '\u001b[m',
    '\u001b[0m',
    '\u001b[38;2;10;20;30m',
    `\u001b[${'1'.repeat(64)}m`,
    '\u001b[2K',
    '\u001b(B',
    '\\u001b[32m',
    '\\\\u001B[32m',
    '\\u{1b}[0m',
    '\\x1b[0m',
    '\\033[1;31m',
    '\\33[1;31m',
    '\\e[0m',
    '\\E[0m',
    '#033[32m',
    '^[[32m',
    '^[(B',
    'ESC[32m',
    '\u241b[32m',
    '\ufffd[32m',
    '\\u241b[32m',
    '\\ufffd[32m',
    '[32m',
    '[1;38;2;255;255;255m',
    '[01;31m[K',
    '[m[K',
  ];
  /** The cursor's moves and what else sets apart. */
  const APART = ['\u001b[20G', '\u001b[5;10H', '\u001b[10C', '\u001b[?25l', '^[[20G', '\\e[2J'];

  it.each([...STYLES, ...APART])('%j, whole, and held while it comes', (code) => {
    const apart = APART.includes(code);
    expect(codesIn(`a${code}b`)).toEqual([{ start: 1, end: 1 + code.length, apart }]);
    expect(withoutCodes(`a${code}b`, codesIn(`a${code}b`))).toBe(apart ? 'a b' : 'ab');
    for (let at = 1; at < code.length; at += 1) {
      const so = codesSoFar(`a${code.slice(0, at)}`);
      expect(so).toEqual({ codes: [], to: 1 });
    }
    // A style without its ESC may yet go on with what erases the line's end.
    const open = /^\[[\d;]*m$/.test(code);
    expect(codesSoFar(`a${code}`).to).toBe(open ? 1 : 1 + code.length);
    expect(codesSoFar(`a${code} `)).toEqual({ codes: codesIn(`a${code} `), to: 2 + code.length });
  });

  it.each([
    '\u001b]0;title\u0007',
    '[32]',
    '[m]',
    '[1234m',
    '[K8s]',
    'e[m',
    '\\n[K',
    '\\e[1]',
    `\u001b[${'1'.repeat(65)}m`,
    '\u001b [K',
  ])('not %j', (text) => {
    expect(codesIn(text)).toEqual([]);
  });

  it('a stretch hidden up to a move of the cursor, or from one, holds all of the move', () => {
    const text = `password='${K}\u001b[20Gmore' ok`;
    expect(whole(`${GREEN}${text}`)).toBe(`${GREEN}password='${REDACTED}' ok`);
  });
});
