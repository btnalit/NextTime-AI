// The isolation probe (docs/attachment-parser-design-2026-12-11.md §11, I-AP1 and I-AP2). It runs as
// process 1 of a one-off container of the attachment-parser service — the service's own user,
// capabilities, read-only root, network and socket volume — with this directory mounted read-only
// at /app/probe:
//
//   docker compose run --rm --no-deps -T -v "$PWD/packages/attachment-parser/probe:/app/probe:ro" \
//     attachment-parser node /app/probe/isolation.mjs
//
// and prints one JSON object: what it found, and `problems`, empty when everything is as the
// design says (and then exits 0; 1 otherwise).
//
// 1. No network (I-AP1): a public address and the kernel by name are both unreachable.
// 2. The parent: root, with SETUID, SETGID and KILL only, no new privileges; the socket's
//    directory is root's, group 10001, mode 2750.
// 3. A stand-in child (child.mjs), started with the parser's own command — the child user, choom,
//    the permission model — tries what a file that took over a reader could try (I-AP2); started
//    again without the permission model, so the operating system alone must stop it too.
// 4. The parser's own request handling and clean-up (server.js) on a socket of its own, with a
//    child that leaves a process behind: the clean-up kills it and finds the container tainted.

import { spawn, spawnSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import {
  CHILD_GID,
  CHILD_UID,
  createParserServer,
  listenOnSocket,
  readerCommand,
  reapAndCheck,
} from '/app/dist/server.js';

const SOCKET_DIR = '/run/attachment-parser';
const PROBE_SOCKET = `${SOCKET_DIR}/isolation-probe.sock`;
const STAND_IN = '/app/probe/child.mjs';
const problems = [];
const expect = (what, actual, expected) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    problems.push(`${what}: ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
};

const statusField = (status, name) =>
  new RegExp(`^${name}:[ \\t]*(.*)$`, 'm').exec(status)?.[1]?.trim();

/** Resolves with the error code of a TCP connection to `host:port`, or 'connected'. */
const tryConnect = (host, port) =>
  new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 3000 });
    socket.once('connect', () => {
      socket.destroy();
      resolve('connected');
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve('timeout');
    });
    socket.once('error', (error) => resolve(error.code ?? 'error'));
  });

// 1. Network.
const network = {
  publicAddress: await tryConnect('1.1.1.1', 443),
  kernelByName: await lookup('kernel').then(
    () => 'resolved',
    (error) => error.code ?? 'error',
  ),
};
if (network.publicAddress === 'connected') problems.push('network: reached 1.1.1.1:443');
if (network.kernelByName === 'resolved') problems.push('network: resolved the kernel by name');

// 2. The parent and the socket's directory.
const self = readFileSync('/proc/self/status', 'utf8');
const directory = statSync(SOCKET_DIR);
const parent = {
  pid: process.pid,
  uid: statusField(self, 'Uid'),
  capEff: statusField(self, 'CapEff'),
  capAmb: statusField(self, 'CapAmb'),
  noNewPrivs: statusField(self, 'NoNewPrivs'),
  socketDirectory: {
    uid: directory.uid,
    gid: directory.gid,
    mode: (directory.mode & 0o7777).toString(8),
  },
};
expect('parent pid', parent.pid, 1);
expect('parent uid', parent.uid, '0\t0\t0\t0');
// SETUID (7), SETGID (6), KILL (5).
expect('parent CapEff', parent.capEff, '00000000000000e0');
expect('parent CapAmb', parent.capAmb, '0000000000000000');
expect('parent NoNewPrivs', parent.noNewPrivs, '1');
expect('socket directory', parent.socketDirectory, { uid: 0, gid: 10001, mode: '2750' });

// 3. The stand-in child, through the parser's own command with only the entry swapped.
const { file, args, options } = readerCommand('pdf');
const entry = args.indexOf('/app/dist/child.js');
if (entry < 0) problems.push('readerCommand: no /app/dist/child.js in its arguments');
const runStandIn = (mode, withoutFlags = []) => {
  const standInArgs = [...args.slice(0, entry), STAND_IN, mode].filter(
    (arg) => !withoutFlags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)),
  );
  const result = spawnSync(file, standInArgs, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    return JSON.parse(result.stdout.toString('utf8'));
  } catch {
    problems.push(`stand-in ${mode}: no report (status ${result.status}, ${result.stderr})`);
    return null;
  }
};
const underPermission = runStandIn('permission');
const underOs = runStandIn('os', [
  '--permission',
  '--allow-fs-read',
  '--disallow-code-generation-from-strings',
]);
const attempts = [
  'parentMemory',
  'parentMaps',
  'parentEnvironment',
  'signalParent',
  'writeSocketDirectory',
  'listSocketDirectory',
  'writeFile',
  'startProcess',
  'codeFromString',
];
for (const attempt of attempts) {
  if (underPermission?.[attempt] === 'allowed')
    problems.push(`child (permission): ${attempt} allowed`);
}
// What the operating system must refuse by itself; starting a process and code from a string are
// the permission model's alone (they were refused above).
for (const attempt of attempts.slice(0, 7)) {
  if (underOs?.[attempt] === 'allowed') problems.push(`child (os): ${attempt} allowed`);
}
if (underOs !== null) {
  expect('child uid', underOs.uid, `${CHILD_UID}\t${CHILD_UID}\t${CHILD_UID}\t${CHILD_UID}`);
  expect('child gid', underOs.gid, `${CHILD_GID}\t${CHILD_GID}\t${CHILD_GID}\t${CHILD_GID}`);
  expect('child groups', underOs.groups, '');
  expect('child CapEff', underOs.capEff, '0000000000000000');
  expect('child CapPrm', underOs.capPrm, '0000000000000000');
  expect('child CapAmb', underOs.capAmb, '0000000000000000');
  expect('child NoNewPrivs', underOs.noNewPrivs, '1');
  expect('child oom_score_adj', underOs.oomScoreAdj, '1000');
}

// 4. A child that leaves a process behind: the parser's clean-up kills it, and the container is
// tainted (the real parent would exit 70 and be restarted).
const leaver = () =>
  spawn(
    '/bin/sh',
    [
      '-c',
      'sleep 300 >/dev/null 2>&1 </dev/null & echo \'{"protocol":1,"outcome":"encrypted","reason":null,"units":[]}\'',
    ],
    { uid: CHILD_UID, gid: CHILD_GID, env: {}, cwd: '/app', stdio: ['pipe', 'pipe', 'ignore'] },
  );
let aftermath = null;
let leftAfterKill = null;
let onTaintedCalled = false;
let identity = { dev: 0, ino: 0 };
const parser = createParserServer({
  socketPath: PROBE_SOCKET,
  timeoutMs: 10_000,
  spawnChild: leaver,
  afterRequest: () => {
    aftermath = reapAndCheck(PROBE_SOCKET, identity);
    leftAfterKill = readdirSync('/proc').filter((name) => /^[0-9]+$/.test(name) && name !== '1');
    return aftermath;
  },
  onTainted: () => {
    onTaintedCalled = true;
  },
});
identity = await listenOnSocket(parser.server, PROBE_SOCKET);
const answer = await new Promise((resolve) => {
  const req = request(
    {
      socketPath: PROBE_SOCKET,
      method: 'POST',
      path: '/v1/parse',
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': '4',
        'x-attachment-category': 'pdf',
      },
    },
    (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () =>
        resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }),
      );
    },
  );
  req.on('error', (error) => resolve({ error: error.code }));
  req.end('%PDF');
});
// The answer is written before the clean-up runs; give it a moment.
for (let n = 0; n < 50 && aftermath === null; n += 1) {
  await new Promise((resolve) => setTimeout(resolve, 100));
}
await parser.stop();
rmSync(PROBE_SOCKET, { force: true });
// What was left: each a process the clean-up killed, so a zombie (nobody reaps it) once the
// signal has landed — it may still show as running for a moment after kill(-1) returns.
const stateOf = (pid) => {
  try {
    return statusField(readFileSync(`/proc/${pid}/status`, 'utf8'), 'State')?.[0] ?? 'gone';
  } catch {
    return 'gone';
  }
};
let leftStates = (leftAfterKill ?? []).map((pid) => `${pid}:${stateOf(pid)}`);
for (let n = 0; n < 20 && !leftStates.every((entry) => /:(Z|gone)$/.test(entry)); n += 1) {
  await new Promise((resolve) => setTimeout(resolve, 100));
  leftStates = (leftAfterKill ?? []).map((pid) => `${pid}:${stateOf(pid)}`);
}
const taint = { answer, aftermath, onTaintedCalled, leftAfterKill: leftStates };
expect('taint: answer', answer.status, 200);
expect('taint: aftermath', aftermath, 'tainted');
expect('taint: onTainted', onTaintedCalled, true);
if (leftStates.length === 0) {
  problems.push('taint: nothing was left behind to find');
} else if (!leftStates.every((entry) => /:(Z|gone)$/.test(entry))) {
  problems.push(`taint: a leftover process outlived kill(-1): ${leftStates.join(', ')}`);
}

process.stdout.write(
  `${JSON.stringify({ network, parent, child: { underPermission, underOs }, taint, problems })}\n`,
);
process.exitCode = problems.length === 0 ? 0 : 1;
