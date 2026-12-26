#!/usr/bin/env node
// scripts/task-brief.mjs — what one task of the stage's queue asks its author to read
// (docs/runbooks/dev-loop.md §2.2). On 2026-12-23 the entry reading of a new author thread was
// measured at about 110k tokens: docs/STATUS.md, the plan and the design draft had to be read
// whole, because which parts of them concern the task was not written anywhere a script could look
// it up. docs/state/stage.json holds it as data, and this prints the rows of one task: the item and
// its place in the lane, what it waits for, the exit it is counted for, its design with the rows that
// split it, the inputs that name it (`source` is the section to read), the gaps in docs/state/journeys.json it closes, and its row in the legacy table or its
// entry in docs/console/backend-requests.md.
//
// Usage:
//   node scripts/task-brief.mjs <task id>            RS3, console-7a, 遗留 1187 (or 1187), C-038
//   node scripts/task-brief.mjs <task id> --github   also which open PRs claim it, and what it waits
//                                                    for that merged and is not in stage.json yet
//
// Without --github it makes no request, reads only the checkout and says that merges were not
// looked up. A legacy row or a console request that is in no lane's queue prints that row and what
// work outside the queue has to read; any other id in no queue exits 1, naming the closest ids.
import { pathToFileURL } from 'node:url';
import { claimBoard, describe, itemId, openPulls } from './claims.mjs';
import { STATUS, STATUS_HISTORY, compareVersions, parseLegacyTable, readRepoFile, releaseTags, splitRow } from './guards/loop-ledger.mjs';
import { STAGE_STATE, queueItems, readStage } from './guards/stage-ledger.mjs';
import { ghJson, stageProgress } from './loop-health.mjs';
import { repoSlug } from './review-route.mjs';

const JOURNEYS_STATE = 'docs/state/journeys.json';
const BACKEND_REQUESTS = 'docs/console/backend-requests.md';
/** The four layers a journey is verified at, as docs/state/journeys.json keys them. */
const LAYER_NAMES = { pr: '每个 PR', staging: 'staging 演练', real: '真实模型', host: '主机' };
/** Lines of a backend request that are printed; the longest ones are designs of their own. */
const REQUEST_LINES = 24;

/** The gaps of the journeys table that `id` is to close, with the journey and the layer. */
function gapsOf(journeys, id) {
  return journeys.journeys.flatMap((journey) =>
    Object.entries(journey.layers).flatMap(([layer, cell]) =>
      (cell.gaps ?? []).filter((gap) => gap.task === id).map((gap) => ({ ...gap, journey: journey.name, layer })),
    ),
  );
}

/**
 * What docs/console/backend-requests.md says about `C-NNN`: its table rows, and the section whose
 * heading is about it alone (`## 7.17 C-021 …`, not `## 7.19 … （C-023 到 C-030）`). Each is
 * `{ line, text }`, blank lines left out.
 */
export function requestEntry(md, id) {
  const lines = md.split('\n').map((text, i) => ({ line: i + 1, text }));
  const rows = lines.filter(({ text }) => text.startsWith('|') && new RegExp(`\\b${id}\\b`).test(splitRow(text)[0]));
  const start = lines.findIndex(({ text }) => new RegExp(`^## [\\d.]+ ${id}\\b`).test(text));
  if (start < 0) return rows;
  const length = lines.slice(start + 1).findIndex(({ text }) => text.startsWith('## '));
  const section = lines.slice(start, length < 0 ? undefined : start + 1 + length);
  return [...rows, ...section.filter(({ text }) => text.trim() !== '')];
}

/**
 * The lines of a design that are about `id`: table rows whose first cell starts with it or a part of
 * it (RS3-1 of RS3). The console's designs write 14a for console-14a, or give the whole batch a
 * heading (第 8 批 …).
 */
