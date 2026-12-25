#!/usr/bin/env node
// scripts/guards/soft-fail.mjs — a CI step that may fail without turning its workflow red says where
// the failure goes (docs/runbooks/dev-loop.md §5, legacy 1188). From 2026-11-11 a test of the
// nightly pi drift check failed every night and nobody acted on it: the step has
// `continue-on-error: true`, so the run was green, and the patrol reads only how runs end. The
// failure was in an issue that nothing looked at. docs/state/soft-fail.json has a row for each such
// step or job, and scripts/loop-health.mjs reads what the rows point to. Here:
//
//   registered   every `continue-on-error` of .github/workflows/ that is not literally `false` has a
//                row (the workflow, the job, and the step when it is not the whole job), every
//                row still has its step, and no two steps share one.
//   goesTo       `issue`: the workflow creates an issue with the row's `label`; `job`: the whole job
//                may fail, which GitHub still shows as a failed job of a green run; `log`: nobody is
//                told, and `because` says why that is all right. The first two name who acts on it.
//   cut          no `#` in a folded command (`run: >-`): its lines become one, so what follows the
//                `#` is a comment of the shell. One in the middle of ci.yml's list of test files
//                would leave the rest of them out, and the step green.
//   task         when a row says that a queue item is dealing with a failure, the item is in a
//                lane's queue (docs/state/stage.json).
//
// The workflows are read line by line (no dependencies: the `guards` job does not install any), so
// a `continue-on-error` written where this cannot tell whose it is fails too.
//
// Run: node scripts/guards/soft-fail.mjs (also part of `pnpm ci:guards`).
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT, readRepoFile } from './loop-ledger.mjs';
import { queueItems, readStage } from './stage-ledger.mjs';

export const SOFT_FAIL_STATE = 'docs/state/soft-fail.json';
const WORKFLOWS = '.github/workflows';
const DESTINATIONS = ['issue', 'job', 'log'];

