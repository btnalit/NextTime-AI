// Unit tests for scripts/guards/tx-external-calls.mjs (legacy 1074).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { beginFindings, check, inScope, registrations } from './tx-external-calls.mjs';

const K = 'packages/kernel/src/';

test('only kernel TypeScript outside tests and the guard module is read', () => {
  assert.equal(inScope(`${K}application/goal/advance.ts`), true);
  assert.equal(inScope(`${K}application/goal/advance.test.ts`), false);
  assert.equal(inScope(`${K}application/goal/advance.integration.test.ts`), false);
  assert.equal(inScope(`${K}substrate/tx-external-call/index.ts`), false);
  assert.equal(inScope('packages/web/src/lib/x.ts'), false);
  assert.equal(inScope(`${K}README.md`), false);
});

test('registrations are counted by their literal tier; a computed tier is refused; a comment is not one', () => {
  const text = [
    "await externalCallInTransaction('A', 'until rewritten', () => port.keep());",
    'await externalCallInTransaction(',
    "  'B',",
    "  'read-only probe',",
    '  () => gate.health(),',
    ');',
    'await externalCallInTransaction(tier, reason, () => gate.health());',
    "// externalCallInTransaction('A', …) in a comment",
    " * externalCallInTransaction('B', …) in a doc comment",
  ].join('\n');
  const { counts, findings } = registrations(`${K}x.ts`, text);
  assert.deepEqual(counts, { A: 1, B: 1 });
  assert.deepEqual(findings, [
    `${K}x.ts:7: externalCallInTransaction must name its tier as a literal 'A' or 'B'`,
  ]);
});

test('the registration function is only called by its own name: an alias, or the function passed, assigned or put in an object, is refused', () => {
  const text = [
    "import { externalCallInTransaction } from '../../substrate/tx-external-call/index.js';",
    'import {',
    '  checkExternalCall,',
    '  externalCallInTransaction,',
    '  outsideTransaction,',
    "} from '../../substrate/tx-external-call/index.js';",
    "import { externalCallInTransaction as registered } from './x.js';",
    'const keep = externalCallInTransaction;',
    'run(externalCallInTransaction);',
    "await tx.externalCallInTransaction('B', 'through a namespace import', () => gate.health());",
    'foo(); // see externalCallInTransaction in the module doc',
    "export { externalCallInTransaction } from './index.js';",
    'const ports = { externalCallInTransaction };',
    'const more = {',
    '  externalCallInTransaction,',
    '};',
    'export type { ExternalCallTier } from "./index.js";',
  ].join('\n');
  const { counts, findings } = registrations(`${K}x.ts`, text);
  assert.deepEqual(counts, { A: 0, B: 1 });
  assert.deepEqual(
    findings.map((finding) => finding.split(':')[1]),
    ['7', '8', '9', '13', '15'],
  );
  assert.match(findings[0], /only called by its own name/);
});

test('a hand-opened transaction is refused outside adapters/db and the three scoped files', () => {
  const text =
    "await client.query('BEGIN');\nawait client.query(\"begin read only\");\n// 'BEGIN' in a comment";
  assert.equal(beginFindings(`${K}application/goal/x.ts`, text).length, 2);
  assert.match(beginFindings(`${K}application/goal/x.ts`, text)[0], /x\.ts:1: opens a transaction/);
  for (const allowed of [
    'adapters/db/pool.ts',
    'adapters/db/platform-context.ts',
    'application/outbox/dispatcher.ts',
    'governance/approval/execution.ts',
    'application/chat/recovery.ts',
  ]) {
    assert.deepEqual(beginFindings(`${K}${allowed}`, text), [], allowed);
  }
  assert.deepEqual(beginFindings(`${K}x.ts`, "const s = 'the beginning';"), []);
});

test('the counts must match the baseline, either way', () => {
  const files = [`${K}a.ts`, `${K}b.ts`, `${K}a.test.ts`];
  const texts = {
    [`${K}a.ts`]: "externalCallInTransaction('A', 'r', f);",
    [`${K}b.ts`]:
      "externalCallInTransaction('B', 'r', f);\nexternalCallInTransaction('B', 'r', g);",
    [`${K}a.test.ts`]: "externalCallInTransaction('A', 'r', f);",
  };
  const read = (rel) => texts[rel];
  assert.deepEqual(check(files, read, { A: 1, B: 2 }), { findings: [], counts: { A: 1, B: 2 } });
  const { findings } = check(files, read, { A: 2, B: 2 });
  assert.equal(findings.length, 1);
  assert.match(findings[0], /tier A says 2, the code registers 1/);
});
