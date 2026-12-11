// Tests for scripts/restore.sh's live path stopping the containers worker-supervisor started
// (legacy 1070), without Docker: a stub `docker` on PATH answers every call restore.sh makes and
// records each one, so a test reads the order of what a real run would have done. Like the real
// CLI, the stub exits 0 with no output when a list is empty.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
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
    timeout: 30_000,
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

// Credentials review on #1750: the staging directory holds key material from the moment tar starts
// writing into it. A restore.sh run that does not finish staging removes it again, and leaves the
// database it has already restored and verified alone.
let dataSeq = 0;
function dataDir() {
  dataSeq += 1;
  const data = path.join(dir, `data-${dataSeq}`);
  mkdirSync(data);
  return data;
}

// A real archive with a key file and an incompressible blob, cut short: gzip/tar fail part way,
// after keys.json is already on disk.
const archiveSrc = path.join(dir, 'archive-src');
mkdirSync(path.join(archiveSrc, 'llm-proxy'), { recursive: true });
writeFileSync(path.join(archiveSrc, 'llm-proxy', 'keys.json'), '{"fake":"not-a-key"}\n');
mkdirSync(path.join(archiveSrc, 'workspaces'));
writeFileSync(path.join(archiveSrc, 'workspaces', 'blob.bin'), randomBytes(512 * 1024));
const truncatedTgz = path.join(dir, 'files-truncated.tgz');
assert.equal(
  spawnSync('tar', ['-czf', truncatedTgz, '-C', archiveSrc, 'llm-proxy', 'workspaces']).status,
  0,
);
truncateSync(truncatedTgz, 300 * 1024);

for (const [kind, args] of [
  ['throwaway', []],
  ['live', LIVE],
]) {
  test(`a ${kind} restore whose files archive fails to extract removes what it staged and keeps the restored database`, () => {
    const data = dataDir();
    const r = restore([...args, '--files', truncatedTgz], { NEXTTIME_DATA: data });
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /removed the partly staged files at /);
    assert.match(r.out, /FAILED — could not extract .*no files were restored/);
    assert.match(r.out, /the database part had completed: '.*' is restored and verified/);
    assert.doesNotMatch(r.out, /files staged at /);
    assert.deepEqual(readdirSync(path.join(data, 'restore')), []);
    // Not rolled back: nothing dropped, the kept database not renamed back over the restored one.
    assert.ok(
      !r.calls.some((line) => /DROP DATABASE|RENAME TO nexttime;/.test(line)),
      r.calls.join('\n'),
    );
    if (kind === 'live') {
      assert.match(r.out, /previous database is kept as 'nexttime_pre_restore_/);
      assert.ok(r.calls.includes('compose start kernel agent-host worker-supervisor backup'));
    }
  });
}

// Stand-ins for the next tests only: `date` pins restore.sh's timestamp, `tar` stages a key file
// and then, given FAKE_WAIT_FOR, waits until the test lets it finish.
const bin2 = path.join(dir, 'bin2');
mkdirSync(bin2);
writeFileSync(path.join(bin2, 'date'), '#!/bin/sh\necho "$FAKE_TS"\n');
writeFileSync(
  path.join(bin2, 'tar'),
  `#!/bin/sh
echo "tar $*" >>"$FAKE_LOG"
dir=""
while [ $# -gt 0 ]; do
  case "$1" in
    -C) dir="$2"; shift 2 ;;
    *) shift ;;
  esac
done
mkdir -p "$dir/llm-proxy" && echo '{"fake":"not-a-key"}' >"$dir/llm-proxy/keys.json"
if [ -n "\${FAKE_WAIT_FOR:-}" ]; then
  : >"$FAKE_WAIT_FOR.started"
  while [ ! -e "$FAKE_WAIT_FOR" ]; do sleep 0.05; done
fi
`,
);
chmodSync(path.join(bin2, 'date'), 0o755);
chmodSync(path.join(bin2, 'tar'), 0o755);
const PINNED_TS = '20261211T040000Z';

