// Unit tests for scripts/guards/red-line.mjs. Fixtures only, and no address written out: the `guards`
// job greps this file too. The guard itself runs in that job on a pull request's commit messages.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { INTERNAL_IP, messages, redLine } from './red-line.mjs';

const ip = (...parts) => parts.join('.');
const INSIDE = [ip(10, 1, 2, 3), ip(172, 16, 0, 9), ip(172, 31, 255, 1), ip(192, 168, 0, 1)];
const OUTSIDE = [ip(8, 8, 8, 8), ip(172, 32, 0, 1), ip(192, 169, 1, 1), 'pnpm 10.33.0', 'v0.79.0'];

test('INTERNAL_IP is the pattern the guards job greps the tree for', () => {
  const ci = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  assert.ok(ci.includes(`'${INTERNAL_IP}'`), 'change the pattern in ci.yml and here together');
  for (const a of INSIDE) assert.match(a, new RegExp(INTERNAL_IP));
  for (const a of OUTSIDE) assert.doesNotMatch(a, new RegExp(INTERNAL_IP));
});

test('messages: each commit of the log with its own text', () => {
  const sha = (c) => c.repeat(40);
  const log = `commit ${sha('a')}\nfix: one\n\nbody\n\ncommit ${sha('b')}\ndocs: two\n`;
  assert.deepEqual(messages(log), [
    { where: 'the message of commit aaaaaaaa', text: 'fix: one\n\nbody' },
    { where: 'the message of commit bbbbbbbb', text: 'docs: two' },
  ]);
  // A line of a message that only looks like a commit header does not start a new one.
  assert.equal(messages(`commit ${sha('a')}\nrevert\ncommit abc\n`).length, 1);
});

test('redLine: an address in a message or in published text is found by place, and not printed', () => {
  for (const a of INSIDE) {
    const found = redLine([{ where: 'the message of commit aaaaaaaa', text: `fix\n\nseen on ${a}` }]);
    assert.deepEqual(found, ['the message of commit aaaaaaaa, line 3: an internal address']);
    assert.deepEqual(redLine([{ where: 'pr-text.txt', text: `host ${a}` }]), ['pr-text.txt, line 1: an internal address']);
  }
  for (const a of OUTSIDE) assert.deepEqual(redLine([{ where: 'm', text: a }]), []);
});
