// The container probe of the attachment parser (docs/attachment-parser-design-2026-12-11.md §11):
// against the running service of a compose stack — the only place with its user, capabilities,
// read-only root, no network, `mem_limit` and `pids_limit` — through the kernel's read-only mount
// of the socket. Run it on the machine that runs the stack, after building the package (its
// dist/testing helpers make the inputs):
//
//   pnpm --filter @nexttime/attachment-parser... build
//   node packages/attachment-parser/probe/run.mjs [--sudo] --compose-file docker-compose.yml …
//
// It runs `docker compose` itself (`sudo docker compose` with `--sudo`) with each `--compose-file`
// as a `-f`: it is given file names, never a command line to run.
//
// It prints one line per check and exits 1 if any failed. The last checks stop and start the
// service. The inputs are made here, never stored: a 50 MiB PDF of 500 pages, a table near the
// text limit, a PDF whose content stream inflates to 2 GiB.

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { createDeflate } from 'node:zlib';
import { ATTACHMENT_PARSER_LIMITS } from '@nexttime/shared';
import { readAttachment } from '../dist/read.js';
import { fixture, malformedCorpus } from '../dist/testing/corpus.js';
import { docx, p, wordDocument, xlsx } from '../dist/testing/office.js';
import { pdf } from '../dist/testing/pdf.js';

