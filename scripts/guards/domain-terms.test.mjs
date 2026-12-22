// node --test scripts/guards/domain-terms.test.mjs — the detectors of scripts/guards/domain-terms.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DESIGN,
  codeNames,
  numberFindings,
  registry,
  section,
  statusSubject,
  tableRows,
  unknownNames,
  unmentioned,
} from './domain-terms.mjs';

const ROWS = [
  ['I1–I19', '平台基础', '本文 §5.4'],
  ['I-S5-1–I-S5-3', '巡检', '`archive/x.md`'],
  ['I-E1–I-E4、I-N1', '评测、非进化', '`s10-plan.md` §3.3'],
  ['I-G1–I-G9', '目标', '`goal-plan.md`'],
  ['I-G10–I-G12', '目标的后续方案', '`steps-design.md`'],
  ['I-GA1–I-GA5', '门换地址', '内核 `gate-address-change-handlers.ts`'],
];
const { prefixes } = registry(ROWS);

test('a section ends at the next heading named; a missing one is an error, not an empty text', () => {
  const text = 'x\n### 5.9 A\nin\n### 5.10 B\nout\n';
  assert.equal(section(text, '### 5.9 ', '### 5.10 '), '### 5.9 A\nin');
  assert.throws(() => section(text, '### 5.9 ', '## 6. '));
  assert.throws(() => section(text, '### 5.8 ', '### 5.10 '));
});

test('a table is read row by row to its end, an escaped pipe staying in its cell', () => {
  const text = '| 概念 | 名字 |\n|--|--|\n| a | `x \\| y` |\n| b | c |\n\n| 概念 | later |\n';
  assert.deepEqual(tableRows(text, '| 概念 |'), [
    ['a', '`x \\| y`'],
    ['b', 'c'],
  ]);
  assert.throws(() => tableRows(text, '| 前缀 |'));
});

test('the code names of a text are the types and constants in backticks', () => {
  assert.deepEqual(
    codeNames(
      "GoalNot `GoalRun requested_by Principal`, `Attachment*`, `TaskPurpose = 'Planning'`, `ADMIN_CEILING`, `running → proposed`, `packs/Name`, `Foo.ts`, `CB7 I-N4`",
    ),
    ['GoalRun', 'Principal', 'Attachment', 'TaskPurpose', 'ADMIN_CEILING'],
  );
});

test('a name must be exported, whole or as the start of an exported one', () => {
  const exported = ['GoalRunStatus', 'AttachmentWire', 'Task', 'EVAL_RUN_VALUES'];
  assert.deepEqual(unknownNames(['GoalRun', 'Attachment', 'Task', 'EVAL_RUN'], exported), []);
  // `Goal` starts GoalRunStatus; `Attach` and `Tasks` start nothing.
  assert.deepEqual(unknownNames(['Goal', 'Attach', 'Tasks', 'GoalRuns'], exported), [
    'Attach',
    'Tasks',
    'GoalRuns',
  ]);
  assert.deepEqual(unknownNames(['ChangeProposal'], exported), []);
});

test('a code name counts as mentioned as a word or the start of one', () => {
  assert.equal(statusSubject('ACTION_REQUEST_STATUS_VALUES'), 'ActionRequest');
  const design = '`GoalRunStatus`, SubTask, ConnectionRequested';
  assert.deepEqual(unmentioned(['GoalRun', 'Task', 'ConnectionRequest'], design), [
    'Task',
    'ConnectionRequest',
  ]);
});

test('an invariant number needs a registered prefix and stays inside its range', () => {
  const find = (line) => numberFindings('packages/kernel/src/a.ts', line, prefixes);
  assert.deepEqual(find('I-G9, I-GA5, I-S5-3, I-E1–I-E4, `I-G1-LINK`, I7, AI-G12, I-G'), []);
  assert.match(find('// I-ZZ1')[0], /a\.ts:1: I-ZZ1: the prefix is not in the table/);
  assert.deepEqual(find('I-G12'), []);
  assert.match(
    find('\n// I-G13')[0],
    /a\.ts:2: I-G13: §5\.9 registers I-G1 to I-G9, I-G10 to I-G12$/,
  );
  assert.match(find('I-N2')[0], /registers I-N1 to I-N1/);
  assert.match(find('I-S5-4')[0], /registers I-S5-1 to I-S5-3/);
  assert.match(find('I-S6-1')[0], /not in the table/);
});

test('a second definition of a registered number is a set that needs its own prefix', () => {
  const find = (rel, line) => numberFindings(rel, line, prefixes);
  for (const line of ['| I-G1 | 智能体不能安装 |', '| **I-G1** | 智能体不能安装 |']) {
    assert.match(find('docs/packs-design.md', line)[0], /defined here, but .*goal-plan\.md/);
    // The plan that numbers on defines its own range, not the first plan's.
    assert.equal(find('docs/steps-design.md', line).length, 1);
    assert.deepEqual(find('docs/goal-plan.md', line), []);
    assert.deepEqual(find(DESIGN, line), []);
  }
  assert.deepEqual(find('docs/steps-design.md', '| I-G10 | x |'), []);
  // A mention is no definition, nor is a remark on how an invariant reads for something new.
  assert.deepEqual(find('docs/packs-design.md', '- **I-G9**：对新步骤的读法'), []);
  assert.deepEqual(find('docs/packs-design.md', '| I-G9 回归 | 用例 |'), []);
  assert.deepEqual(find('docs/packs-design.md', '| I-G1–I-G9 | 不变 |'), []);
  assert.match(find('docs/packs-design.md', '| I-GA1 | x |')[0], /no document/);
});

test('no two ranges overlap, and a range runs over one prefix', () => {
  assert.deepEqual(registry(ROWS).problems, []);
  assert.match(registry([...ROWS, ['I-G1–I-G3', '另一组', '']]).problems[0], /registered twice/);
  assert.match(registry([['I-A1–I-B3', '', '']]).problems[0], /one prefix/);
});
