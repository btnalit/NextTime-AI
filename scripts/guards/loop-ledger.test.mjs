// Unit tests for scripts/guards/loop-ledger.mjs. They use fixtures only: the guard itself runs
// against the real docs in the `guards` job, which also runs on docs-only changes (this file's
// job does not).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  budgetRaises,
  closedLegacyRows,
  compareVersions,
  foundIn,
  hostConfigNames,
  hostStepTag,
  isReleaseBlocker,
  isUntriaged,
  lintBudgets,
  lintConfig,
  lintConfigDeps,
  lintFreeze,
  lintHostVersion,
  lintLegacy,
  lintParkedDates,
  lintReleaseSections,
  parkedSince,
  parseLegacyTable,
  recordBatches,
  releaseSections,
  rowState,
  rowTier,
  splitRow,
} from './loop-ledger.mjs';

const LEGACY = { tierRequiredFromId: 821, foundRequiredFromId: 1189, inStageWipCap: 20, weeklyNewP3Soft: 10, parkedExpiryDays: 30, grandfathered: {} };

const table = (...rows) =>
  ['## 3. 当前波次', '| 1 | not in the table | P3 | x | 开放 |', '## 4. 遗留清单', '', '| # | 项 | 级别 | 归属 | 状态 |', '|---|---|---|---|---|', ...rows, '', '## 5. 更新规则', '| 9 | after the table | P3 | x | 开放 |'].join('\n');

const row = (id, status, level = 'P3', item = 'item') => `| ${id} | ${item} | ${level} | lane | ${status} |`;

test('splitRow: an escaped pipe stays in its cell, an unescaped one splits it', () => {
  assert.deepEqual(splitRow('| 1 | a \\| b | P3 | x | 开放 |'), ['1', 'a \\| b', 'P3', 'x', '开放']);
  assert.equal(splitRow('| 1 | `a | b` | P3 | x | 开放 |').length, 6);
});

test('parseLegacyTable reads only the rows of the legacy section', () => {
  const rows = parseLegacyTable(table(row(10, '开放'), row(48, '部分关闭（#1）')));
  assert.deepEqual(
    rows.map((r) => [r.id, r.level, r.status]),
    [
      [10, 'P3', '开放'],
      [48, 'P3', '部分关闭（#1）'],
    ],
  );
  assert.throws(() => parseLegacyTable('## 3. 当前波次\n'), /遗留清单/);
});

test('rowState: known prefixes, bold markers ignored, a different word is not a state', () => {
  assert.equal(rowState('开放（挂起：等 pi）'), 'open');
  assert.equal(rowState('**已接受**（维护者）'), 'accepted');
  assert.equal(rowState('已关闭（#5）'), 'closed');
  assert.equal(rowState('关闭（#5）'), 'closed');
  assert.equal(rowState('部分关闭（#5）'), 'partial');
  assert.equal(rowState('待主机 验收'), 'awaiting_host');
  assert.equal(rowState('开放·推迟（先不做）'), undefined);
  assert.equal(rowState('代码已合入（#479）'), undefined);
});

test('rowTier: the two tiers, and a parked row needs its reason', () => {
  assert.equal(rowTier('开放（阶段内处理：排在 926 之后）'), 'in_stage');
  assert.equal(rowTier('开放（阶段内处理）'), 'in_stage');
  assert.equal(rowTier('开放（挂起：只多遮）'), 'parked');
  assert.equal(rowTier('开放（挂起：）'), undefined);
  assert.equal(rowTier('开放（#493 审查记录）'), undefined);
  // The day it went into the parked tier may stand between 挂起 and the reason.
  assert.equal(rowTier('开放（挂起 2026-12-13：只多遮）'), 'parked');
  assert.equal(rowTier('**开放（挂起 2026-12-13：只多遮）**'), 'parked');
  assert.equal(rowTier('开放（挂起 2026-12-13：）'), undefined); // still needs its reason
  assert.equal(rowTier('开放（挂起 2026-02-30：只多遮）'), undefined); // no such day
  assert.equal(rowTier('开放（挂起 12-13：只多遮）'), undefined); // the year is part of the date
});

