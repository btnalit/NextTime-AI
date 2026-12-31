#!/usr/bin/env node
// scripts/guards/red-line.mjs — what a public repository must not hold (CLAUDE.md 「公开仓库红线」), read
// in the three places a pull request publishes text: the lines it adds, its commit messages, and its
// title and body. The `guards` job already greps the tree for internal addresses; nothing read a commit
// message or a pull request's text, and nothing at all knew the words that are not addresses (a host
// alias, a fragment of an address, a checkout path, an id of an outside system). Those were kept by
// every session checking its own diff before a push.
//
//   addresses   INTERNAL_IP, the pattern of the `guards` job's "Internal IP literal guard": here for
//               commit messages and the pull request's text (the tree stays that step's).
//   word list   one regular expression a line, `#` starts a comment, case is ignored. A public file
//               cannot list them, so they come from outside the repository: the Actions secret
//               `REDLINE_WORDS` in CI, and for a run before a push the first that exists of
//               $REDLINE_WORDS_FILE, docs/private/redline-words.txt (gitignored) and the cloud
//               threads' shared folder. With no list only the addresses are checked, and the output
//               says so: an empty list is not a pass of the words.
//
// A hit is reported by place and entry number, never by the text or the expression: the log of a
// public run is public too. An entry that an existing file already matches does not turn every pull
// request red: only what a change adds is read.
//
// It runs after the push, so what it finds is already public on the branch: the pull request cannot
// merge, and whoever pushed it is told what to take out. Before a push the same command reads the
// commits about to go: `node scripts/guards/red-line.mjs`, with `--text <file>` for a body or comment.
//
//   node scripts/guards/red-line.mjs [--base <rev>] [--text <file>]…
//       --base   what the change is measured from (default: origin/main). The added lines are those of
//                `git diff <base>...HEAD` (from where the branch left the base), the messages those of
//                the commits in <base>..HEAD, merges left out.
//       --text   a file of text that will be published as it is: a pull request's title and body.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT } from './loop-ledger.mjs';

/** The `guards` job's pattern, as written in .github/workflows/ci.yml (ERE and JavaScript read it alike). */
export const INTERNAL_IP = String.raw`10\.[0-9]+\.[0-9]+\.[0-9]+|172\.(1[6-9]|2[0-9]|3[01])\.[0-9]+\.[0-9]+|192\.168\.[0-9]+\.[0-9]+`;

/** Where the word list may be outside CI, first hit wins. None of them is in the repository. */
export const wordFiles = (env = process.env, root = REPO_ROOT) =>
  [env.REDLINE_WORDS_FILE, path.join(root, 'docs/private/redline-words.txt'), '/mnt/project-files/security/redline-words.txt'].filter(Boolean);

/** A word list's text as `{ words: [{ entry, re }], broken }`; a line that does not compile is counted, not used. */
export function parseWords(text) {
  const words = [];
  let broken = 0;
  for (const [i, raw] of (text ?? '').split('\n').entries()) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    try {
      words.push({ entry: i + 1, re: new RegExp(line, 'i') });
    } catch {
      broken++;
    }
  }
  return { words, broken };
}

/** The word list of this run: the secret's text when CI gave one, else the first file that exists. */
export function loadWords(env = process.env, files = wordFiles(env)) {
  if ((env.REDLINE_WORDS ?? '').trim() !== '') return { from: 'REDLINE_WORDS', ...parseWords(env.REDLINE_WORDS) };
  const file = files.find((f) => existsSync(f));
  return file === undefined ? { from: null, words: [], broken: 0 } : { from: file, ...parseWords(readFileSync(file, 'utf8')) };
}

/**
 * The lines a `git diff -U0` adds, by file, and the messages of a `git log --format='commit %H%n%B'`,
 * by commit, as `[{ where, text, kind }]` with kind `tree` or `message`.
 */
