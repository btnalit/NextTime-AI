// Unit tests for scripts/host-upgrade-brief.mjs's computations, on fixtures (the command reads tags).
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { floorsCrossed, migrationsAdded, newSections, renderBrief, runs, sortSections } from './host-upgrade-brief.mjs';

const md = (...sections) => ['## 3. 主机', ...sections.flatMap(([n, ...body]) => [`### 3.${n} title ${n}`, ...body]), '## 4. Hotfix'].join('\n');

test('newSections: what the target has and the start does not', () => {
  const from = md([131], [132]);
  const to = md([131], [132], [133, 'a'], [134, 'b'], [136, 'c']);
  assert.deepEqual(newSections(from, to).map((s) => s.n), [133, 134, 136]);
  assert.deepEqual(newSections(to, to), []);
});

test('runs: consecutive numbers fold into ranges, gaps stay visible', () => {
  assert.deepEqual(runs([201, 133, 134, 135, 199, 202]), [
    [133, 135],
    [199, 199],
    [201, 202],
  ]);
  assert.deepEqual(runs([]), []);
});

test('migrationsAdded: added .sql files by directory, nothing else', () => {
  const diff = [
    'A\tpackages/kernel/migrations/core/0055_b.sql',
    'A\tpackages/kernel/migrations/core/0054_a.sql',
    'M\tpackages/kernel/migrations/core/0001_init.sql',
    'M\tpackages/kernel/migrations/reversibility-deltas.json',
    'A\tpackages/kernel/migrations/goal/0018_x.sql',
    'M\tdocker-compose.yml',
  ].join('\n');
  assert.deepEqual(migrationsAdded(diff), { core: ['0054', '0055'], goal: ['0018'] });
  assert.deepEqual(migrationsAdded(''), {});
});

const tagged = (n, tag, ...body) => ({ n, title: `t${n}`, body: [`> 主机步骤：${tag}`, ...body].join('\n') });

test('sortSections: by host-step line; untagged sections are only screened', () => {
  const sorted = sortSections([
    tagged(222, '无；维护者本人：否'),
    tagged(223, '窗口前、应用后；维护者本人：是'),
    tagged(224, '窗口内；维护者本人：否'),
    tagged(225, '无；维护者本人：否；主机配置依赖：GATE_SSH_POLICY_FILE'),
    tagged(226, '窗口前；维护者本人：否；主机配置依赖：A_B、C_D'),
    { n: 133, title: 'old a', body: '只改控制台文案' },
    { n: 134, title: 'old b', body: '升级后由维护者轮换 key' },
    { n: 135, title: 'old c', body: '升级前只读核对：用 psql -U nexttime 跑' },
  ]);
  const ids = (list) => list.map((s) => s.n);
  // A section whose effect depends on the host's configuration is not one with no host step.
  assert.deepEqual(ids(sorted.none), [222]);
  assert.deepEqual([ids(sorted.steps.窗口前), ids(sorted.steps.窗口内), ids(sorted.steps.应用后)], [[223, 226], [224], [223]]);
  assert.deepEqual(sorted.configDeps.map((s) => [s.n, s.vars]), [[225, ['GATE_SSH_POLICY_FILE']], [226, ['A_B', 'C_D']]]);
  assert.deepEqual(ids(sorted.maintainer), [223]);
  assert.deepEqual(ids(sorted.untagged), [133, 134, 135]);
  assert.deepEqual(ids(sorted.screened), [134]);
  assert.deepEqual(ids(sorted.prechecks), [135]);
});

const DATA = {
  from: 'v0.63.0',
  to: 'v0.70.1',
  fromCommit: 'e784e57aaaaaaaa',
  toCommit: '108660cbbbbbbbb',
  releases: [
    { name: 'v0.64.0', date: '2026-11-06' },
    { name: 'v0.70.1', date: '2026-11-27' },
  ],
  migrations: { core: ['0054', '0055', '0057'], worker: ['0014'] },
  composeChanged: false,
  envChanged: true,
  applyChanged: true,
  deployChanged: 3,
  floors: [],
  sections: [
    { n: 133, title: 'old', body: '升级前预检' },
    tagged(222, '无；维护者本人：否'),
    tagged(224, '窗口内；维护者本人：是'),
    tagged(225, '无；维护者本人：否；主机配置依赖：GATE_SSH_POLICY_FILE、A_B'),
  ],
  staging: undefined,
  slug: 'owner/repo',
  warnings: [],
};

