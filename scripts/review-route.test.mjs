// Unit tests for scripts/review-route.mjs. The routing rules under test are a fixture; the real
// map is checked for shape and for paths that match nothing by `review-route.mjs --check` in the
// `guards` job.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deadPaths, lintMap, pathIsAlive, pathsOf, pullChanges, render, route } from './review-route.mjs';

const MAP = {
  schema: 1,
  seats: { kernel: '内核', credentials: '凭据', ux: 'UX' },
  stewardOnly: ['docs/STATUS.md'],
  rules: [
    { name: 'redaction', risk: 'R3', seats: ['credentials', 'kernel'], paths: ['packages/kernel/src/**/redaction/**'] },
    { name: 'migrations', risk: 'R2', seats: ['kernel'], paths: ['packages/kernel/migrations/**'] },
    { name: 'kernel', risk: 'R1', seats: ['kernel'], paths: ['packages/kernel/**'] },
    { name: 'web', risk: 'R1', seats: ['ux'], paths: ['packages/web/**'] },
    { name: 'docs', risk: 'R0', seats: [], paths: ['docs/**', '*.md'] },
  ],
  default: { name: 'other', risk: 'R1', seats: ['kernel'] },
};

test('route: a file takes its first rule; the change takes the highest tier and all seats', () => {
  const r = route(MAP, [
    'packages/kernel/src/governance/redaction/a.ts',
    'packages/kernel/src/chat/b.ts',
    'packages/web/src/c.tsx',
    'docs/x.md',
  ]);
  assert.equal(r.risk, 'R3');
  assert.deepEqual(r.seats, ['kernel', 'credentials', 'ux']);
  assert.deepEqual(r.groups.map((g) => [g.name, g.risk, g.files.length]), [
    ['redaction', 'R3', 1],
    ['kernel', 'R1', 1],
    ['web', 'R1', 1],
    ['docs', 'R0', 1],
  ]);
});

