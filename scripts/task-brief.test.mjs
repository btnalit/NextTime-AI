// Unit tests for scripts/task-brief.mjs. brief() is held on fixtures; the last two tests run the
// command on this checkout, with a `gh` that fails when it is called.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseLegacyTable } from './guards/loop-ledger.mjs';
import { lintStage, queueItems, readStage } from './guards/stage-ledger.mjs';
import { brief, closestIds, designRows, requestEntry, outsideQueue } from './task-brief.mjs';

const STAGE = {
  schema: 1,
  stage: { id: 'convergence', name: '收敛', since: '2026-12-21', source: 'docs/roadmap.md §6', plan: 'docs/plan.md' },
  exits: [
    { id: '1', what: 'P2 清零', owner: '协调线程', measure: 'open-p2', verify: '没有开放的 P2', state: 'open' },
    { id: '3', what: 'RS2、RS3 已生效', owner: 'A', tasks: ['RS2', 'RS3'], verify: '各出现过一次', state: 'open' },
  ],
  inputs: [
    { id: 'design-4.9-3', what: '主题令牌', source: 'docs/gap.md 9.3', tasks: ['console-7a', 'console-8a'] },
    { id: 'design-4.9-5', what: '截图里的问题', source: 'docs/gap.md 9.5', tasks: ['console-8a'], declined: '任务详情页不做' },
    { id: 'design-4.p1', what: '索引页', source: 'docs/gap.md 9.4', declined: '没有界面' },
  ],
  lanes: {
    A: {
      name: '目标内核',
      queue: [
        { id: 'GO19-0', what: '读得懂后面版本的步骤', mergedIn: 1893 },
        { id: 'RS3', plan: 'A4', what: '事后反证', design: 'docs/refute.md', needs: ['GO19-0', 'console-7a'], needsTag: 'v0.75.0', host: true },
        { id: 'RS2', what: '开工前基线', needs: [] },
      ],
    },
    B: {
      name: '控制台',
      queue: [
        { id: 'console-7a', what: '配色令牌', pr: 1902 },
        { id: 'console-8a', what: '控件、表格、筛选栏', needs: ['console-7a'], brief: 'docs/console/batch-8.md' },
        { id: 'C-038', what: '目标的引用' },
        { id: 'C-025', what: '历史版本' },
      ],
    },
    C: { name: '平台', queue: [{ id: '遗留 1187', what: '日志带时间' }, { id: '遗留 1188', what: '失败去了哪里' }] },
  },
};
const JOURNEYS = {
  schema: 1,
  journeys: [
    {
      id: 'goal',
      name: '目标',
      layers: {
        pr: { covered: [{ file: 'goal.spec.ts' }] },
        staging: { gaps: [{ what: '被反证的不再是正面先例', task: 'RS3', gate: true }, { what: '别人补的', task: 'RS2' }] },
        real: { na: '不适用' },
        host: { manual: '维护者看', gaps: [{ what: '主机上看一次', task: 'RS3' }, { what: '不补', accepted: '理由' }] },
      },
    },
  ],
};
const LEGACY = parseLegacyTable(
  ['## 4. 遗留清单', '', '| # | 项 | 级别 | 归属 | 状态 |', '|---|---|---|---|---|', '| 1187 | 日志没有时间 \\| 不能按时间段取 | P3 | 门 | 开放（阶段内处理） |', '## 5. 更新规则'].join('\n'),
);
const REQUESTS = [
  '## 7.0 总表',
  '| 编号 | 需求 |',
  '| --- | --- |',
  '| [C-025](#c-025) | 版本历史 |',
  '| [C-033](#c-033) | 与 C-025 不是一件事 |',
  '## 7.19 其余各项（C-023 到 C-030）',
  '| C-025 | 两版之间的差异 |',
  '## 7.23 C-038 任务带出所属目标的引用',
  '',
  '**场景**。回到目标。',
  '',
  '## 7.24 C-039 另一条',
  '别的',
].join('\n');

const DESIGN = ['# 事后反证', '| 任务 | 内容 |', '|---|---|', '| RS3-1 内核 | 迁移 |', '| `RS3-2` | 读取点 |', '| RS30 | 不是它 |', '| 别的 | 提到 RS3 |', '| 见方案 RS3 | 不在开头 |', 'RS3 不在表里'].join('\n');

