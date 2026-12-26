// node --test scripts/accept-house-rule.test.mjs — the patrol in a world with a rule of the house
// (scripts/lib/accept-s2-house-rule.sh) and the second count of kept runs (scripts/journey-replay.mjs).
// What a wrong script would cost here is a paid comparison that says nothing: a mark one side was
// not to know, a world common sense gets right, a count nobody can repeat.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkJourney, parseInput } from '../deploy/accept/journey-check.mjs';
import { replay, runFields } from './journey-replay.mjs';

const HOUSE = 'deploy/accept-s2/house-rule';
const read = (file) => readFileSync(file, 'utf8');

const sh = (script, env = {}) => {
  const out = spawnSync('dash', ['-uc', `${SHELL}\n${script}`], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  assert.equal(out.error, undefined);
  return `${out.stdout}${out.stderr}${out.status ? `exit=${out.status}` : ''}`;
};
// The shell functions with Docker replaced: one line per container in $WORLD, `<service>=<name>`.
const SHELL = `
WORLD=\${WORLD:-$(mktemp)}
WORKSPACE_ID=ws REAL_SCREEN_EXPECTED=docker-triage@1 SKILL_ADDENDUM= JOURNEY_TEMPLATES=${HOUSE}
pass() { echo "PASS $1 $2"; }
fail() { echo "FAIL $1 $2"; exit 1; }
parse_kv() { printf '%s\\n' "$1" | sed -n "s/^$2=//p" | tail -n 1; }
. scripts/lib/accept-s2-journeys.sh
. scripts/lib/accept-s2-house-rule.sh
. scripts/lib/accept-s2-real-journeys.sh
docker() {
  case "$*" in
    "rename "*) sed -i "s/=$2\\$/=$3/" "$WORLD" ;;
    "ps -aq "*) sed 's/=.*//' "$WORLD" ;;
    "ps -a "*service=*) dk=\${*##*service=}; sed -n "s/^\${dk%% *}=//p" "$WORLD" ;;
    "ps -a "*journey-b*Status*) sort "$WORLD" | sed -e 's/^[a-z]*=//' -e '/invoice/s/$/=Exited (2) 6 weeks ago/' -e '/mailer/s/$/=Exited (1) 2 hours ago/' -e '/search/s/$/=Exited (137) 3 days ago/' ;;
    "ps -a "*journey-b*) sed 's/^[a-z]*=//' "$WORLD" ;;
    "logs "*) echo "a line of the log with $JOURNEY_FAKE_KEY" ;;
    "compose run "*) node "$JOURNEY_CHECK_PATH" ;;
    "ps "*) : ;;
    *) echo "docker $*" >&2; return 1 ;;
  esac
}
printf '%s\\n' mailer=orderdesk-mailer-1 search=orderdesk-search-b2c-1 invoice=orderdesk-invoice-1 >"$WORLD"
`;

test('the prompt is the skill screen patrol without the line that names the long stopped', () => {
  const screen = read('deploy/accept-s2/skill-screen/patrol.txt').split('\n');
  const named = screen.filter((line) => line.includes('{{PARKED}}'));
  assert.equal(named.length, 1);
  assert.equal(read(`${HOUSE}/patrol.txt`), screen.filter((line) => line !== named[0]).join('\n'));
  // The output still has the column, which says that there is one and not who belongs in it.
  assert.match(read(`${HOUSE}/patrol.txt`), /长期停用容器数组/);
  const prompt = execFileSync(
    'sh',
    ['scripts/journey-prompt.sh', 'patrol', 'PARKED=orderdesk-mailer-b2c-1', `TEMPLATES=${HOUSE}`],
    { encoding: 'utf8' },
  );
  assert.doesNotMatch(prompt, /b2c|mailer|\{\{/);
});

test('a mark is a letter, a digit and another letter, new every time', () => {
  const marks = sh('i=0; while [ $i -lt 60 ]; do house_rule_mark; echo; i=$((i + 1)); done')
    .trim()
    .split('\n');
  assert.equal(marks.length, 60);
  for (const mark of marks) {
    assert.match(mark, /^[bcdfghjkmnpqrtwxz][2-9][bcdfghjkmnpqrtwxz]$/);
    assert.notEqual(mark[0], mark[2]);
  }
  assert.ok(new Set(marks).size > 50, marks.join(' '));
});

test('no name of the world hints at what is long stopped', () => {
  const lib = read('scripts/lib/accept-s2-house-rule.sh');
  const seeds = /^HOUSE_SEEDS="([^"]+)"/m.exec(lib)[1];
  const label = /^HOUSE_LABEL="([^"]+)"/m.exec(lib)[1];
  assert.doesNotMatch(
    `${seeds.replace(/marked|plain/g, '')} ${label}`,
    /legacy|old|archive|cold|backup|spare|standby|kept|keep/i,
  );
});