test('parkedSince / isUntriaged: the date of a parked row; 待分档 is parked for the guard but no decision', () => {
  assert.equal(parkedSince('开放（挂起 2026-12-13：只多遮）'), '2026-12-13');
  assert.equal(parkedSince('开放（挂起：只多遮）'), undefined);
  assert.equal(parkedSince('开放（阶段内处理 2026-12-13）'), undefined);
  assert.equal(parkedSince('关闭（不做：挂起到期，复现再开）'), undefined);
  assert.equal(isUntriaged('开放（挂起：待分档）'), true);
  assert.equal(isUntriaged('开放（挂起 2026-12-13：待分档）'), true);
  assert.equal(isUntriaged('开放（挂起 2026-12-13：只多遮）'), false);
  assert.equal(isUntriaged('开放（阶段内处理）'), false);
});

test('lintParkedDates: a row that becomes parked, or was parked with a date, says since when', () => {
  const base = parseLegacyTable(
    table(
      row(821, '开放（挂起：旧写法，没有日期）'),
      row(822, '开放（阶段内处理）'),
      row(823, '开放（挂起：待分档）'),
      row(824, '开放（挂起 2026-12-01：有日期）'),
      row(825, '开放（挂起 2026-12-01：有日期）'),
      row(826, '开放'),
    ),
  );
  const head = parseLegacyTable(
    table(
      row(821, '开放（挂起：旧写法，没有日期）'), // undated before the rule: loop-health's to report
      row(822, '开放（挂起：从阶段内处理改来）'), // becomes parked
      row(823, '开放（挂起：定了档）'), // triaged from 待分档
      row(824, '开放（挂起：日期丢了）'), // a date only goes in, never out
      row(825, '开放（挂起 2026-12-13：复现后重新挂起）'), // a new date is fine
      row(826, '开放（挂起 2026-12-13：旧档分档）'),
      row(827, '开放（挂起：新登记）'), // new row
      row(828, '开放（挂起：待分档）'), // no decision yet, no date to show
      row(829, '开放（挂起 2026-12-13：新登记）'),
    ),
  );
  const problems = lintParkedDates(base, head);
  assert.deepEqual(
    problems.map((p) => Number(/^legacy (\d+)/.exec(p)[1])),
    [822, 823, 824, 827],
  );
  assert.match(problems[0], /becomes parked in this change.*挂起 YYYY-MM-DD/);
  assert.match(problems[2], /legacy 824 .*keeps the day/);
  assert.deepEqual(lintParkedDates(head, head.filter((r) => r.id !== 824 && r.id !== 827)), []);
});

test('lintLegacy: a clean table passes; an empty one does not', () => {
  const rows = parseLegacyTable(
    table(row(10, '开放', '功能缺口'), row(820, '开放（#1 记录）'), row(821, '开放（挂起：只是排版）'), row(822, '开放', 'P2')),
  );
  assert.deepEqual(lintLegacy(rows, LEGACY), []);
  assert.match(lintLegacy([], LEGACY)[0], /no rows/);
});

test('lintLegacy: each rule reports the row that breaks it', () => {
  const broken = parseLegacyTable(
    table(
      row(5, '开放', 'P3', '`a | b`'), // cells
      row(6, '开放', 'P9'), // level
      row(7, '代码已合入（#1）'), // state
      row(900, '开放（#1 记录）'), // tier
      row(900, '开放（挂起：重复的号）'), // order
    ),
  );
  const problems = lintLegacy(broken, LEGACY);
  assert.equal(problems.length, 5);
  assert.match(problems[0], /legacy 5 .*6 cells/);
  assert.match(problems[1], /legacy 6 .*level "P9"/);
  assert.match(problems[2], /legacy 7 .*status must start/);
  assert.match(problems[3], /legacy 900 .*tier/);
  assert.match(problems[4], /legacy 900 .*ascend/);
});

test('lintLegacy: the tier rule is for open P3 rows from tierRequiredFromId on', () => {
  const rows = parseLegacyTable(
    table(row(820, '开放'), row(821, '开放', 'P2'), row(822, '部分关闭（#1）'), row(823, '已接受（#1）')),
  );
  assert.deepEqual(lintLegacy(rows, LEGACY), []);
});

