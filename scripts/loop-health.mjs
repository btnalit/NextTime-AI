#!/usr/bin/env node
// scripts/loop-health.mjs — the development loop's patrol report (docs/runbooks/dev-loop.md §7).
//
// The coordinator has no clock of its own: it acts when a message wakes it. This script is what a
// scheduled patrol runs, so that a deviation is found by a deterministic check and comes with the
// role that owns the next step, instead of being noticed by the maintainer. It reads the checkout
// (docs/state/loop.json, docs/STATUS.md §4, git history and tags) and, when asked, GitHub and the
// project's shared folder. It changes nothing.
//
//   node scripts/loop-health.mjs [--json] [--strict] [--now <ISO time>]
//                                [--github] [--memory-index <file>] [--project-files <dir>]
//   node scripts/loop-health.mjs --topics [--now <ISO time>]
//
//   --github          also list open pull requests that went quiet, the console lane's ready pull
//                     requests still waiting for a seat only the owner holds (dev-loop §2.1; while
//                     loop.json pauses the lane, only which of its PRs are still open), the
//                     console lane's merged pull requests that went in without those seats, and
//                     topic words of optional review suggestions that came up on a second pull
//                     request without being registered (needs `gh`)
//   --topics          only list the topic words in use: those in recent PR comments and those a
//                     ledger row already carries, so a reviewer reuses a word instead of coining one
//   --memory-index    also check the project memory index against its 12 KB limit
//   --project-files   also list acceptance notes of released pull requests still waiting to be
//                     archived, and host-upgrade prompts written for an older tag
//   --strict          exit 1 when a finding needs action (the report itself always prints)
//
// Each finding is one of: ok / watch / act / no-sample. A check that could not read its sample
// (a shallow clone without history, no tags) says no-sample; it never reports ok.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  STATUS,
  STATUS_HISTORY,
  compareVersions,
  fileSize,
  git,
  isOpenRow,
  isReleaseBlocker,
  isUntriaged,
  parkedSince,
  parseLegacyTable,
  readLoopState,
  readRepoFile,
  rowState,
  rowTier,
} from './guards/loop-ledger.mjs';
import { baseMergeTester, compareCommits, countsFor, latestVerdicts, trustedBodies, verdictCovers } from './pr-gate.mjs';
import { REVIEW_MAP, prLabels, pullFiles, route } from './review-route.mjs';

const DAY = 86_400_000;
const MEMORY_INDEX_LIMIT = 12 * 1024;
// --deepen=1 takes the commit just before the oldest one --shallow-since kept: when no commit landed in the
// first days of the window (a stalled main), that commit is the only one from before the window.
const DEEPEN = 'git fetch --shallow-since=<8 天前的日期> origin main && git fetch --deepen=1 origin main';
const daysBetween = (from, to) => Math.floor((to - from) / DAY);
const kb = (bytes) => `${Math.round(bytes / 1024)} KB`;

// A parked row that ran out its days without the same kind of problem coming back leaves the
// table closed as not to be done (docs/runbooks/dev-loop.md §4 item 7). Its topic word no longer
// holds back the second-occurrence check: if the topic comes up again, it is registered anew.
const EXPIRED_CLOSE = '关闭（不做：挂起到期';

// An optional review suggestion stays in the PR comment that made it, with a line that names its
// topic (docs/runbooks/dev-loop.md §4):
//   <!-- review-note topic=<主题词> -->
// It is registered only when the same topic comes up on a second pull request. A ledger row that
// took a topic in says so with `topic=<主题词>` in its text.
const TOPIC_WORD = '[\\p{L}\\p{N}][\\p{L}\\p{N}_-]{0,39}';
const REVIEW_NOTE = new RegExp(`<!--\\s*review-note\\s+topic=(${TOPIC_WORD})\\s*-->`, 'gu');
const ROW_TOPIC = new RegExp(`topic=(${TOPIC_WORD})`, 'gu');
// The repository is public: only its owner, members and collaborators write notes that count
// (the same rule pr-gate applies to verdict lines).
const TRUSTED_ASSOCIATIONS = ['OWNER', 'MEMBER', 'COLLABORATOR'];
const topicKey = (word) => word.normalize('NFC').toLowerCase();
// Pages of 100 read from each comment listing before the patrol stops and says so.
const NOTE_PAGE_CAP = 50;

/**
 * Topic words of the review notes in `comments` (`[{ pull, association, body }]`), each with the
 * pull requests it was written on: `[{ topic, pulls }]`, most pull requests first.
 */
