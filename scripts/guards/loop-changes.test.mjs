// Unit tests for scripts/guards/loop-changes.mjs. Fixtures only: CI runs the guard itself on
// docs/state/loop-changes.json.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conclude, lintChanges, rowChanges } from './loop-changes.mjs';

const ROW = {
  id: 'LC-001',
  what: '席位少看一遍',
  pr: 10,
  tier: 'T2',
  approvedBy: '维护者 2026-12-31',
  expects: [{ reading: 'review-rounds', field: 'again-per-pull', baseline: 1.4, direction: 'down' }],
  guardrails: [{ reading: 'goal-quality', field: 'escapes', limit: 5 }],
  baselineWindow: ['2026-12-24', '2026-12-31'],
  evaluateAfter: { date: '2027-01-14', minSamples: 40 },
  revert: 'revert #10',
  state: 'active',
};
const row = (overrides = {}) => ({ ...ROW, ...overrides });
const ledger = (...changes) => ({ schema: 1, since: '2027-01-01', changes });
const review = { on: '2027-01-14', said: '结论' };
const lint = (...changes) => lintChanges(ledger(...changes)).join('\n');

test('lintChanges: a whole row passes; every field that is missing or wrong is named', () => {
  assert.equal(lint(row()), '');
  assert.equal(lint(row({ pr: null })), ''); // a change that no pull request made
  for (const key of ['what', 'revert', 'pr', 'tier', 'expects', 'guardrails', 'baselineWindow', 'evaluateAfter', 'state']) {
    assert.match(lint(row({ [key]: undefined })), new RegExp(key), key);
  }
  assert.match(lint(row({ id: 'LC-1' })), /looks like LC-001/);
  assert.match(lint(row({ notes: 'x' })), /nothing reads "notes"/);
  assert.match(lint(row({ tier: 'T4' })), /"tier" must be one of/);
  assert.match(lint(row({ state: 'done' })), /"state" must be one of active/);
  assert.match(lint(row({ approvedBy: '维护者' })), /a role and a day/);
  assert.match(lint(row({ expects: [] })), /at least one reading it is to move/);
  assert.match(lint(row({ guardrails: [] })), /may not get worse/);
  assert.match(lint(row({ baselineWindow: ['2026-12-31', '2026-12-24'] })), /the earlier first/);
  assert.match(lint(row({ evaluateAfter: { date: '2027-01-14', minSamples: 0 } })), /above 0/);
});

test('lintChanges: a reading the patrol does not have, or one without its number, is refused', () => {
  const expects = (e) => lint(row({ expects: [{ ...ROW.expects[0], ...e }] }));
  assert.match(expects({ reading: 'tokens' }), /the patrol does not read/);
  assert.match(expects({ field: 'heads' }), /the patrol does not read/);
  assert.match(expects({ baseline: '1.4' }), /needs a number in "baseline"/);
  assert.match(expects({ direction: 'better' }), /up or down/);
  assert.match(lint(row({ guardrails: ['goal-quality'] })), /the patrol does not read/);
  assert.match(lint(row({ guardrails: [{ reading: 'goal-quality', field: 'escapes' }] })), /needs a number in "limit"/);
});

test('lintChanges: a lower threshold needs the maintainer', () => {
  assert.match(lint(row({ tier: 'T3', approvedBy: undefined })), /only the maintainer/);
  assert.match(lint(row({ tier: 'T3', approvedBy: '协调线程 2026-12-31' })), /only the maintainer/);
  assert.equal(lint(row({ tier: 'T3' })), '');
  assert.equal(lint(row({ tier: 'T1', approvedBy: undefined })), '');
});

test('lintChanges: the look back waits until no reading holds days from before the change', () => {
  assert.match(lint(row({ evaluateAfter: { date: '2027-01-13', minSamples: 40 } })), /less than 14 days/);
});

