#!/usr/bin/env node
// scripts/guards/base-code-only.mjs — a workflow that runs for a pull request with the repository's own
// token never fetches the pull request's code. `pull_request_target` and `issue_comment` run main's
// copy of the workflow with the permissions it asks for, for a fork's pull request too: checking out the head
// there would hand that token to whoever opened it. .github/workflows/review-gate.yml decides whether a
// pull request was reviewed, so it also must not take its scripts from the pull request.
//
// In every workflow of .github/workflows/ that names one of the two events:
//   checkout   each actions/checkout says `ref: main`, and no other `ref:` or `repository:` is there;
//   commands   no git or gh command that fetches code (fetch, clone, checkout, pr checkout, pr diff …).
//
// The workflows are read line by line (no dependencies: the `guards` job does not install any). What
// a script or an action it calls does is not seen here.
//
// Run: node scripts/guards/base-code-only.mjs (also part of `pnpm ci:guards`).
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT, readRepoFile } from './loop-ledger.mjs';

const WORKFLOWS = '.github/workflows';
const EVENTS = /\b(pull_request_target|issue_comment)\b/;
const FETCHES = /\bgit\s[^|;&]*?\b(fetch|clone|checkout|pull|switch|worktree|apply|am)\b|\bgh\s+(pr\s+(checkout|diff)|repo\s+clone)\b|\brefs\/pull\b/;

const isComment = (line) => /^\s*(#|$)/.test(line);
const valueOf = (line, key) => new RegExp(`^\\s*(?:- +)?["']?${key}["']?:\\s*(.*?)\\s*(?:\\s#.*)?$`).exec(line)?.[1];

/** The workflows of `workflows` (file name to text) that run with the base's token for a pull request. */
export const privileged = (workflows) =>
  [...workflows].filter(([, text]) => text.split('\n').some((line) => !isComment(line) && EVENTS.test(line)));

/** Problems of the workflows as printable lines; `[]` means none fetches a pull request's code. */
export function lintBaseCode(workflows) {
  const problems = [];
  if (workflows.size === 0) problems.push(`no workflow in ${WORKFLOWS} (an empty sample is not a pass)`);
  for (const [file, text] of privileged(workflows)) {
    const say = (i, message) => problems.push(`${WORKFLOWS}/${file}:${i + 1}: ${message}`);
    let checkouts = 0;
    let refs = 0;
    for (const [i, line] of text.split('\n').entries()) {
      if (isComment(line)) continue;
      if (/\bactions\/checkout@/.test(line)) checkouts++;
      const ref = valueOf(line, 'ref');
      if (ref === 'main') refs++;
      else if (ref !== undefined) say(i, `checks out ${ref}: this workflow runs with the repository's token, so only \`ref: main\` is allowed`);
      if (valueOf(line, 'repository') !== undefined) say(i, 'checks out another repository: only this one, at `ref: main`');
      if (FETCHES.test(line)) say(i, 'fetches code with a command: read the pull request through the API instead');
    }
    if (checkouts > refs) say(0, `${checkouts} checkouts and ${refs} \`ref: main\`: each checkout here says it`);
  }
  return problems;
}

function main() {
  const files = readdirSync(path.join(REPO_ROOT, WORKFLOWS)).filter((name) => /\.ya?ml$/.test(name));
  const workflows = new Map(files.map((name) => [name, readRepoFile(`${WORKFLOWS}/${name}`)]));
  const problems = lintBaseCode(workflows);
  if (problems.length > 0) {
    for (const p of problems) console.error(`base-code-only: ${p}`);
    process.exit(1);
  }
  console.log(`base-code-only: OK — ${privileged(workflows).map(([file]) => file).join(', ')} never fetch a pull request's code`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
