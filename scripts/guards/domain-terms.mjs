#!/usr/bin/env node
// scripts/guards/domain-terms.mjs — the design document's names and the code's stay one vocabulary
// (legacy 1165; docs/graph-ai-middle-platform-design.md §5.9 and §5.10).
//
//   1. A type, enum or constant the document names in backticks — §5.9's column 代码里的名字 and
//      §5.10 — is exported by packages/shared, by that name or as the start of one (`Attachment*`).
//      NOT_IN_SHARED lists the few that live elsewhere or do not exist yet.
//   2. The other way round: every state machine of transitions.ts, the subject of every
//      `*_STATUS_VALUES` of enums.ts and every event of PLATFORM_EVENT_NAMES appears in the document.
//   3. An invariant number (`I-G5`, `I-S5-1`) is inside a range §5.9 registers for its prefix. A
//      later plan that numbers on (I-G10) gets a row of its own; no two ranges overlap.
//   4. A table row that opens with an invariant's number alone defines it: only the documents its
//      row of §5.9 names, or the design document itself, have one.
//
// Rule 3 cannot tell one set from another inside the same range when neither is in a document: a
// code comment that starts its own I-A1 is still for the reviewer to notice.
//
// Reads the source of packages/shared, not its build: CI runs this in the `guards` job, which has no
// install and also runs on a docs-only change, the one that brings a plan's new numbers. The unit
// tests, in `quality`, hold the names read from the source to the build's.
// Run: `node scripts/guards/domain-terms.mjs` (also part of `pnpm ci:guards`).
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DESIGN = 'docs/graph-ai-middle-platform-design.md';
const SHARED_SRC = 'packages/shared/src';

/** Names the document may use although packages/shared does not export them, and why. */
export const NOT_IN_SHARED = {
  RunConfigSnapshot: 'a kernel type (application/task)',
  ADMIN_AGENT_CEILING_CAPABILITIES: 'a kernel constant (governance/capability)',
  PLANNER_HANDLE_CAPABILITIES: 'a kernel constant (application/task)',
  ChangeProposal: 'only a name in the S11 plan; not implemented',
};

/** Files whose numbers are not checked: applied migrations keep the numbers they were written with
 *  (a checksum holds them), records quote what was true then, and the guard's own test. */
export const NUMBERS_NOT_READ = [
  /^packages\/kernel\/migrations\//,
  /^docs\/archive\//,
  /^docs\/(STATUS|status-history|development-tasks)\.md$/,
  /(^|\/)CHANGELOG\.md$/,
  /^scripts\/guards\/domain-terms(\.test)?\.mjs$/,
];

/** Numbers that are no registered invariant: `file` → numbers. */
export const NUMBERS_ELSEWHERE = {
  // A candidate of that plan, never adopted.
  'docs/console-completion-plan.md': ['I-S6-1'],
};

/** The text from the heading that starts with `from` up to the next one that starts with `to`. */
export function section(text, from, to) {
  const start = text.indexOf(`\n${from}`);
  const end = start < 0 ? -1 : text.indexOf(`\n${to}`, start + 1);
  if (start < 0 || end < 0) throw new Error(`${DESIGN}: no section "${from}" before "${to}"`);
  return text.slice(start + 1, end);
}

/** The body rows of the first table under the header row that starts with `header`, as cells. */
export function tableRows(text, header) {
  const lines = text.split('\n');
  const at = lines.findIndex((line) => line.startsWith(header));
  if (at < 0) throw new Error(`${DESIGN}: no table with the header "${header}"`);
  const rows = [];
  for (const line of lines.slice(at + 2)) {
    if (!line.startsWith('|')) break;
    // `\|` is a literal pipe inside a cell.
    rows.push(
      line
        .split(/(?<!\\)\|/)
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );
  }
  return rows;
}

/** The code names inside the backticks of a text: `GoalRun`, `Attachment*`, `TaskPurpose = 'x'`,
 *  and both ends of `GoalRun started_by Trigger`. Values and paths are not names. */