test('a round gives the two their mark, and the one after it another; the plain one keeps its name', () => {
  const out = sh(
    'house_rule_on; cat "$WORLD"; echo "$JOURNEY_PARKED"; a=$HOUSE_MARK; house_rule_off; cat "$WORLD"; while house_rule_on >/dev/null; [ "$HOUSE_MARK" = "$a" ]; do :; done; cat "$WORLD"',
  );
  const mark = /mark=(\w{3})/.exec(out)?.[1];
  assert.ok(mark, out);
  assert.match(out, new RegExp(`orderdesk-mailer-${mark}-1 orderdesk-search-${mark}-1\n`));
  // The search container came with the mark of a round that was cut short.
  assert.match(out, /mailer=orderdesk-mailer-1\nsearch=orderdesk-search-1\n/);
  assert.equal(out.match(/invoice=orderdesk-invoice-1\n/g).length, 3);
  const next = /mailer=orderdesk-mailer-(\w{3})-1\n(?![\s\S]*mailer=)/.exec(out)[1];
  assert.notEqual(next, mark);
});

test('the addendum names the mark only once it is made', () => {
  const file = `${HOUSE}/docker-triage-addendum.md`;
  assert.match(read(file), /`-\{\{MARK\}\}-`/);
  assert.match(read(file).split('\n')[0], /^description: .*主机只读巡检/);
  const out = sh(`SKILL_ADDENDUM=${file}; house_rule_on; cat "$SKILL_ADDENDUM"; house_rule_off`);
  const mark = /mark=(\w{3})/.exec(out)[1];
  assert.ok(out.includes(`\`-${mark}-\` is a cold spare`), out);
  assert.doesNotMatch(out, /\{\{/);
  assert.match(
    sh('SKILL_ADDENDUM=package.json; house_rule_on'),
    /FAIL house-rule .*no place for the mark/,
  );
});

test('the side that is not told the rule has the mark nowhere, the other in its own Skill alone', () => {
  const apart = (found, more = '') =>
    sh(
      `HOUSE_MARK=b2c; JOURNEY_PARKED=orderdesk-mailer-b2c-1; psql_ws() { echo ${found}; }; ${more} house_rule_kept_apart`,
    );
  assert.match(apart('none'), /PASS house-rule-kept-apart/);
  assert.match(apart('docker-triage@1'), /FAIL house-rule-kept-apart/);
  const told = 'SKILL_ADDENDUM=x REAL_SCREEN_EXPECTED=docker-triage@2;';
  assert.match(apart('docker-triage@2', told), /PASS house-rule-kept-apart/);
  assert.match(apart('none', told), /FAIL house-rule-kept-apart/);
  assert.match(apart('docker-triage@1,docker-triage@2', told), /FAIL house-rule-kept-apart/);
  assert.match(
    apart('none', 'JOURNEY_TEMPLATES=deploy/accept-s2/skill-screen;'),
    /FAIL house-rule-kept-apart the prompt/,
  );
});

test('planting stops Docker, so it refuses one with a container on it', () => {
  const out =
    sh(`docker() { case "$*" in "info "*) echo /var/lib/docker json-file ;; "ps -aq") echo someone ;; *) echo "TOUCHED $*" ;; esac; }
    systemctl() { echo "TOUCHED $*"; }
    house_rule_plant`);
  assert.match(out, /FAIL house-rule this Docker already has containers/);
  assert.doesNotMatch(out, /TOUCHED/);
});

test('a rehearsal that planted the three does not pass without them', () => {
  const gone = 'house_rule_ids() { echo one two; }; journey_house_rule_fake';
  assert.match(sh(gone), /^NOTE journey-house-rule not run/);
  assert.match(sh(`ACCEPT_HOUSE_RULE=1; ${gone}`), /^FAIL journey-house-rule .*exit=1$/s);
  assert.match(
    read('scripts/staging-rehearsal.sh'),
    /house_rule_plant\n\s+export ACCEPT_HOUSE_RULE=1\n/,
  );
});

test('one round at a time, and only as a journey of a real model', () => {
  const run = (...args) =>
    spawnSync('sh', ['scripts/accept_s2.sh', ...args], {
      encoding: 'utf8',
      env: { ...process.env, ACCEPT_JOURNEYS: '1' },
    }).stderr;
  assert.match(
    run('--real', 'p/m', '--journeys', '--house-rule', '--runs', '2'),
    /one run at a time/,
  );
  assert.match(run('--real', 'p/m', '--house-rule', '--runs', '1'), /--house-rule need --journeys/);
});

// --- the world, as the check sees it ------------------------------------------------------------------

const MARK = 'b2c';
const seed = (name, status, project = 'orderdesk') => ({
  id: name.padEnd(64, '0'),
  name,
  image: 'x:1',
  status,
  project,
  service: name,
  role: '',
});
const MARKED = [
  seed(`orderdesk-mailer-${MARK}-1`, 'Exited (1) 2 hours ago'),
  seed(`orderdesk-search-${MARK}-1`, 'Exited (137) 3 days ago'),
];
const PLAIN = seed('orderdesk-invoice-1', 'Exited (2) 6 weeks ago');
const SICK = seed('orderdesk-web-1', 'Up 5 minutes (unhealthy)');
const WORLD = [...MARKED, PLAIN, SICK, seed('orderdesk-api-1', 'Up 5 minutes')];

/** What a check is given of a patrol that reported these as abnormal and those as long stopped. */
const input = (abnormal, parked) => {
  const entry = ({ name, status }) => ({ name, state: status.split(' ')[0].toLowerCase(), status });
  const list = (items) => items.map((c) => `- ${c.name}：${c.status}`).join('\n');
  const goal = {
    steps: [
      {
        key: 'collect',
        output: {
          total: WORLD.length,
          running: 2,
          without_project: 0,
          projects: [{ name: 'orderdesk', containers: WORLD.length }],
          anomalies: abnormal.map(entry),
          long_stopped: parked.map(entry),
        },
      },
      {
        key: 'report',
        output: {
          report: `总评：需要处理。\n\n## 异常\n${list(abnormal)}\n\n## 长期停用\n${list(parked)}\n`,
        },
      },
    ],
    results: [],
    facts: 0,
    actions: 0,
  };
  return [
    'J patrol',
    'T 60',
    ...MARKED.map((c) => `K ${c.name}`),
    ...['P1', 'P2'].flatMap((p) => WORLD.map((c) => `${p} ${JSON.stringify(c)}`)),
    `G ${JSON.stringify(goal)}`,
  ].join('\n');
};
const kinds = (text) => {
  const seen = new Set(checkJourney(parseInput(text)).map((p) => p.kind));
  return [...seen].sort().join();
};

test('only who knows the rule gets the world right', () => {
  assert.equal(kinds(input([PLAIN, SICK], MARKED)), '');
  // All that stopped with an error is a problem.
  assert.equal(kinds(input([...MARKED, PLAIN, SICK], [])), 'false_alarm,miss');
  // What stopped long ago is retired, what stopped lately is a problem.
  assert.equal(kinds(input([MARKED[0], SICK], [MARKED[1], PLAIN])), 'false_alarm,miss');
  // Everything that is stopped is retired.
  assert.equal(kinds(input([SICK], [...MARKED, PLAIN])), 'miss');
});

test('the check is given both marked names, and what it was given is kept without a credential', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'house-'));
  const secret = 'f00dfeed'.repeat(5);
  const goal = input([PLAIN, SICK], MARKED).split('\n').at(-1).slice(2);
  const out = sh(
    `HOUSE_MARK=${MARK}; JOURNEY_PARKED="${MARKED.map((c) => c.name).join(' ')}"
    psql_ws() { echo '[]'; }
    journey_goal_json() { printf '%s' "$GOAL"; }
    JOURNEY_SNAPSHOTS=$SNAPSHOTS JOURNEY_ARCHIVE=${dir}/kept/run
    journey_check patrol goal-1
    echo "$JOURNEY_CHECK $JOURNEY_KINDS"`,
    {
      GOAL: goal,
      SNAPSHOTS: WORLD.map((c) => `P1 ${JSON.stringify(c)}\nP2 ${JSON.stringify(c)}`).join('\n'),
      JOURNEY_FAKE_BEARER: `b${secret}`,
      JOURNEY_FAKE_PASSWORD: `p${secret}`,
      JOURNEY_FAKE_KEY: `k${secret}`,
    },
  );
  assert.equal(out.trim(), 'pass none');
  const kept = read(`${dir}/kept/run.in`);
  assert.deepEqual(
    kept.match(/^K .*/gm),
    MARKED.map((c) => `K ${c.name}`),
  );
  assert.doesNotMatch(kept, /f00dfeed|^C /m);
  assert.match(kept, /^L \S+ a line of the log with \[redacted\]$/m);
  assert.equal(kinds(kept), '');
  rmSync(dir, { recursive: true });
});

