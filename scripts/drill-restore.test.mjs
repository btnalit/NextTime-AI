// Tests for scripts/drill-restore.sh's files-archive check (legacy 1070), without Docker or a
// database: each run gets its own checkout directory with a stand-in scripts/restore.sh that
// stages the archive exactly as the real one does (`tar -xpzf` into $NEXTTIME_DATA/restore/<ts>/)
// and prints the real one's lines, and a stub `docker` that answers the drill's own preflight and
// drop calls. The archive itself is real, so the drill's listing, sample and checksums are too.
// The stand-in never removes what it staged, so whatever is gone afterwards the drill removed.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'drill-restore.sh');
const root = mkdtempSync(path.join(tmpdir(), 'drill-restore-'));
after(() => rmSync(root, { recursive: true, force: true }));

const bin = path.join(root, 'bin');
mkdirSync(bin);
writeFileSync(
  path.join(bin, 'docker'),
  `#!/bin/sh
echo "$*" >>"$FAKE_LOG"
case "$*" in
  "compose ps --status running --services") echo postgres ;;
  *) exit 0 ;;
esac
`,
);
chmodSync(path.join(bin, 'docker'), 0o755);

const RESTORE_TS = '20261210T020000Z';
const FAKE_RESTORE = `#!/bin/sh
echo "$*" >>"$FAKE_LOG"
files=""
while [ $# -gt 0 ]; do
  case "$1" in
    --files) files="$2"; shift 2 ;;
    *) shift ;;
  esac
done
echo "restore: target db  = nexttime_restore_${RESTORE_TS}"
if [ -n "$files" ]; then
  stage="$NEXTTIME_DATA/restore/${RESTORE_TS}"
  mkdir -p "$stage"
  echo "restore: extracting '$files' into staging dir $stage (not the live dirs)"
  tar -xpzf "$files" -C "$stage"
  if [ -n "\${FAKE_FAIL_AFTER_EXTRACT:-}" ]; then echo "restore: FAILED — stand-in" >&2; exit 3; fi
  if [ -n "\${FAKE_WAIT_FOR:-}" ]; then
    : >"$FAKE_WAIT_FOR.started"
    while [ ! -e "$FAKE_WAIT_FOR" ]; do sleep 0.05; done
  fi
  if [ -n "\${FAKE_TAMPER:-}" ]; then printf 'x' >>"$stage/$FAKE_TAMPER"; fi
  if [ -n "\${FAKE_CHMOD:-}" ]; then chmod 0644 "$stage/$FAKE_CHMOD"; fi
  if [ -n "\${FAKE_DROP_DIR:-}" ]; then rm -rf "\${stage:?}/$FAKE_DROP_DIR"; fi
  echo "restore: files staged at $stage — review and copy into place manually; nothing live was touched"
fi
echo "restore: 'nexttime_restore_${RESTORE_TS}' now has 5 table(s) in schema public"
`;

const DUMP_TS = '20261210T010000Z';
let seq = 0;

