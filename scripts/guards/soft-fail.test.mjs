// Unit tests for scripts/guards/soft-fail.mjs. Fixtures only: the guard itself runs against the real
// workflows in the `guards` job, which also runs on docs-only changes (this file's job does not).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cutCommands, lintSoftFails, softFails } from './soft-fail.mjs';

const DRIFT = `name: drift
# a comment about continue-on-error: true is not a step
on:
  schedule:
    - cron: '1 2 * * *'
jobs:
  check:
    name: drift-check
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v7
      # why the next step does not stop the run

      - name: Run the suite against latest
        id: test
        continue-on-error: true # the issue below says so
        run: |
          name: not-a-name
          exit 1
      - name: Open the issue
        continue-on-error: false # an issue that cannot be opened is an error
        run: gh issue create --title "$TITLE" --label drift --body-file "$BODY"
`;
const SCAN = `name: scan
jobs:
  scan:
    name: scan (\${{ matrix.image }})
    continue-on-error: true
    steps:
      - uses: actions/checkout@v7
  report:
    steps:
      - continue-on-error: \${{ inputs.soft }}
        with:
          name: an-artifact
        name: "Upload the report"
`;
const WORKFLOWS = new Map([
  ['drift.yml', DRIFT],
  ['scan.yml', SCAN],
]);
const TABLE = {
  schema: 1,
  steps: [
    { workflow: 'drift.yml', job: 'check', step: 'Run the suite against latest', why: '上游的错', goesTo: 'issue', label: 'drift', watchedBy: '主机/CI 席位', task: 'pi-1.11.0' },
    { workflow: 'scan.yml', job: 'scan', why: '各扫各的', goesTo: 'job', watchedBy: '主机/CI 席位' },
    { workflow: 'scan.yml', job: 'report', step: 'Upload the report', why: '只报告', goesTo: 'log', because: '每周还有一次' },
  ],
};
const lint = (table = TABLE, workflows = WORKFLOWS) => lintSoftFails(table, workflows, ['pi-1.11.0']);
/** The problems of TABLE after `change` edited a copy of it. */
function broken(change) {
  const table = structuredClone(TABLE);
  change(table.steps, table);
  return lint(table);
}
/** Exactly one problem, and it says what `pattern` says. */
function only(problems, pattern) {
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], pattern);
}

test('softFails: the step or the job each one belongs to; `false` and comments are none', () => {
  assert.deepEqual(softFails(DRIFT), [{ line: 17, job: 'check', step: 'Run the suite against latest' }]);
  assert.deepEqual(softFails(SCAN), [
    { line: 5, job: 'scan' },
    { line: 10, job: 'report', step: 'Upload the report' }, // an expression may be true
  ]);
});

test('softFails: one it cannot place is a problem, not a step that is missed', () => {
  const step = (...lines) => softFails(['jobs:', '  a:', '    steps:', ...lines].join('\n'));
  assert.match(step('      - uses: x/y@v1', '        continue-on-error: true', '      - name: another step')[0].problem, /has no name/);
  assert.match(step('      - { name: x, continue-on-error: true }')[0].problem, /on a line of its own/);
  assert.match(softFails('defaults:\n  continue-on-error: true')[0].problem, /on a line of its own/);
  assert.deepEqual(step('      - name: x', '        "continue-on-error": true'), [{ line: 5, job: 'a', step: 'x' }]);
});

test('a complete table passes', () => assert.deepEqual(lint(), []));

test('the miss of legacy 1188: a step that fails without a trace on the run has to be registered', () => {
  only(broken((steps) => steps.splice(0, 1)), /drift\.yml:17: a failure here leaves the workflow green.*step "Run the suite against latest"/);
  only(broken((steps) => steps.splice(1, 1)), /scan\.yml:5: a failure here leaves the workflow green.*job scan\)/);
  assert.equal(broken((steps) => steps.splice(0)).length, 3);
});

test('a row still has its step, once', () => {
  const renamed = new Map(WORKFLOWS).set('drift.yml', DRIFT.replace('Run the suite against latest', 'Run it'));
  const problems = lint(TABLE, renamed);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /step "Run it"/);
  assert.match(problems[1], /step "Run the suite against latest": has no continue-on-error any more/);
  only(broken((steps) => steps.push(structuredClone(steps[1]))), /scan\.yml, job scan: has two rows/);
});

test('two steps of a job with one name do not share a row', () => {
  const again = DRIFT.replace('      - name: Open the issue', '      - name: Run the suite against latest\n        continue-on-error: true\n        run: exit 1\n      - name: Open the issue');
  only(lint(TABLE, new Map(WORKFLOWS).set('drift.yml', again)), /drift\.yml:22: another step of the job has this name.*step "Run the suite against latest"/);
});

test('where a failure goes: an issue the workflow really creates, a failed job, or the log with a reason', () => {
  only(broken(([drift]) => delete drift.label), /"label" says which/);
  only(broken(([drift]) => (drift.label = 'drif')), /creates no issue with the label drif/);
  only(broken(([, , report]) => delete report.because), /"because" says why/);
  only(broken(([drift]) => (drift.goesTo = 'job')), /GitHub reports a failed step like this as passed/);
  for (const row of [0, 1]) only(broken((steps) => delete steps[row].watchedBy), /"watchedBy" says who acts/);
  only(broken(([, scan]) => (scan.goesTo = 'nowhere')), /"goesTo" must be one of issue \/ job \/ log/);
  only(broken(([drift]) => (drift.why = '')), /"why" says why/);
});

test('a task that deals with the failure is in a queue', () => {
  only(broken(([drift]) => (drift.task = 'pi-2')), /task "pi-2" is in no lane's queue/);
});

test('a comment in a folded command leaves the rest of the command out', () => {
  const step = (run, ...lines) => ['jobs:', '  a:', '    steps:', '      - name: x', `        run: ${run}`, ...lines, '      # the next step', '      - run: exit 1 # why'].join('\n');
  const tests = ['          node --test', '          a.test.mjs', '          # the slow ones', '          b.test.mjs'];
  assert.deepEqual(cutCommands(step('>-', ...tests)), [8]);
  assert.deepEqual(cutCommands(step('> # folded', '          node --test a.test.mjs # quick', '', '          b.test.mjs')), [6]);
  assert.deepEqual(cutCommands(['steps:', '  - run: >', '      node a.mjs', '      # then b', '      node b.mjs'].join('\n')), [4]);
  assert.deepEqual(cutCommands(step('|', ...tests)), []); // each line is a command of its own
  assert.deepEqual(cutCommands(step('>-', '          node --test', '          a#b.test.mjs')), []);
  only(lint(TABLE, new Map(WORKFLOWS).set('ci.yml', step('>-', ...tests))), /ci\.yml:8: .*this # leaves out the rest of it and the step stays green/);
});

test('nothing passes on an empty sample', () => {
  assert.ok(lint({ schema: 1, steps: [] }, new Map()).some((p) => /no workflow in/.test(p)));
  for (const nothing of [undefined, null, [], {}, { schema: 2, steps: TABLE.steps }]) assert.ok(lintSoftFails(nothing, WORKFLOWS, []).length > 0);
});
