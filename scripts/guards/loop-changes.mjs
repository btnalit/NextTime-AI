#!/usr/bin/env node
// scripts/guards/loop-changes.mjs — a change to the development loop says beforehand which reading
// it is to move, what may not get worse and when that is looked at (docs/runbooks/dev-loop.md §9).
// Until 2026-12-31 the rule was one sentence, and nothing knew which changes were still waiting for
// their look back. docs/state/loop-changes.json has one row for each, and scripts/loop-health.mjs
// draws the conclusion from the readings alone when the day has come:
//
//   changes      `{ id, what, pr, tier, approvedBy, expects, guardrails, baselineWindow,
//                evaluateAfter, revert, state }`. `expects` names the readings it is to move
//                (`{ reading, field, baseline, direction }`) and `guardrails` the worst value that
//                still counts as not worse (`{ reading, field, limit }`), written before anything
//                is known: the numbers jump from week to week, so "worse than last week" would
//                condemn every other change. Readings are those of READINGS, which are findings of
//                the patrol. `pr` is null for a change that no pull request made. `tier`: T0 only
//                looks, T1 costs less and touches no gate, T2 changes who is asked or what is
//                checked again, T3 lowers a threshold, which the maintainer has to have allowed
//                (`approvedBy`, a role and a day).
//   dates        the day of the look back is WINDOW_DAYS or more after the baseline window, the
//                longest window a reading has, so that no reading still holds days from before.
//   state        active -> kept | reverted | inconclusive, inconclusive -> kept | reverted, and a kept
//                change may be reverted later. Only a revert may come before the day of the look back.
//                `inconclusive` is the one extension a row gets: too few samples, and a later day, at
//                most EXTENSION_DAYS on. A row that is not active says so in `review`: the day, and
//                what the patrol said.
//   one reading  at most MAX_OPEN rows that are not concluded expect the same reading to move: with more,
//                nobody can tell whose doing it is.
//   withoutRow   pull requests that touched the files the patrol asks about (PROCESS_FILES) and have
//                no row, each with why: only wording, only a new observation, nothing a reading shows.
//   frozen rows  against a base (`--base <ref>`) no row goes away and nothing in it changes but
//                `state`, `review` and, with the extension, `evaluateAfter.date`; a new row is active;
//                `since` does not move on and nothing leaves `withoutRow` but for a row.
//                A reviewed correction carries the `ratchet-raise` label (`--allow-raise`), as
//                scripts/guards/stage-ledger.mjs.
//
// No dependencies (the `guards` job does not install any). A missing file or one without rows fails.
//
// Run: node scripts/guards/loop-changes.mjs [--base <git ref> [--allow-raise]]
// (also part of `pnpm ci:guards`).
import { pathToFileURL } from 'node:url';
import { git, isDay, readRepoFile } from './loop-ledger.mjs';

export const LOOP_CHANGES = 'docs/state/loop-changes.json';
/**
 * The readings a row can name: the key of a finding of scripts/loop-health.mjs, and the numbers it
 * carries in `values`, each with which way is better. loop-health.test.mjs holds the two together.
 */
export const READINGS = {
  'review-rounds': { 'again-per-pull': { what: '每个 PR 重看的 head 数', better: 'down' } },
  'goal-speed': { minutes: { what: '代码 PR 从开到合入的中位分钟', better: 'down' } },
  'goal-quality': { escapes: { what: '合入之后才发现的 P1、P2', better: 'down' } },
  'merged-without-review-gate': { pulls: { what: '合入时席位裁定没过门的 PR', better: 'down' } },
  'ci-minutes': { 'per-pull': { what: '代码 PR 合入的 head 上可选跑的作业平均分钟', better: 'down' } },
  'usage-item': { tokens: { what: '每个合入队列项的 token', better: 'down' } },
  'usage-verdict': { tokens: { what: '每条裁定的 token', better: 'down' } },
  'usage-context': { 'over-line': { what: '超过轮换线的常驻会话', better: 'down' } },
  'loop-changes': {
    concluded: { what: '有了结论的流程改动', better: 'up' },
    missing: { what: '近 7 天合入、过了一天还缺账本行的流程改动', better: 'down' },
  },
};
/** What the patrol asks a row for when it changed (loop-health leaves out the changes that say nothing, processFiles). */
export const PROCESS_FILES = [
  'docs/state/review-map.json',
  'docs/state/loop.json',
  'scripts/pr-gate.mjs',
  'scripts/review-route.mjs',
  '.github/workflows',
  'docs/runbooks/dev-loop.md',
];
/** The longest window of a reading: `goals.qualityDays` of docs/state/loop.json. */
export const WINDOW_DAYS = 14;
const MAX_OPEN = 2;
const EXTENSION_DAYS = 2 * WINDOW_DAYS;
const TIERS = ['T0', 'T1', 'T2', 'T3'];
/** Where a row may go from each state, itself left out. */
const NEXT = { active: ['kept', 'reverted', 'inconclusive'], inconclusive: ['kept', 'reverted'], kept: ['reverted'], reverted: [] };
const KEYS = ['id', 'what', 'pr', 'tier', 'approvedBy', 'expects', 'guardrails', 'baselineWindow', 'evaluateAfter', 'revert', 'state', 'review'];

