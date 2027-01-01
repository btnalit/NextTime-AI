import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assessUsage, misallocated, parseSnapshots, residents, tokens, usedSince } from './loop-usage.mjs';

// The token counts of five sessions as they were first read on 2026-12-31 and eleven hours later; no
// amounts of money, and the sessions' names are not theirs. The seat's first line is later than its
// second and has the lower count, as in the real file.
const line = (at, role, session, since, effort, [cache_read, cache_write, input, output], context_used, more = {}) => ({
  at,
  role,
  session,
  since,
  model: 'claude-opus-5-6',
  effort,
  cache_read,
  cache_write,
  input,
  output,
  context_used,
  ...more,
});
const FIRST = [
  line('2026-12-31T17:05Z', 'seat:ux', 'ux', '2026-12-23T20:36Z', 'high', [349_000_000, 0, 0, 1_000_000], 285_022),
  line('2026-12-31T17:03Z', 'seat:ux', 'ux', '2026-12-23T20:36Z', 'high', [350_000_000, 0, 0, 1_000_000], 289_763),
  line('2026-12-31T17:03Z', 'merge', 'merge', '2026-12-23T12:01Z', 'medium', [250_000_000, 7_000_000, 90_000, 900_000], 281_399),
  line('2026-12-31T17:03Z', 'author', 'a1', '2026-12-26T08:27Z', 'xhigh', [160_000_000, 4_000_000, 50_000, 700_000], 210_485),
  line('2026-12-31T17:03Z', 'patrol', 'p1', '2026-12-26T00:29Z', 'medium', [12_000_000, 0, 0, 0], 143_154, { model: 'claude-sonnet-5-6' }),
];
const LATER = [
  line('2027-01-01T03:51Z', 'seat:ux', 'ux', '2026-12-23T20:36Z', 'high', [390_000_000, 0, 0, 1_000_000], 337_896),
  line('2027-01-01T03:51Z', 'merge', 'merge', '2026-12-23T12:01Z', 'medium', [280_000_000, 7_000_000, 90_000, 900_000], 343_398),
  line('2027-01-01T03:51Z', 'other', 'a1', '2026-12-26T08:27Z', 'xhigh', [170_000_000, 4_000_000, 50_000, 700_000], 235_702), // merged since
  line('2027-01-01T03:51Z', 'author', 'a2', '2027-01-01T02:03Z', 'xhigh', [18_000_000, 1_000_000, 0, 1_000_000], 303_736), // new
  line('2027-01-01T03:51Z', 'patrol', 'p1', '2026-12-26T00:29Z', 'medium', [12_000_000, 0, 0, 0], 143_154, { model: 'claude-sonnet-5-6' }),
];
const FROM = Date.parse('2026-12-25T00:00Z');
const NOW = Date.parse('2027-01-01T04:00Z');
const text = (...rows) => rows.map((r) => JSON.stringify(r)).join('\n');
const parsed = (...rows) => parseSnapshots(text(...rows)).rows;
const used = (...rows) => usedSince(parsed(...rows), FROM);
const roles = (u) => Object.fromEntries(u.byRole);

const CFG = {
  contextLine: 150_000,
  overLineHours: 20,
  loopSharePercentMax: 5,
  itemOverMedianPercent: null,
  residentRoles: ['merge', 'seat:ux', 'seat:pi'],
  allocation: { merge: { 'claude-opus-5-6': ['medium'] }, patrol: { 'claude-sonnet-5-6': [] }, seat: { 'claude-opus-5-6': ['high'] } },
};
const COUNT = { items: 2, merges: 10, verdicts: new Map([['ux', 8]]) };
const report = (rows, over = {}) => {
  const found = {};
  const add = (key, level, owner, message, action = '', values) => (found[key] = { level, owner, message, action, values });
  assessUsage({ snapshots: typeof rows === 'string' ? rows : text(...rows), cfg: CFG, days: 7, now: NOW, count: () => COUNT, ...over }, add);
  return found;
};

test('parseSnapshots: a session without a readable count has none; what is not a snapshot is counted', () => {
  const { rows, bad } = parseSnapshots(`${text(LATER[1], { ...FIRST[2], input: null }, { at: '2026-12-31T18:00Z', role: 'other', session: 'x', usage: null })}\n\nnot json\n{"role":"merge"}\nnull\n`);
  assert.equal(bad, 3);
  assert.deepEqual(rows.map((r) => [r.session, r.tokens, r.context]), [['merge', undefined, 281_399], ['x', undefined, undefined], ['merge', 287_990_000, 343_398]]);
});

