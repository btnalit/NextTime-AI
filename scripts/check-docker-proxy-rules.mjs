#!/usr/bin/env node
// Runs every docker-socket-proxy of docker-compose.yml, each under its rule file (legacies 1164,
// 1281), from the image compose pins, with the settings compose gives it, and sends it requests:
//
//   1. in front of a stand-in for the Docker Engine that only records what reaches it: every line of
//      the requests.txt beside the rule file, and a few that one line cannot say (a second request on
//      a connection, a body, HTTP/2, an Upgrade header). What must pass arrives as it was sent; what
//      must not is a 403 and does not arrive;
//   2. in front of this machine's Docker Engine: only requests that pass, on a throwaway container
//      made here. Its answers come back whole. Nothing that is refused is sent to a real Engine.
//
// Usage: node scripts/check-docker-proxy-rules.mjs        (needs docker, and `pnpm install` for yaml)
// CI runs it in ci.yml's docker-proxy job; docker-compose.yml's stack is neither needed nor touched.
// Not for a host in use: there, scripts/check-docker-proxies.sh asks the running proxy.
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parse } from 'yaml';

const ROOT = path.join(import.meta.dirname, '..');
const SOCKET = '/var/run/docker.sock';
const TEMPLATE = '/usr/local/etc/haproxy/haproxy.cfg.template';
const NAME = `docker-proxy-check-${process.pid}`;
const WAIT_MS = 15_000;

const docker = (args, how = {}) =>
  execFileSync('docker', args, { encoding: 'utf8', timeout: 60_000, ...how }).trim();
const started = new Set();
const removeAll = () => {
  for (const name of started) spawnSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore' });
  started.clear();
};

let failures = 0;
const check = (ok, what) => {
  if (ok) return true;
  failures += 1;
  console.error(`FAIL ${what}`);
  return false;
};

/** The proxies with a rule file: `{ name, service, rules, requests }`, paths from the checkout. */
function proxies() {
  const compose = parse(readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8'), {
    merge: true,
  });
  return Object.entries(compose.services).flatMap(([name, service]) => {
    const mount = (service.volumes ?? []).find((v) => v.target === TEMPLATE);
    if (!mount) return [];
    return [
      {
        name,
        service,
        rules: mount.source,
        requests: path.join(path.dirname(mount.source), 'requests.txt'),
      },
    ];
  });
}

/** `[{ word, method, target }]` of a requests.txt. */
function requestTable(text) {
  return text
    .split('\n')
    .filter((line) => line.trim() !== '' && !line.startsWith('#'))
    .map((line) => {
      const [, word, method, target] = /^(allow|deny) ([A-Z]+) (\S+)$/.exec(line) ?? [];
      if (word === undefined) throw new Error(`requests.txt: cannot read "${line}"`);
      return { word, method, target };
    });
}

/** Starts the proxy as compose does, its Docker socket being `socket`; returns its port here. */
async function startProxy({ name, service, rules }, socket, label) {
  const container = `${NAME}-${label}`;
  const args = ['run', '-d', '--name', container, '-p', '127.0.0.1::2375'];
  for (const [key, value] of Object.entries(service.environment ?? {}))
    args.push('-e', `${key}=${value}`);
  if (service.read_only) args.push('--read-only');
  for (const dir of service.tmpfs ?? []) args.push('--tmpfs', dir);
  for (const cap of service.cap_drop ?? []) args.push('--cap-drop', cap);
  for (const opt of service.security_opt ?? []) args.push('--security-opt', opt);
  args.push(
    '-v',
    `${socket}:${SOCKET}:ro`,
    '-v',
    `${path.join(ROOT, rules)}:${TEMPLATE}:ro`,
    service.image,
  );
  started.add(container);
  docker(args);
  const port = Number(docker(['port', container, '2375/tcp']).split('\n')[0].split(':').pop());
  for (let i = 0; ; i += 1) {
    const answer = await send(port, 'GET /_ping').catch(() => undefined);
    if (answer?.status === 200) break;
    if (i === 50)
      throw new Error(
        `${name} did not answer /_ping:\n${docker(['logs', container], { stdio: ['ignore', 'pipe', 'inherit'] })}`,
      );
    await sleep(200);
  }
  // What compose asks it every ten seconds. Not a blocking call: the stand-in that answers is here.
  const [, ...health] = service.healthcheck.test;
  const healthy = await new Promise((resolve) => {
    execFile('docker', ['exec', container, ...health], { timeout: WAIT_MS }, (error) =>
      resolve(error === null),
    );
  });
  check(healthy, `${name}: its healthcheck fails: ${health.join(' ')}`);
  return { port, container };
}

