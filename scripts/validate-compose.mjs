#!/usr/bin/env node
// Parses docker-compose.yml with the `yaml` package and lists its services.
//
// Docker is not installed on this development machine, so `docker compose config` cannot be
// run here — this script is the R1 stand-in: it proves the file is syntactically valid YAML
// with the expected top-level shape, without needing Docker. Image builds and a real
// `docker compose config` run remain unverified until the target-host checkout (E3) — see
// docs/development-tasks.md milestone E.
//
// Usage: node scripts/validate-compose.mjs [compose file [directory of the mounted rule files]]
// (the file defaults to the checkout's docker-compose.yml, the directory to the checkout;
// scripts/validate-compose.test.mjs passes changed copies of both)

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'yaml';

const composePath = process.argv[2]
  ? path.resolve(process.argv[2])
  : fileURLToPath(new URL('../docker-compose.yml', import.meta.url));
const raw = readFileSync(composePath, 'utf8');
// `merge: true`: a `<<` merge key is read as compose reads it, its keys in the service. Without it
// a service could take a key from an anchor that no check below sees (credentials review of #1773).
const doc = parse(raw, { merge: true });

const services = Object.keys(doc.services ?? {});
const networks = Object.keys(doc.networks ?? {});
const secrets = Object.keys(doc.secrets ?? {});

const expectedServices = [
  'postgres',
  'kernel',
  'agent-host',
  'worker-supervisor',
  'gatekeeper-docker',
  'gatekeeper-ragflow',
  'caddy',
  'llm-proxy',
  'egress-proxy',
  'backup',
  'attachment-parser',
];

// fix/gate-protocol-hardening: every credential/token file compose hands a container as a secret
// — pg_password/handle_key/internal_token predate this task; gate_token is this task's own
// addition (@nexttime/gatekeeper-base's gate-token.ts / scripts/gen-handle-keys.sh). Kept here
// (not just "services present") because a secret silently dropped from the top-level `secrets:`
// block, or from a service's own `secrets:` list, fails a container at runtime in a way this
// static parse is the only pre-host check for (§10.2, docs/runbooks/host-gatekeepers.md).
// R-03 adds the per-service internal-plane credentials (scripts/derive-internal-tokens.sh).
const expectedSecrets = [
  'pg_password',
  'handle_key',
  'internal_token',
  'gate_token',
  'internal_agent_host_to_kernel',
  'internal_llm_proxy_to_kernel',
  'internal_egress_proxy_to_kernel',
  'internal_gate_to_kernel',
  'internal_gate_host_to_kernel',
  'internal_kernel_to_worker_supervisor',
  'internal_agent_host_to_worker_supervisor',
];

console.log(`docker-compose.yml parsed OK: ${composePath}`);
console.log(`services (${services.length}): ${services.join(', ')}`);
console.log(`networks (${networks.length}): ${networks.join(', ')}`);
console.log(`secrets (${secrets.length}): ${secrets.join(', ')}`);

const missingServices = expectedServices.filter((name) => !services.includes(name));
if (missingServices.length > 0) {
  console.error(`MISSING expected services: ${missingServices.join(', ')}`);
  process.exitCode = 1;
} else {
  console.log('All expected services from design doc §10.2 are present.');
}

const missingSecrets = expectedSecrets.filter((name) => !secrets.includes(name));
if (missingSecrets.length > 0) {
  console.error(`MISSING expected top-level secrets: ${missingSecrets.join(', ')}`);
  process.exitCode = 1;
} else {
  console.log('All expected top-level secrets are declared.');
}

// R-03: the internal-plane root reaches the kernel only, and every secret a service names is
// declared at the top level.
const sourceOf = (entry) => (typeof entry === 'string' ? entry : entry?.source);
for (const [name, service] of Object.entries(doc.services ?? {})) {
  for (const entry of service.secrets ?? []) {
    const source = sourceOf(entry);
    if (source === 'internal_token' && name !== 'kernel') {
      console.error(`service ${name} mounts the internal-plane root internal_token (kernel only)`);
      process.exitCode = 1;
    }
    if (!secrets.includes(source)) {
      console.error(`service ${name} names undeclared secret ${source}`);
      process.exitCode = 1;
    }
    // R-01 (D-01): the accept-s2 gates are self-connected — they authenticate the kernel with their
    // own connection secret and must never be handed the platform gate token.
    if (source === 'gate_token' && (service.profiles ?? []).includes('accept-s2')) {
      console.error(
        `service ${name} is a self-connected acceptance gate and must not mount gate_token`,
      );
      process.exitCode = 1;
    }
  }
}

// R-24: a credential must never be a service's container env — the read-only collector socket proxy
// can inspect every container. Compose may only name the *file* (`..._FILE`) or the directory
// (`LLM_PROVIDER_KEYS_DIR`) a credential is read from; the two services that read provider / RAGFlow
// keys must carry that wiring. (An operator's env_file is outside this static check — the services
// log a deprecation warning when they still fall back to it.)
const CREDENTIAL_ENV_NAME = /^GATE_CREDENTIAL_(?!MODE$)[A-Z0-9_]+$|_API_KEY$/;
const envNamesOf = (environment) =>
  Array.isArray(environment)
    ? environment.map((entry) => String(entry).split('=')[0])
    : Object.keys(environment ?? {});