test('usedSince: the difference of two snapshots, by role', () => {
  const u = used(...FIRST, ...LATER);
  // ux from its higher count, not from the one that went back; a1 was the author's until it merged; a2 began in between.
  assert.deepEqual(roles(u), { 'seat:ux': 40_000_000, merge: 30_000_000, author: 30_000_000, patrol: 0 });
  assert.deepEqual([new Date(u.from).toISOString(), new Date(u.to).toISOString()], ['2026-12-31T17:05:00.000Z', '2027-01-01T03:51:00.000Z']);
  assert.equal(u.uncounted, 0);
});

test('usedSince: a session that is older than the file counts from its first snapshot, not whole', () => {
  const old = line('2027-01-01T03:51Z', 'author', 'old', '2026-12-20T00:00Z', 'high', [90_000_000, 0, 0, 0], 1);
  const u = used(...FIRST, ...LATER, old);
  assert.equal(roles(u).author, 30_000_000);
  assert.equal(u.uncounted, 1);
});

test('usedSince: a count that went back for good is where counting starts again, never below zero', () => {
  const again = (at, n) => line(at, 'merge', 'merge', '2026-12-23T12:01Z', 'medium', [n, 0, 0, 0], 1);
  const u = used(again('2026-12-30T10:00Z', 100), again('2026-12-31T10:00Z', 30), again('2027-01-01T03:00Z', 50));
  assert.deepEqual([roles(u), u.back], [{ merge: 20 }, 1]);
});

test('usedSince: a snapshot that was not read is skipped over, and one batch is nothing to subtract', () => {
  const gap = { ...FIRST[2], at: '2026-12-31T22:00Z', cache_read: null };
  assert.equal(roles(used(...FIRST, gap, ...LATER)).merge, 30_000_000);
  assert.equal(used(...FIRST), undefined);
  const before = { ...FIRST[2], at: '2026-12-20T10:00Z', cache_read: 1 }; // what it used before the window
  assert.equal(roles(used(before, ...FIRST, ...LATER)).merge, 30_000_000);
  assert.equal(usedSince(parsed(...FIRST, ...LATER), Date.parse('2027-01-01T00:00Z')), undefined); // one of them in the window
});

test('residents: who has the role now, and since when it is over the line without a break', () => {
  const at = (day, context, more) => ({ ...FIRST[2], at: `${day}T10:00Z`, context_used: context, ...more });
  const of = (...rows) => residents(parsed(...rows), ['merge', 'seat:pi'], 150_000);
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  assert.deepEqual(of(at('2026-12-28', 200_000), at('2026-12-29', 120_000), at('2026-12-30', 160_000), at('2026-12-31', 170_000)).map((r) => [r.role, day(r.overSince), r.context]), [['merge', '2026-12-30', 170_000]]);
  const fresh = at('2026-12-31', 40_000, { session: 'new', since: '2026-12-31T09:00Z' });
  const [now] = of(at('2026-12-30', 200_000), fresh, at('2026-12-31', 200_000)); // the old one is still listed
  assert.deepEqual([now.session, now.overSince], ['new', undefined]);
});

test('misallocated: a model or an effort the table does not give the role; a role it leaves out is not judged', () => {
  const of = (over) => misallocated(parsed({ ...FIRST[0], ...over }), CFG.allocation).length;
  assert.equal(of({}), 0); // seat:ux by the row of all seats
  assert.equal(of({ model: 'claude-opus-5-5' }), 1);
  assert.equal(of({ effort: 'low' }), 1);
  assert.equal(of({ role: 'patrol', model: 'claude-sonnet-5-6', effort: 'xhigh' }), 0); // any effort
  assert.equal(of({ role: 'other', model: 'x' }), 0);
  assert.equal(misallocated(parsed({ ...FIRST[2], effort: 'high' }, LATER[1]), CFG.allocation).length, 0); // what it was before does not matter
});

test('misallocated: of a role only the session that has it now, but every author', () => {
  const of = (role, ...models) => misallocated(parsed(...models.map((model, i) => ({ ...FIRST[4], role, model, session: `s${i}`, since: `2026-12-${30 - i}T00:00Z` }))), { ...CFG.allocation, author: CFG.allocation.patrol }).length;
  const [right, wrong] = ['claude-sonnet-5-6', 'claude-opus-5-6'];
  assert.equal(of('patrol', right, wrong), 0); // the newest first: the wrong one is over
  assert.equal(of('patrol', wrong, right), 1);
  assert.equal(of('author', right, wrong, wrong), 2);
});

