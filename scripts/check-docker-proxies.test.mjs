// Tests for scripts/check-docker-proxies.sh's verdicts, without Docker: a COMPOSE command that
// answers from one file per proxy and question and records its arguments. The rule files are the
// checkout's.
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
all="$*"
printf '%s\\n' "$all" >>"$FAKE_DIR/args"
url=\${all#*http://}
case "$all" in
  ps*) cat "$FAKE_DIR/\${all##* }.health" ;;
  logs*) cat "$FAKE_DIR/\${all##* }.log" ;;
  exec*haproxy.cfg) cat "$FAKE_DIR/$3.cfg" ;;
  exec*) cat "$FAKE_DIR/\${url%%:2375*}.answers" ;;
esac
`,
);
chmodSync(compose, 0o755);

// The proxies it checks, each with its client, its rule file and the answers to what the client needs.
const PROXIES = {
  'docker-socket-proxy': {
    client: 'worker-supervisor',
    rules: 'deploy/docker-proxy-runtime/haproxy.cfg.template',
    asks: '/_ping /containers/json /networks /events\\?until=1',
    good: '200 200 200 200 403 403',
  },
  'docker-socket-proxy-images': {
    client: 'worker-supervisor',
    rules: 'deploy/docker-proxy-images/haproxy.cfg.template',
    asks: '/_ping /images/json',
    good: '200 200 403 403',
  },
  'docker-socket-proxy-gate': {
    client: 'gatekeeper-docker',
    rules: 'deploy/docker-proxy-gate/haproxy.cfg.template',
    asks: '/_ping /containers/json',
    good: '200 200 403 403',
  },
  'docker-socket-proxy-collector': {
    client: 'collector-host-inventory',
    rules: 'deploy/docker-proxy-collector/haproxy.cfg.template',
    asks: '/_ping /info /containers/json /images/json /networks /volumes',
    good: '200 200 200 200 200 200 403 403',
  },
};
const names = Object.keys(PROXIES);
const template = (name) => readFileSync(path.join(ROOT, PROXIES[name].rules), 'utf8');
const running = (name) => template(name).replace('${BIND_CONFIG}', ':2375');
// Lines as haproxy writes them: what the client asks, this check's own probes, the Engine's own 403.
const line = (server, times, status, flags, request) =>
  `192.0.2.3:38358 [01/Jan/2027:08:03:58.427] dockerfrontend ${server} ${times} ${status} 0 - - ${flags} 2/2/0/0/0 0/0 "${request} HTTP/1.1"`;
const served = (status, request) =>
  line('dockerbackend/dockersocket', '0/0/0/7/7', status, '----', request);
const refused = (request) => line('dockerfrontend/<NOSRV>', '0/-1/-1/-1/0', 403, 'PR--', request);
const QUIET = [
  served(200, 'GET /_ping'),
  refused('GET /version?nexttime-proxy-check'),
  refused('GET /containers/nexttime-proxy-check/top'),
  served(403, 'POST /containers/abc/restart?t=10'),
];

/** Runs the check with `given` true of the proxy `on`, and all well with the others. */
function check({ on = names[0], health = 'healthy', cfg, log = QUIET, answers, env = {} } = {}) {
  const args = path.join(dir, 'args');
  writeFileSync(args, '');
  for (const name of names) {
    const ill = name === on;
    const say = (what, text) => writeFileSync(path.join(dir, `${name}.${what}`), text);
    say('health', `${ill ? health : 'healthy'}\n`);
    say('cfg', (ill && cfg) || running(name));
    say('log', `${(ill ? log : QUIET).join('\n')}\n`);
    say('answers', `${(ill && answers) || PROXIES[name].good}\n`);
  }
  const run = spawnSync('sh', ['scripts/check-docker-proxies.sh'], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      COMPOSE: compose,
      FAKE_DIR: dir,
      ...env,
    },
    encoding: 'utf8',
  });
  return {
    status: run.status,
    failed: run.stdout.split('\n').filter((l) => l.startsWith('FAIL')),
    out: run.stdout,
    args: readFileSync(args, 'utf8'),
  };
}

test('proxies under the rules of this checkout pass, the earlier probes of this check not counted', () => {
  const r = check();
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(
    r.out.trim().split('\n'),
    Object.entries(PROXIES).flatMap(([name, { client, rules, good }]) => [
      `PASS healthy ${name}`,
      `PASS rules ${name} runs under ${rules}`,
      `PASS probes ${name} from ${client}: ${good}`,
      `PASS log ${name} refused=0`,
    ]),
  );
  for (const [name, { client, asks }] of Object.entries(PROXIES)) {
    assert.match(r.args, new RegExp(`^logs --no-color --no-log-prefix ${name}$`, 'm'));
    assert.match(r.args, new RegExp(`^exec -T ${client} node `, 'm'));
    // Only reads, and the two it expects refused are harmless under any rules.
    const probes = `http://${name}:2375 ${asks} /version\\?\\S+ /containers/\\S+/top`;
    assert.match(r.args, new RegExp(`${probes}$`, 'm'));
  }
  assert.doesNotMatch(r.args, /POST|method/);
});