for (const [name, service] of Object.entries(doc.services ?? {})) {
  for (const envName of envNamesOf(service.environment)) {
    if (CREDENTIAL_ENV_NAME.test(envName) && !envName.endsWith('_FILE')) {
      console.error(
        `service ${name} sets credential env ${envName} — read it from a mounted file instead (${envName}_FILE, or for llm-proxy a file in LLM_PROVIDER_KEYS_DIR) (R-24)`,
      );
      process.exitCode = 1;
    }
  }
}
// S11 AA5d: the extra packs the kernel reads (EXTRA_PACKS_DIR) are the host's config/packs/,
// through the read-only config/ mount — no service may write the directory a pack is read from,
// the kernel (and an agent acting through it) least of all; a pack comes in by a maintainer's hand.
{
  const problems = [];
  const kernel = doc.services?.kernel;
  if (kernel?.environment?.EXTRA_PACKS_DIR !== '/data/config/packs') {
    problems.push('kernel EXTRA_PACKS_DIR must be /data/config/packs');
  }
  const mountsOf = (service) =>
    (service?.volumes ?? []).map((entry) => {
      if (typeof entry !== 'string') {
        return {
          source: String(entry?.source ?? ''),
          target: String(entry?.target ?? ''),
          readOnly: entry?.read_only === true,
        };
      }
      const [source = '', target = '', mode = ''] = entry
        .replace(/\$\{[^}]*\}/g, '$VAR')
        .split(':');
      return { source, target, readOnly: mode.split(',').includes('ro') };
    });
  if (
    !mountsOf(kernel).some(
      (mount) =>
        mount.source === '$VAR/config' && mount.target === '/data/config' && mount.readOnly,
    )
  ) {
    problems.push('kernel must mount ${NEXTTIME_DATA}/config at /data/config read-only');
  }
  // `config/`, `config/packs/` or below — or the whole data directory (`$VAR`), which holds them.
  const PACKS_SOURCE = /^\$VAR\/?$|\/config(\/packs(\/.*)?)?\/?$/;
  for (const [name, service] of Object.entries(doc.services ?? {})) {
    for (const mount of mountsOf(service)) {
      if (PACKS_SOURCE.test(mount.source) && !mount.readOnly) {
        problems.push(`service ${name} mounts ${mount.source} writable`);
      }
    }
  }
  for (const problem of problems) {
    console.error(`extra packs (S11 AA5d): ${problem}`);
    process.exitCode = 1;
  }
  if (problems.length === 0)
    console.log('extra packs (S11 AA5d): config/packs read-only everywhere');
}

const requiredCredentialWiring = [
  ['llm-proxy', 'LLM_PROVIDER_KEYS_DIR'],
  ['gatekeeper-ragflow', 'GATE_CREDENTIAL_RAGFLOW_API_KEY_FILE'],
];
for (const [name, envName] of requiredCredentialWiring) {
  if (!envNamesOf(doc.services?.[name]?.environment).includes(envName)) {
    console.error(`service ${name} must read its keys from files: ${envName} is not set (R-24)`);
    process.exitCode = 1;
  }
}

// D-28: the one thing from backups/ any service other than `backup` may mount is the success
// marker, read-only — backups/ holds the dumps and the files tarballs with provider keys.
const BACKUPS_SOURCE = /\/backups(\/|$)/;
for (const [name, service] of Object.entries(doc.services ?? {})) {
  if (name === 'backup') continue;
  for (const entry of service.volumes ?? []) {
    let source;
    let readOnly;
    if (typeof entry === 'string') {
      // `${NEXTTIME_DATA:?}` itself contains a colon — blank out interpolations before splitting.
      const [src = '', , mode = ''] = entry.replace(/\$\{[^}]*\}/g, '$VAR').split(':');
      source = src;
      readOnly = mode.split(',').includes('ro');
    } else {
      source = String(entry?.source ?? '');
      readOnly = entry?.read_only === true;
    }
    if (!BACKUPS_SOURCE.test(source)) continue;
    if (!/\/backups\/last-success$/.test(source) || !readOnly) {
      console.error(
        `service ${name} mounts ${source} — only backups/last-success, read-only, may leave the backup service (D-28)`,
      );
      process.exitCode = 1;
    }
  }
}

// R-27: the kernel's fixed acceptance-fixture allow-list (NEXTTIME_CONNECTION_FIXTURE_HOSTS) is
// allowed past the owner-supplied-URL predicate permanently, which is only harmless while every
// name on it is an acceptance fixture: `accept-`-prefixed, an existing service, and never handed
// the platform gate token.
const fixtureHostsRaw = doc.services?.kernel?.environment?.NEXTTIME_CONNECTION_FIXTURE_HOSTS;
if (typeof fixtureHostsRaw !== 'string' || fixtureHostsRaw.includes('$')) {
  console.error(
    'kernel NEXTTIME_CONNECTION_FIXTURE_HOSTS must be a literal list (no interpolation)',
  );
  process.exitCode = 1;
} else {
  for (const host of fixtureHostsRaw.split(',').map((entry) => entry.trim())) {
    if (!host.startsWith('accept-')) {
      console.error(`NEXTTIME_CONNECTION_FIXTURE_HOSTS: "${host}" is not an accept-* fixture`);
      process.exitCode = 1;
      continue;
    }
    const fixture = doc.services?.[host];
    if (!fixture) {
      console.error(`NEXTTIME_CONNECTION_FIXTURE_HOSTS: "${host}" names no service`);
      process.exitCode = 1;
      continue;
    }
    if ((fixture.secrets ?? []).some((entry) => sourceOf(entry) === 'gate_token')) {
      console.error(
        `NEXTTIME_CONNECTION_FIXTURE_HOSTS: fixture "${host}" must not mount gate_token`,
      );
      process.exitCode = 1;
    }
  }
  console.log(`kernel fixture allow-list (R-27): ${fixtureHostsRaw}`);
}

