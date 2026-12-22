// Unit tests for scripts/loop-health.mjs's assessment. Fixtures only: the report reads the real
// repository when a patrol runs it, not here.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseLegacyTable } from './guards/loop-ledger.mjs';
import {
  archivableNotes,
  assess,
  claimedDrafts,
  commitMix,
  hasCountedVerdict,
  hostWaitingPastUpgrade,
  legacyCounts,
  legacyFlow,
  outsidePulls,
  ownerSeatsWaiting,
  parkedAges,
  redWorkflows,
  registeredTopics,
  releasesAhead,
  render,
  renderTopics,
  repeatedTopics,
  reviewNoteTopics,
  stalledClaims,
  waitingAges,
} from './loop-health.mjs';

const rows = (...lines) => parseLegacyTable(['## 4. 遗留清单', ...lines, '## 5. 更新规则'].join('\n'));
const row = (id, status, level = 'P3') => `| ${id} | item | ${level} | lane | ${status} |`;

const cfg = {
  schema: 1,
  host: { version: 'v0.63.0', appliedOn: '2026-11-06' },
  cadence: { hostLagRemindReleases: 3, hostLagRemindDays: 14, recordCommitShareMax: 0.25, stalePrDays: 3, reviewNoteWindowDays: 30 },
  docBudgets: { 'docs/STATUS.md': { ceiling: 1000, target: 500 } },
  legacy: { tierRequiredFromId: 821, inStageWipCap: 2, weeklyNewP3Soft: 2, parkedExpiryDays: 30, grandfathered: {} },
};
const NOW = Date.parse('2026-11-27T06:00:00Z');
const tag = (name, date = '2026-11-20') => ({ name, date });