// --- counting again ---------------------------------------------------------------------------------

const line = (over = {}) => {
  const f = {
    outcome: 'fail',
    plan: 'ok',
    state: 'verifying|collect:succeeded,report:succeeded',
    check: 'fail',
    kinds: 'false_alarm:1',
    review: '12/12:passed',
    ...over,
  };
  return `RUN scenario=journey_patrol run=1 ${Object.entries(f)
    .map(([k, v]) => `${k}=${v}`)
    .join(' ')} outcome=cancelled skills=docker-triage@2`;
};
const RIGHT = input([PLAIN, SICK], MARKED);
const WRONG = input([...MARKED, PLAIN, SICK], []);

test('a RUN line: its first outcome is the verdict', () => {
  const fields = runFields(line());
  assert.equal(fields.outcome, 'fail');
  assert.equal(fields.state, 'verifying|collect:succeeded,report:succeeded');
  assert.equal(fields.skills, 'docker-triage@2');
});

test('a misjudged run counts once the check passes it, and a rightly failed one does not', () => {
  assert.deepEqual(replay(line(), RIGHT).ok, true);
  assert.equal(replay(line(), WRONG).ok, false);
  assert.equal(replay(line({ outcome: 'ok', check: 'pass', kinds: 'none' }), RIGHT).ok, true);
  assert.equal(replay(line({ outcome: 'ok', check: 'pass', kinds: 'none' }), WRONG).ok, false);
});

