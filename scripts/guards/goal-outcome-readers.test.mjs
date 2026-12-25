// Unit tests for scripts/guards/goal-outcome-readers.mjs (RS3, I-G20).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BASELINE, check, inScope, outcomeRead } from './goal-outcome-readers.mjs';

const K = 'packages/kernel/src/';
const F = `${K}application/task/new-stats.ts`;
const THROUGH = { [F]: { reads: 'through_refutation', why: 'x' } };
const RECORDED = { [F]: { reads: 'as_recorded', why: 'x' } };
const run = (text, baseline) => check([F], () => text, baseline).findings;

test('only kernel TypeScript outside tests is read', () => {
  assert.equal(inScope(F), true);
  assert.equal(inScope(`${K}application/task/x.integration.test.ts`), false);
  assert.equal(inScope('packages/web/src/lib/goals.ts'), false);
  assert.equal(inScope(`${K}README.md`), false);
});

test('a goal outcome is recognised in SQL, off a goal object and through goalOutcome', () => {
  const line = (text) => outcomeRead(F, text).line;
  assert.equal(line('const sql = `select id, outcome\n  from goal_runs`;'), 1);
  assert.equal(line("const sql = 'select g.outcome from goal_runs g';"), 1);
  assert.equal(line('\nconst sql = `select outcome from ${"goal_runs"} g`;'), 2);
  // The basis alone is enough: the table may be named elsewhere.
  assert.equal(line('const sql = `select g.outcome_basis from ${table} g`;'), 1);
  assert.equal(line("const columns = 'g.id, g.outcome_basis';"), 1);
  assert.equal(line('\n\nif (goal.outcomeBasis === "requester") stop();'), 3);
  assert.equal(line('const { outcome_basis } = row;'), 1);
  assert.equal(line('const label = goalOutcome(run);'), 1);
});

test('a comment, another outcome and a goal query without one are not reads of it', () => {
  const line = (text) => outcomeRead(F, text).line;
  assert.equal(line('// goal_runs.outcome, outcomeBasis, goalOutcome(run)'), null);
  assert.equal(line('/** `outcome_basis` of goal_runs */ const x = 1;'), null);
  assert.equal(line('const sql = `select outcome from turn_outcomes`;'), null);
  assert.equal(line('const sql = `select status from goal_runs`;'), null);
  assert.equal(line('const sql = `select outcome_decision_id from goal_runs`;'), null);
});

test('a file that reads an outcome and is not listed is refused, with where to look', () => {
  const [finding, ...rest] = run('const sql = `select outcome from goal_runs`;', {});
  assert.equal(rest.length, 0);
  assert.match(finding, new RegExp(`^${F}:1: reads a goal's outcome and is not in ${BASELINE}`));
});

test('listed as through_refutation, the file must use the join or a read that has it', () => {
  const sql = 'const sql = `select outcome from goal_runs g`;';
  assert.match(run(sql, THROUGH)[0], /listed as through_refutation but uses none of/);
  assert.deepEqual(run(`${sql}\n// liveRefutationJoinSql`, THROUGH).length, 1);
  assert.deepEqual(run(`${sql}\nconst join = liveRefutationJoinSql('g', 'r');`, THROUGH), []);
  assert.deepEqual(
    run('const s = await readSubjectOutcomes(c); outcomeBasisTier(s.basis);', THROUGH),
    [],
  );
  assert.deepEqual(run(sql, RECORDED), []);
});

test('an entry no file needs, an unknown way of reading and a missing reason are refused', () => {
  assert.match(run('const x = 1;', RECORDED)[0], /reads no goal outcome \(moved or gone\?\)/);
  const sql = 'const sql = `select outcome from goal_runs`;';
  assert.match(run(sql, { [F]: { reads: 'both', why: 'x' } })[0], /needs reads .* and why/);
  assert.match(run(sql, { [F]: { reads: 'as_recorded', why: ' ' } })[0], /needs reads .* and why/);
});