export function addedLines(patch) {
  const texts = new Map();
  let file = null;
  let inHunk = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) [file, inHunk] = [null, false];
    else if (line.startsWith('+++ ')) file = line === '+++ /dev/null' ? null : line.slice(4).replace(/^b\//, '');
    else if (line.startsWith('@@')) inHunk = true;
    else if (inHunk && file !== null && line.startsWith('+')) texts.set(file, [...(texts.get(file) ?? []), line.slice(1)]);
  }
  return [...texts].map(([where, lines]) => ({ where, text: lines.join('\n'), kind: 'tree' }));
}

export function messages(log) {
  const texts = [];
  for (const block of log.split(/^commit (?=[0-9a-f]{40}$)/m).slice(1)) {
    const [sha, ...body] = block.split('\n');
    texts.push({ where: `the message of commit ${sha.slice(0, 8)}`, text: body.join('\n').trim(), kind: 'message' });
  }
  return texts;
}

/**
 * What of `texts` crosses the red line, as printable lines that name the place and never the text.
 * The addresses are read in messages and published text only: the tree is the `guards` grep's, which
 * knows the one file it leaves out.
 */
export function redLine(texts, words = []) {
  const address = new RegExp(INTERNAL_IP);
  const found = [];
  for (const { where, text, kind } of texts) {
    for (const [i, line] of text.split('\n').entries()) {
      const at = kind === 'tree' ? `${where}: added line ${i + 1} of this change` : `${where}, line ${i + 1}`;
      if (kind !== 'tree' && address.test(line)) found.push(`${at}: an internal address`);
      for (const { entry, re } of words) {
        if (re.test(line)) found.push(`${at}: entry ${entry} of the private word list`);
      }
    }
  }
  return found;
}

// Not loop-ledger's `git`: its buffer is the default megabyte, and a large change would read as no change.
const git = (args) => execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });

function main() {
  const args = process.argv.slice(2);
  const values = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1] ?? ''] : []));
  const base = values('--base')[0] ?? 'origin/main';
  const list = loadWords();
  const texts = values('--text').map((file) => ({ where: file === '' ? '--text' : path.basename(file), text: readFileSync(file, 'utf8'), kind: 'text' }));
  let commits = 0;
  try {
    texts.push(...addedLines(git(['diff', '--no-color', '--no-ext-diff', '-U0', `${base}...HEAD`])));
    const said = messages(git(['log', '--no-merges', '--format=commit %H%n%B', `${base}..HEAD`]));
    commits = said.length;
    texts.push(...said);
  } catch {
    console.error(`red-line: cannot read the change since ${base} (not fetched?): nothing was checked`);
    process.exit(1);
  }
  const found = redLine(texts, list.words);
  if (list.broken > 0) found.push(`the word list (${list.from}) has ${list.broken} line(s) that are not a regular expression: they check nothing`);
  if (found.length > 0) {
    for (const line of found) console.error(`red-line: ${line}`);
    console.error('red-line: the repository is public (CLAUDE.md 「公开仓库红线」). Write a placeholder or a role name instead; real values stay in docs/private/ and the host\'s .env.');
    console.error('red-line: what was pushed stays readable on the branch: say so in the thread, so that the maintainer can decide whether it has to be removed from GitHub.');
    if (found.some((line) => line.startsWith('the message of commit'))) {
      console.error('red-line: a commit message is corrected by rewriting that commit of your own branch (amend or rebase, then `git push --force-with-lease`); the seats then look at the new head.');
    }
    process.exit(1);
  }
  const read = `${texts.filter((t) => t.kind === 'tree').length} changed file(s), ${commits} commit message(s), ${texts.filter((t) => t.kind === 'text').length} text file(s) since ${base}`;
  console.log(
    list.from === null
      ? `red-line: OK for internal addresses — ${read}. NO SAMPLE for the private word list: none was given (REDLINE_WORDS, ${wordFiles().join(', ')})`
      : `red-line: OK — ${read}; ${list.words.length} entries of the private word list (${list.from === 'REDLINE_WORDS' ? 'REDLINE_WORDS' : 'a file outside the repository'})`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