export function codeNames(text) {
  const names = new Set();
  for (const [, code] of text.matchAll(/`([^`\n]+)`/g)) {
    if (/[/.]/.test(code)) continue;
    for (const [name] of code
      .replace(/'[^']*'/g, '')
      .matchAll(/(?<![\w-])(?:[A-Z][a-z][A-Za-z]*|[A-Z]+(?:_[A-Z]+)+)(?![\w-])/g)) {
      names.add(name);
    }
  }
  return [...names];
}

/** Rule 1. */
export function unknownNames(names, exported) {
  return names.filter(
    (name) =>
      !(name in NOT_IN_SHARED) &&
      !exported.some((e) => e === name || (e.startsWith(name) && /[A-Z_]/.test(e[name.length]))),
  );
}

/** `GOAL_RUN_STATUS_VALUES` → `GoalRun`. */
export function statusSubject(constant) {
  return constant
    .replace(/_STATUS_VALUES$/, '')
    .toLowerCase()
    .replace(/(?:^|_)(.)/g, (_, c) => c.toUpperCase());
}

/** Rule 2: which of the names the document never mentions, as a word or the start of one. */
export function unmentioned(names, design) {
  return names.filter((name) => !new RegExp(`(?<![A-Za-z])${name}(?![a-z])`).test(design));
}

/** A number anywhere in a text: prefix `G` and 5, or prefix `S5-` and 1. */
const NUMBER = /(?<![\w-])I-(S\d+-|[A-Z]+)(\d+)/g;

/** Rule 3's registry, from the prefix table's rows: prefix → its ranges, { from, to, files }. */
export function registry(rows) {
  const prefixes = new Map();
  const problems = [];
  for (const [ranges, , where = ''] of rows) {
    const files = [...where.matchAll(/`([^`]+\.md)`/g)].map(([, file]) => `docs/${file}`);
    for (const text of ranges.split('、')) {
      const ends = [...text.matchAll(NUMBER)];
      if (ends.length === 0) continue; // I1–I19 carries no prefix.
      const [first, last] = [ends[0], ends.at(-1)];
      if (first[1] !== last[1]) problems.push(`${text}: a range runs over one prefix`);
      const range = { from: Number(first[2]), to: Number(last[2]), files };
      const others = prefixes.get(first[1]) ?? [];
      if (others.some((other) => range.from <= other.to && other.from <= range.to)) {
        problems.push(`${text}: part of it is registered twice`);
      }
      prefixes.set(first[1], [...others, range]);
    }
  }
  return { prefixes, problems };
}

/** Rules 3 and 4 over one file. */
export function numberFindings(rel, text, prefixes) {
  const findings = [];
  const allowed = NUMBERS_ELSEWHERE[rel] ?? [];
  const rangeOf = (prefix, n) =>
    prefixes.get(prefix)?.find((range) => range.from <= Number(n) && Number(n) <= range.to);
  text.split('\n').forEach((line, i) => {
    for (const [number, prefix, n] of line.matchAll(NUMBER)) {
      if (allowed.includes(number) || rangeOf(prefix, n)) continue;
      const registered = (prefixes.get(prefix) ?? []).map(
        ({ from, to }) => `I-${prefix}${from} to I-${prefix}${to}`,
      );
      findings.push(
        registered.length > 0
          ? `${rel}:${i + 1}: ${number}: §5.9 registers ${registered.join(', ')}`
          : `${rel}:${i + 1}: ${number}: the prefix is not in the table of §5.9`,
      );
    }
    if (!rel.endsWith('.md') || rel === DESIGN) return;
    const [, defined, prefix, n] = /^\s*\|\s*\**(I-(S\d+-|[A-Z]+)(\d+))\**\s*\|/.exec(line) ?? [];
    const files = defined && rangeOf(prefix, n)?.files;
    if (files && !files.includes(rel)) {
      findings.push(
        `${rel}:${i + 1}: ${defined} is defined here, but §5.9 says it is defined in ${files.join(', ') || 'no document'}: a set of its own needs a prefix of its own (§5.9); a row that only refers to it says so in the same cell, or puts the number in another column`,
      );
    }
  });
  return findings;
}

