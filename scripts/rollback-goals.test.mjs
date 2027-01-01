// Tests for the rollback drill's reading of the goals the target left (scripts/lib/rollback-goals.sh
// and rollback-goals-read.mjs): the line it prints decides between `rollback-code ok` and a NOTE, so
// each way of not reading a goal has to end in the NOTE. The shell half runs with a stand-in
// `docker` on PATH that answers as the stack would.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { missingKeys, readGoals } from './lib/rollback-goals-read.mjs';

const LIB = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lib');
const root = mkdtempSync(path.join(tmpdir(), 'rollback-goals-'));
after(() => rmSync(root, { recursive: true, force: true }));

const PLAN = {
  steps: [{ key: 'gather' }, { key: 'report', kind: 'approval', dependsOn: ['gather'] }],
  deliverable: { step: 'report', field: 'report' },
  acceptance: [{ key: 'seen', kind: 'observe', intent: 'hold' }],
};
/** The same with a check on each of two steps, of different kinds. */
const CHECKED = {
  ...PLAN,
  steps: [
    { key: 'gather', acceptance: [{ key: 'n', kind: 'observe_predicate' }] },
    {
      key: 'read',
      acceptance: [
        { key: 'a', kind: 'observe_compare' },
        { key: 'b', kind: 'observe_compare' },
      ],
    },
  ],
};
const stored = (goal, plan = PLAN, revision = 1) => ({ goal, revision, plan });
/** A kernel that answers each goal's plan as `served` makes it, at revision 1. */
const kernel =
  (served, revision = 1) =>
  async (_key, goal) => ({
    status: 200,
    body: { result: { planRevision: { revision, plan: served(goal) } } },
  });

test('a plan served whole is read, and the line names the fields that were there', async () => {
  const line = await readGoals(
    [{ key: 'k', plans: [stored('g1'), stored('g2')] }],
    kernel(() => PLAN),
  );
  assert.equal(
    line,
    'ok 2 goals (plan: acceptance deliverable steps; step: dependsOn key kind; step kinds: approval worker; check: intent key kind; step check kinds: none)',
  );
});

test('the line names the kinds of the checks the steps have, a plan that has none beside it', async () => {
  const line = await readGoals(
    [{ key: 'k', plans: [stored('g1'), stored('g2', CHECKED)] }],
    kernel((goal) => (goal === 'g2' ? CHECKED : PLAN)),
  );
  assert.match(line, /^ok 2 goals .*; step check kinds: observe_compare observe_predicate\)$/);
});

test('a plan served without a field it was stored with is not read', async () => {
  const { deliverable: _dropped, ...without } = PLAN;
  const line = await readGoals(
    [{ key: 'k', plans: [stored('g1'), stored('g2')] }],
    kernel((goal) => (goal === 'g1' ? without : PLAN)),
  );
  assert.equal(line, 'unread goals — 1 of 2: 1× answered without deliverable');
});

test('a goal the kernel cannot serve is not read, in whichever workspace it is', async () => {
  const line = await readGoals(
    [
      { key: 'a', plans: [stored('g1')] },
      { key: 'b', plans: [stored('g2')] },
    ],
    async (key, goal) => (key === 'b' ? { status: 500, body: {} } : kernel(() => PLAN)(key, goal)),
  );
  assert.equal(line, 'unread goals — 1 of 2: 1× HTTP 500');
});

test('the plan is held to the revision that was answered', async () => {
  const older = { steps: [{ key: 'only' }] };
  const plans = [stored('g1', older, 1), stored('g1', PLAN, 2)];
  assert.match(
    await readGoals(
      [{ key: 'k', plans }],
      kernel(() => PLAN, 2),
    ),
    /^ok 1 goals /,
  );
  assert.match(
    await readGoals(
      [{ key: 'k', plans }],
      kernel(() => older, 2),
    ),
    /^unread goals — 1 of 1/,
  );
  // A revision that is not stored proves nothing.
  assert.match(
    await readGoals(
      [{ key: 'k', plans }],
      kernel(() => PLAN, 3),
    ),
    /^unread goals — 1 of 1/,
  );
});

test('no goal at all shows nothing', async () => {
  assert.match(
    await readGoals(
      [],
      kernel(() => PLAN),
    ),
    /^unread goals — the database holds none/,
  );
});