export function reviewNoteTopics(comments) {
  const byTopic = new Map();
  for (const c of comments) {
    if (!TRUSTED_ASSOCIATIONS.includes(c.association) || !Number.isInteger(c.pull)) continue;
    for (const m of (c.body ?? '').matchAll(REVIEW_NOTE)) {
      const topic = topicKey(m[1]);
      if (!byTopic.has(topic)) byTopic.set(topic, new Set());
      byTopic.get(topic).add(c.pull);
    }
  }
  return [...byTopic]
    .map(([topic, pulls]) => ({ topic, pulls: [...pulls].sort((a, b) => a - b) }))
    .sort((a, b) => b.pulls.length - a.pulls.length || a.topic.localeCompare(b.topic));
}

/**
 * Topic words that a ledger row already carries, read from the text of the ledger documents. A row
 * closed because its parked days ran out does not count: its topic may be registered again.
 */
export function registeredTopics(...texts) {
  const out = new Set();
  for (const text of texts) {
    for (const line of (text ?? '').split('\n')) {
      if (line.includes(EXPIRED_CLOSE)) continue;
      for (const m of line.matchAll(ROW_TOPIC)) out.add(topicKey(m[1]));
    }
  }
  return out;
}

/** Topics written on two or more pull requests that no ledger row carries yet. */
export function repeatedTopics(topics, registered) {
  return topics.filter((t) => t.pulls.length >= 2 && !registered.has(t.topic));
}

/** Counts of the rows that are still open work, by level and by P3 tier. */
export function legacyCounts(rows) {
  const open = rows.filter(isOpenRow);
  const level = (l) => open.filter((r) => r.level === l).length;
  const p3 = open.filter((r) => r.level === 'P3');
  return {
    open: open.length,
    p1: level('P1'),
    p2: level('P2'),
    p3: p3.length,
    inStage: p3.filter((r) => rowTier(r.status) === 'in_stage').length,
    parked: p3.filter((r) => rowTier(r.status) === 'parked').length,
    untriaged: p3.filter((r) => isUntriaged(r.status)).map((r) => r.id),
    closedInTable: rows.filter((r) => rowState(r.status) === 'closed').length,
    blockers: rows.filter(isReleaseBlocker).map((r) => r.id),
  };
}

/**
 * Open P3 rows parked by a decision (not 「待分档」), split by their date. Rows that ran out their
 * `days` are handled in one batch every Monday (UTC): `expired` are those a Monday has come round
 * for since they ran out, today included; `waiting` those that ran out after the last Monday (both
 * `[{ id, since }]`, oldest first). `undated` are the ids of those that do not say since when
 * (dev-loop.md §4 item 7).
 */
export function parkedAges(rows, now, days) {
  const parked = rows.filter((r) => isOpenRow(r) && r.level === 'P3' && rowTier(r.status) === 'parked' && !isUntriaged(r.status));
  const sinceMonday = (new Date(now).getUTCDay() + 6) % 7;
  const expired = [];
  const waiting = [];
  const undated = [];
  for (const r of parked) {
    const since = parkedSince(r.status);
    if (since === undefined) {
      undated.push(r.id);
      continue;
    }
    const overdue = daysBetween(Date.parse(`${since}T00:00:00Z`), now) - days;
    if (overdue >= sinceMonday) expired.push({ id: r.id, since });
    else if (overdue >= 0) waiting.push({ id: r.id, since });
  }
  for (const list of [expired, waiting]) list.sort((a, b) => a.since.localeCompare(b.since) || a.id - b.id);
  return { expired, waiting, undated };
}

/**
 * Flow of open rows between two readings of the table. `closed` is exact for rows open in the
 * base; `registered` counts rows that are open now and were not open then, so a row registered
 * and closed inside the window is in neither (it does not change the net).
 */
export function legacyFlow(baseRows, headRows) {
  const openIds = (rows) => new Set(rows.filter(isOpenRow).map((r) => r.id));
  const [base, head] = [openIds(baseRows), openIds(headRows)];
  const registered = headRows.filter((r) => head.has(r.id) && !base.has(r.id));
  return {
    closed: [...base].filter((id) => !head.has(id)).length,
    registered: registered.length,
    registeredP3: registered.filter((r) => r.level === 'P3').length,
    net: head.size - base.size,
  };
}

/** Share of commit subjects that only record: `docs…` of the Conventional Commits type. */
export function commitMix(subjects) {
  const type = (s) => /^([a-z]+)(\([^)]*\))?!?:/.exec(s)?.[1];
  const docs = subjects.filter((s) => type(s) === 'docs').length;
  return {
    total: subjects.length,
    docs,
    status: subjects.filter((s) => /^docs\(status\)/.test(s)).length,
    share: subjects.length === 0 ? undefined : docs / subjects.length,
  };
}

/** Release tags newer than the host's, oldest first. `tags` is `[{ name, date }]`. */
export function releasesAhead(tags, hostVersion) {
  return tags
    .filter((t) => compareVersions(t.name, hostVersion) > 0)
    .sort((a, b) => compareVersions(a.name, b.name));
}

