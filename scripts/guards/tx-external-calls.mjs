#!/usr/bin/env node
// scripts/guards/tx-external-calls.mjs — the kernel's waits on another process inside a
// transaction stay registered and counted (legacy 1074; the rule is docs/kernel-transactions.md).
//
// The runtime half is packages/kernel/src/substrate/tx-external-call: an unregistered wait fails
// a kernel test and is warned about in production. What it cannot see, this checks:
//
//   1. Every registration names its tier as a literal: `externalCallInTransaction('A', …)` or
//      `externalCallInTransaction('B', …)`, so it can be counted. The function is only called by
//      its own name: the bare name appears only in an `import { … }` or `export { … }` list,
//      without an alias — never passed, assigned or put in an object — so no registration escapes
//      the count.
//   2. The count of each tier matches scripts/guards/tx-external-calls-baseline.json. The baseline
//      changes in the same PR as the code; ratchet-shrinks.mjs holds it to the base branch, so a
//      count only goes down unless a reviewer puts the `ratchet-raise` label on the PR.
//   3. A transaction is opened by hand (a `BEGIN` string) only in packages/kernel/src/adapters/db/
//      and the three files that scope theirs: every other transaction goes through `withWorkspace`
//      or `withPlatform`, which put their body in the transaction's scope.
//
// Run: `node scripts/guards/tx-external-calls.mjs` (also part of `pnpm ci:guards`).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const BASELINE = 'scripts/guards/tx-external-calls-baseline.json';
const KERNEL_SRC = 'packages/kernel/src/';
const GUARD_MODULE = 'packages/kernel/src/substrate/tx-external-call/index.ts';

/** Where a transaction may be opened by hand (rule 3). */
export const BEGIN_ALLOWED = [
  /^packages\/kernel\/src\/adapters\/db\//,
  /^packages\/kernel\/src\/application\/outbox\/dispatcher\.ts$/,
  /^packages\/kernel\/src\/governance\/approval\/execution\.ts$/,
  /^packages\/kernel\/src\/application\/chat\/recovery\.ts$/,
];

const REGISTRATION = /\bexternalCallInTransaction\s*\(/g;
const LITERAL_TIER = /^\bexternalCallInTransaction\s*\(\s*'([AB])'\s*,/;
const BARE_REFERENCE = /\bexternalCallInTransaction\b(?!\s*\()/g;
/** An import or export list (`type` allowed), the one place the bare name may stand. */
const IMPORT_EXPORT_LIST = /^[ \t]*(?:import|export)[ \t]+(?:type[ \t]+)?\{[^}]*\}/gm;
/** What may follow the bare name there: the rest of the list (an alias is refused). */
const IN_A_LIST = /^[ \t]*(,|\}|\r?\n|$)/;
const BEGIN = /(['"`])\s*(BEGIN|START\s+TRANSACTION)\b/i;

/** The kernel source files the rules read: TypeScript, not tests, not the guard module itself. */
export function inScope(rel) {
  return (
    rel.startsWith(KERNEL_SRC) &&
    /\.ts$/.test(rel) &&
    !/\.(test|spec)\.ts$/.test(rel) &&
    rel !== GUARD_MODULE
  );
}

/** Rule 1 and the counts for rule 2, over one file's text. */
export function registrations(rel, text) {
  const counts = { A: 0, B: 0 };
  const findings = [];
  for (const match of text.matchAll(REGISTRATION)) {
    const line = text.slice(0, match.index).split('\n').length;
    const before = text.slice(text.lastIndexOf('\n', match.index) + 1, match.index);
    if (/^\s*(\/\/|\*|\/\*)/.test(before)) continue; // a mention in a comment
    const tier = LITERAL_TIER.exec(text.slice(match.index))?.[1];
    if (tier === 'A' || tier === 'B') counts[tier] += 1;
    else
      findings.push(
        `${rel}:${line}: externalCallInTransaction must name its tier as a literal 'A' or 'B'`,
      );
  }
  const lists = [...text.matchAll(IMPORT_EXPORT_LIST)].map((list) => [
    list.index,
    list.index + list[0].length,
  ]);
  for (const match of text.matchAll(BARE_REFERENCE)) {
    const before = text.slice(text.lastIndexOf('\n', match.index) + 1, match.index);
    if (/^\s*(\/\/|\*|\/\*)/.test(before) || before.includes('//')) continue; // a comment
    const listed = lists.some(([start, end]) => match.index > start && match.index < end);
    if (listed && IN_A_LIST.test(text.slice(match.index + match[0].length))) continue;
    const line = text.slice(0, match.index).split('\n').length;
    findings.push(
      `${rel}:${line}: externalCallInTransaction is only called by its own name (not aliased, passed or assigned), so every registration is counted`,
    );
  }
  findings.sort((a, b) => Number(a.split(':')[1]) - Number(b.split(':')[1]));
  return { counts, findings };
}

/** Rule 3 over one file's text. */
export function beginFindings(rel, text) {
  if (BEGIN_ALLOWED.some((pattern) => pattern.test(rel))) return [];
  const findings = [];
  text.split('\n').forEach((line, i) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
    if (BEGIN.test(line))
      findings.push(
        `${rel}:${i + 1}: opens a transaction by hand — use withWorkspace or withPlatform, so the body runs in the transaction's scope (docs/kernel-transactions.md)`,
      );
  });
  return findings;
}

export function check(files, read, baseline) {
  const findings = [];
  const counts = { A: 0, B: 0 };
  for (const rel of files.filter(inScope)) {
    const text = read(rel);
    const found = registrations(rel, text);
    counts.A += found.counts.A;
    counts.B += found.counts.B;
    findings.push(...found.findings, ...beginFindings(rel, text));
  }
  for (const tier of ['A', 'B']) {
    if (counts[tier] !== baseline[tier]) {
      findings.push(
        `${BASELINE}: tier ${tier} says ${baseline[tier]}, the code registers ${counts[tier]} — change the baseline in the same PR (it only goes down: scripts/guards/ratchet-shrinks.mjs)`,
      );
    }
  }
  return { findings, counts };
}

function main() {
  const files = execFileSync('git', ['ls-files', '-z', KERNEL_SRC], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  const baseline = JSON.parse(readFileSync(path.join(ROOT, BASELINE), 'utf8'));
  const { findings, counts } = check(
    files,
    (rel) => readFileSync(path.join(ROOT, rel), 'utf8'),
    baseline,
  );
  for (const finding of findings) console.error(`tx-external-calls: ${finding}`);
  if (findings.length > 0) process.exit(1);
  console.log(`tx-external-calls: OK (registered: A ${counts.A}, B ${counts.B})`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
