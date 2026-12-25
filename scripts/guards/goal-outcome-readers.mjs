#!/usr/bin/env node
// scripts/guards/goal-outcome-readers.mjs — every kernel file that reads a goal's outcome says how
// it reads it (I-G20, docs/goal-refutation-design-2026-12-23.md §5.3).
//
// A requester may refute an achieved goal after it ended (`refute_goal`). The goal's own row keeps
// the outcome it ended on, so a read that takes the row for "this worked" is wrong from then on, and
// nothing fails. This holds the list of such reads: each file is in
// scripts/guards/goal-outcome-readers-baseline.json with
//
//   reads  `through_refutation` — it asks whether that worked, so a refutation in force turns it
//          into "not achieved"; the file must use one of THROUGH (the join, or a read that has it);
//          `as_recorded` — it shows, checks or writes what the goal ended on
//   why    one line for the next reader
//
// A file the rules match that is not listed fails, and so does an entry no file needs any more.
//
// What counts as reading an outcome, over the code (comments may say the words):
//   - a name or string with `outcome_basis` or `outcomeBasis` in it: the basis is read with the
//     outcome wherever somebody judges by it, and most such reads start from a goal object, not SQL;
//   - a call of `goalOutcome(`;
//   - one string or template with both `goal_runs` and the word `outcome` in it: a query.
//
// What this cannot see: a second read added to a file already listed, or an `.outcome` taken off a
// goal object with nothing else. That is for review.
//
// Run: `node scripts/guards/goal-outcome-readers.mjs` (also part of `pnpm ci:guards`).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const BASELINE = 'scripts/guards/goal-outcome-readers-baseline.json';
const KERNEL_SRC = 'packages/kernel/src/';
export const READS = ['through_refutation', 'as_recorded'];

/** The ways a read goes through the refutation: the join itself, and the reads made with it. */
export const THROUGH = [
  'liveRefutationJoinSql',
  'readLiveRefutations',
  'goalSubjectOutcome',
  'readSubjectOutcomes',
];

const BASIS = /outcome_basis|outcomeBasis/;

/** The kernel source files the rules read: TypeScript, not tests. */
export function inScope(rel) {
  return rel.startsWith(KERNEL_SRC) && /\.ts$/.test(rel) && !/\.(test|spec)\.ts$/.test(rel);
}

/** What one file's code has: the first line that reads a goal outcome (`null` when none does), and
 *  whether it uses one of {@link THROUGH}. */
export function outcomeRead(rel, text) {
  const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
  let line = null;
  let through = false;
  const found = (node) => {
    line ??= source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  };
  const visit = (node) => {
    if (ts.isIdentifier(node)) {
      if (BASIS.test(node.text)) found(node);
      if (THROUGH.includes(node.text)) through = true;
    } else if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'goalOutcome'
    ) {
      found(node);
    } else if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      // A template is read whole, with what its `${…}` parts say: a query is often put together.
      const said = node.getText(source);
      if (BASIS.test(said) || (/\bgoal_runs\b/.test(said) && /\boutcome\b/.test(said))) found(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { line, through };
}

export function check(files, read, baseline) {
  const findings = [];
  const readers = new Set();
  for (const rel of files.filter(inScope)) {
    const { line, through } = outcomeRead(rel, read(rel));
    if (line === null) continue;
    readers.add(rel);
    const entry = baseline[rel];
    if (!entry) {
      findings.push(
        `${rel}:${line}: reads a goal's outcome and is not in ${BASELINE} — say there whether it asks "did this work" (through_refutation, by ${THROUGH[0]} in application/goal/live-refutation.ts) or shows what the goal ended on (as_recorded)`,
      );
    } else if (entry.reads === 'through_refutation' && !through) {
      findings.push(
        `${rel}:${line}: is listed as through_refutation but uses none of ${THROUGH.join(', ')}`,
      );
    }
  }
  for (const [rel, entry] of Object.entries(baseline)) {
    if (!readers.has(rel))
      findings.push(`${BASELINE}: ${rel} reads no goal outcome (moved or gone?) — drop its entry`);
    if (!READS.includes(entry.reads) || typeof entry.why !== 'string' || entry.why.trim() === '')
      findings.push(`${BASELINE}: ${rel} needs reads (${READS.join(' | ')}) and why`);
  }
  return { findings, readers: readers.size };
}

function main() {
  const files = execFileSync('git', ['ls-files', '-z', KERNEL_SRC], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  const baseline = JSON.parse(readFileSync(path.join(ROOT, BASELINE), 'utf8'));
  const { findings, readers } = check(
    files,
    (rel) => readFileSync(path.join(ROOT, rel), 'utf8'),
    baseline,
  );
  for (const finding of findings) console.error(`goal-outcome-readers: ${finding}`);
  if (findings.length > 0) process.exit(1);
  console.log(`goal-outcome-readers: OK (${readers} files read a goal's outcome, all listed)`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
