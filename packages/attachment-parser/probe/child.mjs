// A stand-in for the reader child (design §11, I-AP2), started by isolation.mjs the way the parser
// starts every child — as 10002, through choom, with the same flags — and trying, one by one, what a
// file that took over a reader could try: the parent's memory and environment, a signal to the
// parent, the socket's directory, a file anywhere, another process, code from a string. `permission`: under the child's real flags
// (Node's permission model, reading only /app). `os`: the same user without the permission model,
// so what stops it there is the operating system alone — the second layer, checked on its own.
// Prints one JSON object: each attempt's error code, or "allowed".

import { spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';

const attempt = (fn) => {
  try {
    fn();
    return 'allowed';
  } catch (error) {
    return error?.code ?? error?.name ?? 'error';
  }
};

const report = {
  mode: process.argv[2],
  parentMemory: attempt(() => closeSync(openSync('/proc/1/mem', 'r'))),
  parentMaps: attempt(() => readFileSync('/proc/1/maps')),
  parentEnvironment: attempt(() => readFileSync('/proc/1/environ')),
  signalParent: attempt(() => process.kill(1, 0)),
  writeSocketDirectory: attempt(() => writeFileSync('/run/attachment-parser/child-was-here', '')),
  // Owner-only, as a file there would have to be: what is tried is creating one at all — /tmp is
  // where a user that is not root could, were the root not read-only.
  writeFile: attempt(() => writeFileSync('/tmp/child-was-here', '', { mode: 0o600 })),
  listSocketDirectory: attempt(() => readdirSync('/run/attachment-parser')),
  startProcess: attempt(() => {
    const result = spawnSync('/bin/true');
    if (result.error) throw result.error;
  }),
  codeFromString: attempt(() => new Function('return 1')()),
};

if (report.mode === 'os') {
  const status = readFileSync('/proc/self/status', 'utf8');
  const field = (name) => new RegExp(`^${name}:[ \\t]*(.*)$`, 'm').exec(status)?.[1]?.trim();
  Object.assign(report, {
    uid: field('Uid'),
    gid: field('Gid'),
    groups: field('Groups'),
    capEff: field('CapEff'),
    capPrm: field('CapPrm'),
    capAmb: field('CapAmb'),
    noNewPrivs: field('NoNewPrivs'),
    oomScoreAdj: readFileSync('/proc/self/oom_score_adj', 'utf8').trim(),
  });
}

process.stdout.write(`${JSON.stringify(report)}\n`);
