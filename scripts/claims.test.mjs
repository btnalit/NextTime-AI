// Tests for scripts/claims.mjs: what a PR claims, and how a typed item id is read.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claimBoard, claimsOf, claimsPart, itemId, itemsIn, lane } from './claims.mjs';

test('a typed item id is normalised', () => {
  assert.equal(itemId('657'), '遗留 657');
  assert.equal(itemId('遗留 657'), '遗留 657');
  assert.equal(itemId('legacy 0994'), '遗留 994');
  assert.equal(itemId('C-021'), 'C-021');
  assert.equal(itemId('c-21'), 'C-021');
  assert.equal(itemId('GO5'), null);
});

test('legacy numbers in lists and C- requests are all found', () => {
  assert.deepEqual(itemsIn('遗留 740、743、744 关闭'), ['遗留 740', '遗留 743', '遗留 744']);
  assert.deepEqual(itemsIn('fix(kernel): blanks around = (legacy 994)'), ['遗留 994']);
  assert.deepEqual(itemsIn('legacies 596 and 610'), ['遗留 596', '遗留 610']);
  assert.deepEqual(itemsIn('refactor(web): split (C-001)'), ['C-001']);
  assert.deepEqual(itemsIn('no items here, R3 and S11'), []);
});

test('a PR claims its title and its 认领 line, not numbers in its prose', () => {
  const pr = {
    number: 7,
    title: 'test(web): walk the goal writes (legacy 657)',
    body: '## 这个 PR 做了什么\n\n顺带提到遗留 245 和 C-017，不是认领。\n\n认领：遗留 909、C-021\n',
  };
  assert.deepEqual(claimsOf(pr), ['遗留 657', '遗留 909', 'C-021']);
  assert.deepEqual(claimsOf({ number: 8, title: 'x', body: 'Claims: legacy 49' }), ['遗留 49']);
  assert.deepEqual(claimsOf({ number: 9, title: 'docs: map', body: null }), []);
});

test('the board lists every PR holding an item, lowest number first', () => {
  const board = claimBoard([
    { number: 12, title: 'b (legacy 657)', body: '' },
    { number: 3, title: 'a', body: '认领：遗留 657' },
  ]);
  assert.deepEqual(
    board.get('遗留 657').map((pr) => pr.number),
    [3, 12],
  );
});

test('lane: the owner is the main lane; a collaborator\'s PR is the console lane\'s, or taken over while it is paused', () => {
  assert.equal(lane({ author_association: 'OWNER' }), '主线车道');
  assert.equal(lane({ author_association: 'OWNER' }, true), '主线车道');
  assert.equal(lane({ author_association: 'COLLABORATOR' }), '控制台车道');
  assert.equal(lane({ author_association: 'COLLABORATOR' }, true), '控制台车道，暂停中由主线车道接手');
});

// Queue items of docs/state/stage.json, as queueItems gives them.
const QUEUE = [
  { id: 'RS3', lane: 'A' },
  { id: 'GO19b', lane: 'A' },
  { id: 'GO19b-1', lane: 'A' },
  { id: '遗留 530', lane: 'C', pr: 21 },
  { id: 'C-038', lane: 'C' },
  { id: 'console-7a', lane: 'B' },
  { id: 'console-align', lane: 'B', pr: 1891 },
  { id: 'pi-1.11.0', lane: 'C' },
];

test('a queue item of the stage is an item id, in any case; what is in no queue still is not', () => {
  assert.equal(itemId('RS3', QUEUE), 'RS3');
  assert.equal(itemId(' go19B-1 ', QUEUE), 'GO19b-1');
  assert.equal(itemId('console-7a', QUEUE), 'console-7a');
  assert.equal(itemId('530', QUEUE), '遗留 530');
  assert.equal(itemId('c-38', QUEUE), 'C-038');
  assert.equal(itemId('RS4', QUEUE), null);
  assert.equal(itemId('RS3'), null);
});