/**
 * The seats a pull request by someone other than the owner lacks from the owner's lane: each seat
 * its route requires that is not in `delegableSeats` and whose latest counted verdict is not a
 * `pass` that `covers(verdictHead)` the head. `comments` are trustedBodies' entries. For an open
 * PR the patrol passes a head-prefix test (pr-gate is the exact check; this only says whom to send
 * the link to); for a merged one, pr-gate's own verdictCovers.
 */
export function ownerSeatsWaiting({ seats, comments, delegable, covers }) {
  const verdicts = latestVerdicts(comments, (seat, entry) => countsFor(seat, entry, delegable));
  return seats.filter((seat) => {
    if (delegable.includes(seat)) return false;
    const v = verdicts.get(seat);
    return !(v && v.verdict === 'pass' && covers(v.head));
  });
}

/**
 * The report: `[{ key, level, owner, message, action }]`, most urgent first. `input` holds what
 * `collect` read; a part that could not be read is undefined and becomes a no-sample finding.
 */
export function assess(input) {
  const { cfg, now } = input;
  const findings = [];
  const add = (key, level, owner, message, action = '') => findings.push({ key, level, owner, message, action });

  // 1. Released but not on the host: the loop ends at the host, not at the tag.
  if (input.tags === undefined || input.tags.length === 0) {
    add('host-lag', 'no-sample', '协调线程', '读不到发布 tag（浅克隆？先 git fetch --tags）');
  } else {
    const ahead = releasesAhead(input.tags, cfg.host.version);
    const days = daysBetween(Date.parse(cfg.host.appliedOn), now);
    const latest = ahead.at(-1)?.name ?? cfg.host.version;
    const late = ahead.length >= cfg.cadence.hostLagRemindReleases || (ahead.length > 0 && days >= cfg.cadence.hostLagRemindDays);
    add(
      'host-lag',
      late ? 'act' : 'ok',
      '协调线程',
      `主机在 ${cfg.host.version}（${cfg.host.appliedOn} 起，${days} 天），之后已发 ${ahead.length} 个版本，最新 ${latest}`,
      late
        ? `确认现行升级简报是给 ${latest} 的（node scripts/host-upgrade-brief.mjs --from ${cfg.host.version} --to ${latest}）、staging 演练是绿的，然后提醒维护者一次；升不升由维护者决定`
        : '',
    );
  }

  // 2. Hot documents against their budgets.
  for (const [file, budget] of Object.entries(cfg.docBudgets)) {
    const size = input.sizes[file];
    if (size === undefined) {
      add(`doc:${file}`, 'no-sample', '合并线程', `${file} 不存在`);
      continue;
    }
    const near = size > budget.ceiling * 0.95;
    add(
      `doc:${file}`,
      near ? 'act' : size > budget.target ? 'watch' : 'ok',
      '合并线程',
      `${file} ${kb(size)}（上限 ${kb(budget.ceiling)}，目标 ${kb(budget.target)}）`,
      near ? '离上限不到 5%：先把已完成的内容移到归档（dev-loop.md §6），再写新的' : '',
    );
  }

  // 3. Legacy: what is open, and whether the review loop registers more than it closes.
  if (input.legacy === undefined) {
    add('legacy', 'no-sample', '合并线程', `${STATUS} 的遗留表读不出来`);
  } else {
    const c = legacyCounts(input.legacy);
    add(
      'legacy-open',
      c.p1 > 0 ? 'act' : 'ok',
      '协调线程',
      `开放遗留 ${c.open} 条：P1 ${c.p1}、P2 ${c.p2}、P3 ${c.p3}（阶段内处理 ${c.inStage}、挂起 ${c.parked}）`,
      c.p1 > 0 ? '有开放的 P1：排到所有新功能之前' : '',
    );
    if (c.inStage > cfg.legacy.inStageWipCap) {
      add(
        'legacy-wip',
        'act',
        '协调线程',
        `「阶段内处理」档 ${c.inStage} 条，超过上限 ${cfg.legacy.inStageWipCap}`,
        '重新分档：留下用户可见的错误与削弱不变量、隔离、凭据路径、审计的，其余改挂起并写理由',
      );
    }
    if (c.untriaged.length > 0) {
      add('legacy-untriaged', 'act', '协调线程', `${c.untriaged.length} 条遗留写着「待分档」：${c.untriaged.join('、')}`, '定成「阶段内处理」或「挂起 YYYY-MM-DD：理由」，日期写定档那天（dev-loop.md §4）');
    }
    const days = cfg.legacy.parkedExpiryDays;
    const ages = parkedAges(input.legacy, now, days);
    if (ages.expired.length > 0) {
      add(
        'legacy-parked-expired',
        'act',
        '协调线程',
        `${ages.expired.length} 条 P3 挂起满 ${days} 天：${ages.expired.map((e) => `${e.id}（${e.since}）`).join('、')}`,
        '看挂起以来有没有同类问题再出现：没有的，交合并线程在下一次成批记录里整行移到 status-history.md，状态写「关闭（不做：挂起到期，复现再开）」；再出现过的，改阶段内处理，或写新的日期重新挂起（dev-loop.md §4 第 7 条）',
      );
    }
    if (ages.waiting.length > 0) {
      add(
        'legacy-parked-waiting',
        'watch',
        '合并线程',
        `${ages.waiting.length} 条 P3 挂起满 ${days} 天，等下周一成批处理：${ages.waiting.map((e) => `${e.id}（${e.since}）`).join('、')}`,
        '周一之前不单独处理（dev-loop.md §4 第 7 条）',
      );
    }
    if (ages.undated.length > 0) {
      add(
        'legacy-parked-undated',
        'watch',
        '合并线程',
        `${ages.undated.length} 条挂起的 P3 没写挂起日期，查不出哪天到期`,
        '下一次成批记录里改成「开放（挂起 YYYY-MM-DD：理由）」：写进挂起档那天，查不到就写登记那天（dev-loop.md §4 第 7 条）',
      );
    }
    if (c.blockers.length > 0) {
      add('release-blockers', 'watch', '合并线程', `标着「发版前必须关闭」的开放遗留：${c.blockers.join('、')}`, '关闭之前不合 release PR');
    }
    // The release freeze (dev-loop §6): what the frozen release still waits for, and a freeze
    // left behind once its version is tagged.
    const freeze = cfg.release?.freeze;
    if (freeze) {
      const shipped = (input.tags ?? []).some((t) => compareVersions(t.name, freeze.version) >= 0);
      const pending = freeze.tasks.filter((t) => t.mergedIn === null).map((t) => t.id);
      const legacy = freeze.legacy.length > 0 ? `；另要关遗留 ${freeze.legacy.join('、')}` : '';
      if (shipped) {
        add('release-freeze', 'act', '合并线程', `${freeze.version} 已发版，release.freeze 还在`, '下一次记录里删掉 docs/state/loop.json 的 release.freeze（dev-loop §6）');
      } else {
        const what = pending.length > 0 ? `还没合 ${pending.join('、')}` : '任务都已合入';
        const next = pending.length > 0 ? '前提 PR 合入后的记录里填 mergedIn；都合入之前不合 release PR' : '';
        add('release-freeze', 'watch', '合并线程', `${freeze.version} 的发版前提冻结（${freeze.since} 起）：${what}${legacy}`, next);
      }
    }
    if (c.closedInTable > 0) {
      add('legacy-closed-rows', 'watch', '合并线程', `遗留表里有 ${c.closedInTable} 条已关闭的行`, '下次发版后的记录里整行移到 status-history.md');
    }
    const grandfathered = Object.keys(cfg.legacy.grandfathered ?? {}).length;
    if (grandfathered > 0) {
      add('legacy-grandfathered', 'watch', '合并线程', `${grandfathered} 行遗留仍靠豁免通过守卫`, '顺手改成规范写法，并从 loop.json 的 grandfathered 里删掉');
    }
    if (input.legacyWeekAgo === undefined) {
      add('legacy-flow', 'no-sample', '协调线程', `读不到 7 天前的遗留表（历史不够：先 ${DEEPEN}）`);
    } else {
      const f = legacyFlow(input.legacyWeekAgo, input.legacy);
      const over = f.registeredP3 > cfg.legacy.weeklyNewP3Soft;
      add(
        'legacy-flow',
        over ? 'act' : f.net > 0 ? 'watch' : 'ok',
        '协调线程',
        `近 7 天遗留：新登记且仍开放 ${f.registered} 条（P3 ${f.registeredP3}），关闭 ${f.closed} 条，净 ${f.net >= 0 ? '+' : ''}${f.net}`,
        over
          ? `新 P3 超过每周 ${cfg.legacy.weeklyNewP3Soft} 条：本周其余新发现默认进挂起档；同一类问题第三次出现就归并成一条「类」遗留，并开一个设计决定（dev-loop.md §4）`
          : '',
      );
    }
  }

  // 4. How much of the week's commits only record.
  if (input.subjects === undefined) {
    add('commit-mix', 'no-sample', '合并线程', `读不到近 7 天的提交（历史不够：先 ${DEEPEN}）`);
  } else {
    const m = commitMix(input.subjects);
    if (m.share === undefined) {
      add('commit-mix', 'no-sample', '合并线程', '近 7 天没有提交');
    } else {
      const high = m.share > cfg.cadence.recordCommitShareMax;
      add(
        'commit-mix',
        high ? 'watch' : 'ok',
        '合并线程',
        `近 7 天 ${m.total} 次提交，其中文档与记录 ${m.docs} 次（${Math.round(m.share * 100)}%，docs(status) ${m.status} 次）`,
        high ? `超过 ${Math.round(cfg.cadence.recordCommitShareMax * 100)}%：记录按批写（dev-loop.md §6），不为每个 PR 单开记录 PR` : '',
      );
    }
  }

  // 5. Optional readings.
  if (input.memoryIndexSize !== undefined) {
    const size = input.memoryIndexSize;
    add(
      'memory-index',
      size > MEMORY_INDEX_LIMIT ? 'act' : size > MEMORY_INDEX_LIMIT * 0.85 ? 'watch' : 'ok',
      '协调线程',
      `记忆索引 ${size} 字节（上限 ${MEMORY_INDEX_LIMIT}）`,
      size > MEMORY_INDEX_LIMIT * 0.85 ? '先删流水与已入库的规则，只留指针、线程与当期状态' : '',
    );
  }
  for (const pr of input.quietPulls ?? []) {
    add(
      `pr:${pr.number}`,
      'act',
      '协调线程',
      `#${pr.number}${pr.draft ? '（draft）' : ''} ${pr.days} 天没有动静：${pr.title}`,
      '问作者线程卡在哪一步；等评审的直接找对应席位',
    );
  }
  for (const pr of input.laneWaits ?? []) {
    add(
      `lane-seat:${pr.number}`,
      'act',
      '协调线程',
      `控制台车道的 #${pr.number} 已转 ready，等主线车道的席位：${pr.seats.join('、')}（head ${pr.head.slice(0, 8)}）：${pr.title}`,
      '把 PR 链接和 head 发给这些席位的线程（dev-loop §2.1）',
    );
  }
  if (input.laneWaitsUnread) {
    add('lane-seats', 'no-sample', '协调线程', '读不到控制台车道 PR 的文件或评论（GitHub 调用失败），等主线席位的 PR 这次没查');
  }
  if (input.lanePaused !== undefined) {
    const { since, pulls } = input.lanePaused;
    const list = (draft) => pulls.filter((p) => p.draft === draft).map((p) => `#${p.number}`).join(' ') || '无';
    add(
      'lane-paused',
      pulls.length > 0 ? 'watch' : 'ok',
      '协调线程',
      pulls.length > 0
        ? `控制台车道暂停（自 ${since}），协作者账户还开着 ${pulls.length} 个 PR，由主线车道接手：ready ${list(false)}；draft ${list(true)}`
        : `控制台车道暂停（自 ${since}），协作者账户没有开着的 PR`,
      pulls.length > 0 ? '接手的作者线程自己找席位、按栈的顺序合；巡检不逐个派（dev-loop §2.1 车道暂停）' : '',
    );
  }
  // GitHub does not run pr-gate: a merge without it is found here, afterwards (dev-loop §2.1).
  if (input.laneMerged !== undefined) {
    for (const pr of input.laneMerged.missing) {
      add(
        `lane-merged:${pr.number}`,
        'act',
        '协调线程',
        `控制台车道合入的 #${pr.number} 缺主线车道席位的裁定：${pr.seats.join('、')}（合入的 head ${pr.head.slice(0, 8)}）：${pr.title}`,
        '请这些席位事后评审合入的 head，在 PR 上给裁定行；有问题按 §4 登记并开修复 PR（dev-loop §2.1）',
      );
    }
    if (input.laneMerged.missing.length === 0) {
      const { days, audited } = input.laneMerged;
      add(
        'lane-merged',
        'ok',
        '协调线程',
        audited === 0
          ? `近 ${days} 天控制台车道没有合入的 PR`
          : `近 ${days} 天控制台车道合入 ${audited} 个 PR，都有主线车道席位的裁定`,
      );
    }
  }
  if (input.laneMergedUnread) {
    add('lane-merged', 'no-sample', '协调线程', '读不到控制台车道合入的 PR（GitHub 调用失败），合入后的裁定这次没查');
  }
  if (input.pullsUnread) {
    add('pulls', 'no-sample', '协调线程', '读不到开着的 PR（GitHub 调用失败），沉寂的 PR 这次没查');
  }
  if (input.noteTopicsUnread) {
    add('review-notes', 'no-sample', '协调线程', '读不到 PR 评论（GitHub 调用失败），可选建议的主题词这次没查');
  }
  if (input.noteTopicsTruncated) {
    add(
      'review-notes-truncated',
      'watch',
      '协调线程',
      `近 ${cfg.cadence.reviewNoteWindowDays} 天的 PR 评论超过 ${NOTE_PAGE_CAP * 100} 条，主题词只查了最近的 ${NOTE_PAGE_CAP * 100} 条`,
      '把 loop.json 的 cadence.reviewNoteWindowDays 调小',
    );
  }
  if (input.noteTopics !== undefined) {
    const registered = input.registeredTopics ?? new Set();
    const repeated = repeatedTopics(input.noteTopics, registered);
    for (const t of repeated) {
      add(
        `topic:${t.topic}`,
        'act',
        '协调线程',
        `可选建议的主题词「${t.topic}」已在 ${t.pulls.length} 个 PR 出现（${t.pulls.map((n) => `#${n}`).join('、')}），还没登记`,
        `让合并线程登记成一条遗留并定档，行里写 topic=${t.topic}；已登记过的同一件事就把这个词补进那一行`,
      );
    }
    if (repeated.length === 0) {
      add('review-notes', 'ok', '协调线程', `近 ${cfg.cadence.reviewNoteWindowDays} 天评论里的可选建议：${input.noteTopics.length} 个主题词，没有第二次出现而未登记的`);
    }
  }
  if ((input.archivable ?? []).length > 0) {
    add('archive', 'watch', '协调线程', `共享文件夹里 ${input.archivable.length} 份已发版的稿子没归档：${input.archivable.join('、')}`, '按共享文件夹 README 的归档规则移走');
  }

  const order = { act: 0, 'no-sample': 1, watch: 2, ok: 3 };
  return findings.sort((a, b) => order[a.level] - order[b.level]);
}