// A checkout with .env, a data directory holding one dump and the files archive backup.sh would
// have written with it (plus any extra archives), and 30 workspace files besides the keyed ones.
function checkout({ archives = [DUMP_TS] } = {}) {
  seq += 1;
  const dir = path.join(root, `run-${seq}`);
  const data = path.join(dir, 'data');
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  writeFileSync(path.join(dir, 'docker-compose.yml'), 'services: {}\n');
  writeFileSync(path.join(dir, '.env'), `NEXTTIME_DATA=${data}\n`);
  writeFileSync(path.join(dir, 'scripts', 'restore.sh'), FAKE_RESTORE);
  mkdirSync(path.join(data, 'backups', 'db'), { recursive: true });
  mkdirSync(path.join(data, 'backups', 'files'), { recursive: true });
  writeFileSync(path.join(data, 'backups', 'db', `nexttime-${DUMP_TS}.dump`), 'a dump');

  const src = path.join(dir, 'src');
  for (let i = 0; i < 30; i += 1) {
    mkdirSync(path.join(src, 'workspaces', `ws-${i % 3}`), { recursive: true });
    writeFileSync(path.join(src, 'workspaces', `ws-${i % 3}`, `note ${i}.md`), `note ${i}\n`);
  }
  mkdirSync(path.join(src, 'llm-proxy'), { recursive: true });
  writeFileSync(path.join(src, 'llm-proxy', 'keys.json'), '{"fake":"not-a-key"}\n');
  chmodSync(path.join(src, 'llm-proxy', 'keys.json'), 0o600);
  mkdirSync(path.join(src, 'gate-host', 'g1'), { recursive: true });
  writeFileSync(path.join(src, 'gate-host', 'g1', 'idempotency-store.json'), '{"entries":{}}\n');
  chmodSync(path.join(src, 'gate-host', 'g1', 'idempotency-store.json'), 0o640);
  mkdirSync(path.join(src, 'config'), { recursive: true });
  writeFileSync(path.join(src, 'config', 'settings.json'), '{}\n');
  for (const ts of archives) {
    const tgz = path.join(data, 'backups', 'files', `files-${ts}.tgz`);
    const made = spawnSync('tar', [
      '-czf',
      tgz,
      '-C',
      src,
      'workspaces',
      'llm-proxy',
      'gate-host',
      'config',
    ]);
    assert.equal(made.status, 0, String(made.stderr));
  }
  return { dir, data };
}

const DROP_THROWAWAY = `-c DROP DATABASE IF EXISTS "nexttime_restore_${RESTORE_TS}";`;

function drill({ dir }, args = [], env = {}) {
  const log = path.join(dir, 'calls.log');
  writeFileSync(log, '');
  const res = spawnSync('sh', [SCRIPT, ...args], {
    cwd: dir,
    env: { PATH: `${bin}:${process.env.PATH}`, FAKE_LOG: log, ...env },
    encoding: 'utf8',
    timeout: 30_000,
  });
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  return { status: res.status, out: `${res.stdout}${res.stderr}`, calls };
}

const staged = ({ data }) => path.join(data, 'restore', RESTORE_TS);
const restoreDir = ({ data }) => path.join(data, 'restore');

test('the archive taken with the dump is staged, its directories and a sample of its files match, and the staging copy is removed', () => {
  const co = checkout();
  const r = drill(co);
  assert.equal(r.status, 0, r.out);
  const tgz = path.join(co.data, 'backups', 'files', `files-${DUMP_TS}.tgz`);
  assert.ok(
    r.calls.includes(
      `--db ${path.join(co.data, 'backups', 'db', `nexttime-${DUMP_TS}.dump`)} --files ${tgz}`,
    ),
    r.calls.join('\n'),
  );
  assert.match(r.out, /PASS resolve-files using the archive taken with the dump: /);
  assert.match(r.out, /PASS files-staged /);
  assert.match(
    r.out,
    /PASS files-dirs every top-level directory came back: config gate-host llm-proxy workspaces/,
  );
  // 33 regular files, default sample 12: every third one, 11 in all.
  assert.match(
    r.out,
    /PASS files-sample 11 of 33 archived files byte-identical with their modes kept/,
  );
  assert.match(r.out, /PASS files-cleanup staged files removed/);
  assert.match(r.out, /DRILL-RESTORE OK/);
  assert.ok(!existsSync(staged(co)), 'staging copy removed');
});

test('--sample spreads the comparison over the whole archive', () => {
  const co = checkout();
  const all = drill(co, ['--sample', '100']);
  assert.match(all.out, /PASS files-sample 33 of 33 /, all.out);
  const few = drill(checkout(), ['--sample', '5']);
  assert.match(few.out, /PASS files-sample 5 of 33 /, few.out);
  assert.equal(drill(checkout(), ['--sample', '0']).status, 1);
  assert.equal(drill(checkout(), ['--sample', 'x']).status, 1);
});

