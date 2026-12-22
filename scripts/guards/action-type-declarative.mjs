#!/usr/bin/env node
// scripts/guards/action-type-declarative.mjs — the governance fields of an ontology ActionType
// (`mode`, `blastRadius`, `autoApprovable`, …) are declarative only: policy, approval and execution
// read the same-named fields of the Operation (docs/procedure-steps-in-goals-design-2026-12-22.md
// §21, F7). Nothing ties an Operation to an ActionType, so a code path that decided anything from an
// ActionType would let a published ontology version loosen what the Operation says.
//
// The rule: the kernel's policy, approval and execution code (`GUARDED`) names no ActionType — no
// identifier or string with `ActionType` / `actionTypes` / `ACTION_TYPE` in it, and none of the
// ontology reads or types that carry ActionType entries inside them. Comments may say the word. A listed path
// that no longer exists fails too, so a move cannot silently drop it.
//
// What this cannot see: a value read from an ActionType outside these paths and passed in under
// another name. That is for review.
//
// Run: `node scripts/guards/action-type-declarative.mjs` (also part of `pnpm ci:guards`).
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const K = 'packages/kernel/src';

/** Where a call's policy, approval and execution are decided. */
export const GUARDED = [
  `${K}/governance`,
  `${K}/application/gates`,
  `${K}/application/gateway/request-action-handler.ts`,
  `${K}/application/gateway/action-executor.ts`,
  `${K}/application/gateway/action-request-drain-consumer.ts`,
  // `set_policy` / `set_auto_approved_action_kind` write the workspace's rules, I8's second signal.
  `${K}/application/gateway/handlers.ts`,
];

const NAMES_ACTION_TYPE = /(?<![A-Za-z])actionTypes?(?![a-z])|ActionType|ACTION_TYPE/;
/** `substrate/ontology`'s reads whose result can hold ActionType entries, and the types that do. */
const CARRIERS = new Set([
  'getType',
  'listTypes',
  'loadVisibleOntology',
  'loadOntologyVersion',
  'loadPublishedOntologyHead',
  'OntologyDefinition',
  'OntologyTypeEntry',
]);

/** Every identifier, string and template piece of `text` the rule refuses: [{ line, token }]. */
export function violations(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out = [];
  const visit = (node) => {
    const isName = ts.isIdentifier(node) || ts.isPrivateIdentifier(node);
    const isText = ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node);
    if (
      (isName || isText) &&
      (NAMES_ACTION_TYPE.test(node.text) || (isName && CARRIERS.has(node.text)))
    ) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      out.push({ line: line + 1, token: node.text.trim().slice(0, 80) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** The source files under one `GUARDED` entry, tests left out. */
function filesOf(rel) {
  if (!statSync(path.join(ROOT, rel)).isDirectory()) return [rel];
  return readdirSync(path.join(ROOT, rel), { recursive: true })
    .map((f) => `${rel}/${String(f).split(path.sep).join('/')}`)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .sort();
}

export function check(guarded = GUARDED) {
  const problems = [];
  let files = 0;
  for (const entry of guarded) {
    if (!existsSync(path.join(ROOT, entry))) {
      problems.push(`${entry}: listed in GUARDED but not there — list where the code went`);
      continue;
    }
    for (const file of filesOf(entry)) {
      files++;
      for (const v of violations(file, readFileSync(path.join(ROOT, file), 'utf8'))) {
        problems.push(
          `${file}:${v.line}: \`${v.token}\` — an ActionType's governance fields are declarative; decide from the Operation's`,
        );
      }
    }
  }
  return { problems, files };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { problems, files } = check();
  if (problems.length > 0) {
    for (const p of problems) console.error(p);
    console.error(`action-type-declarative: ${problems.length} problem(s)`);
    process.exit(1);
  }
  console.log(`action-type-declarative: ok (${files} files)`);
}