export function designRows(md, id) {
  const names = [id, id.replace(/^console-(?=\d+[a-z])/, '')]; // a bare 8 is any table's row number
  const own = (cell) => names.some((name) => cell.startsWith(name) && /^(?:-\d+[a-z]?)?(?![\w-])/.test(cell.slice(name.length)));
  const batch = /^console-(\d+)/.exec(id)?.[1];
  const about = (text) =>
    text.startsWith('|') ? own(splitRow(text)[0].replace(/[`*]/g, '').trim()) : batch !== undefined && /^#+ .*第 (\d+) 批/.exec(text)?.[1] === batch;
  return md
    .split('\n')
    .map((text, i) => ({ line: i + 1, text }))
    .filter(({ text }) => about(text));
}

/** The number of one-character edits between two strings. */
function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

/** The ids closest to `text`, nearest first; equally near ones in queue order. */
export function closestIds(text, ids, count = 5) {
  const asked = text.toLowerCase();
  return ids
    .map((id) => ({ id, far: distance(asked, id.toLowerCase()) }))
    .sort((a, b) => a.far - b.far)
    .slice(0, count)
    .map(({ id }) => id);
}

/**
 * What was written down for the id itself: its row of the legacy table, or its entry in
 * docs/console/backend-requests.md. `found` is false when there is none, and `lines` then says where
 * else to look; a task name of the stage has neither.
 */
function recordOf(id, legacy, backendRequests) {
  const legacyId = /^遗留 (\d+)$/.exec(id)?.[1];
  if (legacyId !== undefined) {
    const row = legacy.find((r) => r.id === Number(legacyId));
    if (row === undefined) return { found: false, lines: ['', `遗留表里没有这一行（${STATUS} §4）：还没登记，或已关闭移到 ${STATUS_HISTORY}`] };
    return { found: true, lines: ['', `遗留表里的这一行（${STATUS}:${row.line}）`, `| ${row.cells.join(' | ')} |`] };
  }
  if (!/^C-\d{3}$/.test(id)) return { found: false, lines: [] };
  const entry = requestEntry(backendRequests, id);
  if (entry.length === 0) return { found: false, lines: ['', `${BACKEND_REQUESTS} 里没有这一条，看 docs/console/backlog.md`] };
  const lines = ['', `控制台提的需求（${BACKEND_REQUESTS}:${entry[0].line}）`, ...entry.slice(0, REQUEST_LINES).map(({ text }) => text)];
  if (entry.length > REQUEST_LINES) lines.push(`（没印完，接着读第 ${entry[REQUEST_LINES].line} 行起）`);
  return { found: true, lines };
}

/**
 * The lines to print for a legacy row or a console request that is in no lane's queue: the row and
 * what CLAUDE.md asks of work outside the queue. Undefined when nothing is written down for the id.
 */
export function outsideQueue({ id, legacy, backendRequests }) {
  const { found, lines } = recordOf(id, legacy, backendRequests);
  if (!found) return undefined;
  return [
    `${id} 不在 ${STAGE_STATE} 的任何队列里，是队列以外的工作`,
    ...lines,
    '',
    `要开 PR 的，先跑 node scripts/claims.mjs ${id.replace(/^遗留 /, '')}，再读：`,
    `- ${STATUS} §3「当前波次」，和这一行点到的 docs/development-tasks.md 小节`,
    '- docs/runbooks/dev-loop.md §2.1（认领、并发、谁的裁定算数）、§2.2（队列）、§3（交接与评审）',
    '- CLAUDE.md 全文（底线、红线、合并与权限的边界）',
  ];
}

/**
 * The lines to print for the queue item `id`, or undefined when it is in no lane's queue.
 *   stage            docs/state/stage.json
 *   journeys         docs/state/journeys.json, undefined when the checkout has none
 *   legacy           the rows of the legacy table (parseLegacyTable)
 *   backendRequests  the text of docs/console/backend-requests.md
 *   designText       the text of the item's design, undefined when it names none
 *   tags             the release tags of the checkout, undefined when there are none to read
 *   github           what was read from GitHub, undefined when it was not asked: `open` and `merged`
 *                    pull requests, and `claims`, a printable line for each that claims the item
 */
export function brief({ id, stage, journeys, legacy, backendRequests, designText, tags, github }) {
  const items = stageProgress(stage, github?.open, github?.merged);
  const item = items.find((i) => i.id === id);
  if (item === undefined) return undefined;
  const refs = (numbers) => numbers.map((n) => `#${n}`).join('、');

  const standing = item.merged
    ? `已合入（${refs(item.mergedBy)}）`
    : `还没合入，是这条车道没合入的项里的第 ${item.position} 项${item.pr === undefined ? '' : `，由 #${item.pr} 做`}`;
  const out = [
    `${id}：${item.what}`,
    `车道 ${item.lane}（${stage.lanes[item.lane].name}）；${standing}；${item.host ? '下一次上主机要带' : '不随下一次上主机'}`,
  ];
  if (!item.merged && item.partBy.length > 0) out.push(`已经合入了它的一部分，先看做到哪：${refs(item.partBy)}`);
  if (item.plan !== undefined && stage.stage.plan !== undefined) out.push(`为什么这样排：${stage.stage.plan} 里的 ${item.plan} 那一行`);
  if (item.brief !== undefined) out.push(`一页交接，先读它：${item.brief}`);
  if (item.awaitsReal !== undefined) out.push(`还等真实模型跑一次（从 ${item.awaitsReal.since} 起）：${item.awaitsReal.round}`);

  out.push('', '要等的');
  for (const need of item.needs ?? []) {
    const other = items.find((i) => i.id === need);
    out.push(`- ${need}（车道 ${other.lane}）：${other.merged ? `已合入（${refs(other.mergedBy)}）` : '没合入'}`);
  }
  if (item.needsTag !== undefined) {
    // A later release has what an earlier one had.
    const released = tags?.some((tag) => compareVersions(tag, item.needsTag) >= 0) ? '已经发了' : '没发';
    out.push(`- ${item.needsTag} 发版：${tags?.length > 0 ? released : '检出里没有发布 tag，看不出发没发（git fetch origin --tags）'}`);
  }
  if (!item.needs?.length && item.needsTag === undefined) out.push('- 不等别的');
  if (github === undefined) out.push(`没查 GitHub：合入与否只看 ${STAGE_STATE} 记下的 mergedIn，合入了还没记的看不出来（加 --github）`);

  for (const exit of (stage.exits ?? []).filter((e) => e.tasks?.includes(id))) {
    out.push('', `它算在出口 ${exit.id} 里：${exit.what}`, `- 怎么核对：${exit.verify}`);
  }

  out.push('', '它的方案');
  if (item.design === undefined) out.push('- 没有记。先有方案才能做的，问协调线程在哪，不直接开写');
  else {
    out.push(`- 读 ${item.design}（${[...designText].length} 字）；里面讲它的表格行与标题：`);
    const rows = designRows(designText, id);
    out.push(...(rows.length > 0 ? rows.map(({ line, text }) => `  第 ${line} 行 ${text}`) : ['  没有，按目录挑']));
  }

  const inputs = (stage.inputs ?? []).filter((input) => input.tasks?.includes(id));
  out.push('', '点名它的输入，只读这几节');
  for (const input of inputs) {
    out.push(`- ${input.what}`, `  读 ${input.source}（输入 ${input.id}）`);
    if (input.declined !== undefined) out.push(`  其中不做的：${input.declined}`);
  }
  if (inputs.length === 0) out.push('- 没有');

  out.push('', `它要补的验证缺口（${JOURNEYS_STATE}）`);
  if (journeys === undefined) out.push('- 旅程表还没有');
  else {
    const gaps = gapsOf(journeys, id);
    for (const gap of gaps) out.push(`- ${gap.journey} · ${LAYER_NAMES[gap.layer] ?? gap.layer}${gap.gate ? '（上主机前必须补）' : ''}：${gap.what}`);
    if (gaps.length === 0) out.push('- 没有');
  }

  out.push(...recordOf(id, legacy, backendRequests).lines);

  if (github !== undefined) {
    out.push('', '现在谁认领着');
    out.push(...(github.claims.length > 0 ? github.claims.map((line) => `- ${line}`) : ['- 没有开放的 PR 认领它']));
  }

  out.push(
    '',
    `还要读：${STATUS} §3「当前波次」`,
    '还要读：docs/runbooks/dev-loop.md §2.1（认领、并发、谁的裁定算数）、§2.2（队列）、§3（交接与评审）',
    '还要读：CLAUDE.md 全文（底线、红线、合并与权限的边界）',
  );
  return out;
}

/** The parsed journeys table, or undefined when the checkout has none. */
function readJourneys() {
  try {
    return JSON.parse(readRepoFile(JOURNEYS_STATE));
  } catch (err) {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  }
}

/** The pull requests brief() looks at: every open one, and the 100 closed ones updated last. */
function readGitHub(id, stage) {
  const slug = repoSlug();
  const open = openPulls(slug);
  const closed = ghJson(`repos/${slug}/pulls?state=closed&sort=updated&direction=desc&per_page=100`);
  const claims = claimBoard(open, queueItems(stage)).get(id) ?? [];
  return { open, merged: closed.filter((p) => p.merged_at), claims: claims.map((pr) => describe(pr)) };
}

function main() {
  const args = process.argv.slice(2);
  const asked = args.filter((arg) => arg !== '--github').join(' ').trim(); // 遗留 1187 may come as two arguments
  if (asked === '' || asked.startsWith('--')) {
    console.error('usage: task-brief.mjs <task id> [--github]');
    process.exit(2);
  }
  const stage = readStage();
  if (stage === undefined) {
    console.error(`task-brief: ${STAGE_STATE} is missing, so there is no queue to look in`);
    process.exit(2);
  }
  const queue = queueItems(stage);
  const id = itemId(asked, queue) ?? asked;
  const records = { legacy: parseLegacyTable(readRepoFile(STATUS)), backendRequests: readRepoFile(BACKEND_REQUESTS) };
  if (!queue.some((item) => item.id === id)) {
    const lines = outsideQueue({ id, ...records });
    if (lines !== undefined) {
      console.log(lines.join('\n'));
      return;
    }
    console.error(`${id} 不在 ${STAGE_STATE} 的任何队列里。最接近的：${closestIds(id, queue.map((item) => item.id)).join('、')}`);
    process.exit(1);
  }
  const { design } = queue.find((item) => item.id === id);
  const lines = brief({
    id,
    stage,
    journeys: readJourneys(),
    ...records,
    designText: design && readRepoFile(design),
    tags: releaseTags(),
    github: args.includes('--github') ? readGitHub(id, stage) : undefined,
  });
  console.log(lines.join('\n'));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