test('a staged file whose bytes differ from the archive fails the drill, and the staging copy is still removed', () => {
  const co = checkout();
  const tgz = path.join(co.data, 'backups', 'files', `files-${DUMP_TS}.tgz`);
  const listing = spawnSync('tar', ['-tvzf', tgz], { encoding: 'utf8' }).stdout.split('\n');
  // The first regular file is always in the sample.
  const first = listing.find((line) => line.startsWith('-')).replace(/^(\S+\s+){5}/, '');
  const r = drill(co, [], { FAKE_TAMPER: first });
  assert.equal(r.status, 1, r.out);
  assert.match(
    r.out,
    new RegExp(
      `FAIL files-sample ${first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} differs from the archive`,
    ),
  );
  assert.doesNotMatch(r.out, /DRILL-RESTORE OK/);
  assert.ok(!existsSync(staged(co)), 'staging copy removed on failure too');
});

test('a key file that came back with a wider mode fails the drill', () => {
  const co = checkout();
  const r = drill(co, ['--sample', '100'], { FAKE_CHMOD: 'llm-proxy/keys.json' });
  assert.equal(r.status, 1, r.out);
  assert.match(
    r.out,
    /FAIL files-sample llm-proxy\/keys.json came back -rw-r--r--, archived -rw-------/,
  );
});

test('a top-level directory missing from the staging copy fails the drill', () => {
  const co = checkout();
  const r = drill(co, [], { FAKE_DROP_DIR: 'gate-host' });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /FAIL files-dirs in the archive but not staged: gate-host/);
});

test("without an archive of the dump's timestamp the newest one is used", () => {
  const co = checkout({ archives: ['20261209T010000Z', '20261209T020000Z'] });
  const r = drill(co);
  assert.equal(r.status, 0, r.out);
  assert.match(
    r.out,
    /PASS resolve-files no archive with the dump's timestamp, using the newest: .*files-20261209T020000Z\.tgz/,
  );
});

test('no archive at all fails before anything is restored', () => {
  const co = checkout({ archives: [] });
  const r = drill(co);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /FAIL resolve-files no files-<ts>.tgz under /);
  assert.ok(!r.calls.some((line) => line.startsWith('--db ')), 'restore.sh never ran');
});

test('--no-files drills the database only', () => {
  const co = checkout();
  const r = drill(co, ['--no-files']);
  assert.equal(r.status, 0, r.out);
  assert.ok(
    r.calls.includes(`--db ${path.join(co.data, 'backups', 'db', `nexttime-${DUMP_TS}.dump`)}`),
    r.calls.join('\n'),
  );
  assert.doesNotMatch(r.out, /files-/);
  assert.ok(!existsSync(restoreDir(co)));
});

test('--keep leaves the staging copy and says it is key material', () => {
  const co = checkout();
  const r = drill(co, ['--keep']);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /staged files left at .* key material, remove it when done/);
  assert.ok(existsSync(path.join(staged(co), 'llm-proxy', 'keys.json')));
  assert.doesNotMatch(r.out, /PASS files-cleanup/);
});

test('a staging path restore.sh did not report in its own shape is never removed', () => {
  const co = checkout();
  // A restore.sh that stages somewhere else: the drill refuses to delete it.
  writeFileSync(
    path.join(co.dir, 'scripts', 'restore.sh'),
    FAKE_RESTORE.replace(
      `stage="$NEXTTIME_DATA/restore/${RESTORE_TS}"`,
      'stage="$NEXTTIME_DATA/elsewhere"',
    ),
  );
  const r = drill(co);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /not removing unexpected staging path .*\/elsewhere/);
  assert.ok(existsSync(path.join(co.data, 'elsewhere')));
  assert.deepEqual(readdirSync(path.join(co.data, 'elsewhere')).sort(), [
    'config',
    'gate-host',
    'llm-proxy',
    'workspaces',
  ]);
});

// Credentials review on #1750: the drill used to learn the staging directory only from the line
// restore.sh prints after a successful extraction, so a restore.sh that failed (or was cut off)
// mid-extraction left a half-staged copy, keys.json included, behind.
test('a restore.sh that fails after it began staging: the staging copy is removed and the throwaway database dropped', () => {
  const co = checkout();
  const r = drill(co, [], { FAKE_FAIL_AFTER_EXTRACT: '1' });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /FAIL restore scripts\/restore.sh exited 3/);
  assert.ok(!existsSync(staged(co)), 'staging copy removed');
  assert.deepEqual(readdirSync(restoreDir(co)), []);
  assert.ok(
    r.calls.some((line) => line.endsWith(DROP_THROWAWAY)),
    r.calls.join('\n'),
  );
});

