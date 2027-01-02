// Tests for journey_log_scope (scripts/lib/accept-s2-journeys.sh, legacy 1164): what it does to the
// docker gate's list of platform services whose log may be read is undone on every way out, and a
// gate that does not go by the list fails it. The SQL runs on a real PostgreSQL (CI's `test` job has
// one), in a schema of its own; the kernel and the gate are replaced by functions over that list. Every
// run ends in accept_s2.sh's own cleanup_step, with --keep, which skips most of it.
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
eval "$(sed -n '/^cleanup_step() {/,/^}/p' scripts/accept_s2.sh)"
for other in goal_cleanup_live_work goal_cleanup_planner_model image_cleanup doc_cleanup trigger_cleanup \\
  compaction_cleanup admin_agent_pack_cleanup admin_agent_tickets_cleanup admin_agent_cleanup; do
  eval "$other() { :; }"
done
KEEP=1
ALICE_KEY=alice GATEKEEPER_ID_DOCKER=g RESTART_TARGET_ID=other RESTART_TARGET_PROJECT=target ADMIN_VALUE=
pass() { echo "PASS $1 $2"; }
fail() { echo "FAIL $1 $2"; cleanup_step; exit 1; }
parse_kv() { printf '%s\\n' "$1" | sed -n "s/^$2=//p" | tail -n 1; }
psql_ws() { psql "$DATABASE_URL" -tAc "$1" </dev/null 2>/dev/null; }
platform_admin_login() { :; }
docker() { echo own; }
current() { psql_ws "select coalesce(log_scope_allowed::text, 'unset') from gate_instances where gate_id='gatekeeper-docker'"; }
admin_cap() {
  case "$1 $2" in
    get_gate_instance*) ADMIN_VALUE="$([ "$(current)" = unset ] && echo true || echo false),true"; return ;;
  esac
  saved=$(printf '%s' "$2" | sed -n 's/.*"logScopeAllowed":\\(.*\\)}$/\\1/p')
  echo "SAVED $saved"
  psql_ws "update gate_instances set log_scope_allowed = array(select jsonb_array_elements_text('$saved')) where gate_id='gatekeeper-docker'" >/dev/null
  case "$saved" in *${SERVICE}*) ADMIN_VALUE=true ;; *) ADMIN_VALUE=false ;; esac
}
read_ok() { printf 'HTTP_STATUS=200\\nEXTRACTED=ok\\n'; }
refused() { printf 'HTTP_STATUS=403\\nBODY={"error":{"code":"operation_refused","message":"log_scope_%s: docker gate: no"}}\\n' "$1"; }
cap() {
  case "$3" in *'"id":"other"'*) read_ok; return ;; esac
  case "\${GATE:-}$(current)" in
    open*) read_ok ;;
    *unset) refused list_unset ;;
    shut*) refused not_listed ;;
    *${SERVICE}*) read_ok ;;
    *) refused not_listed ;;
  esac
}
`;
function run(script) {
  const res = spawnSync('sh', ['-c', `${PRELUDE}\n${script}`], { env, encoding: 'utf8' });
  return `${res.stdout}${res.stderr}`;
}

const SAVED = (out) => out.match(/^SAVED .*$/gm);

for (const [how, value] of [
  ['never set', 'null'],
  ['set to none', "'{}'"],
  ["the administrator's own", "'{kernel,caddy}'"],
]) {
  test(`a run that finishes leaves the list as it found it: ${how}`, { skip }, () => {
    setList(value);
    const found = list();
    const out = run('journey_log_scope; cleanup_step');
    assert.match(out, /^PASS journey-log-scope /m);
    assert.match(out, value === 'null' ? /\(list_unset\)/ : /\(not_listed\)/);
    assert.equal(list(), found);
    assert.equal(list('gatekeeper-ssh'), 'NULL');
  });
}

test(
  "the administrator's own list stays in force, and the last one saved is that list",
  { skip },
  () => {
    setList("'{kernel,caddy}'");
    assert.deepEqual(SAVED(run('journey_log_scope')), [
      `SAVED ["kernel","caddy","${SERVICE}"]`,
      'SAVED ["kernel","caddy"]',
    ]);
  },
);

for (const [how, value] of [
  ['never set', 'null'],
  ["the administrator's own", "'{kernel}'"],
]) {
  test(`stopped with the service named, --keep set, the list is back: ${how}`, { skip }, () => {
    setList(value);
    const found = list();
    const out = run('GATE=shut; journey_log_scope');
    assert.match(out, /^FAIL journey-log-scope .*, named: expected '200 ok', got HTTP 403/m);
    assert.match(out, /^cleanup: --keep set/m);
    assert.equal(list(), found);
  });
}

test(
  'a gate that hands out the log of a service nobody named fails, and the list is back',
  { skip },
  () => {
    setList("'{kernel}'");
    assert.match(
      run('GATE=open; journey_log_scope'),
      /^FAIL journey-log-scope container\.logs_tail of accept-s2-openapi, not named: expected '403 not_listed', got HTTP 200/m,
    );
    assert.equal(list(), '{kernel}');
  },
);

for (const [left, before] of [
  [`{${SERVICE}}`, 'NULL'],
  [`{kernel,${SERVICE}}`, '{kernel}'],
]) {
  test(`a list left behind by a run killed outright, ${left}, is made good`, { skip }, () => {
    setList(`'${left}'`);
    assert.match(run('journey_log_scope'), /^PASS journey-log-scope /m);
    assert.equal(list(), before);
  });
}

test('without the scenario, cleanup leaves the list alone', { skip }, () => {
  setList("'{kernel}'");
  assert.doesNotMatch(run('cleanup_step'), /on the list of platform services/);
  assert.equal(list(), '{kernel}');
});
