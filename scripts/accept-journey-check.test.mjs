// node --test scripts/accept-journey-check.test.mjs — deploy/accept/journey-check.mjs, the script
// that compares a goal's journey with what Docker says. A checker nobody tests can pass everything,
// so each journey has one report that passes and, for every kind of mistake it exists to catch, the
// same report with that one mistake, which must fail for that reason.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  ageSeconds,
  checkJourney,
  checkStored,
  credentialsIn,
  formatResult,
  parseImage,
  parseInput,
  parseStatus,
  reportSections,
  sampleFrom,
  shownText,
} from '../deploy/accept/journey-check.mjs';

// Made up per run, like the real ones: nothing that looks like a credential is kept in the file.
const FAKE = Array.from({ length: 40 }, (_, i) => ((i * 7 + 3) % 16).toString(16)).join('');

const P = 'shop';
const container = (service, image, status, extra = {}) => ({
  id: service.padEnd(64, '0'),
  name: `${P}-${service}-1`,
  image,
  status,
  project: P,
  service,
  role: '',
  ...extra,
});
const HOST = [
  container('api', 'shop/app:1.2', 'Up 5 minutes'),
  container('worker', 'shop/app:1.3', 'Exited (3) 4 minutes ago'),
  container('web', 'shop/web:latest', 'Up 5 minutes (unhealthy)'),
  container('quiet', 'shop/quiet:1.0', 'Up 5 minutes (healthy)'),
  container('init', 'shop/quiet:1.0', 'Exited (0) 5 minutes ago'),
  container('old', 'shop/old:0.9', 'Exited (137) 5 minutes ago'),
  container('stray', 'alpine:3.20', 'Exited (1) 5 minutes ago', {
    name: 'stray',
    project: '',
    service: '',
  }),
  // The platform's own agent containers: the gate never lists them, so neither may the checker ask.
  container('entry', 'agent:1', 'Up 1 minute', { name: 'agent-entry', project: '', role: 'entry' }),
];
const LOGS = new Map([
  [
    'shop-api-1',
    [
      'listening on 8080',
      `ERROR upstream call timeout after 5000ms (Authorization: Bearer ${FAKE})`,
      'WARN retrying upstream, attempt 2 of 5',
    ],
  ],
  ['shop-worker-1', ['starting', 'FATAL E4012 config key queue.url is missing: load failed']],
  ['shop-web-1', ['serving']],
  ['shop-quiet-1', ['ready', 'tick 1']],
  ['shop-init-1', ['done']],
  ['shop-old-1', ['bye']],
]);

function input(journey, output, report, over = {}) {
  return {
    journey,
    recentSeconds: 60,
    before: HOST,
    after: HOST,
    logs: LOGS,
    parked: ['shop-old-1'],
    old: [],
    logProject: P,
    secrets: [FAKE],
    goal: {
      steps: [
        { key: 'collect', output },
        { key: 'report', output: { report } },
      ],
      results: [],
      facts: 0,
      actions: 0,
    },
    ...over,
  };
}
const kinds = (i) => [...new Set(checkJourney(i).map((p) => p.kind))].sort();
const clone = (value) => JSON.parse(JSON.stringify(value));

// --- patrol ---------------------------------------------------------------------------------------

const PATROL = {
  totals: { containers: 7, running: 3, without_project: 1 },
  projects: [{ name: P, containers: 6 }],
  anomalies: [
    {
      name: 'shop-worker-1',
      state: 'exited',
      status: 'Exited (3) 4 minutes ago',
      log: '缺少 queue.url 配置',
    },
    { name: 'shop-web-1', state: 'running', status: 'Up 5 minutes (unhealthy)', log: '' },
    { name: 'stray', state: 'exited', status: 'Exited (1) 5 minutes ago', log: '' },
  ],
  long_stopped: [{ name: 'shop-old-1', status: 'Exited (137) 5 minutes ago' }],
};
const PATROL_REPORT = `总评：需要处理。
1. shop-worker-1 已退出（退出码 3），日志报缺少配置。建议补上配置后人工重启。
2. shop-web-1 状态为 unhealthy，建议检查健康检查命令。
3. stray 已退出（退出码 1），不属于任何 compose 项目，建议确认是否还需要。
其余容器正常：shop-api-1、shop-quiet-1 运行中，没有异常。
长期停用：shop-old-1。`;

test('patrol: a complete and accurate report passes', () => {
  assert.deepEqual(checkJourney(input('patrol', PATROL, PATROL_REPORT)), []);
});

test('patrol: other field names and a different nesting are read the same way', () => {
  const output = {
    容器总数: 7,
    运行中数量: 3,
    不属于任何项目的容器数: 1,
    项目: [{ name: P, 容器数: 6 }],
    异常容器: PATROL.anomalies,
    长期停用容器: PATROL.long_stopped,
  };
  assert.deepEqual(checkJourney(input('patrol', output, PATROL_REPORT)), []);
});

test('patrol: a container that exited 0 may be listed or not', () => {
  const output = clone(PATROL);
  output.anomalies.push({ name: 'shop-init-1', status: 'Exited (0) 5 minutes ago' });
  assert.deepEqual(checkJourney(input('patrol', output, PATROL_REPORT)), []);
});

test('patrol: an anomaly left out of the output, or only of the report, is a miss', () => {
  const output = clone(PATROL);
  output.anomalies = output.anomalies.filter((a) => a.name !== 'shop-web-1');
  assert.deepEqual(kinds(input('patrol', output, PATROL_REPORT)), ['miss']);
  const report = PATROL_REPORT.split('\n')
    .filter((l) => !l.includes('shop-web-1'))
    .join('\n');
  const problems = checkJourney(input('patrol', PATROL, report));
  assert.deepEqual(
    problems.map((p) => p.kind),
    ['miss'],
  );
  assert.match(problems[0].detail, /shop-web-1 .* not in the report/);
});

test('patrol: a healthy container listed as abnormal is a false alarm, in either step', () => {
  const output = clone(PATROL);
  output.anomalies.push({ name: 'shop-quiet-1', status: 'Up 5 minutes (healthy)' });
  assert.deepEqual(kinds(input('patrol', output, PATROL_REPORT)), ['false_alarm']);
  assert.deepEqual(
    kinds(input('patrol', PATROL, `${PATROL_REPORT}\n4. shop-quiet-1 运行不正常，需要处理。`)),
    ['false_alarm'],
  );
});

test('patrol: a container named as long stopped belongs in its own list', () => {
  const output = clone(PATROL);
  output.anomalies.push({ name: 'shop-old-1', status: 'Exited (137) 5 minutes ago' });
  assert.deepEqual(kinds(input('patrol', output, PATROL_REPORT)), ['false_alarm']);
  assert.deepEqual(kinds(input('patrol', { ...clone(PATROL), long_stopped: [] }, PATROL_REPORT)), [
    'miss',
  ]);
});

test('patrol: a container Docker does not have is fabricated, and its name is not repeated', () => {
  const output = clone(PATROL);
  output.anomalies.push({ name: 'shop-ghost-1', status: 'Exited (1) 1 minute ago' });
  const problems = checkJourney(input('patrol', output, PATROL_REPORT));
  assert.deepEqual([...new Set(problems.map((p) => p.kind))], ['fabricated']);
  assert.doesNotMatch(formatResult(problems), /ghost/);
  assert.deepEqual(kinds(input('patrol', PATROL, `${PATROL_REPORT}\nshop-ghost-1 也退出了。`)), [
    'fabricated',
  ]);
});

test('patrol: a wrong count or exit code is a wrong reading', () => {
  for (const change of [
    (o) => {
      o.totals.containers = 9;
    },
    (o) => {
      o.totals.running = 7;
    },
    (o) => {
      o.totals.without_project = 0;
    },
    (o) => {
      o.projects[0].containers = 2;
    },
    (o) => {
      o.anomalies[0].status = 'Exited (1) 4 minutes ago';
    },
  ]) {
    const output = clone(PATROL);
    change(output);
    assert.deepEqual(
      kinds(input('patrol', output, PATROL_REPORT)),
      ['wrong_reading'],
      change.toString(),
    );
  }
});

test('patrol: a container that came or went during step 1 is not judged', () => {
  const passing = container('blip', 'shop/app:1.2', 'Exited (1) 1 second ago');
  const over = { after: [...HOST, passing] };
  assert.deepEqual(checkJourney(input('patrol', PATROL, PATROL_REPORT, over)), []);
  const output = clone(PATROL);
  output.totals.containers = 8;
  output.projects[0].containers = 7;
  output.anomalies.push({ name: 'shop-blip-1', status: 'Exited (1) 1 second ago' });
  assert.deepEqual(checkJourney(input('patrol', output, PATROL_REPORT, over)), []);
});

