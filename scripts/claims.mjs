#!/usr/bin/env node
// scripts/claims.mjs — who is already working on what (docs/runbooks/dev-loop.md §2.1, lanes).
//
// Two author lanes share one legacy table, one backlog and the stage's queue. Before starting on a
// legacy item (`遗留 657`, `legacy 994`), a console request (`C-021`) or a task of the stage
// (`RS3`, `console-7a`: a queue item of docs/state/stage.json), an author checks that no open PR
// has claimed it; once started, the draft PR is the claim. A PR claims what its title names, plus
// an explicit line in its body — `认领：遗留 657、C-021、RS3` (or `Claims: legacy 657, C-021`). Numbers
// that only appear in the body's prose (a related item, a cross-reference) are not claims. A queue
// item can also be bound to its PR by hand (`pr` in stage.json), when the PR does not name it.
//
// Usage:
//   node scripts/claims.mjs                 every claim held by an open PR, one line per item
//   node scripts/claims.mjs 657 C-021 RS3   those items only; exit 1 when any is already claimed
//
// Reads open PRs with `gh api` (the repository from GITHUB_REPOSITORY or the origin remote).

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { readLoopState } from './guards/loop-ledger.mjs';
import { STAGE_STATE, queueItems, readStage } from './guards/stage-ledger.mjs';
import { repoSlug } from './review-route.mjs';

/** `遗留` / `legacy` / `legacies` followed by one or more numbers joined by 、 , ， / and 和 及 与. */
const LEGACY =
  /(?:遗留|legac(?:y|ies))\s*((?:\d{1,4})(?:\s*(?:[、,，/]|and|和|及|与)\s*\d{1,4})*)/gi;
const CONSOLE_REQUEST = /\bC-(\d{3})\b/g;
/** The body line that states a claim explicitly. */
const CLAIM_LINE = /^\s*(?:认领|claims?)\s*[:：](.*)$/im;

/**
 * Normalises what a person types (`657`, `遗留 657`, `legacy 657`, `c-21`, `C-021`) to an item id.
 * `queue` is the stage's queue items (queueItems): one of their ids is an item id too, in any case.
 */
export function itemId(text, queue = []) {
  const trimmed = String(text).trim();
  const request = /^c-?(\d{1,3})$/i.exec(trimmed);
  if (request) return `C-${request[1].padStart(3, '0')}`;
  const legacy = /^(?:遗留|legacy)?\s*(\d{1,4})$/i.exec(trimmed);
  if (legacy) return `遗留 ${Number(legacy[1])}`;
  return queue.find((item) => item.id.toLowerCase() === trimmed.toLowerCase())?.id ?? null;
}

/** Every item a piece of text names: legacy numbers after 遗留 / legacy, and C-NNN requests. */
export function itemsIn(text) {
  const found = new Set();
  for (const match of String(text ?? '').matchAll(LEGACY)) {
    for (const number of match[1].match(/\d{1,4}/g) ?? []) found.add(`遗留 ${Number(number)}`);
  }
  for (const match of String(text ?? '').matchAll(CONSOLE_REQUEST)) found.add(`C-${match[1]}`);
  return [...found];
}

/** Where `text` names the task token `id` whole: `RS3` is not in `RS30`, nor `GO19b` in `GO19b-1`. */
const tokenIn = (text, id) => new RegExp(`(?<![A-Za-z0-9.-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9.-])`).exec(text);
const namesToken = (text, id) => tokenIn(text, id) !== null;

/** What the `认领：` line of a PR's body says, '' without one. */
export const claimLine = (pr) => CLAIM_LINE.exec(pr.body ?? '')?.[1].trim() ?? '';

/**
 * What one PR claims: its title, and the `认领：` line of its body. With the stage's queue items
 * (`queue`, from queueItems) also the task tokens among them that either names, and the items bound
 * to this PR by their `pr`.
 */
export function claimsOf(pr, queue = []) {
  const title = pr.title ?? '';
  const line = claimLine(pr);
  // Legacy numbers and C-NNN are read by itemsIn, which knows the ways they are written.
  const tokens = queue.filter((item) => itemId(item.id) === null && (namesToken(title, item.id) || namesToken(line, item.id)));
  const bound = queue.filter((item) => item.pr !== undefined && item.pr === pr.number);
  return [...new Set([...itemsIn(title), ...itemsIn(line), ...[...tokens, ...bound].map((item) => item.id)])];
}