test('lintChanges: a concluded row says what the patrol said, an active one does not yet', () => {
  for (const state of ['kept', 'reverted', 'inconclusive']) {
    assert.match(lint(row({ state })), /has "review"/, state);
    assert.equal(lint(row({ state, review })), '', state);
  }
  assert.match(lint(row({ review })), /when the row leaves active/);
});

test('lintChanges: two rows may wait for one reading, a third may not; a concluded one makes room', () => {
  const three = (first) => lint(row(first), row({ id: 'LC-002', pr: 11 }), row({ id: 'LC-003', pr: 12 }));
  assert.match(three({}), /LC-001, LC-002, LC-003 all expect review-rounds/);
  assert.match(three({ state: 'inconclusive', review }), /all expect review-rounds/); // still waiting
  assert.equal(three({ state: 'kept', review }), '');
});

test('lintChanges: ids and pull requests are in the file once; withoutRow says why; nothing passes empty', () => {
  assert.match(lint(row(), row({ pr: 11 })), /used twice/);
  assert.match(lint(row(), row({ id: 'LC-002' })), /#10 is in the file twice/);
  const without = (entry) => lintChanges({ ...ledger(row()), withoutRow: [entry] }).join('\n');
  assert.equal(without({ pr: 11, why: '只改措辞' }), '');
  assert.match(without({ pr: 11 }), /"why"/);
  assert.match(without({ pr: 10, why: '只改措辞' }), /#10 is in the file twice/);
  assert.match(lint(), /at least one row/);
  assert.match(lintChanges({ ...ledger(row()), since: undefined }).join('\n'), /"since"/);
});

test('rowChanges: a row leaves its state only the ways there are, and takes nothing else with it', () => {
  const moves = (from, to) => rowChanges(ledger(from), ledger(to));
  const put = { date: '2027-01-28', minSamples: 40 };
  assert.deepEqual(moves(row(), row()), []);
  assert.deepEqual(moves(row(), row({ state: 'kept', review })), []);
  assert.deepEqual(moves(row(), row({ state: 'reverted', review })), []);
  assert.deepEqual(moves(row(), row({ state: 'inconclusive', review, evaluateAfter: put })), []);
  assert.deepEqual(moves(row(), row({ state: 'reverted', review: { on: '2027-01-03', said: '变差，提前撤' } })), []);
  const early = { on: '2027-01-13', said: '结论' };
  assert.match(moves(row(), row({ state: 'kept', review: early })).join(), /kept on 2027-01-13, before its look back on 2027-01-14/);
  assert.match(moves(row(), row({ state: 'inconclusive', review: early, evaluateAfter: put })).join(), /inconclusive on 2027-01-13, before/);
  const kept = row({ state: 'kept', review });
  assert.deepEqual(moves(kept, row({ state: 'reverted', review: { on: '2027-02-01', said: '后来出了逃逸' } })), []);

  assert.match(moves(kept, row()).join(), /from kept to active/);
  assert.match(moves(row({ state: 'reverted', review }), kept).join(), /from reverted to kept/);
  assert.match(moves(kept, row({ state: 'kept', review: { ...review, said: '改过的话' } })).join(), /"review" of row LC-001/);
  assert.match(rowChanges(ledger(row()), ledger()).join(), /row LC-001 is gone/);
  assert.match(moves(row(), row({ expects: [{ ...ROW.expects[0], baseline: 2 }] })).join(), /"expects" of row LC-001 changes/);
  assert.match(moves(row(), row({ state: 'kept', review, guardrails: [] })).join(), /"guardrails" of row LC-001 changes/);
  assert.match(moves(row(), row({ evaluateAfter: put })).join(), /"evaluateAfter" of row LC-001 changes/); // put off without saying so
});

test('rowChanges: one extension, to a later day, and no easier sample; the second time it is decided', () => {
  const extended = (evaluateAfter) => row({ state: 'inconclusive', review, evaluateAfter });
  const once = extended({ date: '2027-01-28', minSamples: 40 });
  const against = (base, head) => rowChanges(ledger(base), ledger(head)).join();
  assert.match(against(row(), extended(ROW.evaluateAfter)), /without a later/);
  assert.equal(against(row(), extended({ date: '2027-02-11', minSamples: 40 })), '');
  assert.match(against(row(), extended({ date: '2027-02-12', minSamples: 40 })), /put off by more than 28 days/);
  assert.match(against(row(), extended({ date: '2027-01-28', minSamples: 4 })), /"evaluateAfter" of row LC-001 changes/);
  assert.match(against(once, extended({ date: '2027-02-11', minSamples: 40 })), /put off once already/);
  assert.match(against(once, row()), /from inconclusive to active/);
  assert.equal(against(once, { ...once, state: 'kept', review: { on: '2027-01-28', said: '留' } }), '');
});

test('rowChanges: a new row is active', () => {
  assert.deepEqual(rowChanges(ledger(row()), ledger(row(), row({ id: 'LC-002', pr: 11 }))), []);
  assert.match(rowChanges(ledger(row()), ledger(row(), row({ id: 'LC-002', pr: 11, state: 'kept', review }))).join(), /new and already kept/);
});

test('rowChanges: what the patrol asks for does not get less unsaid', () => {
  const base = { ...ledger(row()), withoutRow: [{ pr: 20, why: '只改措辞' }] };
  const against = (head) => rowChanges(base, { ...base, ...head });
  assert.deepEqual(against({ since: '2026-12-31', withoutRow: [{ pr: 20, why: '只加观察' }, { pr: 21, why: 'x' }] }), []);
  assert.match(against({ since: '2027-01-02' }).join(), /"since" moves from 2027-01-01 to 2027-01-02/);
  assert.match(against({ withoutRow: undefined }).join(), /withoutRow #20 is gone/);
  assert.deepEqual(against({ changes: [row(), row({ id: 'LC-002', pr: 20 })], withoutRow: [] }), []); // it got a row
});

test('conclude: kept when it moved as expected and no guardrail is past its line', () => {
  const said = (rounds, escapes, samples = 40, of = row()) =>
    conclude(of, (reading) => ({ 'review-rounds': { samples, 'again-per-pull': rounds }, 'goal-quality': { samples: 9, escapes } })[reading]);
  assert.equal(said(1.1, 5).state, 'kept'); // on the line is not past it
  assert.match(said(1.1, 5).said, /每个 PR 重看的 head 数 1\.4 → 1\.1（预期降，达到）；护栏 合入之后才发现的 P1、P2 5（线 5，没过线）；样本 40（至少 40）/);
  assert.equal(said(1.4, 5).state, 'reverted'); // it did not move
  assert.equal(said(1.9, 5).state, 'reverted');
  assert.equal(said(1.1, 6).state, 'reverted');
  assert.match(said(1.1, 6).said, /变差/);
  assert.equal(said(1.1, 0, 39).state, 'inconclusive');
  const up = row({ expects: [{ reading: 'review-rounds', field: 'again-per-pull', baseline: 1.4, direction: 'up' }] });
  assert.equal(said(1.9, 5, 40, up).state, 'kept');
  assert.equal(said(1.1, 5, 40, up).state, 'reverted');
});

test('conclude: a reading that could not be read is no conclusion; one with nothing to count is too few samples', () => {
  const of = (rounds, quality) => conclude(row(), (reading) => ({ 'review-rounds': rounds, 'goal-quality': quality })[reading]);
  const good = { samples: 50, 'again-per-pull': 1 };
  assert.deepEqual(of(good, undefined), { state: undefined, said: '读不到 goal-quality' });
  assert.equal(of(undefined, { samples: 1, escapes: 0 }).state, undefined);
  assert.equal(of(good, { samples: 3 }).state, undefined);
  const none = of({ samples: 0 }, { samples: 1, escapes: 0 });
  assert.equal(none.state, 'inconclusive');
  assert.match(none.said, /1\.4 → —（预期降，没有样本）/);
  const guard = of(good, { samples: 0 });
  assert.equal(guard.state, 'inconclusive');
  assert.match(guard.said, /护栏 .*—（线 5，没有样本）/);
});