test('with --keep a failed run still leaves the staging copy, and says it is key material', () => {
  const co = checkout();
  const r = drill(co, ['--keep'], { FAKE_FAIL_AFTER_EXTRACT: '1' });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /staged files left at .* key material, remove it when done/);
  assert.ok(existsSync(path.join(staged(co), 'llm-proxy', 'keys.json')));
  assert.ok(!r.calls.some((line) => line.endsWith(DROP_THROWAWAY)), r.calls.join('\n'));
});

// Runs the drill with the stand-in restore.sh held mid-run, after it has staged the archive.
async function drillCaughtRestoring() {
  const co = checkout();
  const log = path.join(co.dir, 'calls.log');
  writeFileSync(log, '');
  const release = path.join(co.dir, 'release');
  const child = spawn('sh', [SCRIPT], {
    cwd: co.dir,
    env: { PATH: `${bin}:${process.env.PATH}`, FAKE_LOG: log, FAKE_WAIT_FOR: release },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const run = { child, co, out: '' };
  child.stdout.on('data', (chunk) => {
    run.out += chunk;
  });
  child.stderr.on('data', (chunk) => {
    run.out += chunk;
  });
  run.exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  run.release = () => writeFileSync(release, '');
  run.calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean);
  run.dropTerminal = () => {
    child.stdout.destroy();
    child.stderr.destroy();
  };
  for (let i = 0; i < 200 && !existsSync(`${release}.started`); i += 1)
    await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(existsSync(`${release}.started`), run.out);
  return run;
}

function assertDrillCleanedUp(run) {
  assert.ok(!existsSync(staged(run.co)), 'staging copy removed');
  const calls = run.calls();
  assert.ok(
    calls.some((line) => line.endsWith(DROP_THROWAWAY)),
    calls.join('\n'),
  );
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGPIPE']) {
  test(`${signal} while restore.sh runs: the drill exits once it returns, after dropping the throwaway database and removing the staging copy`, async () => {
    const run = await drillCaughtRestoring();
    // Only the drill gets the signal, as `kill <pid>` would do; the stand-in restore.sh finishes.
    run.child.kill(signal);
    run.release();
    assert.equal(await run.exited, 130, run.out);
    assert.match(run.out, /drill-restore: interrupted/);
    assert.doesNotMatch(run.out, /PASS restore |DRILL-RESTORE OK/);
    assertDrillCleanedUp(run);
  });
}

// Credentials review on #1750 (restore-signal-handler-dead-terminal): with the terminal gone the
// handler's first write failed and dash ended the drill there, before it dropped or removed
// anything.
test('the terminal hangs up while restore.sh runs: the drill still drops the throwaway database and removes the staging copy', async () => {
  const run = await drillCaughtRestoring();
  run.dropTerminal();
  run.child.kill('SIGHUP');
  run.release();
  assert.equal(await run.exited, 130);
  assertDrillCleanedUp(run);
});

test("the drill's output pipe closes while restore.sh runs: its next write ends it, cleaned up", async () => {
  // A dropped `ssh <host> '…'` without a tty: no signal, the next PASS line gets SIGPIPE.
  const run = await drillCaughtRestoring();
  run.dropTerminal();
  run.release();
  assert.equal(await run.exited, 130);
  assertDrillCleanedUp(run);
});

test('a run that completes drops the throwaway database once, by name', () => {
  const co = checkout();
  const r = drill(co);
  assert.equal(r.status, 0, r.out);
  const drops = r.calls.filter((line) => /DROP DATABASE/.test(line));
  assert.deepEqual(drops.length, 1, r.calls.join('\n'));
  assert.ok(drops[0].endsWith(`-c DROP DATABASE "nexttime_restore_${RESTORE_TS}";`), drops[0]);
});