const LABEL = { act: '该处理', 'no-sample': '无样本', watch: '留意', ok: '正常' };

export function render(findings) {
  const lines = findings.map((f) => `[${LABEL[f.level]}] ${f.message}${f.action ? `\n        → ${f.owner}：${f.action}` : ''}`);
  const count = (level) => findings.filter((f) => f.level === level).length;
  lines.push('', `合计：该处理 ${count('act')}，无样本 ${count('no-sample')}，留意 ${count('watch')}，正常 ${count('ok')}`);
  return lines.join('\n');
}

/** Acceptance notes in `<dir>/console-ux/` whose pull request is already inside a release tag. */
export function archivableNotes(names, isReleased, latestTag) {
  const out = [];
  for (const name of names) {
    const acceptance = /^console-ux\/acceptance-(\d+)\.md$/.exec(name);
    if (acceptance && isReleased(Number(acceptance[1]))) out.push(name);
    const prompt = /^host-upgrade-(v\d+\.\d+\.\d+)\.md$/.exec(name);
    if (prompt && latestTag && compareVersions(prompt[1], latestTag) < 0) out.push(name);
  }
  return out;
}

const flag = (args, name) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const repoSlug = () =>
  process.env.GITHUB_REPOSITORY ?? /github\.com[:/]([^/]+\/[^/.\s]+)/.exec(git(['remote', 'get-url', 'origin']) ?? '')?.[1];