test('foundIn: the last thing in the item cell says the layer and the day; anything else says nothing', () => {
  const of = (item) => foundIn(parseLegacyTable(table(row(1189, '开放', 'P2', item)))[0]);
  assert.deepEqual(of('保存后不刷新（发现于 主机 2026-12-23）'), { layer: '主机', day: '2026-12-23' });
  assert.deepEqual(of('x（发现于 真实模型 2026-12-23）'), { layer: '真实模型', day: '2026-12-23' });
  for (const item of ['x', 'x（发现于 主机）', 'x（发现于 上机 2026-12-23）', 'x（发现于 主机 2026-02-30）', 'x（发现于 主机 2026-12-23）之后又改', 'x（发现于 staging 2026-12-24，真实模型）', 'x（发现于 constructor 2026-12-23）']) {
    assert.equal(of(item), undefined, item);
  }
});

test('lintLegacy: rows from foundRequiredFromId on say where they were found, and older ones say it right or not at all', () => {
  const problems = (id, item, status = '开放') => lintLegacy(parseLegacyTable(table(row(id, status, 'P2', item))), LEGACY, '2026-12-24');
  assert.deepEqual(problems(1188, 'x'), []);
  assert.match(problems(1189, 'x')[0], /^legacy 1189 .*（发现于 <评审 \/ CI \/ staging \/ 真实模型 \/ 主机 \/ 巡检 \/ 使用> YYYY-MM-DD）/);
  assert.equal(problems(1189, 'x', '已关闭（#1）').length, 1); // closed before the next record, and still said
  assert.deepEqual(problems(1189, 'x（发现于 评审 2026-12-24）'), []);
  // A row filled in afterwards: a layer nobody counts is not a silent zero.
  assert.deepEqual(problems(1180, 'x（发现于 主机 2026-12-23）'), []);
  assert.match(problems(1180, 'x（发现于 上机 2026-12-23）')[0], /^legacy 1180 .*the item cell ends with/);
  // A day still to come (a wrong year) would leave the row out of the count until then.
  assert.match(problems(1189, 'x（发现于 评审 2026-12-25）')[0], /^legacy 1189 .*found on 2026-12-25, which is still to come/);
  assert.match(problems(1180, 'x（发现于 主机 2027-12-23）')[0], /^legacy 1180 .*still to come/);
});

test('closedLegacyRows: every row of the history, under whatever heading', () => {
  const history = ['# 历史', '## 0.74.0 发版后移出', '| # | 项 | 级别 | 归属 | 状态 |', row(7, '已关闭（#1）'), '正文', '## 更早', row(3, '关闭（不做：x）', 'P2')].join('\n');
  assert.deepEqual(closedLegacyRows(history).map((r) => [r.id, r.level, r.line]), [[7, 'P3', 4], [3, 'P2', 7]]);
});

test('lintLegacy: a grandfathered row is skipped only for its rule, and the list shrinks', () => {
  const rows = parseLegacyTable(table(row(7, '代码已合入（#1）'), row(8, '开放')));
  const legacy = (grandfathered) => ({ ...LEGACY, grandfathered });
  assert.deepEqual(lintLegacy(rows, legacy({ 7: 'state' })), []);
  assert.match(lintLegacy(rows, legacy({ 7: 'cells' }))[0], /legacy 7 .*status must start/);
  // 8 is clean and 9 is not in the table: both entries have to go.
  const stale = lintLegacy(rows, legacy({ 7: 'state', 8: 'state', 9: 'cells' }));
  assert.equal(stale.length, 2);
  assert.match(stale[0], /grandfathered\["8"\].*remove the entry/);
  assert.match(stale[1], /grandfathered\["9"\].*remove the entry/);
});

test('isReleaseBlocker: the mark counts only on a row that is still open', () => {
  const [open, closed, plain] = parseLegacyTable(
    table(row(1, '开放（发版前必须关闭）'), row(2, '已关闭（#3；曾标发版前必须关闭）'), row(3, '开放')),
  );
  assert.equal(isReleaseBlocker(open), true);
  assert.equal(isReleaseBlocker(closed), false);
  assert.equal(isReleaseBlocker(plain), false);
});