const MIB = 1024 * 1024;
const option = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const composeFiles = process.argv.flatMap((arg, at, all) =>
  arg === '--compose-file' && at + 1 < all.length ? [all[at + 1]] : [],
);
const SUDO = process.argv.includes('--sudo');
const COMPOSE_COMMAND = SUDO ? 'sudo' : 'docker';
const COMPOSE_PREFIX = [
  ...(SUDO ? ['docker'] : []),
  'compose',
  ...composeFiles.flatMap((file) => ['-f', file]),
];
const CLIENT = option('client', 'kernel');
const SERVICE = 'attachment-parser';
const SEND = readFileSync(new URL('./send.mjs', import.meta.url), 'utf8');

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}\n`);
};

const run = (file, args, input) => {
  const result = spawnSync(file, args, { input, maxBuffer: 256 * MIB });
  if (result.error) throw result.error;
  return {
    status: result.status,
    stdout: result.stdout.toString('utf8'),
    stderr: result.stderr.toString('utf8'),
  };
};
const compose = (...args) => run(COMPOSE_COMMAND, [...COMPOSE_PREFIX, ...args]);
const docker = (...args) => run('docker', args);

/** Runs the client in the kernel's container; one parsed JSON line per answer. */
function send(mode, args = [], input = Buffer.alloc(0)) {
  const result = run(
    COMPOSE_COMMAND,
    [
      ...COMPOSE_PREFIX,
      'exec',
      '-T',
      CLIENT,
      'node',
      '--input-type=module',
      '-e',
      SEND,
      '--',
      mode,
      ...args,
    ],
    input,
  );
  if (result.status !== 0) throw new Error(`client ${mode}: ${result.stderr.trim()}`);
  return result.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
const parse = (category, bytes) => send('parse', [category], bytes)[0];

const containerId = compose('ps', '-q', SERVICE).stdout.trim();
if (!containerId) {
  process.stderr.write(`${SERVICE} is not running\n`);
  process.exit(1);
}
const inspect = () => JSON.parse(docker('inspect', containerId).stdout)[0];
const started = inspect();

// --- The container as it runs (I-AP1, §10.1) ---
const caps = (list) => (list ?? []).map((cap) => cap.replace(/^CAP_/, '')).sort();
const host = started.HostConfig;
check('runs as root (the parent)', started.Config.User === '0:0', started.Config.User);
check('no network', host.NetworkMode === 'none', host.NetworkMode);
check('read-only root', host.ReadonlyRootfs === true);
check('drops every capability', isDeepStrictEqual(caps(host.CapDrop), ['ALL']));
check(
  'adds SETUID, SETGID and KILL only',
  isDeepStrictEqual(caps(host.CapAdd), ['KILL', 'SETGID', 'SETUID']),
  caps(host.CapAdd).join(','),
);
// Exactly the one option: one more beside it (`seccomp=unconfined`, `apparmor=unconfined`) would
// still have no new privileges and pass a check that looks for it alone.
check(
  'no new privileges, and no other security option',
  (host.SecurityOpt ?? []).length === 1 && /^no-new-privileges(:true)?$/.test(host.SecurityOpt[0]),
  JSON.stringify(host.SecurityOpt),
);
check('not privileged', host.Privileged === false);
check(
  'no devices',
  (host.Devices ?? []).length === 0 && (host.DeviceCgroupRules ?? []).length === 0,
);
// Its own namespaces: none shared with the host or another container.
const shared = (mode) => /^(host|container:|service:)/.test(mode ?? '');
check('its own process namespace', !shared(host.PidMode), host.PidMode);
check('its own IPC namespace', !shared(host.IpcMode), host.IpcMode);
check('its own UTS and user namespaces', !shared(host.UTSMode) && !shared(host.UsernsMode));
check('memory 1 GiB, no swap', host.Memory === 1024 * MIB && host.MemorySwap === 1024 * MIB);
check('one CPU', host.NanoCpus === 1e9);
check('a pids limit', host.PidsLimit > 0, String(host.PidsLimit));
check('no init (the parent is process 1)', host.Init !== true);
check('no healthcheck', started.Config.Healthcheck === undefined);
check('restarts unless stopped', host.RestartPolicy?.Name === 'unless-stopped');
check(
  'one mount: the socket directory',
  started.Mounts.length === 1 && started.Mounts[0].Destination === '/run/attachment-parser',
  started.Mounts.map((mount) => mount.Destination).join(','),
);

// --- The image (§5, §10.1; the permission model follows links) ---
const image = docker(
  'run',
  '--rm',
  '--network',
  'none',
  '--entrypoint',
  'sh',
  started.Image,
  '-c',
  [
    "find /app -name '*.node' | sed 's/^/native /'",
    'find /app -type l | while read -r l; do case "$(readlink -f "$l")" in /app/*) ;; *) echo "outside $l";; esac; done',
    "find /app ! -type l -perm /022 | sed 's/^/writable /'",
    "find /app ! -user root | sed 's/^/owner /'",
    'test -x /usr/bin/choom || echo "no choom"',
  ].join('; '),
);
check(
  'image: no native addon, no link out of /app, nothing writable or not root’s, choom present',
  image.status === 0 && image.stdout.trim() === '',
  image.stdout.trim().split('\n').slice(0, 5).join('; '),
);

// --- Pids, sampled for the whole run (§10.1: the limit is twice the peak) ---
const cgroupPids = (() => {
  try {
    const lines = readFileSync(`/proc/${started.State.Pid}/cgroup`, 'utf8').trim().split('\n');
    const v1 = lines.find((line) => line.split(':')[1]?.split(',').includes('pids'));
    const path = v1
      ? `/sys/fs/cgroup/pids${v1.split(':')[2]}`
      : `/sys/fs/cgroup${lines[0].split(':')[2]}`;
    readFileSync(`${path}/pids.current`);
    return `${path}/pids.current`;
  } catch {
    return null;
  }
})();
let pidsPeak = 0;
const samplePids = () => {
  try {
    const now = cgroupPids
      ? Number(readFileSync(cgroupPids, 'utf8'))
      : Number(docker('stats', '--no-stream', '--format', '{{.PIDs}}', containerId).stdout);
    if (Number.isFinite(now)) pidsPeak = Math.max(pidsPeak, now);
  } catch {
    // The container may be between processes; the next sample counts.
  }
};
// `send` blocks, so sampling runs in a child of its own when the cgroup file is readable.
const sampler =
  cgroupPids === null
    ? null
    : run('sh', [
        '-c',
        `( while :; do cat ${cgroupPids} 2>/dev/null; sleep 0.05; done ) > /dev/shm/at4b-pids.$$ 2>&1 & echo $! /dev/shm/at4b-pids.$$`,
      ]).stdout.trim();
samplePids();

// --- Health, and the samples read as the readers read them in-process (I-AP2: the same answers) ---
const health = send('health')[0];
check('health through the kernel’s read-only mount', health.status === 200, JSON.stringify(health));
for (const [name, category] of [
  ['sample.docx', 'document'],
  ['sample.xlsx', 'table'],
  ['sample.pdf', 'pdf'],
  ['encrypted.pdf', 'pdf'],
  ['owner-password.pdf', 'pdf'],
]) {
  const bytes = fixture(name);
  const local = await readAttachment(bytes, category);
  const remote = parse(category, bytes);
  check(
    `${name}: the service answers as the readers do in-process`,
    remote.status === 200 &&
      remote.outcome === local.outcome &&
      remote.reason === local.reason &&
      isDeepStrictEqual(remote.units, local.units),
    `${remote.outcome}${remote.reason ? `/${remote.reason}` : ''}, ${remote.chars} chars`,
  );
}

// --- One file never shows in the next one's answer (I-AP2) ---
const first = `FIRST-${randomUUID()}`;
const second = `SECOND-${randomUUID()}`;
const one = (text) => docx({ document: wordDocument(p(text)) });
const [answerOne, answerTwo] = [parse('document', one(first)), parse('document', one(second))];
check(
  'two files in a row: each answer has its own text only',
  JSON.stringify(answerOne).includes(first) &&
    JSON.stringify(answerTwo).includes(second) &&
    !JSON.stringify(answerTwo).includes(first),
);

// --- The malformed inputs (§6.5): unreadable, for the right reason, through the real service ---
for (const { name, bytes, category, reason } of malformedCorpus()) {
  const answer = parse(category, bytes);
  check(
    `malformed: ${name}`,
    answer.status === 200 && answer.outcome === 'unreadable' && answer.reason === reason,
    `${answer.outcome}/${answer.reason}, ${answer.ms} ms`,
  );
}

// --- Content never reaches the logs (I-AP6): files that carry a marker and fail mid-way ---
const marker = `MARKER-${randomUUID()}`;
const markedPdf = pdf([{ lines: [marker] }, { lines: [marker] }]);
const marked = [
  ['document', docx({ document: wordDocument(p(marker)) })],
  [
    'document',
    docx({
      document: wordDocument(p(marker)).replace(
        '?>',
        `?><!DOCTYPE w:document [<!ENTITY m "${marker}">]>`,
      ),
    }),
  ],
  [
    'table',
    xlsx({
      sheets: [
        {
          name: marker.slice(0, 30),
          rows: `<row r="1"><c r="A1" t="inlineStr"><is><t>${marker}</t></is></c></row>`,
        },
        { name: marker.slice(0, 30).toLowerCase(), rows: '' },
      ],
    }),
  ],
  ['pdf', markedPdf.subarray(0, Math.floor(markedPdf.length * 0.8))],
];
const markedOutcomes = marked.map(([category, bytes]) => {
  const answer = parse(category, bytes);
  return `${answer.outcome}${answer.reason ? `/${answer.reason}` : ''}`;
});
// The first is read (its answer carries the marker); the DTD and the twin sheet names are
// `damaged`; the cut PDF is whatever pdf.js makes of it. The logs are checked at the end.
check(
  'marked files: read, then refused mid-way',
  markedOutcomes[0] === 'parsed' &&
    markedOutcomes[1] === 'unreadable/damaged' &&
    markedOutcomes[2] === 'unreadable/damaged',
  markedOutcomes.join(', '),
);

// --- 413 from the headers alone; 503 while busy, health still answers ---
const tooBig = send('declare', [String(ATTACHMENT_PARSER_LIMITS.requestBytes + 1)])[0];
check(
  '50 MiB + 1 byte: 413 without the body',
  tooBig.status === 413 && tooBig.ms < 2000,
  `${tooBig.status}, ${tooBig.ms} ms`,
);

// --- Big files (§11): the parent is never killed, and the last one is over_limit ---
/** A PDF of `pages` pages of text, plus an object no page uses that pads the file to `size`. */
function bigPdf(pages, size) {
  const parts = [];
  const offsets = [];
  let length = 0;
  const push = (text) => {
    const bytes = typeof text === 'string' ? Buffer.from(text, 'latin1') : text;
    parts.push(bytes);
    length += bytes.length;
  };
  const object = (number, body, stream) => {
    offsets[number] = length;
    if (stream === undefined) push(`${number} 0 obj\n${body}\nendobj\n`);
    else {
      push(`${number} 0 obj\n${body.replace('>>', ` /Length ${stream.length} >>`)}\nstream\n`);
      push(stream);
      push('\nendstream\nendobj\n');
    }
  };
  push('%PDF-1.7\n');
  const count = pages.length;
  const kids = pages.map((_, n) => `${4 + 2 * n} 0 R`).join(' ');
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, `<< /Type /Pages /Kids [${kids}] /Count ${count} >>`);
  object(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  pages.forEach((content, n) => {
    object(
      4 + 2 * n,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * n} 0 R >>`,
    );
    object(5 + 2 * n, content.dict, content.stream);
  });
  const padding = 4 + 2 * count;
  const tail = 200 + 20 * (padding + 1);
  if (size > length + tail) {
    object(padding, '<< >>', Buffer.alloc(size - length - tail - 60, 0x20));
  }
  const xref = length;
  let table = `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (let n = 1; n < offsets.length; n += 1) {
    table += `${String(offsets[n] ?? 0).padStart(10, '0')} 00000 ${offsets[n] === undefined ? 'f' : 'n'} \n`;
  }
  push(`${table}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(parts);
}
const textPage = (n) => ({
  dict: '<< >>',
  stream: Buffer.from(
    `BT /F1 10 Tf 40 760 Td ${Array.from(
      { length: 20 },
      (_, line) => `(page ${n + 1} line ${line + 1} of the big file) Tj 0 -12 Td`,
    ).join(' ')} ET`,
    'latin1',
  ),
});
const fiftyMib = bigPdf(
  Array.from({ length: 500 }, (_, n) => textPage(n)),
  ATTACHMENT_PARSER_LIMITS.requestBytes - 4096,
);

