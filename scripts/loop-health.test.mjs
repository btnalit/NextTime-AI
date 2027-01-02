// Unit tests for scripts/loop-health.mjs's assessment. Fixtures only: the report reads the real
// repository when a patrol runs it, not here.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { lintJourneys } from './guards/journeys.mjs';
import { READINGS } from './guards/loop-changes.mjs';
import { parseLegacyTable } from './guards/loop-ledger.mjs';
import { lintStage } from './guards/stage-ledger.mjs';
import {
  actStreaks,
  writesActs,
  archivableNotes,
  assess,
  claimedDrafts,
  commitMix,
  gatedMerges,
  gateStates,
  hasCountedVerdict,
  hostWaitingPastUpgrade,
  jobMinutes,
  legacyCounts,
  legacyFlow,
  median,
  outsidePulls,
  parkedAges,
  processFiles,
  redWorkflows,
  registeredTopics,
  releasesAhead,
  render,
  renderTopics,
  repeatedTopics,
  reviewNoteTopics,
  reviewRounds,
  saveReadings,
  saveActs,
  softJobRun,
  softJobsFailed,
  stageProgress,
  stalledClaims,
  unclaimedPulls,
  waitingAges,
} from './loop-health.mjs';

const rows = (...lines) => parseLegacyTable(['## 4. 遗留清单', ...lines, '## 5. 更新规则'].join('\n'));
const row = (id, status, level = 'P3') => `| ${id} | item | ${level} | lane | ${status} |`;

const cfg = {
  schema: 1,
  host: { version: 'v0.63.0', appliedOn: '2026-11-06' },
  cadence: {
    hostLagRemindReleases: 3,
    hostLagRemindDays: 14,
    recordBatchesPerDayMax: 2,
    actStreakDays: 3,
    actStreakExempt: ['host-lag', 'branch-protection'],
    stalePrDays: 3,
    reviewNoteWindowDays: 30,
  },
  docBudgets: { 'docs/STATUS.md': { ceiling: 1000, target: 500 } },
  goals: { speedDays: 7, qualityDays: 14 },
  usage: { contextLine: 150_000, overLineHours: 20, loopSharePercentMax: 5, itemOverMedianPercent: null, residentRoles: ['seat:pi'], allocation: {} },
  legacy: { tierRequiredFromId: 821, foundRequiredFromId: 1189, inStageWipCap: 2, weeklyNewP3Soft: 2, parkedExpiryDays: 30, grandfathered: {} },
};
const NOW = Date.parse('2026-11-27T06:00:00Z');
const tag = (name, date = '2026-11-20') => ({ name, date });

/** Commits as `collect` reads them: a subject each, on the given UTC time. */
const commits = (subjects, at = '2026-11-24T08:00:00+00:00') => subjects.map((subject) => ({ at, subject }));

/** docs/state/stage.json as small as it gets: one exit, one lane with one item. */
const SMALL_STAGE = {
  schema: 1,
  stage: { id: 's', name: '小阶段', since: '2026-11-20', source: 'docs/x.md' },
  exits: [{ id: '1', what: '做完 RS1', owner: 'A', tasks: ['RS1'], verify: '看 RS1', state: 'open' }],
  lanes: { A: { name: '内核', queue: [{ id: 'RS1', what: '唯一的一项' }] } },
};

/** docs/state/journeys.json as small as it gets: one journey, whose only gap waits for no task. */
const SMALL_JOURNEYS = {
  schema: 1,
  mustPlace: [{ dir: 'e2e', suffix: '.spec.ts' }],
  journeys: [
    {
      id: 'chat',
      name: '对话',
      layers: {
        pr: { covered: [{ file: 'e2e/chat.spec.ts' }] },
        staging: { covered: [{ file: 'scripts/accept.sh' }] },
        real: { gaps: [{ what: '没跑过', accepted: '下一轮' }] },
        host: { manual: '维护者自己用' },
      },
    },
  ],
};

/** A row of docs/state/loop-changes.json that is due on NOW's day (2026-11-27), and the readings it names. */
const CHANGE = {
  id: 'LC-001',
  what: '席位少看一遍',
  pr: 50,
  tier: 'T2',
  approvedBy: '维护者 2026-11-13',
  expects: [{ reading: 'review-rounds', field: 'again-per-pull', baseline: 3, direction: 'down' }],
  guardrails: [
    { reading: 'goal-speed', field: 'minutes', limit: 90 },
    { reading: 'merged-without-review-gate', field: 'pulls', limit: 1 },
  ],
  baselineWindow: ['2026-11-06', '2026-11-13'],
  evaluateAfter: { date: '2026-11-27', minSamples: 1 },
  revert: 'revert #50',
  state: 'active',
};
const changesOf = (...changes) => ({ schema: 1, since: '2026-11-20', changes, withoutRow: [{ pr: 51, why: '只改措辞' }] });

/** A quiet week: host on the latest tag, documents under target, nothing new registered. */
function quiet(overrides = {}) {
  const legacy = rows(row(900, '开放（挂起 2026-11-20：只是排版）'));
  return {
    cfg,
    now: NOW,
    tags: [tag('v0.62.0'), tag('v0.63.0')],
    sizes: { 'docs/STATUS.md': 400 },
    legacy,
    legacyClosed: rows('| 1189 | x（发现于 主机 2026-10-01） | P2 | lane | 已关闭（#1） |'),
    legacyWeekAgo: legacy,
    commits: commits(['feat(kernel): a', 'fix(web): b', 'fix(kernel): c', 'docs(status): d']),
    stage: SMALL_STAGE,
    journeys: SMALL_JOURNEYS,
    changes: changesOf({ ...CHANGE, evaluateAfter: { date: '2026-12-01', minSamples: 1 } }),
    processMerges: [],
    ...overrides,
  };
}
const find = (findings, key) => findings.find((f) => f.key === key);

test('legacyCounts: open work by level and tier; accepted and closed rows are not open', () => {
  const c = legacyCounts(
    rows(
      row(1, '开放', 'P1'),
      row(2, '部分关闭（#1）', 'P2'),
      row(3, '已接受（维护者）', 'P2'),
      row(4, '已关闭（#2）'),
      row(5, '代码已合入（#3）', 'P2'), // unknown state counts as open
      row(900, '开放（阶段内处理）'),
      row(901, '开放（挂起：只多遮）'),
      row(902, '开放（发版前必须关闭）', 'P2'),
      row(903, '开放（挂起：待分档）'), // parked for the guard, still waiting for a tier
    ),
  );
  assert.deepEqual(c, { open: 7, p1: 1, p2: 3, p3: 3, inStage: 1, parked: 2, untriaged: [903], closedInTable: 1, blockers: [902] });
});

test('assess: a row waiting for its tier is the coordinator\'s to settle', () => {
  const findings = assess(quiet({ legacy: rows(row(900, '开放（挂起：待分档）'), row(901, '开放（挂起：只是排版）')) }));
  const f = find(findings, 'legacy-untriaged');
  assert.equal(f.level, 'act');
  assert.equal(f.owner, '协调线程');
  assert.match(f.message, /1 条.*900/);
  assert.equal(find(assess(quiet()), 'legacy-untriaged'), undefined);
});

test('parkedAges: parked by a decision, split into due, waiting for Monday and undated; 待分档 and other levels are not', () => {
  const legacy = rows(
    row(900, '开放（挂起 2026-10-24：周一满 30 天）'),
    row(901, '开放（挂起 2026-10-25：周二满 30 天）'),
    row(902, '开放（挂起 2026-10-01：更早）'),
    row(903, '开放（挂起：没写日期）'),
    row(904, '开放（挂起：待分档）'),
    row(905, '开放（挂起 2026-10-01：P2 不按这条到期）', 'P2'),
    row(906, '关闭（不做：挂起到期，复现再开）'),
    row(907, '开放（阶段内处理）'),
    row(908, '开放（挂起 2026-10-28：今天满 30 天）'),
    row(909, '开放（挂起 2026-10-29：差一天）'),
  );
  const due = [
    { id: 902, since: '2026-10-01' },
    { id: 900, since: '2026-10-24' },
  ];
  const waiting = [
    { id: 901, since: '2026-10-25' },
    { id: 908, since: '2026-10-28' },
  ];
  // NOW is a Friday: what ran out up to Monday 11-23 is due, what ran out after it waits.
  assert.deepEqual(parkedAges(legacy, NOW, 30), { expired: due, waiting, undated: [903] });
  // On the Monday after, everything that has run out by then is due.
  assert.deepEqual(parkedAges(legacy, Date.parse('2026-11-30T14:44:00Z'), 30), {
    expired: [...due, ...waiting, { id: 909, since: '2026-10-29' }],
    waiting: [],
    undated: [903],
  });
  // A Sunday still belongs to the week its Monday opened.
  assert.deepEqual(parkedAges(legacy, Date.parse('2026-11-29T23:59:00Z'), 30).expired, due);
});

test('assess: parked rows that ran out are the coordinator\'s to check; undated ones the merge thread\'s to date', () => {
  const legacy = rows(row(900, '开放（挂起 2026-10-01：只是排版）'), row(901, '开放（挂起：没写日期）'), row(902, '开放（挂起 2026-11-20：还没到）'), row(903, '开放（挂起 2026-10-28：等周一）'));
  const findings = assess(quiet({ legacy, legacyWeekAgo: legacy }));
  const expired = find(findings, 'legacy-parked-expired');
  assert.equal(expired.level, 'act');
  assert.equal(expired.owner, '协调线程');
  assert.match(expired.message, /1 条 P3 挂起满 30 天：900（2026-10-01）/);
  assert.match(expired.action, /关闭（不做：挂起到期，复现再开）/);
  const waiting = find(findings, 'legacy-parked-waiting');
  assert.equal(waiting.level, 'watch');
  assert.equal(waiting.owner, '协调线程');
  assert.match(expired.action, /只有主机上才能定的，改「待主机/);
  assert.match(waiting.message, /1 条 P3 挂起满 30 天，等下周一成批处理：903（2026-10-28）/);
  const undated = find(findings, 'legacy-parked-undated');
  assert.equal(undated.level, 'watch');
  assert.equal(undated.owner, '合并线程');
  assert.match(undated.message, /1 条挂起的 P3 没写挂起日期/);
  assert.equal(find(assess(quiet()), 'legacy-parked-expired'), undefined);
  assert.equal(find(assess(quiet()), 'legacy-parked-waiting'), undefined);
  assert.equal(find(assess(quiet()), 'legacy-parked-undated'), undefined);
});

test('legacyFlow: closed, registered and net between two readings', () => {
  const base = rows(row(1, '开放'), row(2, '开放'), row(3, '开放'), row(4, '已关闭（#1）'));
  const head = rows(row(1, '开放'), row(2, '已关闭（#9）'), row(5, '开放（挂起：x）'), row(6, '开放', 'P2'));
  // 2 closed in place, 3 moved out of the table; 5 and 6 are new.
  assert.deepEqual(legacyFlow(base, head), { closed: 2, registered: 2, registeredP3: 1, net: 0 });
});

test('commitMix: docs commits over all commits; no commits has no share', () => {
  const m = commitMix(['docs(status): a', 'docs: b', 'fix(kernel): c', 'feat!: d', 'not conventional']);
  assert.deepEqual(m, { total: 5, docs: 2, status: 1, share: 0.4 });
  assert.equal(commitMix([]).share, undefined);
});

test('releasesAhead: tags newer than the host, in version order', () => {
  const ahead = releasesAhead([tag('v0.70.1'), tag('v0.63.0'), tag('v0.9.0'), tag('v0.64.0')], 'v0.63.0');
  assert.deepEqual(ahead.map((t) => t.name), ['v0.64.0', 'v0.70.1']);
});

test('assess: a quiet week has nothing to act on', () => {
  const findings = assess(quiet());
  assert.deepEqual(
    findings.filter((f) => f.level !== 'ok'),
    [],
  );
  assert.match(render(findings), /合计：该处理 0，无样本 0，留意 0，正常 14/);
});

test('assess: host lag acts on the release count or on days with a release waiting', () => {
  const many = assess(quiet({ tags: [tag('v0.63.0'), tag('v0.64.0'), tag('v0.65.0'), tag('v0.66.0')] }));
  assert.equal(find(many, 'host-lag').level, 'act');
  assert.match(find(many, 'host-lag').action, /--from v0\.63\.0 --to v0\.66\.0/);
  assert.equal(many[0].key, 'host-lag'); // most urgent first

  const one = quiet({ tags: [tag('v0.63.0'), tag('v0.64.0')] });
  assert.equal(find(assess(one), 'host-lag').level, 'act'); // 21 days since the host moved
  assert.equal(find(assess({ ...one, now: Date.parse('2026-11-10T00:00:00Z') }), 'host-lag').level, 'ok');
  // Old on the host but nothing newer released: nothing to upgrade to.
  assert.equal(find(assess(quiet()), 'host-lag').level, 'ok');
});

test('assess: a sample that cannot be read is no-sample, never ok', () => {
  const findings = assess(quiet({ tags: [], legacyWeekAgo: undefined, commits: undefined, stage: undefined, sizes: {} }));
  for (const key of ['host-lag', 'legacy-flow', 'commit-mix', 'record-batches', 'stage', 'doc:docs/STATUS.md']) {
    assert.equal(find(findings, key).level, 'no-sample', key);
  }
  assert.equal(find(assess(quiet({ legacy: undefined })), 'legacy').level, 'no-sample');
  assert.equal(find(assess(quiet({ commits: [] })), 'commit-mix').level, 'no-sample');
});