/** Writes `text` on one connection as it is and returns all that comes back until it closes. */
function exchange(port, text) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
    socket.setTimeout(WAIT_MS, () =>
      socket.destroy(
        new Error(`no end of the answer within ${WAIT_MS} ms: ${text.split('\r\n')[0]}`),
      ),
    );
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks)));
    socket.on('error', reject);
  });
}

const requestText = (line, { headers = [], body = '', last = true } = {}) =>
  `${[
    `${line} HTTP/1.1`,
    'Host: docker',
    ...(headers.some((h) => /^(content-length|transfer-encoding):/i.test(h))
      ? []
      : [`Content-Length: ${Buffer.byteLength(body)}`]),
    ...headers,
    ...(last && !headers.some((h) => /^connection:/i.test(h)) ? ['Connection: close'] : []),
  ].join('\r\n')}\r\n\r\n${body}`;

/** One request, its target sent as written: `{ status, body }`. The image's own 403 page is HTTP/1.0. */
async function send(port, line, options) {
  const raw = await exchange(port, requestText(line, options));
  const end = raw.indexOf('\r\n\r\n');
  const head = raw.subarray(0, end).toString('latin1');
  let body = raw.subarray(end + 4);
  if (/^transfer-encoding: *chunked/im.test(head)) {
    const parts = [];
    while (body.length > 0) {
      const at = body.indexOf('\r\n');
      const size = Number.parseInt(body.subarray(0, at).toString('latin1'), 16);
      if (!(size > 0)) break;
      parts.push(body.subarray(at + 2, at + 2 + size));
      body = body.subarray(at + 2 + size + 2);
    }
    body = Buffer.concat(parts);
  }
  return { status: Number(/^HTTP\/1\.[01] (\d{3}) /.exec(head)?.[1]), body };
}

/** The statuses of a few requests on one HTTP/2 connection, opened without an upgrade. */
async function sendHttp2(port, lines) {
  const session = http2.connect(`http://127.0.0.1:${port}`);
  session.setTimeout(WAIT_MS, () => session.destroy(new Error('HTTP/2: no answer')));
  try {
    const statuses = [];
    for (const line of lines) {
      const [method, target] = line.split(' ');
      statuses.push(
        await new Promise((resolve, reject) => {
          session.once('error', reject);
          const stream = session.request({ ':method': method, ':path': target });
          stream.on('response', (headers) => resolve(headers[':status']));
          stream.on('error', reject);
          stream.resume();
        }),
      );
    }
    return statuses;
  } finally {
    session.close();
  }
}

/** The lines of a haproxy configuration before `until`, without indentation, comments, empty lines. */
function linesBefore(text, until) {
  const lines = text.split('\n').map((line) => line.trim());
  const at = lines.indexOf(until);
  return (at === -1 ? lines : lines.slice(0, at)).filter((l) => l !== '' && !l.startsWith('#'));
}

/** What the rule file takes over from the image is what the image has: compare after a new digest. */
function sameAsImage({ name, service, rules }) {
  const own = linesBefore(readFileSync(path.join(ROOT, rules), 'utf8'), 'frontend dockerfrontend');
  const events = 'backend docker-events'; // the image's last before its frontend; not every rule file has it
  const theirs = linesBefore(
    docker(['run', '--rm', '--network', 'none', '--entrypoint', 'cat', service.image, TEMPLATE]),
    own.includes(events) ? 'frontend dockerfrontend' : events,
  );
  check(
    own.length > 0 && own.join('\n') === theirs.join('\n'),
    `${name}: what ${rules} has before its frontend is not the image's own; the image has:\n${theirs.join('\n')}`,
  );
}