test('missingKeys looks inside lists, and lets a masked value stand', () => {
  assert.deepEqual(missingKeys(PLAN, PLAN), []);
  const steps = [{ key: 'gather' }, { key: 'report', dependsOn: ['gather'] }];
  assert.deepEqual(missingKeys(PLAN, { ...PLAN, steps }), ['steps[].kind']);
  assert.deepEqual(missingKeys(PLAN, { ...PLAN, steps: [PLAN.steps[0]] }), [
    'steps[].key',
    'steps[].kind',
    'steps[].dependsOn',
  ]);
  assert.deepEqual(
    missingKeys({ input: { token: { a: 1 } } }, { input: { token: '[redacted]' } }),
    [],
  );
});

/** Runs rollback_goals_read with a `docker` that gives `answers` and writes down its arguments. */
function drill(answers) {
  const dir = mkdtempSync(path.join(root, 'case-'));
  const docker = path.join(dir, 'docker');
  writeFileSync(
    docker,
    `#!/bin/sh
echo "$*" >>"${dir}/args"
case "$*" in
  *psql*) sql=$(cat); case "$sql" in *json_agg*) echo '${answers.plans ?? '[]'}' ;; *) ${answers.spaces ?? 'echo ws-1; echo ws-2'} ;; esac ;;
  *add-principal*) ${answers.key ?? "printf 'principal created: p\\nAPI key (shown once):\\nkey-of-owner\\n'"} ;;
  *rollback-goals-read.mjs*) cat >"${dir}/stdin"; ${answers.reader ?? "echo 'ok 3 goals (plan: steps)'"} ;;
esac
`,
  );
  chmodSync(docker, 0o755);
  const run = spawnSync(
    'sh',
    ['-c', `. "${LIB}/rollback-goals.sh"; rollback_goals_read /reader.mjs "${dir}/log"`],
    { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } },
  );
  const read = (name) => {
    try {
      return readFileSync(path.join(dir, name), 'utf8');
    } catch {
      return '';
    }
  };
  return { rc: run.status, line: run.stdout.trim(), args: read('args'), stdin: read('stdin') };
}

test('every workspace goes to one reader, its key on stdin and never on a command line', () => {
  const { rc, line, args, stdin } = drill({ plans: '[{"goal":"g"}]' });
  assert.equal(rc, 0);
  assert.equal(line, '3 goals (plan: steps)');
  assert.equal(stdin, 'key-of-owner\n[{"goal":"g"}]\nkey-of-owner\n[{"goal":"g"}]\n');
  assert.match(args, /--workspace ws-1 --name rollback-reader --role owner/);
  assert.match(args, /--workspace ws-2 --name rollback-reader --role owner/);
  assert.doesNotMatch(args, /key-of-owner/);
});