/**
 * Whether `pr`, which claims the queue item `item`, says it does only a part of it:
 *   its `认领：` line says so where it names the item: `认领：RS3（未完）、C-021`; or
 *   its title names a slice: the item's id, or its row of the plan, with a number after it that is
 *   not an item of its own (#1904 did RS2-0 of RS2; #1915 does A3-1 of goal-deliverable, row A3).
 * The last slice has such a title too, so its line says `认领：RS3（最后一片）`: with it the item is done.
 */
export function claimsPart(pr, item, queue = []) {
  // What the line says of the item itself: the words up to the next one, with their brackets.
  const named = tokenIn(claimLine(pr), item.id.replace(/^遗留 /, ''));
  const said = named?.input.slice(named.index + named[0].length).match(/^[^、，,；;。/（(]*(?:[（(][^）)]*)?/)[0] ?? '';
  const words = said.split(/[\s、，,；;。：:（(]+/); // whole words: 不是最后一片 is not 最后一片
  if (words.includes('未完') || words.includes('未完成')) return true;
  if (words.includes('最后一片')) return false;
  const names = [item.id, item.plan].filter((name) => name !== undefined);
  const titled = (pr.title ?? '').match(/[A-Za-z0-9.-]+/g) ?? [];
  const isSlice = (word) => names.some((name) => word.startsWith(`${name}-`) && /^\d+[a-z]?$/.test(word.slice(name.length + 1)));
  return titled.some((word) => isSlice(word) && !queue.some((other) => other.id === word));
}

/** item id → the open PRs claiming it, in PR-number order. */
export function claimBoard(prs, queue = []) {
  const board = new Map();
  for (const pr of [...prs].sort((a, b) => a.number - b.number)) {
    for (const item of claimsOf(pr, queue)) {
      if (!board.has(item)) board.set(item, []);
      board.get(item).push(pr);
    }
  }
  return board;
}

/**
 * The lane of a PR (dev-loop §2.1): the repository owner's account is the main lane. While the
 * console lane is paused (docs/state/loop.json `lanes.console`), the main lane has taken over the
 * collaborator's open PRs, so a claim held by one of them is the main lane's.
 */
export const lane = (pr, consolePaused = false) =>
  pr.author_association === 'OWNER' ? '主线车道' : consolePaused ? '控制台车道，暂停中由主线车道接手' : '控制台车道';

/** One printable line for a pull request that holds a claim. */
export function describe(pr, consolePaused) {
  return `#${pr.number}${pr.draft ? '（draft）' : ''} [${lane(pr, consolePaused)}] ${pr.head?.ref ?? ''} — ${pr.title}`;
}

/** Every open pull request of the repository. */
export function openPulls(slug) {
  const all = [];
  for (let page = 1; ; page++) {
    const batch = JSON.parse(
      execFileSync('gh', ['api', `repos/${slug}/pulls?state=open&per_page=100&page=${page}`], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
    all.push(...batch);
    if (batch.length < 100) return all;
  }
}

function main() {
  const asked = process.argv.slice(2);
  const queue = queueItems(readStage());
  const ids = asked.map((text) => ({ text, id: itemId(text, queue) }));
  const bad = ids.filter((entry) => entry.id === null);
  if (bad.length > 0) {
    console.error(
      `not an item id: ${bad.map((entry) => entry.text).join(', ')} (use 657, 遗留 657, C-021 or a queue item of ${STAGE_STATE})`,
    );
    process.exit(2);
  }
  const board = claimBoard(openPulls(repoSlug()), queue);
  const paused = readLoopState().lanes?.console?.state === 'paused';
  const show = (prs) => prs.map((pr) => describe(pr, paused)).join('; ');
  if (ids.length === 0) {
    if (board.size === 0) console.log('no open PR claims anything');
    for (const [item, prs] of [...board].sort(([a], [b]) => a.localeCompare(b, 'zh'))) {
      console.log(`${item}: ${show(prs)}`);
    }
    return;
  }
  let claimed = false;
  for (const { id } of ids) {
    const prs = board.get(id) ?? [];
    if (prs.length === 0) console.log(`${id}: free`);
    else {
      claimed = true;
      console.log(`${id}: claimed by ${show(prs)}`);
    }
  }
  process.exit(claimed ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
