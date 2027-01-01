#!/usr/bin/env node
// scripts/guards/red-line.mjs — the internal addresses a public repository must not hold (CLAUDE.md
// 「公开仓库红线」), read where nothing read them: a pull request's commit messages, and its title and
// body. The `guards` job already greps the tree for them; a commit message and a pull request's text
// were kept clean only by every session checking its own before a push.
//
// The pattern is INTERNAL_IP, the one of the `guards` job's "Internal IP literal guard". The other
// things the red line names (a host alias, a path, an id of an outside system) have no fixed shape: a
// public file cannot list them, and a list kept outside the repository would be one more thing to set
// up and keep. They stay with the author and the review.
//
// A hit is reported by place, never by the text: the log of a public run is public too.
//
// It runs after the push, so what it finds is already public on the branch: the pull request cannot
// merge, and whoever pushed it is told what to take out. Before a push the same command reads the
// commits about to go: `node scripts/guards/red-line.mjs`, with `--text <file>` for a body or comment.
//
//   node scripts/guards/red-line.mjs [--base <rev>] [--text <file>]…
//       --base   what the change is measured from (default: origin/main): the messages of the commits
//                in <base>..HEAD, merge commits too (a merge's message can be written by hand).
//       --text   a file of text that will be published as it is: a pull request's title and body.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT } from './loop-ledger.mjs';

/** The `guards` job's pattern, as written in .github/workflows/ci.yml (ERE and JavaScript read it alike). */
export const INTERNAL_IP = String.raw`10\.[0-9]+\.[0-9]+\.[0-9]+|172\.(1[6-9]|2[0-9]|3[01])\.[0-9]+\.[0-9]+|192\.168\.[0-9]+\.[0-9]+`;

/** The messages of a `git log --format='commit %H%n%B'`, by commit, as `[{ where, text }]`. */
export function messages(log) {
  const texts = [];
  for (const block of log.split(/^commit (?=[0-9a-f]{40}$)/m).slice(1)) {
    const [sha, ...body] = block.split('\n');
    texts.push({ where: `the message of commit ${sha.slice(0, 8)}`, text: body.join('\n').trim() });
  }
  return texts;
}

/** What of `texts` holds an internal address, as printable lines that name the place and never the text. */
export function redLine(texts) {
  const address = new RegExp(INTERNAL_IP);
  const found = [];
  for (const { where, text } of texts) {
    for (const [i, line] of text.split('\n').entries()) {
      if (address.test(line)) found.push(`${where}, line ${i + 1}: an internal address`);
    }
  }
  return found;
}

// Not loop-ledger's `git`: it answers undefined when git fails, and an unread base would read as no commit.
const git = (args) => execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });

function main() {
  const args = process.argv.slice(2);
  const values = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1] ?? ''] : []));
  const base = values('--base')[0] ?? 'origin/main';
  const texts = values('--text').map((file) => ({ where: file === '' ? '--text' : path.basename(file), text: readFileSync(file, 'utf8') }));
  const files = texts.length;
  try {
    texts.push(...messages(git(['log', '--format=commit %H%n%B', `${base}..HEAD`])));
  } catch {
    console.error(`red-line: cannot read the commits since ${base} (not fetched?): nothing was checked`);
    process.exit(1);
  }
  const found = redLine(texts);
  if (found.length > 0) {
    for (const line of found) console.error(`red-line: ${line}`);
    console.error('red-line: the repository is public (CLAUDE.md 「公开仓库红线」). Write a placeholder instead; real values stay in docs/private/ and the host\'s .env.');
    console.error('red-line: what was pushed stays readable on the branch: say so in the thread, so that the maintainer can decide whether it has to be removed from GitHub.');
    if (found.some((line) => line.startsWith('the message of commit'))) {
      console.error('red-line: a commit message is corrected by rewriting that commit of your own branch (amend or rebase, then `git push --force-with-lease`); the seats then look at the new head.');
    }
    process.exit(1);
  }
  console.log(`red-line: OK — no internal address in ${texts.length - files} commit message(s) since ${base}${files > 0 ? ` and ${files} text file(s)` : ''}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