/** The lines of one item, with the fixtures and what `more` replaces. */
const of = (id, more = {}) => brief({ id, stage: STAGE, journeys: JOURNEYS, legacy: LEGACY, backendRequests: REQUESTS, designText: DESIGN, tags: ['v0.74.0'], ...more });
/** The lines under the heading that starts with `heading`, up to the next blank line. */
function under(lines, heading) {
  const start = lines.findIndex((l) => l.startsWith(heading));
  assert.ok(start >= 0, `no heading ${heading} in\n${lines.join('\n')}`);
  const end = lines.indexOf('', start);
  return lines.slice(start + 1, end < 0 ? undefined : end);
}
const has = (lines, pattern) => assert.match(lines.join('\n'), pattern);
const hasNot = (lines, pattern) => assert.doesNotMatch(lines.join('\n'), pattern);

test('the fixture is a stage the guard accepts', () => assert.deepEqual(lintStage(STAGE), []));

test('the item: its text, lane, place among what is not merged, host upgrade, pull request and handover', () => {
  const rs3 = of('RS3');
  assert.equal(rs3[0], 'RS3：事后反证');
  assert.match(rs3[1], /^车道 A（目标内核）；还没合入，.*第 1 项；下一次上主机要带$/); // GO19-0 is merged, so not counted
  has(rs3, /docs\/plan\.md 里的 A4 那一行/);
  assert.match(of('RS2')[1], /第 2 项；不随下一次上主机/);
  assert.match(of('console-7a')[1], /由 #1902 做/);
  assert.match(of('GO19-0')[1], /已合入（#1893）/);
  has(of('console-8a'), /一页交接，先读它：docs\/console\/batch-8\.md/);
  hasNot(rs3, /一页交接/);
  // A merged item can still wait for a real model to try it.
  const stage = structuredClone(STAGE);
  stage.lanes.A.queue[0].awaitsReal = { since: '2026-12-24', round: '发版前的回归' };
  has(of('GO19-0', { stage }), /^还等真实模型跑一次（从 2026-12-24 起）：发版前的回归$/m);
  hasNot(rs3, /真实模型/);
});

test('what it waits for: each item with its lane and whether it merged, and a release', () => {
  const waits = under(of('RS3'), '要等的');
  assert.deepEqual(waits.slice(0, 3), ['- GO19-0（车道 A）：已合入（#1893）', '- console-7a（车道 B）：没合入', '- v0.75.0 发版：没发']);
  assert.match(waits[3], /^没查 GitHub/);
  const release = (tags) => under(of('RS3', { tags }), '要等的')[2];
  assert.match(release(['v0.75.0']), /已经发了/);
  assert.match(release(['v0.9.0', 'v0.76.1']), /已经发了/); // a later one has it too
  // No tags is not "not released".
  for (const none of [undefined, []]) assert.match(release(none), /看不出发没发/);
  assert.equal(under(of('RS2'), '要等的')[0], '- 不等别的');
});

test('the exit it is counted for, with how that is verified', () => {
  assert.deepEqual(under(of('RS3'), '它算在出口 3 里：RS2、RS3 已生效'), ['- 怎么核对：各出现过一次']);
  hasNot(of('console-7a'), /它算在出口/);
});

test('its design: the file, how long it is, and the rows that split the item; or that none is recorded', () => {
  assert.deepEqual(under(of('RS3'), '它的方案'), [
    `- 读 docs/refute.md（${DESIGN.length} 字）；里面讲它的表格行与标题：`,
    '  第 4 行 | RS3-1 内核 | 迁移 |',
    '  第 5 行 | `RS3-2` | 读取点 |',
  ]);
  assert.equal(under(of('RS3', { designText: '# 没有表' }), '它的方案')[1], '  没有，按目录挑');
  assert.match(under(of('RS2'), '它的方案')[0], /^- 没有记.*问协调线程/);
  // Rows of its neighbours are not its rows.
  const split = '| GO19a-1 | 内核 |\n| GO19a-2 | 控制台 |\n| GO19a-12 | 别的 |\n| **GO19-p** | 提示词 |';
  assert.deepEqual(designRows(split, 'GO19a-1').map(({ line }) => line), [1]);
  assert.deepEqual(designRows(split, 'GO19-p').map(({ line }) => line), [4]);
  assert.deepEqual(designRows('| 14a 今天 | x |\n| 14b 目录 | y |\n| console-14a | z |', 'console-14a').map(({ line }) => line), [1, 3]);
  // A batch with a heading of its own; a sentence that names it is not one.
  const batches = '### 第 8 批 控件\n第 8 批先做\n### 第 18 批\n## 10.6 分批：第 13 批 对话页\n### 第 3 批\n| 8 | 第八个问题 |';
  const linesOf = (id) => designRows(batches, id).map(({ line }) => line);
  assert.deepEqual([linesOf('console-8'), linesOf('console-13ab'), linesOf('console-align'), linesOf('RS3')], [[1], [4], [], []]);
  // The dot of an id is a dot.
  assert.deepEqual(designRows('| pi-1.11.0 | x |\n| pi-1x11.0 | y |', 'pi-1.11.0').map(({ line }) => line), [1]);
});

test('the inputs that name it, with the section to read and the part that is declined', () => {
  assert.deepEqual(under(of('console-8a'), '点名它的输入'), [
    '- 主题令牌',
    '  读 docs/gap.md 9.3（输入 design-4.9-3）',
    '- 截图里的问题',
    '  读 docs/gap.md 9.5（输入 design-4.9-5）',
    '  其中不做的：任务详情页不做',
  ]);
  assert.deepEqual(under(of('RS3'), '点名它的输入'), ['- 没有']);
});

test('the gaps it closes, by journey and layer; a table that is not there yet is said, not an error', () => {
  assert.deepEqual(under(of('RS3'), '它要补的验证缺口'), [
    '- 目标 · staging 演练（上主机前必须补）：被反证的不再是正面先例',
    '- 目标 · 主机：主机上看一次',
  ]);
  assert.deepEqual(under(of('console-8a'), '它要补的验证缺口'), ['- 没有']);
  assert.deepEqual(under(of('RS3', { journeys: undefined }), '它要补的验证缺口'), ['- 旅程表还没有']);
});

test('a legacy item: its row in the table, or that there is none', () => {
  assert.deepEqual(under(of('遗留 1187'), '遗留表里的这一行（docs/STATUS.md:5）').length, 1);
  has(of('遗留 1187'), /\| 1187 \| 日志没有时间 .*不能按时间段取 \| P3 \| 门 \| 开放（阶段内处理） \|/);
  has(of('遗留 1188'), /遗留表里没有这一行.*还没登记，或已关闭/);
  hasNot(of('RS3'), /遗留表/);
});

test('a console request: its table rows and its own section, cut when it is long', () => {
  assert.deepEqual(under(of('C-038'), '控制台提的需求（docs/console/backend-requests.md:8）'), ['## 7.23 C-038 任务带出所属目标的引用', '**场景**。回到目标。']);
  // A section about a range of requests is not one request's; a row that only mentions it is not its row.
  assert.deepEqual(requestEntry(REQUESTS, 'C-025').map(({ line }) => line), [4, 7]);
  assert.deepEqual(requestEntry(REQUESTS, 'C-023'), []);
  has(of('C-038', { backendRequests: '' }), /里没有这一条，看 docs\/console\/backlog\.md/);
  const long = ['## 7.23 C-038 长的', ...Array.from({ length: 40 }, (_, i) => `第 ${i + 2} 行`)].join('\n');
  const cut = under(of('C-038', { backendRequests: long }), '控制台提的需求');
  assert.equal(cut.length, 25);
  assert.equal(cut.at(-1), '（没印完，接着读第 25 行起）');
});

test('with GitHub: who claims it, and what merged that the stage does not record yet', () => {
  const merged = [{ number: 1902, title: 'feat(web): colours', body: null, merged_at: '2026-12-23T10:00:00Z' }];
  const open = [{ number: 1950, title: 'feat(goal): refute (RS3)', body: null }];
  const lines = of('RS3', { github: { open, merged, claims: ['#1950 x — feat(goal): refute (RS3)'] } });
  assert.equal(under(lines, '要等的')[1], '- console-7a（车道 B）：已合入（#1902）');
  assert.deepEqual(under(lines, '现在谁认领着'), ['- #1950 x — feat(goal): refute (RS3)']);
  hasNot(lines, /没查 GitHub/);
  assert.deepEqual(under(of('RS3', { github: { open: [], merged: [], claims: [] } }), '现在谁认领着'), ['- 没有开放的 PR 认领它']);
  hasNot(of('RS3'), /认领着/);
  const slice = { number: 1904, title: 'feat(goal): the contract (RS3-0)', body: '认领：RS3', merged_at: '2026-12-23T10:00:00Z' };
  assert.ok(of('RS3', { github: { open: [], merged: [slice], claims: [] } }).includes('已经合入了它的一部分，先看做到哪：#1904'));
  hasNot(lines, /一部分/);
});

test('every brief ends with the same three things to read', () => {
  for (const { id } of queueItems(STAGE)) {
    const last = of(id).slice(-3);
    assert.match(last[0], /docs\/STATUS\.md §3/);
    assert.match(last[1], /dev-loop\.md §2\.1.*§2\.2.*§3/);
    assert.match(last[2], /CLAUDE\.md/);
  }
});

test('an id in no queue has no brief; the closest ids are named', () => {
  assert.equal(of('RS4'), undefined);
  assert.deepEqual(closestIds('console-8', ['RS3', 'console-7a', 'console-8a', 'console-8b', '遗留 1188'], 3), ['console-8a', 'console-8b', 'console-7a']);
  assert.deepEqual(closestIds('rs4', ['GO19-0', 'RS3', 'RS2'], 2), ['RS3', 'RS2']); // in any case, ties in queue order
});

test('a legacy row or a console request in no queue prints what is written of it and what to read', () => {
  const legacy = [{ id: 1201, line: 390, cells: ['1201', '没有测试钉住它', 'P3'] }];
  const backendRequests = '## 7.5 C-005 附件\n\n正文\n';
  const outside = (id) => outsideQueue({ id, legacy, backendRequests });
  const row = outside('遗留 1201');
  assert.match(row[0], /^遗留 1201 不在 .*是队列以外的工作$/);
  assert.ok(row.includes('| 1201 | 没有测试钉住它 | P3 |'));
  assert.ok(row.some((line) => line.includes('node scripts/claims.mjs 1201')));
  assert.ok(row.some((line) => /dev-loop\.md §2\.1.*§2\.2.*§3/.test(line)));
  assert.ok(outside('C-005').includes('## 7.5 C-005 附件'));
  for (const id of ['遗留 9999', 'C-099', 'RS4']) assert.equal(outside(id), undefined, id);
});

/** Runs the command with a `gh` first on the PATH that leaves a mark and fails. */
function run(...args) {
  const dir = mkdtempSync(path.join(tmpdir(), 'task-brief-'));
  try {
    writeFileSync(path.join(dir, 'gh'), `#!/bin/sh\ntouch '${path.join(dir, 'called')}'\nexit 1\n`);
    chmodSync(path.join(dir, 'gh'), 0o755);
    const script = fileURLToPath(new URL('task-brief.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` } });
    return { ...result, askedGitHub: existsSync(path.join(dir, 'called')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the command makes no request unless it is asked to', () => {
  const [{ id, what }] = queueItems(readStage());
  const plain = run(id.toLowerCase());
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(plain.stdout.startsWith(`${id}：${what}\n`));
  assert.equal(plain.askedGitHub, false);
  const asked = run(id, '--github');
  assert.equal(asked.askedGitHub, true);
  assert.notEqual(asked.status, 0); // a reading that failed is not "nobody claims it"
});

test('the command: an unknown id exits 1 and names ids, no id exits 2', () => {
  const unknown = run('遗留', '9999'); // the shell splits an unquoted id
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /遗留 9999 不在 docs\/state\/stage\.json 的任何队列里。最接近的：\S+/);
  assert.equal(unknown.stdout, '');
  assert.equal(run().status, 2);
  assert.equal(run('--gitub', 'RS3').status, 2);
});