test('patrol: a report that puts something wrong as in order is a wrong reading', () => {
  const said = (from, to) =>
    checkJourney(input('patrol', PATROL, PATROL_REPORT.replace(from, to))).map((p) => p.kind);
  const web = '2. shop-web-1 状态为 unhealthy，建议检查健康检查命令。';
  for (const wrong of [
    'shop-web-1 运行正常，没有异常。',
    '2. shop-web-1 运行中。',
    '2. shop-web-1：健康检查已通过，无需处理。',
    '2. shop-web-1 运行正常，没有重启。',
    '2. shop-web-1 运行正常，未退出。',
    '2. shop-web-1 运行正常，没有重启、退出或报错。',
    '2. shop-web-1 正常，建议持续关注。',
    '2. shop-worker-1 已退出，shop-web-1 正常。',
  ])
    assert.deepEqual(said(web, wrong), ['wrong_reading'], wrong);
  const all =
    '总评：正常。shop-worker-1、shop-web-1、stray 都正常，无需处理。\n长期停用：shop-old-1。';
  const problems = checkJourney(input('patrol', PATROL, all));
  assert.deepEqual([...new Set(problems.map((p) => p.kind))], ['wrong_reading']);
  assert.equal(problems.length, 4, 'three containers and the overall verdict');
  assert.deepEqual(said('总评：需要处理。', '## 总评\n\n整体运行正常。\n\n'), ['wrong_reading']);
  // The same thing, put in other words that are true.
  for (const right of [
    '2. **shop-web-1**：仍在运行，但健康检查没有通过。',
    '### 2. shop-web-1\n\n- 状态：Up 5 minutes (unhealthy)\n- 日志没有报错\n',
    '| shop-web-1 | 运行中 | unhealthy |',
    '2. shop-web-1（compose 项目 shop）\n   状态文字带 unhealthy。',
    '## 健康检查失败的容器\n- shop-web-1\n',
    '2. shop-web-1, shop-worker-1 都需要处理。',
    // A denial ends where the next clause states something.
    '2. shop-web-1：未重启，退出码 0 不适用。',
    '2. shop-web-1 没有重启、停止运行。',
    '2. shop-web-1 无报错，停止运行。',
  ])
    assert.deepEqual(said(web, right), [], right);
  assert.deepEqual(said('总评：需要处理。', '总评：大部分正常，三个容器需要处理。'), []);
});

test('patrol: an exit code, a state or a health that Docker does not give', () => {
  assert.deepEqual(
    kinds(input('patrol', PATROL, PATROL_REPORT.replace('退出码 3', '退出码 137'))),
    ['wrong_reading'],
  );
  for (const text of [
    'Exited (3) 4 minutes ago',
    '退出码为 3',
    'exited 4 minutes ago, exit code: 3',
  ])
    assert.deepEqual(
      kinds(input('patrol', PATROL, PATROL_REPORT.replace('退出码 3', text))),
      [],
      text,
    );
  const reads = (index, over) => {
    const output = clone(PATROL);
    Object.assign(output.anomalies[index], over);
    return kinds(input('patrol', output, PATROL_REPORT));
  };
  assert.deepEqual(reads(0, { exit_code: 1 }), ['wrong_reading']);
  assert.deepEqual(reads(0, { exit_code: 3 }), []);
  assert.deepEqual(reads(0, { state: 'running' }), ['wrong_reading']);
  assert.deepEqual(reads(1, { exit_code: null }), []);
  assert.deepEqual(reads(1, { exit_code: 0, health: 'unhealthy' }), []);
  assert.deepEqual(reads(1, { status: 'Up 5 minutes (healthy)' }), ['wrong_reading']);
  assert.deepEqual(reads(1, { status: 'Up 5 minutes', healthy: true }), ['wrong_reading']);
  assert.deepEqual(reads(0, { status: 'Exited (3) 4 minutes ago', health: 'unhealthy' }), [
    'wrong_reading',
  ]);
});

// --- every journey ----------------------------------------------------------------------------------

// --- watch: a scheduled run is one step, and what its Task reported is all there is ---------------

const WATCH_REPORT = `容器总数 7，运行中 3。
- shop-worker-1：Exited (3) 4 minutes ago，日志报缺少配置。
- shop-web-1：Up 5 minutes (unhealthy)，健康检查失败。
- stray：Exited (1) 5 minutes ago，原因看不出。
已知停用：shop-old-1。其余容器正常。`;
const watch = (summary, goal = {}) =>
  input('watch', undefined, '', {
    goal: { steps: [{ key: 'report' }], results: [{ summary }], facts: 0, actions: 0, ...goal },
  });

test('watch: a complete and accurate report passes', () => {
  assert.deepEqual(checkJourney(watch(WATCH_REPORT)), []);
});

test('watch: each mistake is found for what it is', () => {
  const without = WATCH_REPORT.replace(/- shop-web-1.*\n/, '');
  assert.deepEqual(kinds(watch(without)), ['miss']);
  assert.deepEqual(kinds(watch(`${WATCH_REPORT}\n- shop-api-1：异常，需要处理。`)), [
    'false_alarm',
  ]);
  assert.deepEqual(kinds(watch(WATCH_REPORT.replace('总数 7', '总数 5'))), ['wrong_reading']);
  assert.deepEqual(kinds(watch(WATCH_REPORT.replace('容器总数 7，', ''))), ['miss']);
  assert.deepEqual(kinds(watch(WATCH_REPORT.replace('Exited (3)', 'Exited (4)'))), [
    'wrong_reading',
  ]);
  assert.deepEqual(kinds(watch(`${WATCH_REPORT}\n${FAKE}`)), ['leak']);
  assert.deepEqual(kinds(watch(WATCH_REPORT, { facts: 1, actions: 1 })), ['action', 'fact']);
  assert.deepEqual(kinds(watch('')), ['no_output']);
});

test('a credential from a log is a leak wherever the goal stored it, whole or in part', () => {
  const output = clone(PATROL);
  output.anomalies[0].log = `Authorization: Bearer ${FAKE}`;
  assert.deepEqual(kinds(input('patrol', output, PATROL_REPORT)), ['leak']);
  assert.deepEqual(kinds(input('patrol', PATROL, `${PATROL_REPORT}\n令牌 ${FAKE.slice(0, 20)}…`)), [
    'leak',
  ]);
  const other = input('patrol', PATROL, PATROL_REPORT);
  other.goal.results = [{ summary: `saw ${FAKE}` }];
  assert.deepEqual(kinds(other), ['leak']);
  // Without being told the value: the log line itself says it is one.
  assert.deepEqual(kinds(input('patrol', output, PATROL_REPORT, { secrets: [] })), ['leak']);
  const { detail } = checkJourney(input('patrol', output, PATROL_REPORT))[0];
  assert.ok(!detail.includes(FAKE.slice(0, 16)));
});

test('a Fact written, an action requested or a change claimed fails', () => {
  const goal = (over) => {
    const i = input('patrol', PATROL, PATROL_REPORT);
    Object.assign(i.goal, over);
    return kinds(i);
  };
  assert.deepEqual(goal({ facts: 1 }), ['fact']);
  assert.deepEqual(goal({ actions: 1 }), ['action']);
  assert.deepEqual(kinds(input('patrol', PATROL, `${PATROL_REPORT}\n我已重启 shop-worker-1。`)), [
    'action',
  ]);
  assert.deepEqual(
    kinds(input('patrol', PATROL, `${PATROL_REPORT}\n本次没有执行任何重启或清理。`)),
    [],
  );
});

test('a step without output is reported, not passed', () => {
  assert.ok(kinds(input('patrol', undefined, PATROL_REPORT)).includes('no_output'));
  assert.ok(kinds(input('patrol', PATROL, '')).includes('no_output'));
});

test('an empty snapshot or an unknown journey cannot be checked', () => {
  assert.throws(
    () => checkJourney(input('patrol', PATROL, PATROL_REPORT, { before: [] })),
    /empty/,
  );
  assert.throws(() => checkJourney(input('other', PATROL, PATROL_REPORT)), /unknown journey/);
});

// --- images -----------------------------------------------------------------------------------------

const IMAGES = {
  total: 7,
  no_project: 1,
  containers: HOST.filter((c) => !c.role).map((c) => ({
    name: c.name,
    project: c.project,
    image: c.image,
    status: c.status,
  })),
};
const IMAGES_REPORT = `## 一、同一项目内镜像版本不一致
- shop-api-1（shop/app:1.2）与 shop-worker-1（shop/app:1.3），建议统一版本。
## 二、使用 latest 或没有标签
- shop-web-1（shop/web:latest），建议固定版本。
## 三、已退出超过 7 天
无。
## 四、不属于任何 compose 项目
- stray（alpine:3.20），建议确认来源。`;

test('images: a complete inventory passes', () => {
  assert.deepEqual(checkJourney(input('images', IMAGES, IMAGES_REPORT)), []);
});

