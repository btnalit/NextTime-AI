// Tests for scripts/validate-compose.mjs's attachment-parser check (C-005 AT4,
// docs/attachment-parser-design-2026-12-11.md §10.1, I-AP1) and, at the end, its checks that the
// docker socket proxies start on a host without IPv6 and that worker-supervisor is given the
// runtime-image allowlist: each change below is one a check exists to refuse, made to a copy of the
// checkout's docker-compose.yml; the controls are changes it must let through.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
/** One check's own lines (the attachment parser's by default) for a compose file with this text. */
function checked(text, prefix = PREFIX) {
  copies += 1;
  const file = path.join(dir, `compose-${copies}.yml`);
  writeFileSync(file, text);
  const run = spawnSync(process.execPath, [script, file], { encoding: 'utf8' });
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