const ghJson = (endpoint) => JSON.parse(execFileSync('gh', ['api', endpoint], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
/** Every page of a GitHub listing (per_page=100). */
function ghPages(endpoint) {
  const all = [];
  for (let page = 1; ; page++) {
    const batch = ghJson(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    all.push(...batch);
    if (batch.length < 100) return all;
  }
}

/**
 * Comments written on pull requests since `since`: conversation comments and inline review
 * comments (the two kinds GitHub lists for a whole repository; a review's summary body is not).
 * Newest first, so that when a listing is longer than the page cap it is the oldest comments
 * that are left unread; `truncated` says that happened.
 */
function pullComments(slug, since) {
  const comments = [];
  let truncated = false;
  const read = (endpoint, pullOf) => {
    for (let page = 1; page <= NOTE_PAGE_CAP; page += 1) {
      const batch = ghJson(`repos/${slug}/${endpoint}?since=${since}&sort=created&direction=desc&per_page=100&page=${page}`);
      for (const c of batch) comments.push({ pull: pullOf(c), association: c.author_association, body: c.body });
      if (batch.length < 100) return;
    }
    truncated = true;
  };
  const tail = (url) => Number(/\/(\d+)$/.exec(url ?? '')?.[1]);
  read('issues/comments', (c) => (/\/pull\/\d+#/.test(c.html_url ?? '') ? tail(c.issue_url) : NaN));
  read('pulls/comments', (c) => tail(c.pull_request_url));
  return { comments, truncated };
}

function collectTopics(cfg, now) {
  const since = new Date(now - cfg.cadence.reviewNoteWindowDays * DAY).toISOString();
  const { comments, truncated } = pullComments(repoSlug(), since);
  return {
    noteTopics: reviewNoteTopics(comments),
    noteTopicsTruncated: truncated,
    registeredTopics: registeredTopics(...[STATUS, STATUS_HISTORY].map((f) => (fileSize(f) === undefined ? '' : readRepoFile(f)))),
  };
}

function collect(args) {
  const now = flag(args, '--now') ? Date.parse(flag(args, '--now')) : Date.now();
  const weekAgo = new Date(now - 7 * DAY).toISOString();
  const cfg = readLoopState();

  const tagLines = git(['for-each-ref', '--format=%(refname:short) %(creatordate:short)', 'refs/tags/v*']);
  const tags = tagLines
    ?.split('\n')
    .filter((l) => /^v\d+\.\d+\.\d+ /.test(l))
    .map((l) => ({ name: l.split(' ')[0], date: l.split(' ')[1] }));

  let legacy;
  try {
    legacy = parseLegacyTable(readRepoFile(STATUS));
  } catch {
    legacy = undefined;
  }
  let legacyWeekAgo;
  const baseRev = git(['rev-list', '-1', `--before=${weekAgo}`, 'HEAD'])?.trim();
  const baseStatus = baseRev ? git(['show', `${baseRev}:${STATUS}`]) : undefined;
  if (baseStatus !== undefined) {
    try {
      legacyWeekAgo = parseLegacyTable(baseStatus);
    } catch {
      legacyWeekAgo = undefined;
    }
  }
  // Without the commit before the window the log may be cut short by a shallow clone.
  const subjects = baseRev ? git(['log', `--since=${weekAgo}`, '--format=%s', 'HEAD'])?.split('\n').filter(Boolean) : undefined;

  const input = {
    cfg,
    now,
    tags,
    sizes: Object.fromEntries(Object.keys(cfg.docBudgets).map((f) => [f, fileSize(f)])),
    legacy,
    legacyWeekAgo,
    subjects,
  };

  const memoryIndex = flag(args, '--memory-index');
  if (memoryIndex) input.memoryIndexSize = statSync(memoryIndex).size;

  if (args.includes('--github')) {
    // About twenty requests in all; one that fails must not take the rest of the report with it.
    let open;
    try {
      open = ghJson(`repos/${repoSlug()}/pulls?state=open&per_page=100`);
      input.quietPulls = open
        .map((p) => ({ number: p.number, title: p.title, draft: p.draft, days: daysBetween(Date.parse(p.updated_at), now) }))
        .filter((p) => p.days >= cfg.cadence.stalePrDays && !/^chore\(main\): release /.test(p.title));
    } catch {
      input.pullsUnread = true;
    }
    // While the console lane is paused (loop.json `lanes.console`, dev-loop §2.1) the main lane has
    // taken over the collaborator's open PRs and their authors route the seats themselves, so the
    // patrol only counts them instead of sending each one to the seats. Unread pulls are already
    // the `pulls` no-sample finding.
    if (cfg.lanes?.console?.state === 'paused') {
      if (open !== undefined) {
        input.lanePaused = {
          since: cfg.lanes.console.since,
          pulls: open
            .filter((p) => ['MEMBER', 'COLLABORATOR'].includes(p.author_association))
            .map((p) => ({ number: p.number, draft: p.draft }))
            .sort((a, b) => a.number - b.number),
        };
      }
    } else {
      // The console lane's ready PRs (author not the owner, not a bot): which owner-held seats they
      // still wait for. Three requests per such PR. The map is the PR's base branch's, read from
      // GitHub as pr-gate does: a PR that widens delegableSeats does not get to apply it to itself.
      try {
        const slug = repoSlug();
        const maps = new Map();
        const mapOf = (ref) => {
          if (!maps.has(ref)) {
            const file = ghJson(`repos/${slug}/contents/${REVIEW_MAP}?ref=${encodeURIComponent(ref)}`);
            maps.set(ref, JSON.parse(Buffer.from(file.content, 'base64').toString('utf8')));
          }
          return maps.get(ref);
        };
        input.laneWaits = (open ?? [])
          .filter((p) => !p.draft && ['MEMBER', 'COLLABORATOR'].includes(p.author_association))
          .map((p) => {
            const map = mapOf(p.base.ref);
            const delegable = map.delegableSeats ?? [];
            const comments = trustedBodies([
              ...ghPages(`repos/${slug}/issues/${p.number}/comments`).map((c) => ({ at: c.created_at, body: c.body, association: c.author_association })),
              ...ghPages(`repos/${slug}/pulls/${p.number}/reviews`).map((c) => ({ at: c.submitted_at, body: c.body, association: c.author_association })),
            ]);
            const seats = ownerSeatsWaiting({
              seats: route(map, pullFiles(slug, p.number), prLabels(slug, p.number)).seats,
              comments,
              delegable,
              covers: (head) => p.head.sha.startsWith(head),
            });
            return { number: p.number, title: p.title, head: p.head.sha, seats };
          })
          .filter((p) => p.seats.length > 0);
      } catch {
        input.laneWaitsUnread = true;
      }
    }
    // The console lane's PRs merged in the last cadence.laneMergeAuditDays days: did every owner-held
    // seat pass the merged head (or a commit before it that only merges of the base follow)?
    try {
      const slug = repoSlug();
      const days = cfg.cadence.laneMergeAuditDays ?? 7;
      const since = now - days * DAY;
      // Newest update first: a PR merged in the window was updated in it, so stop at the first page that reaches past it.
      const closed = [];
      for (let page = 1; ; page++) {
        const batch = ghJson(`repos/${slug}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`);
        closed.push(...batch);
        if (batch.length < 100 || Date.parse(batch.at(-1).updated_at) < since) break;
      }
      const merged = closed.filter(
        (p) => p.merged_at && Date.parse(p.merged_at) >= since && ['MEMBER', 'COLLABORATOR'].includes(p.author_association),
      );
      const missing = [];
      let audited = 0;
      for (const p of merged) {
        // The routing map as the base had it when the PR merged: the merge commit's first parent. A PR merged
        // before there was a map had no seats to wait for.
        const mergedOn = ghJson(`repos/${slug}/commits/${p.merge_commit_sha}`).parents[0].sha;
        let file;
        try {
          file = ghJson(`repos/${slug}/contents/${REVIEW_MAP}?ref=${mergedOn}`);
        } catch (e) {
          if (/HTTP 404|"status":\s*"404"/.test(`${e.message}${e.stdout ?? ''}`)) continue;
          throw e;
        }
        audited++;
        const map = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
        // The PR's commits as GitHub lists them, read past 250 (pr-gate's compareCommits). A list of
        // pull requests carries no commit count, so the read is held to compare's own.
        const { commits, total } = compareCommits((path) => ghJson(`repos/${slug}/${path}`), p.base.sha, p.head.sha);
        const read = commits.length === total;
        const isBaseMerge = baseMergeTester((a, b) => ghJson(`repos/${slug}/compare/${a}...${b}`), p.base.ref);
        const comments = trustedBodies([
          ...ghPages(`repos/${slug}/issues/${p.number}/comments`).map((c) => ({ at: c.created_at, body: c.body, association: c.author_association })),
          ...ghPages(`repos/${slug}/pulls/${p.number}/reviews`).map((c) => ({ at: c.submitted_at, body: c.body, association: c.author_association })),
        ]);
        const seats = ownerSeatsWaiting({
          seats: route(map, pullFiles(slug, p.number), prLabels(slug, p.number)).seats,
          comments,
          delegable: map.delegableSeats ?? [],
          covers: (head) => read && verdictCovers(head, commits, isBaseMerge),
        });
        if (seats.length > 0) missing.push({ number: p.number, title: p.title, head: p.head.sha, seats });
      }
      input.laneMerged = { days, audited, missing };
    } catch {
      input.laneMergedUnread = true;
    }
    try {
      Object.assign(input, collectTopics(cfg, now));
    } catch {
      input.noteTopicsUnread = true;
    }
  }

  const projectFiles = flag(args, '--project-files');
  if (projectFiles) {
    const latest = tags && tags.length > 0 ? [...tags].sort((a, b) => compareVersions(a.name, b.name)).at(-1).name : undefined;
    const notes = path.join(projectFiles, 'console-ux');
    const names = [
      ...readdirSync(projectFiles),
      ...(existsSync(notes) ? readdirSync(notes).map((n) => `console-ux/${n}`) : []),
    ];
    // A squash merge's subject ends "(#<PR>)"; the PR is released when that commit is in the tag.
    const isReleased = (pr) => latest !== undefined && (git(['log', '-1', '--format=%H', `--grep=(#${pr})$`, latest]) ?? '').trim() !== '';
    input.archivable = archivableNotes(names, isReleased, latest);
  }
  return input;
}

/** The `--topics` listing: every topic word in use, the pull requests it was written on, and whether a row carries it. */
export function renderTopics(topics, registered) {
  const seen = new Set(topics.map((t) => t.topic));
  const lines = topics.map((t) => `${t.topic}  ${t.pulls.map((n) => `#${n}`).join(' ')}${registered.has(t.topic) ? '  已登记' : ''}`);
  for (const topic of [...registered].filter((t) => !seen.has(t)).sort()) lines.push(`${topic}  已登记`);
  return lines.length > 0 ? lines.join('\n') : '还没有主题词';
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--topics')) {
    const now = flag(args, '--now') ? Date.parse(flag(args, '--now')) : Date.now();
    const { noteTopics, registeredTopics: registered } = collectTopics(readLoopState(), now);
    console.log(renderTopics(noteTopics, registered));
    return;
  }
  const findings = assess(collect(args));
  console.log(args.includes('--json') ? JSON.stringify(findings, null, 2) : render(findings));
  if (args.includes('--strict') && findings.some((f) => f.level === 'act')) process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