const filled = (v) => typeof v === 'string' && v.trim() !== '';
const isComment = (line) => /^\s*(#|$)/.test(line);

/** `{ column, key, value, item }` of a `key: value` line, `item` when it opens a list item. */
function keyOf(line) {
  const m = /^(\s*)(- +)?(["']?)([\w-]+)\3:(?:\s+(.*))?$/.exec(line);
  if (!m || isComment(line)) return undefined;
  const value = (m[5] ?? '').replace(/\s+#.*$/, '').trim();
  return { column: m[1].length + (m[2]?.length ?? 0), key: m[4], value: value.replace(/^(["'])(.*)\1$/, '$2'), item: m[2] !== undefined };
}

/**
 * The steps and jobs of a workflow that may fail without failing it, as `{ line, job, step }`:
 * `step` is the step's name, undefined for a whole job. One it cannot place has a `problem` instead.
 */
export function softFails(workflow) {
  const lines = workflow.split('\n');
  const keys = lines.map(keyOf);
  const found = [];
  let job;
  let inJobs = false;
  for (const [i, line] of lines.entries()) {
    const at = keys[i];
    if (at?.column === 0) inJobs = at.key === 'jobs';
    if (inJobs && at?.column === 2) job = at.key;
    if (isComment(line) || !/continue-on-error["']?\s*:/.test(line)) continue;
    if (at?.key === 'continue-on-error' && at.value === 'false') continue;
    if (at?.key !== 'continue-on-error' || !inJobs || job === undefined) {
      found.push({ line: i + 1, problem: 'write continue-on-error on a line of its own, in a step or a job' });
      continue;
    }
    if (at.column === 4 && !at.item) {
      found.push({ line: i + 1, job });
      continue;
    }
    // The step's first line opens a list item in the same column; its keys go on until a line further left.
    let start = i;
    while (start > 0 && !(keys[start]?.item && keys[start].column === at.column)) start--;
    const outside = (n) => !isComment(lines[n]) && lines[n].search(/\S/) < at.column;
    let end = start + 1;
    while (end < lines.length && !outside(end)) end++;
    const step = keys.slice(start, end).find((k) => k?.column === at.column && k.key === 'name')?.value;
    found.push(filled(step) ? { line: i + 1, job, step } : { line: i + 1, problem: 'the step has no name, so it cannot be registered' });
  }
  return found;
}

/** The lines (from 1) of a workflow's folded commands (`run: >`) where a `#` cuts off the rest of the command. */
export function cutCommands(workflow) {
  const cut = [];
  let column; // of the `run` whose folded lines these are
  for (const [i, line] of workflow.split('\n').entries()) {
    if (column !== undefined && line.trim() !== '' && line.search(/\S/) <= column) column = undefined;
    if (column !== undefined && /(^|\s)#/.test(line)) cut.push(i + 1);
    const at = keyOf(line);
    if (column === undefined && at?.key === 'run' && at.value.startsWith('>')) column = at.column;
  }
  return cut;
}

/**
 * Problems of the parsed docs/state/soft-fail.json as printable lines; `[]` means it is clean.
 * `workflows` maps each workflow's file name to its text; `queueIds` are the ids of the stage's
 * queue items.
 */
export function lintSoftFails(table, workflows, queueIds) {
  const problems = [];
  const need = (ok, message) => ok || problems.push(`${SOFT_FAIL_STATE}: ${message}`);
  need(table?.schema === 1, '"schema" must be 1');
  need(Array.isArray(table?.steps), '"steps" must be a list');
  need(workflows.size > 0, `no workflow in ${WORKFLOWS} (an empty sample is not a pass)`);
  const rows = Array.isArray(table?.steps) ? table.steps : [];
  const nameOf = ({ workflow, job, step }) => `${workflow}, job ${job}${step === undefined ? '' : `, step "${step}"`}`;

  const inCode = new Set();
  for (const [workflow, text] of workflows) {
    for (const line of cutCommands(text)) {
      problems.push(`${WORKFLOWS}/${workflow}:${line}: the lines of a folded command (run: >) become one, so this # leaves out the rest of it and the step stays green — move the comment above the step`);
    }
    for (const { line, problem, ...place } of softFails(text)) {
      if (problem) {
        problems.push(`${WORKFLOWS}/${workflow}:${line}: ${problem}`);
        continue;
      }
      const name = nameOf({ workflow, ...place });
      if (inCode.has(name)) problems.push(`${WORKFLOWS}/${workflow}:${line}: another step of the job has this name, so one row would answer for both — rename one (${name})`);
      inCode.add(name);
      if (!rows.some((row) => nameOf(row) === name)) {
        problems.push(`${WORKFLOWS}/${workflow}:${line}: a failure here leaves the workflow green, and ${SOFT_FAIL_STATE} does not say where it goes (${name})`);
      }
    }
  }

  const seen = new Set();
  for (const row of rows) {
    const where = nameOf(row);
    need(!seen.has(where), `${where}: has two rows`);
    seen.add(where);
    need(inCode.has(where), `${where}: has no continue-on-error any more, so the row says nothing`);
    need(filled(row.why), `${where}: "why" says why a failure does not stop the workflow`);
    need(DESTINATIONS.includes(row.goesTo), `${where}: "goesTo" must be one of ${DESTINATIONS.join(' / ')}`);
    if (row.goesTo === 'issue') {
      const creates = (workflows.get(row.workflow) ?? '')
        .split('\n')
        .some((line) => !isComment(line) && /\bgh issue create\b/.test(line) && line.split(/[\s"']+/).some((word, i, words) => word === '--label' && words[i + 1] === row.label));
      need(filled(row.label), `${where}: goes to an issue, so "label" says which`);
      need(!filled(row.label) || creates, `${where}: the workflow creates no issue with the label ${row.label}`);
    }
    if (row.goesTo === 'job') need(row.step === undefined, `${where}: GitHub reports a failed step like this as passed, so it is not seen on the run: "goesTo" is issue or log`);
    if (row.goesTo === 'log') need(filled(row.because), `${where}: nobody is told of a failure here, so "because" says why that is all right`);
    else need(filled(row.watchedBy), `${where}: "watchedBy" says who acts on a failure`);
    if (row.task !== undefined) need(queueIds.includes(row.task), `${where}: task ${JSON.stringify(row.task)} is in no lane's queue, so nobody is dealing with the failure`);
  }
  return problems;
}

/** The parsed table. Throws when it is missing or not JSON. */
export const readSoftFails = () => JSON.parse(readRepoFile(SOFT_FAIL_STATE));

function main() {
  const problems = [];
  let table;
  try {
    table = readSoftFails();
    const files = readdirSync(path.join(REPO_ROOT, WORKFLOWS)).filter((name) => /\.ya?ml$/.test(name));
    const workflows = new Map(files.map((name) => [name, readRepoFile(`${WORKFLOWS}/${name}`)]));
    problems.push(...lintSoftFails(table, workflows, queueItems(readStage()).map((item) => item.id)));
  } catch (err) {
    problems.push(`${SOFT_FAIL_STATE}: ${err.message}`);
  }
  if (problems.length > 0) {
    for (const p of problems) console.error(`soft-fail: ${p}`);
    process.exit(1);
  }
  const count = (goesTo) => table.steps.filter((row) => row.goesTo === goesTo).length;
  console.log(`soft-fail: OK — ${table.steps.length} steps and jobs may fail without failing their workflow: ${DESTINATIONS.map((d) => `${count(d)} ${d}`).join(', ')}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