test('LOGS_SINCE narrows the log read', () => {
  const r = check({ env: { LOGS_SINCE: '2027-01-01T08:00:00Z' } });
  const read =
    /^logs --no-color --no-log-prefix --since 2027-01-01T08:00:00Z docker-socket-proxy/gm;
  assert.equal(r.args.match(read)?.length, names.length);
});

for (const on of names) {
  const { good } = PROXIES[on];
  const needed = good.replace(' 403 403', '');
  for (const [what, given, says] of [
    ['it is not healthy', { health: 'unhealthy' }, `healthy ${on} is 'unhealthy'`],
    ['it is not running', { health: '' }, `healthy ${on} is 'not running'`],
    [
      'it runs under other rules',
      { cfg: `${running(on)}# more\n` },
      `rules ${on} does not run under`,
    ],
    [
      'it listens elsewhere',
      { cfg: template(on).replace('${BIND_CONFIG}', '[::]:2375 v4v6') },
      `rules ${on} does not run under`,
    ],
    [
      'it refused a request of somebody',
      // Also one that only carries the name of this check.
      {
        log: [
          ...QUIET,
          refused('GET /plugins'),
          refused('POST /containers/prune?name=nexttime-proxy-check'),
        ],
      },
      `log ${on} refused=2 `,
    ],
    [
      'its log does not show what it has just refused',
      { log: [served(200, 'GET /_ping')] },
      `log ${on}: the two probes it has to refuse are not in its log`,
    ],
    [
      'it lets through what the rules do not name',
      { answers: `${needed} 200 404` },
      `probes ${on} from ${PROXIES[on].client}: '${needed} 200 404', expected '${good}'`,
    ],
    [
      'its client is refused',
      { answers: good.replace('200 200', '200 403') },
      `probes ${on} from ${PROXIES[on].client}: '200 403 `,
    ],
    [
      'nothing answers',
      { answers: 'no answer: ECONNREFUSED' },
      `probes ${on} from ${PROXIES[on].client}: 'no answer: ECONNREFUSED'`,
    ],
  ]) {
    test(`${on}: fails when ${what}`, () => {
      const r = check({ on, ...given });
      assert.equal(r.status, 1, r.out);
      assert.equal(r.failed.length, 1, r.out);
      assert.ok(r.failed[0].startsWith(`FAIL ${says}`), r.failed[0]);
    });
  }
}

test('fails on everything when compose itself fails, never a vacuous pass', () => {
  const r = check({ env: { COMPOSE: 'false' } });
  assert.equal(r.status, 1);
  assert.equal(r.failed.length, 4 * names.length, r.out);
});
