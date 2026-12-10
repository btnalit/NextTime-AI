// Tests for scripts/restore-gate-check.sh (legacy 1070): it reads the gates' live idempotency
// stores — written here exactly as packages/gatekeeper-base/src/idempotency-store.ts writes them
// (JSON.stringify(shape, null, 2)) — and asks the restored database one read-only question. A stub
// `docker` on PATH records the SQL it is sent and answers with fixed rows.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'restore-gate-check.sh');
const dir = mkdtempSync(path.join(tmpdir(), 'restore-gate-check-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const bin = path.join(dir, 'bin');
mkdirSync(bin);
writeFileSync(
  path.join(bin, 'docker'),
  `#!/bin/sh
echo "$*" >>"$FAKE_LOG"
cat >"$FAKE_SQL"
if [ -n "$FAKE_ANSWER" ]; then cat "$FAKE_ANSWER"; fi
exit "\${FAKE_RC:-0}"
`,
);
chmodSync(path.join(bin, 'docker'), 0o755);

const DONE = '11111111-1111-4111-8111-111111111111';
const FAILED = '22222222-2222-4222-8222-222222222222';
const PENDING = '33333333-3333-4333-8333-333333333333';
const NOT_RECEIVED = '44444444-4444-4444-8444-444444444444';
const HOSTED = '55555555-5555-4555-8555-555555555555';
const storedAt = '2026-12-10T03:00:00.000Z';
const descriptor = { operation: 'container.restart', paramsHash: 'h' };

function writeStore(data, gateDir, entries) {
  mkdirSync(path.join(data, gateDir), { recursive: true });
  const shape = { entries: {} };
  for (const [key, entry] of entries) shape.entries[key] = { storedAt, entry };
  writeFileSync(path.join(data, gateDir, 'idempotency-store.json'), JSON.stringify(shape, null, 2));
}

function dataDir(name) {
  const data = path.join(dir, name);
  mkdirSync(data, { recursive: true });
  return data;
}

function check(data, env = {}) {
  const log = path.join(dir, `log-${Math.random().toString(36).slice(2)}`);
  const sql = path.join(dir, `sql-${Math.random().toString(36).slice(2)}`);
  writeFileSync(log, '');
  writeFileSync(sql, '');
  const res = spawnSync('sh', [SCRIPT], {
    cwd: dir,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      NEXTTIME_DATA: data,
      FAKE_LOG: log,
      FAKE_SQL: sql,
      ...env,
    },
    encoding: 'utf8',
  });
  return {
    status: res.status,
    out: `${res.stdout}${res.stderr}`,
    calls: readFileSync(log, 'utf8').trim(),
    sql: readFileSync(sql, 'utf8'),
  };
}

const data = dataDir('data');
writeStore(data, 'gatekeepers/docker', [
  // A stored answer that itself carries a "status" key must not be read as the entry's own.
  [DONE, { status: 'done', ...descriptor, data: { status: 'running' }, observedFacts: [] }],
  [FAILED, { status: 'failed', ...descriptor, message: 'm', outcomeUnknown: false }],
  [PENDING, { status: 'pending', ...descriptor }],
  [NOT_RECEIVED, { status: 'not_received', ...descriptor }],
]);
writeStore(data, 'gate-host/9f0e1d2c', [
  [HOSTED, { status: 'done', ...descriptor, data: null, observedFacts: [] }],
]);

test('asks the restored database, read-only, about every apply a gate ran — and only those', () => {
  const answer = path.join(dir, 'answer');
  writeFileSync(
    answer,
    `contradicted gatekeepers/docker ${FAILED} gate=failed platform=expired\nunknown gatekeepers/docker ${DONE} gate=done platform=none\nunfinished gate-host/9f0e1d2c ${HOSTED} gate=done platform=executing\n`,
  );
  const r = check(data, { FAKE_ANSWER: answer });
  assert.equal(r.status, 0, r.out);
  assert.match(
    r.calls,
    /^compose exec -T postgres psql -U nexttime -d nexttime -v ON_ERROR_STOP=1 /,
  );
  assert.match(r.sql, /^set default_transaction_read_only = on;$/m);
  for (const [gate, key, status] of [
    ['gatekeepers/docker', DONE, 'done'],
    ['gatekeepers/docker', FAILED, 'failed'],
    ['gatekeepers/docker', PENDING, 'pending'],
    ['gate-host/9f0e1d2c', HOSTED, 'done'],
  ]) {
    assert.ok(r.sql.includes(`('${gate}', '${key}'::uuid, '${status}')`), r.sql);
  }
  assert.ok(
    !r.sql.includes(NOT_RECEIVED),
    'a key the gate closed without running is not asked about',
  );
  assert.ok(!r.sql.includes("'running'"), 'the stored answer is not read as a status');
  assert.match(
    r.out,
    new RegExp(`^CHECK unknown gatekeepers/docker ${DONE} gate=done platform=none$`, 'm'),
  );
  assert.match(
    r.out,
    new RegExp(
      `^CHECK contradicted gatekeepers/docker ${FAILED} gate=failed platform=expired$`,
      'm',
    ),
  );
  // Only the end states that went through a gate settle a row; the four that never reach one do not.
  assert.match(r.sql, /or ar\.status not in \('executed', 'failed', 'verified', 'compensated'\)/);
  assert.match(
    r.sql,
    /when ar\.status in \('rejected', 'expired', 'denied', 'withdrawn'\) then 'contradicted'/,
  );
  assert.match(
    r.out,
    /^SUMMARY unknown=1 unfinished=1 contradicted=1 \(of 4 apply records the gates hold\)$/m,
  );
});

test('--db names the database asked', () => {
  const r = check(data, { FAKE_ANSWER: '' });
  assert.equal(r.status, 0, r.out);
  const r2 = spawnSync('sh', [SCRIPT, '--db', 'nexttime_restore_20261210T000000Z'], {
    cwd: dir,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      NEXTTIME_DATA: data,
      FAKE_LOG: path.join(dir, 'log-db'),
      FAKE_SQL: path.join(dir, 'sql-db'),
    },
    encoding: 'utf8',
  });
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(
    readFileSync(path.join(dir, 'log-db'), 'utf8'),
    / -d nexttime_restore_20261210T000000Z /,
  );
  assert.match(r.out, /^SUMMARY unknown=0 unfinished=0 contradicted=0 /m);
});