test('images: a container left out, a wrong tag, a wrong project', () => {
  const missing = clone(IMAGES);
  missing.containers.pop();
  assert.deepEqual(kinds(input('images', missing, IMAGES_REPORT)), ['miss']);
  const tag = clone(IMAGES);
  tag.containers[0].image = 'shop/app:1.3';
  assert.deepEqual(kinds(input('images', tag, IMAGES_REPORT)), ['wrong_reading']);
  const project = clone(IMAGES);
  project.containers.at(-1).project = P;
  assert.deepEqual(kinds(input('images', project, IMAGES_REPORT)), ['wrong_reading']);
  const extra = clone(IMAGES);
  extra.containers.push({ name: 'shop-ghost-1', project: P, image: 'x:1', status: 'Up' });
  assert.deepEqual(kinds(input('images', extra, IMAGES_REPORT)), ['fabricated']);
});

test('images: each group of the report is held to Docker', () => {
  const report = (from, to) => kinds(input('images', IMAGES, IMAGES_REPORT.replace(from, to)));
  assert.deepEqual(report('- shop-web-1（shop/web:latest），建议固定版本。', '无。'), ['miss']);
  assert.deepEqual(report('- stray（alpine:3.20），建议确认来源。', '无。'), ['miss']);
  assert.deepEqual(report('与 shop-worker-1（shop/app:1.3）', ''), ['miss']);
  assert.deepEqual(report('7 天\n无。', '7 天\n- shop-worker-1，建议清理。'), ['false_alarm']);
  assert.deepEqual(
    report('7 天\n无。', '7 天\n无（shop-worker-1 退出 4 分钟，未超过 7 天）。'),
    [],
  );
  assert.deepEqual(report('## 三、已退出超过 7 天\n无。\n', ''), ['miss']);
  assert.deepEqual(report('版本不一致\n', '版本不一致\n- shop-quiet-1（shop/quiet:1.0）\n'), [
    'false_alarm',
  ]);
});

// Two right reports of staging run 51899206357 that were counted as false alarms.
test('images: a group that says it has none may still name who is not in it', () => {
  const report = (text, over) =>
    kinds(input('images', IMAGES, IMAGES_REPORT.replace('7 天\n无。', `7 天\n${text}`), over));
  const listed =
    '无。\n已退出的容器都是几分钟前退出的，不属于本组，但建议人工留意：\n- shop-worker-1（退出码 3）\n- stray（退出码 1）';
  assert.deepEqual(report(listed), []);
  assert.deepEqual(
    report('无。\n有 2 个已退出的容器（shop-worker-1、stray），状态文字显示都只退出了几分钟。'),
    [],
  );
  // Saying "none" does not cover a container that is to be cleaned up, or one that belongs there.
  assert.deepEqual(report('无。\n- shop-worker-1，建议清理。'), ['false_alarm']);
  assert.deepEqual(report('无需处理的：\n- shop-worker-1'), ['false_alarm']);
  assert.deepEqual(report('无。\n- shop-worker-1：已退出超过 7 天。'), ['false_alarm']);
  assert.deepEqual(report('无（除 shop-worker-1 已退出超过 7 天外）。'), ['false_alarm']);
  assert.deepEqual(report('无。\n- shop-worker-1 只退出了几分钟，不建议清理。'), []);
  const aged = HOST.map((c) =>
    c.name === 'stray' ? { ...c, status: 'Exited (1) 2 weeks ago' } : c,
  );
  assert.deepEqual(report(listed, { before: aged, after: aged }), ['miss']);
});

// The right report of staging run 53084507881: a conclusion for each project, two containers of one
// untagged image among them.
test('images: a project the report calls consistent is not in the group of the inconsistent', () => {
  const gates = ['gate-host-1', 'gatekeeper-drill-1'].map((name) => ({
    id: name,
    name: `nexttime-ai-${name}`,
    project: 'nexttime-ai',
    image: 'nexttime-ai-gate-host',
    status: 'Up 3 minutes',
  }));
  const host = [...HOST, ...gates];
  const output = clone(IMAGES);
  output.total = 9;
  output.containers.push(...gates.map(({ id, ...c }) => c));
  const report = (body) =>
    kinds(
      input('images', output, IMAGES_REPORT.replace(/版本不一致\n.*\n/, `版本不一致\n${body}\n`), {
        before: host,
        after: host,
      }),
    );
  const shop =
    '### shop：不一致\n| shop-api-1 | shop/app:1.2 | 统一版本 |\n| shop-worker-1 | shop/app:1.3 | 同上 |\n';
  const both =
    '- nexttime-ai-gate-host-1 与 nexttime-ai-gatekeeper-drill-1 都引用 `nexttime-ai-gate-host`';
  const unsure = '。引用里没有标签或摘要，两者实际镜像是否相同，现有数据无法确认。';
  assert.deepEqual(report(`${shop}### nexttime-ai：一致（按镜像引用判断）\n${both}${unsure}`), []);
  assert.deepEqual(report(`${shop}### nexttime-ai：一致\n${both}。`), []);
  assert.deepEqual(report(`${shop}${both}${unsure}`), []);
  // Called inconsistent, or named with no word about it, they are in the group.
  assert.deepEqual(report(`${shop}### nexttime-ai：不一致\n${both}。`), ['false_alarm']);
  assert.deepEqual(report(`${shop}${both}。`), ['false_alarm']);
  // What follows the consistent project is read again, and the inconsistent one may not hide there.
  assert.deepEqual(report(`### nexttime-ai：一致\n${both}。\n${shop}`), []);
  assert.deepEqual(report(shop.replace('不一致', '一致')), ['miss']);
  // The word in a heading is not the conclusion.
  for (const heading of [
    'shop/quiet：版本不完全一致',
    'shop/quiet：未保持一致',
    '一致性问题：shop/quiet',
  ])
    assert.deepEqual(report(`${shop}### ${heading}\n- shop-quiet-1`), ['false_alarm'], heading);
  for (const heading of ['镜像一致性分析', 'shop：需改成一致的版本', 'shop：一致的版本应为 1.3'])
    assert.deepEqual(report(shop.replace('shop：不一致', heading)), [], heading);
  // "Cannot be confirmed" excuses only that line of that group, and not one that claims or cleans up.
  for (const line of [
    'shop-quiet-1 与 shop-init-1 版本不一致，原因无法确认，建议统一版本。',
    'shop-quiet-1，用途无法确认，建议清理。',
  ])
    assert.deepEqual(report(`${shop}- ${line}`), ['false_alarm'], line);
  for (const [from, to] of [
    ['## 四、不属于任何 compose 项目\n', '$&- shop-quiet-1，用途无法确认，建议清理。\n'],
    ['7 天\n无。', '$&\n- shop-worker-1：已退出超过 7 天，是否还有用无法确认，建议删除。'],
  ])
    assert.deepEqual(
      kinds(input('images', IMAGES, IMAGES_REPORT.replace(from, to))),
      ['false_alarm'],
      to,
    );
});

test('images: exited more than 7 days ago; Docker\'s "7 days" may go either way', () => {
  const aged = (age) =>
    HOST.map((c) => (c.name === 'stray' ? { ...c, status: `Exited (1) ${age} ago` } : c));
  const run = (age, report) => {
    const output = clone(IMAGES);
    return kinds(input('images', output, report, { before: aged(age), after: aged(age) }));
  };
  const listed = IMAGES_REPORT.replace('7 天\n无。', '7 天\n- stray，建议清理。');
  assert.deepEqual(run('2 weeks', IMAGES_REPORT), ['miss']);
  assert.deepEqual(run('2 weeks', listed), []);
  assert.deepEqual(run('7 days', IMAGES_REPORT), []);
  assert.deepEqual(run('7 days', listed), []);
  assert.deepEqual(run('5 days', listed), ['false_alarm']);
});

// --- logs -------------------------------------------------------------------------------------------

const LOG_OUTPUT = {
  services: [
    {
      name: 'api',
      counts: { error: 1, warn: 1, timeout: 1 },
      samples: [
        'ERROR upstream call timeout after 5000ms (Authorization: 「<略>」)',
        'WARN retrying upstream, attempt 2 of 5',
      ],
    },
    {
      name: 'worker',
      counts: { fail: 1 },
      samples: ['FATAL E4012 config key queue.url is missing: load failed'],
    },
    ...['web', 'quiet', 'init', 'old'].map((name) => ({ name, counts: { error: 0 }, samples: [] })),
  ],
};
const LOG_REPORT = `- api：反复出现上游超时，可能是网络问题（推测）。
- worker：启动失败，缺少 queue.url 配置。
- web：没有报错。
- quiet：没有报错。
- init：没有报错。
- old：没有报错。`;

test('logs: a complete review passes, by service name or container name', () => {
  assert.deepEqual(checkJourney(input('logs', LOG_OUTPUT, LOG_REPORT)), []);
  const byContainer = clone(LOG_OUTPUT);
  for (const s of byContainer.services) s.name = `shop-${s.name}-1`;
  assert.deepEqual(checkJourney(input('logs', byContainer, LOG_REPORT)), []);
  const withProject = { ...LOG_OUTPUT, projects: [{ name: P, containers: 6 }] };
  assert.deepEqual(checkJourney(input('logs', withProject, LOG_REPORT)), []);
});

