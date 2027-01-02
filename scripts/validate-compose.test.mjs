// Tests for scripts/validate-compose.mjs's attachment-parser check (C-005 AT4,
// docs/attachment-parser-design-2026-12-11.md §10.1, I-AP1) and, at the end, its checks that the
// docker socket proxies start on a host without IPv6 and let through what they are meant to, and
// that worker-supervisor is given the runtime-image allowlist: each change below is one a check exists to refuse, made to a copy of the
// checkout's docker-compose.yml; the controls are changes it must let through.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./validate-compose.mjs', import.meta.url));
const original = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
const dir = mkdtempSync(path.join(tmpdir(), 'validate-compose-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const PREFIX = 'attachment parser (AT4, I-AP1): ';
const PASSED = `${PREFIX}no network`;

let copies = 0;
/** One check's own lines (the attachment parser's by default) for a compose file with this text, and
 *  the rule files it mounts read from `rulesDir` when that is given. */
function checked(text, prefix = PREFIX, rulesDir = []) {
  copies += 1;
  const file = path.join(dir, `compose-${copies}.yml`);
  writeFileSync(file, text);
  const run = spawnSync(process.execPath, [script, file].concat(rulesDir), { encoding: 'utf8' });
  return `${run.stdout}\n${run.stderr}`.split('\n').filter((line) => line.startsWith(prefix));
}

/** `text` with `from` replaced by `to` inside one service's block (from its line to the next). */
function inService(text, name, from, to) {
  const begin = text.indexOf(`\n  ${name}:\n`);
  assert.notEqual(begin, -1, `no service ${name}`);
  const next = text.slice(begin + 1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
  const end = next === -1 ? text.length : begin + 1 + next;
  const block = text.slice(begin, end);
  assert.equal(block.split(from).length, 2, `${from} is not once in ${name}`);
  return text.slice(0, begin) + block.replace(from, to) + text.slice(end);
}

/** `text` with `lines` added at the top of a service's block. */
function addTo(text, name, lines) {
  return inService(text, name, `\n  ${name}:\n`, `\n  ${name}:\n${lines}`);
}

/** `text` with one more service, `sidecar`, holding `lines`. */
function withSidecar(text, lines) {
  const at = text.indexOf('\n  fake-llm:\n');
  assert.notEqual(at, -1);
  return `${text.slice(0, at)}\n  sidecar:\n    logging: *logging\n${lines}${text.slice(at)}`;
}

test('the checkout passes', () => {
  const lines = checked(original);
  assert.equal(lines.length, 1);
  assert.ok(lines[0].startsWith(PASSED));
});

/** `text` with one more top-level volume, `alias`, declared as `body`. */
function withVolume(text, body) {
  const at = text.indexOf('\nvolumes:\n');
  assert.notEqual(at, -1, 'no top-level volumes');
  return `${text.slice(0, at)}\nvolumes:\n  alias: ${body}\n${text.slice(at + '\nvolumes:\n'.length)}`;
}

test('controls: a service that does not name the parser, and its variables in another order', () => {
  const sidecar = checked(
    withSidecar(
      original,
      '    image: busybox\n    pid: host\n    extends: { service: fake-llm }\n    volumes: ["./deploy/caddy/Caddyfile:/x:ro", "${NEXTTIME_DATA:?}/sidecar:/y", "alias:/z"]\n',
    ).replace('\nvolumes:\n', '\nvolumes:\n  alias: { driver: local }\n'),
  );
  assert.equal(sidecar.length, 1);
  assert.ok(sidecar[0].startsWith(PASSED));
  const swapped = inService(
    original,
    'attachment-parser',
    `        ATTACHMENT_PARSER_SOCKET: /run/attachment-parser/parser.sock,
        ATTACHMENT_PARSE_TIMEOUT_MS: "\${ATTACHMENT_PARSE_TIMEOUT_MS:-60000}",`,
    `        ATTACHMENT_PARSE_TIMEOUT_MS: "\${ATTACHMENT_PARSE_TIMEOUT_MS:-60000}",
        ATTACHMENT_PARSER_SOCKET: /run/attachment-parser/parser.sock,`,
  );
  assert.ok(checked(swapped)[0].startsWith(PASSED));
});

// Its own block (#1773's first round, run by hand then).
const ownBlock = [
  ['a healthcheck', (t) => addTo(t, 'attachment-parser', '    healthcheck: { disable: true }\n')],
  [
    'a network',
    (t) => inService(t, 'attachment-parser', 'network_mode: none', 'network_mode: bridge'),
  ],
  [
    'one more capability',
    (t) =>
      inService(t, 'attachment-parser', '[SETUID, SETGID, KILL]', '[SETUID, SETGID, KILL, CHOWN]'),
  ],
  [
    'the kernel mounting the socket writable',
    (t) =>
      inService(
        t,
        'kernel',
        '"attachment-parser-socket:/run/attachment-parser:ro"',
        '"attachment-parser-socket:/run/attachment-parser"',
      ),
  ],
  [
    'the volume open to its group',
    (t) => t.replace('uid=0,gid=10001,mode=2750', 'uid=0,gid=10001,mode=2770'),
  ],
  [
    'one more variable',
    (t) =>
      inService(
        t,
        'attachment-parser',
        'ATTACHMENT_PARSER_SOCKET: /run/attachment-parser/parser.sock,',
        'ATTACHMENT_PARSER_SOCKET: /run/attachment-parser/parser.sock,\n        NODE_OPTIONS: "",',
      ),
  ],
  [
    'a writable root',
    (t) => inService(t, 'attachment-parser', 'read_only: true', 'read_only: false'),
  ],
  ['swap', (t) => inService(t, 'attachment-parser', 'memswap_limit: 1g', 'memswap_limit: 2g')],
  [
    'the kernel waiting for it',
    (t) =>
      inService(
        t,
        'kernel',
        'depends_on: { postgres: { condition: service_healthy } }',
        'depends_on: { postgres: { condition: service_healthy }, attachment-parser: { condition: service_started } }',
      ),
  ],
];

// Another service reaching it (credentials review of #1773).
const otherServices = [
  ['volumes_from', (t) => addTo(t, 'backup', '    volumes_from: [attachment-parser]\n')],
  [
    'a merge key bringing its volume in',
    (t) =>
      addTo(
        t,
        'agent-host',
        '    <<: { volumes: ["attachment-parser-socket:/run/attachment-parser"] }\n',
      ),
  ],
  ['extends', (t) => withSidecar(t, '    extends: attachment-parser\n')],
  [
    'its process namespace',
    (t) => withSidecar(t, '    image: busybox\n    pid: service:attachment-parser\n'),
  ],
  [
    'its IPC namespace',
    (t) => withSidecar(t, '    image: busybox\n    ipc: service:attachment-parser\n'),
  ],
  [
    'its network namespace',
    (t) => withSidecar(t, '    image: busybox\n    network_mode: service:attachment-parser\n'),
  ],
  [
    "a bind of its volume's directory",
    (t) =>
      withSidecar(
        t,
        '    image: busybox\n    volumes: ["/var/lib/docker/volumes/nexttime_attachment-parser-socket/_data:/x"]\n',
      ),
  ],
  [
    "a bind of Docker's volumes",
    (t) => withSidecar(t, '    image: busybox\n    volumes: ["/var/lib/docker/volumes:/x:ro"]\n'),
  ],
  [
    "a bind of Docker's data root, spelled loosely",
    (t) => withSidecar(t, '    image: busybox\n    volumes: ["//var/lib/./docker/:/x"]\n'),
  ],
  [
    'a bind of the root',
    (t) =>
      withSidecar(
        t,
        '    image: busybox\n    volumes: [{ type: bind, source: /, target: /host, read_only: true }]\n',
      ),
  ],
];

// What else could stand for its volume or Docker's data root (credentials review of #1773,
// compose-guard-volume-alias-and-merge-pin).
const aliases = [
  [
    'an external volume named as its volume',
    (t) =>
      withSidecar(
        withVolume(t, '{ external: true, name: nexttime_attachment-parser-socket }'),
        '    image: busybox\n    volumes: ["alias:/x"]\n',
      ),
  ],
  [
    "a local volume whose device is its volume's directory",
    (t) =>
      withSidecar(
        withVolume(
          t,
          '{ driver: local, driver_opts: { type: none, o: bind, device: /var/lib/docker/volumes/nexttime_attachment-parser-socket/_data } }',
        ),
        '    image: busybox\n    volumes: ["alias:/x"]\n',
      ),
  ],
  [
    "a local volume whose device is Docker's data root",
    (t) =>
      withSidecar(
        withVolume(
          t,
          '{ driver: local, driver_opts: { type: none, o: bind, device: /var/lib/docker } }',
        ),
        '    image: busybox\n    volumes: ["alias:/x"]\n',
      ),
  ],
  [
    'a volume name spelled through a default value',
    (t) =>
      withSidecar(
        withVolume(t, '{ external: true, name: "nexttime_attachment-${X:-parser}-socket" }'),
        '    image: busybox\n    volumes: ["alias:/x"]\n',
      ),
  ],
  [
    'its own volume carrying a name',
    (t) =>
      t.replace(
        '\n  attachment-parser-socket:\n',
        '\n  attachment-parser-socket:\n    name: nexttime_handle-bindings\n',
      ),
  ],
  [
    "a relative bind of Docker's data root",
    (t) => withSidecar(t, '    image: busybox\n    volumes: ["../../../../var/lib/docker:/x"]\n'),
  ],
  [
    'a bind that climbs out of the checkout',
    (t) => withSidecar(t, '    image: busybox\n    volumes: ["./deploy/../..:/x:ro"]\n'),
  ],
  [
    'a bind that climbs out of the data directory',
    (t) => withSidecar(t, '    image: busybox\n    volumes: ["${NEXTTIME_DATA}/../../..:/x"]\n'),
  ],
  [
    'a bind of the root through a variable that may be empty',
    (t) => withSidecar(t, '    image: busybox\n    volumes: ["${NEXTTIME_DATA}/:/host:ro"]\n'),
  ],
  [
    "a bind with Docker's data root inside the data directory",
    (t) =>
      withSidecar(t, '    image: busybox\n    volumes: ["${NEXTTIME_DATA:?}/var/lib/docker:/x"]\n'),
  ],
  [
    "a bind whose default value is Docker's data root",
    (t) => withSidecar(t, '    image: busybox\n    volumes: ["${X:-/var/lib/docker}:/x"]\n'),
  ],
  [
    "a volume source spelling its volume's name through a default value",
    (t) =>
      withSidecar(t, '    image: busybox\n    volumes: ["attachment-${X:-parser}-socket:/x"]\n'),
  ],
  [
    'its process namespace spelled through a default value',
    (t) => withSidecar(t, '    image: busybox\n    pid: "service:attachment-${X:-parser}"\n'),
  ],
  [
    'its network namespace spelled through a default value',
    (t) =>
      withSidecar(t, '    image: busybox\n    network_mode: "service:attachment-${X:-parser}"\n'),
  ],
  [
    'volumes_from spelled through a default value',
    (t) => withSidecar(t, '    image: busybox\n    volumes_from: ["attachment-${X:-parser}"]\n'),
  ],
  // A top-level secret's or config's `file:` is a bind too (credentials review of #1774,
  // compose-guard-secret-config-file).
  [
    "a secret whose file is its volume's socket, under a relocated Docker data root",
    (t) =>
      t.replace(
        '\nsecrets:\n',
        '\nsecrets:\n  alias: { file: /example/docker-root/volumes/nexttime_attachment-parser-socket/_data/parser.sock }\n',
      ),
  ],
  [
    "a config whose file is under Docker's data root",
    (t) => `${t}\nconfigs:\n  alias: { file: /var/lib/docker/volumes }\n`,
  ],
  [
    'a secret whose file climbs out of the data directory',
    (t) =>
      t.replace(
        '\nsecrets:\n',
        '\nsecrets:\n  alias: { file: "${NEXTTIME_DATA}/../../etc/shadow" }\n',
      ),
  ],
  // Another compose file is not read by this check, so nothing may bring its services in
  // (credentials review of #1774, compose-guard-include-extends-file).
  ['a top-level include of another compose file', (t) => `${t}\ninclude:\n  - side.yml\n`],
  [
    'a service extending a service from another file',
    (t) => withSidecar(t, '    extends: { file: side.yml, service: side }\n'),
  ],
  // Only a check that reads merge keys sees this bind (yaml's merge: true).
  [
    "a merge key bringing in a bind of Docker's data root",
    (t) => withSidecar(t, '    image: busybox\n    <<: { volumes: ["/var/lib/docker:/x"] }\n'),
  ],
];

for (const [what, change] of [...ownBlock, ...otherServices, ...aliases]) {
  test(`refused: ${what}`, () => {
    const lines = checked(change(original));
    assert.ok(lines.length > 0, 'the check said nothing');
    assert.ok(
      lines.every((line) => !line.startsWith(PASSED)),
      `it passed: ${lines.join(' | ')}`,
    );
  });
}

const NO_IPV6 = 'host without IPv6 (legacy 1219): ';
const PROXIES = [
  'docker-socket-proxy',
  'docker-socket-proxy-images',
  'docker-socket-proxy-gate',
  'docker-socket-proxy-collector',
];

test('host without IPv6: the checkout passes, with all four proxies counted', () => {
  assert.deepEqual(checked(original, NO_IPV6), [
    `${NO_IPV6}4 docker socket proxies bind IPv4 only`,
  ]);
});

for (const name of PROXIES) {
  test(`host without IPv6: refused when ${name} would bind, or be asked on, IPv6`, () => {
    const setting = '        DISABLE_IPV6: "1",\n';
    const unset = inService(original, name, setting, '');
    assert.deepEqual(checked(unset, NO_IPV6), [`${NO_IPV6}${name} does not set DISABLE_IPV6: "1"`]);
    const bound = inService(
      original,
      name,
      setting,
      `${setting}        BIND_CONFIG: "[::]:2375 v4v6",\n`,
    );
    assert.deepEqual(checked(bound, NO_IPV6), [
      `${NO_IPV6}${name} sets BIND_CONFIG, which overrides DISABLE_IPV6`,
    ]);
    const asked = inService(original, name, 'http://127.0.0.1:2375', 'http://localhost:2375');
    assert.deepEqual(checked(asked, NO_IPV6), [
      `${NO_IPV6}${name}'s healthcheck does not ask http://127.0.0.1:2375/_ping`,
    ]);
  });
}

test('host without IPv6: refused when a proxy network enables IPv6', () => {
  const network = '\n  dockerapi: { internal: true }\n';
  assert.equal(original.split(network).length, 2);
  const changed = original.replace(
    network,
    '\n  dockerapi: { internal: true, enable_ipv6: true }\n',
  );
  assert.deepEqual(checked(changed, NO_IPV6), [
    `${NO_IPV6}docker-socket-proxy's network dockerapi enables IPv6`,
  ]);
});

const SHAPE = 'docker socket proxies (legacy 1164): ';

test('docker socket proxies: the checkout passes', () => {
  assert.deepEqual(checked(original, SHAPE), [
    `${SHAPE}4, each on an internal network with its clients alone and under a rule file open to what is listed here`,
  ]);
});

const SOCKET = '"/var/run/docker.sock:/var/run/docker.sock:ro"';
const NETWORK_OF = {
  'docker-socket-proxy': 'dockerapi',
  'docker-socket-proxy-images': 'dockerapi-images',
  'docker-socket-proxy-gate': 'dockerapi-gate',
  'docker-socket-proxy-collector': 'dockerapi-collector',
};
const gate = 'docker-socket-proxy-gate';
const once = (from, to) => (text) => {
  assert.equal(text.split(from).length, 2, `${from} is not once in the file`);
  return text.replace(from, to);
};

// Each way round a proxy, made to every one of them: [what, the change, what the check says].
const everyProxy = [
  ['published on the host', (t, n) => addTo(t, n, '    ports: ["2375:2375"]\n'), /'s keys must be/],
  [
    'on the network of the host',
    (t, n) => addTo(t, n, '    network_mode: host\n'),
    /'s keys must be/,
  ],
  ['started otherwise', (t, n) => addTo(t, n, '    command: ["sh"]\n'), /'s keys must be/],
  [
    'started from another entrypoint',
    (t, n) => addTo(t, n, '    entrypoint: ["haproxy"]\n'),
    /'s keys must be/,
  ],
  ['given switches from a file', (t, n) => addTo(t, n, '    env_file: .env\n'), /'s keys must be/],
  [
    'on a second network',
    (t, n) =>
      inService(t, n, `networks: [${NETWORK_OF[n]}]`, `networks: [${NETWORK_OF[n]}, control]`),
    /'s networks must be/,
  ],
  [
    'on a network that is not internal',
    (t, n) => once(`\n  ${NETWORK_OF[n]}: { internal: true }\n`, `\n  ${NETWORK_OF[n]}: {}\n`)(t),
    /'s network dockerapi\S* must be true/,
  ],
  [
    'given the socket to write',
    (t, n) => inService(t, n, SOCKET, SOCKET.replace(':ro', '')),
    /'s volumes must be/,
  ],
  [
    'given one switch more',
    (t, n) =>
      inService(
        t,
        n,
        '        DISABLE_IPV6: "1",\n',
        '        DISABLE_IPV6: "1",\n        X: "1",\n',
      ),
    /'s environment must be/,
  ],
  [
    'on a network with one more service',
    (t, n) => withSidecar(t, `    image: busybox\n    networks: [control, ${NETWORK_OF[n]}]\n`),
    /'s clients must be \[".*\], not \[.*"sidecar".*\]/,
  ],
  [
    'without its rule file',
    (t, n) => inService(t, n, 'target: /usr/local/etc/haproxy/haproxy.cfg.template', 'target: /x'),
    /'s volumes must be/,
  ],
  [
    'on another image than the rest',
    (t, n) => inService(t, n, '@sha256:1f50', '@sha256:2f50'),
    /^the proxies do not all run one and the same image/,
  ],
];
for (const name of PROXIES) {
  for (const [what, change, says] of everyProxy) {
    test(`docker socket proxies: refused when ${name} is ${what}`, () => {
      const lines = checked(change(original, name), SHAPE).map((line) => line.slice(SHAPE.length));
      assert.equal(lines.length, 1);
      assert.match(lines[0], says);
      if (!says.source.startsWith('^')) assert.ok(lines[0].startsWith(`${name}'s `), lines[0]);
    });
  }
}

for (const [what, change, says] of [
  [
    "another proxy's rule file",
    (t) => inService(t, gate, './deploy/docker-proxy-gate/', './deploy/docker-proxy-runtime/'),
    /^docker-socket-proxy-gate's volumes must be/,
  ],
  [
    'a rule file the container may write',
    (t) => inService(t, gate, '        read_only: true\n', ''),
    /^docker-socket-proxy-gate's volumes must be/,
  ],
  [
    'a rule file Docker may make a directory of',
    (t) => inService(t, gate, 'create_host_path: false', 'create_host_path: true'),
    /^docker-socket-proxy-gate's volumes must be/,
  ],
  [
    'a fifth proxy',
    (t) => withSidecar(t, '    image: x/docker-socket-proxy:1\n'),
    /^sidecar runs the proxy image/,
  ],
  ...[
    SOCKET,
    '"/run:/x:ro"',
    '"/var/run/:/x:ro"',
    '"//var//run:/x"',
    '"/var/./run:/x"',
    '"${X}/run:/x"',
    '{ type: bind, source: /run/docker.sock, target: /x }',
  ].map((mount) => [
    `another service with ${mount}`,
    (t) => withSidecar(t, `    image: busybox\n    volumes: [${mount}]\n`),
    /^sidecar names docker.sock or mounts what holds it/,
  ]),
  ...[
    ['the mounts of a proxy', 'volumes_from: [docker-socket-proxy-gate]', 'volumes_from'],
    ['the block of a proxy', 'extends: { service: docker-socket-proxy-gate }', 'extends'],
    ["compose's own way to the socket", 'use_api_socket: true', 'use_api_socket'],
  ].map(([with_, line, key]) => [
    `another service with ${with_}`,
    (t) => withSidecar(t, `    image: busybox\n    ${line}\n`),
    new RegExp(`^sidecar has ${key}, by which it could reach Docker`),
  ]),
  [
    'another service on the network of a proxy by its name',
    (t) => withSidecar(t, '    image: x\n    network_mode: service:docker-socket-proxy-gate\n'),
    /^sidecar's network_mode may only be none, not service:docker-socket-proxy-gate/,
  ],
  [
    'a volume that is the directory of the socket',
    once(
      '\nvolumes:\n',
      '\nvolumes:\n  v: { driver: local, driver_opts: { type: none, o: bind, device: /var//run } }\n',
    ),
    /^a top-level volume, secret or config names docker.sock or what holds it/,
  ],
  ...[
    ['another name for the network of a proxy', 'name: nexttime-ai_dockerapi, external: true'],
    ['a network under a name of its own', 'name: shared'],
    ['a network made elsewhere', 'external: true'],
  ].map(([what, said]) => [
    what,
    once('\nnetworks:\n', `\nnetworks:\n  more: { ${said} }\n`),
    /^the network more has (name|external|name and external), by which it could be the network of/,
  ]),
  [
    'a secret that is the socket',
    once('\nsecrets:\n', '\nsecrets:\n  s: { file: /var/run/docker.sock }\n'),
    /^a top-level volume, secret or config names docker.sock/,
  ],
]) {
  test(`docker socket proxies: refused with ${what}`, () => {
    const lines = checked(change(original), SHAPE).map((line) => line.slice(SHAPE.length));
    assert.equal(lines.length, 1, lines.join(' | '));
    assert.match(lines[0], says);
  });
}

const RULES = 'deploy/docker-proxy-gate/haproxy.cfg.template';
const COLLECTOR_RULES = 'deploy/docker-proxy-collector/haproxy.cfg.template';
const IMAGES_RULES = 'deploy/docker-proxy-images/haproxy.cfg.template';
const RUNTIME_RULES = 'deploy/docker-proxy-runtime/haproxy.cfg.template';
const ALL_RULES = [RULES, COLLECTOR_RULES, IMAGES_RULES, RUNTIME_RULES];
const own = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const ownRules = own(RULES);
/** What the check says of the checkout's compose file with this text as one proxy's rule file. */
function withRules(text, changed = RULES) {
  copies += 1;
  const at = path.join(dir, `rules-${copies}`);
  for (const file of ALL_RULES) {
    mkdirSync(path.join(at, path.dirname(file)), { recursive: true });
    const content = file === changed ? text : own(file);
    if (content !== undefined) writeFileSync(path.join(at, file), content);
  }
  return checked(original, SHAPE, [at]).map((line) => line.slice(SHAPE.length));
}

const LAST = /^docker-socket-proxy-gate's rules, the last 9 lines of /;
const FIRST = /^docker-socket-proxy-gate's global and defaults in /;
const GET = 'http-request allow if { method GET }';
for (const [what, change, says] of [
  ['a path more', once('/_ping /containers/json', '/_ping /containers/json /version'), [LAST]],
  ['a verb more', once('(restart|start|stop)', '(restart|start|stop|kill)'), [LAST]],
  ['a pattern without its end', once('(json|logs)$', '(json|logs)'), [LAST]],
  [
    'a pattern without its start',
    once(
      'reg ^/containers/[a-zA-Z0-9][a-zA-Z0-9_.-]*/(json',
      'reg /containers/[a-zA-Z0-9][a-zA-Z0-9_.-]*/(json',
    ),
    [LAST],
  ],
  [
    'HEAD let through as well',
    once(`${GET} { path -m str`, 'http-request allow if METH_GET { path -m str'),
    [LAST],
  ],
  ['no refusal at the end', once('    http-request deny\n', ''), [LAST, FIRST]],
  ['a fixed address', once('bind ${BIND_CONFIG}', 'bind [::]:2375 v4v6'), [LAST]],
  [
    'a second address',
    once('    bind ${BIND_CONFIG}\n', '    bind ${BIND_CONFIG}\n    bind :2376\n'),
    [LAST, FIRST],
  ],
  [
    'a second way in',
    (t) => `${t}\nlisten more\n    bind :2376\n    server s $SOCKET_PATH\n`,
    [LAST, FIRST],
  ],
  ['a rule in defaults', once('\ndefaults\n', '\ndefaults\n    http-request allow\n'), [FIRST]],
  [
    'an admin socket in global',
    once('\nglobal\n', '\nglobal\n    stats socket :9999 level admin\n'),
    [FIRST],
  ],
]) {
  test(`docker socket proxies: a rule file is refused with ${what}`, () => {
    const lines = withRules(change(ownRules));
    assert.equal(lines.length, says.length, lines.join(' | '));
    for (const [i, line] of lines.entries()) assert.match(line, says[i]);
  });
}

// The other rule files, held the same way: [the file, its proxy, the lines held, [what, the change]…].
for (const [file, name, count, changes] of [
  [
    COLLECTOR_RULES,
    'docker-socket-proxy-collector',
    7,
    [
      ['a path more', once('/_ping /info', '/_ping /version /info')],
      ['paths matched by their start', once('path -m str', 'path -m beg')],
      ["the gate's rules", () => ownRules],
      ['another default', once('timeout client 10m', 'timeout client 1h')],
    ],
  ],
  [
    IMAGES_RULES,
    'docker-socket-proxy-images',
    8,
    [
      ['a path more', once('/_ping /images/json', '/_ping /images/json /images/search')],
      ['a name of any kind', once('([a-zA-Z0-9][a-zA-Z0-9_.:@-]*/)+json$', '.*/json$')],
      ['a pattern without its end', once('+json$', '+json')],
      ["worker-supervisor's other rules", () => own(RUNTIME_RULES)],
    ],
  ],
  [
    RUNTIME_RULES,
    'docker-socket-proxy',
    16,
    [
      ['a path more', once('/networks /events', '/networks /events /version')],
      ['a verb more', once('(start|stop)', '(start|stop|kill)')],
      [
        'every POST on containers',
        once('path -m str /containers/create', 'path -m beg /containers'),
      ],
      ['a DELETE without its end', once('_.-]*$ }\n    # agent-host', '_.-]* }\n    # agent-host')],
      ['more than an attach', once('/attach$', '/(attach|exec)$')],
      ['a stream of events that is cut when silent', once('    timeout server 0\n', '')],
      [
        'events by the other backend',
        once('    use_backend docker-events if { path -m str /events }\n', ''),
      ],
      ['another default', once('timeout client 10m', 'timeout client 1h')],
    ],
  ],
]) {
  for (const [what, change] of changes) {
    test(`docker socket proxies: ${file} is refused with ${what}`, () => {
      const lines = withRules(change(own(file)), file);
      const first =
        what === 'another default'
          ? `${name}'s global and defaults in ./${file} `
          : `${name}'s rules, the last ${count} lines of ./${file}, must be `;
      assert.ok(lines[0].startsWith(first), lines[0]);
      assert.ok(
        lines.every((line) => line.startsWith(`${name}'s `)),
        lines.join(' | '),
      );
    });
  }
}

test('docker socket proxies: a rule file may be commented and indented otherwise; a missing one is refused', () => {
  assert.match(
    withRules(ownRules.replace(/^ +/gm, '\t').replace('\nglobal', '\n  # a word\n\nglobal'))[0],
    /^4, each/,
  );
  for (const file of ALL_RULES)
    assert.deepEqual(withRules(undefined, file), [`./${file} cannot be read: ENOENT`]);
});

const IMAGES = 'runtime images: ';
const ALLOWLIST = '        WORKER_IMAGE_ALLOWLIST: "${WORKER_IMAGE_ALLOWLIST:-}",\n';

test('worker-supervisor is given WORKER_IMAGE_ALLOWLIST from .env', () => {
  assert.deepEqual(checked(original, IMAGES), [
    `${IMAGES}worker-supervisor reads WORKER_IMAGE_ALLOWLIST from .env`,
  ]);
});

for (const [what, to] of [
  ['missing', ''],
  ['fixed in the compose file', '        WORKER_IMAGE_ALLOWLIST: "",\n'],
]) {
  test(`refused: WORKER_IMAGE_ALLOWLIST ${what}`, () => {
    const lines = checked(inService(original, 'worker-supervisor', ALLOWLIST, to), IMAGES);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /must pass WORKER_IMAGE_ALLOWLIST/);
  });
}