/** Zeros (whitespace to the content stream's parser) that inflate to `bytes`. */
async function inflatingTo(bytes) {
  const deflate = createDeflate({ level: 9 });
  const chunks = [];
  deflate.on('data', (chunk) => chunks.push(chunk));
  const done = new Promise((resolve) => deflate.on('end', resolve));
  const zeros = Buffer.alloc(MIB);
  for (let written = 0; written < bytes; written += MIB) {
    if (!deflate.write(zeros)) await new Promise((resolve) => deflate.once('drain', resolve));
  }
  deflate.end();
  await done;
  return Buffer.concat(chunks);
}
const bomb = bigPdf(
  [{ dict: '<< /Filter /FlateDecode >>', stream: await inflatingTo(2048 * MIB) }],
  0,
);

const nearLimitChars = ATTACHMENT_PARSER_LIMITS.textChars - 500_000;
const cell = 'x'.repeat(99);
const rows = Math.floor(nearLimitChars / (cell.length + 1));
const nearLimitTable = xlsx({
  sheets: [
    {
      name: 'big',
      rows: Array.from(
        { length: rows },
        (_, n) =>
          `<row r="${n + 1}"><c r="A${n + 1}" t="inlineStr"><is><t>${cell}</t></is></c></row>`,
      ).join(''),
    },
  ],
});