test('lintBudgets: over the ceiling and missing files fail; at the ceiling passes', () => {
  const budgets = { 'a.md': { ceiling: 100, target: 50 }, 'b.md': { ceiling: 100, target: 50 }, 'c.md': { ceiling: 1, target: 1 } };
  const sizes = { 'a.md': 100, 'b.md': 101 };
  const problems = lintBudgets(budgets, (f) => sizes[f]);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /b\.md: 101 bytes is over its ceiling of 100/);
  assert.match(problems[1], /c\.md: budgeted file is missing/);
});

test('budgetRaises: a higher ceiling or a dropped budget is a raise; lower and new are not', () => {
  const base = { 'a.md': { ceiling: 100 }, 'b.md': { ceiling: 100 }, 'c.md': { ceiling: 100 } };
  const head = { 'a.md': { ceiling: 90 }, 'b.md': { ceiling: 101 }, 'new.md': { ceiling: 999 } };
  assert.deepEqual(budgetRaises(base, head), [
    { file: 'b.md', base: 100, head: 101 },
    { file: 'c.md', base: 100, head: undefined },
  ]);
  assert.deepEqual(budgetRaises(undefined, head), []);
});

test('compareVersions orders by number, with or without the v', () => {
  assert.equal(compareVersions('v0.9.0', 'v0.10.0'), -1);
  assert.equal(compareVersions('v0.70.1', '0.70.1'), 0);
  assert.equal(compareVersions('v1.0.0', 'v0.70.1'), 1);
});

const CONFIG = {
  schema: 1,
  host: { version: 'v0.63.0', appliedOn: '2026-11-06' },
  cadence: { hostLagRemindReleases: 3, hostLagRemindDays: 14, recordBatchesPerDayMax: 2, actStreakDays: 3, actStreakExempt: ['host-lag'], stalePrDays: 3, reviewNoteWindowDays: 30 },
  docBudgets: { 'a.md': { ceiling: 100, target: 50 } },
  goals: { speedDays: 7, qualityDays: 14 },
  release: { hostStepTagFromSection: 222, hostConfigDepFromSection: 241, rollbackFloors: [] },
  legacy: LEGACY,
};

