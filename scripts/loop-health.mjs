#!/usr/bin/env node
// scripts/loop-health.mjs — the development loop's patrol report (docs/runbooks/dev-loop.md §7).
//
// The coordinator has no clock of its own: it acts when a message wakes it. This script is what a
// scheduled patrol runs, so that a deviation is found by a deterministic check and comes with the
// role that owns the next step, instead of being noticed by the maintainer. It reads the checkout
// (docs/state/loop.json, docs/state/stage.json, docs/state/journeys.json, docs/STATUS.md §4, git
// history and tags) and, when asked, GitHub and the project's shared folder. The one thing it
// writes is `acts` in the patrol's own state file (--patrol-state).
//
//   node scripts/loop-health.mjs [--json] [--strict] [--now <ISO time>] [--github]
//                                [--memory-index <file>] [--project-files <dir>]
//                                [--patrol-state <file> [--no-write-state]]
//   node scripts/loop-health.mjs --topics [--now <ISO time>]
//
// Always reported from docs/state/stage.json (scripts/guards/stage-ledger.mjs): each open exit of
// the stage and where its tasks stand, how much of each lane's queue is merged, what the next host
// upgrade still waits for, and the items a real-model run still has to look at (`awaitsReal`), each
// on its own once it has waited `cadence.awaitsRealDays`. And from docs/state/journeys.json (scripts/guards/journeys.mjs): how
// many gaps the journeys' verification still has, which are to be closed before the next host
// upgrade, and each gap whose task is merged while the table still lists it. And the loop's three
// numbers (dev-loop §7): how much of what the stage promised is merged, how many P1 and P2 findings
// came up only after the merge, and, with --github, how fast the queue's items get merged.
// And from docs/state/loop-changes.json (scripts/guards/loop-changes.mjs, dev-loop §9): each change
// to the loop whose look back is due, with the conclusion its readings give; the changes of the last
// week to the gates and the loop's own files that have no row; and those that made a gate looser.
//
//   --github          also list open pull requests that went quiet, pull requests that were merged
//                     without the seats' verdicts (the commit status `review-gate`, dev-loop §3),
//                     and topic words of optional review suggestions that came up on a second pull
//                     request without being registered; draft pull requests that claim work and
//                     have had no commit, and pull requests of other accounts with no verdict, for
//                     `cadence.unattendedHours`; workflows whose latest run on main is red; the
//                     failures that leave a run green (docs/state/soft-fail.json); and
//                     whether main is still protected and the repository's visibility is what
//                     loop.json declares; and of the stage: lanes that have a queue item ready and
//                     no open pull request on any, queue items a merged pull request did that
//                     stage.json does not record, and open pull requests of features and fixes
//                     that claim no item at all (needs `gh`; reads only)
//   --topics          only list the topic words in use: those in recent PR comments and those a
//                     ledger row already carries, so a reviewer reuses a word instead of coining one
//   --memory-index    also check the project memory index against its 12 KB limit
//   --project-files   also list acceptance notes of released pull requests still waiting to be
//                     archived, and host-upgrade prompts written for an older tag
//   --patrol-state    also act on the patrol's waiting items (`waiting: [{ on, what, since }]`)
//                     that are `cadence.unattendedHours` old or older, and count for how many days
//                     in a row each finding has needed action: one that reaches
//                     `cadence.actStreakDays` is told to be handled another way (dev-loop §7). The
//                     days are kept in the file's `acts` (`{ "<key>": { since, last } }`, UTC), the
//                     only field this script writes, and only in a run with --github and without
//                     --now: a run that leaves out the GitHub checks, or asks about another day,
//                     reports the days and leaves the file as it is
//   --no-write-state  with --patrol-state: report the days but leave the file as it is (a dry run)
//   --usage           also say where the sessions' tokens went, from the file the patrol's snapshots
//                     are in (scripts/loop-usage.mjs; `usage` of loop.json): for each queue item
//                     merged, by role, for each verdict and merge (with --github), which standing
//                     sessions are over the rotation line, and whose model is not the one allotted
//   --usage-history   put the day's numbers (the `values` of the findings) into this JSON file, a
//                     list of `{ day, readings }`, under the same condition as `acts` above
//   --strict          exit 1 when a finding needs action (the report itself always prints)
//
// Each finding is one of: ok / watch / act / no-sample. A check that could not read its sample
// (a shallow clone without history, no tags) says no-sample; it never reports ok.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { claimLine, claimsOf, claimsPart } from './claims.mjs';
import { loosenedBetween } from './guards/gate-loosened.mjs';
import { JOURNEYS_STATE, checkout, lintJourneys, openGaps, readJourneys } from './guards/journeys.mjs';
import { LOOP_CHANGES, PROCESS_FILES, conclude, isOpenChange, lintChanges, readChanges } from './guards/loop-changes.mjs';
import {
  FOUND_IN,
  LOOP_STATE,
  STATUS,
  STATUS_HISTORY,
  closedLegacyRows,
  compareVersions,
  fileSize,
  foundIn,
  git,
  isDay,
  isOpenRow,
  isRecordSubject,
  isReleaseBlocker,
  isUntriaged,
  parkedSince,
  parseLegacyTable,
  readLoopState,
  readRepoFile,
  recordBatches,
  rowState,
  rowTier,
  utcDay,
} from './guards/loop-ledger.mjs';
import { SOFT_FAIL_STATE, readSoftFails } from './guards/soft-fail.mjs';
import { STAGE_STATE, lintStage, queueItems, readStage } from './guards/stage-ledger.mjs';
import { counted, isReleasePull, latestVerdicts, onlyAddsChecks, trustedBodies, verdictLines } from './pr-gate.mjs';
import { assessUsage } from './loop-usage.mjs';
import { REVIEW_MAP } from './review-route.mjs';

const DAY = 86_400_000;
const CI_INPUTS = '.github/ci-inputs.json';
const HOUR = 3_600_000;
const MINUTE = 60_000;
const UNATTENDED_HOURS = 24;
const AWAITS_REAL_DAYS = 14;
// The commit status, and the workflow that writes it.
const REVIEW_GATE = 'review-gate';
const RED_CONCLUSIONS = ['failure', 'timed_out', 'startup_failure'];
const GREEN_CONCLUSIONS = ['success', 'neutral'];
const MEMORY_INDEX_LIMIT = 12 * 1024;
// --deepen=1 takes the commit just before the oldest one --shallow-since kept: when no commit landed in the
// first days of the window (a stalled main), that commit is the only one from before the window.
const DEEPEN = 'git fetch --shallow-since=<8 天前的日期> origin main; git fetch --deepen=1 origin main';
const daysBetween = (from, to) => Math.floor((to - from) / DAY);
const hoursBetween = (from, to) => Math.floor((to - from) / HOUR);
const kb = (bytes) => `${Math.round(bytes / 1024)} KB`;
/** The Conventional Commits type of a commit subject or a pull request title. */
const commitType = (subject) => /^([a-z]+)(\([^)]*\))?!?:/.exec(subject)?.[1];
const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const pullRefs = (numbers) => numbers.map((n) => `#${n}`).join('、');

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
// Pages of 100 closed pull requests read for the two windows of the three numbers (two weeks were 3 in 2026-12).
const CLOSED_PAGE_CAP = 10;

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

/**
 * How often the seats were asked about each pull request, from `comments` as reviewNoteTopics takes
 * them (verdict lines that count for the gate: the owner's): a Map of pull request number to
 * `{ heads, again, most }`. `heads` is how many heads the seats judged, each seat's counted apart;
 * `again` is how many of those were not a seat's first, so the seat was asked once more after a
 * push; `most` is the most heads one seat judged. Every one of them is a seat read into the pull
 * request anew (dev-loop §3). A head is told apart by its first 7 characters, the fewest a line may give.
 * A verdict written in the body of a review is not among `comments`, though the gate reads it: the
 * seats write theirs in comments, and one that did not would be counted short here.
 */
