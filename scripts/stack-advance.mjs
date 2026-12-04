#!/usr/bin/env node
// scripts/stack-advance.mjs — bring a stacked PR's branch up to main after the PRs below it were
// squash-merged (docs/console/lane.md, 「栈上的 PR」).
//
// The repository merges by squash only. When the bottom PR of a stack is merged, main gets one new
// commit whose tree is that PR's head, while the next branch up still carries the PR's original
// commits. A plain `git merge origin/main` then conflicts on every file both layers touched, and
// resolving it by hand is an edit after the seat verdicts that `pr-gate` cannot see.
//
// Instead this walks main's first-parent commits since the merge base, oldest first, one at a time:
//   - a commit squashed from a pull request whose own commits are all in the branch already is
//     recorded with `git merge -s ours <commit>`: it changes no file;
//   - any other commit is merged normally; a conflict there is real and stops the walk.
// Every merge's second parent is on main and the merge changes only what main brought, so the
// verdicts given on the branch keep covering it (`pr-gate.mjs`, isBaseMerge / bringsOnly).
//
// Usage (from a checkout of the latest main):
//   node scripts/stack-advance.mjs <branch>          dry run in a temporary worktree, prints the walk
//   node scripts/stack-advance.mjs <branch> --push   the same, then pushes the branch
// STACK_ADVANCE_TRAILER, when set, is appended to every merge message after a blank line.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { repoSlug } from './review-route.mjs';