test('a PR claims the queue items its title or its 认领 line names, whole tokens only', () => {
  const claims = (title, body = null) => claimsOf({ number: 30, title, body }, QUEUE);
  assert.deepEqual(claims('feat(goal): refute an outcome afterwards (RS3)'), ['RS3']);
  assert.deepEqual(claims('feat: x', '认领：遗留 1175、console-7a，GO19b-1（第一片）'), ['遗留 1175', 'GO19b-1', 'console-7a']);
  assert.deepEqual(claims('feat(goal): first slice of GO19b-1'), ['GO19b-1']); // not GO19b
  assert.deepEqual(claims('GO19b: the whole of it'), ['GO19b']);
  assert.deepEqual(claims('chore: pi-1.11.0 and pi-1.11.0-rc1'), ['pi-1.11.0']);
  for (const other of ['RS30', 'XRS3', 'RS3-2', 'RS3.1', 'v1.RS3', 'rs3', 'pi-1x11.0', 'my-console-7a']) {
    assert.deepEqual(claims(`feat: ${other}`), [], other);
  }
  // Prose is no claim, and without the queue a task token is just a word.
  assert.deepEqual(claims('feat: x', '接着 RS3 做'), []);
  assert.deepEqual(claimsOf({ number: 30, title: 'feat: x (RS3)', body: null }), []);
});

test('a queue item bound by its `pr` is claimed by that PR, whatever the PR says', () => {
  assert.deepEqual(claimsOf({ number: 1891, title: 'fix(web): line up filter bars', body: null }, QUEUE), ['console-align']);
  assert.deepEqual(claimsOf({ number: 21, title: 'fix(kernel): x (legacy 530)', body: null }, QUEUE), ['遗留 530']);
  assert.deepEqual(claimsOf({ title: 'no number', body: null }, QUEUE), []); // an unbound item is not bound to it
  const board = claimBoard([{ number: 1891, title: 'fix(web): x', body: null }, { number: 1890, title: 'feat: y (console-align)', body: null }], QUEUE);
  assert.deepEqual(board.get('console-align').map((pr) => pr.number), [1890, 1891]);
});

test('a claim says when it is only a part of the item: a slice in the title, or 未完 on the line', () => {
  const RS2 = { id: 'RS2', plan: 'A6' };
  const part = (item, title, line = '') => claimsPart({ number: 30, title, body: `认领：${line}` }, item, [...QUEUE, RS2]);
  // #1904 and #1915 name their slice; #1893 did a part of 遗留 1175 and could have said so like this.
  assert.equal(part(RS2, 'feat(shared): read an acceptance check\'s intent in stored plans and Procedures (RS2-0)', 'RS2 的契约片（RS2-0，路线图条目，没有遗留号）'), true);
  assert.equal(part({ id: 'goal-deliverable', plan: 'A3' }, 'feat(goals): a plan names the text the goal hands its requester (A3-1)', 'goal-deliverable'), true);
  assert.equal(part({ id: '遗留 1175' }, 'feat(goal): read steps stored by a later version (GO19-0)', '遗留 1175（随 GO19 一并做，未完）'), true);
  // The last slice says that it is, and finishes the item.
  assert.equal(part(RS2, 'feat(goal): the baseline on the page (RS2-3)', 'RS2'), true);
  assert.equal(part(RS2, 'feat(goal): the baseline on the page (RS2-3)', 'RS2（最后一片）'), false);
  // The whole item, another item's number, and an item of its own that looks like a slice.
  assert.equal(part(RS2, 'feat(goal): the pre-work baseline (RS2)', 'RS2'), false);
  for (const title of ['feat: x (RS2-0-rc)', 'feat: x (RS21-0)', 'feat: x (RS2-next)', 'feat: x (XRS2-0)']) assert.equal(part(RS2, title), false, title);
  assert.equal(part({ id: 'GO19b' }, 'feat: x (GO19b-1)', 'GO19b'), false);
  // Neither word inside another one, and 未完 belongs to the item it follows.
  assert.equal(part(RS2, 'feat(goal): x (RS2-1)', 'RS2（不是最后一片）'), true);
  assert.equal(part(RS2, 'feat(goal): x', 'RS2 / RS3（未完）'), false);
  for (const said of ['RS2（未完成）', 'RS2（未完：剩控制台）', 'RS2（剩控制台，未完成）', 'RS2：未完']) assert.equal(part(RS2, 'feat(goal): x', said), true, said);
  const line = 'RS3、遗留 1170、1175（一处，未完）、console-7a 未完，pi-1.11.0（做完）';
  const said = (id) => part({ id }, 'feat: x', line);
  assert.deepEqual(['RS3', '遗留 1170', '遗留 1175', 'console-7a', 'pi-1.11.0', 'C-038'].map(said), [false, false, true, true, false, false]);
});
