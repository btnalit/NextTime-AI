// Tests for scripts/local-stack.mjs and scripts/local-shot.mjs: that the steps they borrow from
// e2e.yml are still there, what a patched Dockerfile looks like, and where they refuse to run.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { parseArgs, shotName } from './local-shot.mjs';
import {
  BUILD_STEP,
  FIRST_STEP,
  LAST_STEP,
  REFRESH_STEPS,
  REPO,
  SKIPPED_STEPS,
  STATE,
  SUBNETS,
  WORKFLOW,
  masked,
  parseEnv,
  patchDockerfile,
  refusal,
  setupSteps,
  stackJobSteps,
  withSubnets,
} from './local-stack.mjs';

const workflow = () => parse(readFileSync(join(REPO, WORKFLOW), 'utf8'));

test('the setup steps are e2e.yml’s own, from the first to the last, without the skipped ones', () => {
  const names = setupSteps(workflow()).map((step) => step.name);
  assert.equal(names[0], FIRST_STEP);
  assert.equal(names.at(-1), LAST_STEP);
  assert.ok(names.includes(BUILD_STEP));
  assert.ok(REFRESH_STEPS.every((name) => names.includes(name)));
  assert.ok(SKIPPED_STEPS.every((name) => !names.includes(name)));
});

test('the last setup step is the one right before the suite', () => {
  const steps = stackJobSteps(workflow()).map((step) => step.name);
  assert.equal(steps[steps.indexOf(LAST_STEP) + 1], 'Run web e2e');
});

test('a renamed step, or one that needs GitHub, is an error and not a stack without it', () => {
  const renamed = workflow();
  stackJobSteps(renamed).find((step) => step.name === 'Start postgres').name = 'Start the database';
  assert.throws(() => setupSteps(renamed), /no step "Start postgres"/);
  const conditional = workflow();
  stackJobSteps(conditional).find((step) => step.name === 'Start postgres').run = 'echo ${{ github.sha }}';
  assert.throws(() => setupSteps(conditional), /needs GitHub/);
});

test('every stage that starts from a registry image trusts the CA, a stage built on another does not repeat it', () => {
  const patched = patchDockerfile(
    'ARG X=0\nFROM ghcr.io/a/node@sha256:1 AS build\nRUN a\nFROM scratch AS src-0\nCOPY b /out\nFROM build AS src-1\nFROM src-${X} AS src\nFROM ghcr.io/a/caddy@sha256:2\nCOPY --from=src /out /srv\n',
  );
  const trusting = patched.split('\n').filter((line, i, all) => /^COPY --from=localca/.test(all[i + 1] ?? ''));
  assert.deepEqual(trusting, ['FROM ghcr.io/a/node@sha256:1 AS build', 'FROM ghcr.io/a/caddy@sha256:2']);
  assert.match(patched, /^ARG X=0$/m);
});

test('the kernel image’s real Dockerfile gets the CA before its first pnpm fetch', () => {
  const patched = patchDockerfile(readFileSync(join(REPO, 'packages/kernel/Dockerfile'), 'utf8'));
  assert.ok(patched.indexOf('NODE_EXTRA_CA_CERTS') > 0);
  assert.ok(patched.indexOf('NODE_EXTRA_CA_CERTS') < patched.indexOf('pnpm fetch'));
});

test('$GITHUB_ENV lines: the last value wins, `=` stays in a value, a heredoc is refused', () => {
  assert.deepEqual(parseEnv('A=1\nB=x=y\nA=2\n'), { A: '2', B: 'x=y' });
  assert.throws(() => parseEnv('A<<EOF\nx\nEOF\n'), /unsupported/);
});

test('a masked value is in neither the log nor the failure output', () => {
  assert.equal(masked('::add-mask::s3cret\nkey is s3cret\nok\n'), 'key is ***\nok\n');
});

test('it refuses outside a cloud session, over someone’s .env, and over containers it did not start', () => {
  const cloud = { CLAUDE_CODE_REMOTE: 'true' };
  const ours = `TZ=UTC\nNEXTTIME_DATA=${STATE}/tmp/nexttime-data\n`;
  const free = { env: cloud, dotEnv: null, ready: false, containers: 0, owner: null };
  assert.equal(refusal(free), null);
  assert.equal(refusal({ ...free, dotEnv: ours, ready: true, containers: 7 }), null);
  assert.equal(refusal({ ...free, dotEnv: ours, containers: 3 }), null, 'a first `up` that stopped halfway');
  assert.match(refusal({ ...free, env: {} }), /not a cloud session/);
  assert.match(refusal({ ...free, env: {}, dotEnv: ours, ready: true }), /not a cloud session/);
  assert.match(refusal({ ...free, dotEnv: 'NEXTTIME_DATA=/srv/data\n' }), /did not write/);
  assert.match(refusal({ ...free, containers: 2 }), /did not start/);
  assert.match(refusal({ ...free, ready: true, owner: '/work/other' }), /another checkout: use it from \/work\/other/);
});

test('local-shot: arguments, and one file name per route and variant', () => {
  assert.deepEqual(parseArgs(['/tmp/a', '--as', 'admin', '#/platform/overview']), {
    out: '/tmp/a',
    as: 'admin',
    lang: 'zh',
    routes: ['#/platform/overview'],
  });
  assert.throws(() => parseArgs(['/tmp/a']), /usage/);
  assert.throws(() => parseArgs(['#/work/goals']), /usage/);
  assert.throws(() => parseArgs(['/tmp/a', '--as', 'bob', '#/x']), /--as takes owner or admin or operator/);
  assert.equal(shotName('#/work/graph?q=a', 'dark', 390), 'work-graph-q-a-dark-390.png');
});

test('the stack’s networks leave the container’s DNS server alone', () => {
  const template = readFileSync(join(REPO, 'deploy/ci/env.ci.template'), 'utf8');
  const env = withSubnets(template, 'nameserver 203.0.113.53\n');
  for (const [key, subnet] of Object.entries(SUBNETS)) assert.match(env, new RegExp(`^${key}=${subnet}$`, 'm'));
  assert.throws(() => withSubnets(template, 'nameserver 198.51.100.53\n'), /DNS server is inside/);
  assert.throws(() => withSubnets('A=1\n', ''), /has no NEXTTIME_SUBNET_CONTROL/);
});