// S10 U1: `update-feed` is the one always-on service that reaches the internet on its own. It must
// stay a dumb, credential-less fetch: digest-pinned image, no secrets, no Docker socket, read-only
// root, no capabilities, its own uid, exactly its script plus its own output directory mounted,
// and a network no other service joins.
const feed = doc.services?.['update-feed'];
if (!feed) {
  console.error('MISSING service update-feed (S10 U1)');
  process.exitCode = 1;
} else {
  const problems = [];
  if (!/@sha256:[0-9a-f]{64}$/.test(String(feed.image ?? '')))
    problems.push('image is not digest-pinned');
  if ((feed.secrets ?? []).length > 0) problems.push('mounts secrets');
  if (feed.read_only !== true) problems.push('root filesystem is not read_only');
  if (!(feed.cap_drop ?? []).includes('ALL') || (feed.cap_add ?? []).length > 0) {
    problems.push('capabilities not dropped');
  }
  if (feed.user !== '10002:10002') problems.push(`user is ${feed.user}, expected 10002:10002`);
  const volumes = (feed.volumes ?? []).map(String);
  const expectedVolumes = [
    './deploy/update-feed/update-feed.sh:/update-feed.sh:ro',
    '${NEXTTIME_DATA:?}/config/update-feed:/data/update-feed',
  ];
  if (JSON.stringify(volumes) !== JSON.stringify(expectedVolumes)) {
    problems.push(`volumes are ${JSON.stringify(volumes)}`);
  }
  if (volumes.some((volume) => volume.includes('docker.sock')))
    problems.push('mounts the Docker socket');
  if (JSON.stringify(feed.networks) !== JSON.stringify(['update-feed'])) {
    problems.push(`networks are ${JSON.stringify(feed.networks)}, expected only update-feed`);
  }
  for (const [name, service] of Object.entries(doc.services ?? {})) {
    if (name !== 'update-feed' && (service.networks ?? []).includes('update-feed')) {
      problems.push(`service ${name} joins the update-feed network`);
    }
  }
  if (doc.networks?.['update-feed']?.internal === true) {
    problems.push('the update-feed network is internal: it could not reach GitHub');
  }
  const feedUrl = feed.environment?.UPDATE_FEED_URL;
  if (!feedUrl || doc.services?.kernel?.environment?.UPDATE_FEED_URL !== feedUrl) {
    problems.push('kernel UPDATE_FEED_URL differs from the update-feed service (link binding)');
  }
  for (const problem of problems) {
    console.error(`update-feed (S10 U1): ${problem}`);
    process.exitCode = 1;
  }
  if (problems.length === 0) console.log('update-feed (S10 U1): isolated, credential-less fetch');
}

// I19 (design doc §11 "来源绑定"): an agent container's Handle lives only in the `handle-bindings`
// volume — a tmpfs (never on disk), written by worker-supervisor alone, read-only in the kernel and
// llm-proxy, mounted nowhere else. Both verifiers know the workers subnet, and that network stays
// IPv4-only: the peer check matches an IPv4 subnet, so a container with an IPv6 address would not
// count as a workers-network peer.
{
  const problems = [];
  const volume = doc.volumes?.['handle-bindings'];
  if (volume?.driver_opts?.type !== 'tmpfs') problems.push('volume handle-bindings is not a tmpfs');
  const expectedMounts = {
    'worker-supervisor': 'rw',
    kernel: 'ro',
    'llm-proxy': 'ro',
  };
  for (const [name, service] of Object.entries(doc.services ?? {})) {
    const mounts = (service.volumes ?? [])
      .map(String)
      .filter((entry) => entry.split(':')[0] === 'handle-bindings');
    const expected = expectedMounts[name];
    if (expected === undefined) {
      if (mounts.length > 0) problems.push(`service ${name} mounts handle-bindings`);
      continue;
    }
    const wanted =
      expected === 'ro'
        ? 'handle-bindings:/run/handle-bindings:ro'
        : 'handle-bindings:/run/handle-bindings';
    if (JSON.stringify(mounts) !== JSON.stringify([wanted])) {
      problems.push(`service ${name} mounts handle-bindings as ${JSON.stringify(mounts)}`);
    }
    if (service.environment?.HANDLE_BINDINGS_FILE !== '/run/handle-bindings/bindings.json') {
      problems.push(`service ${name} has no HANDLE_BINDINGS_FILE`);
    }
    if (name !== 'worker-supervisor' && !service.environment?.NEXTTIME_SUBNET_WORKERS) {
      problems.push(`service ${name} has no NEXTTIME_SUBNET_WORKERS`);
    }
  }
  if (doc.networks?.workers?.enable_ipv6) problems.push('the workers network enables IPv6');
  for (const problem of problems) {
    console.error(`source binding (I19): ${problem}`);
    process.exitCode = 1;
  }
  if (problems.length === 0) {
    console.log('source binding (I19): tmpfs bindings, one writer, two read-only verifiers');
  }
}