const git = (cwd, args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function succeeds(cwd, args) {
  try {
    git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

const lines = (text) => text.split('\n').filter((line) => line !== '');

/**
 * Whether the branch checked out in `cwd` already holds all of pull request head `prHead`'s own
 * work: every commit of the PR that the branch lacks is a merge (the PR's own update-from-main
 * merges) that git would have made on its own, or one that changed nothing (a layer below that
 * this walk brought up to main records its own lower squash with `-s ours`). A commit with
 * changes of its own that the branch lacks is never a merge, so it fails this, and so does
 * anything a lacking merge brought in.
 * Judged on history, not by a trial merge of the whole branch: a stack's criss-cross merges give
 * git several merge bases, and a trial merge can then conflict on content both sides share.
 */
export function contained(cwd, prHead) {
  if (!prHead) return false;
  return lines(git(cwd, ['rev-list', prHead, '--not', 'HEAD'])).every(
    (commit) =>
      succeeds(cwd, ['rev-parse', '--verify', '-q', `${commit}^2`]) &&
      (cleanMerge(cwd, commit) || changesNothing(cwd, commit)),
  );
}

/**
 * Whether merge `commit` is exactly what git makes of its two parents. A merge whose conflicts
 * were resolved by hand, or that carries an edit of its own, is not: recording the squash with
 * `-s ours` would drop that work, and the branch's own squash would later revert it on main.
 */
function cleanMerge(cwd, commit) {
  try {
    const merged = git(cwd, ['merge-tree', '--write-tree', `${commit}^1`, `${commit}^2`]);
    return lines(merged)[0] === git(cwd, ['rev-parse', `${commit}^{tree}`]);
  } catch {
    return false;
  }
}

/**
 * Whether merge `commit` keeps its first parent's tree. It adds nothing the branch could lack, so
 * the squash that carries it loses nothing when recorded; what its second parent brought in is in
 * the rev-list and checked on its own.
 */
function changesNothing(cwd, commit) {
  return (
    git(cwd, ['rev-parse', `${commit}^{tree}`]) === git(cwd, ['rev-parse', `${commit}^1^{tree}`])
  );
}

/**
 * Walks `main`'s first-parent commits since the merge base into the branch checked out in `cwd`.
 * `prHeadOf(commit)` gives the head of the pull request a main commit was squashed from, or null.
 * Returns the steps `{ commit, kind: 'ours' | 'merge' | 'conflict' }`; a conflict ends the walk and
 * leaves the merge in progress for a person to resolve.
 */
export function advance(cwd, { main, prHeadOf, branch = 'the branch', suffix = '' }) {
  const base = git(cwd, ['merge-base', 'HEAD', main]);
  const steps = [];
  for (const commit of lines(
    git(cwd, ['rev-list', '--first-parent', '--reverse', `${base}..${main}`]),
  )) {
    const short = commit.slice(0, 8);
    if (contained(cwd, prHeadOf(commit))) {
      const message = `Record main ${short} as already in ${branch}: its pull request's commits are here${suffix}`;
      git(cwd, ['merge', '-q', '--no-edit', '-s', 'ours', '-m', message, commit]);
      steps.push({ commit, kind: 'ours' });
      continue;
    }
    if (
      !succeeds(cwd, [
        'merge',
        '-q',
        '--no-edit',
        '-m',
        `Merge main ${short} into ${branch}${suffix}`,
        commit,
      ])
    ) {
      steps.push({ commit, kind: 'conflict' });
      return steps;
    }
    steps.push({ commit, kind: 'merge' });
  }
  return steps;
}

/** The head of the pull request whose squash is `commit` on GitHub, fetched locally; null if none. */
function githubPrHead(slug, cwd) {
  const seen = new Map();
  return (commit) => {
    if (seen.has(commit)) return seen.get(commit);
    const pulls = JSON.parse(
      execFileSync('gh', ['api', `repos/${slug}/commits/${commit}/pulls`], { encoding: 'utf8' }),
    );
    const pr = pulls.find((p) => p.merge_commit_sha === commit);
    let head = null;
    if (pr) {
      git(cwd, ['fetch', '-q', 'origin', `pull/${pr.number}/head`]);
      head = git(cwd, ['rev-parse', 'FETCH_HEAD']);
    }
    seen.set(commit, head);
    return head;
  };
}

function main() {
  const [branch, ...flags] = process.argv.slice(2);
  if (!branch || branch.startsWith('-')) {
    console.error('usage: stack-advance.mjs <branch> [--push]');
    process.exit(2);
  }
  const repo = git(process.cwd(), ['rev-parse', '--show-toplevel']);
  git(repo, ['fetch', '-q', 'origin', 'main', branch]);
  const mainSha = git(repo, ['rev-parse', 'origin/main']);
  const dir = mkdtempSync(join(tmpdir(), 'stack-advance-'));
  git(repo, ['worktree', 'add', '-q', '--detach', dir, `origin/${branch}`]);
  const before = git(dir, ['rev-parse', 'HEAD']);
  const trailer = process.env.STACK_ADVANCE_TRAILER;
  const steps = advance(dir, {
    main: mainSha,
    prHeadOf: githubPrHead(repoSlug(), dir),
    branch,
    suffix: trailer ? `\n\n${trailer}` : '',
  });
  for (const step of steps) console.log(`  ${step.kind.padEnd(8)} ${step.commit.slice(0, 8)}`);
  if (steps.at(-1)?.kind === 'conflict') {
    console.log(`conflict: resolve it in ${dir}, commit, then push HEAD:refs/heads/${branch}`);
    process.exit(1);
  }
  const after = git(dir, ['rev-parse', 'HEAD']);
  const changed = git(dir, ['diff', '--stat', before, after]).split('\n').at(-1) || 'no file';
  const own = git(dir, ['diff', '--stat', mainSha, after]).split('\n').at(-1) || 'no file';
  console.log(
    `${branch}: ${before.slice(0, 8)} -> ${after.slice(0, 8)}; changed vs before: ${changed}; vs main: ${own}`,
  );
  if (flags.includes('--push') && after !== before)
    git(dir, ['push', '-q', 'origin', `HEAD:refs/heads/${branch}`]);
  git(repo, ['worktree', 'remove', '--force', dir]);
  rmSync(dir, { recursive: true, force: true });
  if (!flags.includes('--push')) console.log('dry run: nothing pushed (add --push)');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
