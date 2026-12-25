// Unit tests for scripts/guards/base-code-only.mjs. Fixtures only: the guard itself runs against the
// real workflows in the `guards` job, which also runs on docs-only changes (this file's job does not).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lintBaseCode, privileged } from './base-code-only.mjs';

const workflow = (steps, on = 'pull_request_target:\n    types: [opened]') => `name: gate
on:
  ${on}
jobs:
  gate:
    steps:
${steps}`;
const MAIN = `      - uses: actions/checkout@3d3c42e # v7.0.1
        with:
          ref: main # not the head
          persist-credentials: false
      - run: node scripts/pr-gate.mjs merge "$PR"
`;
const lint = (text) => lintBaseCode(new Map([['gate.yml', text]]));

test('lintBaseCode: a workflow that runs with the token checks out main, or nothing', () => {
  assert.deepEqual(lint(workflow(MAIN)), []);
  assert.deepEqual(lint(workflow(MAIN, 'issue_comment:')), []);
  // The key order of a step and the lines between do not matter.
  assert.deepEqual(lint(workflow('      - name: Checkout\n        with:\n          # main only\n          ref: main\n\n        uses: actions/checkout@v7\n')), []);
  assert.deepEqual(lint(workflow('      - run: gh pr merge "$PR_URL" --auto --merge\n')), []);
});

test('lintBaseCode: any other checkout is refused', () => {
  const head = MAIN.replace('ref: main # not the head', 'ref: ${{ github.event.pull_request.head.sha }}');
  assert.match(lint(workflow(head))[0], /gate\.yml:10: checks out \$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
  assert.equal(lint(workflow(head)).length, 1);
  assert.match(lint(workflow(head, 'issue_comment:'))[0], /checks out/);
  // Without `ref:` the event decides what is checked out, and a second checkout does not borrow the first one's.
  assert.match(lint(workflow('      - uses: actions/checkout@v7\n'))[0], /gate\.yml:8: this checkout has no `ref: main`/);
  assert.match(lint(workflow('      - uses: Actions/Checkout@v7\n'))[0], /has no `ref: main`/);
  assert.match(lint(workflow(`${MAIN}      - uses: actions/checkout@v7\n`))[0], /gate\.yml:13: this checkout has no/);
  assert.match(lint(workflow(`      - uses: actions/checkout@v7\n${MAIN}`))[0], /gate\.yml:8: this checkout has no/);
  assert.match(lint(workflow('      - uses: actions/checkout@v7\n      - uses: some/action@v1\n        with:\n          ref: main\n'))[0], /gate\.yml:8: this checkout has no/);
  // Written on one line it is not read, so it is refused.
  for (const inline of ['      - uses: some/checkout@v1\n        with: { ref: "${{ github.head_ref }}" }\n', '      - { uses: actions/checkout@v7 }\n']) {
    assert.ok(lint(workflow(inline)).some((p) => /over several lines/.test(p)), inline);
  }
  // A fork's `main` is a pull request's code too.
  const fork = MAIN.replace('ref: main', 'repository: ${{ github.event.pull_request.head.repo.full_name }}\n          ref: main');
  assert.match(lint(workflow(fork))[0], /another repository/);
});

test('lintBaseCode: nor does a command fetch it', () => {
  for (const command of ['git fetch origin "pull/$PR/head"', 'git -C repo checkout "$SHA"', 'gh pr checkout "$PR"', 'gh pr diff "$PR" | patch -p1', 'gh repo clone "$FORK"', 'curl "$URL/refs/pull/$PR/head"']) {
    assert.match(lint(workflow(`${MAIN}      - run: ${command}\n`))[0], /fetches code with a command/, command);
  }
  assert.deepEqual(lint(workflow(`${MAIN}      # git fetch is not used here\n`)), []);
});

test('privileged: only those events make a workflow one, and a comment about them does not', () => {
  const names = (workflows) => privileged(new Map(workflows)).map(([file]) => file);
  const ordinary = '# not pull_request_target\non:\n  pull_request:\n';
  assert.deepEqual(names([['a.yml', ordinary], ['b.yml', 'on: [push, issue_comment]\n'], ['c.yml', workflow('')], ['d.yml', workflow('', 'workflow_run:\n    workflows: [ci]')]]), ['b.yml', 'c.yml', 'd.yml']);
  assert.deepEqual(lintBaseCode(new Map([['a.yml', `${ordinary}jobs:\n  x:\n    steps:\n      - uses: actions/checkout@v7\n`]])), []);
  assert.match(lintBaseCode(new Map())[0], /an empty sample is not a pass/);
});