/** A quiet week: host on the latest tag, documents under target, nothing new registered. */
function quiet(overrides = {}) {
  const legacy = rows(row(900, '开放（挂起 2026-11-20：只是排版）'));
  return {
    cfg,
    now: NOW,
    tags: [tag('v0.62.0'), tag('v0.63.0')],
    sizes: { 'docs/STATUS.md': 400 },
    legacy,
    legacyWeekAgo: legacy,
    subjects: ['feat(kernel): a', 'fix(web): b', 'fix(kernel): c', 'docs(status): d'],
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
  assert.match(render(findings), /合计：该处理 0，无样本 0，留意 0，正常 5/);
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
  const findings = assess(quiet({ tags: [], legacyWeekAgo: undefined, subjects: undefined, sizes: {} }));
  for (const key of ['host-lag', 'legacy-flow', 'commit-mix', 'doc:docs/STATUS.md']) {
    assert.equal(find(findings, key).level, 'no-sample', key);
  }
  assert.equal(find(assess(quiet({ legacy: undefined })), 'legacy').level, 'no-sample');
  assert.equal(find(assess(quiet({ subjects: [] })), 'commit-mix').level, 'no-sample');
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
  const flow = find(findings, 'legacy-flow'); // 3 new P3 against a soft limit of 2
  assert.equal(flow.level, 'act');
  assert.match(flow.message, /新登记且仍开放 4 条（P3 3），关闭 0 条，净 \+4/);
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

test('assess: record-only commits over the share are watched', () => {
  const findings = assess(quiet({ subjects: ['docs(status): a', 'docs(status): b', 'fix: c'] }));
  assert.equal(find(findings, 'commit-mix').level, 'watch');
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

test('ownerSeatsWaiting: a console-lane PR waits for every owner-held seat without an owner pass on this head', () => {
  const head = 'abcdef1234567890';
  const v = (seat, association, at = head.slice(0, 8), verdict = 'pass') => ({
    body: `<!-- review-verdict seat=${seat} head=${at} verdict=${verdict} -->`,
    association,
  });
  const base = { seats: ['credentials', 'host-ci', 'ux'], delegable: ['ux'], covers: (at) => head.startsWith(at) };
  // Its own lines pass ux only; credentials and host-ci wait for the owner.
  assert.deepEqual(ownerSeatsWaiting({ ...base, comments: [v('ux', 'COLLABORATOR'), v('credentials', 'COLLABORATOR')] }), ['credentials', 'host-ci']);
  // An owner pass on this head clears a seat; one on an older head or a block does not.
  assert.deepEqual(ownerSeatsWaiting({ ...base, comments: [v('credentials', 'OWNER'), v('host-ci', 'OWNER', '1111111')] }), ['host-ci']);
  assert.deepEqual(ownerSeatsWaiting({ ...base, comments: [v('credentials', 'OWNER', undefined, 'block'), v('host-ci', 'OWNER')] }), ['credentials']);
});

test('assess: a console-lane PR waiting for owner-held seats is the coordinator\'s to route', () => {
  const laneWaits = [{ number: 9, title: 'feat(web): x', head: 'abcdef1234567890', seats: ['credentials', 'host-ci'] }];
  const f = find(assess(quiet({ laneWaits })), 'lane-seat:9');
  assert.equal(f.level, 'act');
  assert.match(f.message, /控制台车道的 #9 已转 ready，等主线车道的席位：credentials、host-ci（head abcdef12）/);
  assert.equal(find(assess(quiet()), 'lane-seat:9'), undefined);
  assert.equal(find(assess(quiet({ laneWaitsUnread: true })), 'lane-seats').level, 'no-sample');
});

test('assess: while the console lane is paused its open PRs are one watch line, not one dispatch each', () => {
  const lanePaused = { since: '2026-12-04', pulls: [{ number: 1659, draft: false }, { number: 1661, draft: true }, { number: 1660, draft: false }] };
  const f = find(assess(quiet({ lanePaused })), 'lane-paused');
  assert.equal(f.level, 'watch');
  assert.match(f.message, /控制台车道暂停（自 2026-12-04），协作者账户还开着 3 个 PR，由主线车道接手：ready #1659 #1660；draft #1661/);
  assert.match(f.action, /自己找席位/);
  const onlyDrafts = find(assess(quiet({ lanePaused: { since: '2026-12-04', pulls: [{ number: 1661, draft: true }] } })), 'lane-paused');
  assert.match(onlyDrafts.message, /ready 无；draft #1661/);
  const empty = find(assess(quiet({ lanePaused: { since: '2026-12-04', pulls: [] } })), 'lane-paused');
  assert.equal(empty.level, 'ok');
  assert.match(empty.message, /协作者账户没有开着的 PR/);
  assert.equal(find(assess(quiet()), 'lane-paused'), undefined);
});

test('assess: a console-lane PR merged without an owner-held seat is found afterwards', () => {
  const laneMerged = { days: 7, audited: 2, missing: [{ number: 11, title: 'feat(web): y', head: '1234567890abcdef', seats: ['credentials'] }] };
  const f = find(assess(quiet({ laneMerged })), 'lane-merged:11');
  assert.equal(f.level, 'act');
  assert.match(f.message, /控制台车道合入的 #11 缺主线车道席位的裁定：credentials（合入的 head 12345678）/);
  const clean = find(assess(quiet({ laneMerged: { days: 7, audited: 3, missing: [] } })), 'lane-merged');
  assert.equal(clean.level, 'ok');
  assert.match(clean.message, /近 7 天控制台车道合入 3 个 PR，都有主线车道席位的裁定/);
  const none = find(assess(quiet({ laneMerged: { days: 7, audited: 0, missing: [] } })), 'lane-merged');
  assert.equal(none.level, 'ok');
  assert.match(none.message, /近 7 天控制台车道没有合入的 PR/);
  assert.equal(find(assess(quiet()), 'lane-merged'), undefined);
  assert.equal(find(assess(quiet({ laneMergedUnread: true })), 'lane-merged').level, 'no-sample');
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

test('hasCountedVerdict: what pr-gate would count; a collaborator’s line only for a delegable seat', () => {
  const line = (seat) => `<!-- review-verdict seat=${seat} head=abcdef12 verdict=block -->`;
  assert.equal(hasCountedVerdict([{ body: line('docs'), association: 'OWNER' }], ['ux']), true);
  assert.equal(hasCountedVerdict([{ body: line('ux'), association: 'COLLABORATOR' }], ['ux']), true);
  assert.equal(hasCountedVerdict([{ body: line('docs'), association: 'COLLABORATOR' }], ['ux']), false);
  assert.equal(hasCountedVerdict([{ body: '看过了', association: 'OWNER' }], ['ux']), false);
});

test('assess: an outside pull request with no verdict is the coordinator’s, whatever the lane’s state', () => {
  const outside = [{ number: 1841, association: 'COLLABORATOR', hours: 30 }];
  const lanePaused = { since: '2026-12-04', pulls: [{ number: 1841, draft: true }] };
  const f = find(assess(quiet({ outsidePulls: outside, lanePaused })), 'outside:1841');
  assert.equal(f.level, 'act');
  assert.match(f.message, /非维护者账户（COLLABORATOR）的 #1841 开了 30 小时，还没有任何评审裁定/);
  // Already listed as waiting for seats: not listed twice.
  const laneWaits = [{ number: 1841, title: 't', head: 'abcdef1234567890', seats: ['kernel'] }];
  assert.equal(find(assess(quiet({ outsidePulls: outside, laneWaits })), 'outside:1841'), undefined);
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
  assert.equal(find(findings, 'waiting:0').level, 'act');
  assert.match(find(findings, 'waiting:0').message, /等「内核作者」已 48 小时（2026-11-25T06:00:00Z 起）：遗留 1141 的 PR/);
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

test('loop.json declares what the patrol compares GitHub against', () => {
  const state = JSON.parse(readFileSync(new URL('../docs/state/loop.json', import.meta.url), 'utf8'));
  assert.ok(Number.isInteger(state.cadence.unattendedHours) && state.cadence.unattendedHours > 0);
  assert.equal(state.repository.visibility, 'public');
  assert.ok(state.repository.requiredChecks.length > 0);
});