test('assess: document budgets watch over target and act near the ceiling', () => {
  const at = (size) => find(assess(quiet({ sizes: { 'docs/STATUS.md': size } })), 'doc:docs/STATUS.md').level;
  assert.equal(at(500), 'ok');
  assert.equal(at(501), 'watch');
  assert.equal(at(951), 'act');
});

test('assess: legacy inflow, tier cap, open P1 and blockers', () => {
  const legacy = rows(
    row(10, '开放', 'P1'),
    row(900, '开放（挂起：只是排版）'),
    row(901, '开放（阶段内处理）'),
    row(902, '开放（阶段内处理）'),
    row(903, '开放（阶段内处理；发版前必须关闭）'),
  );
  const findings = assess(quiet({ legacy }));
  assert.equal(find(findings, 'legacy-open').level, 'act'); // an open P1
  assert.equal(find(findings, 'legacy-wip').level, 'act'); // 3 in stage, cap 2
  assert.match(find(findings, 'release-blockers').message, /903/);
  // 3 new P3 against a soft limit of 2: the rule says where the rest go, so nobody has to decide.
  const flow = find(findings, 'legacy-flow');
  assert.equal(flow.level, 'watch');
  assert.equal(flow.owner, '合并线程');
  assert.match(flow.message, /新登记且仍开放 4 条（P3 3），关闭 0 条，净 \+4；新 P3 超过每周 2 条的软上限/);
  assert.match(flow.action, /默认进挂起档（dev-loop §4 第 4 条），不用另做决定/);
  // Under it, a net inflow is still worth a look, and nobody's to handle.
  const grew = find(assess(quiet({ legacy: rows(row(900, '开放（挂起 2026-11-20：只是排版）'), row(901, '开放', 'P2')) })), 'legacy-flow');
  assert.deepEqual([grew.level, grew.owner, grew.action], ['watch', '协调线程', '']);
});

test('assess: a release freeze lists what it waits for, and is to clear once its version is tagged', () => {
  const freeze = {
    version: '0.64.0',
    since: '2026-12-13',
    tasks: [
      { id: 'W3-3b', what: 'x', mergedIn: 1795 },
      { id: 'W3-3c', what: 'y', mergedIn: null },
    ],
    legacy: [967],
  };
  const legacy = rows(row(967, '开放（阶段内处理）'));
  const frozen = (over) => {
    const q = quiet({ legacy, legacyWeekAgo: legacy, ...over });
    return assess({ ...q, cfg: { ...q.cfg, release: { ...q.cfg.release, freeze } } });
  };
  assert.equal(find(assess(quiet()), 'release-freeze'), undefined);
  const waiting = find(frozen(), 'release-freeze');
  assert.equal(waiting.level, 'watch');
  assert.match(waiting.message, /0\.64\.0 的发版前提冻结（2026-12-13 起）：还没合 W3-3c；另要关遗留 967/);
  const shipped = find(frozen({ tags: [tag('v0.63.0'), tag('v0.64.0')] }), 'release-freeze');
  assert.equal(shipped.level, 'act');
  assert.match(shipped.action, /删掉 docs\/state\/loop\.json 的 release\.freeze/);
});

test('assess: a frozen legacy row that is already closed is no longer waited for, as pr-gate judges it', () => {
  const freeze = { version: '0.64.0', since: '2026-12-13', tasks: [], legacy: [967, 968] };
  const legacy = rows(row(967, '已关闭（#1）'), row(968, '开放（阶段内处理）'));
  const q = quiet({ legacy, legacyWeekAgo: legacy });
  const f = find(assess({ ...q, cfg: { ...q.cfg, release: { ...q.cfg.release, freeze } } }), 'release-freeze');
  assert.match(f.message, /另要关遗留 968$/);
});

test('assess: a P3 that waited for the host across an upgrade needs action', () => {
  const before = rows(row(1116, '待主机（清洗计数进报告之后做）'), row(1117, '开放'), row(125, '待主机', 'P2'), row(9, '待主机'));
  const now = rows(row(1116, '待主机（同上）'), row(1117, '待主机'), row(125, '待主机', 'P2'), row(9, '已关闭（#3）'));
  // 1117 started waiting after the upgrade; 125 is not a P3; 9 was looked at.
  assert.deepEqual(hostWaitingPastUpgrade(before, now), [1116]);
  const f = find(assess(quiet({ legacy: now, legacyAtUpgrade: before })), 'legacy-host-wait');
  assert.equal(f.level, 'act');
  assert.match(f.message, /1 条 P3 在主机 2026-11-06 升级前就「待主机」，现在还是：1116/);
  assert.equal(find(assess(quiet({ legacyAtUpgrade: before })), 'legacy-host-wait').level, 'ok');
  assert.equal(find(assess(quiet({ legacyAtUpgradeUnread: true })), 'legacy-host-wait').level, 'no-sample');
  assert.equal(find(assess(quiet()), 'legacy-host-wait'), undefined);
});

test('assess: the share of record commits is information, whatever it is', () => {
  const mix = find(assess(quiet({ commits: commits(['docs(status): a', 'docs: b', 'docs(status): c', 'fix: d']) })), 'commit-mix');
  assert.equal(mix.level, 'ok');
  assert.match(mix.message, /近 7 天 4 次提交，其中文档与记录 3 次（75%，docs\(status\) 2 次）/);
});

test('assess: more record commits in a day than the rule allows are the merge thread\'s to batch', () => {
  const at = (day, n) => commits(Array.from({ length: n }, (_, i) => `docs(status): ${i}`), `${day}T03:00:00Z`);
  const line = (list) => find(assess(quiet({ commits: list })), 'record-batches');
  assert.equal(line([...at('2026-11-27', 2), ...at('2026-11-26', 2)]).level, 'ok');
  assert.equal(assess(quiet({ commits: at('2026-11-27', 3) }))[0].key, 'record-batches'); // most urgent first
  const today = line(at('2026-11-27', 3));
  assert.equal(today.level, 'act');
  assert.equal(today.owner, '合并线程');
  assert.match(today.message, /^2026-11-27 有 3 次 docs\(status\) 记录提交，一天最多 2 次$/);
  assert.match(today.action, /记录按批写（dev-loop §6）：把接下来合入的攒到下一批/);
  assert.match(line([...at('2026-11-27', 3), ...at('2026-11-26', 4)]).message, /2026-11-27 有 3 次、2026-11-26 有 4 次/);
  // A day that is over is not reported for the rest of the week.
  assert.equal(line(at('2026-11-25', 5)).level, 'ok');
  assert.equal(line([]).level, 'ok');
});