test('lintConfig: a well-formed state file passes, each malformed part is named', () => {
  assert.deepEqual(lintConfig(CONFIG), []);
  const bad = structuredClone(CONFIG);
  bad.host.version = '0.63';
  bad.host.appliedOn = '11-06';
  bad.cadence.recordBatchesPerDayMax = 0;
  delete bad.cadence.reviewNoteWindowDays;
  bad.docBudgets['a.md'].target = 200;
  bad.legacy.grandfathered = { 5: 'whatever' };
  bad.release = { rollbackFloors: [] };
  const problems = lintConfig(bad);
  assert.equal(problems.length, 8);
  for (const key of ['host.version', 'host.appliedOn', 'recordBatchesPerDayMax', 'reviewNoteWindowDays', 'docBudgets.a.md', 'grandfathered.5', 'hostStepTagFromSection', 'hostConfigDepFromSection']) {
    assert.ok(problems.some((p) => p.includes(key)), key);
  }
  assert.ok(lintConfig({}).length > 0);
  assert.deepEqual(lintConfig({ ...CONFIG, release: { ...CONFIG.release, hostConfigNames: ['LLM_DAILY_TOKEN_BUDGET'] } }), []);
  assert.match(lintConfig({ ...CONFIG, release: { ...CONFIG.release, hostConfigNames: ['port'] } })[0], /hostConfigNames/);
  const floors = (rollbackFloors) => lintConfig({ ...CONFIG, release: { ...CONFIG.release, rollbackFloors } });
  assert.deepEqual(floors([{ version: 'v0.75.0', what: 'steps' }]), []);
  for (const bad of [undefined, [{ version: '0.75.0', what: 'x' }], [{ version: 'v0.75.0', what: ' ' }], [{ version: 'v0.75.0', what: 'x' }, { version: 'v0.75.0', what: 'y' }]]) {
    assert.match(floors(bad)[0], /rollbackFloors/);
  }
  assert.match(lintConfig({ ...CONFIG, goals: { speedDays: 0, qualityDays: 14 } })[0], /goals\.speedDays/);
  assert.match(lintConfig({ ...CONFIG, goals: { speedDays: 7 } })[0], /goals\.qualityDays/);
  assert.equal(lintConfig({ ...CONFIG, goals: undefined }).length, 2);
  assert.deepEqual(lintConfig({ ...CONFIG, standingWork: ['weekly-maintenance'] }), []);
  assert.match(lintConfig({ ...CONFIG, standingWork: ['Weekly'] })[0], /standingWork/);
  assert.match(lintConfig({ ...CONFIG, legacy: { ...LEGACY, foundRequiredFromId: undefined } })[0], /foundRequiredFromId/);
  for (const parkedExpiryDays of [undefined, 0, 7.5]) {
    assert.match(lintConfig({ ...CONFIG, legacy: { ...LEGACY, parkedExpiryDays } })[0], /parkedExpiryDays/);
  }
  // The stall alarm's line (dev-loop §7) is optional; given, a positive whole number of hours.
  assert.deepEqual(lintConfig({ ...CONFIG, cadence: { ...CONFIG.cadence, stallAlarmIdleHours: 24 } }), []);
  assert.match(lintConfig({ ...CONFIG, cadence: { ...CONFIG.cadence, stallAlarmIdleHours: 0 } })[0], /stallAlarmIdleHours/);
  assert.match(lintConfig({ ...CONFIG, cadence: { ...CONFIG.cadence, mergeAuditDays: 0 } })[0], /mergeAuditDays/);
  // The patrol's lines (dev-loop §7): the hours and what GitHub is compared against.
  assert.match(lintConfig({ ...CONFIG, cadence: { ...CONFIG.cadence, actStreakDays: 0 } })[0], /actStreakDays/);
  assert.deepEqual(lintConfig({ ...CONFIG, cadence: { ...CONFIG.cadence, actStreakExempt: [] } }), []);
  // An empty prefix would exempt every finding.
  for (const actStreakExempt of [undefined, 'host-lag', ['']]) {
    assert.match(lintConfig({ ...CONFIG, cadence: { ...CONFIG.cadence, actStreakExempt } })[0], /actStreakExempt/);
  }
  const repository = { visibility: 'public', requiredChecks: ['guards'] };
  assert.deepEqual(lintConfig({ ...CONFIG, repository, cadence: { ...CONFIG.cadence, unattendedHours: 24 } }), []);
  assert.match(lintConfig({ ...CONFIG, cadence: { ...CONFIG.cadence, unattendedHours: 0 } })[0], /unattendedHours/);
  assert.deepEqual(lintConfig({ ...CONFIG, cadence: { ...CONFIG.cadence, awaitsRealDays: 14 } }), []);
  assert.match(lintConfig({ ...CONFIG, cadence: { ...CONFIG.cadence, awaitsRealDays: 0 } })[0], /awaitsRealDays/);
  assert.match(lintConfig({ ...CONFIG, repository: { ...repository, visibility: 'Public' } })[0], /repository\.visibility/);
  for (const requiredChecks of [undefined, [], ['guards', '']]) {
    assert.match(lintConfig({ ...CONFIG, repository: { ...repository, requiredChecks } })[0], /repository\.requiredChecks/);
  }
});

test('lintConfig: the usage lines are numbers, the one not drawn yet is null, and every role has a model', () => {
  const usage = {
    contextLine: 150_000,
    overLineHours: 20,
    loopSharePercentMax: 5,
    itemOverMedianPercent: null,
    residentRoles: ['merge'],
    allocation: { merge: { 'claude-opus-5-6': ['medium'] }, patrol: { 'claude-sonnet-5-6': [] } },
  };
  const of = (over) => lintConfig({ ...CONFIG, usage: { ...usage, ...over } });
  assert.deepEqual(of({}), []);
  assert.match(of({ contextLine: 0 })[0], /^docs\/state\/loop\.json: "usage\.contextLine"/);
  assert.match(of({ itemOverMedianPercent: 20 })[0], /must be null/);
  assert.match(of({ residentRoles: [] })[0], /residentRoles/);
  assert.match(of({ allocation: { merge: {} } })[0], /allocation\.merge/);
  assert.match(of({ allocation: {} })[0], /at least one role/);
});