test('a staging directory that is already there is neither extracted into nor removed', () => {
  const data = dataDir();
  const theirs = path.join(data, 'restore', PINNED_TS);
  mkdirSync(theirs, { recursive: true });
  writeFileSync(path.join(theirs, 'not-this-run'), 'x');
  const r = restore(['--files', truncatedTgz], {
    NEXTTIME_DATA: data,
    FAKE_TS: PINNED_TS,
    PATH: `${bin2}:${bin}:${process.env.PATH}`,
  });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /could not create the staging dir .*already there\?/);
  assert.deepEqual(readdirSync(theirs), ['not-this-run']);
  assert.ok(!r.calls.some((line) => line.startsWith('tar ')), r.calls.join('\n'));
});

// Runs restore.sh --files with the waiting `tar` stand-in; resolves once tar has staged keys.json.
async function restoreCaughtExtracting(args) {
  const data = dataDir();
  const log = path.join(dir, `log-${Math.random().toString(36).slice(2)}`);
  writeFileSync(log, '');
  const release = path.join(data, 'release');
  const child = spawn('sh', [SCRIPT, '--db', dump, ...args, '--files', truncatedTgz], {
    cwd: dir,
    env: {
      PATH: `${bin2}:${bin}:${process.env.PATH}`,
      FAKE_LOG: log,
      FAKE_PG: 'pg0',
      FAKE_PROJECT: 'nexttime-ai',
      FAKE_NETS: 'net1',
      FAKE_RUNTIME: '',
      FAKE_TS: PINNED_TS,
      FAKE_WAIT_FOR: release,
      NEXTTIME_DATA: data,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const run = { child, data, out: '', staged: path.join(data, 'restore', PINNED_TS) };
  child.stdout.on('data', (chunk) => {
    run.out += chunk;
  });
  child.stderr.on('data', (chunk) => {
    run.out += chunk;
  });
  run.exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  run.release = () => writeFileSync(release, '');
  run.calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean);
  // The operator's terminal goes away: whatever restore.sh writes next fails.
  run.dropTerminal = () => {
    child.stdout.destroy();
    child.stderr.destroy();
  };
  for (let i = 0; i < 200 && !existsSync(`${release}.started`); i += 1)
    await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(existsSync(`${release}.started`), run.out);
  assert.ok(existsSync(path.join(run.staged, 'llm-proxy', 'keys.json')));
  return run;
}

function assertCleanedUpWithoutRollback(run, kind) {
  assert.ok(!existsSync(run.staged), run.out);
  const calls = run.calls();
  assert.ok(
    !calls.some((line) => /DROP DATABASE|RENAME TO nexttime;/.test(line)),
    calls.join('\n'),
  );
  if (kind === 'live')
    assert.ok(
      calls.includes('compose start kernel agent-host worker-supervisor backup'),
      calls.join('\n'),
    );
}

for (const [kind, args] of [
  ['throwaway', []],
  ['live', LIVE],
]) {
  test(`a ${kind} restore interrupted while extracting removes what it staged and does not roll the restored database back`, async () => {
    const run = await restoreCaughtExtracting(args);
    run.child.kill('SIGTERM');
    run.release();
    assert.equal(await run.exited, 130, run.out);
    assert.match(run.out, /restore: interrupted/);
    assert.match(run.out, /removed the partly staged files at /);
    assert.match(run.out, /the database part had completed/);
    assertCleanedUpWithoutRollback(run, kind);
  });

  // Credentials review on #1750 (restore-signal-handler-dead-terminal): with the terminal gone the
  // handlers' first `echo` failed, and under `set -eu` that ended the run before any cleanup: the
  // staged copy stayed and, on a live restore, the stopped services were never started again.
  test(`a ${kind} restore whose terminal hangs up while extracting still cleans up`, async () => {
    const run = await restoreCaughtExtracting(args);
    run.dropTerminal();
    run.child.kill('SIGHUP');
    run.release();
    assert.equal(await run.exited, 130);
    assertCleanedUpWithoutRollback(run, kind);
  });

  test(`a ${kind} restore whose output pipe closes while extracting still cleans up`, async () => {
    // A dropped `ssh <host> '…'` without a tty: no signal, the next write gets SIGPIPE.
    const run = await restoreCaughtExtracting(args);
    run.dropTerminal();
    run.release();
    assert.equal(await run.exited, 130);
    assertCleanedUpWithoutRollback(run, kind);
  });
}
