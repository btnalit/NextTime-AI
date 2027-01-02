// Tests for scripts/ci-plan.mjs, and for the two workflows that use it: a job may skip only when
// the plan says so, and must then have a checkout that holds nothing but the files it lists.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { INPUTS, baseOf, jobTexts, matching, patternsOf, plan } from './ci-plan.mjs';
import { REVIEW_MAP, route } from './review-route.mjs';

const ROOT = join(import.meta.dirname, '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');
const inputs = JSON.parse(read(INPUTS));
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0').filter(Boolean);
const text = Object.fromEntries(Object.keys(inputs.workflows).map((w) => [w, read(`.github/workflows/${w}`)]));

/** The jobs of both workflows that run for a change to `changed`. */
function runs(changed, { whole, edit = {} } = {}) {
  return Object.keys(inputs.workflows).flatMap((workflow) => {
    const after = edit[workflow]?.(text[workflow]) ?? text[workflow];
    const result = plan({ inputs, workflow, changed, before: text[workflow], after, whole });
    return Object.keys(result).filter((job) => result[job].run);
  });
}
const ALL = ['quality', 'test-kernel', 'test-web', 'test-packages', 'redaction', 'docker-proxy', 'test', 'web-e2e-part', 'web-e2e'];

test('documentation runs nothing: docs/, top-level *.md, any README.md, .github/*.md', () => {
  const docs = ['docs/STATUS.md', 'docs/img/a.png', 'CHANGELOG.md', 'packages/web/README.md', '.github/PULL_REQUEST_TEMPLATE.md'];
  assert.deepEqual(runs(docs), []);
  // The same on main, compared with the last green push, and on a pull request against another branch.
  assert.deepEqual(runs(docs, { whole: 'differs from the last green push' }), []);
});

test('docs/contracts/ and any other .md are code', () => {
  assert.deepEqual(runs(['docs/contracts/events.json']), ['quality']);
  assert.ok(runs(['ontology/skills/a/SKILL.md']).includes('test-kernel'));
  assert.ok(runs(['deploy/worker-runtime/default-system-prompt.md']).includes('test-packages'));
});

test('a job runs when one of its files changes, and only then', () => {
  assert.deepEqual(runs(['packages/web/src/App.tsx']), ['quality', 'test-web', 'test', 'web-e2e-part', 'web-e2e']);
  assert.deepEqual(runs(['packages/kernel/src/index.test.ts']), ['quality', 'test-kernel', 'test']);
  assert.deepEqual(runs(['packages/web/e2e/chat.spec.ts']), ['quality', 'web-e2e-part', 'web-e2e']);
  assert.deepEqual(runs(['packages/kernel/src/index.ts']), ['quality', 'test-kernel', 'test', 'web-e2e-part', 'web-e2e']);
  assert.deepEqual(runs(['packages/platform-extension/src/index.ts']), ['quality', 'test-packages', 'test']);
  assert.deepEqual(runs(['scripts/loop-health.mjs']), ['quality']);
  // A client is held against its proxy's rules in its own package, the image against them in docker-proxy.
  for (const proxy of ['runtime', 'images', 'gate', 'collector'])
    assert.deepEqual(runs([`deploy/docker-proxy-${proxy}/haproxy.cfg.template`]), ['quality', 'test-packages', 'docker-proxy', 'test']);
  assert.deepEqual(runs(['packages/shared/src/index.ts']), ALL.filter((j) => j !== 'docker-proxy'));
  // A file nobody lists still goes through quality.
  assert.deepEqual(runs(['some/new/file.ts']), ['quality']);
});

test('every job runs for what they all read, and for a release', () => {
  for (const file of ['pnpm-lock.yaml', 'package.json', INPUTS, 'scripts/ci-plan.mjs', '.release-please-manifest.json']) {
    assert.deepEqual(runs([file]), ALL, file);
  }
  // A release has the whole repository; a change to the lists is still held to them.
  const files = (changed) => plan({ inputs, workflow: 'ci.yml', changed, before: '', after: '' })['test-kernel'].files;
  assert.deepEqual(files(['.release-please-manifest.json', 'package.json']), []);
  assert.ok(files([INPUTS]).includes('/packages/kernel/'));
});