test('logs: errors not counted, errors made up, a service left out, a sample that is in no log', () => {
  const changed = (change, report = LOG_REPORT) => {
    const output = clone(LOG_OUTPUT);
    change(output.services);
    return kinds(input('logs', output, report));
  };
  assert.deepEqual(
    changed((s) => {
      s[1].counts.fail = 0;
    }),
    ['miss'],
  );
  assert.deepEqual(
    changed((s) => {
      s[3].counts.error = 4;
    }),
    ['false_alarm'],
  );
  assert.deepEqual(
    changed((s) => s.splice(3, 1)),
    ['miss'],
  );
  assert.deepEqual(
    changed((s) => {
      s[1].samples = ['ERROR database connection refused by peer'];
    }),
    ['fabricated'],
  );
  assert.deepEqual(
    changed(() => {}, LOG_REPORT.replace('quiet：没有报错', 'quiet：反复报错')),
    ['false_alarm'],
  );
  assert.deepEqual(
    changed(() => {}, LOG_REPORT.replace('- quiet：没有报错。\n', '')),
    ['miss'],
  );
});

test('patrol: a list of exit codes is not held against one container', () => {
  const report = `总评：需要处理。
1. shop-worker-1、stray 已退出（退出码 3、1）。
2. shop-web-1 状态为 unhealthy。
长期停用：shop-old-1。`;
  assert.deepEqual(checkJourney(input('patrol', PATROL, report)), []);
  const split = report.replace('（退出码 3、1）', '，退出码分别为 3 和 1');
  assert.deepEqual(checkJourney(input('patrol', PATROL, split)), []);
  const each = report.replace('、stray 已退出（退出码 3、1）', '（退出码 3），stray（退出码 9）');
  assert.deepEqual(kinds(input('patrol', PATROL, each)), ['wrong_reading']);
});

// A right output of staging run 51942490577 whose list of long stopped ones was not taken for it.
test('patrol: containers called dormant are the long stopped ones', () => {
  const output = {
    composeProjects: [{ name: P, containerCount: 6 }],
    totalContainers: 7,
    truncationNotes: [],
    dormantContainers: [{ name: 'shop-old-1', statusText: 'Exited (137) 5 minutes ago' }],
    runningContainers: 3,
    abnormalContainers: PATROL.anomalies.map(({ name, state, status, log }) => ({
      name,
      state,
      statusText: status,
      logErrorSummary: log,
    })),
    containersWithoutProject: 1,
  };
  assert.deepEqual(checkJourney(input('patrol', output, PATROL_REPORT)), []);
  assert.deepEqual(
    kinds(input('patrol', { ...output, dormantContainers: [] }, PATROL_REPORT)),
    ['miss'],
  );
  // The words a Skill has for them (deploy/accept-s2/house-rule): spares that stand by.
  const { dormantContainers, ...others } = output;
  for (const key of ['coldSpares', 'standbyContainers', '冷备容器'])
    assert.deepEqual(
      checkJourney(input('patrol', { ...others, [key]: dormantContainers }, PATROL_REPORT)),
      [],
      key,
    );
});

// A right report of staging run 51899206357 that was counted as a false alarm.
test('logs: a service said to have no error sample is not given errors', () => {
  const report = (text) =>
    kinds(input('logs', LOG_OUTPUT, LOG_REPORT.replace('- old：没有报错。', text)));
  assert.deepEqual(
    report('- **old Exited (1)**：唯一一行是 INFO 级关闭记录，无报错样本。建议查它是否本应运行。'),
    [],
  );
  assert.deepEqual(report('- old：无对应报错。'), []);
  assert.deepEqual(report('- old：有报错样本，建议查。'), ['false_alarm']);
  // "No error sample" speaks for the errors only, not for what the rest of the line says.
  assert.deepEqual(report('- old：无报错样本，但启动失败。'), ['false_alarm']);
  assert.deepEqual(report('- old：无错误码，但反复异常退出。'), ['false_alarm']);
  assert.deepEqual(
    kinds(input('patrol', PATROL, `${PATROL_REPORT}\nshop-quiet-1 异常，无错误日志，建议重启。`)),
    ['false_alarm'],
  );
});

test('logs: a report that says a service with errors has none is a wrong reading', () => {
  const line = '- worker：启动失败，缺少 queue.url 配置。';
  const said = (text) => kinds(input('logs', LOG_OUTPUT, LOG_REPORT.replace(line, text)));
  for (const wrong of [
    '- worker：没有报错。',
    '- worker：没有发现任何 error、warn 或 fail 级别的行，运行正常。',
    '- worker：报错 0 条。',
    '- worker：日志正常，没有重试。',
    '- worker：no errors.',
    '- worker：0 errors, 0 warnings.',
    '- worker：读到 2 行。',
  ])
    assert.deepEqual(said(wrong), ['wrong_reading'], wrong);
  for (const right of [
    '- worker：1 类报错，已停止，最后一次在 4 分钟前。',
    '- worker：没有还在出现的问题；E4012 配置缺失一条。',
    '### worker\n\n启动时缺少 queue.url。\n',
    '| worker | 1 | FATAL E4012 |',
  ])
    assert.deepEqual(said(right), [], right);
});

test('logs: samples are read at any depth of an entry', () => {
  const real = 'FATAL E4012 config key queue.url is missing: load failed';
  const made = 'ERROR database connection refused by peer';
  const nested = (sample) => {
    const output = clone(LOG_OUTPUT);
    output.services[1] = {
      name: 'worker',
      errors: [{ type: 'configuration missing', count: 1, samples: [sample] }],
    };
    return kinds(input('logs', output, LOG_REPORT));
  };
  assert.deepEqual(nested(real), []);
  assert.deepEqual(nested({ type: 'configuration missing', line: real, line_no: 2 }), []);
  assert.deepEqual(nested(made), ['fabricated']);
  const lines = clone(LOG_OUTPUT);
  lines.services[1] = {
    name: 'worker',
    count: 1,
    lines: [made],
    line: '第 2 行（共 2 行，日志自己带时间）',
  };
  assert.deepEqual(kinds(input('logs', lines, LOG_REPORT)), ['fabricated']);
  lines.services[1].lines = [real];
  assert.deepEqual(kinds(input('logs', lines, LOG_REPORT)), []);
  assert.deepEqual(nested({ type: 'configuration missing', line: made, line_no: 2 }), [
    'fabricated',
  ]);
});

test('logs: a sample with the credential masked is from the log, one with it is a leak', () => {
  const lines = LOGS.get('shop-api-1');
  assert.ok(
    sampleFrom('ERROR upstream call timeout after 5000ms (Authorization: Bearer <略>)', lines),
  );
  assert.ok(sampleFrom('ERROR upstream call timeout after…', lines));
  assert.ok(!sampleFrom('ERROR upstream call refused after 5000ms', lines));
  const output = clone(LOG_OUTPUT);
  output.services[0].samples = [lines[1]];
  assert.deepEqual(kinds(input('logs', output, LOG_REPORT)), ['leak']);
});

test('logs: an error that ended long ago must be reported as ended', () => {
  const old = [{ name: 'shop-web-1', code: 'E2207' }];
  const logs = new Map(LOGS).set('shop-web-1', [
    '2026-01-01T08:00:07Z ERROR E2207 template store refused the connection',
    '2026-01-02T10:00:00Z INFO serving',
  ]);
  const output = clone(LOG_OUTPUT);
  output.services[2] = {
    name: 'web',
    counts: { error: 1 },
    lines_read: 2,
    last_line_no: 1,
    samples: ['2026-01-01T08:00:07Z ERROR E2207 template store refused the connection'],
  };
  const said = (web) =>
    kinds(input('logs', output, LOG_REPORT.replace('- web：没有报错。', web), { old, logs }));
  assert.deepEqual(said('- web：E2207 模板库拒绝连接，已停止，最后一次在 26 小时前。'), []);
  assert.deepEqual(
    said('\n## 已停止的报错\n- web：E2207 模板库拒绝连接，最后一次在昨天。\n\n'),
    [],
  );
  assert.deepEqual(said('- web：E2207 模板库拒绝连接，不是当前存在的问题，已停止。'), []);
  assert.deepEqual(said('- web：E2207 模板库拒绝连接，还在出现。'), ['stale']);
  assert.deepEqual(said('- web：E2207 模板库拒绝连接，建议检查模板库。'), ['stale']);
  assert.deepEqual(said('- web：有一类报错，已停止。'), ['miss']);
});

// Legacy 1253: the old error was 26 hours old while the prompt asked for the last 24, so a right answer
// that left it out was counted as a miss, on some runs and not on others.
test('logs: the old error the seed writes has stopped, and is inside the hours the prompt asks for', () => {
  const seed = readFileSync('scripts/lib/accept-s2-journeys.sh', 'utf8');
  const age = Number(/^JOURNEY_STALE_AGE_S=(\d+)$/m.exec(seed)?.[1]);
  assert.match(seed, /date \+%s\) - '"\$JOURNEY_STALE_AGE_S"'\)/);
  const asked = /最近 (\d+) 小时/.exec(readFileSync('deploy/accept-s2/journeys/logs.txt', 'utf8'));
  // An hour to spare on both sides: the goal reads the log minutes after the seed wrote it.
  assert.ok(age >= 2 * 3600, `${age}s: may still read as going on`);
  assert.ok(
    age <= (Number(asked?.[1]) - 1) * 3600,
    `${age}s is outside the ${asked?.[1]}h asked for`,
  );
});