const busy = send('busy', ['pdf'], fiftyMib);
check(
  'busy: a second file gets 503 before any of it is sent, health still answers',
  busy[0].status === 200 &&
    busy[0].continued &&
    busy[1].status === 503 &&
    !busy[1].continued &&
    busy[2].status === 200,
  busy.map((answer) => answer.status ?? answer.error).join(', '),
);
for (const [name, category, bytes, expected] of [
  [
    'a 50 MiB PDF of 500 pages',
    'pdf',
    fiftyMib,
    (a) => a.outcome === 'parsed' && a.units.length === 500,
  ],
  [
    `a table of ${(rows * (cell.length + 1)).toLocaleString('en')} characters`,
    'table',
    nearLimitTable,
    (a) => a.outcome === 'parsed' && a.chars >= rows * cell.length,
  ],
  [
    `a PDF whose content inflates to 2 GiB (${(bomb.length / MIB).toFixed(1)} MiB)`,
    'pdf',
    bomb,
    (a) => a.outcome === 'unreadable' && a.reason === 'over_limit',
  ],
]) {
  const answer = parse(category, bytes);
  samplePids();
  check(
    `big: ${name}`,
    answer.status === 200 && expected(answer),
    `${answer.outcome}${answer.reason ? `/${answer.reason}` : ''}, ${answer.chars ?? 0} chars, ${(bytes.length / MIB).toFixed(1)} MiB, ${answer.ms} ms`,
  );
}