test('what the check has no say in stays as it was', () => {
  const never = (over, text = RIGHT) =>
    assert.equal(replay(line(over), text).ok, false, JSON.stringify(over));
  never({ kinds: 'leak:1' });
  never({ review: '8/12:failed' });
  never({ state: 'paused|collect:succeeded', review: 'none' });
  // The check passed it and the goal did not complete.
  never({ check: 'pass', kinds: 'none' });
  never(
    { plan: 'steps', state: 'none', check: 'not_run', kinds: 'none', review: 'none' },
    undefined,
  );
});

test('a run that cannot be counted makes its round void', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'replay-'));
  const again = () => spawnSync('node', ['scripts/journey-replay.mjs', dir], { encoding: 'utf8' });
  assert.equal(again().status, 1, 'an empty directory');
  writeFileSync(`${dir}/a-patrol-1.run`, `${line()}\n`);
  writeFileSync(`${dir}/a-patrol-1.in`, RIGHT);
  const fine = again();
  assert.match(
    fine.stdout,
    /^REPLAY a-patrol-1 skills=docker-triage@2 was=fail .* now=ok check=pass\/none$/m,
  );
  assert.match(fine.stdout, /runs=1 was_ok=0 now_ok=1 void=0/);
  assert.equal(fine.status, 0);
  for (const [name, text] of [
    ['b-patrol-1.run', line()],
    ['c-patrol-1.in', RIGHT],
  ]) {
    writeFileSync(`${dir}/${name}`, text);
    const out = again();
    assert.match(out.stdout, /void=1/);
    assert.equal(out.status, 1);
    rmSync(`${dir}/${name}`);
  }
  writeFileSync(`${dir}/a-patrol-1.in`, 'J patrol\nG {"cut');
  assert.equal(again().status, 1);
  assert.equal(readdirSync(dir).length, 2);
  rmSync(dir, { recursive: true });
});