// C-005 AT4 (docs/attachment-parser-design-2026-12-11.md §10.1, I-AP1): the attachment parser reads
// untrusted files, so what it can reach is held here, not in a reviewer's memory. Its service block
// has exactly these keys — a new one (networks, secrets, env_file, ports, tmpfs, init, healthcheck,
// privileged, devices, pid, ipc, sysctls, extra_hosts, volumes_from …) fails this check — and each
// value is the one the design's security argument rests on: no network; one volume, the socket's
// tmpfs (root:10001, 2750 — the kernel's group gets in, the reader child's 10002 does not); root
// with SETUID, SETGID and KILL only (to start each reader as 10002 and to kill what is left after
// it); a read-only root filesystem; no new privileges; bounded memory (no swap), threads and CPU;
// no init and no healthcheck (its process 1 kills every other process after each request, §6.4).
// The kernel mounts the same volume read-only, takes the same two variables, and does not
// depends_on it (the kernel must start without it). Nothing else mounts that volume — and no other
// service names the parser at all (credentials review of #1773): `volumes_from`, `extends`,
// `pid`/`ipc`/`network_mode: service:attachment-parser`, a merge key that brings its volume in, a
// bind of that volume's directory each reach its socket or its processes without touching its own
// block. The kernel is read without the two variables and the one read-only mount it may have. No
// service binds Docker's data root (/var/lib/docker), where every volume's directory is, or what
// holds it. What could stand for them is refused too (credentials review of #1773, second round):
// another top-level volume that names the parser (an external `name:` that is its volume) or whose
// device is Docker's data root, a name or a mount source spelled through an interpolation's default
// value, a path that climbs with `..`, one that is the root once a variable that may be empty is
// empty, and `${` in `pid`, `ipc`, `network_mode`, `volumes_from` or `extends`. A top-level
// secret's or config's `file:` is a bind too and takes the same rules (credentials review of
// #1774). The socket's own volume has no key beyond its driver and options (a `name:` would make it
// another volume). Nothing brings in another compose file's services — a top-level `include`, an
// `extends` naming a `file` — since this check reads one file.
{
  const problems = [];
  const service = doc.services?.['attachment-parser'];
  const expectedKeys = [
    'build',
    'cap_add',
    'cap_drop',
    'cpus',
    'environment',
    'logging',
    'mem_limit',
    'memswap_limit',
    'network_mode',
    'pids_limit',
    'read_only',
    'restart',
    'security_opt',
    'user',
    'volumes',
  ];
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const sorted = (list) => [...(list ?? [])].map(String).sort();
  // A map compared whatever the order of its keys.
  const sameMap = (a, b) =>
    a !== null &&
    typeof a === 'object' &&
    !Array.isArray(a) &&
    same(Object.entries(a).sort(), Object.entries(b).sort());
  // A volume entry in either form: "source:target[:ro]" or { source, target, read_only }.
  const mountOf = (entry) =>
    typeof entry === 'string'
      ? entry
      : `${entry?.source}:${entry?.target}${entry?.read_only ? ':ro' : ''}`;
  // The source of a volume entry; a string's colons inside `${…}` are not separators.
  const mountSourceOf = (entry) => {
    if (typeof entry !== 'string') return String(entry?.source ?? '');
    let depth = 0;
    for (let at = 0; at < entry.length; at += 1) {
      if (entry.startsWith('${', at)) {
        depth += 1;
        at += 1;
      } else if (entry[at] === '}' && depth > 0) depth -= 1;
      else if (entry[at] === ':' && depth === 0) return entry.slice(0, at);
    }
    return entry;
  };
  // What is wrong with a host path a service binds or a volume's device names, if anything:
  // an interpolation with a default or alternative value (the file could spell any path through
  // it), a path that climbs with `..`, and Docker's data root or what holds it, however spelled —
  // read as written and with every variable that may be empty left empty (an unset `${X}` is "";
  // only `${X:?}` cannot be), and a `var/lib/docker` run anywhere in it.
  const hostPathProblem = (text) => {
    const raw = String(text);
    if (/\$\{[A-Za-z_][A-Za-z0-9_]*:?[-+]/.test(raw))
      return 'interpolates a default or alternative value';
    if (raw.split('/').includes('..')) return 'climbs with ..';
    const unset = raw.replace(
      /\$\{[A-Za-z_][A-Za-z0-9_]*(\?[^}]*)?\}|\$[A-Za-z_][A-Za-z0-9_]*/g,
      '',
    );
    for (const spelling of [raw, unset]) {
      const normal = path.posix.normalize(spelling).replace(/\/$/, '') || '/';
      if (['/', '/var', '/var/lib'].includes(normal) || /(^|\/)var\/lib\/docker(\/|$)/.test(normal))
        return "is or holds Docker's data root";
    }
    return null;
  };
  const SOCKET_MOUNT = 'attachment-parser-socket:/run/attachment-parser';
  const SOCKET_ENV = {
    ATTACHMENT_PARSER_SOCKET: '/run/attachment-parser/parser.sock',
    ATTACHMENT_PARSE_TIMEOUT_MS: '${ATTACHMENT_PARSE_TIMEOUT_MS:-60000}',
  };
  if (!service) {
    problems.push('no attachment-parser service');
  } else {
    if (!same(Object.keys(service).sort(), expectedKeys))
      problems.push(
        `its keys are ${JSON.stringify(Object.keys(service).sort())}, not exactly ${JSON.stringify(expectedKeys)}`,
      );
    if (service.build?.dockerfile !== 'packages/attachment-parser/Dockerfile')
      problems.push('it is not built from packages/attachment-parser/Dockerfile');
    if (service.network_mode !== 'none') problems.push('network_mode is not none');
    if (!same(sorted((service.volumes ?? []).map(mountOf)), [SOCKET_MOUNT]))
      problems.push(`its volumes are not exactly ["${SOCKET_MOUNT}"]`);
    if (!sameMap(service.environment, SOCKET_ENV))
      problems.push(`its environment is not exactly ${JSON.stringify(SOCKET_ENV)}`);
    if (service.user !== '0:0') problems.push('user is not "0:0"');
    if (service.restart !== 'unless-stopped') problems.push('restart is not unless-stopped');
    if (service.read_only !== true) problems.push('read_only is not true');
    if (!same(sorted(service.cap_drop), ['ALL'])) problems.push('cap_drop is not [ALL]');
    if (!same(sorted(service.cap_add), ['KILL', 'SETGID', 'SETUID']))
      problems.push('cap_add is not exactly SETUID, SETGID, KILL');
    if (!same(sorted(service.security_opt), ['no-new-privileges:true']))
      problems.push('security_opt is not exactly no-new-privileges:true');
    if (String(service.mem_limit) !== '1g' || String(service.memswap_limit) !== '1g')
      problems.push('mem_limit and memswap_limit are not both 1g (no swap)');
    if (!(Number.isInteger(service.pids_limit) && service.pids_limit > 0))
      problems.push('pids_limit is not a positive integer');
    if (Number(service.cpus) !== 1) problems.push('cpus is not 1');
  }
  const volume = doc.volumes?.['attachment-parser-socket'];
  if (
    !same(Object.keys(volume ?? {}).sort(), ['driver', 'driver_opts']) ||
    !same(Object.keys(volume?.driver_opts ?? {}).sort(), ['device', 'o', 'type'])
  )
    problems.push(
      'volume attachment-parser-socket has keys other than driver and driver_opts (type, device, o)',
    );
  // Another compose file is invisible to this check (credentials review of #1774): `include`
  // brings in its services, and an `extends` that names a `file` brings in a service block from it.
  if (doc.include !== undefined) problems.push('the file includes another compose file');
  for (const [name, other] of Object.entries(doc.services ?? {})) {
    const extended = other?.extends;
    if (extended !== null && typeof extended === 'object' && 'file' in extended)
      problems.push(`${name} extends a service from another file`);
  }
  // A top-level secret's or config's `file:` is bind-mounted into every service that takes it
  // (credentials review of #1774): the same name and host-path rules as a mount.
  for (const kind of ['secrets', 'configs']) {
    for (const [key, declared] of Object.entries(doc[kind] ?? {})) {
      if (declared?.file === undefined) continue;
      if (String(declared.file).includes('attachment-parser'))
        problems.push(`${kind} ${key}'s file names attachment-parser`);
      const problem = hostPathProblem(declared.file);
      if (problem) problems.push(`${kind} ${key}'s file ${declared.file} ${problem}`);
    }
  }
  for (const [key, declared] of Object.entries(doc.volumes ?? {})) {
    if (key === 'attachment-parser-socket') continue;
    if (JSON.stringify(declared ?? {}).includes('attachment-parser'))
      problems.push(`volume ${key} names attachment-parser`);
    if (JSON.stringify([declared?.name ?? null, declared?.external ?? null]).includes('${'))
      problems.push(`volume ${key} interpolates its name`);
    const device = declared?.driver_opts?.device;
    const problem = device === undefined ? null : hostPathProblem(device);
    if (problem) problems.push(`volume ${key}'s device ${device} ${problem}`);
  }
  if (
    volume?.driver !== 'local' ||
    volume?.driver_opts?.type !== 'tmpfs' ||
    volume?.driver_opts?.device !== 'tmpfs' ||
    !/^uid=0,gid=10001,mode=2750(,size=[0-9]+[km])?$/.test(String(volume?.driver_opts?.o ?? ''))
  )
    problems.push(
      'volume attachment-parser-socket is not a local tmpfs with uid=0,gid=10001,mode=2750',
    );
  const kernel = doc.services?.kernel;
  for (const [name, value] of Object.entries(SOCKET_ENV)) {
    if (kernel?.environment?.[name] !== value) problems.push(`kernel's ${name} is not ${value}`);
  }
  const dependsOn = kernel?.depends_on ?? {};
  if ((Array.isArray(dependsOn) ? dependsOn : Object.keys(dependsOn)).includes('attachment-parser'))
    problems.push('kernel depends_on attachment-parser (it must start without it)');
  for (const [name, other] of Object.entries(doc.services ?? {})) {
    const mounts = (other.volumes ?? [])
      .map(mountOf)
      .filter((entry) => entry.split(':')[0] === 'attachment-parser-socket');
    const wanted =
      name === 'attachment-parser'
        ? [SOCKET_MOUNT]
        : name === 'kernel'
          ? [`${SOCKET_MOUNT}:ro`]
          : [];
    if (!same(mounts, wanted))
      problems.push(`${name} mounts attachment-parser-socket as ${JSON.stringify(mounts)}`);
    for (const entry of other.volumes ?? []) {
      const source = mountSourceOf(entry);
      const problem = hostPathProblem(source);
      if (problem) problems.push(`${name} mounts ${source}, which ${problem}`);
    }
    for (const key of ['pid', 'ipc', 'network_mode', 'volumes_from', 'extends']) {
      if (other[key] !== undefined && JSON.stringify(other[key]).includes('${'))
        problems.push(`${name}'s ${key} interpolates (${JSON.stringify(other[key])})`);
    }
    if (name === 'attachment-parser') continue;
    const block = { ...other };
    if (name === 'kernel') {
      const environment = { ...(other.environment ?? {}) };
      for (const [key, value] of Object.entries(SOCKET_ENV)) {
        if (environment[key] === value) delete environment[key];
      }
      block.environment = environment;
      const volumes = [...(other.volumes ?? [])];
      const at = volumes.findIndex((entry) => mountOf(entry) === `${SOCKET_MOUNT}:ro`);
      if (at !== -1) volumes.splice(at, 1);
      block.volumes = volumes;
    }
    if (JSON.stringify(block).includes('attachment-parser'))
      problems.push(
        `${name} names attachment-parser (only the kernel's socket mount and variables may)`,
      );
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(`attachment parser (AT4, I-AP1): ${problem}`);
    process.exitCode = 1;
  } else {
    console.log(
      'attachment parser (AT4, I-AP1): no network, one socket volume, root with SETUID/SETGID/KILL only, read-only, bounded; the kernel mounts the socket read-only',
    );
  }
}