/** Part 1: nothing but what the rules name arrives behind the proxy. */
async function againstStandIn(proxy) {
  const dir = mkdtempSync(path.join(tmpdir(), 'docker-proxy-check-'));
  const socket = path.join(dir, 'docker.sock');
  let seen = [];
  const engine = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    req.resume();
    res.end('OK');
  });
  await new Promise((resolve) => engine.listen(socket, resolve));
  chmodSync(socket, 0o666); // the proxy's root has no capability to pass over its mode
  try {
    const { port } = await startProxy(proxy, socket, 'stand-in');
    /** What `act` answers, and what arrived while it ran. */
    const arriving = async (act) => {
      seen = [];
      const answer = await act().catch((error) => `no answer (${error.message})`);
      return { answer, arrived: seen };
    };
    const expect = async (what, act, answer, arrived) => {
      const got = await arriving(act);
      check(
        JSON.stringify([got.answer, got.arrived]) === JSON.stringify([answer, arrived]),
        `${proxy.name}: ${what}: answered ${JSON.stringify(got.answer)} and ${JSON.stringify(got.arrived)} arrived, expected ${JSON.stringify(answer)} and ${JSON.stringify(arrived)}`,
      );
    };
    const status = (line, options) => async () => (await send(port, line, options)).status;

    const table = requestTable(readFileSync(path.join(ROOT, proxy.requests), 'utf8'));
    for (const { word, method, target } of table) {
      const line = `${method} ${target}`;
      await expect(
        line,
        status(line),
        word === 'allow' ? 200 : 403,
        word === 'allow' ? [line] : [],
      );
    }
    const count = (word) => table.filter((row) => row.word === word).length;
    check(
      count('allow') > 0 && count('deny') > 0,
      `${proxy.name}: ${proxy.requests} lists nothing to allow or nothing to deny`,
    );

    // What a line of the table cannot say, with one request that passes and ones that do not.
    const ping = 'GET /_ping';
    const refused = 'GET /version';
    const build = 'POST /build';
    const change = table.find((row) => row.word === 'allow' && row.method === 'POST');
    const pass = change ? `${change.method} ${change.target}` : ping;
    const inside = requestText(build);
    const statuses = (text) => async () =>
      [...(await exchange(port, text)).toString('latin1').matchAll(/HTTP\/1\.[01] (\d{3}) /g)].map(
        (m) => Number(m[1]),
      );
    await expect(
      'a second request on the same connection',
      statuses(requestText(ping, { last: false }) + requestText(refused)),
      [200, 403],
      [ping],
    );
    await expect('a body that holds another request', status(pass, { body: inside }), 200, [pass]);
    await expect(
      'a refused request with a body',
      status(build, { body: '{"Image":"x"}' }),
      403,
      [],
    );
    await expect(
      'a body longer than it is said to be',
      statuses(`${requestText(pass, { headers: ['Content-Length: 0'], last: false })}${inside}`),
      [200, 403],
      [pass],
    );
    // Two lengths at once: haproxy keeps the chunks and drops the other. One request, never two.
    await expect(
      'a body with two lengths',
      status(pass, {
        headers: ['Content-Length: 5', 'Transfer-Encoding: chunked'],
        body: '0\r\n\r\n',
      }),
      200,
      [pass],
    );
    await expect('HTTP/2', () => sendHttp2(port, [ping, refused, build]), [200, 403, 403], [ping]);
    for (const to of ['h2c', 'tcp', 'websocket']) {
      const headers = [
        'Connection: Upgrade',
        `Upgrade: ${to}`,
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==',
      ];
      await expect(`a refused request with Upgrade: ${to}`, status(refused, { headers }), 403, []);
    }
    if (failures === 0)
      console.log(
        `PASS ${proxy.name} rules: ${count('allow')} requests arrived as they were sent, ${count('deny')} were refused; so were the ones beside the table`,
      );
  } finally {
    engine.closeAllConnections();
    engine.close();
    removeAll();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Part 2, the docker gate's: its seven requests on a container made here. */
async function gateOnEngine(port, image) {
  const label = `nexttime.docker-proxy-check=${NAME}`;
  const target = `${NAME}-target`;
  started.add(target);
  const line = 'one line of a log';
  const id = docker([
    ...[
      'run',
      '-d',
      '--name',
      target,
      '--label',
      label,
      '--network',
      'none',
      '--stop-signal',
      'TERM',
    ],
    ...[
      '--entrypoint',
      'sh',
      image,
      '-c',
      `trap 'exit 0' TERM; echo '${line}'; while :; do sleep 0.1; done`,
    ],
  ]);
  const running = () => docker(['inspect', '-f', '{{.State.Running}}', id]) === 'true';
  const startedAt = () => docker(['inspect', '-f', '{{.State.StartedAt}}', id]);
  const json = async (request) => {
    const { status, body } = await send(port, request);
    return status === 200 ? JSON.parse(body.toString('utf8')) : `status ${status}`;
  };
  const filters = encodeURIComponent(JSON.stringify({ label: [label] }));
  const list = await json(`GET /containers/json?all=true&filters=${filters}`);
  check(
    Array.isArray(list) && list.length === 1 && list[0].Id === id,
    'the list of containers does not hold the one asked for',
  );
  check(
    (await json(`GET /containers/${target}/json`)).Id === id,
    'a container cannot be read by its name',
  );
  // The Engine frames stdout: a byte for the stream, three zeros, four for the length.
  const logs = await send(port, `GET /containers/${id}/logs?stdout=true&stderr=true&tail=10`);
  const frame = Buffer.concat([
    Buffer.from([1, 0, 0, 0, 0, 0, 0, line.length + 1]),
    Buffer.from(`${line}\n`),
  ]);
  check(
    logs.status === 200 && logs.body.equals(frame),
    `the log came back as ${logs.status} ${JSON.stringify(logs.body.toString('latin1'))}`,
  );
  const before = startedAt();
  const post = async (verb, expected, after) => {
    const { status } = await send(port, `POST /containers/${id}/${verb}`);
    check(
      status === expected && running() === after,
      `${verb}: answered ${status}, expected ${expected}; running: ${running()}, expected ${after}`,
    );
  };
  await post('restart?t=5', 204, true);
  check(startedAt() !== before, 'the container did not restart');
  await post('stop?t=5', 204, false);
  await post('stop', 304, false);
  await post('start', 204, true);
  await post('start', 304, true);
  check(
    (await send(port, `GET /containers/${NAME}-nobody/json`)).status === 404,
    "the Engine's 404 did not come back",
  );
  return 'list, inspect, log, restart, stop and start of a container made for it, with the 204, 304 and 404 of the Engine';
}

/** Part 2, the host inventory collector's: its six requests, against what the docker command says. */
async function collectorOnEngine(port, image) {
  const target = `${NAME}-target`;
  started.add(target);
  // `-v /data`: a volume of its own, removed with it.
  const id = docker([
    'run',
    '-d',
    '--name',
    target,
    '--network',
    'none',
    '-v',
    '/data',
    '--entrypoint',
    'sleep',
    image,
    '60',
  ]);
  const volume = docker(['inspect', '-f', '{{(index .Mounts 0).Name}}', id]);
  const json = async (target) => {
    const { status, body } = await send(port, `GET ${target}`);
    return status === 200 ? JSON.parse(body.toString('utf8')) : `status ${status}`;
  };
  const holds = (what, list, has) =>
    check(
      Array.isArray(list) && list.some(has),
      `the list of ${what} does not hold the one asked for`,
    );
  check(
    (await json('/info')).Name === docker(['info', '-f', '{{.Name}}']),
    "the Engine's name did not come back",
  );
  holds('containers', await json('/containers/json?all=true'), (c) => c.Id === id);
  const used = docker(['inspect', '-f', '{{.Image}}', id]);
  holds('images', await json('/images/json'), (i) => i.Id === used);
  const none = docker(['network', 'inspect', '-f', '{{.Id}}', 'none']);
  holds('networks', await json('/networks'), (n) => n.Id === none);
  holds('volumes', (await json('/volumes')).Volumes, (v) => v.Name === volume);
  return 'its name, and the lists of containers, images, networks and volumes, each with the one it has to hold';
}

/** Part 2, the one agent-host and worker-supervisor share: the life of a container as they ask it. */
async function runtimeOnEngine(port, image) {
  const label = `nexttime.docker-proxy-check=${NAME}`;
  const target = `${NAME}-target`;
  started.add(target);
  const json = async (request, expected = 200, body) => {
    const headers = body === undefined ? [] : ['Content-Type: application/json'];
    const answer = await send(port, request, { headers, body });
    return answer.status === expected
      ? JSON.parse(answer.body.toString('utf8'))
      : `status ${answer.status}: ${answer.body}`;
  };
  const answers = async (request, expected) => {
    const { status } = await send(port, request);
    check(status === expected, `${request}: answered ${status}, expected ${expected}`);
  };
  const filters = (given) => encodeURIComponent(JSON.stringify(given));
  // Two subscriptions, as worker-supervisor's: the events of one label. One is read to its end, the
  // other dropped, as a supervisor that goes away drops it.
  const since = Math.floor(Date.now() / 1000);
  const events = `GET /events?filters=${filters({ type: ['container'], event: ['die', 'destroy'], label: [label] })}`;
  const stream = net.connect(port, '127.0.0.1', () =>
    stream.write(requestText(events, { headers: ['Connection: keep-alive'] })),
  );
  let heard = '';
  stream.on('data', (chunk) => {
    heard += chunk.toString('utf8');
  });
  stream.on('error', (error) => check(false, `the stream of events broke: ${error.message}`));

  const [key, value] = label.split('=');
  const made = await json(
    `POST /containers/create?name=${target}`,
    201,
    JSON.stringify({
      Image: image,
      Entrypoint: ['cat'],
      Cmd: [],
      Labels: { [key]: value },
      OpenStdin: true,
      HostConfig: { NetworkMode: 'none' },
    }),
  );
  const id = made.Id;
  if (!check(typeof id === 'string', `the container was not made: ${made}`)) return '';
  await answers(`POST /containers/${id}/start`, 204);
  check((await json(`GET /containers/${target}/json`)).State?.Running === true, 'it does not run');
  const list = await json(`GET /containers/json?all=true&filters=${filters({ label: [label] })}`);
  check(
    Array.isArray(list) && list.length === 1 && list[0].Id === id,
    'the list of containers does not hold the one asked for',
  );
  const networks = await json('GET /networks');
  const none = docker(['network', 'inspect', '-f', '{{.Id}}', 'none']);
  check(
    Array.isArray(networks) && networks.some((n) => n.Id === none),
    'the list of networks does not hold the one asked for',
  );

  // agent-host's attach: the connection turns into the container's stdin and output. `cat` sends back
  // each line, framed: a byte for the stream, three zeros, four for the length.
  const line = 'one line in, one line out\n';
  const frame = Buffer.concat([Buffer.from([1, 0, 0, 0, 0, 0, 0, line.length]), Buffer.from(line)]);
  const attached = await new Promise((resolve) => {
    const chunks = [];
    const socket = net.connect(port, '127.0.0.1', () =>
      socket.write(
        requestText(
          `POST /containers/${id}/attach?stream=true&stdin=true&stdout=true&stderr=true&hijack=true`,
          { headers: ['Connection: Upgrade', 'Upgrade: tcp'] },
        ),
      ),
    );
    const done = (what) => {
      socket.destroy();
      resolve({ what, got: Buffer.concat(chunks) });
    };
    socket.setTimeout(WAIT_MS, () => done('nothing more came'));
    socket.on('error', (error) => done(error.message));
    socket.on('end', () => done('it ended'));
    let open = false;
    socket.on('data', (chunk) => {
      chunks.push(chunk);
      const got = Buffer.concat(chunks);
      if (!open && got.includes('\r\n\r\n')) {
        open = true;
        socket.write(line);
      } else if (got.includes(frame)) done('answered');
    });
  });
  check(
    attached.what === 'answered' && /^HTTP\/1\.1 101 /.test(attached.got.toString('latin1')),
    `attach: ${attached.what}: ${JSON.stringify(attached.got.toString('latin1'))}`,
  );

  const logs = await send(port, `GET /containers/${id}/logs?stdout=true&stderr=true&tail=10`);
  check(
    logs.status === 200 && logs.body.equals(frame),
    `the log came back as ${logs.status} ${JSON.stringify(logs.body.toString('latin1'))}`,
  );
  await answers(`POST /containers/${target}/stop?t=1`, 204);
  await answers(`POST /containers/${target}/stop?t=1`, 304);
  await answers(`DELETE /containers/${target}?force=true`, 204);
  await answers(`GET /containers/${target}/json`, 404);
  for (let i = 0; i < 50 && !heard.includes('"destroy"'); i += 1) await sleep(100);
  stream.destroy();
  const told = (text) => ['die', 'destroy'].every((e) => text.includes(`"Action":"${e}"`));
  check(
    heard.startsWith('HTTP/1.1 200 ') && told(heard) && heard.includes(id),
    `the stream of events told ${JSON.stringify(heard)}`,
  );
  const until = Math.ceil(Date.now() / 1000) + 1;
  const past = await send(port, `${events}&since=${since}&until=${until}`);
  check(
    past.status === 200 && told(past.body.toString('utf8')),
    `the events of the last seconds came back as ${past.status} ${past.body}`,
  );
  return 'create, start, inspect, list, networks, attach with a line in and out, log, stop, remove and the events of a container, with the 204, 304 and 404 of the Engine';
}

/** Part 2, the one worker-supervisor reads images through: against what the docker command says. */
async function imagesOnEngine(port, image) {
  const json = async (target) => {
    const { status, body } = await send(port, `GET ${target}`);
    return status === 200 ? JSON.parse(body.toString('utf8')) : `status ${status}`;
  };
  const id = docker(['image', 'inspect', '-f', '{{.Id}}', image]);
  const list = await json('/images/json');
  check(
    Array.isArray(list) && list.some((i) => i.Id === id),
    'the list of images does not hold the one asked for',
  );
  // By a name with a registry, slashes and a digest, and by its id.
  for (const name of [image, id])
    check((await json(`/images/${name}/json`)).Id === id, `the image ${name} cannot be read`);
  const nobody = await json(`/images/${NAME}-nobody/json`);
  check(nobody === 'status 404', `the Engine's 404 did not come back: ${nobody}`);
  return 'the list of images, and one of them by its name and by its id';
}

const ON_ENGINE = {
  'docker-socket-proxy': runtimeOnEngine,
  'docker-socket-proxy-images': imagesOnEngine,
  'docker-socket-proxy-gate': gateOnEngine,
  'docker-socket-proxy-collector': collectorOnEngine,
};

/** Part 2: a real Engine answers through the proxy, and the proxy refuses nothing of it. */
async function againstEngine(proxy) {
  const act = ON_ENGINE[proxy.name];
  if (
    !check(
      act !== undefined,
      `${proxy.name} has a rule file and no check here against a real Engine`,
    )
  )
    return;
  const failed = failures;
  try {
    const { port, container } = await startProxy(proxy, SOCKET, 'engine');
    const did = await act(port, proxy.service.image);
    // A refused request is a line of the proxy's log with status 403, as check-docker-proxies.sh reads it.
    const log = docker(['logs', container], { stdio: ['ignore', 'pipe', 'ignore'] });
    check(
      /\/\+?\d+ 200 \d/.test(log) && !/\/\+?\d+ 403 \d/.test(log),
      `${proxy.name}: its log does not read as all answered, none refused`,
    );
    if (failures === failed)
      console.log(
        `PASS ${proxy.name} on Docker Engine ${docker(['version', '-f', '{{.Server.Version}}'])}: ${did}`,
      );
  } finally {
    removeAll();
  }
}

process.on('exit', removeAll);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(1));
const found = proxies();
check(found.length > 0, `no service of docker-compose.yml mounts a rule file at ${TEMPLATE}`);
for (const proxy of found) {
  sameAsImage(proxy);
  await againstStandIn(proxy);
  await againstEngine(proxy);
}
process.exitCode = failures === 0 ? 0 : 1;