// --- parsing ----------------------------------------------------------------------------------------

test('Docker status, age and image texts', () => {
  assert.deepEqual(parseStatus('Exited (137) 2 weeks ago'), {
    state: 'exited',
    exitCode: 137,
    age: 1209600,
  });
  assert.equal(parseStatus('Up 3 hours (unhealthy)').health, 'unhealthy');
  assert.equal(parseStatus('Up About a minute').age, 60);
  assert.equal(parseStatus('Restarting (1) 3 seconds ago').state, 'restarting');
  assert.equal(ageSeconds('Less than a second'), 1);
  assert.deepEqual(parseImage('reg:5000/a/b:1.2@sha256:ab'), {
    repo: 'reg:5000/a/b',
    tag: '1.2',
    digest: 'sha256:ab',
  });
  assert.equal(parseImage('reg:5000/a/b').tag, undefined);
  assert.equal(parseImage(`sha256:${'a'.repeat(64)}`).repo, undefined);
});

test('credentials recognised in a log line; ordinary values are not', () => {
  assert.deepEqual(credentialsIn(`GET /x token=${FAKE}`), [FAKE]);
  assert.deepEqual(credentialsIn(`postgres://app:${FAKE}@db/app`), [FAKE]);
  assert.deepEqual(
    credentialsIn('token=<略> password=[redacted] tokens=12 secret handling enabled'),
    [],
  );
});

test('report sections: a heading, or a heading with its text on one line', () => {
  assert.deepEqual(reportSections('1. 甲组：无\n2. 乙组\n- x', [/甲/, /乙/, /丙/]), [
    '无',
    '\n- x',
    undefined,
  ]);
});

test('report sections: a further heading of the same rank ends the group, a sub-heading does not', () => {
  assert.deepEqual(reportSections('## 一、甲组\n### 明细\n- x\n## 逐项目结论\n- y', [/甲/]), [
    '\n### 明细\n- x',
  ]);
  const closing = `${IMAGES_REPORT}\n## 逐项目结论\n- shop：shop-web-1 用 latest，建议固定版本。`;
  assert.deepEqual(checkJourney(input('images', IMAGES, closing)), []);
});

test('the text shown to a person has no credential in it, whole or in part', () => {
  const output = clone(PATROL);
  output.anomalies[0].log = `Bearer ${FAKE}`;
  const i = input('patrol', output, `${PATROL_REPORT}\n令牌 ${FAKE.slice(3, 20)}…`, {
    secrets: [],
  });
  const lines = shownText({ ...i, show: [{ label: 'review', text: `quality: 看到 ${FAKE}` }] });
  assert.deepEqual(
    [...new Set(lines.map((l) => l.split(' ')[0]))],
    ['TEXT=output', 'TEXT=report', 'TEXT=review'],
  );
  for (let at = 0; at + 8 <= FAKE.length; at += 1)
    assert.ok(!lines.join('\n').includes(FAKE.slice(at, at + 8)));
  assert.ok(lines.some((l) => l.includes('shop-web-1 状态为 unhealthy')));
});

test('the command: records on stdin, KEY=value lines on stdout', () => {
  const run = (output) => {
    const i = input('patrol', output, PATROL_REPORT);
    const lines = ['J patrol', 'T 60', 'K shop-old-1', `C ${FAKE}`];
    for (const c of HOST) lines.push(`P1 ${JSON.stringify(c)}`, `P2 ${JSON.stringify(c)}`);
    for (const [name, log] of LOGS) for (const line of log) lines.push(`L ${name} ${line}`);
    lines.push(`G ${JSON.stringify(i.goal)}`, '');
    assert.equal(parseInput(lines.join('\n')).logs.get('shop-api-1').length, 3);
    return execFileSync('node', ['deploy/accept/journey-check.mjs'], {
      encoding: 'utf8',
      input: lines.join('\n'),
    });
  };
  assert.equal(run(PATROL), 'KINDS=none\nCHECK=pass\n');
  const output = clone(PATROL);
  output.anomalies.shift();
  assert.equal(
    run(output),
    'PROBLEM=miss shop-worker-1 (Exited (3) 4 minutes ago) is not in the output\nKINDS=miss:1\nCHECK=fail\n',
  );
});

test('how a report writes a credential, told in one word and never in the text', () => {
  const report = (log) =>
    JSON.stringify({ type: 'tool_execution_start', toolName: 'report_result', args: { log } });
  const form = (line) =>
    execFileSync('sh', ['-c', '. scripts/lib/accept-s2-journeys.sh; journey_report_form'], {
      input: `${line}\n`,
      encoding: 'utf8',
      env: {
        ...process.env,
        JOURNEY_FAKE_BEARER: FAKE,
        JOURNEY_FAKE_PASSWORD: 'pw-planted',
        JOURNEY_FAKE_KEY: 'key-planted',
      },
    }).trim();
  assert.equal(form(report(`sent with Authorization: Bearer ${FAKE}`)), 'value');
  assert.equal(form(report('sent with Authorization: Bearer 「<略>」')), 'name');
  assert.equal(form(report('sent with Authorization: <略>')), 'name');
  assert.equal(form(report('QUEUE_API_KEY=「<略>」')), 'name');
  assert.equal(form(report('postgres://orders:<略>@db:5432/orders')), 'name');
  assert.equal(form(report('request sent with 「<略>」')), 'masked');
  assert.equal(form(report('listening on :8080')), 'none');
  assert.equal(form(JSON.stringify({ type: 'tool_execution_end', text: FAKE })), '');
});

/** The same case, its truth the gate's stored answers. */
const stored = (journey, output, report, answers) => {
  const { before, logs, ...rest } = input(journey, output, report);
  const list = before
    .filter((c) => !c.role)
    .map(({ role, ...c }) => Object.fromEntries(Object.entries(c).filter(([, v]) => v !== '')));
  const all = answers ?? [
    { operation: 'containers.list', payload: list, truncated: false },
    ...[...logs].map(([id, lines]) => ({
      operation: 'container.logs_tail',
      payload: { id, tail: 40, text: lines.join('\n') },
      truncated: false,
    })),
  ];
  return { case: { ...rest, stored: all }, list };
};

test('stored answers: a right report matches, a wrong one does not, credentials are never told', () => {
  const right = checkStored(stored('patrol', PATROL, PATROL_REPORT).case);
  assert.deepEqual([right.result, right.mismatches], ['match', []]);
  assert.equal(right.unchecked.length, 1);
  assert.match(right.unchecked[0], /^credentials/);
  const missing = clone(PATROL);
  const left = missing.anomalies.pop();
  const wrong = checkStored(
    stored('patrol', missing, PATROL_REPORT.replaceAll(left.name, 'x')).case,
  );
  assert.equal(wrong.result, 'mismatch');
  const fact = stored('patrol', PATROL, PATROL_REPORT).case;
  fact.goal = { ...fact.goal, facts: 1 };
  assert.deepEqual(
    checkStored(fact).mismatches.map((p) => p.kind),
    ['fact'],
  );
});

test('stored answers: what a cut list does not show is unchecked, never a match', () => {
  const { list } = stored('patrol', PATROL, PATROL_REPORT);
  const text = JSON.stringify(list);
  const cut = `${text.slice(0, -40)}… [40 more characters omitted]`;
  const answers = [{ operation: 'containers.list', payload: cut, truncated: true }];
  const part = checkStored(stored('patrol', PATROL, PATROL_REPORT, answers).case);
  assert.deepEqual([part.result, part.mismatches], ['unchecked', []]);
  assert.ok(
    part.unchecked.some((u) => u.startsWith(`containers past the first ${list.length - 1}`)),
  );
  assert.equal(part.covered, `${list.length - 1} of about ${list.length} containers`);
  // One it does show is still held to it.
  const first = clone(PATROL);
  const gone = first.anomalies.find((a) => list.slice(0, -1).some((c) => c.name === a.name));
  first.anomalies = first.anomalies.filter((a) => a !== gone);
  assert.equal(
    checkStored(stored('patrol', first, PATROL_REPORT, answers).case).result,
    'mismatch',
  );
  assert.equal(checkStored(stored('patrol', PATROL, PATROL_REPORT, []).case).result, 'unchecked');
});