// legacy 236 follow-up: a single-file bind mount from the checkout keeps the inode its container
// started with, so after `git checkout` the container reads the old file until it is recreated —
// and `up -d` recreates only on a changed definition or image. scripts/apply-release.sh compares
// and recreates every such mount of an always-on service (MOUNT_REFRESH); a mount missing from that
// list would silently keep running old content. Directory mounts see new files and are not listed;
// profile-only services (acceptance fixtures) are recreated by their own suites.
{
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const applyRelease = readFileSync(new URL('./apply-release.sh', import.meta.url), 'utf8');
  const listed = (/^MOUNT_REFRESH="([^"]*)"$/m.exec(applyRelease)?.[1] ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .sort();
  const expected = [];
  for (const [name, service] of Object.entries(doc.services ?? {})) {
    if ((service.profiles ?? []).length > 0) continue;
    for (const entry of service.volumes ?? []) {
      const [source, target] =
        typeof entry === 'string' ? entry.split(':') : [entry?.source, entry?.target];
      if (!source?.startsWith('./') || !target) continue;
      const file = source.slice(2);
      let isFile = false;
      try {
        isFile = statSync(path.join(repoRoot, file)).isFile();
      } catch {
        isFile = false;
      }
      if (isFile) expected.push(`${name}:${file}:${target}`);
    }
  }
  expected.sort();
  if (JSON.stringify(listed) !== JSON.stringify(expected)) {
    console.error(
      `mount refresh (legacy 236): apply-release.sh MOUNT_REFRESH is ${JSON.stringify(listed)}, docker-compose.yml's single-file mounts of always-on services are ${JSON.stringify(expected)}`,
    );
    process.exitCode = 1;
  } else {
    console.log(
      `mount refresh (legacy 236): ${expected.length} single-file mounts, all refreshed by apply-release.sh`,
    );
  }
}