test('assessUsage: tokens for each item, verdict and merge, and the shares', () => {
  const found = report([...FIRST, ...LATER]);
  assert.equal(found.usage, undefined);
  assert.match(found['usage-item'].message, /^用量：12-31 17:05 到 01-01 03:51（UTC）共 1\.0 亿 token，合入 2 个队列项，每项 5000 万；作者 30%、评审 40%、合并 30%、协调与巡检 0%/);
  assert.deepEqual(found['usage-item'].values, { samples: 2, tokens: 50_000_000 });
  assert.match(found['usage-verdict'].message, /每条裁定 500 万 token（8 条）：ux 500 万（8 条）；每次合入 300 万（10 次）/);
  assert.deepEqual(found['usage-verdict'].values, { samples: 8, tokens: 5_000_000 });
  assert.deepEqual([found['usage-loop-share'].level, found['usage-loop-share'].values], ['ok', { samples: 1, percent: 0, total: 100_000_000 }]);
  assert.match(found['usage-context'].message, /2 个里 2 个超过轮换线 15 万；看到过线还不到 20 小时的：merge 34 万、seat:ux 34 万/);
  assert.deepEqual([found['usage-context'].level, found['usage-context'].values], ['ok', { samples: 2, 'over-line': 2 }]);
  assert.equal(found['usage-allocation'].level, 'ok');
  assert.ok(Object.values(found).every((f) => !/cost|usd|\$/i.test(JSON.stringify(f))));
});

test('assessUsage: a resident that stays over the line for a day, a wrong model and a costly loop are named', () => {
  const next = LATER.map((r) => ({ ...r, at: '2027-01-02T03:51Z' }));
  const patrol = { ...next[4], cache_read: 40_000_000, model: 'claude-opus-5-6' };
  const found = report([...FIRST, ...LATER, ...next.slice(0, 4), patrol], { now: Date.parse('2027-01-02T04:00Z') });
  assert.deepEqual(Object.keys(found).filter((k) => k.startsWith('usage-context:')), ['usage-context:merge', 'usage-context:seat:ux']);
  assert.deepEqual([found['usage-context:merge'].level, found['usage-context:merge'].owner], ['act', '协调线程']);
  assert.match(found['usage-context:merge'].message, /merge 的上下文 34 万，过了轮换线 15 万，至少 34 小时没换/);
  assert.match(found['usage-context'].message, /2 个里 2 个超过轮换线 15 万$/); // none of them is new to it
  assert.deepEqual([found['usage-allocation'].level, found['usage-allocation'].owner], ['act', '协调线程']);
  assert.match(found['usage-allocation'].message, /patrol p1（claude-opus-5-6 medium）/);
  assert.equal(found['usage-loop-share'].level, 'watch');
});

test('assessUsage: what could not be read is no sample, never 0 or fine', () => {
  const levels = (rows, over) => Object.fromEntries(Object.entries(report(rows, over)).map(([k, f]) => [k, f.level]));
  for (const over of [{ snapshots: null }, { cfg: undefined }, { snapshots: '' }, { snapshots: 'not json' }, { now: NOW + 3 * 86_400_000 }]) {
    assert.deepEqual(levels([...FIRST, ...LATER], over), { usage: 'no-sample' });
  }
  assert.equal(levels(FIRST, { now: Date.parse('2026-12-31T18:00Z') })['usage-item'], 'no-sample'); // one snapshot
  const unread = report([...FIRST, ...LATER], { count: () => ({}) });
  assert.deepEqual([unread['usage-item'].level, unread['usage-item'].values, unread['usage-verdict'].level, unread['usage-verdict'].values], ['no-sample', undefined, 'no-sample', undefined]);

  const noCount = ({ cache_read, cache_write, input, output, context_used, ...rest }) => ({ ...rest, usage: null });
  const gone = report([...FIRST, ...LATER.map(noCount)]);
  assert.equal(gone.usage.level, 'no-sample');
  assert.match(gone.usage.message, /4 个会话读不到用量/); // a2 is at its first snapshot
  assert.deepEqual([gone['usage-item'].level, gone['usage-context'].level], ['no-sample', 'no-sample']);
});

test('assessUsage: asked about an earlier day, it does not know the later snapshots', () => {
  assert.equal(report([...FIRST, ...LATER], { now: Date.parse('2026-12-31T18:00Z') })['usage-item'].level, 'no-sample');
});

test('assessUsage: nothing merged or judged in the window is a reading with no samples', () => {
  const found = report([...FIRST, ...LATER], { count: () => ({ items: 0, merges: 0, verdicts: new Map() }) });
  assert.match(found['usage-item'].message, /没有合入的队列项/);
  assert.deepEqual([found['usage-item'].values.samples, found['usage-item'].values.tokens], [0, undefined]);
  assert.deepEqual(found['usage-verdict'].values, { samples: 0, tokens: undefined });
});

test('tokens: as the report writes them', () => {
  assert.deepEqual([999, 15_000, 99_990_000, 250_000_000].map(tokens), ['999', '2 万', '9999 万', '2.5 亿']);
});