/** The names a TypeScript source declares and exports. */
export function exportedNames(source) {
  return [
    ...source.matchAll(
      /^export (?:declare )?(?:abstract )?(?:async )?(?:const|type|interface|function|class|enum) (\w+)/gm,
    ),
  ].map(([, name]) => name);
}

/** What rules 1 and 2 need from packages/shared, read from its source: every exported name, the
 *  state machines, the `*_STATUS_VALUES` constants and the platform events. */
export function sharedNames(root = ROOT) {
  const read = (file) => readFileSync(path.join(root, SHARED_SRC, file), 'utf8');
  const exported = readdirSync(path.join(root, SHARED_SRC), { recursive: true })
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
    .flatMap((file) => exportedNames(read(file)));
  const machines = [...read('transitions.ts').matchAll(/^\s+machine: '(\w+)',$/gm)].map(
    ([, name]) => name,
  );
  const statuses = exportedNames(read('enums.ts')).filter((name) =>
    name.endsWith('_STATUS_VALUES'),
  );
  const [, list = ''] =
    /^export const PLATFORM_EVENT_NAMES = \[([^\]]*)\]/m.exec(read('events.ts')) ?? [];
  const events = [...list.matchAll(/'(\w+)'/g)].map(([, name]) => name);
  for (const [what, names] of Object.entries({ exported, machines, statuses, events })) {
    if (names.length === 0) throw new Error(`${SHARED_SRC}: found no ${what}`);
  }
  return { exported: [...new Set(exported)], machines, statuses, events };
}

function trackedFiles() {
  return execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter((rel) => /\.(md|ts|tsx|mjs|js|json|ya?ml|sh|sql|css|html|py)$/.test(rel))
    .filter((rel) => !NUMBERS_NOT_READ.some((pattern) => pattern.test(rel)));
}

function main() {
  const design = readFileSync(path.join(ROOT, DESIGN), 'utf8');
  const terms = section(design, '### 5.9 ', '### 5.10 ');
  const increment = section(design, '### 5.10 ', '## 6. ');
  const { exported, machines, statuses, events } = sharedNames();

  const glossary = tableRows(terms, '| 概念 | 代码里的名字 |').map((row) => row[1]);
  const names = codeNames([...glossary, increment].join('\n'));
  const findings = unknownNames(names, [...exported, ...events]).map(
    (name) => `${DESIGN}: \`${name}\` (§5.9 / §5.10) is not exported by packages/shared`,
  );

  const expected = [...machines, ...statuses.map(statusSubject), ...events];
  for (const name of unmentioned([...new Set(expected)], design)) {
    findings.push(`packages/shared: ${name} is never mentioned in ${DESIGN}`);
  }

  const { prefixes, problems } = registry(tableRows(terms, '| 前缀 | 管什么 |'));
  findings.push(...problems.map((problem) => `${DESIGN} §5.9: ${problem}`));
  // §5.9 itself quotes the old numbers the migrations keep.
  const read = (rel) =>
    rel === DESIGN
      ? design.replace(terms, terms.replace(/[^\n]/g, ''))
      : readFileSync(path.join(ROOT, rel), 'utf8');
  for (const rel of trackedFiles()) findings.push(...numberFindings(rel, read(rel), prefixes));

  if (findings.length > 0) {
    console.error('domain-terms: the design document and the code use different names:');
    for (const finding of findings) console.error(`  ${finding}`);
    process.exit(1);
  }
  console.log(
    `domain-terms: ${names.length} names of §5.9 / §5.10 exist, ${expected.length} machines, statuses and events are in the design, ${prefixes.size} invariant prefixes registered`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