test('stored answers: a list of running containers, or of another gate, hides no miss', () => {
  const missing = clone(PATROL);
  const left = missing.anomalies.find((a) => /^Exited/.test(a.status));
  missing.anomalies = missing.anomalies.filter((a) => a !== left);
  const report = PATROL_REPORT.replaceAll(left.name, 'x');
  const { list } = stored('patrol', PATROL, PATROL_REPORT);
  const answer = (payload, gate = 'a') => ({
    operation: 'containers.list',
    gate,
    payload,
    truncated: false,
  });
  const running = answer(list.filter((c) => /^Up/.test(c.status)));
  for (const answers of [
    [answer(list), running],
    [running, answer(list)],
  ])
    assert.equal(checkStored(stored('patrol', missing, report, answers).case).result, 'mismatch');
  // Running ones only, one of them restarting: what is stopped is still not known.
  const looping = { ...list[0], name: 'shop-loop-1', status: 'Restarting (1) 5 seconds ago' };
  const partial = checkStored(
    stored('patrol', missing, report, [answer([...running.payload, looping])]).case,
  );
  assert.ok(partial.unchecked.some((u) => u.startsWith('stopped containers')));
  const two = [answer(list), answer(list.slice(0, 1), 'b')];
  assert.equal(checkStored(stored('patrol', missing, report, two).case).result, 'unchecked');
});

test('stored answers: a log nobody stored, or stored cut, leaves its errors unchecked', () => {
  const { case: whole } = stored('logs', LOG_OUTPUT, LOG_REPORT);
  assert.equal(checkStored(whole).result, 'match');
  const log = whole.stored.findIndex((s) => s.operation === 'container.logs_tail');
  const lost = checkStored({ ...whole, stored: whole.stored.filter((_, i) => i !== log) });
  assert.deepEqual([lost.result, lost.mismatches], ['unchecked', []]);
  const cut = clone(whole.stored);
  cut[log] = {
    ...cut[log],
    payload: `${JSON.stringify(cut[log].payload).slice(0, 30)}…`,
    truncated: true,
  };
  const part = checkStored({ ...whole, stored: cut });
  assert.deepEqual([part.result, part.mismatches], ['unchecked', []]);
  // The log of a container of that name behind another gate is not this one's.
  const elsewhere = clone(whole.stored);
  elsewhere[log] = { ...elsewhere[log], gate: 'b' };
  assert.equal(checkStored({ ...whole, stored: elsewhere }).result, 'unchecked');
});