const FREEZE = {
  version: '0.71.0',
  since: '2026-12-13',
  tasks: [
    { id: 'W3-3b', what: 'no-progress judgment', mergedIn: null },
    { id: 'W3-3c', what: 'chain-end notice', mergedIn: 1795 },
  ],
  legacy: [],
};

test('lintConfig: a release freeze names a version, a date, tasks with unique ids and a legacy list', () => {
  const withFreeze = (freeze) => lintConfig({ ...CONFIG, release: { ...CONFIG.release, freeze } });
  assert.deepEqual(withFreeze(FREEZE), []);
  assert.deepEqual(withFreeze({ ...FREEZE, legacy: [967] }), []);
  assert.match(withFreeze({ ...FREEZE, version: 'v0.71.0' })[0], /release\.freeze\.version/);
  assert.match(withFreeze({ ...FREEZE, since: '12-13' })[0], /release\.freeze\.since/);
  assert.match(withFreeze({ ...FREEZE, tasks: [] })[0], /release\.freeze\.tasks/);
  assert.match(withFreeze({ ...FREEZE, tasks: [FREEZE.tasks[0], FREEZE.tasks[0]] })[0], /unique ids/);
  assert.match(withFreeze({ ...FREEZE, tasks: [{ ...FREEZE.tasks[0], mergedIn: '#1795' }] })[0], /mergedIn/);
  assert.match(withFreeze({ ...FREEZE, tasks: [{ id: 'W3-3b', mergedIn: null }] })[0], /release\.freeze\.tasks/);
  assert.match(withFreeze({ ...FREEZE, legacy: undefined })[0], /release\.freeze\.legacy/);
  assert.match(withFreeze({ ...FREEZE, legacy: [967, 967] })[0], /release\.freeze\.legacy/);
});

test('lintFreeze: while frozen only a P1 or a listed row may carry the release-blocker mark', () => {
  const rows = parseLegacyTable(
    table(
      row(900, '开放（发版前必须关闭）', 'P1'),
      row(901, '开放（阶段内处理；发版前必须关闭）', 'P2'),
      row(902, '开放（挂起：x）'),
      row(903, '已关闭（#1；原标发版前必须关闭）', 'P2'),
    ),
  );
  assert.deepEqual(lintFreeze(rows, undefined), []); // no freeze, no rule
  const problems = lintFreeze(rows, FREEZE);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^legacy 901 .*0\.71\.0 prerequisites/);
  assert.deepEqual(lintFreeze(rows, { ...FREEZE, legacy: [901] }), []);
  assert.match(lintFreeze(rows, { ...FREEZE, legacy: [901, 4242] })[0], /lists 4242, which is not a row/);
});

test('lintHostVersion: a tag no newer than the checkout; no tags is a failure only when required', () => {
  const tags = ['v0.63.0', 'v0.70.1'];
  assert.deepEqual(lintHostVersion('v0.63.0', '0.70.1', tags, true), []);
  assert.match(lintHostVersion('v0.64.0', '0.70.1', tags, true)[0], /not a release tag/);
  assert.match(lintHostVersion('v0.71.0', '0.70.1', [...tags, 'v0.71.0'], true)[0], /newer than this checkout/);
  assert.deepEqual(lintHostVersion('v0.63.0', '0.70.1', [], false), []);
  // A checkout with only some of the tags is not held to it unless tags are required.
  assert.deepEqual(lintHostVersion('v0.63.0', '0.70.1', ['v0.70.1'], false), []);
  assert.match(lintHostVersion('v0.72.0', '0.70.1', [], false)[0], /newer than this checkout/);
  assert.match(lintHostVersion('v0.63.0', '0.70.1', [], true)[0], /no release tags/);
});

const RELEASE = [
  '## 3. 主机怎么跟随一个 release tag',
  'intro',
  '### 3.1 old section',
  'no tag here',
  '```',
  '# a shell comment, not a heading',
  '```',
  'still 3.1',
  '### 3.222 new section',
  '',
  '> 主机步骤：窗口前、应用后；维护者本人：是',
  'body',
  '### 3.223 another',
  'body without the line',
  '## 4. Hotfix',
  'not part of 3.223',
].join('\n');

