// Tests for scripts/lib/restart-target.sh (legacy 1153): what accept_s2.sh and demo.sh do to the
// docker gate's list of changeable compose projects is undone on every way out. A list left set
// would silence the console's reminder that nobody has set one. The SQL runs on a real PostgreSQL
// (CI's `test` job has one), in a schema of its own; the traps are the two scripts' own text.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const DATABASE_URL = process.env.DATABASE_URL;
// Never a silent skip where the database is meant to be.
const skip = !DATABASE_URL && !process.env.CI ? 'needs DATABASE_URL' : false;

const TARGET = 'nexttime-accept-target';
const schema = `restart_target_${randomBytes(6).toString('hex')}`;
const env = { ...process.env, PGOPTIONS: `-c search_path=${schema}` };

function sql(text) {
  const res = spawnSync('psql', [DATABASE_URL, '-v', 'ON_ERROR_STOP=1', '-tAc', text], {
    env,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr || String(res.error));
  return res.stdout.trim();
}
const setList = (value) =>
  sql(
    `update gate_instances set change_scope_allowed = ${value} where gate_id='gatekeeper-docker'`,
  );
const list = (gate = 'gatekeeper-docker') =>
  sql(
    `select coalesce(change_scope_allowed::text, 'NULL') from gate_instances where gate_id='${gate}'`,
  );

before(() => {
  if (skip) return;
  assert.ok(DATABASE_URL, 'DATABASE_URL must be set in CI');
  sql(`create schema ${schema}`);
  sql(
    'create table gate_instances (gate_id text primary key, change_scope_allowed text[], updated_at timestamptz)',
  );
  sql("insert into gate_instances (gate_id) values ('gatekeeper-docker'), ('gatekeeper-ssh')");
});
after(() => {
  if (!skip) sql(`drop schema if exists ${schema} cascade`);
});

const PRELUDE = `set -u
psql_ws() { psql "$DATABASE_URL" -tAc "$1" </dev/null 2>/dev/null; }
. "${SCRIPTS}/lib/restart-target.sh"
`;

/** One finished run: list the project, do `during`, take it off. Answers the list while it ran. */
function run(during = '') {
  const res = spawnSync(
    'sh',
    [
      '-c',
      `${PRELUDE}
restart_target_allow || { echo "$RESTART_TARGET_ERROR" >&2; exit 1; }
psql_ws "select change_scope_allowed from gate_instances where gate_id='gatekeeper-docker'"
${during}
restart_target_disallow || { echo "$RESTART_TARGET_ERROR" >&2; exit 1; }`,
    ],
    { env, encoding: 'utf8' },
  );
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim();
}

/** `script`'s own exit handler and traps, as written. */
function trapsOf(script) {
  const text = readFileSync(path.join(SCRIPTS, script), 'utf8');
  const found =
    /^on_exit\(\) \{\n[\s\S]*?^\}\ntrap on_exit EXIT\ntrap 'exit 130' INT TERM HUP PIPE$/m.exec(
      text,
    );
  assert.ok(found, `${script}: on_exit and its traps not found`);
  return found[0];
}

/** A run under `traps`, stopped by `signal` while the project is listed. `disconnected`: whoever
 *  read its output is gone first, as when an ssh session drops. Answers its exit code. */
async function interrupted(traps, signal, { disconnected = false } = {}) {
  const child = spawn(
    'sh',
    [
      '-c',
      // accept_s2.sh's handler calls cleanup_step, which says something before it gets to the list.
      `${PRELUDE}
REAL=1
CLEANUP_DONE=0
cleanup_step() {
  echo "cleanup: a line first"
  restart_target_disallow || echo "cleanup: $RESTART_TARGET_ERROR" >&2
}
${traps}
restart_target_allow || exit 9
echo ready
while :; do sleep 0.1; done`,
    ],
    { env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const exited = once(child, 'exit');
  await once(child.stdout, 'data');
  assert.match(list(), new RegExp(TARGET));
  if (disconnected) {
    child.stdout.destroy();
    child.stderr.destroy();
  }
  child.kill(signal);
  const [code] = await exited;
  return code;
}

for (const [start, value, during] of [
  ['never set', 'null', `{${TARGET}}`],
  ['set to nothing', "'{}'", `{${TARGET}}`],
  ["the administrator's own", "'{blog,media}'", `{blog,media,${TARGET}}`],
  ['this project beside others', `'{blog,${TARGET}}'`, `{blog,${TARGET}}`],
]) {
  test(`a run that finishes leaves the list as it found it: ${start}`, { skip }, () => {
    setList(value);
    const before = list();
    assert.equal(run(), during);
    assert.equal(list(), before);
    assert.equal(list('gatekeeper-ssh'), 'NULL');
  });
}

test('a list the administrator sets during the run is kept', { skip }, () => {
  setList('null');
  run(
    `psql_ws "update gate_instances set change_scope_allowed = '{mine,${TARGET}}' where gate_id='gatekeeper-docker'" >/dev/null`,
  );
  assert.equal(list(), '{mine}');
});

test(
  'a run killed outright leaves the project listed; the next run puts back "never set"',
  {
    skip,
  },
  async () => {
    setList('null');
    await interrupted('', 'SIGKILL');
    assert.equal(list(), `{${TARGET}}`);
    run();
    assert.equal(list(), 'NULL');
  },
);

for (const script of ['accept_s2.sh', 'demo.sh']) {
  for (const [how, signal, options] of [
    ['Ctrl-C', 'SIGINT', {}],
    ['a dropped ssh session', 'SIGHUP', { disconnected: true }],
  ]) {
    test(`${script}: ${how} puts back "never set"`, { skip }, async () => {
      setList('null');
      assert.equal(await interrupted(trapsOf(script), signal, options), 130);
      assert.equal(list(), 'NULL');
    });
  }
}