const DAY = 86_400_000;
const filled = (v) => typeof v === 'string' && v.trim() !== '';
const list = (v) => (Array.isArray(v) ? v : []);
const isPullNumber = (n) => Number.isInteger(n) && n > 0;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Whether a row still waits for its conclusion. */
export const isOpenChange = (row) => row.state === 'active' || row.state === 'inconclusive';

/** Problems of the parsed ledger as printable lines; `[]` means it is clean. */
export function lintChanges(ledger) {
  const problems = [];
  const need = (ok, message) => ok || problems.push(`${LOOP_CHANGES}: ${message}`);
  need(ledger?.schema === 1, '"schema" must be 1');
  need(isDay(ledger?.since), '"since" must be a YYYY-MM-DD date: the patrol asks for rows of what was merged from that day on');
  const rows = list(ledger?.changes);
  need(rows.length > 0, '"changes" must have at least one row (an empty sample is not a pass)');

  const ids = new Set();
  const pulls = new Set();
  const ownPull = (where, pr) => {
    need(!pulls.has(pr), `${where}: #${pr} is in the file twice`);
    pulls.add(pr);
  };
  for (const row of rows) {
    const where = `row ${row?.id}`;
    need(/^LC-\d{3}$/.test(row?.id ?? ''), `${where}: an id looks like LC-001`);
    need(!ids.has(row?.id), `${where}: the id is used twice`);
    ids.add(row?.id);
    for (const key of Object.keys(row ?? {})) need(KEYS.includes(key), `${where}: nothing reads "${key}"`);
    for (const key of ['what', 'revert']) need(filled(row?.[key]), `${where}: "${key}" must not be empty`);
    need(row?.pr === null || isPullNumber(row?.pr), `${where}: "pr" must be a pull request number, or null for a change that no pull request made`);
    if (isPullNumber(row?.pr)) ownPull(where, row.pr);
    need(TIERS.includes(row?.tier), `${where}: "tier" must be one of ${TIERS.join(' / ')}`);
    need(row?.tier !== 'T3' || /^维护者 /.test(row.approvedBy ?? ''), `${where}: a T3 row lowers a threshold, which only the maintainer allows: "approvedBy" is 「维护者 <day>」`);
    need(row?.approvedBy === undefined || /\d{4}-\d{2}-\d{2}/.test(row.approvedBy), `${where}: "approvedBy" is a role and a day, such as 「维护者 2026-12-31」`);

    const reading = (kind, entry, number) => {
      const field = READINGS[entry?.reading]?.[entry?.field];
      need(field !== undefined, `${where}: ${kind} names ${entry?.reading} / ${entry?.field}, which the patrol does not read (READINGS)`);
      need(Number.isFinite(entry?.[number]), `${where}: ${kind} ${entry?.reading} needs a number in "${number}"`);
    };
    need(list(row?.expects).length > 0, `${where}: "expects" must name at least one reading it is to move`);
    for (const e of list(row?.expects)) {
      reading('"expects"', e, 'baseline');
      need(['up', 'down'].includes(e?.direction), `${where}: "expects" ${e?.reading}: "direction" must be up or down`);
    }
    need(list(row?.guardrails).length > 0, `${where}: "guardrails" must name at least one reading that may not get worse`);
    for (const g of list(row?.guardrails)) reading('"guardrails"', g, 'limit');

    const [from, to] = list(row?.baselineWindow);
    const windowOk = list(row?.baselineWindow).length === 2 && isDay(from) && isDay(to) && from <= to;
    need(windowOk, `${where}: "baselineWindow" must be two YYYY-MM-DD dates, the earlier first`);
    const due = row?.evaluateAfter?.date;
    need(isDay(due), `${where}: "evaluateAfter.date" must be a YYYY-MM-DD date`);
    need(Number.isInteger(row?.evaluateAfter?.minSamples) && row.evaluateAfter.minSamples > 0, `${where}: "evaluateAfter.minSamples" must be a whole number above 0`);
    if (windowOk && isDay(due)) {
      need(Date.parse(due) - Date.parse(to) >= WINDOW_DAYS * DAY, `${where}: ${due} is less than ${WINDOW_DAYS} days after the baseline window, so the readings would still hold days from before the change`);
    }
    need(Object.hasOwn(NEXT, row?.state ?? ''), `${where}: "state" must be one of ${Object.keys(NEXT).join(' / ')}`);
    if (row?.state === 'active') need(row.review === undefined, `${where}: "review" is written when the row leaves active`);
    else need(isDay(row?.review?.on) && filled(row.review.said), `${where}: a row that is ${row?.state} has "review": the day ("on") and what the patrol said ("said")`);
  }
  for (const reading of Object.keys(READINGS)) {
    const on = rows.filter((r) => r && isOpenChange(r) && list(r.expects).some((e) => e?.reading === reading)).map((r) => r.id);
    need(on.length <= MAX_OPEN, `${on.join(', ')} all expect ${reading} to move: at most ${MAX_OPEN} may wait for it at a time, or nobody can tell whose doing it is`);
  }
  need(ledger?.withoutRow === undefined || Array.isArray(ledger.withoutRow), '"withoutRow" must be a list when given');
  for (const entry of list(ledger?.withoutRow)) {
    need(isPullNumber(entry?.pr) && filled(entry.why), `withoutRow #${entry?.pr}: needs a pull request number ("pr") and "why" it has no row`);
    ownPull('withoutRow', entry?.pr);
  }
  return problems;
}