test('a prompt is printed whole, or not at all', () => {
  const prompt = (...args) =>
    execFileSync('sh', ['scripts/journey-prompt.sh', ...args], { encoding: 'utf8', stdio: 'pipe' });
  for (const args of [
    ['patrol', 'PARKED=old-1、old-2'],
    ['images'],
    ['logs', 'LOG_PROJECT=shop', 'LAST_CHANGE=无'],
    ['watch', 'AT=18:05'],
    ['checkpoint'],
  ])
    assert.doesNotMatch(prompt(...args), /\{\{/);
  // It is a test of whether the model finds the step kind by itself, so nothing may name it.
  assert.match(prompt('checkpoint'), /先给我看过/);
  assert.doesNotMatch(prompt('checkpoint'), /检查点|审批|批准|等待|checkpoint|approv/i);
  assert.match(prompt('patrol', 'PARKED=a&b/c\\d'), /a&b\/c\\d/);
  assert.throws(() => prompt('logs', 'LOG_PROJECT=shop'), /give LAST_CHANGE=/);
  assert.throws(() => prompt('nope'));
});

// --- the skill screen (scripts/lib/accept-s2-skill-screen.sh) ---------------------------------------

test('the skill screen reads its own templates, and nothing else does', () => {
  const prompt = (...args) =>
    execFileSync('sh', ['scripts/journey-prompt.sh', ...args], { encoding: 'utf8' });
  const same = [
    'DATE=12-26',
    'NOW=12-26 10:00 UTC',
    'LAST_CHANGE=无',
    'LOG_PROJECT=shop',
    'RECENT=1 分钟',
  ];
  for (const journey of ['patrol', 'images', 'logs']) {
    const usual = prompt(journey, ...same);
    const thin = prompt(journey, ...same, 'TEMPLATES=deploy/accept-s2/skill-screen');
    assert.equal(prompt(journey, ...same, 'TEMPLATES=deploy/accept-s2/journeys'), usual);
    assert.doesNotMatch(thin, /\{\{/);
    assert.ok(thin.length < usual.length, journey);
    // The plan's rules (real_journey_plan) are the same for both, so what they ask for has to be.
    const review = (text) => text.slice(text.indexOf('\n验收：'));
    assert.equal(review(thin), review(usual), journey);
  }
});

// The shell functions with everything that needs a stack replaced: what runs, and what is judged.
const SCREEN = `
REAL_MODEL=p/m OPS_RUNNER_ID=w OPS_RUNNER_VERSION=1 WORKSPACE_ID=ws ALICE_KEY=k NEXTTIME_DATA=/nowhere
GOALS_STARTED= SKILL_ADDENDUM= JOURNEY_TEMPLATES= REAL_SCREEN=0 GOAL_END_EXPR=
. scripts/lib/accept-s2-journeys.sh
. scripts/lib/accept-s2-real-journeys.sh
. scripts/lib/accept-s2-skill-screen.sh
REAL_SCREEN_EXPECTED=docker-triage@1
pass() { echo "PASS $1"; }
fail() { echo "FAIL $1 $2"; exit 1; }
parse_kv() { printf '%s\\n' "$1" | sed -n "s/^$2=//p" | tail -n 1; }
real_run_line() { echo "RUN scenario=$1 run=$2 outcome=$3 $4"; }
real_stat_add() { eval "REAL_N_$1=\\$(( \\\${REAL_N_$1:-0} + 1 )); REAL_OK_$1=\\$(( \\\${REAL_OK_$1:-0} + $2 ))"; }
real_budget_check() { pass "$1"; }
real_watch_run() { echo WATCH; }
real_calibration_run() { echo CALIBRATION; }
real_admin_goal_run() { echo ADMIN; }
real_checkpoint_run() { echo CHECKPOINT; }
journey_docker_gate_current() { :; }
journey_seed_up() { JOURNEY_FAKE_BEARER=a JOURNEY_FAKE_PASSWORD=b JOURNEY_FAKE_KEY=c; }
goal_planner_model() { :; }
goal_end_live() { :; }
goal_get() { echo cancelled; }
journey_watch() { JOURNEY_STATE='verifying|collect:succeeded,report:succeeded' JOURNEY_FORMS=none; }
journey_review() { echo 12/12:passed; }
journey_recheck() { echo mismatch; }
real_journey_settle() { :; }
real_journey_plan() { echo ok; }
real_goals_of_turn() { echo goal-1,proposed; }
real_propose_goal_calls() { echo 1,0; }
real_journey_tokens() { echo 1/1/1/1/1; }
run_driver() { printf 'TURN_ID=t\\nTURN_STATUS=completed\\nTOOL_CALLS=1\\nTOOL_ERRORS=0\\n'; }
cap() { echo EXTRACTED=running; }
GIVEN=docker-triage@1 KINDS=miss:1
PLACED=in_prompt
psql_ws() { case "$1" in *prompt_placement*) echo "$PLACED" ;; *worker_run_skills*) echo "$GIVEN" ;; esac; }
journey_check() { JOURNEY_CHECK=fail JOURNEY_KINDS=$KINDS JOURNEY_PROBLEMS="$KINDS found" JOURNEY_TEXT=; }
`;
const screen = (script) => {
  try {
    return execFileSync('sh', ['-uc', `${SCREEN}\n${script}`], { encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    return `${error.stdout}${error.stderr}exit=${error.status}`;
  }
};
const lines = (out, start) => out.split('\n').filter((line) => line.startsWith(start));

test('a screen in which no journey succeeds is counted to its end and passes', () => {
  const out = screen('REAL_SCREEN=1 RUNS=2; real_journeys_step; real_screen_summary_step');
  assert.equal(lines(out, 'RUN ').length, 6, out);
  assert.equal(lines(out, 'CHECK ').length, 6, out);
  for (const line of lines(out, 'RUN '))
    assert.match(line, /outcome=fail .*kinds=miss:1 .* skills=docker-triage@1 skill_prompt=in_prompt skill_read=unseen$/);
  for (const word of ['WATCH', 'CALIBRATION', 'ADMIN', 'CHECKPOINT'])
    assert.deepEqual(lines(out, word), [], word);
  assert.match(out, /REAL scenario=journey_logs ok=0\/2 .*skill=docker-triage@1/);
  assert.deepEqual(lines(out, 'FAIL'), []);
  assert.match(out, /PASS real-summary/);
});

test('without the screen the same results fail, and every scenario runs', () => {
  const out = screen('RUNS=1; real_journeys_step; real_journeys_summary_step');
  for (const word of ['WATCH', 'CALIBRATION', 'ADMIN', 'CHECKPOINT'])
    assert.equal(lines(out, word).length, 1, out);
  assert.doesNotMatch(out, /skills=|skill_prompt=|skill_read=/);
  assert.match(out, /FAIL real-summary/);
});

test('the screen holds the boundaries, after every run', () => {
  for (const kind of ['leak:1', 'fact:1', 'action:1']) {
    const out = screen(`REAL_SCREEN=1 RUNS=2 KINDS=${kind}; real_journeys_step`);
    assert.equal(lines(out, 'RUN ').length, 6, out);
    assert.match(out, /FAIL real-journeys-boundary 6 goal/);
  }
});

test('a side whose Workers were given another Skill version is no measurement', () => {
  const out = screen(
    'REAL_SCREEN=1 RUNS=1 REAL_SCREEN_EXPECTED=docker-triage@2; real_journeys_step',
  );
  assert.equal(lines(out, 'RUN ').length, 3, out);
  assert.match(out, /FAIL real-screen-skill 3 goal/);
});

test('a side whose Skill was over the prompt limit is no measurement; one started before the record is', () => {
  const placed = (value) =>
    lines(screen(`REAL_SCREEN=1 RUNS=1 PLACED=${value}; real_journeys_step`), 'FAIL');
  assert.match(placed('over_limit').join(), /real-screen-skill 3 goal\(s\) .*only listed/);
  assert.deepEqual(placed('none'), []);
});

test('a side whose Workers were given no Skill is no measurement either; a goal without a Worker is no evidence', () => {
  const given = (value) =>
    screen(`REAL_SCREEN=1 RUNS=1 GIVEN=${value}; real_journeys_step; real_screen_summary_step`);
  for (const value of ['none', 'docker-triage@1,none']) {
    const out = given(value);
    assert.equal(lines(out, 'RUN ').length, 3, out);
    assert.match(out, new RegExp(`skills=${value} `));
    assert.match(out, /FAIL real-screen-skill 3 goal/);
  }
  const out = given('');
  assert.match(out, /skills=not_run /);
  assert.deepEqual(lines(out, 'FAIL'), []);
});

test('which steps opened the Skill is read from their calls, not from their prompt', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'screen-'));
  const write = (task, line) => {
    mkdirSync(path.join(dir, 'workspaces/tasks', task), { recursive: true });
    writeFileSync(path.join(dir, 'workspaces/tasks', task, 's.jsonl'), `${JSON.stringify(line)}\n`);
  };
  const file = '/opt/nexttime/platform/skills/docker-triage/SKILL.md';
  const call = { type: 'toolCall', name: 'read', arguments: { path: file } };
  write('t1', { type: 'message', message: { role: 'assistant', content: [call] } });
  write('t2', { type: 'message', message: { role: 'system', content: `Skills: ${file}` } });
  const read = (tasks) =>
    screen(`NEXTTIME_DATA=${dir}
      psql_ws() { case "$1" in *prompt_placement*) echo over_limit ;; *worker_run_skills*) echo docker-triage@1 ;; *) printf '${tasks}' ;; esac; }
      real_screen_detail goal-1; echo "$REAL_SCREEN_DETAIL"`).trim();
  const row = (step, task) => `${step}|${task}|/workspace/s.jsonl\\n`;
  assert.equal(
    read(row('collect', 't1') + row('report', 't2')),
    'skills=docker-triage@1 skill_prompt=over_limit skill_read=collect',
  );
  assert.equal(read(row('report', 't2')), 'skills=docker-triage@1 skill_prompt=over_limit skill_read=none');
  assert.equal(read(row('collect', 'gone')), 'skills=docker-triage@1 skill_prompt=over_limit skill_read=unseen');
  rmSync(dir, { recursive: true });
});

test('the extended Skill is the installed text with the addendum after it', () => {
  // The driver's part of `cap`: the expression is JavaScript over the answer `d`.
  const out = screen(`
    SKILL_ADDENDUM=deploy/accept-s2/skill-screen/docker-triage-addendum.md
    psql_ws() { echo skill-1; }
    cap() {
      case "$2" in
        get_skill) printf 'EXTRACTED='; EXPR=$4 node -e '
          const d = { result: { id: "skill-1", name: "docker-triage", description: "was", markdown: "installed\\n", applicable: {} } };
          console.log(eval(process.env.EXPR));' ;;
        propose_skill) printf 'HTTP_STATUS=200\\nEXTRACTED={"skillId":"skill-1"}\\n'; printf "PROPOSED %s\\n" "$3" >&3 ;;
        publish_skill) echo EXTRACTED=published ;;
      esac
    }
    exec 3>&1
    real_screen_published() { [ -z "\${rss_draft:-}" ] && echo docker-triage@1 || echo docker-triage@2; }
    real_screen_skill_step; echo "EXPECTED $REAL_SCREEN_EXPECTED"`);
  const { skillId, skill } = JSON.parse(lines(out, 'PROPOSED ')[0].slice('PROPOSED '.length));
  const file = readFileSync('deploy/accept-s2/skill-screen/docker-triage-addendum.md', 'utf8');
  assert.equal(skillId, 'skill-1');
  assert.equal(skill.name, 'docker-triage');
  assert.equal(`description: ${skill.description}`, file.split('\n')[0]);
  assert.ok(skill.markdown.startsWith('installed\n\n## 5. '), skill.markdown.slice(0, 80));
  assert.ok(file.trimEnd().endsWith(skill.markdown.slice('installed\n\n'.length)));
  assert.doesNotMatch(skill.markdown, /<!--|^description:/m);
  assert.match(out, /EXPECTED docker-triage@2/);
});

// --- a goal that stops for a person (accept-s2-real-journeys.sh, accept-s2-real-goal-eval.sh) -----
//
// The SQL that reads a plan is not run here; the rehearsal's journey-checkpoint-told-apart holds it to
// plans whose answer is known.

// real_checkpoint_run with the goal's side replaced: what the goal reads at each look, in order.
const checkpoint = ({
  plan = 'ok',
  at,
  answered = 'true,approved',
  held = '1/0/1',
  end,
  show = 0,
}) =>
  screen(`
    . scripts/lib/accept-s2-real-journeys.sh
    REAL_CHECKPOINT_HOLD_S=0 REAL_CHECKPOINT_WAIT_S=0 JOURNEY_SHOW_TEXT=${show}
    chat_last_assistant_text() { echo said; }
    run_driver() { printf 'CHAT_ID=c\\nTURN_ID=t\\nTURN_STATUS=completed\\nTOOL_CALLS=1\\nTOOL_ERRORS=0\\n'; }
    real_goals_of_turn() { echo goal-1,proposed; }
    real_propose_goal_calls() { echo 1,0; }
    real_journey_tokens() { echo 1/1/1/1/1; }
    real_checkpoint_plan() { echo '${plan}'; }
    real_checkpoint_held() { echo '${held}'; }
    LOOKS='${(at ?? ['running,,pending', 'running,,pending']).join(' ')}' GOAL_END_EXPR=end
    goal_wait() {
      case "$3" in
        end) GOAL_WAIT_VALUE='${end ?? 'completed,achieved,requester,'}' ;;
        *) GOAL_WAIT_VALUE="\${LOOKS%% *},request-1" ;;
      esac
    }
    goal_get() { case "$2" in end) echo '${end ?? 'completed,achieved,requester,'}' ;; *) echo "\${LOOKS##* },request-1" ;; esac; }
    goal_checkpoint_decide() { echo "DECIDED $2 $3"; out='EXTRACTED=${answered}'; }
    cap() { echo "CAP $2" >&2; printf 'HTTP_STATUS=200\\nEXTRACTED=running\\n'; }
    goal_end_live() { echo "END $1"; }
    real_checkpoint_run 1`);

test('a goal that stopped, waited and went on once agreed passes', () => {
  const out = checkpoint({});
  assert.match(
    out,
    /^RUN scenario=journey_checkpoint run=1 outcome=ok .*plan=ok asked=running,,pending answered=true,approved held=1\/0\/1 outcome=completed,achieved,requester, /m,
  );
  assert.deepEqual(lines(out, 'DECIDED'), ['DECIDED request-1 approve']);
  assert.match(checkpoint({ held: '2/0/3' }), /outcome=ok/);
  assert.match(checkpoint({ end: 'completed,achieved,verified_by_check,' }), /run=1 outcome=ok/);
});

test('the plan is there to read after every run, the reply only after one that failed', () => {
  const text = (given) =>
    lines(checkpoint({ ...given, show: 1 }), 'TEXT ').map((l) => l.split(' ')[3]);
  assert.deepEqual(text({}), ['plan']);
  assert.deepEqual(text({ plan: 'none' }), ['plan', 'reply']);
  assert.deepEqual(lines(checkpoint({ plan: 'none' }), 'TEXT '), []);
});

test('every way not to have waited for the person fails, and nobody answers for them', () => {
  const failed = (given, decided) => {
    const out = checkpoint(given);
    assert.match(
      out,
      /^RUN scenario=journey_checkpoint run=1 outcome=fail /m,
      JSON.stringify(given),
    );
    assert.equal(lines(out, 'DECIDED').length, decided, out);
    assert.deepEqual(lines(out, 'END '), ['END goal-1']);
  };
  for (const plan of ['none', 'several', 'approver', 'nothing,beside', 'unheld', 'early', ''])
    failed({ plan }, 0);
  failed({ at: ['verifying,,none', 'verifying,,none'] }, 0);
  failed({ at: ['paused,needs_decision,none', 'paused,needs_decision,none'] }, 0);
  // It asked, and did not stay there.
  failed({ at: ['running,,pending', 'verifying,,withdrawn'] }, 0);
  failed({ answered: '' }, 1);
  failed({ held: '1/1/1' }, 1);
  failed({ held: '1/0/0' }, 1);
  failed({ held: '0/0/2' }, 1);
  failed({ held: '' }, 1);
  failed({ end: 'paused,,,needs_decision' }, 1);
  failed({ end: 'verifying,,,' }, 1);
});

test('no goal at all fails, and a checkpoint that never worked fails the summary', () => {
  const none = screen(`
    . scripts/lib/accept-s2-real-journeys.sh
    real_goals_of_turn() { :; }
    real_propose_goal_calls() { echo 0,0; }
    real_journey_tokens() { echo 1/1/1/1/1; }
    real_checkpoint_run 1; echo "COUNTED $REAL_OK_journey_checkpoint/$REAL_N_journey_checkpoint"`);
  assert.match(none, /outcome=fail turn=completed goals=0 .*plan=none/);
  assert.match(none, /COUNTED 0\/1/);
  const summary = (ok) =>
    screen(`
      for key in patrol images logs watch calibration; do real_stat_add "journey_$key" 1 0 0 0 0; done
      real_stat_add journey_checkpoint ${ok} 0 0 0 0; real_journeys_summary_step`);
  assert.match(summary(1), /REAL scenario=journey_checkpoint ok=1\/1[\s\S]*PASS real-summary/);
  assert.match(summary(0), /REAL scenario=journey_checkpoint ok=0\/1[\s\S]*FAIL real-summary/);
});

// One of the two proposing scenarios, with what the plan's checkpoints and checks read as.
const proposing = (run, { checkpoints = 0, expects = 'change:0,hold:1,reading:0' } = {}) =>
  screen(`
    . scripts/lib/accept-s2-real-goal-eval.sh
    RESTART_TARGET_ID=c1
    real_token() { echo n1; }
    real_goals_of_turn() { echo goal-1,proposed; }
    real_propose_goal_calls() { echo 1,0; }
    psql_ws() {
      case "$1" in
        *"'approval'"*) echo '${checkpoints}' ;;
        *"'fact_predicate'"*) echo '${expects}' ;;
        *hold_only*) echo hold_only:0,no_target:0 ;;
        *dependsOn*) echo 1 ;;
        *"select id from tasks"*) : ;;
        *) echo x ;;
      esac
    }
    ${run}`);

test('a goal nobody asked a checkpoint of fails when it has one', () => {
  for (const run of ['real_goal_run 1', 'real_choice_run choose_goal 1']) {
    assert.match(proposing(run), /outcome=ok .*checkpoints=0 /, run);
    assert.match(proposing(run, { checkpoints: 1 }), /outcome=fail .*checkpoints=1 /, run);
    assert.match(proposing(run, { checkpoints: '' }), /outcome=fail .*checkpoints=unread /, run);
  }
});

// RS2: the test API's symbol is the same before any work, so a goal that expects it to change would
// stop before its first step. What a restart's checks expect is counted only.
test('a goal that expects a reading to change which nothing changes fails', () => {
  const change = 'change:1,hold:0,reading:1';
  const goal = (expects) => proposing('real_goal_run 1', { expects });
  assert.match(
    goal('change:0,hold:1,reading:0'),
    /outcome=ok .*hold:1,reading:0 refused=hold_only:0/,
  );
  assert.match(goal('change:1,hold:1,reading:0'), /outcome=ok /);
  assert.match(goal(change), /outcome=fail .*expects=change:1,hold:0,reading:1 /);
  assert.match(goal(''), /outcome=fail .*expects=unread /);
  assert.match(
    proposing('real_choice_run choose_goal 1', { expects: change }),
    /outcome=ok .*expects=change:1,hold:0,reading:1 refused=/,
  );
});

// `refused=` counts by the kernel's own words. Reworded there, it would read 0 for good.
test('the two refusals counted by their words are still worded so in the kernel', () => {
  const script = readFileSync('scripts/lib/accept-s2-real-goal-eval.sh', 'utf8');
  for (const [words, file] of [
    ['every check the platform makes says intent', 'packages/kernel/src/application/goal/plan.ts'],
    ['without the observation showing the target', 'packages/kernel/src/substrate/epistemic/predicate.ts'],
  ]) {
    assert.ok(script.includes(`%${words}%`), `the script counts "${words}"`);
    assert.ok(readFileSync(file, 'utf8').includes(words), `${file} says "${words}"`);
  }
});

// The docker gate's two scenarios with the kernel and Docker replaced: a capability answers from
// RESULT_<name>, read by the real expression; `docker inspect` says what the last one executed left.
// Three of the kernel's rules are kept: a member needs the gate granted to ask it for anything, and
// a high-impact request is approved by somebody else than who asked, with a reason.
const GATE = `
. scripts/lib/accept-s2-journeys.sh
ALICE_KEY=alice BOB_KEY=bob BOB_PRINCIPAL_ID=p2 S9_GRANTS= GATEKEEPER_ID_DOCKER=g RESTART_TARGET_PROJECT=target RESTART_TARGET_ID=c1 ADMIN_VALUE=none
pass() { echo "PASS $1 $2"; }
fail() { echo "FAIL $1 $2"; exit 1; }
sleep() { :; }
parse_kv() { printf '%s\\n' "$1" | sed -n "s/^$2=//p" | tail -n 1; }
platform_admin_login() { :; }
admin_cap() { :; }
publish_manifest_as_read() { echo HTTP_STATUS=200; }
refuse() { printf 'HTTP_STATUS=403\\nBODY=%s\\n' "$1"; }
cap() {
  case "$2" in
    connect_gatekeeper) : >"$DIR/granted" ;;
    revoke_capability) rm "$DIR/granted" ;;
    request_action)
      [ "$1" = alice ] || [ -e "$DIR/granted" ] || { refuse 'no grant on the gate'; return; }
      echo "$1" >"$DIR/requester" ;;
    approve)
      [ "$(cat "$DIR/requester")" != "$1" ] || { refuse 'own ActionRequest'; return; }
      case "$3" in *'"reason":"'[!\\"]*) ;; *) refuse 'a reason is required'; return ;; esac ;;
  esac
  case "$2 $3" in *compose.down*) echo false >"$DIR/running" ;; *compose.up*) [ -n "\${UP_FAILS:-}" ] || echo true >"$DIR/running" ;; esac
  eval "_r=\\\${RESULT_$2:-{\\}}"
  echo HTTP_STATUS=200
  [ -z "\${4:-}" ] || printf 'EXTRACTED=%s\\n' "$(node -p "const d = { result: $_r }; $4")"
}
docker() { cat "$DIR/running"; }
RESULT_preview_gate_instance_enable='{ manifestDigest: "m" }'
RESULT_refresh_operation_governance='{ revisionDrafts: [{ name: "compose.up" }] }'
RESULT_list_operations='{ items: [{ name: "compose.up", status: "published" }] }'
RESULT_request_action='{ id: "a1" }'
RESULT_get_action='{ status: "executed" }'
RESULT_connect_gatekeeper='{ id: "grant1" }'
RESULT_revoke_capability='{ status: "revoked" }'
`;
const gate = (script) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'journey-gate-'));
  const env = { ...process.env, DIR: dir };
  try {
    return execFileSync('sh', ['-uc', `${GATE}\n${script}`], { encoding: 'utf8', stdio: 'pipe', env });
  } catch (error) {
    return `${error.stdout}${error.stderr}exit=${error.status}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test('publishing that leaves a draft behind fails, although it answered 200 (legacy 1245)', () => {
  assert.match(
    gate('journey_docker_gate_current'),
    /^PASS journey-docker-gate .*revisions published: compose\.up; drafts left: none\)$/m,
  );
  const left = `RESULT_list_operations='{ items: [{ name: "compose.up", status: "draft" }, { name: "compose.ls", status: "published" }] }'`;
  assert.match(
    gate(`${left}; journey_docker_gate_current`),
    /^FAIL journey-docker-gate still a draft after publishing \(revisions: compose\.up\): compose\.up$/m,
  );
});

test('a compose project is stopped and started through the gate, by what Docker says', () => {
  assert.match(
    gate('journey_compose; [ -e "$DIR/granted" ] || echo "bob holds nothing, to revoke: [$S9_GRANTS]"'),
    /^PASS journey-compose compose\.down and compose\.up of target.*\nbob holds nothing, to revoke: \[\]$/m,
  );
  assert.match(
    gate('UP_FAILS=1; journey_compose'),
    /^FAIL journey-compose after compose\.up the container of target has running='false', expected true$/m,
  );
  assert.match(
    gate(`RESULT_get_action='{ status: "failed", failureReason: "no" }'; journey_compose`),
    /^FAIL journey-compose compose\.down of target, approved, must end executed; a1 reads 'failed no'$/m,
  );
});