export function reviewRounds(comments) {
  const seats = new Map(); // pull -> seat -> heads
  for (const c of comments) {
    if (!Number.isInteger(c.pull)) continue;
    for (const { seat, head } of verdictLines([c], counted)) {
      if (!seats.has(c.pull)) seats.set(c.pull, new Map());
      const of = seats.get(c.pull);
      if (!of.has(seat)) of.set(seat, new Set());
      of.get(seat).add(head.slice(0, 7));
    }
  }
  return new Map(
    [...seats].map(([pull, of]) => {
      const sizes = [...of.values()].map((heads) => heads.size);
      const heads = sizes.reduce((a, b) => a + b, 0);
      return [pull, { heads, again: heads - sizes.length, most: Math.max(...sizes) }];
    }),
  );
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
 * P3 rows that already waited for the host (「待主机」) when it was last upgraded and still do:
 * nothing expires them, so without this nobody looks at them again. `before` is the table as it
 * stood when the upgrade day began.
 */
export function hostWaitingPastUpgrade(before, rows) {
  const waiting = (list) => list.filter((r) => r.level === 'P3' && rowState(r.status) === 'awaiting_host').map((r) => r.id);
  const then = new Set(waiting(before));
  return waiting(rows).filter((id) => then.has(id));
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
  const docs = subjects.filter((s) => commitType(s) === 'docs').length;
  return {
    total: subjects.length,
    docs,
    status: subjects.filter(isRecordSubject).length,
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
 * Of closed `pulls`, those that `review-gate` had to pass: merged into main after `since` (one against
 * another branch gets no status). A release-please pull request passes `pr-gate.mjs release` instead,
 * and may have had no event that writes the status.
 */
export const gatedMerges = (pulls, since) => pulls.filter((p) => p.merged_at && Date.parse(p.merged_at) > since && p.base.ref === 'main' && !isReleasePull(p));

/**
 * What the commit status `review-gate` (.github/workflows/review-gate.yml) said on a merged head:
 * `then` when the pull request was merged, `now` after the verdicts that came later. `statuses` is
 * GitHub's list, newest first; either is undefined when there was no such status.
 */
export function gateStates(statuses, mergedAt) {
  const mine = statuses.filter((s) => s.context === REVIEW_GATE);
  return { then: mine.find((s) => Date.parse(s.created_at) <= Date.parse(mergedAt))?.state, now: mine[0]?.state };
}

/**
 * Draft pull requests that claim an item (scripts/claims.mjs, with the stage's queue items as
 * `queue`): a claim nobody is committing to holds the item while looking like work.
 * `[{ number, items, createdAt, sha }]`, by number.
 */
export function claimedDrafts(pulls, queue = []) {
  return pulls
    .filter((p) => p.draft)
    .map((p) => ({ number: p.number, items: claimsOf(p, queue), createdAt: p.created_at, sha: p.head.sha }))
    .filter((p) => p.items.length > 0)
    .sort((a, b) => a.number - b.number);
}

/**
 * Of `claimedDrafts`, each with its head's commit time `headAt`, those with no new commit for
 * `hours`: counted from that time, or from when the pull request was opened if that is later (a
 * commit made before the claim).
 */
export function stalledClaims(drafts, now, hours) {
  return drafts
    .map((d) => ({ number: d.number, items: d.items, hours: hoursBetween(Math.max(Date.parse(d.headAt), Date.parse(d.createdAt)), now) }))
    .filter((d) => d.hours >= hours);
}

/** Whether a pull request is by an account other than the repository owner's, bots aside. */
const isOutside = (p) => p.author_association !== 'OWNER' && p.user?.type !== 'Bot';

/**
 * Open pull requests of accounts other than the repository owner's (bots aside), opened `hours`
 * or more ago. Drafts and documents count: a pull request that needs no seat still needs someone
 * to take it (#1841 waited 30 hours as an R0 draft).
 */
export function outsidePulls(pulls, now, hours) {
  return pulls
    .filter(isOutside)
    .map((p) => ({ number: p.number, association: p.author_association, hours: hoursBetween(Date.parse(p.created_at), now) }))
    .filter((p) => p.hours >= hours)
    .sort((a, b) => a.number - b.number);
}

/** Whether any line of `comments` (trustedBodies' entries) is a verdict that pr-gate would count. */
export function hasCountedVerdict(comments) {
  return latestVerdicts(comments, counted).size > 0;
}

/**
 * The patrol's waiting items (`waiting: [{ on, what, since }]` in its state file) by age.
 * `invalid` counts entries without a `what` or a readable `since`; `undefined` when the state has
 * no `waiting` list at all, which is not the same as an empty one.
 */
export function waitingAges(state, now, hours) {
  if (!Array.isArray(state?.waiting)) return undefined;
  const old = [];
  let young = 0;
  let invalid = 0;
  for (const item of state.waiting) {
    const since = Date.parse(item?.since);
    if (Number.isNaN(since) || typeof item.what !== 'string' || item.what === '') invalid++;
    else if (hoursBetween(since, now) >= hours) old.push({ on: item.on ?? '', what: item.what, since: item.since, hours: hoursBetween(since, now) });
    else young++;
  }
  old.sort((a, b) => b.hours - a.hours);
  return { old, young, invalid };
}

/**
 * Whether a run on main says how main is: a push or scheduled run that reached a verdict, or a
 * green run started by hand (which clears an earlier red one). A red manual run is an experiment
 * of whoever started it (the reversibility probe of 2026-10-02 ends red by design when a release
 * is not reversible), a run for a pull request is not main's (a fork's own `main` branch lists
 * under it), and a cancelled or skipped run says nothing.
 */
function judgesMain(run) {
  if (run.event.startsWith('pull_request')) return false;
  if (GREEN_CONCLUSIONS.includes(run.conclusion)) return true;
  return RED_CONCLUSIONS.includes(run.conclusion) && run.event !== 'workflow_dispatch';
}

/**
 * Of each workflow's runs on main (newest first), the latest that judges main, kept when it is
 * red. One red run is enough (dev-loop §7). `judged` counts the workflows that had one.
 */
export function redWorkflows(workflows) {
  const red = [];
  let judged = 0;
  for (const w of workflows) {
    const last = w.runs.find(judgesMain);
    if (!last) continue;
    judged++;
    if (RED_CONCLUSIONS.includes(last.conclusion)) red.push({ file: w.file, conclusion: last.conclusion, at: last.created_at, id: last.id });
  }
  return { red, judged };
}

// Pull requests of these types change nothing anybody asked for by number: records, upkeep, tests.
const TASKLESS_TYPES = ['docs', 'chore', 'ci', 'test', 'build', 'style'];

/** Open pull requests, bots aside, that do work (a feature, a fix…) and claim no item of any kind. */
export function unclaimedPulls(pulls, queue) {
  return pulls
    .filter((p) => p.user?.type !== 'Bot' && !TASKLESS_TYPES.includes(commitType(p.title)) && claimsOf(p, queue).length === 0)
    .map((p) => p.number)
    .sort((a, b) => a - b);
}

/**
 * Where each queue item of the stage stands: the items of queueItems, in the same order, with
 *   openBy     the open pull requests that claim it
 *   mergedBy   the pull requests that did it: `mergedIn`, or else the merged ones that claim it
 *   merged     whether it is done
 *   unrecorded whether it is done and stage.json does not say so yet
 *   docsBy     merged pull requests of type docs that claim it
 *   partBy     merged pull requests that did a part of it (claimsPart)
 *   position   its place among the items of its lane that are not merged, from 1
 *
 * A claim says who works on an item, not that the pull request finishes it, so a merged one that
 * claims an item counts as having done it only when nothing says otherwise: an open pull request
 * still claims the item (#1893 claimed 遗留 1175 for the pull request after it); the merged one is of
 * type docs, a design or a record of the item (#1897 designs RS3); it did a part of the item
 * (#1904 did RS2-0 of RS2); the item is bound by `pr` to another pull request; or it was merged
 * before the stage began. Being bound by `pr` settles it: once that pull request is merged the item
 * is done, whatever its type and whoever else claims it. Unless it did a part: then the item is
 * open, and only what was merged after it can finish it — an earlier claim is why it was bound.
 */
export function stageProgress(stage, openPulls = [], mergedPulls = []) {
  const queue = queueItems(stage);
  const began = Date.parse(stage.stage.since);
  const claiming = (pulls) => {
    const byItem = new Map();
    for (const p of [...pulls].sort((a, b) => a.number - b.number)) {
      for (const id of claimsOf(p, queue)) byItem.set(id, [...(byItem.get(id) ?? []), p]);
    }
    return (id) => byItem.get(id) ?? [];
  };
  const open = claiming(openPulls);
  const merged = claiming(mergedPulls.filter((p) => p.merged_at));
  const left = new Map();
  return queue.map((item) => {
    const openBy = open(item.id).map((p) => p.number);
    const isPart = (p) => claimsPart(p, item, queue);
    const spent = merged(item.id).find((p) => p.number === item.pr && isPart(p));
    const bound = item.pr !== undefined && spent === undefined;
    const from = spent === undefined ? began : Date.parse(spent.merged_at);
    const claims = merged(item.id).filter((p) => (bound ? p.number === item.pr : Date.parse(p.merged_at) >= from));
    const isDocs = (p) => !bound && commitType(p.title) === 'docs';
    const goesOn = !bound && openBy.length > 0;
    const did = goesOn ? [] : claims.filter((p) => !isDocs(p) && !isPart(p)).map((p) => p.number);
    const mergedBy = item.mergedIn === undefined ? did : [item.mergedIn];
    const done = mergedBy.length > 0;
    if (!done) left.set(item.lane, (left.get(item.lane) ?? 0) + 1);
    return {
      ...item,
      openBy,
      mergedBy,
      merged: done,
      unrecorded: done && item.mergedIn === undefined,
      docsBy: claims.filter(isDocs).map((p) => p.number),
      partBy: claims.filter((p) => !isDocs(p) && isPart(p)).map((p) => p.number),
      position: done ? undefined : left.get(item.lane),
    };
  });
}

/** Who does the work of a lane of the stage. */
const laneAuthor = (lane) => `车道 ${lane} 的作者`;

/** One line per open exit of the stage: whose it is, and where what will bring it about stands. */
function assessExits(input, items, unsure, add) {
  const byId = new Map(items.map((i) => [i.id, i]));
  const counts = input.legacy === undefined ? undefined : legacyCounts(input.legacy);
  const met = input.stage.exits.filter((e) => e.state === 'met');
  const standing = (i) => {
    if (i.merged) return `${i.id} 已合入（${pullRefs(i.mergedBy)}）`;
    if (i.openBy.length > 0) return `${i.id} 在做（${pullRefs(i.openBy)}）`;
    return `${i.id} 排在车道 ${i.lane} 第 ${i.position} 项`;
  };
  for (const exit of input.stage.exits.filter((e) => e.state === 'open')) {
    const owner = Object.hasOwn(input.stage.lanes, exit.owner) ? laneAuthor(exit.owner) : exit.owner;
    const tasks = (exit.tasks ?? []).map((id) => byId.get(id));
    const parts = [];
    let unread = false;
    let reached = !exit.manual;
    if (tasks.length > 0) {
      parts.push(tasks.map(standing).join('，'));
      if (tasks.some((i) => !i.merged)) {
        reached = false;
        if (unsure) {
          unread = true;
          parts.push('GitHub 上的 PR 这次没读全，在做的和刚合入的可能没算进来');
        }
      }
    }
    if (exit.measure) {
      const [label, count] = exit.measure === 'open-p2' ? ['开放的 P2 遗留', counts?.p2] : ['「阶段内处理」的遗留', counts?.inStage];
      if (count === undefined) unread = true;
      parts.push(count === undefined ? `${label}读不出来` : `${label}现在 ${count} 条`);
      if (count !== 0) reached = false;
    }
    if (exit.manual) parts.push(`由人做：${exit.manual}`);
    add(
      `stage-exit:${exit.id}`,
      unread ? 'no-sample' : reached ? 'watch' : 'ok',
      owner,
      `阶段出口 ${exit.id}（${owner}）：${exit.what}；${parts.join('；')}`,
      reached ? `看来已经做到了，按核对办法看（${exit.verify}）；成立就让合并线程把 state 改成 met 并写 evidence` : '',
    );
  }
  if (met.length > 0) add('stage-exits-met', 'ok', '协调线程', `已经达成的阶段出口：${met.map((e) => e.id).join('、')}`);
}

/** One line per lane: what it is doing and what comes next, or why nothing is being done. */
function assessLanes(input, items, add) {
  const done = new Set(items.filter((i) => i.merged).map((i) => i.id));
  const tags = input.tags ?? [];
  const waitsFor = (item) => [
    ...(item.needs ?? []).filter((id) => !done.has(id)),
    // A later release has what an earlier one had, as for release.freeze.
    ...(item.needsTag && !tags.some((t) => compareVersions(t.name, item.needsTag) >= 0) ? [`${item.needsTag} 发版`] : []),
  ];
  for (const [id, lane] of Object.entries(input.stage.lanes)) {
    const key = `stage-lane:${id}`;
    const name = `车道 ${id}（${lane.name}）`;
    const left = items.filter((i) => i.lane === id && !i.merged);
    if (left.length === 0) {
      add(key, 'ok', '协调线程', `${name}的队列已清空${lane.temporary ? '：临时车道，可以从 stage.json 删掉' : ''}`);
      continue;
    }
    const waiting = left.filter((i) => i.openBy.length === 0 && waitsFor(i).length > 0);
    const ready = left.filter((i) => i.openBy.length === 0 && waitsFor(i).length === 0);
    const doing = left.filter((i) => i.openBy.length > 0);
    if (doing.length > 0) {
      const next = [...ready, ...waiting].slice(0, 2).map((i) => i.id);
      add(
        key,
        'ok',
        '协调线程',
        `${name}在做 ${doing.map((i) => `${i.id}（${pullRefs(i.openBy)}）`).join('、')}${next.length > 0 ? `；之后 ${next.join('、')}` : ''}`,
      );
    } else if (input.mergedPullsUnread) {
      add(key, 'no-sample', '协调线程', `${name}没有开放 PR 在做，但读不到近来合入的 PR（GitHub 调用失败），轮到哪一项这次没法说`);
    } else if (ready.length > 0) {
      add(
        key,
        'act',
        '协调线程',
        `${name}没有开放 PR 在做；队首是 ${ready[0].id}：${ready[0].what}`,
        '派给作者线程，或在 stage.json 里写明它在等什么（needs / needsTag）',
      );
    } else if (tags.length === 0 && waiting.some((i) => i.needsTag)) {
      add(key, 'no-sample', '协调线程', `${name}没有开放 PR 在做，有任务在等发版，但读不到发布 tag（先 git fetch --tags）`);
    } else {
      const reasons = waiting.slice(0, 2).map((i) => `${i.id} 等 ${waitsFor(i).join('、')}`);
      add(key, 'ok', '协调线程', `${name}没有开放 PR，剩下 ${waiting.length} 项都还不能开工：${reasons.join('；')}${waiting.length > 2 ? '，其余排在后面' : ''}`);
    }
  }
}

/**
 * The queue items that wait for a real-model run (`awaitsReal`). Merged ones count: that only a real
 * run can say whether they work is what is still open after the merge.
 */
function assessRealRuns(input, items, add) {
  const limit = input.cfg.cadence.awaitsRealDays ?? AWAITS_REAL_DAYS;
  const waiting = items
    .filter((i) => i.awaitsReal !== undefined)
    .map((i) => ({ id: i.id, ...i.awaitsReal, days: daysBetween(Date.parse(i.awaitsReal.since), input.now) }));
  for (const w of waiting.filter((i) => i.days >= limit)) {
    add(
      `awaits-real:${w.id}`,
      'act',
      '协调线程',
      `${w.id} 等真实模型跑一次，已经 ${w.days} 天（从 ${w.since} 起）；等的是：${w.round}`,
      `核过余额后派这一轮，跑过了由合并线程删掉 ${STAGE_STATE} 里这一项的 awaitsReal；不打算跑了就同样删掉，在那个 PR 里写明理由`,
    );
  }
  const young = waiting.filter((i) => i.days < limit);
  if (young.length > 0) {
    add('awaits-real', 'ok', '协调线程', `等真实模型跑一次、还不到 ${limit} 天的：${young.map((w) => `${w.id}（${w.days} 天，等${w.round}）`).join('、')}`);
  } else if (waiting.length === 0) {
    add('awaits-real', 'ok', '协调线程', '队列里没有记着在等真实模型跑一次的任务');
  }
}

/**
 * The stage's lines (docs/state/stage.json, dev-loop §7): a commitment is a row that is looked at
 * every day, so one that nobody works on shows without anyone remembering it. What needs the pull
 * requests is only said when they were asked for, and is no-sample when they could not be read.
 * Returns where the queue items stand (stageProgress), or undefined when the file cannot be used.
 */
function assessStage(input, add) {
  if (input.stage === undefined && input.stageUnreadable === undefined) {
    add('stage', 'no-sample', '合并线程', `没有 ${STAGE_STATE}，阶段出口和各车道的队列这次没查`);
    return undefined;
  }
  const problems = input.stageUnreadable === undefined ? lintStage(input.stage) : [`${STAGE_STATE}: ${input.stageUnreadable}`];
  if (problems.length > 0) {
    const more = problems.length > 3 ? `；另有 ${problems.length - 3} 处` : '';
    add('stage', 'act', '合并线程', `阶段数据不合格，出口和车道都没法查：${problems.slice(0, 3).join('；')}${more}`, '改到 node scripts/guards/stage-ledger.mjs 通过');
    return undefined;
  }

  const items = stageProgress(input.stage, input.openPulls, input.mergedPulls);
  assessExits(input, items, Boolean(input.pullsUnread || input.mergedPullsUnread), add);

  const host = items.filter((i) => i.host && !i.merged).map((i) => i.id);
  add(
    'stage-host',
    'ok',
    '协调线程',
    host.length > 0 ? `下一次上主机还等 ${host.length} 项合入：${host.join('、')}` : '要随下一次上主机的任务都已合入',
  );
  assessRealRuns(input, items, add);

  if (input.pullsUnread) {
    add('stage-lanes', 'no-sample', '协调线程', '读不到开着的 PR（GitHub 调用失败），各车道有没有人在做这次没查');
    add('stage-scope', 'no-sample', '协调线程', '读不到开着的 PR（GitHub 调用失败），有没有不带任务的 PR 这次没查');
  } else if (input.openPulls === undefined) {
    const lanes = Object.entries(input.stage.lanes).map(([id, lane]) => {
      const own = items.filter((i) => i.lane === id);
      return `${id}（${lane.name}）${own.filter((i) => i.merged).length} / ${own.length}`;
    });
    add('stage-lanes', 'ok', '协调线程', `各车道的队列，已合入 / 总数：${lanes.join('、')}`);
  } else {
    assessLanes(input, items, add);
    const unclaimed = unclaimedPulls(input.openPulls, [...items, ...(input.cfg.standingWork ?? []).map((id) => ({ id }))]);
    for (const number of unclaimed) {
      // A pull request that adds its own row to the queue says what it does, and only its merge puts the row here.
      const line = claimLine(input.openPulls.find((p) => p.number === number));
      add(
        `stage-scope:${number}`,
        'act',
        '协调线程',
        line === '' ? `开着的 #${number} 没有认领任何遗留或队列里的任务` : `开着的 #${number} 认领写的是「${line}」，队列里没有这一项`,
        line === ''
          ? '没有编号不开工（dev-loop §1）：在标题或「认领：」一行写上它做的是哪一项；不在队列里的先由协调线程定进不进 stage.json'
          : '定它进不进 stage.json；这个 PR 自己把它加进队列的，合入后就认得，正文不用改',
      );
    }
    if (unclaimed.length === 0) add('stage-scope', 'ok', '协调线程', '开着的功能与修复 PR 都认领了遗留或队列里的任务');
  }

  if (input.mergedPullsUnread) {
    add('stage-record', 'no-sample', '合并线程', '读不到近来合入的 PR（GitHub 调用失败），stage.json 漏没漏记这次没查');
  } else if (input.mergedPulls !== undefined) {
    const unrecorded = items.filter((i) => i.unrecorded);
    // The claim as it was written: a part said in other words than claimsPart knows is seen here.
    const claimed = ({ id, mergedBy }) => {
      const lines = mergedBy.map((n) => claimLine(input.mergedPulls.find((p) => p.number === n) ?? {})).filter((line) => line !== '' && line !== id);
      return lines.length > 0 ? `，认领写的是「${lines.join('」「')}」` : '';
    };
    for (const i of unrecorded) {
      add(
        `stage-record:${i.id}`,
        'act',
        '合并线程',
        `stage.json 还没记：${i.id} 已由 ${pullRefs(i.mergedBy)} 合入${claimed(i)}`,
        '下一批记录里填 mergedIn；这个 PR 没有做完它的，在它「认领：」行的这一项后面补「（未完）」，或者把接着做它的 PR 号填进这一项的 pr',
      );
    }
    if (unrecorded.length === 0) {
      const left = (by) => items.filter((i) => !i.merged && i[by].length > 0).map((i) => `${i.id}（${pullRefs(i[by])}）`);
      const docs = left('docsBy');
      const parts = left('partBy');
      add('stage-record', 'ok', '合并线程', `合入的 PR 做完的任务都记在 stage.json 里了${docs.length > 0 ? `；只合了文档、不算做完的：${docs.join('、')}` : ''}${parts.length > 0 ? `；只做了一部分的：${parts.join('、')}` : ''}`);
    }
  }
  return items;
}

/**
 * The journeys' lines (docs/state/journeys.json, dev-loop §2.3): how many places no automated layer
 * covers yet, and each one the table still lists although its task is merged — the pull request
 * that closed it did not say so, or did not close it. `items` is stageProgress of the stage.
 */
function assessJourneys(input, items, add) {
  if (input.journeys === undefined && input.journeysUnreadable === undefined) {
    add('journey-gaps', 'watch', '协调线程', `没有 ${JOURNEYS_STATE}，用户旅程各在哪层验证过这次没查`);
    return;
  }
  // `repo` looks into the checkout; without it the guard's rules about files are left out.
  const problems =
    input.journeysUnreadable === undefined
      ? lintJourneys(input.journeys, { queueIds: items.map((i) => i.id), ...input.repo })
      : [`${JOURNEYS_STATE}: ${input.journeysUnreadable}`];
  if (problems.length > 0) {
    const more = problems.length > 3 ? `；另有 ${problems.length - 3} 处` : '';
    add('journeys', 'act', '合并线程', `旅程表不合格，验证还缺哪些没法查：${problems.slice(0, 3).join('；')}${more}`, '改到 node scripts/guards/journeys.mjs 通过');
    return;
  }

  const gaps = openGaps(input.journeys);
  const unsure = Boolean(input.pullsUnread || input.mergedPullsUnread);
  const byId = new Map(items.map((i) => [i.id, i]));
  for (const gap of unsure ? [] : gaps) {
    const item = byId.get(gap.task);
    if (!item?.merged) continue;
    add(
      `journey-gap:${gap.journey}/${gap.layer}:${gap.task}`,
      'act',
      laneAuthor(item.lane),
      `${gap.task} 已由 ${pullRefs(item.mergedBy)} 合入，它要补的缺口还在旅程表里：${gap.name}（${gap.journey}/${gap.layer}），${gap.what}`,
      `补上了的，由补它的 PR 在 ${JOURNEYS_STATE} 里把这处缺口改成 covered；没补上的，把缺口改写成还差什么、由哪项任务做`,
    );
  }
  const gate = gaps.filter((g) => g.gate).map((g) => `${g.journey}/${g.layer}（${g.task}）`);
  const named = gate.length > 0 ? `：${gate.slice(0, 3).join('、')}${gate.length > 3 ? `，另有 ${gate.length - 3} 处` : ''}` : '';
  add(
    'journey-gaps',
    unsure ? 'no-sample' : 'ok',
    '协调线程',
    `${input.journeys.journeys.length} 条旅程，开着的缺口 ${gaps.length} 处，其中上主机前必须补的 ${gate.length} 处${named}${unsure ? '；GitHub 上的 PR 这次没读全，缺口的任务合没合入没查' : ''}`,
  );
}

/** `size` days up to `now`, and the same number of days before them: `[{ from, to }, { from, to }]`, ms. */
const windows = (now, days) => [0, 1].map((back) => ({ from: now - (back + 1) * days * DAY, to: now - back * days * DAY }));
const within = (time, { from, to }) => time > from && time <= to;

/** The middle value; of an even number of values, the mean of the two in the middle. */
export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** When each merged item of the queue was done: the last of its pull requests, -Infinity for one that was not read. */
function itemsDone(input, items) {
  const mergedAt = new Map(input.mergedPulls.map((p) => [p.number, Date.parse(p.merged_at)]));
  return items.filter((i) => i.merged).map((i) => Math.max(...i.mergedBy.map((n) => mergedAt.get(n) ?? -Infinity)));
}

/** What GitHub knows of a window of the usage snapshots, for assessUsage; a part that was not read whole is undefined. */
function countIn(input, items, window) {
  const isRead = input.mergedPulls !== undefined && (input.mergedPullsReach ?? -Infinity) <= window.from;
  const merges = isRead ? input.mergedPulls.filter((p) => within(Date.parse(p.merged_at), window)).length : undefined;
  let verdicts;
  if (input.verdictTimes !== undefined && !input.noteTopicsTruncated) {
    verdicts = new Map();
    for (const { seat, at } of input.verdictTimes) if (within(Date.parse(at), window)) verdicts.set(seat, (verdicts.get(seat) ?? 0) + 1);
  }
  return { items: isRead && items ? itemsDone(input, items).filter((t) => within(t, window)).length : undefined, merges, verdicts };
}

/**
 * Efficiency: the queue's items merged in the last `goals.speedDays` days and, on the same line, the
 * median time from opening a code pull request to merging it, which is where to look when the first
 * number drops. Both against the days before.
 */
function assessSpeed(input, items, add) {
  const days = input.cfg.goals.speedDays;
  const [now, before] = windows(input.now, days);
  // A pull request merged after `reach` is in the list; of earlier ones it says nothing.
  const reach = input.mergedPullsReach ?? -Infinity;
  if (reach > now.from) {
    add('goal-speed', 'no-sample', '协调线程', `效率：读到的已关闭 PR 只到 ${utcDay(reach)}，不够近 ${days} 天，这次没算`);
    return;
  }
  const done = itemsDone(input, items);
  const code = input.mergedPulls.filter((p) => commitType(p.title) !== 'docs' && !/^chore\(main\):/.test(p.title));
  const of = (window) => {
    const minutes = code.filter((p) => within(Date.parse(p.merged_at), window)).map((p) => (Date.parse(p.merged_at) - Date.parse(p.created_at)) / MINUTE);
    return { items: done.filter((t) => within(t, window)).length, pulls: minutes.length, minutes: minutes.length > 0 ? Math.round(median(minutes)) : undefined };
  };
  const took = ({ pulls, minutes }) => (pulls > 0 ? `${minutes} 分钟（${pulls} 个）` : '没有样本');
  const [last, earlier] = [of(now), reach > before.from ? undefined : of(before)];
  const began = Date.parse(input.stage.stage.since);
  const partly = began > before.from ? `，阶段 ${input.stage.stage.since} 才开始` : '';
  add(
    'goal-speed',
    'ok',
    '协调线程',
    `效率：近 ${days} 天合入 ${last.items} 个队列项，代码 PR 从开到合入的中位时间 ${took(last)}；` +
      (earlier ? `前 ${days} 天 ${earlier.items} 个${partly}，中位 ${took(earlier)}` : `前 ${days} 天无样本：读到的已关闭 PR 只到 ${utcDay(reach)}`),
    '',
    { samples: last.pulls, minutes: last.minutes },
  );
}

/**
 * Completeness: of what the stage promised (its exits, and each input row that has tasks), how much
 * is kept: the exit is met, or every task of the row is merged. What was promised and declined in
 * the same row counts by its tasks; whether it works on the host is the exits' `state`.
 */
function assessKept(input, items, add) {
  if (input.pullsUnread || input.mergedPullsUnread) {
    add('goal-done', 'no-sample', '协调线程', '完成度：GitHub 上的 PR 这次没读全，刚合入的可能没算进来，这次没算');
    return;
  }
  const { exits, inputs = [] } = input.stage;
  const byId = new Map(items.map((i) => [i.id, i]));
  const rows = inputs.filter((i) => i.tasks);
  const kept = rows.filter((i) => i.tasks.every((id) => byId.get(id).merged));
  const met = exits.filter((e) => e.state === 'met');
  const total = exits.length + rows.length;
  const now = kept.length + met.length;
  let recent = '';
  const days = input.cfg.goals.speedDays;
  const [last] = windows(input.now, days);
  if (input.mergedPulls === undefined) recent = '；没有读 GitHub，只按 stage.json 记下的算';
  else if ((input.mergedPullsReach ?? -Infinity) <= last.from) {
    const mergedAt = new Map(input.mergedPulls.map((p) => [p.number, Date.parse(p.merged_at)]));
    const keptAt = (row) => Math.max(...row.tasks.flatMap((id) => byId.get(id).mergedBy).map((n) => mergedAt.get(n) ?? -Infinity));
    recent = `；近 ${days} 天新兑现输入 ${kept.filter((r) => within(keptAt(r), last)).length} 行`;
  }
  add(
    'goal-done',
    'ok',
    '协调线程',
    `完成度：阶段答应的 ${total} 行兑现了 ${now} 行（${Math.round((100 * now) / total)}%）：出口达成 ${met.length} / ${exits.length}，任务全部合入的输入 ${kept.length} / ${rows.length}${recent}`,
  );
}

/**
 * Quality: the P1 and P2 findings of the last `goals.qualityDays` days that came up only after the
 * merge (FOUND_IN), so every check before it had let them through. Rows that do not say where they
 * were found are not counted. Only from `foundRequiredFromId` on does every row say it: the first
 * day of those is where the count starts to be whole, and while there is none there is no number,
 * which is not 0. An older row filled in afterwards counts, and moves neither.
 */
function assessEscapes(input, add) {
  const days = input.cfg.goals.qualityDays;
  if (input.legacy === undefined || input.legacyClosed === undefined) {
    add('goal-quality', 'no-sample', '协调线程', `质量：读不到遗留表或 ${STATUS_HISTORY}，这次没算`);
    return;
  }
  const found = [...input.legacy, ...input.legacyClosed].map((row) => ({ id: row.id, level: row.level, ...foundIn(row) })).filter((r) => r.layer);
  const first = found.filter((r) => r.id >= input.cfg.legacy.foundRequiredFromId).map((r) => r.day).sort()[0];
  if (first === undefined) {
    add('goal-quality', 'no-sample', '协调线程', '质量：遗留行还没有记发现于哪一层，合入之后才发现的有几条算不出');
    return;
  }
  const [now, before] = windows(input.now, days);
  const escaped = found.filter((r) => ['P1', 'P2'].includes(r.level) && FOUND_IN[r.layer] === 'after');
  const of = (window) => escaped.filter((r) => within(Date.parse(`${r.day}T00:00:00Z`), window));
  const last = of(now);
  const layers = Object.keys(FOUND_IN)
    .map((layer) => [layer, last.filter((r) => r.layer === layer).length])
    .filter(([, n]) => n > 0)
    .map(([layer, n]) => `${layer} ${n}`);
  const since = Date.parse(`${first}T00:00:00Z`);
  const compared = since > now.from ? `；${first} 起才记发现于哪一层，这 ${days} 天没记满` : since > before.from ? `；前 ${days} 天没记满，不比` : `；前 ${days} 天 ${of(before).length} 条`;
  add(
    'goal-quality',
    'ok',
    '协调线程',
    `质量：近 ${days} 天的遗留里，合入之后才发现的 P1、P2 有 ${last.length} 条${layers.length > 0 ? `（${layers.join('、')}）` : ''}${compared}`,
    '',
    { samples: found.filter((r) => within(Date.parse(`${r.day}T00:00:00Z`), now)).length, escapes: last.length },
  );
}

/**
 * A reading beside the three numbers, not a fourth: how often the seats had to judge the pull
 * requests merged in the last `goals.speedDays` days, against the days before. Every head a seat
 * judges after its first is a whole seat woken again, which is where the loop's tokens go when
 * nothing new is decided (2026-12-31: 4 in 10 verdicts of three weeks were given again after a
 * pass, and none of those turned into a block). It only reports. Pull requests without a verdict
 * (documents, records) are not in it; one whose first verdict is older than
 * `cadence.reviewNoteWindowDays` is counted short.
 */
function assessRounds(input, add) {
  if (input.reviewRounds === undefined && !input.noteTopicsUnread) return; // GitHub was not asked
  const days = input.cfg.goals.speedDays;
  const [now, before] = windows(input.now, days);
  const reach = input.mergedPullsReach ?? -Infinity;
  const unread = input.noteTopicsUnread
    ? '读不到 PR 评论'
    : input.noteTopicsTruncated
      ? 'PR 评论没读全'
      : input.mergedPulls === undefined
        ? '读不到近来合入的 PR'
        : reach > now.from
          ? `读到的已关闭 PR 只到 ${utcDay(reach)}，不够近 ${days} 天`
          : undefined;
  if (unread !== undefined) {
    add('review-rounds', 'no-sample', '协调线程', `评审轮数：${unread}，这次没算`);
    return;
  }
  const of = (window) => {
    const judged = input.mergedPulls.filter((p) => within(Date.parse(p.merged_at), window)).flatMap((p) => (input.reviewRounds.has(p.number) ? [input.reviewRounds.get(p.number)] : []));
    const sum = (pick) => judged.reduce((total, r) => total + pick(r), 0);
    return { pulls: judged.length, heads: sum((r) => r.heads), again: sum((r) => r.again), third: judged.filter((r) => r.most >= 3).length };
  };
  const per = ({ pulls, again }) => (again / pulls).toFixed(1);
  const [last, earlier] = [of(now), reach > before.from ? undefined : of(before)];
  add(
    'review-rounds',
    'ok',
    '协调线程',
    (last.pulls > 0
      ? `评审轮数：近 ${days} 天合入的 ${last.pulls} 个有裁定的 PR，席位一共看了 ${last.heads} 个 head，其中 ${last.again} 个是换了 head 之后重看（每个 PR ${per(last)} 次），同一席位看到第三个 head 的 PR ${last.third} 个；`
      : `评审轮数：近 ${days} 天合入的 PR 里没有带裁定的；`) +
      (earlier === undefined
        ? `前 ${days} 天无样本：读到的已关闭 PR 只到 ${utcDay(reach)}`
        : earlier.pulls > 0
          ? `前 ${days} 天 ${earlier.pulls} 个 PR，重看 ${earlier.again} 个（每个 PR ${per(earlier)} 次），第三个 head 的 ${earlier.third} 个`
          : `前 ${days} 天没有带裁定的`),
    '',
    { samples: last.pulls, 'again-per-pull': last.pulls > 0 ? Number(per(last)) : undefined },
  );
}

/**
 * How long the jobs ran that CI can leave out, on the heads the last week's code pull requests were
 * merged from (`input.ciMinutes`): minutes, as a job that is split in two then counts the same.
 * Only read while a change that is to move it is due for its look back (collect): a request for each.
 */
function assessMinutes(input, add) {
  if (input.ciMinutesUnread) add('ci-minutes', 'no-sample', '协调线程', 'CI 分钟：读不到合入的 head 上的检查（GitHub 调用失败），这次没算');
  if (input.ciMinutes === undefined) return;
  const counts = input.ciMinutes;
  const mean = counts.length > 0 ? Number((counts.reduce((a, b) => a + b, 0) / counts.length).toFixed(1)) : undefined;
  add('ci-minutes', 'ok', '协调线程', counts.length > 0 ? `CI 分钟：近 7 天合入的 ${counts.length} 个代码 PR，合入的 head 上可按改动选跑的作业平均跑了 ${mean} 分钟` : 'CI 分钟：近 7 天没有合入的代码 PR', '', {
    samples: counts.length,
    'per-pull': mean,
  });
}

/**
 * The loop's three numbers (dev-loop §7), reported every day beside a window to compare with. They
 * only report: no line is drawn yet. `items` is stageProgress, undefined when the stage cannot be used.
 */
function assessGoals(input, items, add) {
  if (items) {
    if (input.mergedPullsUnread) add('goal-speed', 'no-sample', '协调线程', '效率：读不到近来合入的 PR（GitHub 调用失败），这次没算');
    else if (input.mergedPulls !== undefined) assessSpeed(input, items, add);
    assessKept(input, items, add);
  }
  assessEscapes(input, add);
}

/**
 * How many days in a row each finding has needed action (dev-loop §7). `state` is the parsed patrol
 * state file, whose `acts` (`{ "<key>": { since, last } }`) the previous run left; `today` is a UTC
 * day. A finding that has done so for `cadence.actStreakDays` days, today included, was not helped
 * by what was done about it each day: its action says to handle it another way, and one more
 * finding lists all of them. Keys that start with an entry of `cadence.actStreakExempt` wait on the
 * maintainer, who is reminded once, and are only counted.
 *
 * A day is only taken off a finding's count by a run that looked: when anything of this run is
 * no-sample (GitHub could not be read, a file was missing), the records of findings it does not
 * report are kept as they are, since "not reported" may be "not checked". A kept record that no run
 * has confirmed for more than `cadence.actStreakDays` days is dropped.
 *
 * Returns the findings and the `acts` to keep: undefined when the state could not be read, and then
 * nothing may be written back over it.
 */
export function actStreaks(findings, state, today, cadence) {
  if (!isRecord(state)) {
    const unread = { key: 'act-streak', level: 'no-sample', owner: '协调线程', message: '巡检状态文件读不出来，「该处理」连续报了几天这次没算，也没有写回', action: '' };
    return { findings: bySeverity([...findings, unread]), acts: undefined };
  }
  const before = isRecord(state.acts) ? state.acts : {};
  const acts = {};
  const streaks = [];
  const out = findings.map((f) => {
    if (f.level !== 'act') return f;
    const kept = before[f.key]?.since;
    const since = isDay(kept) && kept <= today ? kept : today;
    acts[f.key] = { since, last: today };
    const days = daysBetween(Date.parse(since), Date.parse(today)) + 1;
    if (days < cadence.actStreakDays || cadence.actStreakExempt.some((prefix) => f.key.startsWith(prefix))) return f;
    if (!streaks.some((s) => s.key === f.key)) streaks.push({ key: f.key, days });
    return { ...f, action: `${f.action ? `${f.action}；` : ''}已连续 ${days} 天报出：换一种处置、把默认处置写成规则，或删掉这条检查（dev-loop §7）` };
  });
  if (findings.some((f) => f.level === 'no-sample')) {
    for (const [key, record] of Object.entries(before)) {
      if (Object.hasOwn(acts, key) || !isDay(record?.since) || !isDay(record?.last) || record.since > record.last) continue;
      if (record.last <= today && daysBetween(Date.parse(record.last), Date.parse(today)) <= cadence.actStreakDays) acts[key] = { since: record.since, last: record.last };
    }
  }
  if (streaks.length > 0) {
    out.push({
      key: 'act-streak',
      level: 'act',
      owner: '协调线程',
      message: `连续报到第 ${cadence.actStreakDays} 天或更久的「该处理」：${streaks.map((s) => `${s.key}（${s.days} 天）`).join('、')}`,
      action: '每天同样的处置没有用：逐条换一种处置、把默认处置写成规则，或删掉这条检查（dev-loop §7）',
    });
  }
  return { findings: bySeverity(out), acts };
}

/**
 * Whether a run with these arguments may write `acts` back. Only the patrol's own run does: one
 * without --github did not make the GitHub checks and would take their days off, and one with --now
 * is a what-if about another day.
 */
export function writesActs(args) {
  return args.includes('--github') && !args.includes('--now') && !args.includes('--no-write-state');
}

/**
 * Puts `acts` into the patrol state file, keeping its other fields as they are now (it is read
 * again: the patrol may have edited it since the report began). Writes only when `acts` changed,
 * and never over a file that is not a JSON object. Returns whether it wrote.
 */
export function saveActs(file, acts) {
  let state;
  try {
    state = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
  if (!isRecord(state)) return false;
  const entries = (a) => JSON.stringify(Object.entries(isRecord(a) ? a : {}).sort(([x], [y]) => (x < y ? -1 : 1)));
  if (entries(state.acts) === entries(acts)) return false;
  writeFileSync(file, `${JSON.stringify({ ...state, acts }, null, 2)}\n`);
  return true;
}

/**
 * Puts the numbers of `findings` under `day` into the list at `file`, in place of an earlier run's
 * of that day. Starts the list when there is no file; throws, and writes nothing, over a file that
 * is not such a list.
 */
export function saveReadings(file, day, findings) {
  let days = [];
  try {
    days = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (!Array.isArray(days) || !days.every((d) => isRecord(d) && typeof d.day === 'string')) throw new TypeError('not a list of { day, readings }');
  const readings = Object.fromEntries(findings.filter((f) => f.values).map((f) => [f.key.split(':')[0], f.values]));
  const kept = [...days.filter((d) => d.day !== day), { day, readings }].sort((a, b) => (a.day < b.day ? -1 : 1));
  writeFileSync(file, `${JSON.stringify(kept, null, 2)}\n`);
}

/**
 * The lines about pull requests nobody is moving and waits that grew old (dev-loop §7). A part
 * that was not asked for has no line; one that was asked for and could not be read is no-sample.
 */
function assessUnattended(input, add) {
  const { cfg, now } = input;
  const hours = cfg.cadence.unattendedHours ?? UNATTENDED_HOURS;
  for (const pr of input.claimStalls ?? []) {
    add(
      `claim:${pr.number}`,
      'act',
      '协调线程',
      `#${pr.number}（draft）认领着 ${pr.items.join('、')}，${pr.hours} 小时没有新提交`,
      '问作者线程停在哪；不做了就关掉 PR 放掉认领，换线程就把 PR 交过去',
    );
  }
  if (input.claimStalls?.length === 0) add('claims', 'ok', '协调线程', `没有认领了工作又超过 ${hours} 小时没有新提交的 draft PR`);
  if (input.claimStallsUnread) add('claims', 'no-sample', '协调线程', '读不到认领 PR 的 head 提交（GitHub 调用失败），认领后停住的 draft 这次没查');

  for (const pr of input.outsidePulls ?? []) {
    add(
      `outside:${pr.number}`,
      'act',
      '协调线程',
      `非维护者账户（${pr.association}）的 #${pr.number} 开了 ${pr.hours} 小时，还没有任何评审裁定`,
      '指定接手的线程或席位，在 PR 上给裁定行（R0 文档也给，表示有人看过）；不收就说明原因后关掉',
    );
  }
  if (input.outsidePulls?.length === 0) add('outside', 'ok', '协调线程', `没有非维护者账户的 PR 开了 ${hours} 小时还没有裁定`);
  if (input.outsidePullsUnread) add('outside', 'no-sample', '协调线程', '读不到非维护者 PR 的评论（GitHub 调用失败），有没有裁定这次没查');

  if (input.patrolState === undefined) return;
  const ages = waitingAges(input.patrolState, now, hours);
  if (ages === undefined) {
    add('waiting', 'no-sample', '协调线程', '巡检状态文件里读不到等待项（读不出 JSON，或没有 waiting 列表）', '按 dev-loop §7 写 waiting；没有等待项写空列表');
    return;
  }
  // Named by when the wait began, not by its place in the list: actStreaks follows a key over days.
  for (const w of ages.old) {
    add(
      `waiting:${w.since}`,
      'act',
      '协调线程',
      `等${w.on ? `「${w.on}」` : ''}已 ${w.hours} 小时（${w.since} 起）：${w.what}`,
      '找到被等的一方问卡在哪；已经不用等的从状态文件里删掉',
    );
  }
  if (ages.invalid > 0) {
    add('waiting-invalid', 'no-sample', '协调线程', `${ages.invalid} 个等待项缺 what 或读不出 since，算不出等了多久`, '补上 what 和起始时间（ISO 时间）');
  }
  if (ages.old.length === 0 && ages.invalid === 0) add('waiting', 'ok', '协调线程', `${ages.young} 个等待项，没有超过 ${hours} 小时的`);
}

/** What the loop stands on (dev-loop §7): what GitHub enforces on main, and whether main is green. */
function assessFooting(input, add) {
  const declared = input.cfg.repository;
  if (input.repoVisibilityUnread) {
    add('repo-visibility', 'no-sample', '协调线程', '读不到仓库可见性（GitHub 调用失败）');
  } else if (input.repoVisibility !== undefined) {
    if (declared?.visibility === undefined) {
      add('repo-visibility', 'no-sample', '协调线程', 'loop.json 没有声明 repository.visibility，可见性对不上也查不出');
    } else if (input.repoVisibility === declared.visibility) {
      add('repo-visibility', 'ok', '协调线程', `仓库可见性是 ${declared.visibility}，与声明一致`);
    } else {
      add(
        'repo-visibility',
        'act',
        '协调线程',
        `仓库可见性是 ${input.repoVisibility}，loop.json 声明的是 ${declared.visibility}`,
        '马上告诉维护者（只有仓库管理员能改）；改可见性会清掉分支保护，改回后一起核对',
      );
    }
  }

  if (input.branchUnread) {
    add('branch-protection', 'no-sample', '协调线程', '读不到 main 的保护状态（GitHub 调用失败）');
  } else if (input.branch !== undefined) {
    const fix = '请维护者在仓库设置里照原样设回（必过检查、严格 up-to-date）；设回之前「CI 绿才合」只靠脚本';
    const missing = (declared?.requiredChecks ?? []).filter((c) => !input.branch.contexts.includes(c));
    if (!input.branch.protected) {
      add('branch-protection', 'act', '协调线程', 'main 没有分支保护', fix);
    } else if (declared?.requiredChecks === undefined) {
      add('branch-protection', 'no-sample', '协调线程', 'main 有保护，但 loop.json 没有声明 repository.requiredChecks，查不了缺哪个');
    } else if (missing.length > 0) {
      add('branch-protection', 'act', '协调线程', `main 的保护缺必过检查：${missing.join('、')}`, fix);
    } else {
      add('branch-protection', 'ok', '协调线程', `main 有分支保护，必过检查 ${declared.requiredChecks.join('、')} 都在`);
    }
  }

  if ((input.disabledWorkflows ?? []).length > 0) {
    add(
      'workflows-disabled',
      'watch',
      '协调线程',
      `停用着的工作流（不跑，红不红都看不到）：${input.disabledWorkflows.join('、')}`,
      '有意停的不用管；GitHub 会自动停掉长期没有活动的定时工作流，不是有意停的请维护者打开',
    );
  }
  if (input.workflowsUnread) {
    add('workflows', 'no-sample', '协调线程', '读不到工作流列表（GitHub 调用失败），main 上红没红这次没查');
  } else if (input.workflows !== undefined) {
    const { red, judged } = redWorkflows(input.workflows);
    for (const w of red) {
      add(
        `workflow:${w.file}`,
        'act',
        '协调线程',
        `main 上 ${w.file} 最近一次是红的（${w.conclusion}，${w.at}，run ${w.id}）`,
        '看日志：偶发就重跑那次 run，绿了下次就不报；不是偶发就分派修复',
      );
    }
    const unread = input.workflows.filter((w) => w.unread).map((w) => w.file);
    if (unread.length > 0) add('workflows-unread', 'no-sample', '协调线程', `读不到这些工作流在 main 上的运行：${unread.join('、')}`);
    if (judged === 0 && unread.length === 0) add('workflows', 'no-sample', '协调线程', '没有读到任何工作流在 main 上的运行结果');
    else if (red.length === 0 && judged > 0) add('workflows', 'ok', '协调线程', `main 上读到结果的 ${judged} 个工作流最近一次都不是红的`);
  }
}

/**
 * The failures that leave a workflow green (docs/state/soft-fail.json, legacy 1188): what the rows
 * point to that a run's own conclusion does not say, an open issue or a failed job. One that the
 * row's `task` is dealing with only waits for its turn, so it is not asked for again every day; it
 * is once the task is merged and the failure is still there.
 */
function assessSoftFails(input, add) {
  if (input.softFailsUnread) {
    add('soft-fail', 'no-sample', '协调线程', `读不出 ${SOFT_FAIL_STATE}，失败不拦的 CI 步骤有没有在失败这次没查`);
    return;
  }
  if (input.softFails === undefined) return;
  const stageIsSound = input.stage !== undefined && lintStage(input.stage).length === 0;
  const items = stageIsSound ? stageProgress(input.stage, input.openPulls, input.mergedPulls) : [];
  let quiet = 0;
  for (const row of input.softFails) {
    const key = `soft-fail:${row.workflow}:${row.label ?? row.job}`;
    const name = `${row.workflow} 里失败不拦的「${row.step ?? row.job}」`;
    let failure;
    if (row.unread) {
      add(key, 'no-sample', row.watchedBy, `读不到${name}有没有在失败（GitHub 调用失败）`);
      continue;
    }
    if (row.goesTo === 'issue' && row.issues.length > 0) {
      failure = row.issues.map((i) => `issue #${i.number} 开了 ${daysBetween(Date.parse(i.created_at), input.now)} 天（${i.title}）`).join('、');
    }
    if (row.goesTo === 'job') {
      if (row.run === undefined) {
        add(key, 'no-sample', row.watchedBy, `${name}在 main 上没有读到有结论的运行`);
        continue;
      }
      const { failed } = row.run;
      const names = `${failed.slice(0, 3).join('、')}${failed.length > 3 ? ' 等' : ''}`;
      if (failed.length > 0) failure = `最近一次运行（${row.run.at}，run ${row.run.id}）里 ${failed.length} 个 job 失败：${names}`;
    }
    if (failure === undefined) {
      quiet++;
      continue;
    }
    const task = items.find((i) => i.id === row.task);
    if (task !== undefined && !task.merged) {
      add(key, 'watch', row.watchedBy, `${name}在失败：${failure}；由 ${task.id} 处理，排在车道 ${task.lane} 第 ${task.position} 项`);
    } else {
      add(
        key,
        'act',
        row.watchedBy,
        `${name}在失败：${failure}${task === undefined ? '' : `；${task.id} 已合入，失败还在`}`,
        `看失败的那次运行：偶发的、原因已经去掉的重跑；要改代码的报给协调线程排进 stage.json，任务 id 由合并线程记进 ${SOFT_FAIL_STATE} 这一行的 task`,
      );
    }
  }
  if (quiet > 0) add('soft-fail', 'ok', '协调线程', `失败不拦的 CI 步骤里，查得到去向的有 ${quiet} 处没有在失败`);
}

/** Whether a change to loop.json says more than what version the host runs and what the next release waits for. */
function changesLoopRules(before, after) {
  const rules = ({ host, release, ...rest }) => JSON.stringify(rest);
  return rules(JSON.parse(before)) !== rules(JSON.parse(after));
}

/**
 * Of the PROCESS_FILES a merge changed, those whose change may be one to the loop. Three kinds are
 * records or product work: the host's version and the release's data in loop.json, ci.yml lines that
 * only register a check, and the staging rehearsal's scenarios.
 * `patch(file)` is the change's text from the first hunk on, `sides(file)` the file before and after.
 */
export function processFiles(files, { patch, sides }) {
  return files.filter((file) => {
    if (file === LOOP_STATE) return changesLoopRules(...sides(file));
    if (file === '.github/workflows/ci.yml') return !onlyAddsChecks(patch(file));
    return file !== '.github/workflows/staging.yml';
  });
}

/**
 * The lines of docs/state/loop-changes.json (dev-loop §9). `values(reading)` gives the numbers of
 * that reading's finding in this report. The conclusion is the readings' alone; what it says is then
 * written into the row. A merge without a row is not held up: the patrol asks for the row afterwards.
 */
function assessChanges(input, values, add) {
  if (input.changes === undefined && input.changesUnreadable === undefined) {
    add('loop-changes', 'watch', '协调线程', `没有 ${LOOP_CHANGES}，流程改动到没到回看的日子这次没查`);
    return;
  }
  const problems = input.changesUnreadable === undefined ? lintChanges(input.changes) : [`${LOOP_CHANGES}: ${input.changesUnreadable}`];
  if (problems.length > 0) {
    add('loop-changes', 'act', '合并线程', `流程改动账本不合格，到期的回看没法查：${problems.slice(0, 3).join('；')}`, '改到 node scripts/guards/loop-changes.mjs 通过');
    return;
  }
  const { changes: rows, withoutRow = [], since } = input.changes;
  const days = input.cfg.cadence.mergeAuditDays ?? 7;

  let missing;
  if (input.processMerges === undefined) {
    add('loop-change-missing', 'no-sample', '合并线程', `读不到近 ${days} 天的提交（历史不够：先 ${DEEPEN}），流程改动有没有漏记账本这次没查`);
  } else {
    const listed = new Set([...rows, ...withoutRow].map((r) => r.pr));
    const name = (m) => (m.pr === undefined ? m.sha.slice(0, 8) : `#${m.pr}`);
    missing = input.processMerges.filter((m) => m.files.length > 0 && m.at >= since && !listed.has(m.pr));
    if (missing.length > 0) {
      add(
        'loop-change-missing',
        'act',
        '合并线程',
        `近 ${days} 天合入的 ${missing.length} 个 PR 改了门槛或流程文件，${LOOP_CHANGES} 里没有：${missing.map((m) => `${name(m)}（${m.files.map((f) => path.basename(f)).join('、')}）`).join('、')}`,
        '下一批记录里补：是流程改动的问作者要预期、护栏和回看日，加一行 changes；只改措辞、只加观察或没有读数会动的，写进 withoutRow 并说明理由',
      );
    }
    for (const m of input.processMerges.filter((l) => l.loosened.length > 0 && l.at >= since)) {
      const approved = rows.find((r) => r.pr === m.pr && m.pr !== undefined)?.approvedBy;
      add(`gate-loosened:${name(m)}`, 'watch', '协调线程', `${name(m)} 合入后门槛变松（批准：${approved ?? '账本里没有写'}）：${m.loosened.join('；')}`, '留痕，写进给维护者的进度里');
    }
  }

  const today = utcDay(input.now);
  const open = rows.filter(isOpenChange);
  const due = open.filter((r) => r.evaluateAfter.date <= today);
  const waiting = open.filter((r) => !due.includes(r));
  const title = (r) => `${r.id}（${r.pr === null ? '不是 PR' : `#${r.pr}`}，${r.evaluateAfter.date}）`;
  // A merge of today has had no batch of records to be written in yet.
  const late = missing?.filter((m) => input.now - Date.parse(m.at) > DAY);
  const own = { samples: rows.length - waiting.length, concluded: rows.length - open.length, missing: late?.length };
  for (const row of due) {
    const { state, said } = conclude(row, (reading) => (reading === 'loop-changes' ? own : values(reading)));
    const write = (to) => `合并线程在 ${LOOP_CHANGES} 里把这一行的 state 改成 ${to}，review 写今天的日期和这句话`;
    const next = {
      kept: `留下：${write('kept')}`,
      reverted: `撤回（${row.revert}）：开撤回 PR，会去掉或放宽检查的先要维护者同意；${write('reverted')}`,
      inconclusive:
        row.state === 'active'
          ? `样本不够，延一次：${write('inconclusive')}，evaluateAfter.date 改成新的日子`
          : '已经延过一次：由你定留还是撤，state 改成 kept 或 reverted，review 里写明样本仍不够',
    };
    add(
      `loop-change:${row.id}`,
      state === undefined ? 'no-sample' : 'act',
      '协调线程',
      `流程改动 ${title(row)}到了回看的日子，${state === undefined ? '这次下不了结论' : `结论 ${state}`}：${row.what}；${said}`,
      state === undefined ? '' : `${next[state]}（结论只认脚本读数，不听提议的会话怎么说，dev-loop §9）`,
    );
  }
  add(
    'loop-changes',
    'ok',
    '协调线程',
    `流程改动账本：${rows.length} 项，${own.concluded} 项有了结论${due.length > 0 ? `，${due.length} 项到期` : ''}${waiting.length > 0 ? `；等回看的：${waiting.map(title).join('、')}` : ''}`,
  );
}

/** The findings, most urgent first; those of one level keep their order. */
function bySeverity(findings) {
  const order = { act: 0, 'no-sample': 1, watch: 2, ok: 3 };
  return [...findings].sort((a, b) => order[a.level] - order[b.level]);
}

/**
 * The report: `[{ key, level, owner, message, action }]` (a reading has `values` too), most urgent
 * first. `input` holds what `collect` read; a part that could not be read is undefined and becomes a
 * no-sample finding.
 */
export function assess(input) {
  const { cfg, now } = input;
  const findings = [];
  // `values`: the numbers of a reading (READINGS of guards/loop-changes.mjs), for assessChanges.
  const add = (key, level, owner, message, action = '', values = undefined) => findings.push({ key, level, owner, message, action, ...(values && { values }) });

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
        '看挂起以来有没有同类问题再出现：没有的，交合并线程在下一次成批记录里整行移到 status-history.md，状态写「关闭（不做：挂起到期，复现再开）」；再出现过的，改阶段内处理，或写新的日期重新挂起；只有主机上才能定的，改「待主机：<看什么>」（dev-loop.md §4 第 7 条）',
      );
    }
    if (ages.waiting.length > 0) {
      add(
        'legacy-parked-waiting',
        'watch',
        '协调线程',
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
      // pr-gate's judgement (freezeProblems): only a listed row that is still open is waited for.
      const openIds = new Set(input.legacy.filter(isOpenRow).map((r) => r.id));
      const stillOpen = freeze.legacy.filter((id) => openIds.has(id));
      const legacy = stillOpen.length > 0 ? `；另要关遗留 ${stillOpen.join('、')}` : '';
      if (shipped) {
        add('release-freeze', 'act', '合并线程', `${freeze.version} 已发版，release.freeze 还在`, '下一次记录里删掉 docs/state/loop.json 的 release.freeze（dev-loop §6）');
      } else {
        const what = pending.length > 0 ? `还没合 ${pending.join('、')}` : '任务都已合入';
        const next = pending.length > 0 ? '前提 PR 合入后的记录里填 mergedIn；都合入之前不合 release PR' : '';
        add('release-freeze', 'watch', '合并线程', `${freeze.version} 的发版前提冻结（${freeze.since} 起）：${what}${legacy}`, next);
      }
    }
    if (input.legacyAtUpgradeUnread) {
      add('legacy-host-wait', 'no-sample', '合并线程', '读不到主机上次升级前的遗留表（GitHub 调用失败），升级后还「待主机」的 P3 这次没查');
    } else if (input.legacyAtUpgrade !== undefined) {
      const past = hostWaitingPastUpgrade(input.legacyAtUpgrade, input.legacy);
      add(
        'legacy-host-wait',
        past.length > 0 ? 'act' : 'ok',
        '合并线程',
        past.length > 0
          ? `${past.length} 条 P3 在主机 ${cfg.host.appliedOn} 升级前就「待主机」，现在还是：${past.join('、')}`
          : `没有跨过主机上次升级（${cfg.host.appliedOn}）还「待主机」的 P3`,
        past.length > 0 ? '照升级结果逐条核：看到了的关掉；主机上看不出的改回开放并定档（dev-loop.md §4）' : '',
      );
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
      // Over the soft limit the rule already says what happens, so there is nothing to decide.
      add(
        'legacy-flow',
        over || f.net > 0 ? 'watch' : 'ok',
        over ? '合并线程' : '协调线程',
        `近 7 天遗留：新登记且仍开放 ${f.registered} 条（P3 ${f.registeredP3}），关闭 ${f.closed} 条，净 ${f.net >= 0 ? '+' : ''}${f.net}${over ? `；新 P3 超过每周 ${cfg.legacy.weeklyNewP3Soft} 条的软上限` : ''}`,
        over ? '本周其余新登记默认进挂起档（dev-loop §4 第 4 条），不用另做决定' : '',
      );
    }
  }

  // 4. How much of the week's commits only record (for information), and whether the records of
  // today and yesterday were written in batches.
  if (input.commits === undefined) {
    add('commit-mix', 'no-sample', '合并线程', `读不到近 7 天的提交（历史不够：先 ${DEEPEN}）`);
    add('record-batches', 'no-sample', '合并线程', '读不到近 7 天的提交，记录是不是按批写的这次没查');
  } else {
    const m = commitMix(input.commits.map((c) => c.subject));
    if (m.share === undefined) {
      add('commit-mix', 'no-sample', '合并线程', '近 7 天没有提交');
    } else {
      add('commit-mix', 'ok', '合并线程', `近 7 天 ${m.total} 次提交，其中文档与记录 ${m.docs} 次（${Math.round(m.share * 100)}%，docs(status) ${m.status} 次）`);
    }
    const max = cfg.cadence.recordBatchesPerDayMax;
    const days = recordBatches(input.commits, now);
    const over = days.filter((d) => d.count > max);
    add(
      'record-batches',
      over.length > 0 ? 'act' : 'ok',
      '合并线程',
      over.length > 0
        ? `${over.map((d) => `${d.day} 有 ${d.count} 次`).join('、')} docs(status) 记录提交，一天最多 ${max} 次`
        : `今天和昨天（UTC）的 docs(status) 记录提交是 ${days.map((d) => d.count).join(' 次和 ')} 次，没有超过一天 ${max} 次`,
      over.length > 0 ? '记录按批写（dev-loop §6）：把接下来合入的攒到下一批' : '',
    );
  }

  // 5. The stage: its exits, its lanes, and whether what is being done was asked for; and the
  // journeys: what no automated layer verifies yet.
  const items = assessStage(input, add);
  // A gap names a task of the stage, so without a usable stage there is nothing to judge it by.
  if (items) assessJourneys(input, items, add);
  assessGoals(input, items, add);
  assessRounds(input, add);
  assessMinutes(input, add);
  if (input.usageSnapshots !== undefined) {
    const count = (window) => countIn(input, items, window);
    assessUsage({ snapshots: input.usageSnapshots, cfg: cfg.usage, days: cfg.goals.speedDays, now, count }, add);
  }

  // 6. Optional readings.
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
  const stalledNumbers = new Set((input.claimStalls ?? []).map((p) => p.number));
  for (const pr of (input.quietPulls ?? []).filter((p) => !stalledNumbers.has(p.number))) {
    add(
      `pr:${pr.number}`,
      'act',
      '协调线程',
      `#${pr.number}${pr.draft ? '（draft）' : ''} ${pr.days} 天没有动静：${pr.title}`,
      '问作者线程卡在哪一步；等评审的直接找对应席位',
    );
  }
  assessUnattended(input, add);
  assessFooting(input, add);
  assessSoftFails(input, add);
  // Whoever merges can still do it past the status, required or not: this is where it shows (dev-loop §3).
  if (input.mergeGate !== undefined) {
    const { days, merged } = input.mergeGate;
    const without = merged.filter((p) => p.now !== 'success');
    const late = merged.filter((p) => p.then !== 'success' && p.now === 'success');
    const values = { samples: merged.length, pulls: without.length + late.length };
    for (const p of without) {
      add(
        `merged-without-review-gate:${p.number}`,
        'act',
        '协调线程',
        `#${p.number} 合入时席位裁定没有过门（${p.now === undefined ? `没有 ${REVIEW_GATE} 状态` : `${REVIEW_GATE} 是 ${p.now}`}，合入的 head ${p.head.slice(0, 8)}）：${p.title}`,
        '缺的席位写在那条状态里：请它们评审合入的 head，在 PR 上给裁定行，状态变成 success 这一条就消失；有问题按 §4 登记并开修复 PR（dev-loop §3）',
        values,
      );
    }
    if (merged.length === 0) {
      add('merged-without-review-gate', 'no-sample', '协调线程', `近 ${days} 天、${REVIEW_GATE} 上线之后没有合入的 PR，合入前过没过席位裁定没有样本`, '', values);
    } else if (without.length === 0) {
      add(
        'merged-without-review-gate',
        'ok',
        '协调线程',
        late.length === 0
          ? `近 ${days} 天合入 ${merged.length} 个 PR，合入时席位裁定都过了门`
          : `近 ${days} 天合入 ${merged.length} 个 PR，${late.length} 个合入时席位裁定还没过门、之后补上：${late.map((p) => `#${p.number}`).join('、')}`,
        '',
        values,
      );
    }
  }
  if (input.mergeGateUnread) {
    add('merged-without-review-gate', 'no-sample', '协调线程', '读不到合入的 PR 或它们的提交状态（GitHub 调用失败），合入前过没过席位裁定这次没查');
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

  assessChanges(input, (reading) => findings.find((f) => (f.key === reading || f.key.startsWith(`${reading}:`)) && f.values)?.values, add);

  return bySeverity(findings);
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
export const ghJson = (endpoint) => JSON.parse(execFileSync('gh', ['api', endpoint], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
/** Every page of a GitHub listing (per_page=100). */
function ghPages(endpoint) {
  const all = [];
  for (let page = 1; ; page++) {
    const batch = ghJson(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    all.push(...batch);
    if (batch.length < 100) return all;
  }
}

/** A pull request's conversation and review bodies that may carry a verdict line. */
const verdictComments = (slug, number) =>
  trustedBodies([
    ...ghPages(`repos/${slug}/issues/${number}/comments`).map((c) => ({ at: c.created_at, body: c.body, association: c.author_association })),
    ...ghPages(`repos/${slug}/pulls/${number}/reviews`).map((c) => ({ at: c.submitted_at, body: c.body, association: c.author_association })),
  ]);

/**
 * The GitHub readings of assessUnattended, assessFooting and assessSoftFails. Each is read on its own, and a failed
 * one says so instead of taking the rest of the report with it. Reads only.
 */
function collectLoopChecks(input, open, queue) {
  const { cfg, now } = input;
  const hours = cfg.cadence.unattendedHours ?? UNATTENDED_HOURS;
  const read = (unreadKey, fn) => {
    try {
      fn(repoSlug());
    } catch {
      input[unreadKey] = true;
    }
  };
  // Unread open pulls are already the `pulls` no-sample finding.
  if (open !== undefined) {
    read('claimStallsUnread', (slug) => {
      const drafts = claimedDrafts(open, queue).map((d) => ({ ...d, headAt: ghJson(`repos/${slug}/commits/${d.sha}`).commit.committer.date }));
      input.claimStalls = stalledClaims(drafts, now, hours);
    });
    read('outsidePullsUnread', (slug) => {
      input.outsidePulls = outsidePulls(open, now, hours).filter((p) => !hasCountedVerdict(verdictComments(slug, p.number)));
    });
  }
  read('legacyAtUpgradeUnread', (slug) => {
    // From GitHub, not the checkout: the last upgrade is usually older than a shallow clone's history.
    const [commit] = ghJson(`repos/${slug}/commits?sha=main&until=${cfg.host.appliedOn}T00:00:00Z&per_page=1`);
    const file = ghJson(`repos/${slug}/contents/${STATUS}?ref=${commit.sha}`);
    input.legacyAtUpgrade = parseLegacyTable(Buffer.from(file.content, 'base64').toString('utf8'));
  });
  read('repoVisibilityUnread', (slug) => {
    const { visibility } = ghJson(`repos/${slug}`);
    if (typeof visibility !== 'string') throw new TypeError('no visibility in the answer');
    input.repoVisibility = visibility;
  });
  read('branchUnread', (slug) => {
    const branch = ghJson(`repos/${slug}/branches/main`);
    if (typeof branch.protected !== 'boolean') throw new TypeError('no protected flag in the answer');
    input.branch = { protected: branch.protected, contexts: branch.protection?.required_status_checks?.contexts ?? [] };
  });
  read('workflowsUnread', (slug) => {
    // The repository's own workflow files (not GitHub's dynamic ones). A disabled one no longer
    // runs, so it has no result to read; it is named instead.
    const own = ghJson(`repos/${slug}/actions/workflows?per_page=100`).workflows.filter((w) =>
      w.path.startsWith('.github/workflows/'),
    );
    input.disabledWorkflows = own.filter((w) => w.state.startsWith('disabled')).map((w) => path.basename(w.path));
    const active = own.filter((w) => w.state === 'active');
    input.workflows = active.map((w) => {
      const file = path.basename(w.path);
      try {
        return { file, runs: ghJson(`repos/${slug}/actions/workflows/${w.id}/runs?branch=main&status=completed&per_page=30`).workflow_runs };
      } catch {
        return { file, runs: [], unread: true };
      }
    });
  });
  read('softFailsUnread', (slug) => {
    // `log` rows go nowhere that can be read; the guard holds them to a reason.
    input.softFails = readSoftFails()
      .steps.filter((row) => row.goesTo !== 'log')
      .map((row) => {
        try {
          return readSoftFail(slug, row);
        } catch {
          return { ...row, unread: true };
        }
      });
  });
}

/**
 * The run whose jobs say how a workflow with soft jobs is doing (`runs` newest first): the latest that
 * judges main, or a scheduled one that ended cancelled. GitHub ends the run that way when a soft job
 * passes its `timeout-minutes` (measured by the host-ci seat on #1923); passing over it would report last
 * week's run as this week's.
 */
export const softJobRun = (runs) => runs.find((run) => judgesMain(run) || (run.event === 'schedule' && run.conclusion === 'cancelled'));

/** The names of the jobs that did not finish their work. */
export const softJobsFailed = (jobs) =>
  jobs.flatMap((job) => (RED_CONCLUSIONS.includes(job.conclusion) ? [job.name] : job.conclusion === 'cancelled' ? [`${job.name}（超时或被取消）`] : []));

/** A row of docs/state/soft-fail.json with what GitHub says about it: the open issues, or the latest run's failed jobs. */
function readSoftFail(slug, row) {
  if (row.goesTo === 'issue') {
    const issues = ghPages(`repos/${slug}/issues?state=open&labels=${encodeURIComponent(row.label)}`);
    return { ...row, issues: issues.filter((i) => i.pull_request === undefined) };
  }
  const { workflow_runs: runs } = ghJson(`repos/${slug}/actions/workflows/${row.workflow}/runs?branch=main&status=completed&per_page=30`);
  const last = softJobRun(runs);
  if (last === undefined) return row;
  const { jobs } = ghJson(`repos/${slug}/actions/runs/${last.id}/jobs?per_page=100`);
  return { ...row, run: { id: last.id, at: last.created_at, failed: softJobsFailed(jobs) } };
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
      for (const c of batch) comments.push({ pull: pullOf(c), association: c.author_association, body: c.body, at: c.created_at });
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
    reviewRounds: reviewRounds(comments),
    verdictTimes: verdictLines(comments.filter((c) => Number.isInteger(c.pull)), counted),
    noteTopicsTruncated: truncated,
    registeredTopics: registeredTopics(...[STATUS, STATUS_HISTORY].map((f) => (fileSize(f) === undefined ? '' : readRepoFile(f)))),
  };
}

/**
 * The minutes that `jobs` ran on a head, from its check runs, the parts of a matrix (`test-kernel (1)`)
 * together. `jobs` are those of .github/ci-inputs.json: the others run on every pull request anyway,
 * and some (`write-review-status`) the more often the more is written there.
 */
export const jobMinutes = (checks, jobs) =>
  checks
    .filter((c) => c.app?.slug === 'github-actions' && c.conclusion !== 'skipped' && jobs.includes(c.name.replace(/ \(.*\)$/, '')))
    .reduce((sum, c) => sum + (Date.parse(c.completed_at) - Date.parse(c.started_at)) / MINUTE, 0);

/** The merges into this checkout's branch since `since` that touched PROCESS_FILES: `[{ sha, at, pr, files, loosened }]`. */
function collectProcessMerges(since) {
  const log = git(['log', '--first-parent', `--since=${since}`, '--format=%H %cI %s', 'HEAD', '--', ...PROCESS_FILES]);
  return log
    ?.split('\n')
    .filter(Boolean)
    .map((line) => {
      const [, sha, at, subject] = /^(\S+) (\S+) (.*)$/.exec(line);
      const [before, after] = [`${sha}^`, sha];
      const show = (ref, file) => git(['show', `${ref}:${file}`]) ?? '{}';
      const changed = git(['diff', '--name-only', before, after, '--', ...PROCESS_FILES]).split('\n').filter(Boolean);
      const files = processFiles(changed, {
        patch: (file) => git(['diff', before, after, '--', file]).replace(/^[\s\S]*?\n(?=@@ )/, ''),
        sides: (file) => [show(before, file), show(after, file)],
      });
      const gates = files.some((f) => f === LOOP_STATE || f === REVIEW_MAP);
      const pr = /\(#(\d+)\)$/.exec(subject)?.[1];
      return { sha, at: new Date(at).toISOString(), pr: pr === undefined ? undefined : Number(pr), files, loosened: gates ? loosenedBetween(before, after) : [] };
    });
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
  let legacyClosed;
  try {
    legacyClosed = closedLegacyRows(readRepoFile(STATUS_HISTORY));
  } catch {
    legacyClosed = undefined;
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
  const commits = baseRev
    ? git(['log', `--since=${weekAgo}`, '--format=%cI %s', 'HEAD'])
        ?.split('\n')
        .filter(Boolean)
        .map((l) => ({ at: l.slice(0, l.indexOf(' ')), subject: l.slice(l.indexOf(' ') + 1) }))
    : undefined;

  const input = {
    cfg,
    now,
    tags,
    sizes: Object.fromEntries(Object.keys(cfg.docBudgets).map((f) => [f, fileSize(f)])),
    legacy,
    legacyClosed,
    legacyWeekAgo,
    commits,
  };
  try {
    input.stage = readStage(); // undefined when the checkout has none
  } catch (err) {
    input.stageUnreadable = err.message;
  }
  try {
    input.journeys = readJourneys(); // undefined when the checkout has none
  } catch (err) {
    input.journeysUnreadable = err.message;
  }
  input.repo = checkout;
  try {
    input.changes = readChanges(); // undefined when the checkout has none
  } catch (err) {
    input.changesUnreadable = err.message;
  }
  // Without the commit before the window (`baseRev`) the history may be cut short, as for `commits`.
  try {
    if (baseRev) input.processMerges = collectProcessMerges(weekAgo);
  } catch {
    // stays undefined: no-sample, and the rest of the report goes on
  }

  const memoryIndex = flag(args, '--memory-index');
  if (memoryIndex) input.memoryIndexSize = statSync(memoryIndex).size;

  const usage = flag(args, '--usage');
  if (usage) {
    try {
      input.usageSnapshots = readFileSync(usage, 'utf8');
    } catch {
      input.usageSnapshots = null; // asked for and unreadable: no-sample, not silence
    }
  }

  const patrolState = flag(args, '--patrol-state');
  if (patrolState) {
    try {
      input.patrolState = JSON.parse(readFileSync(patrolState, 'utf8'));
    } catch {
      input.patrolState = null; // asked for and unreadable: no-sample, not silence
    }
  }

  if (args.includes('--github')) {
    // About twenty requests, and one for each pull request merged in the last week; one that fails
    // must not take the rest of the report with it.
    // Closed pull requests, newest update first; a page is read once for the stage's lines, the
    // three numbers and the merge audit below.
    const pages = new Map();
    const closedPage = (page) => {
      if (!pages.has(page)) pages.set(page, ghJson(`repos/${repoSlug()}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`));
      return pages.get(page);
    };
    try {
      // Two pages at least, and on until the window before the last one is covered (assessSpeed).
      const from = now - 2 * cfg.goals.speedDays * DAY;
      const closed = [];
      for (let page = 1; page <= CLOSED_PAGE_CAP; page++) {
        closed.push(...closedPage(page));
        // Merged later than the oldest update that was read, a pull request is in the list.
        input.mergedPullsReach = closedPage(page).length < 100 ? undefined : Date.parse(closed.at(-1).updated_at);
        if (input.mergedPullsReach === undefined || (page > 1 && input.mergedPullsReach <= from)) break;
      }
      input.mergedPulls = closed.filter((p) => p.merged_at);
    } catch {
      input.mergedPullsUnread = true;
    }
    let open;
    try {
      open = ghJson(`repos/${repoSlug()}/pulls?state=open&per_page=100`);
      input.openPulls = open;
      input.quietPulls = open
        .map((p) => ({ number: p.number, title: p.title, draft: p.draft, days: daysBetween(Date.parse(p.updated_at), now) }))
        .filter((p) => p.days >= cfg.cadence.stalePrDays && !/^chore\(main\): release /.test(p.title));
    } catch {
      input.pullsUnread = true;
    }
    // Claims on queue items are only known when the stage file is well-formed (assess reports it).
    const stageIsSound = input.stage !== undefined && lintStage(input.stage).length === 0;
    collectLoopChecks(input, open, stageIsSound ? queueItems(input.stage) : []);
    // Pull requests merged in the last cadence.mergeAuditDays days, and since main has the workflow
    // that writes the status: before that no head had one.
    try {
      const slug = repoSlug();
      const days = cfg.cadence.mergeAuditDays ?? 7;
      const added = ghJson(`repos/${slug}/commits?sha=main&path=.github/workflows/${REVIEW_GATE}.yml&per_page=100`).at(-1);
      const since = Math.max(now - days * DAY, added === undefined ? now : Date.parse(added.commit.committer.date));
      // Newest update first: a PR merged in the window was updated in it, so stop at the first page that reaches past it.
      const closed = [];
      for (let page = 1; ; page++) {
        const batch = closedPage(page);
        closed.push(...batch);
        if (batch.length < 100 || Date.parse(batch.at(-1).updated_at) < since) break;
      }
      const merged = gatedMerges(closed, since).map((p) => ({
        number: p.number,
        title: p.title,
        head: p.head.sha,
        ...gateStates(ghPages(`repos/${slug}/commits/${p.head.sha}/statuses`), p.merged_at),
      }));
      input.mergeGate = { days, merged };
    } catch {
      input.mergeGateUnread = true;
    }
    const isDue = (r) => isOpenChange(r) && r.evaluateAfter.date <= utcDay(now) && r.expects.some((e) => e.reading === 'ci-minutes');
    if (input.changes !== undefined && lintChanges(input.changes).length === 0 && input.changes.changes.some(isDue)) {
      try {
        const merged = gatedMerges(input.mergedPulls, now - 7 * DAY).filter((p) => commitType(p.title) !== 'docs');
        const jobs = Object.values(JSON.parse(readRepoFile(CI_INPUTS)).workflows).flatMap((w) => Object.keys(w.jobs));
        input.ciMinutes = merged.map((p) => jobMinutes(ghJson(`repos/${repoSlug()}/commits/${p.head.sha}/check-runs?per_page=100`).check_runs, jobs));
      } catch {
        input.ciMinutesUnread = true;
      }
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
  const input = collect(args);
  let findings = assess(input);
  const stateFile = flag(args, '--patrol-state');
  let acts;
  if (stateFile) ({ findings, acts } = actStreaks(findings, input.patrolState, utcDay(input.now), input.cfg.cadence));
  console.log(args.includes('--json') ? JSON.stringify(findings, null, 2) : render(findings));
  if (acts !== undefined && writesActs(args)) {
    try {
      saveActs(stateFile, acts);
    } catch (err) {
      console.error(`loop-health: cannot write ${stateFile}, so the next run does not know today's findings: ${err.message}`);
    }
  }
  const history = flag(args, '--usage-history');
  if (history && writesActs(args)) {
    try {
      saveReadings(history, utcDay(input.now), findings);
    } catch (err) {
      console.error(`loop-health: cannot write ${history}, so today's numbers are not kept: ${err.message}`);
    }
  }
  if (args.includes('--strict') && findings.some((f) => f.level === 'act')) process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
