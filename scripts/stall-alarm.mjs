#!/usr/bin/env node
// scripts/stall-alarm.mjs — has the whole project stopped? (docs/runbooks/dev-loop.md §7, 「停转告知」).
//
// The daily patrol (`loop-health.mjs`) runs inside a Claude session, so when every session stops
// the patrol stops with them and nothing says so: from 2026-12-05 evening to 12-10 morning (US
// Pacific) the project made no commit and no pull request moved for four and a half days. The usual
// cause is the sessions' weekly usage allowance running out, which the maintainer expects to recur
// (2026-12-13): a pause, not a fault. So this is a notice, not an alarm to act on.
// `.github/workflows/stall-alarm.yml` runs it on GitHub's own schedule, outside any session, opens
// one issue assigned to the repository owner when the verdict turns "stopped" (GitHub mails that
// once), afterwards only edits the issue's title and table (edits send no mail), and closes it once
// main moves again.
//
// Stopped means: main's latest commit that is not a record (isRecordCommit) is at least
// `cadence.stallAlarmIdleHours` (docs/state/loop.json) old, and a pull request from one of this
// repository's own branches is open, drafts included — work is waiting and nothing lands. A record
// commit (`docs(status)`, a release) is not work landing: on 2026-12-20 the merge thread's daily
// record closed the notice while the author's draft had not moved for a day and a half.
// release-please's pull request waits for a release decision, and one from a fork is anyone's on a
// public repository, so neither counts. An empty queue with a quiet main is not reported.
//
//   node scripts/stall-alarm.mjs --commits <file> --pulls <file> [--body-file <file>] [--now <ISO time>]
//
//   --commits    the JSON array of `GET /repos/{owner}/{repo}/commits?sha=main&per_page=100`, newest first
//   --pulls      the JSON array of `GET /repos/{owner}/{repo}/pulls?state=open` (all pages)
//   --body-file  where to write the issue body when stopped
//   --now        judge as of this time instead of the clock (tests, replays)
//
// Prints `key=value` lines for `$GITHUB_OUTPUT` (stalled, title, close_note, idle_hours, last_commit)
// and a one-line summary on stderr. The issue carries pull request numbers, states and durations
// only: no titles, branch names or anything else from the repository's contents (public repository).
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HOUR = 3_600_000;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOOP_STATE = path.join(ROOT, 'docs/state/loop.json');

// Subjects of commits that only write down what already happened: the merge thread's status records
// and a release (release-please writes `chore(main): release X.Y.Z`).
const RECORD_SUBJECT = /^(docs\(status\)!?:|chore\(release\)!?:|chore\(main\): release )/;

/** Whether a commit message's first line marks a record, not work. */
export function isRecordCommit(message) {
  return RECORD_SUBJECT.test(String(message ?? '').split('\n', 1)[0]);
}

/**
 * When main last moved with work: the commit time of the newest commit in `commits` (the REST
 * list, newest first) that is not a record. When the whole page is records, the oldest of them:
 * main has been without work at least that long.
 */
export function lastWorkCommitAt(commits) {
  if (!Array.isArray(commits) || commits.length === 0)
    throw new TypeError("main's commit list is empty or not a list");
  const work = commits.find((c) => !isRecordCommit(c?.commit?.message)) ?? commits.at(-1);
  return work?.commit?.committer?.date ?? work?.commit?.author?.date;
}

/** release-please's own pull request waits for a release decision, not for work. */
export function isReleasePull(pull) {
  return typeof pull?.head?.ref === 'string' && pull.head.ref.startsWith('release-please--');
}

/** A pull request from a branch of this repository; one from a fork (or a deleted fork) is not. */
export function isOwnBranchPull(pull) {
  const head = pull?.head?.repo?.full_name;
  return typeof head === 'string' && head === pull?.base?.repo?.full_name;
}

/**
 * The verdict. `lastCommitAt` is the time of main's latest commit that is not a record; `pulls` the open pull requests as the
 * REST API lists them; `idleHours` the threshold. Durations are whole hours, rounded down.
 */