test('route: one R3 line makes the whole change R3; docs alone need no seat', () => {
  assert.equal(route(MAP, ['docs/a.md', 'packages/kernel/src/substrate/redaction/x.ts']).risk, 'R3');
  const docs = route(MAP, ['docs/a.md', 'README.md']);
  assert.equal(docs.risk, 'R0');
  assert.deepEqual(docs.seats, []);
  assert.match(render(MAP, docs), /seats: \(none/);
});

test('route: an unmatched path takes the default rule, never nothing', () => {
  const r = route(MAP, ['package.json']);
  assert.deepEqual([r.risk, r.seats, r.groups[0].name], ['R1', ['kernel'], 'other']);
  // A nested markdown file is not the top-level `*.md` rule.
  assert.equal(route(MAP, ['packs/x/readme.md']).groups[0].name, 'other');
});

test('route: steward-only files are reported; an empty change has no route', () => {
  assert.deepEqual(route(MAP, ['docs/STATUS.md', 'docs/a.md']).stewardOnly, ['docs/STATUS.md']);
  const empty = route(MAP, []);
  assert.equal(empty.risk, undefined);
  assert.match(render(MAP, empty), /no changed files/);
});

test('lintMap: the fixture passes; unknown seats, bad tiers and seatless risk are named', () => {
  assert.deepEqual(lintMap(MAP), []);
  const bad = structuredClone(MAP);
  bad.rules[0].seats = ['nobody'];
  bad.rules[1].risk = 'R9';
  bad.rules[2].seats = [];
  bad.rules[3].paths = [];
  const problems = lintMap(bad);
  assert.equal(problems.length, 4);
  assert.match(problems[0], /"redaction": seats must be listed/);
  assert.match(problems[1], /"migrations": risk must be one of/);
  assert.match(problems[2], /"kernel": R1 needs at least one seat/);
  assert.match(problems[3], /"web": paths must not be empty/);
  assert.ok(lintMap({}).length > 0);
});

test('route: a label in labelSeats adds its seats; lintMap checks the shape', () => {
  const map = { ...MAP, labelSeats: { 'ratchet-raise': ['kernel'] } };
  const plain = route(map, ['packages/web/src/c.tsx']);
  assert.deepEqual(plain.seats, ['ux']);
  const raised = route(map, ['packages/web/src/c.tsx'], ['ratchet-raise', 'other']);
  assert.deepEqual(raised.seats, ['kernel', 'ux']);
  assert.deepEqual(raised.labelSeats, ['kernel']);
  assert.match(render(map, raised), /\+ kernel: a label on the PR asks for them/);
  assert.deepEqual(lintMap(map), []);
  assert.match(lintMap({ ...MAP, labelSeats: { x: [] } })[0], /"labelSeats" must map a label/);
  assert.match(lintMap({ ...MAP, labelSeats: { x: ['nobody'] } })[0], /"labelSeats" must map a label/);
  assert.match(lintMap({ ...MAP, labelSeats: ['kernel'] })[0], /"labelSeats" must map a label/);
});

test('lintMap: verdictRef is optional; its seats, its start and its plain references are checked', () => {
  const rule = { seats: ['ux'], since: '2026-12-26T00:00:00Z', plain: ['dod'] };
  const lint = (over) => lintMap({ ...MAP, verdictRef: { ...rule, ...over } });
  assert.deepEqual(lint({}), []);
  assert.deepEqual(lint({ since: '2026-12-26T08:00:00.000+08:00', plain: ['dod', 'a_b-1.2'] }), []);
  for (const seats of [['nobody'], 'ux', undefined]) {
    assert.equal(lint({ seats }).length, 1);
    assert.match(lint({ seats })[0], /"verdictRef\.seats" must be a list of seats/);
  }
  // A day alone, a time without its zone, a day or an hour that does not exist.
  for (const since of ['2026-12-26', '2026-12-26T00:00:00', '2026-02-30T00:00:00Z', '2026-12-26T25:00:00Z', 20261226, undefined]) {
    assert.equal(lint({ since }).length, 1, String(since));
    assert.match(lint({ since })[0], /"verdictRef\.since" must be an ISO timestamp/);
  }
  for (const plain of [['two words'], [''], [1], 'dod', undefined]) {
    assert.equal(lint({ plain }).length, 1);
    assert.match(lint({ plain })[0], /"verdictRef\.plain" must be a list of tokens/);
  }
  assert.equal(lintMap({ ...MAP, verdictRef: null }).length, 3);
});

test('pathIsAlive: a source file keeps a path alive; a lone test does only for a directory glob', () => {
  assert.equal(pathIsAlive('packages/web/src/components/AccountPage*', ['packages/web/src/components/AccountPage.tsx', 'packages/web/src/components/AccountPage.test.tsx']), true);
  // The component moved and its test stayed behind: the line names nothing that ships.
  assert.equal(pathIsAlive('packages/web/src/components/AccountPage*', ['packages/web/src/components/AccountPage.test.tsx']), false);
  assert.equal(pathIsAlive('packages/web/src/lib/session*', ['packages/web/src/lib/session.test-helpers.ts']), false);
  // A Playwright case beside the component it drives is a test too.
  assert.equal(pathIsAlive('packages/web/src/components/LoginPage*', ['packages/web/src/components/LoginPage.spec.ts']), false);
  assert.equal(pathIsAlive('packages/web/src/components/LoginPage*', ['packages/web/src/components/LoginPage.tsx', 'packages/web/src/components/LoginPage.spec.ts']), true);
  // A file that only has "spec" in its name is not one.
  assert.equal(pathIsAlive('docs/contracts/openapi*', ['docs/contracts/openapi.spec.json']), true);
  // A test directory named on purpose holds only tests.
  assert.equal(pathIsAlive('packages/kernel/test/redaction-fuzz/**', ['packages/kernel/test/redaction-fuzz/names.test.ts']), true);
  assert.equal(pathIsAlive('packages/kernel/test/redaction-fuzz/**', []), false);
  assert.equal(pathIsAlive('docs/**', []), false);
});

test('deadPaths: a path that stopped covering its file is named with its rule; a live map has none', () => {
  const tracked = [
    'packages/kernel/src/governance/redaction/mask.ts',
    'packages/kernel/migrations/core/0001.sql',
    'packages/kernel/src/index.ts',
    'packages/web/src/components/AccountPage.tsx',
    'packages/web/src/components/AccountPage.test.tsx',
    'docs/STATUS.md',
    'README.md',
  ];
  assert.deepEqual(deadPaths(MAP, tracked), []);
  const named = (problems) => problems.map((p) => /rule "([^"]+)": (\S+) no longer matches/.exec(p)?.slice(1));
  const withRule = structuredClone(MAP);
  withRule.rules.splice(3, 0, { name: 'web credentials', risk: 'R3', seats: ['credentials', 'ux'], paths: ['packages/web/src/components/AccountPage*', 'packages/web/src/lib/session*'] });
  assert.deepEqual(named(deadPaths(withRule, tracked)), [['web credentials', 'packages/web/src/lib/session*']]);
  // The component is moved and its test is left where it was: the file now routes one tier lower,
  // and the line that named it is reported although it still matches the test.
  const moved = tracked.map((f) => (f.endsWith('components/AccountPage.tsx') ? 'packages/web/src/components/settings/AccountSection.tsx' : f));
  assert.equal(route(withRule, ['packages/web/src/components/AccountPage.tsx']).risk, 'R3');
  assert.equal(route(withRule, ['packages/web/src/components/settings/AccountSection.tsx']).risk, 'R1');
  assert.deepEqual(named(deadPaths(withRule, moved)), [
    ['web credentials', 'packages/web/src/components/AccountPage*'],
    ['web credentials', 'packages/web/src/lib/session*'],
  ]);
});