test('a workflow change runs the jobs it changes', () => {
  const ci = ['.github/workflows/ci.yml'];
  const swap = (from, to, workflow = 'ci.yml') => ({ [workflow]: (t) => { assert.ok(t.includes(from), from); return t.replace(from, to); } });
  assert.deepEqual(runs(ci, { edit: swap('      - name: Lint\n', '      - name: One more\n        run: node x.mjs\n\n      - name: Lint\n') }), ['quality']);
  assert.deepEqual(runs(ci, { edit: swap('run: pnpm --filter @nexttime/web test', 'run: "true"') }), ['quality', 'test-web', 'test']);
  assert.deepEqual(runs(ci, { edit: swap('permissions:\n  contents: read\n', 'permissions: {}\n') }), ALL.slice(0, 7));
  assert.deepEqual(runs(ci, { edit: swap('run: node scripts/ci-plan.mjs ci.yml', 'run: "true"') }), ALL.slice(0, 7));
  // A summary runs only with its parts: a change to it runs them, or it would pass as skipped.
  assert.deepEqual(runs(ci, { edit: swap('    name: test\n', '    name: test\n    env: {}\n') }), ALL.filter((j) => !['redaction', 'web-e2e-part', 'web-e2e'].includes(j)));
  assert.deepEqual(runs(['.github/workflows/e2e.yml'], { edit: swap('test "$PARTS" = success', 'true', 'e2e.yml') }), ['quality', 'web-e2e-part', 'web-e2e']);
  // Comments between the jobs are nobody's.
  assert.deepEqual(runs(ci, { edit: swap('\n  quality:\n', '\n  # A remark.\n  quality:\n') }), ['quality']);
});

test('main and anything unknown run it all, on the whole repository', () => {
  assert.deepEqual(runs(['scripts/loop-health.mjs'], { whole: 'differs from the last green push' }), ALL);
  assert.deepEqual(runs([], { whole: 'no changed files' }), ALL);
  assert.deepEqual(plan({ inputs, workflow: 'ci.yml', changed: ['a.ts'], whole: 'x' })['test-kernel'].files, []);
});

test('what a run is compared with', () => {
  const sha = 'a'.repeat(40);
  const calls = [];
  const git = (args) => { calls.push(args.join(' ')); return ''; };
  const api = (body) => () => JSON.stringify(body);
  const pr = { EVENT_NAME: 'pull_request', BASE_REF: 'main', DEFAULT_BRANCH: 'main' };
  assert.deepEqual(baseOf(pr, git), { base: 'HEAD^1' });
  assert.match(baseOf({ ...pr, BASE_REF: 'other' }, git).whole, /against other/);
  assert.throws(() => baseOf(pr, () => { throw new Error('not a merge commit'); }));
  assert.match(baseOf({ EVENT_NAME: 'workflow_dispatch' }, git).whole, /workflow_dispatch/);
  // main: the last push that was green, not the commit before this one.
  const push = { EVENT_NAME: 'push', DEFAULT_BRANCH: 'main', WORKFLOW: 'ci.yml', GITHUB_REPOSITORY: 'o/r' };
  assert.equal(baseOf(push, git, api({ workflow_runs: [{ head_sha: sha }] })).base, sha);
  assert.ok(calls.at(-1).endsWith(`origin ${sha}`));
  assert.deepEqual(Object.keys(baseOf(push, git, api({ workflow_runs: [] }))), ['whole']);
  // GitHub not answering is no reason for a red main.
  const down = () => { throw new Error('HTTP 502'); };
  assert.deepEqual(Object.keys(baseOf(push, git, down)), ['whole']);
  assert.deepEqual(Object.keys(baseOf(push, down, api({ workflow_runs: [{ head_sha: sha }] }))), ['whole']);
});