// legacy 1070 (leftover 58 before it): a directory an always-on service writes under NEXTTIME_DATA
// holds state that exists nowhere else, so it is either in backup.sh's BACKUP_SOURCES — and then
// mounted read-only into `backup`, which reads nothing else — or one of the three kept out of the
// files archive on purpose. gate-host/ (every hosted gate's encrypted credentials and idempotency
// store) was missing from both for as long as the gate host existed, as llm-proxy/ and models/
// were before leftover 58; a check, not a reviewer's memory, now catches the next one.
{
  const NOT_ARCHIVED = new Map([
    ['pgdata', 'the database itself: pg_dump covers it'],
    ['secrets', 'credentials: never archived, kept apart (docs/runbooks/backup-restore.md)'],
    ['backups', 'the backups themselves'],
  ]);
  const problems = [];
  const backupSh = readFileSync(new URL('../deploy/backup/backup.sh', import.meta.url), 'utf8');
  const sources = (/^BACKUP_SOURCES="([^"]*)"$/m.exec(backupSh)?.[1] ?? '')
    .split(/\s+/)
    .filter(Boolean);
  if (sources.length === 0)
    problems.push('deploy/backup/backup.sh has no BACKUP_SOURCES="..." line');
  // The three kept out stay out: secrets/ listed (and mounted) would otherwise pass as "archived".
  for (const d of sources.filter((d) => NOT_ARCHIVED.has(d)))
    problems.push(
      `BACKUP_SOURCES names ${d}, which is kept out on purpose (${NOT_ARCHIVED.get(d)})`,
    );
  const dataMount = (entry) => {
    const text = typeof entry === 'string' ? entry : '';
    const m = /^\$\{NEXTTIME_DATA(?::\?)?\}\/([^/:]+)(\/[^:]*)?:([^:]+)(?::(ro|rw))?$/.exec(text);
    return m ? { top: m[1], rest: m[2] ?? '', target: m[3], readOnly: m[4] === 'ro' } : undefined;
  };
  const backup = doc.services?.backup;
  const backupReads = [];
  for (const entry of backup?.volumes ?? []) {
    const mount = dataMount(entry);
    if (!mount) continue;
    if (mount.top === 'backups') {
      if (mount.rest || mount.readOnly)
        problems.push('backup must mount backups/ whole and writable');
      continue;
    }
    if (!mount.readOnly)
      problems.push(`backup mounts ${mount.top}/ writable; a source is read-only`);
    if (mount.rest || mount.target !== `/data/${mount.top}`)
      problems.push(`backup mounts ${entry}; a source is the whole directory at /data/<dir>`);
    backupReads.push(mount.top);
  }
  const missingMounts = sources.filter((d) => !backupReads.includes(d));
  const unlisted = backupReads.filter((d) => !sources.includes(d));
  if (missingMounts.length > 0)
    problems.push(`BACKUP_SOURCES names ${missingMounts.join(', ')} but backup does not mount it`);
  if (unlisted.length > 0)
    problems.push(`backup mounts ${unlisted.join(', ')} that BACKUP_SOURCES does not archive`);
  for (const [name, service] of Object.entries(doc.services ?? {})) {
    if ((service.profiles ?? []).length > 0 || name === 'backup') continue;
    for (const entry of service.volumes ?? []) {
      const mount = dataMount(entry);
      if (!mount || mount.readOnly) continue;
      if (!sources.includes(mount.top) && !NOT_ARCHIVED.has(mount.top))
        problems.push(
          `${name} writes \${NEXTTIME_DATA}/${mount.top}${mount.rest}, which no backup archives (add ${mount.top} to BACKUP_SOURCES and to backup's mounts)`,
        );
    }
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(`backup coverage (legacy 1070): ${problem}`);
    process.exitCode = 1;
  } else {
    console.log(
      `backup coverage (legacy 1070): every written data directory is archived (${sources.join(' ')}) or kept apart on purpose (${[...NOT_ARCHIVED.keys()].join(' ')})`,
    );
  }
}

// The runbooks have the operator allow an older runtime image in `.env` before an administrator
// puts it back (docs/runbooks/pi-upgrade.md §7, operations.md §13); the variable has to reach
// worker-supervisor, or every such image is refused (409 image_not_allowed).
{
  const env = doc.services?.['worker-supervisor']?.environment ?? {};
  const passed = '${WORKER_IMAGE_ALLOWLIST:-}';
  const ok = Array.isArray(env)
    ? env.includes(`WORKER_IMAGE_ALLOWLIST=${passed}`)
    : env.WORKER_IMAGE_ALLOWLIST === passed;
  if (ok) {
    console.log('runtime images: worker-supervisor reads WORKER_IMAGE_ALLOWLIST from .env');
  } else {
    console.error(
      `runtime images: worker-supervisor must pass WORKER_IMAGE_ALLOWLIST: "${passed}" — without it an older runtime image can never be put back (docs/runbooks/pi-upgrade.md §7)`,
    );
    process.exitCode = 1;
  }
}