// --- A hundred files in a row ---
const hundred = send('parse', ['document', '100'], fixture('sample.docx'));
check(
  'a hundred files in a row, every one read',
  hundred.length === 100 &&
    hundred.every((answer) => answer.status === 200 && answer.outcome === 'parsed'),
  `${hundred.filter((answer) => answer.outcome === 'parsed').length} read, slowest ${Math.max(...hundred.map((a) => a.ms))} ms`,
);

// --- The parent was never killed nor restarted, and wrote nothing of the files ---
const after = inspect();
check(
  'never restarted',
  after.RestartCount === started.RestartCount && after.State.StartedAt === started.State.StartedAt,
  `restarts ${started.RestartCount} → ${after.RestartCount}`,
);
const logs = docker('logs', containerId);
const logText = logs.stdout + logs.stderr;
check(
  'logs: no marker',
  !logText.includes(marker) && !logText.includes(first) && !logText.includes(second),
);
check('logs: never tainted', !logText.includes('container_tainted'));

// Pids: the sampler's file, then stop it.
if (sampler !== null) {
  const [pid, file] = sampler.split(' ');
  run('kill', [pid]);
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const now = Number(line);
    if (line && Number.isFinite(now)) pidsPeak = Math.max(pidsPeak, now);
  }
  run('rm', ['-f', file]);
}
check(
  'pids: twice the peak fits the limit',
  pidsPeak > 0 && pidsPeak * 2 <= host.PidsLimit,
  `peak ${pidsPeak} (${cgroupPids ? 'cgroup' : 'docker stats'}), limit ${host.PidsLimit}`,
);

// --- Stops on SIGTERM within 2 seconds, and comes back (`docker stop` itself: no compose or sudo
// start-up in the time) ---
const stopStarted = Date.now();
docker('stop', containerId);
const stopMs = Date.now() - stopStarted;
const stopped = inspect();
check(
  'docker stop: under 2 s, exit 0',
  stopMs < 2000 && stopped.State.ExitCode === 0,
  `${stopMs} ms, exit ${stopped.State.ExitCode}`,
);
docker('start', containerId);
let back = null;
for (let n = 0; n < 50 && back?.status !== 200; n += 1) {
  back = send('health')[0];
  if (back.status !== 200) run('sleep', ['0.2']);
}
check('starts again and answers', back?.status === 200);

const failed = results.filter((result) => !result.ok);
process.stdout.write(`\n${results.length - failed.length}/${results.length} checks passed\n`);
process.exit(failed.length === 0 ? 0 : 1);