test('deadPaths: one file leaving a directory glob is not seen (the stated limit)', () => {
  const map = structuredClone(MAP);
  map.rules.splice(3, 0, { name: 'web approvals', risk: 'R3', seats: ['credentials', 'ux'], paths: ['packages/web/src/components/approvals/**'] });
  const before = ['packages/web/src/components/approvals/ApprovalDetail.tsx', 'packages/web/src/components/approvals/useApprovalQueue.ts'];
  const after = ['packages/web/src/components/inbox/ApprovalDetail.tsx', 'packages/web/src/components/approvals/useApprovalQueue.ts'];
  const only = (problems) => problems.filter((p) => p.includes('web approvals'));
  assert.deepEqual(only(deadPaths(map, before)), []);
  assert.deepEqual(only(deadPaths(map, after)), []);
  assert.equal(route(map, [after[0]]).risk, 'R1');
});

test('pullChanges: every changed file, over all pages, or an error', () => {
  const entries = Array.from({ length: 130 }, (_, i) => ({ filename: `docs/${i}.md` }));
  entries[129].previous_filename = 'packages/kernel/src/a.ts';
  const github = (total) => (path) => {
    const page = /^repos\/o\/r\/pulls\/7\/files\?per_page=100&page=(\d+)$/.exec(path)?.[1];
    if (page) return entries.slice((page - 1) * 100, page * 100);
    assert.equal(path, 'repos/o/r/pulls/7');
    return { changed_files: total };
  };
  const changes = pullChanges('o/r', 7, github(130));
  assert.equal(changes.length, 130); // a rename is one file of the count, and two paths
  assert.deepEqual(pathsOf(changes).slice(-2), ['docs/129.md', 'packages/kernel/src/a.ts']);
  assert.throws(() => pullChanges('o/r', 7, github(131)), /read 130 changed files, the pull request says 131/);
  assert.throws(() => pullChanges('o/r', 7, github(undefined)), /says undefined/);
});