// legacy 1071: Docker's default json-file driver never rotates unless the host's daemon config says
// so, and that is outside this repository. Every service takes the one `x-logging` anchor (a size
// and a file-count cap), and worker-supervisor sets the same two caps on the entry, admin and
// Worker containers it creates itself through the Docker API (CONTAINER_LOG_MAX_SIZE / _FILE).
{
  const problems = [];
  const anchor = doc['x-logging'];
  // [max-size, max-file] as a JSON string, so two caps compare equal only when both match.
  const capsOf = (logging) =>
    logging?.driver === 'json-file' &&
    logging.options?.['max-size'] &&
    logging.options?.['max-file']
      ? JSON.stringify([String(logging.options['max-size']), String(logging.options['max-file'])])
      : undefined;
  const anchorCaps = capsOf(anchor);
  if (!anchorCaps) problems.push('x-logging must be a json-file driver with max-size and max-file');
  for (const [name, service] of Object.entries(doc.services ?? {})) {
    if (capsOf(service.logging) !== anchorCaps) problems.push(`${name} does not take x-logging`);
  }
  const supervisorEnv = doc.services?.['worker-supervisor']?.environment ?? {};
  const envOf = (key) =>
    Array.isArray(supervisorEnv)
      ? supervisorEnv.find((line) => String(line).startsWith(`${key}=`))?.slice(key.length + 1)
      : supervisorEnv[key];
  if (
    anchorCaps &&
    JSON.stringify([
      String(envOf('CONTAINER_LOG_MAX_SIZE')),
      String(envOf('CONTAINER_LOG_MAX_FILE')),
    ]) !== anchorCaps
  )
    problems.push(
      'worker-supervisor must pass x-logging max-size / max-file as CONTAINER_LOG_MAX_SIZE / CONTAINER_LOG_MAX_FILE',
    );
  if (problems.length > 0) {
    for (const problem of problems) console.error(`log rotation (legacy 1071): ${problem}`);
    process.exitCode = 1;
  } else {
    const [maxSize, maxFile] = JSON.parse(anchorCaps);
    console.log(
      `log rotation (legacy 1071): every service and every worker-supervisor container capped at ${maxSize} × ${maxFile}`,
    );
  }
}

// Legacy 1219: a host's kernel may have no IPv6 (`ipv6.disable=1`). The docker-socket-proxy image
// binds `[::]:2375` unless DISABLE_IPV6 is set, and there it exits at start: nothing that waits for
// it comes up. BIND_CONFIG would win over DISABLE_IPV6 in the image's entrypoint, so it stays unset.
// A proxy then answers on IPv4 only, so its networks stay IPv4 and its healthcheck asks the IPv4
// address (`localhost` can also name ::1).
{
  const problems = [];
  const proxies = Object.entries(doc.services ?? {}).filter(([, service]) =>
    /docker-socket-proxy(?:[:@]|$)/.test(String(service?.image)),
  );
  if (proxies.length === 0) problems.push('no service runs the docker-socket-proxy image');
  for (const [name, service] of proxies) {
    const env = Array.isArray(service.environment)
      ? Object.fromEntries(service.environment.map((line) => String(line).split(/=(.*)/s, 2)))
      : (service.environment ?? {});
    if (env.DISABLE_IPV6 !== '1') problems.push(`${name} does not set DISABLE_IPV6: "1"`);
    if ('BIND_CONFIG' in env)
      problems.push(`${name} sets BIND_CONFIG, which overrides DISABLE_IPV6`);
    if (![service.healthcheck?.test].flat().includes('http://127.0.0.1:2375/_ping'))
      problems.push(`${name}'s healthcheck does not ask http://127.0.0.1:2375/_ping`);
    for (const network of [service.networks ?? []].flat())
      if (doc.networks?.[network]?.enable_ipv6)
        problems.push(`${name}'s network ${network} enables IPv6`);
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(`host without IPv6 (legacy 1219): ${problem}`);
    process.exitCode = 1;
  } else {
    console.log(
      `host without IPv6 (legacy 1219): ${proxies.length} docker socket proxies bind IPv4 only`,
    );
  }
}