test('whatever keeps the goals from being read ends in 1 with the reason', () => {
  for (const [answers, said] of [
    [
      { reader: "echo 'unread goals — 1 of 3: 1× HTTP 500'" },
      /^unread goals — 1 of 3: 1× HTTP 500$/,
    ],
    [{ reader: 'exit 1' }, /^unread goals — the reader printed nothing$/],
    [{ key: 'echo no such workspace >&2; exit 1' }, /^unread goals — no owner's key/],
    [{ spaces: 'exit 1' }, /^unread goals — cannot list the workspaces/],
  ]) {
    const { rc, line } = drill(answers);
    assert.equal(rc, 1);
    assert.match(line, said);
  }
});

/** compaction_refused on an apply that ended `result`, its compaction having written `log` (`null`:
 *  it was skipped and wrote none). */
function refused(result, log) {
  const dir = mkdtempSync(path.join(root, 'log-'));
  const apply = path.join(dir, 'apply-v1-20261226T120512Z.log');
  writeFileSync(apply, `STEP up ok\nRESULT ${result}\n`);
  if (log !== null) writeFileSync(apply.replace(/\.log$/, '-compaction.log'), log);
  const run = spawnSync(
    'sh',
    ['-c', '. "$1/rollback-goals.sh"; compaction_refused "$2" "$3"', 'sh', LIB, result, apply],
    { encoding: 'utf8' },
  );
  return [run.status, run.stdout.trim()];
}

test("a compaction that refused for the target's new keys is told from one that failed", () => {
  const degraded = 'degraded=observations-compaction';
  // As a rehearsal left it: compose writes the empty line after a command that failed.
  const refusal =
    'compact-observations: failed: compact-observations: refusing to run — foreign keys into observations this compaction does not check: goal_check_baselines:observation_id,workspace_id. Extend condition (a) first\n\n';
  assert.deepEqual(refused(degraded, refusal), [
    0,
    'goal_check_baselines:observation_id,workspace_id',
  ]);
  for (const [result, log] of [
    [degraded, 'compact-observations: failed: connection terminated\n\n'],
    [degraded, null],
    ['degraded=observations-compaction,raw-secret-scrub', refusal],
    ['acceptance-failures=1 degraded=observations-compaction', refusal],
    ['ok', refusal],
  ]) {
    assert.deepEqual(refused(result, log), [1, '']);
  }
});

/** acceptance_left for `scenario` on an acceptance log that reads `log` (`null`: there is none). */
function left(scenario, log) {
  const file = path.join(mkdtempSync(path.join(root, 's2-')), 'apply-v1-20261226T120512Z-s2.log');
  if (log !== null) writeFileSync(file, log);
  return spawnSync(
    'sh',
    ['-c', '. "$1/rollback-goals.sh"; acceptance_left "$2" "$3"', 'sh', LIB, scenario, file],
    { encoding: 'utf8' },
  ).status;
}

test('an acceptance that left a goal for the drill is told from one that did not', () => {
  // As the two scenarios print it.
  const s17 =
    "PASS s17-waiting alice's goal 0199aaaa-0000-7000-8000-000000000001 waits at a checkpoint of her own, and is left there (ACCEPT_LEAVE_CHECKPOINT=1)\n";
  const s18 =
    "PASS s18-left alice's goal 0199aaaa-0000-7000-8000-000000000002 stands paused before its first step, and is left there (ACCEPT_LEAVE_CHECKPOINT=1)\n";
  const s19 =
    "PASS s19-left alice's goal 0199aaaa-0000-7000-8000-000000000003 has a step waiting on a check the gate never answers for, and is left there (ACCEPT_LEAVE_CHECKPOINT=1)\n";
  assert.equal(left('s17-waiting', s17 + s18), 0);
  assert.equal(left('s18-left', s17 + s18), 0);
  assert.equal(left('s19-left', s17 + s18 + s19), 0);
  for (const [scenario, log] of [
    ['s18-left', s17],
    ['s19-left', s17 + s18],
    ['s17-waiting', "PASS s17-waiting alice's goal g waited; cancelled, its request is withdrawn\n"],
    ['s18-left', s18.replace('PASS', 'FAIL')],
    ['s18-left', ''],
    ['s18-left', null],
  ]) {
    assert.notEqual(left(scenario, log), 0);
  }
});

// The two sentences the drill looks for are the ones the scenarios print.
test('the scenarios say what they left in the words the drill reads', () => {
  const scenarios = readFileSync(path.join(LIB, 'accept-s2-goals.sh'), 'utf8');
  for (const scenario of ['s17-waiting', 's18-left', 's19-left']) {
    assert.match(
      scenarios,
      new RegExp(`pass "${scenario}" ".* is left there \\(ACCEPT_LEAVE_CHECKPOINT=1\\)"`),
    );
  }
});

/** Runs `call` of the library with a psql that answers `has` to whether the table is there and
 *  `rows` to anything else, and writes down the last statement. */
function overPsql(call, { has = 'echo t', rows = 'true' } = {}) {
  const dir = mkdtempSync(path.join(root, 'cp-'));
  const docker = path.join(dir, 'docker');
  writeFileSync(
    docker,
    `#!/bin/sh
sql=$(cat)
case "$sql" in *to_regclass*) ${has} ;; *) printf '%s' "$sql" >"${dir}/sql"; ${rows} ;; esac
`,
  );
  chmodSync(docker, 0o755);
  const run = spawnSync('sh', ['-c', `. "${LIB}/rollback-goals.sh"; ${call}`], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
  });
  let sql = '';
  try {
    sql = readFileSync(path.join(dir, 'sql'), 'utf8');
  } catch {}
  return { rc: run.status, out: run.stdout.trim(), sql };
}