export function assessStall({ now, lastCommitAt, pulls, idleHours }) {
  if (!Number.isInteger(idleHours) || idleHours <= 0)
    throw new RangeError('idleHours must be a positive integer');
  const last = Date.parse(lastCommitAt);
  if (Number.isNaN(last))
    throw new TypeError(`main's latest work commit time is not a time: ${String(lastCommitAt)}`);
  const hours = (from) => Math.max(0, Math.floor((now - from) / HOUR));
  const waiting = (Array.isArray(pulls) ? pulls : [])
    .filter((p) => Number.isInteger(p?.number) && isOwnBranchPull(p) && !isReleasePull(p))
    .map((p) => ({
      number: p.number,
      draft: p.draft === true,
      quietHours: Number.isNaN(Date.parse(p.updated_at)) ? null : hours(Date.parse(p.updated_at)),
    }))
    .sort((a, b) => a.number - b.number);
  const idle = hours(last);
  return {
    stalled: idle >= idleHours && waiting.length > 0,
    idleHours: idle,
    threshold: idleHours,
    lastCommitAt: new Date(last).toISOString(),
    waiting,
  };
}

function duration(h) {
  return h >= 48 ? `${h} 小时（约 ${Math.floor(h / 24)} 天）` : `${h} 小时`;
}

export function issueTitle(v) {
  return `停转告知：main 已 ${v.idleHours} 小时没有记录以外的新提交，${v.waiting.length} 个 PR 在等`;
}

/** The one comment left when the issue closes: why it closed. */
export function closeNote(v) {
  return v.idleHours < v.threshold
    ? `main 有了记录以外的新提交（${v.lastCommitAt}），项目在动了，关闭。`
    : `已经没有在等的 PR（main 仍停在 ${v.lastCommitAt}），关闭。`;
}

/** The issue body: numbers, states and durations only. */
export function issueBody(v, runUrl = '') {
  const rows = v.waiting.map(
    (p) =>
      `| #${p.number} | ${p.draft ? 'draft' : 'ready'} | ${p.quietHours === null ? '—' : duration(p.quietHours)} |`,
  );
  return [
    '**这是告知，不要求处理。**',
    '',
    `main 已经 ${duration(v.idleHours)}没有记录以外的新提交（最后一次 ${v.lastCommitAt}，告知线 ${v.threshold} 小时；状态记录和发版提交不算），下面这些 PR 还开着：`,
    '',
    '| PR | 状态 | 距上次更新 |',
    '|---|---|---|',
    ...rows,
    '',
    '最常见的原因是会话的每周使用额度用完：项目里的会话都会暂停，额度恢复后自己接着做，这是预期中的暂停。',
    '额度并没有用完却停着，才值得去项目里看协调线程和作者线程卡在哪；会话里的每日巡检这时也停着，不会替你说。',
    '',
    'main 有了记录以外的新提交以后，下一次检查会关掉这个 issue。停着的这段时间里它只开这一次：之后每 6 小时只改标题和上表的时长，不发评论。',
    '',
    `这个 issue 由 \`stall-alarm\` workflow 开，不依赖任何 Claude 会话（\`docs/runbooks/dev-loop.md\` §7）。${runUrl ? `最近一次检查：${runUrl}` : ''}`,
    '',
  ].join('\n');
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (
      !['--commits', '--pulls', '--body-file', '--now'].includes(flag) ||
      argv[i + 1] === undefined
    ) {
      throw new Error(
        `usage: stall-alarm.mjs --commits <file> --pulls <file> [--body-file <file>] [--now <ISO time>] (bad: ${flag})`,
      );
    }
    out[flag.slice(2)] = argv[++i];
  }
  if (!out.commits || !out.pulls) throw new Error('--commits and --pulls are required');
  return out;
}

export function main(argv, env = process.env) {
  const a = args(argv);
  const cfg = readJson(LOOP_STATE);
  const idleHours = cfg?.cadence?.stallAlarmIdleHours;
  const commits = readJson(a.commits);
  const now = a.now === undefined ? Date.now() : Date.parse(a.now);
  if (Number.isNaN(now)) throw new TypeError(`--now is not a time: ${a.now}`);
  const v = assessStall({
    now,
    lastCommitAt: lastWorkCommitAt(commits),
    pulls: readJson(a.pulls),
    idleHours,
  });
  const runUrl =
    env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
      ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
      : '';
  if (v.stalled && a['body-file']) writeFileSync(a['body-file'], issueBody(v, runUrl));
  process.stderr.write(
    `stall-alarm: no work commit on main for ${v.idleHours} h (threshold ${v.threshold} h), ${v.waiting.length} waiting PR(s) from own branches besides release-please — ${v.stalled ? 'STOPPED' : 'ok'}\n`,
  );
  return [
    `stalled=${v.stalled}`,
    `title=${issueTitle(v)}`,
    `close_note=${closeNote(v)}`,
    `idle_hours=${v.idleHours}`,
    `last_commit=${v.lastCommitAt}`,
  ].join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    process.stdout.write(`${main(process.argv.slice(2))}\n`);
  } catch (err) {
    process.stderr.write(`stall-alarm: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }
}