// Legacy 1164, 1221: what each docker-socket-proxy lets through, and that nothing goes round it. Each
// is its clients' way to the Docker Engine, on a network with nobody else on it: whoever is on it may
// ask what the proxy lets through. Each mounts a rule file of its own (legacy 1281), with which the
// image's switches do nothing, and the file is held to the very lines below. An edit here is a change
// to what a service may ask of Docker: it goes with the service's own client, never alone.
{
  const SOCKET = '/var/run/docker.sock:/var/run/docker.sock:ro';
  const KEYS = [
    ...['logging', 'image', 'environment', 'volumes', 'networks', 'healthcheck', 'restart'],
    ...['read_only', 'tmpfs', 'cap_drop', 'security_opt'],
  ];
  const ID = '[a-zA-Z0-9][a-zA-Z0-9_.-]*';
  const PROXIES = {
    'docker-socket-proxy': {
      network: 'dockerapi',
      clients: ['agent-host', 'worker-supervisor'],
      rules: './deploy/docker-proxy-runtime/haproxy.cfg.template',
      allow: [
        '{ method GET } { path -m str /_ping /containers/json /networks /events }',
        `{ method GET } { path -m reg ^/containers/${ID}/(json|logs)$ }`,
        '{ method POST } { path -m str /containers/create }',
        `{ method POST } { path -m reg ^/containers/${ID}/(start|stop)$ }`,
        `{ method DELETE } { path -m reg ^/containers/${ID}$ }`,
        `{ method POST } { path -m reg ^/containers/${ID}/attach$ }`,
      ],
      events: true,
    },
    'docker-socket-proxy-images': {
      network: 'dockerapi-images',
      clients: ['worker-supervisor'],
      rules: './deploy/docker-proxy-images/haproxy.cfg.template',
      allow: [
        '{ method GET } { path -m str /_ping /images/json }',
        '{ method GET } { path -m reg ^/images/([a-zA-Z0-9][a-zA-Z0-9_.:@-]*/)+json$ }',
      ],
    },
    'docker-socket-proxy-gate': {
      network: 'dockerapi-gate',
      clients: ['gatekeeper-docker'],
      rules: './deploy/docker-proxy-gate/haproxy.cfg.template',
      allow: [
        '{ method GET } { path -m str /_ping /containers/json }',
        `{ method GET } { path -m reg ^/containers/${ID}/(json|logs)$ }`,
        `{ method POST } { path -m reg ^/containers/${ID}/(restart|start|stop)$ }`,
      ],
    },
    'docker-socket-proxy-collector': {
      network: 'dockerapi-collector',
      clients: ['collector-host-inventory'],
      rules: './deploy/docker-proxy-collector/haproxy.cfg.template',
      allow: [
        '{ method GET } { path -m str /_ping /info /containers/json /images/json /networks /volumes }',
      ],
    },
  };
  // A rule file's `global` and `defaults`: the image's own, which check-docker-proxy-rules.mjs
  // compares with the image. sha256 of their lines, without indentation, comments and empty lines.
  const IMAGE_PART = '25ae0ff485177a365db6f2e78e78420511bef5eb466486a9bbd81536d432bca8';
  const rulesDir = process.argv[3] ?? fileURLToPath(new URL('..', import.meta.url));

  // Where the socket is or what holds it, however the path is spelled.
  const holdsSocket = (source) =>
    /^\/((var\/)?run\/?|var\/?)?$/.test(
      path.posix.normalize(String(source).replace(/\$\{\w+\}|\$\w+/g, '')),
    );
  // What gives a service another's mounts or network, or the socket itself, without naming it.
  const BORROWING = ['extends', 'use_api_socket', 'volumes_from'];

  const problems = [];
  const all = Object.entries(doc.services ?? {});
  const images = new Set(Object.keys(PROXIES).map((name) => doc.services?.[name]?.image));
  if (images.size !== 1) problems.push('the proxies do not all run one and the same image');
  for (const [name, service] of all) {
    const rest = { ...service };
    if (PROXIES[name]) rest.volumes = undefined;
    else if (/docker-socket-proxy(?:[:@]|$)/.test(String(service?.image)))
      problems.push(`${name} runs the proxy image and is not in this check's table`);
    const sources = (rest.volumes ?? []).map((entry) =>
      typeof entry === 'string' ? entry.split(':')[0] : entry?.source,
    );
    if (JSON.stringify(rest).includes('docker.sock') || sources.some(holdsSocket))
      problems.push(`${name} names docker.sock or mounts what holds it; only the proxies may`);
    if (PROXIES[name]) continue; // its keys are held below
    for (const key of BORROWING.filter((key) => key in rest))
      problems.push(`${name} has ${key}, by which it could reach Docker past the proxies`);
    if (![undefined, 'none'].includes(rest.network_mode))
      problems.push(`${name}'s network_mode may only be none, not ${rest.network_mode}`);
  }
  const devices = Object.values(doc.volumes ?? {}).map((volume) => volume?.driver_opts?.device);
  if (
    JSON.stringify([doc.volumes, doc.secrets, doc.configs]).includes('docker.sock') ||
    devices.some(holdsSocket)
  )
    problems.push('a top-level volume, secret or config names docker.sock or what holds it');
  // The table names networks by their key here; another name for one would put a service on it unseen.
  for (const [key, network] of Object.entries(doc.networks ?? {})) {
    const named = ['name', 'external'].filter((field) => field in (network ?? {}));
    if (named.length > 0)
      problems.push(
        `the network ${key} has ${named.join(' and ')}, by which it could be the network of a proxy`,
      );
  }
  for (const [name, { network, clients, rules, allow, events }] of Object.entries(PROXIES)) {
    const service = doc.services?.[name];
    if (!service) {
      problems.push(`no service ${name}`);
      continue;
    }
    const exactly = (what, got, expected) => {
      if (!isDeepStrictEqual(got, expected))
        problems.push(
          `${name}'s ${what} must be ${JSON.stringify(expected)}, not ${JSON.stringify(got)}`,
        );
    };
    // No ports, network_mode, command, entrypoint, env_file, … without an edit here.
    exactly('keys', Object.keys(service).sort(), [...KEYS].sort());
    exactly('networks', service.networks, [network]);
    exactly(`network ${network}`, doc.networks?.[network]?.internal, true);
    const members = all
      .filter(([, { networks = [] }]) => [networks, Object.keys(networks)].flat().includes(network))
      .map(([member]) => member);
    exactly('clients', members.filter((member) => member !== name).sort(), clients);
    exactly('environment', service.environment, { DISABLE_IPV6: '1' });
    const mount = {
      type: 'bind',
      source: rules,
      target: '/usr/local/etc/haproxy/haproxy.cfg.template',
      read_only: true,
      bind: { create_host_path: false },
    };
    exactly('volumes', service.volumes, [SOCKET, mount]);
    const SERVER = 'server dockersocket $SOCKET_PATH';
    const expected = [
      ...['backend dockerbackend', SERVER],
      // The image's own way for a stream that may be silent for long.
      ...(events ? ['backend docker-events', SERVER, 'timeout server 0'] : []),
      ...['frontend dockerfrontend', 'bind ${BIND_CONFIG}'],
      ...allow.map((condition) => `http-request allow if ${condition}`),
      'http-request deny',
      ...(events ? ['use_backend docker-events if { path -m str /events }'] : []),
      'default_backend dockerbackend',
    ];
    let lines = [];
    try {
      lines = readFileSync(path.join(rulesDir, rules), 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '' && !line.startsWith('#'));
    } catch (error) {
      problems.push(`${rules} cannot be read: ${error.code}`);
      continue;
    }
    exactly(
      `rules, the last ${expected.length} lines of ${rules},`,
      lines.slice(-expected.length),
      expected,
    );
    const imagePart = createHash('sha256')
      .update(lines.slice(0, -expected.length).join('\n'))
      .digest('hex');
    exactly(`global and defaults in ${rules} (sha256)`, imagePart, IMAGE_PART);
  }
  if (problems.length > 0) {
    for (const problem of problems)
      console.error(`docker socket proxies (legacy 1164): ${problem}`);
    process.exitCode = 1;
  } else {
    console.log(
      `docker socket proxies (legacy 1164): ${Object.keys(PROXIES).length}, each on an internal network with its clients alone and under a rule file open to what is listed here`,
    );
  }
}
