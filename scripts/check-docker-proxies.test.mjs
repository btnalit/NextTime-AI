// Tests for scripts/check-docker-proxies.sh's verdicts, without Docker: a COMPOSE command that
// answers from the environment and records its arguments. The rule file is the checkout's.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const dir = mkdtempSync(path.join(tmpdir(), 'check-docker-proxies-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const compose = path.join(dir, 'compose');
writeFileSync(
  compose,
  `#!/bin/sh
printf '%s\\n' "$*" >>"$FAKE_ARGS"
case "$*" in
  ps*) printf '%s\\n' "$FAKE_HEALTH" ;;
  exec*haproxy.cfg) cat "$FAKE_CFG" ;;
  logs*) cat "$FAKE_LOG" ;;
  exec*node*) printf '%s\\n' "$FAKE_ANSWERS" ;;
esac
`,
);
chmodSync(compose, 0o755);

const template = readFileSync(
  path.join(ROOT, 'deploy/docker-proxy-gate/haproxy.cfg.template'),
  'utf8',
);
const RUNNING = template.replace('${BIND_CONFIG}', ':2375');
// Lines as haproxy writes them: what the gate asks, this check's own probes, the Engine's own 403.
const line = (server, times, status, flags, request) =>
  `172.18.0.3:38358 [01/Jan/2027:08:03:58.427] dockerfrontend ${server} ${times} ${status} 0 - - ${flags} 2/2/0/0/0 0/0 "${request} HTTP/1.1"`;
const served = (status, request) =>
  line('dockerbackend/dockersocket', '0/0/0/7/7', status, '----', request);
const refused = (request) => line('dockerfrontend/<NOSRV>', '0/-1/-1/-1/0', 403, 'PR--', request);
const QUIET = [
  served(200, 'GET /_ping'),
  refused('GET /version?nexttime-proxy-check'),
  refused('GET /containers/nexttime-proxy-check/top'),
  served(403, 'POST /containers/abc/restart?t=10'),
];

function check({ health = 'healthy', cfg = RUNNING, log = QUIET, answers, env = {} } = {}) {
  const at = (name) => path.join(dir, name);
  writeFileSync(at('cfg'), cfg);
  writeFileSync(at('log'), `${log.join('\n')}\n`);
  writeFileSync(at('args'), '');
  const run = spawnSync('sh', ['scripts/check-docker-proxies.sh'], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      COMPOSE: compose,
      FAKE_ARGS: at('args'),
      FAKE_HEALTH: health,
      FAKE_CFG: at('cfg'),
      FAKE_LOG: at('log'),
      FAKE_ANSWERS: answers ?? '200 200 403 403',
      ...env,
    },
    encoding: 'utf8',
  });
  return {
    status: run.status,
    failed: run.stdout.split('\n').filter((l) => l.startsWith('FAIL')),
    out: run.stdout,
    args: readFileSync(at('args'), 'utf8'),
  };
}

test('a proxy under the rules of this checkout passes, its own earlier probes not counted', () => {
  const r = check();
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.out.trim().split('\n'), [
    'PASS healthy docker-socket-proxy-gate',
    'PASS rules docker-socket-proxy-gate runs under deploy/docker-proxy-gate/haproxy.cfg.template',
    'PASS log docker-socket-proxy-gate refused=0',
    'PASS probes docker-socket-proxy-gate from gatekeeper-docker: 200 200 403 403',
  ]);
  assert.match(r.args, /^logs --no-color --no-log-prefix docker-socket-proxy-gate$/m);
  // Only reads, and the two it expects refused are harmless under any rules.
  assert.match(r.args, / \/_ping \/containers\/json \/version\?\S+ \/containers\/\S+\/top$/m);
  assert.doesNotMatch(r.args, /POST|method/);
});

test('LOGS_SINCE narrows the log read', () => {
  const r = check({ env: { LOGS_SINCE: '2027-01-01T08:00:00Z' } });
  assert.match(
    r.args,
    /^logs --no-color --no-log-prefix --since 2027-01-01T08:00:00Z docker-socket-proxy-gate$/m,
  );
});

for (const [what, given, says] of [
  ['it is not healthy', { health: 'unhealthy' }, /^FAIL healthy .* is 'unhealthy'/],
  ['it is not running', { health: '' }, /^FAIL healthy .* is 'not running'/],
  ['it runs under other rules', { cfg: `${RUNNING}# more\n` }, /^FAIL rules .* does not run under/],
  [
    'it listens elsewhere',
    { cfg: template.replace('${BIND_CONFIG}', '[::]:2375 v4v6') },
    /^FAIL rules .* does not run under/,
  ],
  [
    'it refused a request of somebody',
    { log: [...QUIET, refused('GET /info'), refused('POST /containers/create')] },
    /^FAIL log .* refused=2 /,
  ],
  [
    'it lets through what the rules do not name',
    { answers: '200 200 200 404' },
    /^FAIL probes .*: '200 200 200 404', expected '200 200 403 403'/,
  ],
  ['the gate is refused', { answers: '200 403 403 403' }, /^FAIL probes .*: '200 403 403 403'/],
  [
    'nothing answers',
    { answers: 'no answer: ECONNREFUSED' },
    /^FAIL probes .*: 'no answer: ECONNREFUSED'/,
  ],
]) {
  test(`fails when ${what}`, () => {
    const r = check(given);
    assert.equal(r.status, 1, r.out);
    assert.equal(r.failed.length, 1, r.out);
    assert.match(r.failed[0], says);
  });
}

test('fails on everything when compose itself fails, never a vacuous pass', () => {
  const r = check({ env: { COMPOSE: 'false' } });
  assert.equal(r.status, 1);
  assert.equal(r.failed.length, 4, r.out);
});
