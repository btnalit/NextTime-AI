#!/usr/bin/env node
// scripts/guards/base-code-only.mjs — a workflow that runs for a pull request with the repository's own
// token never fetches the pull request's code. `pull_request_target`, `issue_comment` and `workflow_run`
// run main's copy of the workflow with the permissions it asks for, for a fork's pull request too: checking
// out the head there would hand that token to whoever opened it. .github/workflows/review-gate.yml decides
// whether a pull request was reviewed, so it also must not take its scripts from the pull request.
//
// In every workflow of .github/workflows/ that names one of these events:
//   checkout   each actions/checkout says `ref: main` in its own step, one key a line, and no other
//              `ref:` or `repository:` is there;
//   commands   no git or gh command that fetches code (fetch, clone, checkout, pr checkout, pr diff …).
//
// It catches the usual mistake, not every way to fetch code: the workflows are read line by line (no
// dependencies: the `guards` job does not install any), and what a script or an action it calls does
// is not seen here. The rest is the review seat's to see (docs/state/review-map.json).
//
// Run: node scripts/guards/base-code-only.mjs (also part of `pnpm ci:guards`).
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT, readRepoFile } from './loop-ledger.mjs';

const WORKFLOWS = '.github/workflows';
const EVENTS = /\b(pull_request_target|issue_comment|workflow_run)\b/;
const FETCHES = /\bgit\s[^|;&]*?\b(fetch|clone|checkout|pull|switch|worktree|apply|am)\b|\bgh\s+(pr\s+(checkout|diff)|repo\s+clone)\b|\brefs\/pull\b/;

const isComment = (line) => /^\s*(#|$)/.test(line);
const valueOf = (line, key) => new RegExp(`^\\s*(?:- +)?["']?${key}["']?:\\s*(.*?)\\s*(?:\\s#.*)?$`).exec(line)?.[1];

/** The lines of the step that line `i` belongs to: from its `- ` to the next line that is not deeper. */
function stepAt(lines, i) {
  let from = i;
  while (from > 0 && !/^\s*- /.test(lines[from])) from--;
  const depth = lines[from].search(/\S/);
  const rest = lines.slice(from + 1).findIndex((line) => !isComment(line) && line.search(/\S/) <= depth);
  return lines.slice(from, rest === -1 ? undefined : from + 1 + rest);
}

/** The workflows of `workflows` (file name to text) that run with the base's token for a pull request. */
export const privileged = (workflows) =>
  [...workflows].filter(([, text]) => text.split('\n').some((line) => !isComment(line) && EVENTS.test(line)));

/** Problems of the workflows as printable lines; `[]` means none fetches a pull request's code. */
export function lintBaseCode(workflows) {
  const problems = [];
  if (workflows.size === 0) problems.push(`no workflow in ${WORKFLOWS} (an empty sample is not a pass)`);
  for (const [file, text] of privileged(workflows)) {
    const say = (i, message) => problems.push(`${WORKFLOWS}/${file}:${i + 1}: ${message}`);
    const lines = text.split('\n');
    for (const [i, line] of lines.entries()) {
      if (isComment(line)) continue;
      if (/\bactions\/checkout@/i.test(line) && !stepAt(lines, i).some((l) => !isComment(l) && valueOf(l, 'ref') !== undefined)) {
        say(i, 'this checkout has no `ref: main` on a line of its own in this step');
      }
      if (/^\s*(?:- +)?["']?with["']?:\s*\{|^\s*- *\{/.test(line)) say(i, 'write this over several lines, one key each: this guard does not read `{ … }`');
      const ref = valueOf(line, 'ref');
      if (ref !== undefined && ref !== 'main') say(i, `checks out ${ref}: this workflow runs with the repository's token, so only \`ref: main\` is allowed`);
      if (valueOf(line, 'repository') !== undefined) say(i, 'checks out another repository: only this one, at `ref: main`');
      if (FETCHES.test(line)) say(i, 'fetches code with a command: read the pull request through the API instead');
    }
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
