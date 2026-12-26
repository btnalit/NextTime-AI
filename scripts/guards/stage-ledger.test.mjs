// Unit tests for scripts/guards/stage-ledger.mjs. They use fixtures only: the guard itself runs
// against the real docs/state/stage.json in the `guards` job, which also runs on docs-only changes
// (this file's job does not).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { itemId } from '../claims.mjs';
import { BRIEF_LIMIT, exitChanges, isItemId, leftBriefs, lintStage, needsCycle, queueItems } from './stage-ledger.mjs';

const STAGE = {
  schema: 1,
  stage: { id: 'convergence', name: '收敛', since: '2026-12-21', source: 'docs/roadmap.md §6', plan: 'docs/plan.md' },
  exits: [
    { id: '1', what: 'P2 清零', owner: '协调线程', measure: 'open-p2', verify: '遗留表里没有开放的 P2', state: 'open' },
    { id: '2', what: '10 个真实目标', owner: '维护者', manual: '维护者在主机上跑', verify: '样本有 10 个', state: 'open' },
    { id: '3', what: 'RS2、RS3 上主机', owner: 'A', tasks: ['RS2', 'RS3'], verify: '真实目标里各出现一次', state: 'open' },
    { id: '4', what: '恢复演练', owner: '合并线程', tasks: ['遗留 530'], verify: '演练是绿的', state: 'met', evidence: '#1700 的演练' },
  ],
  inputs: [
    { id: 'design-4', what: '设计稿', source: 'docs/gap.md', tasks: ['console-7a'] },
    { id: 'round-1', what: '第一轮的发现', source: 'docs/plan.md §2', declined: '理由写在各行' },
  ],
  lanes: {
    A: {
      name: '目标内核',
      queue: [
        { id: 'GO19-0', what: '读得懂后面版本的步骤', host: true, mergedIn: 1893 },
        { id: 'RS3', what: '事后反证', needs: ['GO19-0', 'console-7a'], host: true },
        { id: 'RS2', what: '开工前基线', needs: ['RS3'], needsTag: 'v0.75.0' },
      ],
    },
    B: { name: '控制台', queue: [{ id: 'console-7a', what: '配色令牌', pr: 1891 }, { id: 'C-038', what: '目标的引用' }] },
    T: { name: '临时', temporary: true, queue: [{ id: '遗留 530', what: '本体违规' }] },
  },
};

/** The problems of STAGE after `change` edited a copy of it. */
function broken(change) {
  const stage = structuredClone(STAGE);
  change(stage);
  return lintStage(stage);
}
/** Exactly one problem, and it says what `pattern` says. */
function only(problems, pattern) {
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], pattern);
}
const exit = (stage, id) => stage.exits.find((e) => e.id === id);

test('a well-formed stage passes', () => {
  assert.deepEqual(lintStage(STAGE), []);
  assert.deepEqual(broken((s) => delete s.inputs), []); // a stage may have taken nothing in
});

test('the miss of 2026-12-23: an exit criterion that no task, number or person brings about is red', () => {
  // RS2 and RS3 were a sentence in the exit criteria and nothing else.
  only(broken((s) => delete exit(s, '3').tasks), /exit 3: nothing brings it about/);
  only(broken((s) => (exit(s, '3').tasks = [])), /exit 3: nothing brings it about/);
  only(broken((s) => (exit(s, '2').manual = ' ')), /exit 2: nothing brings it about/);
});

