// Build-time self-check for the worker-runtime image (Dockerfile, the RUN right after
// `ENV PI_OFFLINE=1`; STATUS leftover 698). It runs pi's own `find` and `grep` tools, from the pinned
// pi this image installed, against a scratch directory, as the image's user and with the image's
// environment. If either cannot run, the build fails.
//
// Why: both tools shell out to a binary pi resolves the same way (`utils/tools-manager.js`). It
// takes a copy under pi's agent directory, then `fd` / `fdfind` (find) or `rg` (grep) on PATH, and
// otherwise downloads one from GitHub. The image sets PI_OFFLINE=1, which switches that download
// off, so a binary missing from the image fails the tool on every call. `fd` was missing until
// leftover 698: every Worker's `find` failed with "fd is not available and could not be
// downloaded" while `grep` (ripgrep was installed) worked. Checking the binaries with `--version`
// would not catch pi changing the names it looks for, nor a binary too old for the arguments pi
// passes; running the tools does. The scratch directory is outside any git repository, where pi
// adds `--no-require-git` to `find` — the case Debian's fd 8.6 failed (the Dockerfile's fd layer).
//
// A Worker limited to reading files searches with the image's `read-only-bin` first on PATH
// (entrypoint.sh header; STATUS leftover 1160). The same two tools then run that way on files an
// ignore file names and on one with a NUL byte, and have to find every one of them. A NUL byte has to
// end the line, also when the file itself is searched: `read-only-bin/rg` says why.
//
// The agent directory is a fresh one under the scratch directory, as at a real start (entrypoint.sh
// rebuilds /tmp/pi-agent), so a binary cached there cannot hide one missing from PATH, and nothing
// is left in the image.
//
// Usage: PI_OFFLINE=1 node selfcheck-search-tools.mjs [path to pi's dist/index.js]
// (the default is where the Dockerfile installs pi).

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const PI_ENTRY =
  process.argv[2] ?? '/opt/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
const READ_ONLY_BIN = '/opt/nexttime/read-only-bin';
const NEEDLE_FILE = 'selfcheck-needle.txt';
const NEEDLE_TEXT = 'nexttime-runtime-selfcheck';

function fail(message) {
  console.error(`worker-runtime self-check: ${message}`);
  process.exit(1);
}

if (process.env.PI_OFFLINE !== '1') {
  fail('run with PI_OFFLINE=1, as the image runs pi; otherwise pi may download what is missing');
}

const root = await mkdtemp(join(tmpdir(), 'pi-selfcheck-'));
let failure;
try {
  // Before importing pi: its tools manager reads the agent directory when the module loads.
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  const work = join(root, 'work');
  await mkdir(work);
  await writeFile(join(work, NEEDLE_FILE), `${NEEDLE_TEXT}\n`);

  const pi = await import(pathToFileURL(PI_ENTRY).href);
  const search = { find: pi.createFindTool, grep: pi.createGrepTool };
  const params = { find: { pattern: '*.txt' }, grep: { pattern: NEEDLE_TEXT } };
  const answer = async (name, dir, more = {}) => {
    try {
      const result = await search[name](dir).execute(`selfcheck-${name}`, {
        ...params[name],
        ...more,
      });
      return result.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n');
    } catch (error) {
      throw new Error(
        `pi's ${name} tool failed: ${error instanceof Error ? error.message : error}`,
      );
    }
  };
  for (const name of Object.keys(search)) {
    const text = await answer(name, work);
    if (!text.includes(NEEDLE_FILE)) {
      throw new Error(`pi's ${name} tool did not find ${NEEDLE_FILE}; it answered: ${text}`);
    }
    console.log(`worker-runtime self-check: pi's ${name} tool runs offline`);
  }

  const upstream = join(root, 'upstream');
  const files = ['a/plain.txt', 'a/dot-ignore.txt', 'b/git-ignore.txt', 'c/nul.txt'];
  for (const dir of ['a', 'b', 'c']) await mkdir(join(upstream, dir), { recursive: true });
  for (const file of files) {
    const nul = file === 'c/nul.txt' ? 'nul\0' : '';
    await writeFile(join(upstream, file), `${nul}${NEEDLE_TEXT}\n`);
  }
  await writeFile(join(upstream, 'a', '.ignore'), 'dot-ignore.txt\n');
  await writeFile(join(upstream, '.gitignore'), 'b/\n');
  process.env.PATH = `${READ_ONLY_BIN}:${process.env.PATH}`;
  for (const name of Object.keys(search)) {
    const text = await answer(name, upstream);
    const missing = files.filter((file) => !text.includes(file));
    if (missing.length > 0) {
      throw new Error(`pi's ${name} tool left out ${missing.join(', ')}; it answered: ${text}`);
    }
    console.log(
      `worker-runtime self-check: pi's ${name} tool follows no ignore rules for a reader`,
    );
  }
  for (const more of [{}, { path: 'c/nul.txt' }]) {
    const text = await answer('grep', upstream, more);
    if (!text.includes(NEEDLE_TEXT) || text.includes('\0')) {
      throw new Error(`pi's grep tool held a binary file as one line; it answered: ${text}`);
    }
  }
  console.log("worker-runtime self-check: pi's grep tool searches a binary file line by line");

  // With lines around the match, a file with a NUL byte shows the same lines as any other; and a match
  // in a file whose name is not UTF-8 is reported.
  const around = join(root, 'around');
  await mkdir(around);
  await writeFile(join(around, 'nul.txt'), `one\n\0two\nbefore\n${NEEDLE_TEXT}\nafter\n`);
  await writeFile(
    Buffer.concat([Buffer.from(join(around, 'name-')), Buffer.from([0xe9]), Buffer.from('.log')]),
    `${NEEDLE_TEXT}\n`,
  );
  const text = await answer('grep', around, { context: 1 });
  if (
    !/before.*\n.*nexttime-runtime-selfcheck.*\n.*after/.test(text) ||
    !/name-.*\.log/.test(text)
  ) {
    throw new Error(`pi's grep tool left out a match or the lines around it; it answered: ${text}`);
  }
  console.log(
    "worker-runtime self-check: pi's grep tool shows every match with the lines around it",
  );
} catch (error) {
  failure = error instanceof Error ? error.message : String(error);
} finally {
  await rm(root, { recursive: true, force: true });
}
if (failure !== undefined) fail(failure);
