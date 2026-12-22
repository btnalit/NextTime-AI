// Tests for scripts/stall-alarm.mjs (dev-loop §7 停转告知): the verdict, the issue it writes, and the
// CLI the workflow runs on the REST API's own JSON.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assessStall,
  closeNote,
  isOwnBranchPull,
  isRecordCommit,
  isReleasePull,
  issueBody,
  issueTitle,
  lastWorkCommitAt,
} from './stall-alarm.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'stall-alarm.mjs');
const LOOP = JSON.parse(
  readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs/state/loop.json'),
    'utf8',
  ),
);
const dir = mkdtempSync(path.join(tmpdir(), 'stall-alarm-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const NOW = Date.parse('2026-12-10T15:00:00Z');
const REPO = { full_name: 'owner/repo' };
const pull = (
  number,
  { draft = false, ref = `topic-${number}`, updated = '2026-12-06T02:00:00Z', repo = REPO } = {},
) => ({
  number,
  draft,
  head: { ref, repo },
  base: { ref: 'main', repo: REPO },
  updated_at: updated,
  title: `a title that must never reach the issue ${number}`,
});

test('stalled when main is idle past the line and a pull request waits', () => {
  // The 12-05 → 12-10 stall: main last moved 12-06 02:00 UTC, draft #1738 open.
  const v = assessStall({
    now: NOW,
    lastCommitAt: '2026-12-06T02:00:00Z',
    pulls: [pull(1738, { draft: true })],
    idleHours: 24,
  });
  assert.equal(v.stalled, true);
  assert.equal(v.idleHours, 109);
  assert.deepEqual(v.waiting, [{ number: 1738, draft: true, quietHours: 109 }]);
});

test('not stalled under the line, however many pull requests wait', () => {
  const v = assessStall({
    now: NOW,
    lastCommitAt: new Date(NOW - 23.9 * 3_600_000).toISOString(),
    pulls: [pull(1), pull(2)],
    idleHours: 24,
  });
  assert.equal(v.stalled, false);
  assert.equal(v.idleHours, 23);
});

test('exactly at the line counts as stalled', () => {
  const v = assessStall({
    now: NOW,
    lastCommitAt: new Date(NOW - 24 * 3_600_000).toISOString(),
    pulls: [pull(1)],
    idleHours: 24,
  });
  assert.equal(v.stalled, true);
});

test('a quiet main with nothing waiting is a pause, not a stall', () => {
  const v = assessStall({
    now: NOW,
    lastCommitAt: '2026-12-01T00:00:00Z',
    pulls: [],
    idleHours: 24,
  });
  assert.equal(v.stalled, false);
});

test("release-please's pull request alone does not count as waiting work", () => {
  const release = pull(1607, { ref: 'release-please--branches--main--components--nexttime-ai' });
  assert.equal(isReleasePull(release), true);
  const v = assessStall({
    now: NOW,
    lastCommitAt: '2026-12-01T00:00:00Z',
    pulls: [release],
    idleHours: 24,
  });
  assert.equal(v.stalled, false);
  assert.deepEqual(v.waiting, []);
  const both = assessStall({
    now: NOW,
    lastCommitAt: '2026-12-01T00:00:00Z',
    pulls: [release, pull(9)],
    idleHours: 24,
  });
  assert.deepEqual(
    both.waiting.map((p) => p.number),
    [9],
  );
});

test("a fork's pull request is not this project's waiting work", () => {
  const fork = pull(4242, { ref: 'main', repo: { full_name: 'someone/repo' } });
  const gone = pull(4243, { repo: null }); // its fork was deleted
  assert.equal(isOwnBranchPull(pull(9)), true);
  assert.equal(isOwnBranchPull(fork), false);
  assert.equal(isOwnBranchPull(gone), false);
  const v = assessStall({
    now: NOW,
    lastCommitAt: '2026-12-01T00:00:00Z',
    pulls: [fork, gone],
    idleHours: 24,
  });
  assert.equal(v.stalled, false);
  const mixed = assessStall({
    now: NOW,
    lastCommitAt: '2026-12-01T00:00:00Z',
    pulls: [fork, pull(9)],
    idleHours: 24,
  });
  assert.deepEqual(
    mixed.waiting.map((p) => p.number),
    [9],
  );
});

test('refuses a threshold or a commit time it cannot read', () => {
  assert.throws(
    () => assessStall({ now: NOW, lastCommitAt: '2026-12-01T00:00:00Z', pulls: [], idleHours: 0 }),
    RangeError,
  );
  assert.throws(
    () => assessStall({ now: NOW, lastCommitAt: undefined, pulls: [], idleHours: 24 }),
    TypeError,
  );
});

test('the issue carries numbers, states and durations, never titles or branch names', () => {
  const v = assessStall({
    now: NOW,
    lastCommitAt: '2026-12-06T02:00:00Z',
    pulls: [
      pull(1790, { ref: 'claude/some-branch', updated: '2026-12-10T14:30:00Z' }),
      pull(1738, { draft: true }),
    ],
    idleHours: 24,
  });
  const body = issueBody(v, 'https://example.invalid/run/1');
  assert.match(body, /\| #1738 \| draft \| 109 小时（约 4 天） \|/);
  assert.match(body, /\| #1790 \| ready \| 0 小时 \|/);
  assert.match(body, /example\.invalid\/run\/1/);
  assert.doesNotMatch(body, /title|claude\/some-branch/);
  assert.equal(issueTitle(v), '停转告知：main 已 109 小时没有记录以外的新提交，2 个 PR 在等');
});

test('the issue reads as a notice: an expected allowance pause, nothing to do, closes on its own', () => {
  const v = assessStall({
    now: NOW,
    lastCommitAt: '2026-12-06T02:00:00Z',
    pulls: [pull(1738)],
    idleHours: 24,
  });
  const body = issueBody(v);
  assert.match(body.split('\n')[0], /这是告知，不要求处理/);
  assert.match(body, /额度用完/);
  assert.match(body, /会关掉这个 issue/);
  assert.match(body, /不发评论/);
});

test('the closing note says why the issue closed', () => {
  const moved = assessStall({
    now: NOW,
    lastCommitAt: new Date(NOW - 3_600_000).toISOString(),
    pulls: [pull(1)],
    idleHours: 24,
  });
  assert.match(closeNote(moved), /^main 有了记录以外的新提交/);
  const drained = assessStall({
    now: NOW,
    lastCommitAt: '2026-12-06T02:00:00Z',
    pulls: [],
    idleHours: 24,
  });
  assert.equal(drained.stalled, false);
  assert.match(closeNote(drained), /^已经没有在等的 PR（main 仍停在 2026-12-06T02:00:00\.000Z）/);
});

test('loop.json sets the line the workflow judges by', () => {
  assert.ok(
    Number.isInteger(LOOP.cadence.stallAlarmIdleHours) && LOOP.cadence.stallAlarmIdleHours > 0,
  );
});

const commit = (date, message) => ({ commit: { message, committer: { date } } });

test('a record commit is not work: status records and releases, not other docs or merges', () => {
  for (const message of [
    'docs(status): record v0.72.0 (#1838)',
    'chore(main): release 0.72.0 (#1819)',
    'chore(release): 1.2.3',
    'docs(status)!: x\n\nbody',
  ]) {
    assert.equal(isRecordCommit(message), true, message);
  }
  for (const message of [
    'docs(runbook): the host session fetches the archived sections (#1837)',
    'docs: record the decisions',
    'chore(deps): bump x',
    'fix(web): docs(status) in the middle',
    'fix: x\n\ndocs(status): in the body',
  ]) {
    assert.equal(isRecordCommit(message), false, message);
  }
});

// Replay of 2026-12-19 → 12-21: main's commits as the REST API listed them, and draft #1836. The
// author stopped after 12-19 10:34 and marked it ready on 12-21 20:59 (UTC). The notice (#1839)
// opened on 12-20 and the next day's status record closed it.
const HISTORY = [
  commit('2026-12-21T14:54:17Z', 'docs(status): retire the P3s parked 2026-11-21 (#1842)'),
  commit('2026-12-20T14:50:31Z', 'docs(status): retire the P3s parked 2026-11-20 (#1840)'),
  commit('2026-12-19T10:33:16Z', 'docs(status): record v0.72.0 (#1838)'),
  commit(
    '2026-12-19T10:29:11Z',
    'docs(runbook): the host session fetches the archived §3 sections it cites (#1837)',
  ),
  commit(
    '2026-12-19T09:46:24Z',
    'fix(web): say when a Worker declared budget is above the cap (#1834)',
  ),
];
const DRAFT = pull(1836, { draft: true, updated: '2026-12-19T10:34:10Z' });

test('replay 12-19 → 12-21: the notice stays open through both daily records', () => {
  const at = (now) => {
    const commits = HISTORY.filter((c) => Date.parse(c.commit.committer.date) <= now);
    return assessStall({
      now,
      lastCommitAt: lastWorkCommitAt(commits),
      pulls: [DRAFT],
      idleHours: 24,
    });
  };
  // Every six hours from the run that opened #1839 to the author's return.
  const first = Date.parse('2026-12-20T12:41:00Z');
  const back = Date.parse('2026-12-21T20:59:00Z');
  for (let now = first; now <= back; now += 6 * 3_600_000) {
    const v = at(now);
    assert.equal(v.stalled, true, new Date(now).toISOString());
    assert.equal(v.lastCommitAt, '2026-12-19T10:29:11.000Z');
  }
  // Work landing closes it.
  const landed = [commit('2026-12-21T22:00:00Z', 'fix(web): the users table (#1836)'), ...HISTORY];
  const after = assessStall({
    now: Date.parse('2026-12-22T00:41:00Z'),
    lastCommitAt: lastWorkCommitAt(landed),
    pulls: [],
    idleHours: 24,
  });
  assert.equal(after.stalled, false);
});

test('a page of nothing but records counts from its oldest; an empty one is refused', () => {
  assert.equal(lastWorkCommitAt(HISTORY.slice(0, 3)), '2026-12-19T10:33:16Z');
  assert.throws(() => lastWorkCommitAt([]), TypeError);
  assert.throws(() => lastWorkCommitAt({ message: 'Not Found' }), TypeError);
});

// Without pipefail a step passes when the left side of its pipe fails: a failed pull request
// listing read as nothing waiting and closed the notice, and a judge that threw left the run green.
test('every workflow step that pipes sets pipefail', () => {
  const workflow = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.github/workflows/stall-alarm.yml'),
    'utf8',
  );
  const scripts = workflow.split(/^ {6}- name: /m).slice(1).map((step) => step.split(/^ {8}run: \|$/m)[1] ?? '');
  const piped = scripts.filter((script) => /[^|]\|[^|]/.test(script));
  assert.equal(piped.length, 2);
  for (const script of piped) assert.match(script, /set -euo pipefail/);
});

test('the CLI reads the REST JSON and prints the outputs the workflow uses', () => {
  const commits = path.join(dir, 'commits.json');
  const pulls = path.join(dir, 'pulls.json');
  const body = path.join(dir, 'body.md');
  writeFileSync(
    commits,
    JSON.stringify([
      commit('2026-12-08T00:00:00Z', 'docs(status): a record that is not progress'),
      commit('2026-12-06T02:00:00Z', 'fix: work'),
    ]),
  );
  writeFileSync(pulls, JSON.stringify([pull(1738, { draft: true })]));
  const run = (now) =>
    spawnSync(
      process.execPath,
      [SCRIPT, '--commits', commits, '--pulls', pulls, '--body-file', body, '--now', now],
      {
        encoding: 'utf8',
        env: { PATH: process.env.PATH },
      },
    );
  const stalled = run('2026-12-10T15:00:00Z');
  assert.equal(stalled.status, 0, stalled.stderr);
  assert.match(stalled.stdout, /^stalled=true$/m);
  assert.match(stalled.stdout, /^title=停转告知：main 已 109 小时/m);
  assert.match(stalled.stdout, /^last_commit=2026-12-06T02:00:00\.000Z$/m);
  assert.match(readFileSync(body, 'utf8'), /#1738/);
  const fine = run('2026-12-06T10:00:00Z');
  assert.equal(fine.status, 0, fine.stderr);
  assert.match(fine.stdout, /^stalled=false$/m);
  assert.match(fine.stdout, /^close_note=main 有了记录以外的新提交/m);
});

test('the CLI exits 2 on a missing argument', () => {
  const r = spawnSync(process.execPath, [SCRIPT, '--commits'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage/);
});
