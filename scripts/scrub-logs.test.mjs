// node --test scripts/scrub-logs.test.mjs — what a real-model rehearsal uploads must not name the
// model under test or who provides it, however the model itself spells that. The names here are
// made up.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { scrubber, stems } from './scrub-logs.mjs';

// Longer than a key usually is, on purpose: length does not say which of the two a value is.
const NAMES = [
  'acmecloud/zephyrion-large-4.2-20260101',
  'acmecloud',
  'zephyrion-large-4.2-20260101',
  'https://api.acmecloud.example/v1',
];
const KEYS = ['k3y9'.repeat(12)];

test('the family and provider names go in any case, without the version', () => {
  const scrub = scrubber(NAMES, KEYS);
  for (const text of [
    '我是 Zephyrion，由 AcmeCloud 提供。',
    'ZEPHYRION Large 4.2 wrote this',
    'zephyrion4',
    'ZephyrionV4, ZephyrionAI and MyZephyrionLarge',
    'model=Zephyrion-Large-4.2-20260101',
    'see https://API.AcmeCloud.example/v1/messages',
    `key ${KEYS[0]}`,
  ])
    assert.doesNotMatch(scrub(text), /zephyrion|acmecloud|k3y9k3y9/i, text);
});

test('a value that is the start of a longer name leaves nothing of that name', () => {
  const scrub = scrubber(['zeph', 'zephyrion-large-v4'], KEYS);
  assert.equal(scrub('ZephyrionV4 at zeph'), '<redacted>V4 at <redacted>');
});

test('ordinary words of an id stay, and so do words that only contain a short name', () => {
  const scrub = scrubber(NAMES, KEYS);
  assert.deepEqual(stems('acmecloud/zephyrion-large-4.2'), ['acmecloud', 'zephyrion']);
  const line = 'STEP large file, api model ok; orderdesk-web-1';
  assert.equal(scrub(line), line);
  assert.equal(
    scrubber(['zed-4'])('organized by Zed and zed4'),
    'organized by <redacted> and <redacted>4',
  );
});

test("in a model's own words the well-known makers go too, whichever is under test", () => {
  const scrub = scrubber(NAMES, KEYS);
  const known = [
    'Claude',
    'GPT-5',
    'deepseek',
    '通义',
    'Gemini',
    'DeepSeekV3',
    'QwenLM',
    'ChatGLM4',
  ];
  for (const name of known) {
    const line = `TEXT scenario=journey_logs run=1 report 由${name}生成`;
    // The scrubber works on bytes: this is how the script reads a file.
    const bytes = Buffer.from(line, 'utf8').toString('latin1');
    const out = Buffer.from(scrub(bytes), 'latin1').toString('utf8');
    assert.ok(!out.includes(name), out);
    assert.ok(out.includes('生成'));
  }
  assert.equal(scrub('PASS Gemini'), 'PASS Gemini');
  // What a journey's check was given (journey_archive): the report and the review, as JSON.
  assert.equal(scrub('G {"report":"by Gemini"}'), 'G {"report":"by <redacted>"}');
  assert.equal(scrub('V [{"text":"by Gemini"}]'), 'V [{"text":"by <redacted>"}]');
  assert.doesNotMatch(scrub('TEXT report a\rby Gemini\rand Qwen\nPASS'), /gemini|qwen/i);
});

test('the command: every file of the directory, other bytes unharmed; no values, no success', () => {
  const root = mkdtempSync(join(tmpdir(), 'scrub-'));
  try {
    mkdirSync(join(root, 'logs/sub'), { recursive: true });
    writeFileSync(join(root, 'names'), `${NAMES.join('\n')}\n`);
    writeFileSync(join(root, 'keys'), `${KEYS.join('\n')}\n`);
    const lists = [join(root, 'names'), join(root, 'keys')];
    writeFileSync(join(root, 'logs/a.log'), 'TEXT report 我是 Zephyrion，报告如下\n');
    const raw = Buffer.concat([Buffer.from([0xff, 0x00, 0xe9]), Buffer.from('ACMECLOUD')]);
    writeFileSync(join(root, 'logs/sub/b.bin'), raw);
    execFileSync('node', ['scripts/scrub-logs.mjs', ...lists, join(root, 'logs')]);
    assert.equal(
      readFileSync(join(root, 'logs/a.log'), 'utf8'),
      'TEXT report 我是 <redacted>，报告如下\n',
    );
    assert.deepEqual(
      readFileSync(join(root, 'logs/sub/b.bin')),
      Buffer.concat([Buffer.from([0xff, 0x00, 0xe9]), Buffer.from('<redacted>')]),
    );
    for (const list of lists) {
      const before = readFileSync(list);
      writeFileSync(list, '\n');
      const empty = spawnSync('node', ['scripts/scrub-logs.mjs', ...lists, join(root, 'logs')]);
      assert.notEqual(empty.status, 0);
      writeFileSync(list, before);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