test('releaseSections: bodies run to the next heading; a comment in a code block is not one', () => {
  const s = releaseSections(RELEASE);
  assert.deepEqual(s.map((x) => [x.n, x.title]), [
    [1, 'old section'],
    [222, 'new section'],
    [223, 'another'],
  ]);
  assert.match(s[0].body, /still 3\.1/);
  assert.doesNotMatch(s[2].body, /not part of/);
});

test('hostStepTag: the first line of the body, well-formed or nothing', () => {
  assert.deepEqual(hostStepTag('\n> 主机步骤：无；维护者本人：否\ntext'), { host: ['无'], maintainer: false, configDeps: [] });
  assert.deepEqual(hostStepTag('> 主机步骤：窗口前、应用后；维护者本人：是'), { host: ['窗口前', '应用后'], maintainer: true, configDeps: [] });
  assert.deepEqual(hostStepTag('> 主机步骤：窗口前；维护者本人：否；主机配置依赖：GATE_SSH_POLICY_FILE、FOO_BAR'), {
    host: ['窗口前'],
    maintainer: false,
    configDeps: ['GATE_SSH_POLICY_FILE', 'FOO_BAR'],
  });
  assert.deepEqual(hostStepTag('> 主机步骤：无；维护者本人：否；主机配置依赖：FOO_BAR').configDeps, ['FOO_BAR']);
  assert.equal(hostStepTag('> 主机步骤：无；维护者本人：否；主机配置依赖：'), undefined); // empty
  assert.equal(hostStepTag('> 主机步骤：无；维护者本人：否；主机配置依赖：policy_file'), undefined); // not a variable name
  assert.equal(hostStepTag('> 主机步骤：无；维护者本人：否；主机配置依赖：FOO_BAR、FOO_BAR'), undefined); // twice
  assert.equal(hostStepTag('> 主机步骤：无；维护者本人：否；别的：FOO_BAR'), undefined);
  assert.equal(hostStepTag('text first\n> 主机步骤：无；维护者本人：否'), undefined); // not the first line
  assert.equal(hostStepTag('> 主机步骤：随便；维护者本人：否'), undefined);
  assert.equal(hostStepTag('> 主机步骤：无、窗口内；维护者本人：否'), undefined); // 无 stands alone
  assert.equal(hostStepTag('> 主机步骤：无；维护者本人：是'), undefined); // nothing to be there for
  assert.equal(hostStepTag('> 主机步骤：窗口内'), undefined);
});

test('lintReleaseSections: only sections from the given number on need the line', () => {
  assert.deepEqual(lintReleaseSections(RELEASE, 224), []);
  const problems = lintReleaseSections(RELEASE, 222);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /§3\.223: the section opens with its host-step line/);
  assert.equal(lintReleaseSections(RELEASE, 1).length, 2);
  // A line that only fails on its 主机配置依赖 part is told so.
  const badDeps = ['## 3. x', '### 3.222 t', '> 主机步骤：无；维护者本人：否；主机配置依赖：policy', '## 4. y'].join('\n');
  assert.match(lintReleaseSections(badDeps, 222)[0], /主机配置依赖 lists upper-case variable names with an underscore/);
});

test('hostConfigNames: what .env.example and docker-compose.yml set or interpolate', () => {
  const env = ['# comment', 'PUBLIC_URL=http://localhost', '# OPTIONAL_TOKEN_FILE=', 'lower_case=1', 'PORT=1'].join('\n');
  const compose = [
    'services:',
    '  gate:',
    '    environment:',
    '      GATE_SSH_POLICY_FILE: "[]"',
    '      - LIST_FORM_VAR=1',
    '    image: x:${IMAGE_TAG:-latest}',
  ].join('\n');
  const init = ['KERNEL_ENV="$SECRETS_DIR/kernel.env"', '\t\techo "ADMIN_AGENT_ENABLED=1"', "echo 'DATABASE_URL=postgres://…'"].join('\n');
  const names = hostConfigNames(env, compose, init, ['LLM_DAILY_TOKEN_BUDGET']);
  for (const n of ['PUBLIC_URL', 'OPTIONAL_TOKEN_FILE', 'GATE_SSH_POLICY_FILE', 'LIST_FORM_VAR', 'IMAGE_TAG', 'ADMIN_AGENT_ENABLED', 'DATABASE_URL', 'LLM_DAILY_TOKEN_BUDGET']) {
    assert.ok(names.has(n), n);
  }
  // A shell variable of the init script is not a key it writes into the host's env files.
  assert.ok(!names.has('KERNEL_ENV'));
  // A single word is not taken for a variable: `PORT` would match too much prose.
  assert.ok(!names.has('PORT'));
  assert.ok(!names.has('lower_case'));
});