test('renderBrief: counts, ranges, the gap, and the dispatch command when no rehearsal is named', () => {
  const brief = renderBrief(DATA);
  assert.match(brief, /途经 2 个版本：v0\.64\.0（2026-11-06）、v0\.70\.1（2026-11-27）/);
  assert.match(brief, /共 \*\*4 个\*\*新迁移/);
  assert.match(brief, /core：0054–0055、0057（3 个）/);
  assert.match(brief, /worker：0014（1 个）/);
  assert.match(brief, /`docker-compose\.yml`：没有改动；`\.env\.example`：\*\*有改动\*\*/);
  assert.match(brief, /共 4 节：§3\.133、§3\.222、§3\.224–§3\.225/);
  assert.match(brief, /1 节的影响\*\*取决于主机自己的配置\*\*，窗口前逐条只读核对。看每个用到这个变量的容器实际生效的值，项目 compose 之外自己接入的门也算/);
  assert.match(brief, /docker inspect -f '\{\{range \.Config\.Env\}\}\{\{println \.\}\}\{\{end\}\}' <容器> \| grep '\^<变量名>='/);
  assert.match(brief, /不跑 `docker compose config`/);
  assert.match(brief, /§3\.225：`GATE_SSH_POLICY_FILE`、`A_B` 在哪个容器上都没设或为空就跳过；有值的按 §3\.225 逐条核对/);
  assert.match(brief, /编号从 §3\.222 直接到 §3\.224/);
  assert.match(brief, /1 节写明\*\*没有主机步骤\*\*：§3\.222/);
  assert.match(brief, /\*\*窗口内\*\*要做的 1 节/);
  assert.match(brief, /\*\*维护者本人\*\*在场或决定，下发前先告诉他：§3\.224/);
  assert.match(brief, /1 节是加主机步骤行之前写的（§3\.133）/);
  assert.match(brief, /1 节提到升级前、预检、主机动作或 psql，多半有窗口前的只读核对：§3\.133/);
  assert.match(brief, /`scripts\/apply-release\.sh`：\*\*有改动\*\*.*`deploy\/`：3 个文件有改动/);
  assert.match(brief, /inputs\[from\]=v0\.63\.0' -f 'inputs\[to\]=v0\.70\.1'/);
});

test('renderBrief: a rehearsal that is not green for this path is called out; warnings lead', () => {
  const ok = renderBrief({ ...DATA, staging: { id: '1', title: 'staging v0.63.0 -> v0.70.1', url: 'u', ok: true } });
  assert.match(ok, /run 1（staging v0\.63\.0 -> v0\.70\.1）：\*\*绿\*\*/);
  const bad = renderBrief({ ...DATA, warnings: ['只能当演算'], staging: { id: '2', title: 't', url: 'u', ok: false, problem: '结论是 failure' } });
  assert.match(bad, /\*\*不能用：结论是 failure\*\*/);
  assert.match(bad, /> \*\*注意\*\*：只能当演算/);
  assert.match(renderBrief({ ...DATA, migrations: {}, sections: [] }), /没有新迁移[\s\S]*没有新增的 §3 小节/);
});

test('floorsCrossed: only floors strictly between the start and the target, oldest first', () => {
  const floors = [{ version: 'v0.76.0', what: 'b' }, { version: 'v0.75.0', what: 'a' }];
  const crossed = (from, to) => floorsCrossed(floors, from, to).map((f) => f.version);
  assert.deepEqual(crossed('v0.74.0', 'v0.75.0'), []);
  assert.deepEqual(crossed('v0.74.0', 'v0.76.0'), ['v0.75.0']);
  assert.deepEqual(crossed('v0.74.0', 'v0.100.0'), ['v0.75.0', 'v0.76.0']);
  assert.deepEqual(crossed('v0.75.0', 'v0.76.0'), []);
});

test('renderBrief: a crossed floor says how far back a rollback may go; none says it does not stand in the way', () => {
  const crossed = renderBrief({ ...DATA, floors: [{ version: 'v0.65.0', what: '甲' }, { version: 'v0.66.0', what: '乙' }] });
  // The newest floor only: it is how far back a rollback may go, not a stop on the way up.
  assert.match(crossed, /\*\*回滚底线 v0\.66\.0\*\*：起点 `v0\.63\.0` 早于它.*最早能退到 `v0\.66\.0`/);
  assert.match(crossed, /可以直接升，不必先停在 `v0\.66\.0`/);
  assert.match(crossed, /1\. 维护者知道并同意/);
  assert.match(crossed, /2\. .*--prefetch v0\.66\.0`/);
  assert.match(crossed, /3\. .*`from=v0\.66\.0`、`to=v0\.70\.1`/);
  assert.match(crossed, /v0\.65\.0 之后的版本会存下、更早的版本读不了的：甲/);
  assert.doesNotMatch(crossed, /没有越过回滚底线/);
  assert.match(renderBrief(DATA), /没有越过回滚底线，它不挡着退回起点 `v0\.63\.0`/);
});

// Legacy 960: the host session reads the target's release.md, and the archives its runbook's §1
// fetches. Every §3.N the runbook or apply-release.sh cites must be a heading in one of them, so a
// later archiving of release.md cannot leave the session a section number it cannot find.
test('host-upgrade-session: every §3.N it or apply-release.sh cites is in release.md or an archive', () => {
  const root = new URL('..', import.meta.url);
  const read = (path) => readFileSync(new URL(path, root), 'utf8');
  const runbook = read('docs/runbooks/host-upgrade-session.md');
  const archives = readdirSync(new URL('docs/archive/', root)).filter((name) =>
    name.startsWith('release-host-steps-'),
  );
  assert.ok(archives.length > 0, 'no docs/archive/release-host-steps-*.md');
  assert.match(
    runbook,
    /grep '\/release-host-steps-'/,
    '§1 no longer fetches docs/archive/release-host-steps-*.md',
  );
  const headings = (text) =>
    new Set([...text.matchAll(/^### 3\.(\d+)\s/gm)].map((m) => Number(m[1])));
  const found = new Set([
    ...headings(read('docs/runbooks/release.md')),
    ...archives.flatMap((name) => [...headings(read(`docs/archive/${name}`))]),
  ]);
  const cited = [runbook, read('scripts/apply-release.sh')].flatMap((text) =>
    [...text.matchAll(/§3\.(\d+)/g)].map((m) => Number(m[1])),
  );
  assert.ok(cited.length > 0);
  assert.deepEqual([...new Set(cited.filter((n) => !found.has(n)))], []);
});
