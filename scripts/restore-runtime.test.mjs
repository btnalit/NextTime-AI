// Tests for scripts/restore.sh's live path stopping the containers worker-supervisor started
// (legacy 1070), without Docker: a stub `docker` on PATH answers every call restore.sh makes and
// records each one, so a test reads the order of what a real run would have done. Like the real
// CLI, the stub exits 0 with no output when a list is empty.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'restore.sh');
const dir = mkdtempSync(path.join(tmpdir(), 'restore-runtime-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const bin = path.join(dir, 'bin');
mkdirSync(bin);
// Two tables in the dump's TOC, two tables after the restore: restore.sh's own check passes.
writeFileSync(
  path.join(bin, 'docker'),
  `#!/bin/sh
echo "$*" >>"$FAKE_LOG"
case "$*" in
  "compose config") exit 0 ;;
  "compose ps -q postgres") if [ -n "$FAKE_PG" ]; then echo "$FAKE_PG"; fi ;;
  "inspect "*) echo "$FAKE_PROJECT" ;;
  "network ls -q "*) if [ -n "$FAKE_NETS" ]; then printf '%s\\n' $FAKE_NETS; fi ;;
  "ps -q "*) if [ -n "$FAKE_RUNTIME" ]; then printf '%s\\n' $FAKE_RUNTIME; fi ;;
  "stop "*) exit "\${FAKE_STOP_RC:-0}" ;;
  "compose stop "* | "compose start "*) exit 0 ;;
  "run --rm "* | "compose exec -T postgres pg_restore -l "*)
    echo "1; 1 1 TABLE public a nexttime"
    echo "2; 1 1 TABLE public b nexttime" ;;
  "compose exec -T postgres psql -U nexttime -d postgres "*)
    case "$*" in *pg_stat_activity*) echo 0 ;; esac ;;
  "compose exec -T postgres psql -U nexttime -d "*) echo 2 ;;
  "compose exec -T postgres sh -c "*) cat >/dev/null ;;
  *) exit 0 ;;
esac
`,
);
chmodSync(path.join(bin, 'docker'), 0o755);
const dump = path.join(dir, 'nexttime-20261210T000000Z.dump');
writeFileSync(dump, 'not really a dump; the stub answers for pg_restore');

function restore(args, env = {}) {
  const log = path.join(dir, `log-${Math.random().toString(36).slice(2)}`);
  writeFileSync(log, '');
  const res = spawnSync('sh', [SCRIPT, '--db', dump, ...args], {
    cwd: dir,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      FAKE_LOG: log,
      FAKE_PG: 'pg0',
      FAKE_PROJECT: 'nexttime-ai',
      FAKE_NETS: 'net1',
      FAKE_RUNTIME: 'c1 c2',
      ...env,
    },
    encoding: 'utf8',
  });
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  return { status: res.status, out: `${res.stdout}${res.stderr}`, calls };
}

const LIVE = ['--target-db', 'nexttime', '--i-know'];
const at = (calls, pattern) => calls.findIndex((line) => pattern.test(line));

test('a live restore stops the runtime containers after the services and before the database is set aside', () => {
  const r = restore(LIVE);
  assert.equal(r.status, 0, r.out);
  const servicesStopped = at(r.calls, /^compose stop kernel agent-host worker-supervisor backup$/);
  const runtimeStopped = at(r.calls, /^stop c1 c2$/);
  const setAside = at(r.calls, /ALTER DATABASE nexttime RENAME/);
  const restarted = at(r.calls, /^compose start kernel agent-host worker-supervisor backup$/);
  assert.ok(servicesStopped >= 0 && runtimeStopped > servicesStopped, r.calls.join('\n'));
  assert.ok(setAside > runtimeStopped, r.calls.join('\n'));
  assert.ok(restarted > setAside, r.calls.join('\n'));
  // Found only on this project's workers network, by worker-supervisor's own label.
  assert.ok(
    r.calls.includes(
      'network ls -q --filter label=com.docker.compose.project=nexttime-ai --filter label=com.docker.compose.network=workers',
    ),
    r.calls.join('\n'),
  );
  assert.ok(r.calls.includes('ps -q --filter network=net1 --filter label=nexttime.role'));
  assert.ok(
    !r.calls.some((line) => /^(rm|container rm|start) /.test(line)),
    'stopped, never removed or restarted',
  );
  assert.match(r.out, /stopping the 2 entry\/admin\/Worker container\(s\)/);
  assert.match(r.out, /runtime: +2 entry\/admin\/Worker container\(s\) stopped and left stopped/);
});

test('nothing running on the workers network: nothing to stop, the restore goes on', () => {
  const r = restore(LIVE, { FAKE_RUNTIME: '' });
  assert.equal(r.status, 0, r.out);
  assert.ok(!r.calls.some((line) => line.startsWith('stop ')), r.calls.join('\n'));
  assert.match(r.out, /no entry, admin or Worker container is running/);
});

test('no workers network at all: no such container can run, the restore goes on', () => {
  const r = restore(LIVE, { FAKE_NETS: '' });
  assert.equal(r.status, 0, r.out);
  assert.ok(!r.calls.some((line) => line.startsWith('ps -q ') || line.startsWith('stop ')));
});

for (const [why, env] of [
  ['two networks of the project are labelled workers', { FAKE_NETS: 'net1 net2' }],
  ['the postgres container carries no compose project', { FAKE_PROJECT: '' }],
  ['the postgres service has no container', { FAKE_PG: '' }],
]) {
  test(`refuses before stopping anything when ${why}`, () => {
    const r = restore(LIVE, env);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /nothing was stopped or changed/);
    assert.ok(
      !r.calls.some((line) => /^(compose stop|stop) /.test(line) || /ALTER DATABASE/.test(line)),
      r.calls.join('\n'),
    );
  });
}

test('a failed stop leaves the database untouched and brings the services back', () => {
  const r = restore(LIVE, { FAKE_STOP_RC: '1' });
  assert.equal(r.status, 1, r.out);
  assert.ok(
    !r.calls.some((line) => /ALTER DATABASE|CREATE DATABASE/.test(line)),
    r.calls.join('\n'),
  );
  assert.ok(r.calls.includes('compose start kernel agent-host worker-supervisor backup'));
});

test('a throwaway-target restore never looks for or stops runtime containers', () => {
  const r = restore([]);
  assert.equal(r.status, 0, r.out);
  assert.ok(
    !r.calls.some((line) => /^(network ls|ps -q|stop|compose stop) /.test(line)),
    r.calls.join('\n'),
  );
});

test('a live dry run counts the running runtime containers and stops nothing', () => {
  const r = restore([...LIVE, '--dry-run']);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /and the 2 entry\/admin\/Worker container\(s\) now running/);
  assert.ok(!r.calls.some((line) => /^(compose stop|stop) /.test(line)), r.calls.join('\n'));
});
