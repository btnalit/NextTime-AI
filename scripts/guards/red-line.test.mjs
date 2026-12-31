// Unit tests for scripts/guards/red-line.mjs. Fixtures only, and no address written out: the `guards`
// job greps this file too. The guard itself runs in that job on what a pull request adds.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { INTERNAL_IP, addedLines, loadWords, messages, parseWords, redLine } from './red-line.mjs';

const ip = (...parts) => parts.join('.');
const INSIDE = [ip(10, 1, 2, 3), ip(172, 16, 0, 9), ip(172, 31, 255, 1), ip(192, 168, 0, 1)];
const OUTSIDE = [ip(8, 8, 8, 8), ip(172, 32, 0, 1), ip(192, 169, 1, 1), 'pnpm 10.33.0', 'v0.79.0'];
const { words } = parseWords('# the host\nbox-[a-z]+\\d\n\n\\.77\\.7\\b\n/srv/apps/next');

test('INTERNAL_IP is the pattern the guards job greps the tree for', () => {
  const ci = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  assert.ok(ci.includes(`'${INTERNAL_IP}'`), 'change the pattern in ci.yml and here together');
  for (const a of INSIDE) assert.match(a, new RegExp(INTERNAL_IP));
  for (const a of OUTSIDE) assert.doesNotMatch(a, new RegExp(INTERNAL_IP));
});

test('parseWords: one expression a line, comments and blank lines skipped, a broken line counted', () => {
  assert.deepEqual(words.map((w) => w.entry), [2, 4, 5]);
  assert.deepEqual(parseWords('ok\n([unclosed\n# x'), { words: [{ entry: 1, re: /ok/i }], broken: 1 });
  assert.deepEqual(parseWords(undefined), { words: [], broken: 0 });
});

test('loadWords: the secret first, then the first file that exists, else no sample', () => {
  assert.equal(loadWords({ REDLINE_WORDS: 'a\nb' }, []).words.length, 2);
  assert.equal(loadWords({ REDLINE_WORDS: ' \n' }, ['/nonexistent/words']).from, null);
  const here = new URL('./red-line.mjs', import.meta.url).pathname;
  assert.equal(loadWords({}, ['/nonexistent/words', here]).from, here);
});

test('addedLines: only what a change adds, by file', () => {
  const patch = [
    'diff --git a/docs/a.md b/docs/a.md',
    'index 1..2 100644',
    '--- a/docs/a.md',
    '+++ b/docs/a.md',
    '@@ -3,0 +4,2 @@ heading',
    '+one',
    '+two',
    '@@ -9 +11 @@',
    '-old box-alpha1',
    '+new',
    'diff --git a/gone.txt b/gone.txt',
    '--- a/gone.txt',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-box-alpha1',
  ].join('\n');
  assert.deepEqual(addedLines(patch), [{ where: 'docs/a.md', text: 'one\ntwo\nnew', kind: 'tree' }]);
  // A removed line that held a word is not a finding: taking it out is the fix.
  assert.deepEqual(redLine(addedLines(patch), words), []);
});

test('messages: each commit of the log with its own text', () => {
  const sha = (c) => c.repeat(40);
  const log = `commit ${sha('a')}\nfix: one\n\nbody\n\ncommit ${sha('b')}\ndocs: two\n`;
  assert.deepEqual(messages(log), [
    { where: 'the message of commit aaaaaaaa', text: 'fix: one\n\nbody', kind: 'message' },
    { where: 'the message of commit bbbbbbbb', text: 'docs: two', kind: 'message' },
  ]);
  // A line of a message that only looks like a commit header does not start a new one.
  assert.equal(messages(`commit ${sha('a')}\nrevert\ncommit abc\n`).length, 1);
});

test('redLine: an address in a message or in published text is found, and not printed', () => {
  for (const a of INSIDE) {
    const found = redLine([{ where: 'the message of commit aaaaaaaa', text: `fix\n\nseen on ${a}`, kind: 'message' }]);
    assert.deepEqual(found, ['the message of commit aaaaaaaa, line 3: an internal address']);
    assert.equal(redLine([{ where: 'pr-text.txt', text: `host ${a}`, kind: 'text' }]).length, 1);
    // The tree is the grep step's: it knows the file it leaves out.
    assert.deepEqual(redLine([{ where: 'docs/a.md', text: a, kind: 'tree' }]), []);
  }
  for (const a of OUTSIDE) assert.deepEqual(redLine([{ where: 'm', text: a, kind: 'message' }]), []);
});

test('redLine: a word of the private list is found everywhere, by entry number and never by its text', () => {
  const texts = [
    { where: 'docs/runbooks/x.md', text: 'ok\nssh BOX-alpha1 uptime', kind: 'tree' },
    { where: 'the message of commit aaaaaaaa', text: 'deploy under /srv/apps/next', kind: 'message' },
    { where: 'pr-text.txt', text: `title\nit answers on x.77.7`, kind: 'text' },
  ];
  const found = redLine(texts, words);
  assert.deepEqual(found, [
    'docs/runbooks/x.md: added line 2 of this change: entry 2 of the private word list',
    'the message of commit aaaaaaaa, line 1: entry 5 of the private word list',
    'pr-text.txt, line 2: entry 4 of the private word list',
  ]);
  for (const line of found) assert.doesNotMatch(line, /box|srv|77/i);
  assert.deepEqual(redLine(texts, []), []);
});
