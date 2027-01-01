// Tests for journey_log_scope (scripts/lib/accept-s2-journeys.sh, legacy 1164): what it does to the
// docker gate's list of platform services whose log may be read is undone on every way out, and a
// gate that does not go by the list fails it. The SQL runs on a real PostgreSQL (CI's `test` job has
// one), in a schema of its own; the kernel and the gate are replaced by functions over that list.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';

const DATABASE_URL = process.env.DATABASE_URL;
// Never a silent skip where the database is meant to be.
const skip = !DATABASE_URL && !process.env.CI ? 'needs DATABASE_URL' : false;

const SERVICE = 'accept-s2-openapi';
const schema = `log_scope_${randomBytes(6).toString('hex')}`;
const env = { ...process.env, PGOPTIONS: `-c search_path=${schema}` };

function sql(text) {
  const args = [DATABASE_URL, '-v', 'ON_ERROR_STOP=1', '-tAc', text];
  const res = spawnSync('psql', args, { env, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr || String(res.error));
  return res.stdout.trim();
}
const setList = (value) =>
  sql(`update gate_instances set log_scope_allowed = ${value} where gate_id='gatekeeper-docker'`);
const list = (gate = 'gatekeeper-docker') =>
  sql(
    `select coalesce(log_scope_allowed::text, 'NULL') from gate_instances where gate_id='${gate}'`,
  );

before(() => {
  if (skip) return;
  assert.ok(DATABASE_URL, 'DATABASE_URL must be set in CI');
  sql(`create schema ${schema}`);
  sql(
    'create table gate_instances (gate_id text primary key, log_scope_allowed text[], updated_at timestamptz)',
  );
  sql(
    "insert into gate_instances values ('gatekeeper-docker', null, now()), ('gatekeeper-ssh', null, now())",
  );
});
after(() => {
  if (!skip) sql(`drop schema if exists ${schema} cascade`);
});

// The gate goes by the list as it stands, as the real one does: $1 is the container's service, or
// nothing for a container of another project.
const PRELUDE = `set -u
. scripts/lib/accept-s2-journeys.sh
ALICE_KEY=alice GATEKEEPER_ID_DOCKER=g RESTART_TARGET_ID=other RESTART_TARGET_PROJECT=target ADMIN_VALUE=
pass() { echo "PASS $1 $2"; }
fail() { echo "FAIL $1 $2"; journey_cleanup; exit 1; }
parse_kv() { printf '%s\\n' "$1" | sed -n "s/^$2=//p" | tail -n 1; }
psql_ws() { psql "$DATABASE_URL" -tAc "$1" </dev/null 2>/dev/null; }
platform_admin_login() { :; }
docker() { echo own; }
current() { psql_ws "select coalesce(log_scope_allowed::text, 'unset') from gate_instances where gate_id='gatekeeper-docker'"; }
admin_cap() {
  case "$1 $2" in
    get_gate_instance*) ADMIN_VALUE="$([ "$(current)" = unset ] && echo true || echo false),true" ;;
    *'"logScopeAllowed":[]'*) psql_ws "update gate_instances set log_scope_allowed='{}' where gate_id='gatekeeper-docker'" >/dev/null ;;
    *'"logScopeAllowed":['*) ADMIN_VALUE=${SERVICE}; psql_ws "update gate_instances set log_scope_allowed='{${SERVICE}}' where gate_id='gatekeeper-docker'" >/dev/null ;;
  esac
}
read_ok() { printf 'HTTP_STATUS=200\\nEXTRACTED=ok\\n'; }
refused() { printf 'HTTP_STATUS=403\\nBODY={"error":{"code":"operation_refused","message":"log_scope_%s: docker gate: no"}}\\n' "$1"; }
cap() {
  case "$3" in *'"id":"other"'*) read_ok; return ;; esac
  case "\${GATE:-}$(current)" in
    open*) read_ok ;;
    *unset) refused list_unset ;;
    *${SERVICE}*) read_ok ;;
    *) refused not_listed ;;
  esac
}
`;
function run(script) {
  const res = spawnSync('sh', ['-c', `${PRELUDE}\n${script}`], { env, encoding: 'utf8' });
  return `${res.stdout}${res.stderr}`;
}

for (const [how, value] of [
  ['never set', 'null'],
  ['set to none', "'{}'"],
  ["the administrator's own", "'{kernel,caddy}'"],
]) {
  test(`a run that finishes leaves the list as it found it: ${how}`, { skip }, () => {
    setList(value);
    const found = list();
    assert.match(run('journey_log_scope'), /^PASS journey-log-scope /m);
    assert.equal(list(), found);
    assert.equal(list('gatekeeper-ssh'), 'NULL');
  });
}

test(
  'a gate that hands out the log of a service nobody named fails, and the list is back',
  { skip },
  () => {
    setList("'{kernel}'");
    assert.match(
      run('GATE=open; journey_log_scope'),
      /^FAIL journey-log-scope container\.logs_tail of accept-s2-openapi, no list set: expected '403 list_unset', got HTTP 200/m,
    );
    assert.equal(list(), '{kernel}');
  },
);

test('a list left behind by a run killed outright is taken for "never set"', { skip }, () => {
  setList(`'{${SERVICE}}'`);
  assert.match(run('journey_log_scope'), /^PASS journey-log-scope /m);
  assert.equal(list(), 'NULL');
});

test('without the scenario, cleanup leaves the list alone', { skip }, () => {
  setList("'{kernel}'");
  assert.equal(run('journey_cleanup'), '');
  assert.equal(list(), '{kernel}');
});