test('assess: optional readings appear only when given', () => {
  assert.equal(find(assess(quiet()), 'memory-index'), undefined);
  assert.equal(find(assess(quiet({ memoryIndexSize: 9000 })), 'memory-index').level, 'ok');
  assert.equal(find(assess(quiet({ memoryIndexSize: 11000 })), 'memory-index').level, 'watch');
  assert.equal(find(assess(quiet({ memoryIndexSize: 13000 })), 'memory-index').level, 'act');
  const quietPulls = [{ number: 7, title: 'feat: x', draft: true, days: 6 }];
  assert.match(find(assess(quiet({ quietPulls })), 'pr:7').message, /#7（draft） 6 天没有动静/);
  assert.equal(find(assess(quiet({ archivable: ['console-ux/acceptance-7.md'] })), 'archive').level, 'watch');
});

const note = (pull, body, association = 'OWNER') => ({ pull, association, body });

test('reviewNoteTopics: one topic per note line, counted by pull request, trusted authors only', () => {
  const topics = reviewNoteTopics([
    note(10, '建议把错误信息写全。\n<!-- review-note topic=error-context -->\n<!-- review-verdict seat=kernel head=abc1234 verdict=pass -->'),
    note(10, '同一个 PR 再说一次 <!--review-note topic=Error-Context-->'),
    note(12, '<!-- review-note topic=error-context -->\n<!-- review-note topic=重复的校验 -->'),
    note(13, '<!-- review-note topic=error-context -->', 'NONE'),
    note(14, '<!-- review-note topic=<主题词> -->，<!-- review-note topic=two words -->，<!-- review-note -->'),
    note(Number.NaN, '<!-- review-note topic=error-context -->'),
    note(15, null),
  ]);
  assert.deepEqual(topics, [
    { topic: 'error-context', pulls: [10, 12] },
    { topic: '重复的校验', pulls: [12] },
  ]);
});

test('registeredTopics / repeatedTopics: a second pull request counts until a ledger row carries the word', () => {
  const topics = [
    { topic: 'error-context', pulls: [10, 12] },
    { topic: 'dup-check', pulls: [11, 12, 13] },
    { topic: 'naming', pulls: [12] },
  ];
  const registered = registeredTopics('| 991 | 校验写了两遍（`topic=Dup-Check`） | P3 | 内核 | 开放（挂起：内部重复） |', undefined, '');
  assert.deepEqual([...registered], ['dup-check']);
  assert.deepEqual(repeatedTopics(topics, registered), [{ topic: 'error-context', pulls: [10, 12] }]);
  assert.deepEqual(repeatedTopics(topics, registeredTopics('topic=error-context，topic=dup-check。')), []);
  // A row closed because its parked days ran out no longer holds the word: it may come back.
  const history = '| 991 | 校验写了两遍（`topic=dup-check`） | P3 | 内核 | 关闭（不做：挂起到期，复现再开） |\n| 992 | x（`topic=naming`） | P3 | 内核 | 关闭（#5） |';
  assert.deepEqual([...registeredTopics('', history)], ['naming']);
});

test('assess: a topic on a second pull request needs action; without the GitHub reading there is no line', () => {
  assert.equal(find(assess(quiet()), 'review-notes'), undefined);
  const noteTopics = [
    { topic: 'error-context', pulls: [10, 12] },
    { topic: 'naming', pulls: [12] },
  ];
  const f = find(assess(quiet({ noteTopics, registeredTopics: new Set() })), 'topic:error-context');
  assert.equal(f.level, 'act');
  assert.equal(f.owner, '协调线程');
  assert.match(f.message, /「error-context」已在 2 个 PR 出现（#10、#12）/);
  assert.match(f.action, /topic=error-context/);
  const settled = assess(quiet({ noteTopics, registeredTopics: new Set(['error-context']) }));
  assert.equal(find(settled, 'topic:error-context'), undefined);
  assert.equal(find(settled, 'review-notes').level, 'ok');
  assert.match(find(settled, 'review-notes').message, /近 30 天.*2 个主题词/);
  // A failed GitHub read is no-sample, never ok; a listing cut at the page cap is worth a look.
  const unread = find(assess(quiet({ noteTopicsUnread: true })), 'review-notes');
  assert.equal(unread.level, 'no-sample');
  assert.match(unread.message, /读不到 PR 评论/);
  assert.equal(find(assess(quiet({ pullsUnread: true })), 'pulls').level, 'no-sample');
  const cut = assess(quiet({ noteTopics, registeredTopics: new Set(['error-context']), noteTopicsTruncated: true }));
  assert.equal(find(cut, 'review-notes-truncated').level, 'watch');
  assert.match(find(cut, 'review-notes-truncated').message, /只查了最近的 5000 条/);
});

test('renderTopics: words in use with their pull requests, then words only a ledger row carries', () => {
  const out = renderTopics([{ topic: 'error-context', pulls: [10, 12] }, { topic: 'naming', pulls: [12] }], new Set(['naming', 'dup-check']));
  assert.equal(out, 'error-context  #10 #12\nnaming  #12  已登记\ndup-check  已登记');
  assert.equal(renderTopics([], new Set()), '还没有主题词');
});

test('archivableNotes: released acceptance notes and prompts for an older tag', () => {
  const names = [
    'README.md',
    'host-upgrade-v0.70.0.md',
    'host-upgrade-v0.70.1.md',
    'console-ux/acceptance-1.md',
    'console-ux/acceptance-2.md',
    'console-ux/audit.md',
  ];
  assert.deepEqual(archivableNotes(names, (pr) => pr === 1, 'v0.70.1'), ['host-upgrade-v0.70.0.md', 'console-ux/acceptance-1.md']);
  assert.deepEqual(archivableNotes(names, () => false, undefined), []);
});

test('gatedMerges: merged into main after the workflow reached it, and not a release', () => {
  const since = Date.parse('2026-11-25T00:00:00Z');
  const pull = (number, merged_at, over = {}) => ({ number, merged_at, user: { login: 'o' }, head: { ref: 'claude/x' }, base: { ref: 'main' }, ...over });
  const bot = { user: { login: 'github-actions[bot]' }, head: { ref: 'release-please--branches--main' } };
  const pulls = [
    pull(1, '2026-11-24T23:59:59Z'),
    pull(2, '2026-11-25T00:00:01Z'),
    pull(3, null),
    pull(4, '2026-11-25T01:00:00Z', bot),
    pull(5, '2026-11-25T01:00:00Z', { ...bot, user: { login: 'o' } }), // the branch name alone does not make it a release
    pull(6, '2026-11-25T01:00:00Z', { base: { ref: 'claude/below' } }), // one of a stack: what it changed reaches main in another
  ];
  assert.deepEqual(gatedMerges(pulls, since).map((p) => p.number), [2, 5]);
});

test('gateStates: what review-gate said at the merge, and after it', () => {
  const at = '2026-11-25T10:00:00Z';
  const status = (state, created_at, context = 'review-gate') => ({ state, created_at, context });
  const before = status('success', '2026-11-25T09:00:00Z');
  assert.deepEqual(gateStates([before, status('pending', '2026-11-25T08:00:00Z')], at), { then: 'success', now: 'success' });
  // Seats that answered after the merge clear the line, and it still says how the pull request went in.
  assert.deepEqual(gateStates([status('success', '2026-11-25T11:00:00Z'), status('pending', '2026-11-25T08:00:00Z')], at), { then: 'pending', now: 'success' });
  assert.deepEqual(gateStates([status('failure', '2026-11-25T09:30:00Z'), before], at), { then: 'failure', now: 'failure' });
  assert.deepEqual(gateStates([status('success', '2026-11-25T09:00:00Z', 'other')], at), { then: undefined, now: undefined });
});

test('assess: a pull request merged without the seats’ verdicts is found afterwards, whoever opened it', () => {
  const pull = (number, then, now = then) => ({ number, title: 'feat(web): y', head: '1234567890abcdef', then, now });
  const gate = (...merged) => assess(quiet({ mergeGate: { days: 7, merged } }));
  const found = gate(pull(11, undefined), pull(12, 'pending'), pull(13, 'success'), pull(14, 'error', 'success'));
  assert.equal(find(found, 'merged-without-review-gate'), undefined); // no line that all is well beside them
  const f = find(found, 'merged-without-review-gate:11');
  assert.deepEqual([f.level, f.owner], ['act', '协调线程']);
  assert.match(f.message, /#11 合入时席位裁定没有过门（没有 review-gate 状态，合入的 head 12345678）/);
  assert.match(find(found, 'merged-without-review-gate:12').message, /review-gate 是 pending/);
  assert.equal(find(found, 'merged-without-review-gate:13'), undefined);
  assert.equal(find(found, 'merged-without-review-gate:14'), undefined);

  const clean = find(gate(pull(13, 'success')), 'merged-without-review-gate');
  assert.equal(clean.level, 'ok');
  assert.match(clean.message, /近 7 天合入 1 个 PR，合入时席位裁定都过了门/);
  const late = find(gate(pull(13, 'success'), pull(14, 'pending', 'success')), 'merged-without-review-gate');
  assert.equal(late.level, 'ok');
  assert.match(late.message, /合入 2 个 PR，1 个合入时席位裁定还没过门、之后补上：#14/);
  assert.equal(find(gate(), 'merged-without-review-gate').level, 'no-sample'); // nothing merged is not "all passed"
  assert.equal(find(assess(quiet({ mergeGateUnread: true })), 'merged-without-review-gate').level, 'no-sample');
  assert.equal(find(assess(quiet()), 'merged-without-review-gate'), undefined);
});

const open = (number, over = {}) => ({
  number,
  title: `feat: ${number}`,
  body: null,
  draft: true,
  author_association: 'OWNER',
  user: { type: 'User' },
  created_at: '2026-11-20T00:00:00Z',
  head: { sha: `sha-${number}` },
  ...over,
});

test('claimedDrafts: drafts that claim an item by title or 认领 line; ready and unclaimed ones are not', () => {
  const drafts = claimedDrafts([
    open(12, { body: '认领：遗留 1141、1142' }),
    open(11, { title: 'fix(web): x (legacy 1140)' }),
    open(13, { draft: false, title: 'fix: y (legacy 7)' }),
    open(14, { body: '正文里提到遗留 9，不是认领' }),
  ]);
  assert.deepEqual(
    drafts.map((d) => [d.number, d.items]),
    [
      [11, ['遗留 1140']],
      [12, ['遗留 1141', '遗留 1142']],
    ],
  );
  // A draft that claims only a queue item of the stage holds it just the same.
  const queue = [{ id: 'RS3' }, { id: 'console-align', pr: 16 }];
  const staged = [open(15, { title: 'docs(goal): design it (RS3)' }), open(16), open(17)];
  assert.deepEqual(claimedDrafts(staged), []);
  assert.deepEqual(
    claimedDrafts(staged, queue).map((d) => [d.number, d.items]),
    [
      [15, ['RS3']],
      [16, ['console-align']],
    ],
  );
});

test('stalledClaims: no commit for the hours, counted from the later of the head commit and the opening', () => {
  const draft = (number, headAt, createdAt = '2026-11-20T00:00:00Z') => ({ number, items: ['遗留 1'], headAt, createdAt });
  const stalled = stalledClaims(
    [
      draft(1, '2026-11-26T06:00:00Z'), // exactly 24 hours
      draft(2, '2026-11-26T07:00:00Z'), // 23 hours
      draft(3, '2026-11-01T00:00:00Z', '2026-11-27T00:00:00Z'), // opened 6 hours ago on an old commit
    ],
    NOW,
    24,
  );
  assert.deepEqual(stalled, [{ number: 1, items: ['遗留 1'], hours: 24 }]);
});

test('assess: a claimed draft without commits needs action, once — not again as a quiet pull request', () => {
  const claimStalls = [{ number: 1836, items: ['遗留 1140'], hours: 28 }];
  const quietPulls = [{ number: 1836, title: 'fix', draft: true, days: 3 }];
  const findings = assess(quiet({ claimStalls, quietPulls }));
  assert.equal(find(findings, 'claim:1836').level, 'act');
  assert.match(find(findings, 'claim:1836').message, /#1836（draft）认领着 遗留 1140，28 小时没有新提交/);
  assert.equal(find(findings, 'pr:1836'), undefined);
  assert.equal(find(assess(quiet({ claimStalls: [] })), 'claims').level, 'ok');
  assert.equal(find(assess(quiet({ claimStallsUnread: true })), 'claims').level, 'no-sample');
  assert.equal(find(assess(quiet()), 'claims'), undefined);
});

test('outsidePulls: other accounts’ open pull requests past the hours; the owner’s and bots’ are not', () => {
  const at = '2026-11-25T00:00:00Z';
  const pulls = [
    open(1841, { author_association: 'COLLABORATOR', created_at: at }),
    open(2, { author_association: 'NONE', draft: false, created_at: at }),
    open(3, { created_at: at }),
    open(4, { author_association: 'CONTRIBUTOR', user: { type: 'Bot' }, created_at: at }),
    open(5, { author_association: 'COLLABORATOR', created_at: '2026-11-26T12:00:00Z' }),
  ];
  assert.deepEqual(outsidePulls(pulls, NOW, 24), [
    { number: 2, association: 'NONE', hours: 54 },
    { number: 1841, association: 'COLLABORATOR', hours: 54 },
  ]);
});

test('hasCountedVerdict: a verdict line the owner wrote, for any seat', () => {
  const line = (seat) => `<!-- review-verdict seat=${seat} head=abcdef12 verdict=block -->`;
  assert.equal(hasCountedVerdict([{ body: line('docs'), association: 'OWNER' }]), true);
  assert.equal(hasCountedVerdict([{ body: line('ux'), association: 'COLLABORATOR' }]), false);
  assert.equal(hasCountedVerdict([{ body: '看过了', association: 'OWNER' }]), false);
});

test('assess: an outside pull request with no verdict is the coordinator’s', () => {
  const outside = [{ number: 1841, association: 'COLLABORATOR', hours: 30 }];
  const f = find(assess(quiet({ outsidePulls: outside })), 'outside:1841');
  assert.equal(f.level, 'act');
  assert.match(f.message, /非维护者账户（COLLABORATOR）的 #1841 开了 30 小时，还没有任何评审裁定/);
  assert.equal(find(assess(quiet({ outsidePulls: [] })), 'outside').level, 'ok');
  assert.equal(find(assess(quiet({ outsidePullsUnread: true })), 'outside').level, 'no-sample');
});

test('waitingAges and assess: a waiting item a day old needs action; an unreadable list is no-sample', () => {
  const patrolState = {
    waiting: [
      { on: '内核作者', what: '遗留 1141 的 PR', since: '2026-11-25T06:00:00Z' },
      { what: '刚开始等', since: '2026-11-27T00:00:00Z' },
      { what: '没写时间' },
    ],
  };
  assert.deepEqual(waitingAges(patrolState, NOW, 24), {
    old: [{ on: '内核作者', what: '遗留 1141 的 PR', since: '2026-11-25T06:00:00Z', hours: 48 }],
    young: 1,
    invalid: 1,
  });
  const findings = assess(quiet({ patrolState }));
  // Named by when the wait began: its place in the list is another item's tomorrow.
  const waiting = find(findings, 'waiting:2026-11-25T06:00:00Z');
  assert.equal(waiting.level, 'act');
  assert.match(waiting.message, /等「内核作者」已 48 小时（2026-11-25T06:00:00Z 起）：遗留 1141 的 PR/);
  assert.equal(find(findings, 'waiting-invalid').level, 'no-sample');
  assert.equal(find(assess(quiet({ patrolState: { waiting: [] } })), 'waiting').level, 'ok');
  for (const unreadable of [null, {}, { waiting: 'x' }]) {
    assert.equal(find(assess(quiet({ patrolState: unreadable })), 'waiting').level, 'no-sample');
  }
  assert.equal(find(assess(quiet()), 'waiting'), undefined);
});

const run = (conclusion, event = 'push', id = 1) => ({ id, conclusion, event, created_at: '2026-11-26T00:00:00Z' });

test('redWorkflows: the latest run that judges main; one red run is enough', () => {
  const { red, judged } = redWorkflows([
    { file: 'codeql.yml', runs: [run('failure', 'schedule', 7), run('success')] },
    { file: 'ci.yml', runs: [run('success'), run('failure')] },
    // cancelled and skipped runs say nothing; a fork’s `main` branch is not main
    { file: 'e2e.yml', runs: [run('cancelled'), run('failure', 'pull_request'), run('timed_out', 'push', 8)] },
    // a red manual probe is its starter’s; a green manual run clears a red scheduled one
    { file: 'probe.yml', runs: [run('failure', 'workflow_dispatch')] },
    { file: 'scan.yml', runs: [run('success', 'workflow_dispatch'), run('failure', 'schedule')] },
    { file: 'pins.yml', runs: [run('failure', 'workflow_dispatch'), run('failure', 'schedule', 9)] },
    { file: 'never.yml', runs: [] },
  ]);
  assert.deepEqual(red.map((r) => [r.file, r.id]), [['codeql.yml', 7], ['e2e.yml', 8], ['pins.yml', 9]]);
  assert.equal(judged, 5);
});

test('assess: red workflows, lost protection and a changed visibility need action; unread is no-sample', () => {
  const withRepo = (over) => ({
    ...quiet(over),
    cfg: { ...cfg, repository: { visibility: 'public', requiredChecks: ['guards', 'test'] } },
  });
  const good = { protected: true, contexts: ['guards', 'test', 'web-e2e'] };
  const fine = assess(withRepo({ repoVisibility: 'public', branch: good, workflows: [{ file: 'ci.yml', runs: [run('success')] }] }));
  for (const key of ['repo-visibility', 'branch-protection', 'workflows']) assert.equal(find(fine, key).level, 'ok', key);

  // 2026-12-20: private, protection dropped, two workflows red.
  const bad = assess(
    withRepo({
      repoVisibility: 'private',
      branch: { protected: false, contexts: [] },
      workflows: [{ file: 'codeql.yml', runs: [run('failure')] }, { file: 'scorecard.yml', runs: [run('failure')] }],
    }),
  );
  for (const key of ['repo-visibility', 'branch-protection', 'workflow:codeql.yml', 'workflow:scorecard.yml']) {
    assert.equal(find(bad, key).level, 'act', key);
  }
  assert.match(find(bad, 'repo-visibility').message, /private，loop\.json 声明的是 public/);
  assert.equal(find(bad, 'workflows'), undefined);
  const missing = find(assess(withRepo({ branch: { protected: true, contexts: ['guards'] } })), 'branch-protection');
  assert.equal(missing.level, 'act');
  assert.match(missing.message, /缺必过检查：test/);

  const unread = assess(withRepo({ repoVisibilityUnread: true, branchUnread: true, workflowsUnread: true }));
  for (const key of ['repo-visibility', 'branch-protection', 'workflows']) assert.equal(find(unread, key).level, 'no-sample', key);
  const partial = assess(withRepo({ workflows: [{ file: 'ci.yml', runs: [], unread: true }] }));
  assert.equal(find(partial, 'workflows-unread').level, 'no-sample');
  assert.equal(find(partial, 'workflows'), undefined);
  const off = find(assess(withRepo({ disabledWorkflows: ['stall-alarm.yml'] })), 'workflows-disabled');
  assert.equal(off.level, 'watch');
  assert.match(off.message, /stall-alarm\.yml/);
  assert.equal(find(assess(withRepo({ disabledWorkflows: [] })), 'workflows-disabled'), undefined);
  // Nothing declared to compare with: no-sample, never ok.
  const undeclared = assess(quiet({ repoVisibility: 'public', branch: good }));
  assert.equal(find(undeclared, 'repo-visibility').level, 'no-sample');
  assert.equal(find(undeclared, 'branch-protection').level, 'no-sample');
});

test('assess: a failure that leaves its workflow green is reported from where it goes (legacy 1188)', () => {
  const drift = { workflow: 'pi-drift.yml', job: 'check', step: 'Run the suite', goesTo: 'issue', label: 'pi-drift', watchedBy: '主机/CI 席位' };
  const scan = { workflow: 'image-scan.yml', job: 'scan', goesTo: 'job', watchedBy: '主机/CI 席位' };
  const issues = [{ number: 1095, title: 'pi drift: 1.11.0 breaks 1 tests', created_at: '2026-11-11T10:58:43Z' }];
  const green = { id: 5, at: '2026-11-25T00:00:00Z', failed: [] };
  const of = (softFails, over) => assess(quiet({ softFails, ...over }));

  // 2026-11-11 on: a red step every night, a green run, an open issue nobody looked at.
  const open = find(of([{ ...drift, issues }]), 'soft-fail:pi-drift.yml:pi-drift');
  assert.equal(open.level, 'act');
  assert.equal(open.owner, '主机/CI 席位');
  assert.match(open.action, /看失败的那次运行.*报给协调线程排进 stage\.json.*由合并线程记进/);
  assert.match(open.message, /「Run the suite」在失败：issue #1095 开了 15 天（pi drift: 1\.11\.0 breaks 1 tests）$/);
  // 2026-12-21: all eleven scans failed in a run that ended green.
  const failed = ['scan (kernel)', 'scan (caddy)', 'scan (llm-proxy)', 'scan (agent-host)'];
  const jobs = find(of([{ ...scan, run: { ...green, failed } }]), 'soft-fail:image-scan.yml:scan');
  assert.equal(jobs.level, 'act');
  assert.match(jobs.message, /run 5）里 4 个 job 失败：scan \(kernel\)、scan \(caddy\)、scan \(llm-proxy\) 等$/);

  // Nothing fails: one line for all of them.
  const fine = of([{ ...drift, issues: [] }, { ...scan, run: green }]);
  assert.match(find(fine, 'soft-fail').message, /有 2 处没有在失败/);
  assert.equal(find(fine, 'soft-fail').level, 'ok');
  assert.equal(find(fine, 'soft-fail:pi-drift.yml:pi-drift'), undefined);

  // Not read is not "not failing": all of it, one row, or a workflow without a run to judge by.
  assert.equal(find(assess(quiet({ softFailsUnread: true })), 'soft-fail').level, 'no-sample');
  const partly = of([{ ...drift, unread: true }, scan]);
  assert.equal(find(partly, 'soft-fail:pi-drift.yml:pi-drift').level, 'no-sample');
  assert.equal(find(partly, 'soft-fail:image-scan.yml:scan').level, 'no-sample');
  assert.equal(find(partly, 'soft-fail'), undefined);
  assert.equal(find(assess(quiet()), 'soft-fail'), undefined); // without --github nothing is said
});

test('the run a soft job is judged by: a timeout ends it cancelled, and that is not passed over', () => {
  const run = (id, event, conclusion) => ({ id, event, conclusion });
  const lastWeek = run(1, 'schedule', 'success');
  assert.equal(softJobRun([run(2, 'schedule', 'cancelled'), lastWeek]).id, 2);
  assert.equal(softJobRun([run(3, 'workflow_dispatch', 'success'), run(2, 'schedule', 'cancelled')]).id, 3); // run again by hand since
  // Someone stopping their own manual run says nothing, nor does a run for a pull request.
  assert.equal(softJobRun([run(3, 'workflow_dispatch', 'cancelled'), run(2, 'pull_request', 'cancelled'), lastWeek]).id, 1);
  assert.equal(softJobRun([]), undefined);
  const job = (name, conclusion) => ({ name, conclusion });
  assert.deepEqual(softJobsFailed([job('a', 'success'), job('b', 'failure'), job('c', 'cancelled'), job('d', 'timed_out'), job('e', 'skipped')]), ['b', 'c（超时或被取消）', 'd']);
});

test('assess: a failure a queued task deals with is watched with its place in the lane, and asked for again once the task is merged', () => {
  const drift = { workflow: 'pi-drift.yml', job: 'check', step: 'Run the suite', goesTo: 'issue', label: 'pi-drift', watchedBy: '主机/CI 席位', task: 'RS1' };
  const issues = [{ number: 1095, title: 'pi drift', created_at: '2026-11-11T10:58:43Z' }];
  const of = (row, stage) => find(assess(quiet({ softFails: [{ ...drift, issues, ...row }], stage })), 'soft-fail:pi-drift.yml:pi-drift');
  const queued = of({}, SMALL_STAGE);
  assert.equal(queued.level, 'watch');
  assert.match(queued.message, /由 RS1 处理，排在车道 A 第 1 项$/);
  const merged = structuredClone(SMALL_STAGE);
  merged.lanes.A.queue[0].mergedIn = 12;
  assert.equal(of({}, merged).level, 'act');
  assert.match(of({}, merged).message, /RS1 已合入，失败还在$/);
  // A task that cannot be looked up is not dealing with it.
  assert.equal(of({ task: 'RS9' }, SMALL_STAGE).level, 'act');
  assert.equal(of({}, undefined).level, 'act');
  assert.equal(of({}, { schema: 1 }).level, 'act');
});

test('loop.json declares what the patrol compares GitHub against', () => {
  const state = JSON.parse(readFileSync(new URL('../docs/state/loop.json', import.meta.url), 'utf8'));
  assert.ok(Number.isInteger(state.cadence.unattendedHours) && state.cadence.unattendedHours > 0);
  assert.equal(state.repository.visibility, 'public');
  assert.ok(state.repository.requiredChecks.length > 0);
});

// --- the stage (docs/state/stage.json) ---

const STAGE = {
  schema: 1,
  stage: { id: 'convergence', name: '收敛', since: '2026-11-20', source: 'docs/roadmap.md' },
  exits: [
    { id: '1', what: 'P2 清零', owner: '协调线程', measure: 'open-p2', verify: '没有开放的 P2', state: 'open' },
    { id: '2', what: '10 个真实目标', owner: '维护者', manual: '维护者在主机上跑', verify: '样本有 10 个', state: 'open' },
    { id: '3', what: 'RS2、RS3 上主机', owner: 'A', tasks: ['RS2', 'RS3'], verify: '各出现一次', state: 'open' },
    { id: '5', what: '阶段内处理清零', owner: '协调线程', measure: 'in-stage', verify: '没有这一档', state: 'open' },
    { id: '6', what: '恢复演练', owner: '合并线程', manual: '跑一次', verify: '绿的', state: 'met', evidence: '#1' },
  ],
  lanes: {
    A: {
      name: '目标内核',
      queue: [
        { id: 'GO19-0', what: '读得懂后面版本的步骤', host: true },
        { id: '遗留 1175', what: '返回步骤种类', host: true },
        { id: 'GO19a-1', what: '审批步', needsTag: 'v0.64.0', host: true },
        { id: 'RS3', what: '事后反证', needs: ['GO19-0'] },
        { id: 'RS2', what: '开工前基线', needs: ['RS3'] },
      ],
    },
    B: { name: '控制台', queue: [{ id: 'console-align', what: '筛选栏对齐', pr: 1891 }, { id: 'console-7a', what: '配色令牌', needs: ['console-align'] }] },
    T: { name: '自动测试', temporary: true, queue: [{ id: 'chain-fake', what: '假模型的整条链' }] },
  },
};
/** A pull request as GitHub lists it. */
const pull = (number, title, over = {}) => open(number, { title, draft: false, ...over });
const mergedPull = (number, title, over = {}) => pull(number, title, { merged_at: '2026-11-26T00:00:00Z', ...over });
/** STAGE after `change` edited a copy of it. */
const staged = (change) => {
  const stage = structuredClone(STAGE);
  change(stage);
  return stage;
};
/** The report over STAGE with GitHub read: these pull requests open, those merged. */
const withPulls = (openPulls, mergedPulls = [], over = {}) => assess(quiet({ stage: STAGE, openPulls, mergedPulls, ...over }));
const progress = (openPulls, mergedPulls, stage = STAGE) => Object.fromEntries(stageProgress(stage, openPulls, mergedPulls).map((i) => [i.id, i]));

test('the stage fixtures are well-formed', () => {
  assert.deepEqual(lintStage(STAGE), []);
  assert.deepEqual(lintStage(SMALL_STAGE), []);
});

test('stageProgress: recorded, merged by claim or by `pr`, in flight, and the place among what is left', () => {
  const p = progress(
    [pull(1895, 'feat: y', { body: '认领：遗留 1175' })],
    [mergedPull(1893, 'feat(goal): x (GO19-0)'), mergedPull(1891, 'fix(web): bars')],
    staged((s) => (s.lanes.T.queue[0].mergedIn = 1880)),
  );
  assert.deepEqual([p['chain-fake'].merged, p['chain-fake'].mergedBy, p['chain-fake'].unrecorded], [true, [1880], false]);
  assert.deepEqual([p['GO19-0'].merged, p['GO19-0'].mergedBy, p['GO19-0'].unrecorded], [true, [1893], true]);
  assert.deepEqual([p['console-align'].merged, p['console-align'].mergedBy], [true, [1891]]);
  assert.deepEqual([p['遗留 1175'].merged, p['遗留 1175'].openBy, p['遗留 1175'].position], [false, [1895], 1]);
  assert.deepEqual([p['GO19a-1'].position, p.RS3.position, p.RS2.position, p['console-7a'].position], [2, 3, 4, 1]);
  assert.equal(p['GO19-0'].position, undefined);
});

test('stageProgress: a merged pull request that claims an item has not always finished it', () => {
  const merged = (id, openPulls, mergedPulls, change = () => {}) => progress(openPulls, mergedPulls, staged(change))[id].merged;
  assert.equal(merged('RS3', [], [mergedPull(1, 'feat(goal): x (RS3)')]), true);
  // The design of an item is not the item (#1897 designs RS3), nor is a record that names it.
  assert.equal(merged('RS3', [], [mergedPull(1, 'docs(goal): design it (RS3)')]), false);
  assert.deepEqual(progress([], [mergedPull(1, 'docs(goal): design it (RS3)')]).RS3.docsBy, [1]);
  // An open pull request goes on with it (#1893 claimed 遗留 1175 for the one after it).
  assert.equal(merged('RS3', [pull(2, 'feat(goal): the rest (RS3)')], [mergedPull(1, 'feat(goal): x (RS3)')]), false);
  // Merged before the stage began: an earlier part of the same legacy item.
  assert.equal(merged('RS3', [], [mergedPull(1, 'feat: x (RS3)', { merged_at: '2026-11-19T23:59:00Z' })]), false);
  // Closed without merging.
  assert.equal(merged('RS3', [], [mergedPull(1, 'feat: x (RS3)', { merged_at: null })]), false);
  // `pr` says which pull request does the item: another one that claims it does not count, and
  // once the bound one is merged neither its type nor another claim holds the item open.
  const bind = (s) => (s.lanes.A.queue[3].pr = 9);
  assert.equal(merged('RS3', [], [mergedPull(1, 'feat: x (RS3)')], bind), false);
  assert.equal(merged('RS3', [], [mergedPull(9, 'feat: x', { merged_at: null })], bind), false);
  assert.equal(merged('RS3', [pull(2, 'fix: more (RS3)')], [mergedPull(9, 'docs(goal): the page it asks for')], bind), true);
});

test('stageProgress: a merged pull request that did a part of an item leaves it open', () => {
  // #1904 did RS2-0, the contract slice of RS2, and no pull request goes on with it yet.
  const slice = mergedPull(1904, 'feat(shared): read an acceptance check\'s intent in stored plans and Procedures (RS2-0)', { body: '认领：RS2 的契约片（RS2-0，路线图条目，没有遗留号）' });
  const { RS2 } = progress([], [slice]);
  assert.deepEqual([RS2.merged, RS2.mergedBy, RS2.partBy, RS2.unrecorded, RS2.position], [false, [], [1904], false, 5]);
  const done = progress([], [slice, mergedPull(1950, 'feat(goal): the baseline (RS2)')]).RS2;
  assert.deepEqual([done.merged, done.mergedBy, done.partBy], [true, [1950], [1904]]);
  const last = progress([], [slice, mergedPull(1951, 'feat(goal): the page (RS2-3)', { body: '认领：RS2（最后一片）' })]).RS2;
  assert.deepEqual([last.merged, last.mergedBy, last.unrecorded], [true, [1951], true]);
  // Bound by `pr` to one that did a part: open once it is merged, and the next one can finish it.
  const bind = staged((s) => Object.assign(s.lanes.A.queue[4], { plan: 'A3', pr: 1915 }));
  const first = mergedPull(1915, 'feat(goals): a plan names the text the goal hands its requester (A3-1)');
  assert.deepEqual([progress([], [first], bind).RS2.merged, progress([], [first], bind).RS2.partBy], [false, [1915]]);
  assert.deepEqual(progress([], [first, mergedPull(1950, 'feat(web): show it', { body: '认领：RS2' })], bind).RS2.mergedBy, [1950]);
  // The claim that `pr` was bound over does not come back when the binding is spent.
  const early = mergedPull(1890, 'feat(goal): half of it', { body: '认领：RS2', merged_at: '2026-11-25T00:00:00Z' });
  assert.equal(progress([], [early, first], bind).RS2.merged, false);
  // The exit that waits for it says so, and nobody is asked to record it.
  const findings = withPulls([], [slice]);
  assert.match(find(findings, 'stage-exit:3').message, /RS2 排在车道 A 第 5 项/);
  assert.equal(find(findings, 'stage-record:RS2'), undefined);
  assert.match(find(findings, 'stage-record').message, /只做了一部分的：RS2（#1904）$/);
});

test('assess: each open exit says whose it is and where what brings it about stands', () => {
  const findings = withPulls([pull(1897, 'docs(goal): design it (RS3)')], [], { legacy: rows(row(1, '开放', 'P2'), row(900, '开放（阶段内处理）')) });
  const three = find(findings, 'stage-exit:3');
  assert.equal(three.level, 'ok');
  assert.equal(three.owner, '车道 A 的作者');
  assert.equal(three.message, '阶段出口 3（车道 A 的作者）：RS2、RS3 上主机；RS2 排在车道 A 第 5 项，RS3 在做（#1897）');
  assert.match(find(findings, 'stage-exit:1').message, /P2 清零；开放的 P2 遗留现在 1 条$/);
  assert.match(find(findings, 'stage-exit:5').message, /「阶段内处理」的遗留现在 1 条$/);
  const manual = find(findings, 'stage-exit:2');
  assert.deepEqual([manual.level, manual.owner], ['ok', '维护者']);
  assert.match(manual.message, /由人做：维护者在主机上跑/);
  assert.equal(find(findings, 'stage-exit:6'), undefined);
  assert.equal(find(findings, 'stage-exits-met').message, '已经达成的阶段出口：6');
  assert.equal(find(assess(quiet()), 'stage-exits-met'), undefined);
});

test('assess: an exit whose tasks are merged, or whose number is down to 0, is there to be verified', () => {
  const both = staged((s) => {
    s.lanes.A.queue[3].mergedIn = 5;
    s.lanes.A.queue[4].mergedIn = 6;
  });
  const findings = assess(quiet({ stage: both })); // no --github needed: stage.json records them
  const three = find(findings, 'stage-exit:3');
  assert.equal(three.level, 'watch');
  assert.match(three.message, /RS2 已合入（#6），RS3 已合入（#5）/);
  assert.match(three.action, /按核对办法看（各出现一次）；成立就让合并线程把 state 改成 met/);
  assert.equal(find(findings, 'stage-exit:1').level, 'watch'); // the quiet week has no open P2
  assert.equal(find(findings, 'stage-exit:2').level, 'ok'); // only a person can tell
  // One of two tasks is not enough.
  assert.equal(find(assess(quiet({ stage: staged((s) => (s.lanes.A.queue[3].mergedIn = 5)) })), 'stage-exit:3').level, 'ok');
});

test('assess: without the GitHub reading the lanes are one line of counts, and nothing is said about pull requests', () => {
  const findings = assess(quiet({ stage: staged((s) => (s.lanes.A.queue[0].mergedIn = 1893)) }));
  const lanes = find(findings, 'stage-lanes');
  assert.equal(lanes.level, 'ok');
  assert.equal(lanes.message, '各车道的队列，已合入 / 总数：A（目标内核）1 / 5、B（控制台）0 / 2、T（自动测试）0 / 1');
  for (const key of ['stage-lane:A', 'stage-scope', 'stage-record']) assert.equal(find(findings, key), undefined, key);
  assert.equal(find(findings, 'stage-host').message, '下一次上主机还等 2 项合入：遗留 1175、GO19a-1');
  assert.equal(find(assess(quiet()), 'stage-host').message, '要随下一次上主机的任务都已合入');
});

test('assess: a lane with work in flight says what comes next', () => {
  const findings = withPulls([pull(1893, 'feat(goal): x (GO19-0)', { body: '认领：遗留 1175' }), pull(1891, 'fix(web): bars')]);
  const a = find(findings, 'stage-lane:A');
  assert.equal(a.level, 'ok');
  assert.equal(a.message, '车道 A（目标内核）在做 GO19-0（#1893）、遗留 1175（#1893）；之后 GO19a-1、RS3');
  assert.equal(find(findings, 'stage-lane:B').message, '车道 B（控制台）在做 console-align（#1891）；之后 console-7a');
  // What is ready goes before what still waits.
  assert.match(find(withPulls([pull(1, 'feat: x (RS2)')]), 'stage-lane:A').message, /在做 RS2（#1）；之后 GO19-0、遗留 1175$/);
});

test('assess: a lane with an item ready and nobody on it is the coordinator\'s to dispatch', () => {
  const findings = withPulls([], [mergedPull(1893, 'feat(goal): x (GO19-0)')]);
  const a = find(findings, 'stage-lane:A');
  assert.equal(a.level, 'act');
  assert.equal(a.owner, '协调线程');
  assert.equal(a.message, '车道 A（目标内核）没有开放 PR 在做；队首是 遗留 1175：返回步骤种类');
  assert.equal(a.action, '派给作者线程，或在 stage.json 里写明它在等什么（needs / needsTag）');
  assert.match(find(findings, 'stage-lane:T').message, /队首是 chain-fake/);
});

test('assess: a lane whose items all wait says for what; a tag, or a later one, releases the item that waits for it', () => {
  const waiting = staged((s) => (s.lanes.A.queue = s.lanes.A.queue.slice(2).map((i) => (i.id === 'RS3' ? { ...i, needs: ['console-7a'] } : i))));
  assert.deepEqual(lintStage(waiting), []);
  const lane = (over) => find(withPulls([], [], { stage: waiting, ...over }), 'stage-lane:A');
  assert.equal(lane({}).level, 'ok');
  assert.equal(lane({}).message, '车道 A（目标内核）没有开放 PR，剩下 3 项都还不能开工：GO19a-1 等 v0.64.0 发版；RS3 等 console-7a，其余排在后面');
  for (const name of ['v0.64.0', 'v0.65.0']) {
    const released = lane({ tags: [tag('v0.63.0'), tag(name)] });
    assert.equal(released.level, 'act', name);
    assert.match(released.message, /队首是 GO19a-1/);
  }
  // Without tags nobody can tell whether the release is out.
  assert.equal(lane({ tags: [] }).level, 'no-sample');
});

test('assess: a lane that is done is empty; a temporary one can go', () => {
  const findings = withPulls([], [mergedPull(1, 'test(staging): x (chain-fake)'), mergedPull(2, 'feat: x (console-7a)'), mergedPull(1891, 'fix(web): bars')]);
  assert.deepEqual(
    ['B', 'T'].map((id) => find(findings, `stage-lane:${id}`)).map((f) => [f.level, f.message]),
    [
      ['ok', '车道 B（控制台）的队列已清空'],
      ['ok', '车道 T（自动测试）的队列已清空：临时车道，可以从 stage.json 删掉'],
    ],
  );
});

test('assess: an item a merged pull request did and stage.json does not record is the merge thread\'s to fill in', () => {
  const mergedPulls = [mergedPull(1893, 'feat(goal): x (GO19-0)'), mergedPull(1891, 'fix(web): bars')];
  const findings = withPulls([], mergedPulls);
  const f = find(findings, 'stage-record:GO19-0');
  assert.equal(f.level, 'act');
  assert.equal(f.owner, '合并线程');
  assert.equal(f.message, 'stage.json 还没记：GO19-0 已由 #1893 合入');
  assert.match(f.action, /^下一批记录里填 mergedIn/);
  const said = find(withPulls([], [mergedPull(1893, 'feat(goal): x', { body: '认领：GO19-0（先做一半）' })]), 'stage-record:GO19-0');
  assert.equal(said.message, 'stage.json 还没记：GO19-0 已由 #1893 合入，认领写的是「GO19-0（先做一半）」');
  const plain = find(withPulls([], [mergedPull(1893, 'feat(goal): x', { body: '认领：GO19-0' })]), 'stage-record:GO19-0');
  assert.equal(plain.message, 'stage.json 还没记：GO19-0 已由 #1893 合入');
  assert.equal(find(findings, 'stage-record:console-align').level, 'act');
  assert.equal(find(findings, 'stage-record'), undefined);
  const recorded = staged((s) => {
    s.lanes.A.queue[0].mergedIn = 1893;
    s.lanes.B.queue[0].mergedIn = 1891;
  });
  const settled = find(withPulls([], [...mergedPulls, mergedPull(1897, 'docs(goal): design it (RS3)')], { stage: recorded }), 'stage-record');
  assert.equal(settled.level, 'ok');
  assert.match(settled.message, /只合了文档、不算做完的：RS3（#1897）/);
});

test('assess: an open feature or fix that claims nothing was asked for by nobody', () => {
  const pulls = [
    pull(1, 'feat(web): a nice extra'),
    pull(2, 'no conventional type at all'),
    pull(3, 'perf(kernel)!: faster', { body: '见遗留 9' }),
    ...['docs', 'chore', 'ci', 'test', 'build', 'style'].map((type, i) => pull(10 + i, `${type}: x`)),
    pull(20, 'fix(kernel): x (legacy 7)'),
    pull(21, 'fix(web): y', { body: '认领：C-021' }),
    pull(22, 'feat(goal): z (RS3)'),
    pull(1891, 'fix(web): bound by hand'),
    pull(23, 'feat(deps): bump', { user: { type: 'Bot' } }),
    pull(24, 'feat(dev): its own row', { body: '前言\n\n认领： verify-skill\n' }),
  ];
  assert.deepEqual(unclaimedPulls(pulls, stageProgress(STAGE)), [1, 2, 3, 24]);
  const findings = withPulls(pulls);
  const f = find(findings, 'stage-scope:1');
  assert.deepEqual([f.level, f.owner], ['act', '协调线程']);
  assert.equal(f.message, '开着的 #1 没有认领任何遗留或队列里的任务');
  assert.match(f.action, /没有编号不开工（dev-loop §1）/);
  // It wrote a claim; the queue is what lacks it, so the author has nothing to change.
  const unknown = find(findings, 'stage-scope:24');
  assert.equal(unknown.message, '开着的 #24 认领写的是「verify-skill」，队列里没有这一项');
  assert.match(unknown.action, /定它进不进 stage\.json.*正文不用改/);
  assert.equal(find(findings, 'stage-scope'), undefined);
  assert.equal(find(withPulls([pull(22, 'feat(goal): z (RS3)')]), 'stage-scope').level, 'ok');
});

test('assess: pull requests that could not be read are no-sample for the stage, never ok', () => {
  const noOpen = assess(quiet({ stage: STAGE, pullsUnread: true, mergedPulls: [] }));
  for (const key of ['stage-lanes', 'stage-scope', 'stage-exit:3']) assert.equal(find(noOpen, key).level, 'no-sample', key);
  assert.match(find(noOpen, 'stage-exit:3').message, /GitHub 上的 PR 这次没读全/);
  assert.equal(find(noOpen, 'stage-lane:A'), undefined);
  assert.equal(find(noOpen, 'stage-exit:2').level, 'ok'); // does not depend on pull requests
  // Open ones read, merged ones not: a lane in flight is known to be, an idle one is not.
  const noMerged = assess(quiet({ stage: STAGE, openPulls: [pull(1893, 'feat: x (GO19-0)')], mergedPullsUnread: true }));
  assert.equal(find(noMerged, 'stage-lane:A').level, 'ok');
  for (const key of ['stage-lane:B', 'stage-lane:T', 'stage-record', 'stage-exit:3']) assert.equal(find(noMerged, key).level, 'no-sample', key);
  // The legacy table is what a `measure` exit reads.
  assert.equal(find(assess(quiet({ stage: STAGE, legacy: undefined })), 'stage-exit:1').level, 'no-sample');
});

test('assess: a stage file that fails its guard is the merge thread\'s to repair; a missing one is no-sample', () => {
  const bad = staged((s) => {
    delete s.exits[2].tasks;
    s.exits[1].owner = 'D';
    s.lanes.B.queue[0].id = 'B1';
    s.schema = 2;
  });
  const findings = assess(quiet({ stage: bad, openPulls: [pull(1, 'feat: x (RS3)')], mergedPulls: [] }));
  const f = find(findings, 'stage');
  assert.deepEqual([f.level, f.owner], ['act', '合并线程']);
  assert.match(f.message, /"schema" must be 1；.*；另有 \d+ 处/);
  // Nothing is judged by a file that cannot be trusted.
  assert.deepEqual(findings.filter((x) => x.key.startsWith('stage-')), []);
  assert.match(find(assess(quiet({ stage: undefined, stageUnreadable: 'Unexpected token' })), 'stage').message, /Unexpected token/);
  assert.equal(find(assess(quiet({ stage: undefined })), 'stage').level, 'no-sample');
  assert.equal(find(assess(quiet({ stage: null })), 'stage').level, 'act');
});

test('assess: an item that waits too long for a real-model run is the coordinator\'s to dispatch, merged or not', () => {
  // NOW is 2026-11-27T06:00Z, so 2026-11-13 is 14 days ago and 2026-11-14 is 13.
  const waiting = (days = {}) =>
    staged((s) => {
      for (const [id, since] of Object.entries(days)) {
        for (const item of s.lanes.A.queue) if (item.id === id) Object.assign(item, { awaitsReal: { since, round: `${id} 那一轮` } });
      }
      s.lanes.A.queue.find((i) => i.id === 'GO19-0').mergedIn = 1893;
    });
  const keys = (findings) => findings.map((f) => f.key).filter((key) => key.startsWith('awaits-real'));
  const none = assess(quiet({ stage: waiting() }));
  assert.deepEqual(keys(none), ['awaits-real']);
  assert.deepEqual([find(none, 'awaits-real').level, find(none, 'awaits-real').message], ['ok', '队列里没有记着在等真实模型跑一次的任务']);

  const findings = assess(quiet({ stage: waiting({ 'GO19-0': '2026-11-13', RS3: '2026-11-14' }) }));
  assert.deepEqual(keys(findings).sort(), ['awaits-real', 'awaits-real:GO19-0']);
  const late = find(findings, 'awaits-real:GO19-0');
  assert.deepEqual([late.level, late.owner], ['act', '协调线程']);
  assert.equal(late.message, 'GO19-0 等真实模型跑一次，已经 14 天（从 2026-11-13 起）；等的是：GO19-0 那一轮');
  assert.match(late.action, /派这一轮.*删掉 docs\/state\/stage\.json 里这一项的 awaitsReal/);
  assert.equal(find(findings, 'awaits-real').message, '等真实模型跑一次、还不到 14 天的：RS3（13 天，等RS3 那一轮）');

  // The days come from loop.json; with every one late there is no line of young ones.
  const sooner = assess(quiet({ cfg: { ...cfg, cadence: { ...cfg.cadence, awaitsRealDays: 13 } }, stage: waiting({ RS3: '2026-11-14' }) }));
  assert.deepEqual(keys(sooner), ['awaits-real:RS3']);
});

// --- the journeys (docs/state/journeys.json) ---

/** SMALL_JOURNEYS with these gaps of the chat journey at staging, over the stage's queue items. */
const withGaps = (...gaps) => {
  const table = structuredClone(SMALL_JOURNEYS);
  table.journeys[0].layers.staging.gaps = gaps;
  return table;
};
const journeyKeys = (findings) => findings.map((f) => f.key).filter((key) => key.startsWith('journey'));

test('the journeys fixture is well-formed', () => {
  assert.deepEqual(lintJourneys(SMALL_JOURNEYS), []);
});

test('assess: the open gaps are one line, which names those to close before the next host upgrade', () => {
  const quietLine = find(assess(quiet()), 'journey-gaps');
  assert.deepEqual([quietLine.level, quietLine.owner], ['ok', '协调线程']);
  assert.equal(quietLine.message, '1 条旅程，开着的缺口 1 处，其中上主机前必须补的 0 处');
  const line = (...tasks) => {
    const journeys = withGaps({ what: '不挡', task: 'console-7a' }, ...tasks.map((task) => ({ what: `补 ${task}`, task, gate: true })));
    const findings = withPulls([], [], { journeys });
    assert.deepEqual(journeyKeys(findings), ['journey-gaps']);
    return find(findings, 'journey-gaps').message;
  };
  assert.equal(line('RS3', '遗留 1175'), '1 条旅程，开着的缺口 4 处，其中上主机前必须补的 2 处：chat/staging（RS3）、chat/staging（遗留 1175）');
  // A long list is cut, and says so.
  assert.match(line('RS3', 'RS2', 'GO19-0', 'GO19a-1', 'chain-fake'), /必须补的 5 处：chat\/staging（RS3）、chat\/staging（RS2）、chat\/staging（GO19-0），另有 2 处$/);
});

test('assess: a gap whose task is merged and is still in the table is the lane\'s author\'s to settle', () => {
  const journeys = withGaps({ what: '反证没有场景', task: 'RS3', gate: true }, { what: '筛选栏没有断言', task: 'console-align' }, { what: '开工前基线', task: 'RS2' });
  const mergedPulls = [mergedPull(1897, 'feat(goal): refute a finding (RS3)'), mergedPull(1891, 'fix(web): align')];
  const findings = withPulls([], mergedPulls, { journeys });
  assert.deepEqual(journeyKeys(findings).sort(), ['journey-gap:chat/staging:RS3', 'journey-gap:chat/staging:console-align', 'journey-gaps']);
  const f = find(findings, 'journey-gap:chat/staging:RS3');
  assert.deepEqual([f.level, f.owner], ['act', '车道 A 的作者']);
  assert.equal(f.message, 'RS3 已由 #1897 合入，它要补的缺口还在旅程表里：对话（chat/staging），反证没有场景');
  assert.equal(f.action, '补上了的，由补它的 PR 在 docs/state/journeys.json 里把这处缺口改成 covered；没补上的，把缺口改写成还差什么、由哪项任务做');
  assert.equal(find(findings, 'journey-gap:chat/staging:console-align').owner, '车道 B 的作者');
  assert.equal(find(findings, 'journey-gaps').level, 'ok');
  // Merged is what the stage's lines mean by it: a design does not close the gap, nor does work that goes on.
  assert.deepEqual(journeyKeys(withPulls([], [mergedPull(1897, 'docs(goal): design it (RS3)')], { journeys })), ['journey-gaps']);
  assert.deepEqual(journeyKeys(withPulls([pull(1899, 'feat(goal): the rest (RS3)')], [mergedPulls[0]], { journeys })), ['journey-gaps']);
  // stage.json records it: known without the GitHub reading.
  const recorded = staged((s) => (s.lanes.A.queue[3].mergedIn = 1897));
  const daily = assess(quiet({ stage: recorded, journeys }));
  assert.deepEqual(journeyKeys(daily), ['journey-gap:chat/staging:RS3', 'journey-gaps']);
  // Left there, it is escalated on the third day like any other finding.
  const acts = { 'journey-gap:chat/staging:RS3': { since: '2026-11-25', last: '2026-11-26' } };
  assert.match(find(actStreaks(daily, { acts }, '2026-11-27', cfg.cadence).findings, 'act-streak').message, /：journey-gap:chat\/staging:RS3（3 天）$/);
});

test('assess: with the pull requests unread no gap is called merged, and the line says it was not checked', () => {
  const journeys = withGaps({ what: '反证没有场景', task: 'RS3', gate: true });
  const stage = staged((s) => (s.lanes.A.queue[3].mergedIn = 1897));
  for (const unread of [{ pullsUnread: true, mergedPulls: [] }, { openPulls: [], mergedPullsUnread: true }]) {
    const findings = assess(quiet({ stage, journeys, ...unread }));
    assert.deepEqual(journeyKeys(findings), ['journey-gaps']);
    const f = find(findings, 'journey-gaps');
    assert.equal(f.level, 'no-sample');
    assert.match(f.message, /必须补的 1 处：chat\/staging（RS3）；GitHub 上的 PR 这次没读全，缺口的任务合没合入没查$/);
  }
});

test('assess: a journeys table that fails its guard is the merge thread\'s to repair; a missing one is watched', () => {
  const bad = withGaps({ what: '没人做', task: 'RS9' }, { what: '', task: 'RS3' }, { what: '两样都写', task: 'RS3', accepted: 'x' }, { what: '都没写' });
  const findings = withPulls([], [mergedPull(1897, 'feat(goal): refute a finding (RS3)')], { journeys: bad });
  const f = find(findings, 'journeys');
  assert.deepEqual([f.level, f.owner, f.action], ['act', '合并线程', '改到 node scripts/guards/journeys.mjs 通过']);
  assert.match(f.message, /task "RS9" is in no lane's queue.*；.*；.*；另有 1 处$/);
  assert.deepEqual(journeyKeys(findings), ['journeys']); // nothing is judged by a table that cannot be trusted
  assert.match(find(assess(quiet({ journeys: undefined, journeysUnreadable: 'Unexpected token' })), 'journeys').message, /Unexpected token/);
  assert.equal(find(assess(quiet({ journeys: null })), 'journeys').level, 'act');

  const missing = assess(quiet({ journeys: undefined }));
  assert.deepEqual(journeyKeys(missing), ['journey-gaps']);
  assert.deepEqual([find(missing, 'journey-gaps').level, find(missing, 'journey-gaps').message], ['watch', '没有 docs/state/journeys.json，用户旅程各在哪层验证过这次没查']);
  // A gap names a task of the stage, so a stage that cannot be used leaves the table unjudged.
  for (const stage of [undefined, null]) assert.deepEqual(journeyKeys(assess(quiet({ stage }))), []);
});

test('assess: the files the table names are looked up in the checkout the patrol reads', () => {
  const files = { 'e2e/chat.spec.ts': '', 'scripts/accept.sh': '' };
  const names = ['chat.spec.ts'];
  const repo = { fileText: (file) => files[file], listDir: () => names };
  assert.equal(find(assess(quiet({ repo })), 'journeys'), undefined);
  names.push('new.spec.ts');
  assert.match(find(assess(quiet({ repo })), 'journeys').message, /e2e\/new\.spec\.ts is in no journey's "covered"/);
  names.pop();
  delete files['scripts/accept.sh'];
  assert.match(find(assess(quiet({ repo })), 'journeys').message, /chat, staging: covered by scripts\/accept\.sh, which is not a file/);
});

// --- streaks (--patrol-state) ---

const finding = (key, level = 'act', action = '照旧处理') => ({ key, level, owner: '协调线程', message: `m ${key}`, action });

test('actStreaks: a finding that needs action three days in a row is to be handled another way', () => {
  let state = { waiting: [] };
  const patrol = (today, ...findings) => {
    const result = actStreaks(findings, state, today, cfg.cadence);
    state = { ...state, acts: result.acts };
    return result.findings;
  };
  const idle = finding('stage-lane:A');
  const unhelped = (findings) => find(findings, 'stage-lane:A').action;
  // Day 1 and day 2: as reported. A second run on the same day does not count as another day.
  assert.deepEqual(patrol('2026-12-30', idle), [idle]);
  assert.deepEqual(patrol('2026-12-31', idle), [idle]);
  assert.deepEqual(patrol('2026-12-31', idle), [idle]);
  assert.deepEqual(state.acts, { 'stage-lane:A': { since: '2026-12-30', last: '2026-12-31' } });
  // Day 3, into the next year.
  const third = patrol('2027-01-01', idle, finding('legacy-wip'), finding('commit-mix', 'ok', ''));
  assert.equal(unhelped(third), '照旧处理；已连续 3 天报出：换一种处置、把默认处置写成规则，或删掉这条检查（dev-loop §7）');
  assert.equal(find(third, 'legacy-wip').action, '照旧处理');
  const streak = find(third, 'act-streak');
  assert.deepEqual([streak.level, streak.owner], ['act', '协调线程']);
  assert.match(streak.message, /：stage-lane:A（3 天）$/);
  assert.equal(third.at(-1).key, 'commit-mix'); // still most urgent first
  assert.deepEqual(Object.keys(state.acts), ['stage-lane:A', 'legacy-wip']); // act-streak is not counted itself
  // Handled on day 4: forgotten, and a later one starts over.
  assert.deepEqual(patrol('2027-01-02', finding('stage-lane:A', 'ok', '')).map((f) => f.key), ['stage-lane:A']);
  assert.deepEqual(state.acts, {});
  assert.equal(unhelped(patrol('2027-01-03', idle)), '照旧处理');
  assert.deepEqual(state.acts, { 'stage-lane:A': { since: '2027-01-03', last: '2027-01-03' } });
});

test('actStreaks: a run that could not look does not take a day off what it did not report', () => {
  const acts = {
    'stage-lane:A': { since: '2026-12-20', last: '2026-12-22' },
    'legacy-wip': { since: '2026-12-21', last: '2026-12-22' },
    stale: { since: '2026-12-01', last: '2026-12-19' },
    broken: { since: '2026-12-22' },
  };
  // GitHub could not be read: the lane was not checked, so its days stay; what is reported goes on.
  const blind = actStreaks([finding('legacy-wip'), finding('stage-lanes', 'no-sample', '')], { acts }, '2026-12-23', cfg.cadence);
  assert.deepEqual(blind.acts, {
    'legacy-wip': { since: '2026-12-21', last: '2026-12-23' },
    'stage-lane:A': { since: '2026-12-20', last: '2026-12-22' },
  });
  // The next day it is read again and the lane is still idle: day 5, not day 1.
  const next = actStreaks([finding('stage-lane:A')], { acts: blind.acts }, '2026-12-24', cfg.cadence);
  assert.match(find(next.findings, 'act-streak').message, /：stage-lane:A（5 天）$/);
  // A run that looked at everything and does not report it takes it off.
  assert.deepEqual(actStreaks([finding('legacy-wip')], { acts }, '2026-12-23', cfg.cadence).acts, { 'legacy-wip': { since: '2026-12-21', last: '2026-12-23' } });
});

test('writesActs: only a run with --github about today writes the days back', () => {
  assert.equal(writesActs(['--github', '--patrol-state', 'f']), true);
  assert.equal(writesActs(['--patrol-state', 'f']), false);
  assert.equal(writesActs(['--github', '--patrol-state', 'f', '--now', '2026-12-01T00:00:00Z']), false);
  assert.equal(writesActs(['--github', '--patrol-state', 'f', '--no-write-state']), false);
});

test('actStreaks: what waits on the maintainer is counted but not escalated', () => {
  const acts = { 'host-lag': { since: '2026-12-01', last: '2026-12-22' }, 'workflow:ci.yml': { since: '2026-12-20', last: '2026-12-22' } };
  const { findings, acts: next } = actStreaks([finding('host-lag'), finding('workflow:ci.yml')], { acts }, '2026-12-23', cfg.cadence);
  assert.equal(find(findings, 'host-lag').action, '照旧处理');
  assert.match(find(findings, 'act-streak').message, /：workflow:ci\.yml（4 天）$/);
  assert.deepEqual(next['host-lag'], { since: '2026-12-01', last: '2026-12-23' });
});

test('actStreaks: a state that cannot be read is no-sample and gives nothing to write; bad entries start over', () => {
  for (const state of [null, [], 'x', undefined]) {
    const { findings, acts } = actStreaks([finding('legacy-wip')], state, '2026-12-23', cfg.cadence);
    assert.equal(acts, undefined);
    assert.equal(find(findings, 'act-streak').level, 'no-sample');
    assert.equal(find(findings, 'legacy-wip').action, '照旧处理');
  }
  const acts = { a: { since: 'x' }, b: null, c: { since: '2026-12-24' } };
  const { findings, acts: next } = actStreaks([finding('a'), finding('b'), finding('c'), finding('toString')], { acts }, '2026-12-23', cfg.cadence);
  assert.equal(find(findings, 'act-streak'), undefined);
  assert.deepEqual(new Set(Object.values(next).map((e) => e.since)), new Set(['2026-12-23']));
});

const dir = mkdtempSync(path.join(tmpdir(), 'loop-health-'));
after(() => rmSync(dir, { recursive: true, force: true }));

test('saveActs: keeps the other fields, writes only a change, and never over a file it cannot read', () => {
  const file = path.join(dir, 'patrol.json');
  const text = () => readFileSync(file, 'utf8');
  const waiting = [{ on: '内核作者', what: '遗留 1141 的 PR', since: '2026-12-19T10:34Z' }];
  const acts = { 'legacy-wip': { since: '2026-12-22', last: '2026-12-23' } };
  writeFileSync(file, JSON.stringify({ waiting, note: 'x' }));
  // No findings and none kept: the file stays as the patrol wrote it, byte for byte.
  assert.equal(saveActs(file, {}), false);
  assert.equal(text(), JSON.stringify({ waiting, note: 'x' }));
  assert.equal(saveActs(file, acts), true);
  assert.deepEqual(JSON.parse(text()), { waiting, note: 'x', acts });
  assert.equal(saveActs(file, structuredClone(acts)), false);
  assert.equal(saveActs(file, {}), true); // a finding that is gone leaves the file
  assert.deepEqual(JSON.parse(text()), { waiting, note: 'x', acts: {} });
  for (const broken of ['{ "waiting": [', '[]', 'null', '']) {
    writeFileSync(file, broken);
    assert.equal(saveActs(file, acts), false);
    assert.equal(text(), broken);
  }
  assert.equal(saveActs(path.join(dir, 'none.json'), acts), false);
});

test('median: the middle one, or the mean of the two in the middle', () => {
  assert.equal(median([30, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([10, 9]), 9.5); // by size, not as text
});

/** A merged pull request that was open for `minutes`. NOW is 11-27 06:00: the last 7 days start 11-20 06:00, the 7 before them 11-13 06:00. */
const mergedAt = (number, title, at, minutes = 60) => pull(number, title, { merged_at: at, created_at: new Date(Date.parse(at) - minutes * 60_000).toISOString() });
const FROM_THE_START = staged((s) => (s.stage.since = '2026-11-01'));

test('goal-speed: queue items merged in the window and how long a code pull request was open, on one line', () => {
  const merged = [
    mergedAt(11, 'feat(goal): a (GO19-0)', '2026-11-26T00:00:00Z', 30),
    mergedAt(12, 'fix(kernel): b（遗留 1175）', '2026-11-20T07:00:00Z', 90),
    mergedAt(13, 'feat: named by nobody', '2026-11-25T00:00:00Z', 50),
    mergedAt(14, 'docs(status): record', '2026-11-25T00:00:00Z', 5000), // a record and a release are not code
    mergedAt(15, 'chore(main): release 0.64.0', '2026-11-25T00:00:00Z', 5000),
    mergedAt(16, 'chore: tidy (RS3)', '2026-11-20T05:00:00Z', 200), // an hour before the window
  ];
  const line = (over) => find(withPulls([], merged, { stage: FROM_THE_START, ...over }), 'goal-speed');
  assert.deepEqual([line().level, line().owner], ['ok', '协调线程']);
  assert.equal(line().message, '效率：近 7 天合入 2 个队列项，代码 PR 从开到合入的中位时间 50 分钟（3 个）；前 7 天 1 个，中位 200 分钟（1 个）');
  // An item is merged with the last of the pull requests that did it.
  const two = [...merged, mergedAt(17, 'feat: the rest (RS3)', '2026-11-26T00:00:00Z')];
  assert.match(find(withPulls([], two, { stage: FROM_THE_START }), 'goal-speed').message, /近 7 天合入 3 个队列项.*前 7 天 0 个/);
  // The stage began inside the window compared with: said, because its 0 is not a slow week.
  assert.match(line({ stage: staged((s) => (s.stage.since = '2026-11-20')) }).message, /前 7 天 1 个，阶段 2026-11-20 才开始/);
});

test('goal-speed: what the list does not reach back to is no sample, not 0', () => {
  const merged = [mergedAt(11, 'feat(goal): a (GO19-0)', '2026-11-26T00:00:00Z')];
  const line = (over, pulls = merged) => find(withPulls([], pulls, { stage: FROM_THE_START, ...over }), 'goal-speed');
  const half = line({ mergedPullsReach: Date.parse('2026-11-15T00:00:00Z') });
  assert.equal(half.level, 'ok');
  assert.match(half.message, /近 7 天合入 1 个队列项.*；前 7 天无样本：读到的已关闭 PR 只到 2026-11-15$/);
  assert.equal(line({ mergedPullsReach: Date.parse('2026-11-21T00:00:00Z') }).level, 'no-sample');
  // Recorded in stage.json and not among those read: merged before what was read, so before the window.
  const recorded = staged((s) => ((s.stage.since = '2026-11-01'), (s.lanes.T.queue[0].mergedIn = 5)));
  assert.match(line({ stage: recorded, mergedPullsReach: Date.parse('2026-11-13T00:00:00Z') }).message, /近 7 天合入 1 个队列项.*前 7 天 0 个/);
  assert.match(line({}, []).message, /合入 0 个队列项，代码 PR 从开到合入的中位时间 没有样本/);
  assert.equal(line({ mergedPulls: undefined, mergedPullsUnread: true }).level, 'no-sample');
  assert.equal(find(assess(quiet({ stage: STAGE })), 'goal-speed'), undefined); // not asked for
});

const said = (pull, seat, head, verdict = 'pass', association = 'OWNER') => ({ pull, association, body: `看过了\n<!-- review-verdict seat=${seat} head=${head} verdict=${verdict} -->` });

test('reviewRounds: the heads each seat judged on a pull request, and how many were not its first', () => {
  const rounds = reviewRounds([
    said(7, 'kernel', 'aaaaaaa1'),
    said(7, 'kernel', 'bbbbbbb2'),
    said(7, 'kernel', 'bbbbbbb2222222'), // the same head written longer, or said twice, is one
    said(7, 'kernel', 'ccccccc3', 'block'),
    said(7, 'credentials', 'aaaaaaa1'),
    said(8, 'ux', 'ddddddd4'),
    said(8, 'ux', 'eeeeeee5', 'pass', 'COLLABORATOR'), // not a line the gate counts
    said(NaN, 'ux', 'fffffff6'), // a comment on an issue
    { pull: 9, association: 'OWNER', body: 'no verdict here' },
  ]);
  assert.deepEqual([...rounds], [
    [7, { heads: 4, again: 2, most: 3 }],
    [8, { heads: 1, again: 0, most: 1 }],
  ]);
});

test('review-rounds: how often the seats looked again, beside the days before, on one line', () => {
  const merged = [
    mergedAt(7, 'feat(goal): a', '2026-11-26T00:00:00Z'),
    mergedAt(8, 'fix(web): b', '2026-11-21T00:00:00Z'),
    mergedAt(9, 'docs: no seat', '2026-11-25T00:00:00Z'), // no verdict: not in the count
    mergedAt(10, 'fix(kernel): earlier', '2026-11-15T00:00:00Z'),
  ];
  const rounds = new Map([
    [7, { heads: 4, again: 2, most: 3 }],
    [8, { heads: 1, again: 0, most: 1 }],
    [10, { heads: 5, again: 3, most: 2 }],
    [11, { heads: 9, again: 8, most: 9 }], // still open
  ]);
  const line = (over, pulls = merged) => find(withPulls([], pulls, { reviewRounds: rounds, ...over }), 'review-rounds');
  assert.deepEqual([line().level, line().owner, line().action], ['ok', '协调线程', '']);
  assert.equal(
    line().message,
    '评审轮数：近 7 天合入的 2 个有裁定的 PR，席位一共看了 5 个 head，其中 2 个是换了 head 之后重看（每个 PR 1.0 次），同一席位看到第三个 head 的 PR 1 个；前 7 天 1 个 PR，重看 3 个（每个 PR 3.0 次），第三个 head 的 0 个',
  );
  assert.match(line({}, [merged[3]]).message, /^评审轮数：近 7 天合入的 PR 里没有带裁定的；前 7 天 1 个 PR/);
  assert.match(line({}, [merged[0]]).message, /；前 7 天没有带裁定的$/);
  assert.match(line({ mergedPullsReach: Date.parse('2026-11-15T00:00:00Z') }).message, /；前 7 天无样本：读到的已关闭 PR 只到 2026-11-15$/);
  // What was not read is no sample, never a small number.
  const none = (over) => [line(over).level, line(over).message];
  assert.deepEqual(none({ mergedPullsReach: Date.parse('2026-11-21T00:00:00Z') }), ['no-sample', '评审轮数：读到的已关闭 PR 只到 2026-11-21，不够近 7 天，这次没算']);
  assert.deepEqual(none({ reviewRounds: undefined, noteTopicsUnread: true }), ['no-sample', '评审轮数：读不到 PR 评论，这次没算']);
  assert.deepEqual(none({ noteTopicsTruncated: true }), ['no-sample', '评审轮数：PR 评论没读全，这次没算']);
  assert.deepEqual(none({ mergedPulls: undefined, mergedPullsUnread: true }), ['no-sample', '评审轮数：读不到近来合入的 PR，这次没算']);
  // Without --github nothing is said.
  assert.equal(find(assess(quiet({ stage: STAGE })), 'review-rounds'), undefined);
  assert.equal(line({ reviewRounds: undefined }), undefined);
});

test('goal-done: exits met and input rows whose every task is merged, of all that was promised', () => {
  const promised = (stage) =>
    staged((s) => {
      s.stage.since = '2026-11-01';
      s.inputs = [
        { id: 'one', what: 'a', source: 'x', tasks: ['GO19-0'] },
        { id: 'both', what: 'b', source: 'x', tasks: ['GO19-0', 'RS3'], declined: '其余不做' },
        { id: 'none', what: 'c', source: 'x', declined: '不做' },
      ];
      stage?.(s);
    });
  const line = (merged, over = {}) => find(withPulls([], merged, { stage: promised(), ...over }), 'goal-done');
  const [first, second] = [mergedAt(11, 'feat(goal): a (GO19-0)', '2026-11-18T00:00:00Z'), mergedAt(12, 'feat: b (RS3)', '2026-11-26T00:00:00Z')];
  assert.deepEqual([line([first]).level, line([first]).owner], ['ok', '协调线程']);
  // STAGE has 5 exits, one of them met. A row that is only declined promises nothing.
  assert.equal(line([first]).message, '完成度：阶段答应的 7 行兑现了 2 行（29%）：出口达成 1 / 5，任务全部合入的输入 1 / 2；近 7 天新兑现输入 0 行');
  assert.match(line([first, second]).message, /兑现了 3 行（43%）.*输入 2 \/ 2；近 7 天新兑现输入 1 行$/);
  // How recent is left out where the list does not reach back a window.
  assert.match(line([first, second], { mergedPullsReach: Date.parse('2026-11-21T00:00:00Z') }).message, /输入 2 \/ 2$/);
  assert.equal(line([], { mergedPulls: undefined, mergedPullsUnread: true }).level, 'no-sample');
  assert.equal(line([], { openPulls: undefined, pullsUnread: true }).level, 'no-sample');
  // Without GitHub only what stage.json records counts, and the line says so.
  const recorded = find(assess(quiet({ stage: promised((s) => (s.lanes.A.queue[0].mergedIn = 11)) })), 'goal-done');
  assert.match(recorded.message, /兑现了 2 行.*没有读 GitHub，只按 stage\.json 记下的算$/);
  const alone = find(assess(quiet()), 'goal-done'); // a stage without inputs
  assert.match(alone.message, /答应的 1 行兑现了 0 行（0%）：出口达成 0 \/ 1，任务全部合入的输入 0 \/ 0/);
});

test('goal-quality: P1 and P2 found after the merge, by layer, beside the window before', () => {
  const found = (id, level, layer, day, status = '开放') => `| ${id} | x（发现于 ${layer} ${day}） | ${level} | lane | ${status} |`;
  const history = rows(found(1190, 'P2', '主机', '2026-11-05', '已关闭（#1）'), found(1191, 'P1', '使用', '2026-11-20', '已关闭（#2）'), found(1189, 'P2', '主机', '2026-10-20', '已关闭（#3）'));
  const table = rows(
    found(1192, 'P2', '主机', '2026-11-25'),
    found(1193, 'P2', '评审', '2026-11-25'), // stopped before the merge
    found(1194, 'P3', '主机', '2026-11-25'),
    found(1195, 'P1', 'staging', '2026-11-26'),
    row(1100, '开放', 'P2'), // from before the field
  );
  const line = (over) => find(assess(quiet({ legacy: table, legacyClosed: history, ...over })), 'goal-quality');
  assert.deepEqual([line().level, line().owner], ['ok', '协调线程']);
  assert.equal(line().message, '质量：近 14 天的遗留里，合入之后才发现的 P1、P2 有 3 条（staging 1、主机 1、使用 1）；前 14 天 1 条');
  // The field is younger than a window: the number is of a shorter time, and says so.
  assert.match(line({ legacyClosed: rows(found(1190, 'P2', '主机', '2026-11-05')) }).message, /有 2 条（staging 1、主机 1）；前 14 天没记满，不比$/);
  assert.match(line({ legacyClosed: [] }).message, /；2026-11-25 起才记发现于哪一层，这 14 天没记满$/);
  // An older row filled in afterwards counts, and does not make the days before the field look whole.
  assert.match(line({ legacyClosed: rows(found(1180, 'P2', '主机', '2026-10-20'), found(1181, 'P2', '主机', '2026-11-20')) }).message, /有 3 条（staging 1、主机 2）；2026-11-25 起才记发现于哪一层，这 14 天没记满$/);
  // None escaped, on a table that says where its rows were found, is a real 0.
  assert.match(line({ legacy: rows(found(1193, 'P2', '评审', '2026-11-25')), legacyClosed: [] }).message, /有 0 条；/);
});

test('goal-quality: rows that do not say where they were found give no number', () => {
  const line = (over) => find(assess(quiet({ legacyClosed: [], ...over })), 'goal-quality');
  assert.equal(line().level, 'no-sample');
  assert.match(line().message, /遗留行还没有记发现于哪一层/);
  assert.equal(line({ legacyClosed: rows('| 1180 | x（发现于 主机 2026-11-25） | P2 | lane | 已关闭（#1） |') }).level, 'no-sample'); // only one filled in
  assert.equal(line({ legacy: undefined }).level, 'no-sample');
  assert.equal(line({ legacyClosed: undefined }).level, 'no-sample');
  assert.match(line({ legacyClosed: undefined }).message, /读不到/);
});

/** The report with the ledger `rows`, on a week whose readings are 1 head again per pull request, 60 minutes and no gate missed. */
const withChanges = (rowsOf, over = {}) =>
  withPulls([], [mergedAt(7, 'feat(goal): a', '2026-11-26T00:00:00Z')], {
    reviewRounds: new Map([[7, { heads: 2, again: 1, most: 2 }]]),
    mergeGate: { days: 7, merged: [{ number: 7, title: 'x', head: 'abcdef1234', then: 'success', now: 'success' }] },
    changes: changesOf(...rowsOf),
    processMerges: [],
    ...over,
  });
const merge = (pr, over = {}) => ({ sha: `${pr}aaaaaaaaaaa`, at: '2026-11-25T00:00:00.000Z', pr, files: ['docs/state/loop.json'], loosened: [], ...over });

test('loop-changes: what waits for its look back is listed with its day, and not judged before it', () => {
  const findings = withChanges([{ ...CHANGE, evaluateAfter: { date: '2026-11-28', minSamples: 1 } }]);
  assert.equal(find(findings, 'loop-change:LC-001'), undefined);
  const f = find(findings, 'loop-changes');
  assert.deepEqual([f.level, f.message], ['ok', '流程改动账本：1 项，0 项有了结论；等回看的：LC-001（#50，2026-11-28）']);
});

test('loop-changes: on the day the readings of this report give the conclusion, and what to do with it', () => {
  const of = (over = {}, row = {}) => find(withChanges([{ ...CHANGE, ...row }], over), 'loop-change:LC-001');
  const kept = of();
  assert.deepEqual([kept.level, kept.owner], ['act', '协调线程']);
  assert.match(kept.message, /LC-001（#50，2026-11-27）到了回看的日子，结论 kept：席位少看一遍；每个 PR 重看的 head 数 3 → 1（预期降，达到）；护栏 .*60（线 90，没过线）；护栏 .* 0（线 1，没过线）；样本 1（至少 1）/);
  assert.match(kept.action, /^留下：.*state 改成 kept/);

  const back = of({ reviewRounds: new Map([[7, { heads: 4, again: 3, most: 4 }]]) });
  assert.match(back.message, /结论 reverted/);
  assert.match(back.action, /^撤回（revert #50）：开撤回 PR/);
  // A gate missed counts whether the verdicts came later or not.
  const missed = (now) => ({ number: 8, title: 'x', head: 'abcdef1234', then: 'pending', now });
  assert.match(of({ mergeGate: { days: 7, merged: [missed('success'), missed('pending')] } }).message, /结论 reverted.* 2（线 1，变差）/);

  const few = { evaluateAfter: { date: '2026-11-27', minSamples: 2 } };
  assert.match(of({}, few).message, /结论 inconclusive/);
  assert.match(of({}, few).action, /延一次/);
  const review = { on: '2026-11-20', said: '样本不够' };
  assert.match(of({}, { ...few, state: 'inconclusive', review }).action, /已经延过一次：由你定留还是撤/);
  assert.equal(of({}, { state: 'kept', review }), undefined); // concluded
});

test('loop-changes: a reading that was not read is no conclusion', () => {
  for (const over of [{ mergeGate: undefined, mergeGateUnread: true }, { mergedPulls: undefined, mergedPullsUnread: true }, { mergeGate: undefined }]) {
    const f = find(withChanges([CHANGE], over), 'loop-change:LC-001');
    assert.deepEqual([f.level, f.action], ['no-sample', '']);
    assert.match(f.message, /这次下不了结论.*读不到/);
  }
});

const USAGE = ['2026-11-24', '2026-11-25', '2026-11-26']
  .map((day, i) => JSON.stringify({ at: `${day}T10:00Z`, role: 'seat:pi', session: 's1', since: '2026-11-23T10:00Z', model: 'm', effort: 'high', cache_read: 1000 * (i + 1), cache_write: 0, input: 0, output: 0, context_used: 5 }))
  .join('\n');
test('loop-changes: every reading a row can name is one this report gives numbers for', () => {
  const found = '| 1190 | x（发现于 主机 2026-11-25） | P2 | lane | 开放 |';
  const findings = withChanges([CHANGE], { ciMinutes: [60, 50], legacy: rows(found), usageSnapshots: USAGE, verdictTimes: [{ seat: 'pi', at: '2026-11-25T12:00:00Z' }] });
  const given = (reading) => findings.find((f) => f.key === reading)?.values ?? {};
  for (const [reading, fields] of Object.entries(READINGS).filter(([r]) => r !== 'loop-changes')) {
    assert.deepEqual(Object.keys(given(reading)).sort(), [...Object.keys(fields), 'samples'].sort(), reading);
  }
  // The ledger's own reading is not a finding with values: a row that names it is judged by it.
  const own = (limit) => ({
    ...CHANGE,
    id: 'LC-002',
    pr: 52,
    expects: [{ reading: 'loop-changes', field: 'concluded', baseline: 0, direction: 'up' }],
    guardrails: [{ reading: 'loop-changes', field: 'missing', limit }],
  });
  const done = { ...CHANGE, state: 'kept', review: { on: '2026-11-27', said: 'x' } };
  const of = (...args) => find(withChanges(...args), 'loop-change:LC-002').message;
  assert.match(of([done, own(0)]), /结论 kept.*0 → 1（预期升，达到）.* 0（线 0，没过线）；样本 2/);
  assert.match(of([CHANGE, own(0)]), /结论 reverted.*0 → 0（预期升，落空）/); // nothing was concluded yet
  assert.match(of([done, own(0)], { processMerges: [merge(60)] }), /结论 reverted.* 1（线 0，变差）/);
  const today = merge(60, { at: new Date(NOW - 3_600_000).toISOString() }); // no batch of records since
  assert.match(of([done, own(0)], { processMerges: [today] }), /结论 kept/);
  assert.match(of([done, own(0)], { processMerges: undefined }), /读不到 loop-changes/);
});

test('loop-change-missing: a merge that changed the loop and is not in the ledger is asked for, one that is listed or older is not', () => {
  const of = (...processMerges) => find(withChanges([CHANGE], { processMerges }), 'loop-change-missing');
  assert.equal(of(), undefined);
  const f = of(merge(60, { files: ['docs/state/loop.json', 'scripts/pr-gate.mjs'] }), merge(undefined, { sha: '123456789abc' }));
  assert.deepEqual([f.level, f.owner], ['act', '合并线程']);
  assert.match(f.message, /2 个 PR .*没有：#60（loop\.json、pr-gate\.mjs）、12345678（loop\.json）$/);
  assert.equal(of(merge(50), merge(51)), undefined); // a row, and withoutRow
  assert.equal(of(merge(60, { files: [] })), undefined); // nothing of it was a change to the loop
  assert.equal(of(merge(60, { at: '2026-11-19T23:59:00.000Z' })), undefined); // before the ledger
  const unread = find(withChanges([CHANGE], { processMerges: undefined }), 'loop-change-missing');
  assert.equal(unread.level, 'no-sample');
});

test('gate-loosened: a merge that made a gate looser is named every time, with who allowed it', () => {
  const loosened = ['docs/state/loop.json: guards is no longer a required check'];
  const of = (m) => find(withChanges([CHANGE], { processMerges: [m] }), `gate-loosened:#${m.pr}`);
  assert.equal(of(merge(50)), undefined);
  assert.equal(of(merge(50, { loosened })).level, 'watch');
  assert.match(of(merge(50, { loosened })).message, /批准：维护者 2026-11-13）：docs\/state\/loop\.json: guards/);
  assert.match(of(merge(51, { loosened })).message, /批准：账本里没有写/);
  assert.equal(of(merge(51, { loosened, at: '2026-11-19T00:00:00.000Z' })), undefined);
});

test('loop-changes: a ledger that is broken or missing is said, not passed over', () => {
  const of = (over) => find(withChanges([CHANGE], over), 'loop-changes');
  assert.equal(of({ changes: undefined }).level, 'watch');
  assert.deepEqual([of({ changes: { ...changesOf(CHANGE), schema: 2 } }).level, of({ changes: undefined, changesUnreadable: 'Unexpected token' }).level], ['act', 'act']);
});

test('processFiles: records and lines that only register a check say nothing about the loop', () => {
  const of = (file, { patch = '', sides = ['{}', '{}'] } = {}) => processFiles([file], { patch: () => patch, sides: () => sides }).length === 1;
  const loop = (o) => JSON.stringify({ host: { version: 'v1' }, release: {}, cadence: { days: 1 }, ...o });
  assert.equal(of('docs/state/loop.json', { sides: [loop(), loop({ host: { version: 'v2' }, release: { freeze: {} } })] }), false);
  assert.equal(of('docs/state/loop.json', { sides: [loop(), loop({ host: { version: 'v2' }, cadence: { days: 2 } })] }), true);
  assert.equal(of('.github/workflows/ci.yml', { patch: '@@ -1 +1,2 @@\n a\n+          scripts/x.test.mjs' }), false);
  assert.equal(of('.github/workflows/ci.yml', { patch: '@@ -1 +1,2 @@\n a\n+        if: false' }), true);
  assert.equal(of('.github/workflows/staging.yml'), false);
  for (const file of ['.github/workflows/e2e.yml', 'scripts/pr-gate.mjs', 'docs/runbooks/dev-loop.md', 'docs/state/review-map.json']) assert.equal(of(file), true, file);
});

test('ci-minutes: how long the jobs ran that CI can leave out; the others, skipped ones and other apps do not count', () => {
  const check = (name, minutes, conclusion = 'success', slug = 'github-actions') => ({
    name,
    conclusion,
    app: { slug },
    started_at: '2026-11-26T10:00:00Z',
    completed_at: new Date(Date.parse('2026-11-26T10:00:00Z') + minutes * 60_000).toISOString(),
  });
  const checks = [check('quality', 4), check('test-kernel (1)', 10), check('test-kernel (2)', 9.5), check('web-e2e-part', 8, 'skipped'), check('quality', 3, 'success', 'other'), check('write-review-status', 1), check('test', 1)];
  assert.equal(jobMinutes(checks, ['quality', 'test-kernel', 'web-e2e-part']), 23.5);
  const line = (over) => find(assess(quiet(over)), 'ci-minutes');
  assert.match(line({ ciMinutes: [60, 50, 47] }).message, /3 个代码 PR，合入的 head 上可按改动选跑的作业平均跑了 52\.3 分钟/);
  assert.deepEqual(line({ ciMinutes: [] }).values, { samples: 0, 'per-pull': undefined });
  assert.equal(line({ ciMinutesUnread: true }).level, 'no-sample');
  assert.equal(line({}), undefined);
});

test('usage: what was merged and judged between the two snapshots is what the tokens are divided by', () => {
  const verdictTimes = ['2026-11-24T10:00:00Z', '2026-11-24T10:01:00Z', '2026-11-26T10:00:00Z', '2026-11-26T10:01:00Z'].map((at) => ({ seat: 'pi', at }));
  const of = (key, over) => find(withChanges([CHANGE], { usageSnapshots: USAGE, verdictTimes, ...over }), key);
  assert.deepEqual(of('usage-verdict').values, { samples: 2, tokens: 1000 });
  assert.equal(of('usage-verdict', { noteTopicsTruncated: true }).level, 'no-sample');
  assert.equal(of('usage-item', { mergedPulls: undefined }).level, 'no-sample');
  assert.equal(of('usage-item', { mergedPullsReach: Date.parse('2026-11-26T00:00:00Z') }).level, 'no-sample'); // the list begins after the first snapshot
  assert.equal(of('usage', { usageSnapshots: null }).level, 'no-sample');
  assert.equal(of('usage-item', { usageSnapshots: undefined }), undefined); // not asked for
});

test('stage-scope: work that comes back claims its standing id', () => {
  const pull = (number, body) => ({ number, title: 'fix(ci): x', body, user: { type: 'User' } });
  const open = [pull(70, '认领：weekly-maintenance'), pull(71, '认领：deps-security'), pull(72, '认领：something-else')];
  const of = (standingWork) => assess(quiet({ openPulls: open, cfg: { ...cfg, standingWork } })).filter((f) => f.key.startsWith('stage-scope:')).map((f) => f.key);
  assert.deepEqual(of(['weekly-maintenance', 'deps-security']), ['stage-scope:72']);
  assert.deepEqual(of(undefined), ['stage-scope:70', 'stage-scope:71', 'stage-scope:72']);
});

test('saveReadings: a day has one entry, the days stay in order, and a file that is something else is left alone', () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'readings-')), 'readings.json');
  const findings = (samples) => [{ key: 'goal-speed', values: { samples, minutes: undefined } }, { key: 'merged-without-review-gate:9', values: { pulls: 1 } }, { key: 'docs' }];
  saveReadings(file, '2026-11-27', findings(1));
  saveReadings(file, '2026-11-26', findings(2));
  saveReadings(file, '2026-11-27', findings(3));
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(read(), [
    { day: '2026-11-26', readings: { 'goal-speed': { samples: 2 }, 'merged-without-review-gate': { pulls: 1 } } },
    { day: '2026-11-27', readings: { 'goal-speed': { samples: 3 }, 'merged-without-review-gate': { pulls: 1 } } },
  ]);
  for (const other of ['{"acts":{}}', '[1]', 'not json']) {
    writeFileSync(file, other);
    assert.throws(() => saveReadings(file, '2026-11-28', findings(1)));
    assert.equal(readFileSync(file, 'utf8'), other);
  }
});