const CONFIG_RELEASE = (line, ...body) => ['## 3. 主机', '### 3.241 t', '', line, ...body, '## 4. Hotfix'].join('\n');

test('lintConfigDeps: 主机步骤：无 that names host config or 别的安装 needs the tag; tags name real variables', () => {
  const known = new Set(['GATE_SSH_POLICY_FILE', 'PUBLIC_URL']);
  const none = '> 主机步骤：无；维护者本人：否';
  assert.deepEqual(lintConfigDeps(CONFIG_RELEASE(none, '只改控制台文案'), 241, known), []);
  // `FOO_BAR` is not host configuration, and prose without backticks is not a mention.
  assert.deepEqual(lintConfigDeps(CONFIG_RELEASE(none, '内部常量 `FOO_BAR`，见 GATE_SSH_POLICY_FILE 的说明'), 241, known), []);
  const named = lintConfigDeps(CONFIG_RELEASE(none, '自己写了 `GATE_SSH_POLICY_FILE` 的门要核对'), 241, known);
  assert.equal(named.length, 1);
  assert.match(named[0], /§3\.241: says 主机步骤：无 but names host configuration GATE_SSH_POLICY_FILE/);
  assert.match(lintConfigDeps(CONFIG_RELEASE(none, '别的安装先轮换'), 241, known)[0], /talks about 别的安装/);
  // Below the starting section the tag is not required, but the names in a tag are still checked.
  assert.deepEqual(lintConfigDeps(CONFIG_RELEASE(none, '别的安装先轮换'), 242, known), []);
  assert.equal(lintConfigDeps(CONFIG_RELEASE(`${none}；主机配置依赖：NOT_HOST_CONFIG`), 242, known).length, 1);
  // The tag answers it; a host step other than 无 is already a step the brief lists.
  assert.deepEqual(lintConfigDeps(CONFIG_RELEASE(`${none}；主机配置依赖：GATE_SSH_POLICY_FILE`, '别的安装 `GATE_SSH_POLICY_FILE`'), 241, known), []);
  assert.deepEqual(lintConfigDeps(CONFIG_RELEASE('> 主机步骤：窗口前；维护者本人：否', '别的安装 `PUBLIC_URL`'), 241, known), []);
  const typo = lintConfigDeps(CONFIG_RELEASE('> 主机步骤：窗口前；维护者本人：否；主机配置依赖：GATE_SSH_POLICY_FIEL'), 241, known);
  assert.equal(typo.length, 1);
  assert.match(typo[0], /names GATE_SSH_POLICY_FIEL, which is not a host configuration variable/);
  // A malformed or missing host-step line is lintReleaseSections' problem, not this one's.
  assert.deepEqual(lintConfigDeps(CONFIG_RELEASE('别的安装'), 241, known), []);
});

test('recordBatches: docs(status) commits of today and yesterday, by their UTC day', () => {
  const list = [
    { at: '2026-11-27T01:00:00+08:00', subject: 'docs(status): still the 26th in UTC' },
    { at: '2026-11-27T00:30:00Z', subject: 'docs(status): a' },
    { at: '2026-11-27T05:00:00Z', subject: 'docs(plan): not a record batch' },
    { at: '2026-11-25T23:00:00Z', subject: 'docs(status): before yesterday' },
  ];
  assert.deepEqual(recordBatches(list, Date.parse('2026-11-27T06:00:00Z')), [
    { day: '2026-11-27', count: 1 },
    { day: '2026-11-26', count: 1 },
  ]);
});