/** What the head did to the base's rows that a conclusion does not explain, as printable lines. */
export function rowChanges(base, head) {
  const after = new Map(list(head?.changes).map((r) => [r.id, r]));
  const before = new Map(list(base?.changes).map((r) => [r.id, r]));
  const problems = [];
  for (const [id, was] of before) {
    const now = after.get(id);
    if (now === undefined) {
      problems.push(`row ${id} is gone: a change stays in the ledger with its conclusion`);
      continue;
    }
    const moved = now.state !== was.state;
    if (moved && !NEXT[was.state].includes(now.state)) problems.push(`row ${id} goes from ${was.state} to ${now.state}`);
    const extended = was.state === 'active' && now.state === 'inconclusive';
    if (extended && !(now.evaluateAfter.date > was.evaluateAfter.date)) problems.push(`row ${id} becomes inconclusive without a later "evaluateAfter.date"`);
    if (extended && Date.parse(now.evaluateAfter.date) - Date.parse(was.evaluateAfter.date) > EXTENSION_DAYS * DAY) problems.push(`row ${id} is put off by more than ${EXTENSION_DAYS} days`);
    if (moved && now.state !== 'reverted' && now.review?.on < was.evaluateAfter.date) problems.push(`row ${id} is ${now.state} on ${now.review.on}, before its look back on ${was.evaluateAfter.date}`);
    for (const key of KEYS) {
      if (key === 'state' || (key === 'review' && moved) || same(was[key], now[key])) continue;
      if (key === 'evaluateAfter' && extended && now.evaluateAfter.minSamples === was.evaluateAfter.minSamples) continue;
      problems.push(
        key === 'evaluateAfter' && was.state === 'inconclusive'
          ? `row ${id} was put off once already: this time it is kept or reverted`
          : `the "${key}" of row ${id} changes: what a change is measured by is written before the result is known`,
      );
    }
  }
  for (const [id, row] of after) if (!before.has(id) && row.state !== 'active') problems.push(`row ${id} is new and already ${row.state}`);
  if (base?.since < head?.since) problems.push(`"since" moves from ${base.since} to ${head.since}: what was merged in between would not be asked for`);
  const named = new Set([...list(head?.changes), ...list(head?.withoutRow)].map((r) => r.pr));
  for (const { pr } of list(base?.withoutRow)) if (!named.has(pr)) problems.push(`withoutRow #${pr} is gone`);
  return problems;
}