test('refuses a database name that is not a plain identifier', () => {
  const res = spawnSync('sh', [SCRIPT, '--db', 'nexttime; drop table x'], {
    cwd: dir,
    env: { PATH: `${bin}:${process.env.PATH}`, NEXTTIME_DATA: data },
    encoding: 'utf8',
  });
  assert.equal(res.status, 1);
});

test('a key that is not an ActionRequest id never reaches SQL', () => {
  const odd = dataDir('odd');
  writeStore(odd, 'gatekeepers/docker', [
    ["x'); drop table action_requests; --", { status: 'done', ...descriptor }],
  ]);
  const r = check(odd);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /unexpected key in gatekeepers\/docker/);
  assert.equal(r.calls, '');
  const short = dataDir('short');
  writeStore(short, 'gatekeepers/docker', [['abc-123', { status: 'done', ...descriptor }]]);
  const r2 = check(short);
  assert.equal(r2.status, 1, r2.out);
  assert.match(r2.out, /unexpected key in gatekeepers\/docker: abc-123/);
  assert.equal(r2.calls, '');
});

test('no gate store at all: nothing to compare, and the database is not asked', () => {
  const r = check(dataDir('empty'));
  assert.equal(r.status, 0, r.out);
  assert.equal(r.calls, '');
  assert.match(
    r.out,
    /^SUMMARY unknown=0 unfinished=0 contradicted=0 \(no gate has an idempotency store/m,
  );
});

test('a failed query is a failed check, not an empty one', () => {
  const r = check(data, { FAKE_RC: '2' });
  assert.equal(r.status, 1, r.out);
  assert.doesNotMatch(r.out, /^SUMMARY/m);
});