test('the miss of 2026-12-23: an exit task that is in no lane\'s queue is red', () => {
  const problems = broken((s) => (s.lanes.A.queue = s.lanes.A.queue.filter((i) => i.id !== 'RS2')));
  only(problems, /exit 3: task "RS2" is in no lane's queue, so nobody is going to do it/);
  only(broken((s) => exit(s, '3').tasks.push('RS4')), /exit 3: task "RS4" is in no lane's queue/);
});

test('the stage itself: schema, id, name, source and a real start date', () => {
  only(broken((s) => (s.schema = 2)), /"schema" must be 1/);
  for (const key of ['id', 'name', 'source']) {
    only(broken((s) => (s.stage[key] = '')), new RegExp(`"stage\\.${key}" must not be empty`));
  }
  for (const since of [undefined, '12-21', '2026-02-30']) {
    only(broken((s) => (s.stage.since = since)), /"stage\.since" must be a YYYY-MM-DD date/);
  }
});

test('an item that waits for a real-model run says since when and for which run, merged or not', () => {
  const waits = (awaitsReal) => broken((s) => (s.lanes.A.queue[0].awaitsReal = awaitsReal)); // GO19-0 is merged
  assert.deepEqual(waits({ since: '2026-12-24', round: '发版前的回归' }), []);
  const bad = [true, '2026-12-24', {}, { since: '2026-12-24' }, { since: '2026-12-24', round: ' ' }, { since: '12-24', round: 'x' }, { round: 'x' }, { since: '2026-12-24', round: 'x', by: 'y' }];
  for (const awaitsReal of bad) only(waits(awaitsReal), /item "GO19-0": "awaitsReal" is \{ since, round \}/);
  // A day still to come would keep the patrol quiet about it.
  const stage = structuredClone(STAGE);
  stage.lanes.A.queue[0].awaitsReal = { since: '2026-12-24', round: '发版前的回归' };
  assert.deepEqual(lintStage(stage, { today: '2026-12-24' }), []);
  only(lintStage(stage, { today: '2026-12-23' }), /since 2026-12-24, which is after today \(2026-12-23\)/);
});

test('nothing passes on an empty sample', () => {
  only(broken((s) => (s.exits = [])), /at least one exit criterion/);
  const noWork = broken((s) => {
    for (const lane of Object.values(s.lanes)) lane.queue = [];
  });
  assert.ok(noWork.some((p) => /at least one lane needs a non-empty "queue"/.test(p)));
  // One lane may run out while others go on.
  assert.deepEqual(broken((s) => (s.lanes.E = { name: '空的', queue: [] })), []);
  for (const nothing of [undefined, null, [], {}, 'x']) assert.ok(lintStage(nothing).length > 0);
});

test('an exit has a unique id, its text, a known owner, a state, and evidence once it is met', () => {
  only(broken((s) => (exit(s, '2').id = '1')), /exit 1: the id is used twice/);
  only(broken((s) => delete exit(s, '2').id), /every exit needs an "id"/);
  for (const key of ['what', 'owner', 'verify']) {
    only(broken((s) => delete exit(s, '3')[key]), new RegExp(`exit 3: "${key}" must not be empty`));
  }
  only(broken((s) => (exit(s, '3').owner = 'D')), /exit 3: owner "D" is neither a lane of this file nor one of/);
  only(broken((s) => (exit(s, '3').state = 'done')), /exit 3: "state" must be open or met/);
  only(broken((s) => delete exit(s, '4').evidence), /exit 4: an exit that is met says its "evidence"/);
  only(broken((s) => (exit(s, '1').measure = 'open-p3')), /exit 1: "measure" must be one of open-p2 \/ in-stage/);
  assert.match(broken((s) => (exit(s, '3').tasks = 'RS2'))[0], /exit 3: "tasks" must be a list/);
});

test('an input is covered by queue items or says why nothing is done about it', () => {
  only(broken((s) => delete s.inputs[0].tasks), /input design-4: name the "tasks" that cover it, or say in "declined"/);
  only(broken((s) => (s.inputs[1].declined = '')), /input round-1: name the "tasks"/);
  only(broken((s) => s.inputs[0].tasks.push('console-99')), /input design-4: task "console-99" is in no lane's queue/);
  only(broken((s) => (s.inputs[1].id = 'design-4')), /input design-4: the id is used twice/);
  only(broken((s) => (s.inputs[1].id = '第一轮 发现')), /an input id is a token a verdict line can carry/);
  for (const key of ['what', 'source']) only(broken((s) => delete s.inputs[0][key]), new RegExp(`"${key}" must not be empty`));
  only(broken((s) => (s.inputs = {})), /"inputs" must be a list/);
});

test('queue items: one id over all lanes, a text, and fields of the right form', () => {
  only(broken((s) => s.lanes.B.queue.push({ id: 'RS3', what: '又一次' })), /lane B, item "RS3": the id is already in lane A/);
  only(broken((s) => delete s.lanes.B.queue[1].what), /item "C-038": "what" must not be empty/);
  only(broken((s) => (s.lanes.A.queue[2].needsTag = '0.75.0')), /item "RS2": "needsTag" must look like vX\.Y\.Z/);
  for (const key of ['pr', 'mergedIn']) {
    for (const value of [null, 0, '#1893', 1.5]) {
      only(broken((s) => (s.lanes.B.queue[1][key] = value)), new RegExp(`item "C-038": "${key}" must be a pull request number`));
    }
  }
  only(broken((s) => delete s.lanes.B.name), /lane B: "name" must not be empty/);
  only(broken((s) => (s.lanes.E = { name: '没有队列' })), /lane E: "queue" must be a list/);
  only(broken((s) => s.lanes.B.queue.push({ what: '没有号' })), /an id is 「遗留 <n>」/);
});

test('a handover page (`brief`) is a file of the repository that fits on a page', () => {
  const files = { 'docs/console/batch-8.md': '字'.repeat(BRIEF_LIMIT), 'docs/long.md': '字'.repeat(BRIEF_LIMIT + 1), 'docs/empty.md': '' };
  const withBrief = (value) => {
    const stage = structuredClone(STAGE);
    stage.lanes.B.queue[0].brief = value;
    return lintStage(stage, { fileText: (rel) => files[rel] });
  };
  assert.deepEqual(withBrief('docs/console/batch-8.md'), []); // characters, not bytes
  assert.deepEqual(withBrief('docs/empty.md'), []); // found, though its text is falsy
  only(withBrief('docs/long.md'), /item "console-7a": its brief docs\/long\.md has 6001 characters, more than the 6000/);
  only(withBrief('docs/gone.md'), /item "console-7a": its brief docs\/gone\.md is not a file of the repository/);
  // A note about where it is, or a path out of the checkout, is not a file of the repository.
  for (const value of ['共享文件夹 console-ux/batch8-brief.md', '/mnt/files/batch8-brief.md', '../brief.md', 'docs/../../brief.md', '', null, 8]) {
    only(withBrief(value), /item "console-7a": "brief" must be the path of a file in this repository/);
  }
  // Without a checkout to look in only the form is held.
  assert.deepEqual(broken((s) => (s.lanes.B.queue[0].brief = 'docs/gone.md')), []);
  // Merged: the page has nobody left to read it, whether the file is still there or not.
  only(broken((s) => Object.assign(s.lanes.B.queue[0], { brief: 'docs/console/batch-8.md', mergedIn: 1943 })), /item "console-7a": is merged, so delete its handover page and drop "brief"/);
  assert.deepEqual(broken((s) => (s.lanes.B.queue[0].mergedIn = 1943)), []);
});

test('the design an item names is a file of the repository, however long', () => {
  const withDesign = (value) => {
    const stage = structuredClone(STAGE);
    stage.lanes.B.queue[0].design = value;
    return lintStage(stage, { fileText: (rel) => (rel === 'docs/long.md' ? '字'.repeat(BRIEF_LIMIT + 1) : undefined) });
  };
  assert.deepEqual(withDesign('docs/long.md'), []);
  only(withDesign('docs/gone.md'), /item "console-7a": its design docs\/gone\.md is not a file of the repository/);
  for (const value of ['共享文件夹 console-ux/design.md', '../design.md', 'docs/long.md §18', '', null]) {
    only(withDesign(value), /item "console-7a": "design" must be the path of a file in this repository/);
  }
});

test('what an item waits for exists, and nothing waits for itself in a circle', () => {
  only(broken((s) => s.lanes.B.queue[1].needs = ['GO99']), /item "C-038": needs "GO99", which is in no lane's queue/);
  only(broken((s) => s.lanes.B.queue[1].needs = 'RS3'), /item "C-038": "needs" must be a list/);
  // Across lanes: RS3 waits for console-7a, which now waits for RS2, which waits for RS3.
  only(broken((s) => (s.lanes.B.queue[0].needs = ['RS2'])), /"needs" go in a circle.*RS3 -> console-7a -> RS2 -> RS3/);
  assert.deepEqual(needsCycle([{ id: 'a', needs: ['a'] }]), ['a', 'a']);
  assert.equal(needsCycle([{ id: 'a', needs: ['b', 'c'] }, { id: 'b', needs: ['c'] }, { id: 'c' }]), undefined);
});

test('isItemId: forms a claim can be recognised by; short tokens and other spellings are refused', () => {
  for (const id of ['遗留 530', '遗留 1', 'C-038', 'RS3', 'GO19a', 'GO19-0', 'GO19a-1', 'GO19-p', 'console-7a', 'pi-1.11.0', 'E4-1b', 'goal-deliverable']) {
    assert.equal(isItemId(id), true, id);
  }
  for (const id of ['A2', 'B1', 'E4', '530', '遗留530', '遗留 0530', '遗留 12345', 'legacy 530', 'C-38', 'c-038', 'rs3', 'RS', 'console', 'console 7a', '-7a', 'RS3 ', '', undefined, 3]) {
    assert.equal(isItemId(id), false, String(id));
  }
  // A legacy number or a C- request in the queue is written the way claims.mjs names it.
  for (const id of ['遗留 530', '遗留 1', 'C-038']) assert.equal(itemId(id), id);
});

test('queueItems: every lane\'s items in order, each with its lane; nothing from a file without lanes', () => {
  assert.deepEqual(
    queueItems(STAGE).map((i) => `${i.lane}:${i.id}`),
    ['A:GO19-0', 'A:RS3', 'A:RS2', 'B:console-7a', 'B:C-038', 'T:遗留 530'],
  );
  for (const nothing of [undefined, null, {}, { lanes: [] }, { lanes: { A: {} } }]) assert.deepEqual(queueItems(nothing), []);
});

test('leftBriefs: a page whose item let go of it is deleted with the field', () => {
  const PAGE = 'docs/briefs/console-7a.md';
  const named = structuredClone(STAGE);
  named.lanes.B.queue[0].brief = PAGE;
  const left = (base, head, files) => leftBriefs(base, head, (rel) => (files.includes(rel) ? '' : undefined));
  only(left(named, STAGE, [PAGE]), /^no item names docs\/briefs\/console-7a\.md any more, the handover page of "console-7a": delete the file$/);
  assert.deepEqual(left(named, STAGE, []), []); // both gone
  assert.deepEqual(left(named, named, [PAGE]), []);
  const handed = structuredClone(STAGE);
  handed.lanes.B.queue[1].brief = PAGE; // the next item goes on with it
  assert.deepEqual(left(named, handed, [PAGE]), []);
  // The author's pull request brings the page before the merge thread fills the field in.
  assert.deepEqual(left(STAGE, STAGE, [PAGE]), []);
});

test('exitChanges: no exit is added, dropped or reworded, in what it is or how it is verified; a new stage is a change too', () => {
  const changed = (change) => {
    const head = structuredClone(STAGE);
    change(head);
    return exitChanges(STAGE, head);
  };
  assert.deepEqual(changed(() => {}), []);
  assert.deepEqual(changed((s) => s.exits.pop()), ['exit 4 is dropped']);
  assert.deepEqual(changed((s) => s.exits.push({ id: '5', what: '多出来的' })), ['exit 5 is added']);
  assert.deepEqual(changed((s) => (exit(s, '3').what = 'RS3 上主机')), ['the "what" of exit 3 is reworded']);
  assert.deepEqual(changed((s) => (exit(s, '3').verify = '有一个目标就行')), ['the "verify" of exit 3 is reworded']);
  assert.deepEqual(changed((s) => (exit(s, '3').id = '6')), ['exit 3 is dropped', 'exit 6 is added']);
  // Renaming the stage does not get around the freeze: the move is what is reported.
  assert.deepEqual(
    changed((s) => {
      s.stage.id = 'next';
      s.exits.pop();
    }),
    [`the stage changes from "${STAGE.stage.id}" to "next"`],
  );
  // Progress is not a change of what the stage is measured by, nor is the order of the rows.
  assert.deepEqual(
    changed((s) => {
      Object.assign(exit(s, '3'), { state: 'met', evidence: '第二轮', owner: 'B', tasks: ['RS3'] });
      s.exits.reverse();
      s.lanes.B.queue.pop();
    }),
    [],
  );
});
