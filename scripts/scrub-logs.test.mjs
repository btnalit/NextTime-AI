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

const VALUES = [
  'acmecloud/zephyrion-large-4.2-20260101',
  'acmecloud',
  'zephyrion-large-4.2-20260101',
  'https://api.acmecloud.example/v1',
  'k3y9'.repeat(12),
];

test('the family and provider names go in any case, without the version', () => {
  const scrub = scrubber(VALUES);
  for (const text of [
    '我是 Zephyrion，由 AcmeCloud 提供。',
    'ZEPHYRION Large 4.2 wrote this',
    'zephyrion4',
    'model=Zephyrion-Large-4.2-20260101',
    'see https://API.AcmeCloud.example/v1/messages',
    `key ${VALUES[4]}`,
  ])
    assert.doesNotMatch(scrub(text), /zephyrion|acmecloud|k3y9k3y9/i, text);
});

test('ordinary words of an id stay, and so do words that only contain a name', () => {
  const scrub = scrubber(VALUES);
  assert.deepEqual(stems('acmecloud/zephyrion-large-4.2'), ['acmecloud', 'zephyrion']);
  const line = 'STEP large file, api model ok; orderdesk-web-1 zephyrionic';
  assert.equal(scrub(line), line);
});

test("in a model's own words the well-known makers go too, whichever is under test", () => {
  const scrub = scrubber(VALUES);
  const known = ['Claude', 'GPT-5', 'deepseek', '通义', 'Gemini'];
  for (const name of known) {
    const line = `TEXT scenario=journey_logs run=1 report 由${name}生成`;
    // The scrubber works on bytes: this is how the script reads a file.
    const bytes = Buffer.from(line, 'utf8').toString('latin1');
    const out = Buffer.from(scrub(bytes), 'latin1').toString('utf8');
    assert.ok(!out.includes(name), out);
    assert.ok(out.includes('生成'));
  }
  assert.equal(scrub('PASS Gemini'), 'PASS Gemini');
});

test('the command: every file of the directory, other bytes unharmed; no values, no success', () => {
  const root = mkdtempSync(join(tmpdir(), 'scrub-'));
  try {
    mkdirSync(join(root, 'logs/sub'), { recursive: true });
    writeFileSync(join(root, 'list'), `${VALUES.join('\n')}\n`);
    writeFileSync(join(root, 'logs/a.log'), 'TEXT report 我是 Zephyrion，报告如下\n');
    const raw = Buffer.concat([Buffer.from([0xff, 0x00, 0xe9]), Buffer.from('ACMECLOUD')]);
    writeFileSync(join(root, 'logs/sub/b.bin'), raw);
    execFileSync('node', ['scripts/scrub-logs.mjs', join(root, 'list'), join(root, 'logs')]);
    assert.equal(
      readFileSync(join(root, 'logs/a.log'), 'utf8'),
      'TEXT report 我是 <redacted>，报告如下\n',
    );
    assert.deepEqual(
      readFileSync(join(root, 'logs/sub/b.bin')),
      Buffer.concat([Buffer.from([0xff, 0x00, 0xe9]), Buffer.from('<redacted>')]),
    );
    writeFileSync(join(root, 'list'), '\n');
    const empty = spawnSync('node', ['scripts/scrub-logs.mjs', join(root, 'list'), root]);
    assert.notEqual(empty.status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