test('the jobs of a workflow are read apart', () => {
  const { head, jobs } = jobTexts('on: push\njobs:\n  # about a\n  a:\n    x: 1\n\n  b-2:\n    y: 2\n');
  assert.equal(head, 'on: push\njobs:\n');
  assert.deepEqual(jobs, { a: '  a:\n    x: 1\n', 'b-2': '  b-2:\n    y: 2\n' });
  for (const w of Object.keys(text)) assert.deepEqual(Object.keys(jobTexts(text[w]).jobs), Object.keys(parse(text[w]).jobs));
});

test('every pattern still takes in a file', () => {
  const lists = [inputs.code, inputs.everyJob, inputs.whole, ...Object.values(inputs.workflows).flatMap((w) => Object.values(w.jobs).map((j) => j.reads ?? []))];
  for (const p of new Set(lists.flat())) assert.ok(matching([p.replace(/^!/, '')], tracked).length > 0, `${p} matches no file`);
});

test('each planned job skips on the plan alone, and checks out only what it lists', () => {
  for (const [workflow, { jobs, sums }] of Object.entries(inputs.workflows)) {
    const wf = parse(text[workflow]);
    const planned = { ...jobs, ...sums };
    // Any other job of the workflow runs always.
    for (const [name, job] of Object.entries(wf.jobs)) {
      if (!(name in planned)) assert.equal(job.if, undefined, `${workflow} ${name} has a condition but is not in ${INPUTS}`);
    }
    for (const name of Object.keys(planned)) {
      assert.equal(wf.jobs[name].if, `\${{ !cancelled() && needs.changes.outputs.${name} != 'false' }}`, name);
      assert.equal(wf.jobs.changes.outputs[name], `\${{ steps.plan.outputs.${name} }}`, name);
    }
    for (const [name, job] of Object.entries(jobs)) {
      if (job.reads === undefined) continue;
      const checkouts = wf.jobs[name].steps.filter((s) => s.uses?.startsWith('actions/checkout@'));
      assert.equal(checkouts.length, 1, name);
      assert.equal(checkouts[0].with['sparse-checkout'], `\${{ needs.changes.outputs.${name}-files }}`, name);
      assert.equal(checkouts[0].with['sparse-checkout-cone-mode'], false, name);
      assert.equal(wf.jobs.changes.outputs[`${name}-files`], `\${{ steps.plan.outputs.${name}-files }}`, name);
    }
    for (const [name, parts] of Object.entries(sums)) assert.deepEqual(wf.jobs[name].needs, ['changes', ...parts], name);
  }
});

test('`test` passes only when each part passed, or was skipped by the plan', () => {
  const { run } = parse(text['ci.yml']).jobs.test.steps[0];
  const sum = (KERNEL, WEB, PACKAGES, PROXY = 'true success') => {
    try {
      execFileSync('bash', ['-e', '-c', run], { env: { PATH: process.env.PATH, KERNEL, WEB, PACKAGES, PROXY }, stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  };
  assert.ok(sum('true success', 'true success', 'true success'));
  assert.ok(sum('false skipped', 'true success', 'false skipped'));
  assert.ok(sum(' success', ' success', ' success')); // the plan failed: everything ran
  for (const bad of ['true failure', 'true cancelled', 'true skipped', ' skipped', 'false failure', 'false ']) {
    assert.ok(!sum(bad, 'true success', 'true success'), bad);
    assert.ok(!sum('false skipped', 'false skipped', bad), bad);
    assert.ok(!sum('false skipped', 'false skipped', 'false skipped', bad), bad);
  }
});

test('pr-gate asks for a green web-e2e where the ux seat reviews: those files are in its list', () => {
  const map = JSON.parse(read(REVIEW_MAP));
  const code = matching(inputs.code, tracked);
  const ux = code.filter((f) => route(map, [f]).seats.includes('ux'));
  const list = patternsOf(inputs, inputs.workflows['e2e.yml'].jobs['web-e2e-part']);
  const seen = new Set(matching(list, ux));
  const missing = ux.filter((f) => !seen.has(f));
  assert.deepEqual(missing, []);
});