/**
 * What the readings say about a row: `{ state, said }`. `values(reading)` gives the numbers of the
 * patrol's finding, undefined when it could not be read; then `state` is undefined too: a reading that
 * failed today is no conclusion, and does not use up the row's extension. One that was read and
 * found nothing to count (`samples` 0) is a row with too few samples, for a guardrail as well: with
 * nothing to count, nothing got worse.
 */
export function conclude(row, values) {
  const named = [...row.expects, ...row.guardrails];
  const isUnread = (v, field) => v === undefined || (v[field] === undefined && v.samples > 0);
  const unread = [...new Set(named.filter((n) => isUnread(values(n.reading), n.field)).map((n) => n.reading))];
  if (unread.length > 0) return { state: undefined, said: `读不到 ${unread.join('、')}` };
  const of = (n) => ({ ...n, ...READINGS[n.reading][n.field], now: values(n.reading)[n.field] });
  const expects = row.expects.map(of).map((e) => ({ ...e, held: e.direction === 'down' ? e.now < e.baseline : e.now > e.baseline }));
  const guardrails = row.guardrails.map(of).map((g) => ({ ...g, held: g.better === 'down' ? g.now <= g.limit : g.now >= g.limit }));
  const samples = Math.min(...row.expects.map((e) => values(e.reading).samples));
  const verdict = (r, yes, no) => (r.now === undefined ? '没有样本' : r.held ? yes : no);
  const said = [
    ...expects.map((e) => `${e.what} ${e.baseline} → ${e.now ?? '—'}（预期${e.direction === 'down' ? '降' : '升'}，${verdict(e, '达到', '落空')}）`),
    ...guardrails.map((g) => `护栏 ${g.what} ${g.now ?? '—'}（线 ${g.limit}，${verdict(g, '没过线', '变差')}）`),
    `样本 ${samples}（至少 ${row.evaluateAfter.minSamples}）`,
  ].join('；');
  if (samples < row.evaluateAfter.minSamples || [...expects, ...guardrails].some((r) => r.now === undefined)) return { state: 'inconclusive', said };
  return { state: [...expects, ...guardrails].every((r) => r.held) ? 'kept' : 'reverted', said };
}

/** The parsed ledger, or undefined when the checkout has none. Throws when it is not JSON. */
export function readChanges() {
  let text;
  try {
    text = readRepoFile(LOOP_CHANGES);
  } catch (err) {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  }
  return JSON.parse(text);
}

function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf('--base');
  const base = at >= 0 ? args[at + 1] : undefined;
  if (at >= 0 && !base) {
    console.error('usage: loop-changes.mjs [--base <git ref> [--allow-raise]]');
    process.exit(2);
  }
  let ledger;
  const problems = [];
  try {
    ledger = readChanges();
    if (ledger === undefined) problems.push(`${LOOP_CHANGES}: the file is missing (a missing sample is not a pass)`);
    else problems.push(...lintChanges(ledger));
  } catch (err) {
    problems.push(`${LOOP_CHANGES}: ${err.message}`);
  }
  if (problems.length === 0 && base) {
    // A ref that does not resolve is not a base without the file.
    if (git(['rev-parse', '--verify', '--quiet', `${base}^{commit}`]) === undefined) {
      problems.push(`cannot read the base ${base}, so the rows are not compared with it`);
    } else {
      const baseText = git(['show', `${base}:${LOOP_CHANGES}`]); // undefined: the PR that adds the file
      for (const change of baseText === undefined ? [] : rowChanges(JSON.parse(baseText), ledger)) {
        if (args.includes('--allow-raise')) console.log(`loop-changes: ${change} (allowed: ratchet-raise label)`);
        else problems.push(`${LOOP_CHANGES}: ${change} (a reviewed correction carries the ratchet-raise label)`);
      }
    }
  }
  if (problems.length > 0) {
    for (const p of problems) console.error(`loop-changes: ${p}`);
    process.exit(1);
  }
  console.log(`loop-changes: OK${base ? ` against ${base}` : ''} — ${ledger.changes.length} changes, ${ledger.changes.filter(isOpenChange).length} not concluded`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