test('the checkpoints left waiting are listed, none where the release has no such table', () => {
  assert.deepEqual(overPsql('checkpoints_waiting', { has: 'echo f' }), {
    rc: 0,
    out: '',
    sql: '',
  });
  const two = overPsql('checkpoints_waiting', { rows: 'echo a-1; echo a-2' });
  assert.deepEqual([two.rc, two.out], [0, 'a-1\na-2']);
  for (const broken of [{ has: 'exit 1' }, { rows: 'exit 1' }]) {
    assert.equal(overPsql('checkpoints_waiting', broken).rc, 1);
  }
});

test('checkpoints kept waiting or held are 0; one that went anywhere else, or was not read, is 1', () => {
  const kept = (line) => overPsql(`checkpoints_kept 'a-1\na-2'`, { rows: line });
  const both = kept("echo '1 held, 1 waiting'");
  assert.deepEqual([both.rc, both.out], [0, '1 held, 1 waiting']);
  assert.match(both.sql, /unnest\(array\['a-1','a-2'\]::uuid\[\]\)/);
  const lost = kept("echo '1 goal paused step failed request expired, 1 waiting'");
  assert.deepEqual([lost.rc, lost.out], [1, '1 goal paused step failed request expired, 1 waiting']);
  const gone = kept("echo '1 gone, 1 waiting'");
  assert.deepEqual([gone.rc, gone.out], [1, '1 gone, 1 waiting']);
  for (const unread of ['true', 'exit 1']) {
    assert.deepEqual([kept(unread).rc, kept(unread).out], [1, 'not read']);
  }
});

test('the goals held before their first step are listed, none where the release has no such table', () => {
  assert.deepEqual(overPsql('goals_held', { has: 'echo f' }), { rc: 0, out: '', sql: '' });
  const two = overPsql('goals_held', { rows: 'echo g-1; echo g-2' });
  assert.deepEqual([two.rc, two.out], [0, 'g-1\ng-2']);
  for (const broken of [{ has: 'exit 1' }, { rows: 'exit 1' }]) {
    assert.equal(overPsql('goals_held', broken).rc, 1);
  }
});

test('goals still held are 0; one that began its work, or was not read, is 1', () => {
  const kept = (line) => overPsql(`goals_kept_held 'g-1\ng-2'`, { rows: line });
  const both = kept("echo '2 held'");
  assert.deepEqual([both.rc, both.out], [0, '2 held']);
  assert.match(both.sql, /unnest\(array\['g-1','g-2'\]::uuid\[\]\)/);
  const begun = kept("echo '1 goal running tasks 1, 1 held'");
  assert.deepEqual([begun.rc, begun.out], [1, '1 goal running tasks 1, 1 held']);
  const gone = kept("echo '1 gone, 1 held'");
  assert.deepEqual([gone.rc, gone.out], [1, '1 gone, 1 held']);
  for (const unread of ['true', 'exit 1']) {
    assert.deepEqual([kept(unread).rc, kept(unread).out], [1, 'not read']);
  }
});

test('the goals with a reading still to be checked are listed, none where the release has no such table', () => {
  assert.deepEqual(overPsql('readings_waiting', { has: 'echo f' }), { rc: 0, out: '', sql: '' });
  const two = overPsql('readings_waiting', { rows: 'echo g-1; echo g-2' });
  assert.deepEqual([two.rc, two.out], [0, 'g-1\ng-2']);
  for (const broken of [{ has: 'exit 1' }, { rows: 'exit 1' }]) {
    assert.equal(overPsql('readings_waiting', broken).rc, 1);
  }
});

test('such goals held for a person are 0; one that still runs, or was not read, is 1', () => {
  const kept = (line) => overPsql(`readings_kept 'g-1\ng-2'`, { rows: line });
  const both = kept("echo '2 held'");
  assert.deepEqual([both.rc, both.out], [0, '2 held']);
  assert.match(both.sql, /unnest\(array\['g-1','g-2'\]::uuid\[\]\)/);
  const running = kept("echo '1 goal running checks pending 1 set aside 0, 1 held'");
  assert.deepEqual(
    [running.rc, running.out],
    [1, '1 goal running checks pending 1 set aside 0, 1 held'],
  );
  const gone = kept("echo '1 gone, 1 held'");
  assert.deepEqual([gone.rc, gone.out], [1, '1 gone, 1 held']);
  for (const unread of ['true', 'exit 1']) {
    assert.deepEqual([kept(unread).rc, kept(unread).out], [1, 'not read']);
  }
});
